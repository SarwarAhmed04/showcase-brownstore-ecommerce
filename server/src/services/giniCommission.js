import { Commission, COMMISSION_SCOPES, ALL_TARGET_ID } from "../models/Commission.js";
import { Partner } from "../models/Partner.js";
import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniClientError } from "./giniClient.js";
import {
  ALL_TARGET_NAME,
  CommissionInputError,
  commissionTargets,
  findTarget,
  saveFilterCommission,
  sortCommissions,
  toAdminCommission,
} from "../utils/commission.js";
import { GINI_PARTNER, loadGiniCommissionRules, previewGiniProductPrice, previewGiniVariantPrices } from "../utils/giniPricing.js";
import { invalidateGiniPreviewContext } from "./giniPreviewFreshness.js";
import { effectiveParentSku, productAvailability, productPrice } from "../utils/giniSkuGroups.js";
import { productDisplayName, vendorFromProduct } from "../utils/giniSkuMatch.js";
import { planProductVariants } from "../utils/giniVariantPlan.js";
import {
  collectionEligibility,
  loadEligibilityContext,
  readinessFor,
  skuConflicts,
  vendorEligibility,
} from "./giniVariantMapping.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";

function parsePercentage(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < -99 || n > 500) return null;
  return Math.round(n * 100) / 100;
}

async function requireGiniPartner() {
  const partner = await Partner.findOne({ slug: GINI_PARTNER });
  if (!partner) {
    throw new GiniClientError("Gini platform was not found.", { status: 404, code: "partner_missing" });
  }
  return partner;
}

async function giniCommissionOr404(id) {
  const item = await Commission.findById(id);
  if (!item || item.partner !== GINI_PARTNER) {
    throw new GiniClientError("Gini commission was not found.", { status: 404, code: "commission_not_found" });
  }
  return item;
}

export async function listGiniCommissions(query = {}) {
  await requireGiniPartner();
  const q = String(query.q || "").trim().toLowerCase();
  const scope = String(query.scope || "").trim();
  const status = String(query.status || "").trim();
  const [items, targets] = await Promise.all([
    Commission.find({ partner: GINI_PARTNER }),
    commissionTargets(),
  ]);
  const commissions = sortCommissions(items.map(toAdminCommission)).filter((rule) => {
    if (scope && rule.scope !== scope) return false;
    if (status === "active" && rule.isActive === false) return false;
    if (status === "inactive" && rule.isActive !== false) return false;
    if (!q) return true;
    const haystack = [
      rule.scope,
      rule.targetId,
      rule.targetName?.en,
      rule.targetName?.ku,
      rule.targetName?.ar,
      rule.vendorId,
      rule.brandId,
      rule.collectionId,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
  return {
    partner: GINI_PARTNER,
    commissions,
    targets,
    noRuleBehavior: {
      commissionPercentage: 0,
      rounding: "round_up_250",
      note: "No Gini commission rule applies. The existing BrownStore resolver uses a 0% commission and still rounds the final platform price up to the next 250 IQD.",
    },
  };
}

export async function saveGiniCommission(body = {}) {
  await requireGiniPartner();
  const scope = String(body.scope || "");
  const percentage = parsePercentage(body.percentage);
  if (!COMMISSION_SCOPES.includes(scope)) {
    throw new GiniClientError("Invalid scope", { status: 400, code: "invalid_scope" });
  }
  if (percentage == null) {
    throw new GiniClientError("Invalid percentage", { status: 400, code: "invalid_percentage" });
  }
  if (scope === "filter") {
    try {
      const item = await saveFilterCommission({
        partner: GINI_PARTNER,
        vendorId: body.vendorId,
        brandId: body.brandId,
        categoryId: body.categoryId,
        subCategoryId: body.subCategoryId,
        collectionId: body.collectionId,
        percentage,
        isActive: body.isActive !== false,
      });
      await invalidateGiniPreviewContext("commission_changed");
      return { commission: toAdminCommission(item) };
    } catch (err) {
      if (err instanceof CommissionInputError) {
        throw new GiniClientError(err.message, { status: err.status || 400, code: "invalid_filter" });
      }
      throw err;
    }
  }

  let targetId = String(body.targetId || "").trim();
  if (scope === "all") targetId = ALL_TARGET_ID;
  if (!targetId) throw new GiniClientError("Select a target", { status: 400, code: "missing_target" });
  const targets = await commissionTargets();
  const target = findTarget(targets, scope, targetId);
  if (!target) throw new GiniClientError("Target not found", { status: 404, code: "target_not_found" });

  const categoryId = scope === "all" ? "" : scope === "category" ? target.id : target.categoryId || "";
  const subCategoryId =
    scope === "collection" ? target.subCategoryId || "" : scope === "subcategory" ? target.id : "";

  const item = await Commission.findOneAndUpdate(
    { partner: GINI_PARTNER, scope, targetId },
    {
      $set: {
        partner: GINI_PARTNER,
        scope,
        targetId,
        targetName: scope === "all" ? ALL_TARGET_NAME : target.name,
        categoryId,
        subCategoryId,
        percentage,
        isActive: body.isActive !== false,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  await invalidateGiniPreviewContext("commission_changed");
  return { commission: toAdminCommission(item) };
}

export async function patchGiniCommission(id, body = {}) {
  const item = await giniCommissionOr404(id);
  if ("percentage" in body) {
    const percentage = parsePercentage(body.percentage);
    if (percentage == null) {
      throw new GiniClientError("Invalid percentage", { status: 400, code: "invalid_percentage" });
    }
    item.percentage = percentage;
  }
  if ("isActive" in body) item.isActive = Boolean(body.isActive);
  await item.save();
  await invalidateGiniPreviewContext("commission_changed");
  return { commission: toAdminCommission(item) };
}

export async function deleteGiniCommission(id) {
  const item = await giniCommissionOr404(id);
  await item.deleteOne();
  await invalidateGiniPreviewContext("commission_changed");
  return { ok: true };
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function productSearchFilter(q) {
  const text = String(q || "").trim();
  if (!text) return {};
  const rx = new RegExp(escapeRegex(text), "i");
  return {
    $or: [
      { itemCode: rx },
      { sku: rx },
      { ibsherId: rx },
      { "overrides.sku": rx },
      { "name.en": rx },
      { "name.ku": rx },
      { "name.ar": rx },
    ],
  };
}

async function optionalMerchantId() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  return String(stored?.merchantId || "").trim();
}

async function mappingContextOrEmpty() {
  const merchantId = await optionalMerchantId();
  if (!merchantId) {
    return {
      merchantId: "",
      groupsByKey: new Map(),
      vendorByKey: new Map(),
      identityBySku: new Map(),
      collectionById: new Map(),
      colorByKey: new Map(),
      sizeByKey: new Map(),
      skuByIdentity: new Map(),
      assignments: new Map(),
      auditByProduct: new Map(),
      auditSkus: new Map(),
    };
  }
  return loadEligibilityContext(merchantId);
}

async function parentSkuIndex() {
  const products = await Product.find().select("_id ibsherId itemCode sku overrides.sku").lean();
  const parentSkus = new Map();
  for (const product of products) {
    const sku = normalizeGiniSku(effectiveParentSku(product));
    if (!sku) continue;
    const owners = parentSkus.get(sku) || [];
    owners.push(String(product._id));
    parentSkus.set(sku, owners);
  }
  return parentSkus;
}

function candidateOwnersFromContext(context) {
  const owners = new Map();
  for (const row of context.skuByIdentity.values()) {
    const sku = normalizeGiniSku(row.approvedSku || row.candidateSku);
    if (!sku) continue;
    const identity = `${row.productId}:${row.variantId}:${row.sizeId}`;
    const list = owners.get(sku) || [];
    list.push(identity);
    owners.set(sku, list);
  }
  return owners;
}

function combinedReadiness({ product, plan, context, parentSkus, candidateOwners, pricing }) {
  const vendor = vendorEligibility(product, context);
  const collection = collectionEligibility(product, context);
  const conflicts = skuConflicts(plan, context, parentSkus, candidateOwners);
  const filters = readinessFor(plan, context, vendor, collection, conflicts).filter((item) => item !== "ready");
  const availability = productAvailability(product);
  if (!availability.available) filters.push("unavailable");
  if (plan.rows.some((row) => row.stock == null) || plan.issues.includes("missing_stock")) {
    if (!filters.includes("missing_stock")) filters.push("missing_stock");
  }
  if (pricing.priceReview) filters.push("price_review");
  const remoteVariantStatus =
    context.auditByProduct.get(String(product._id))?.variantStatus === "checked" ? "checked" : "unverified";
  const locallyReady = filters.length === 0;
  return {
    vendorEligibility: vendor,
    collectionEligibility: collection,
    filters: locallyReady ? ["ready"] : [...new Set(filters)],
    locallyReady,
    remoteVariantStatus,
    remotelyVerified: false,
    blockers: locallyReady ? [] : [...new Set(filters)],
  };
}

export async function listGiniCommissionPreview(query = {}) {
  await requireGiniPartner();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(24, Math.max(1, Number(query.limit) || 12));
  const filter = productSearchFilter(query.q);
  const [total, products, rules, context, parentSkus] = await Promise.all([
    Product.countDocuments(filter),
    Product.find(filter)
      .sort({ itemCode: 1, _id: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    loadGiniCommissionRules(),
    mappingContextOrEmpty(),
    parentSkuIndex(),
  ]);
  const candidateOwners = candidateOwnersFromContext(context);
  const rows = products.map((product) => {
    const plan = planProductVariants(product, { skus: context.skuByIdentity, assignments: context.assignments });
    const pricing = previewGiniProductPrice(product, rules);
    const variantPricing = previewGiniVariantPrices(product, plan, rules);
    const readiness = combinedReadiness({
      product,
      plan,
      context,
      parentSkus,
      candidateOwners,
      pricing: { priceReview: pricing.priceReview || variantPricing.priceReview },
    });
    const vendor = vendorFromProduct(product);
    return {
      productId: String(product._id),
      name: productDisplayName(product),
      sku: effectiveParentSku(product),
      vendorName: vendor.vendorName,
      sourcePrice: productPrice(product),
      pricing,
      variantPricing: variantPricing.rows,
      readiness,
    };
  });
  return {
    products: rows,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    noRuleBehavior: {
      commissionPercentage: 0,
      rounding: "round_up_250",
    },
  };
}

export async function getGiniCommissionPreview(productId) {
  await requireGiniPartner();
  const product = await Product.findById(productId).lean();
  if (!product) throw new GiniClientError("Product was not found.", { status: 404, code: "product_not_found" });
  const [rules, context, parentSkus] = await Promise.all([
    loadGiniCommissionRules(),
    mappingContextOrEmpty(),
    parentSkuIndex(),
  ]);
  const plan = planProductVariants(product, { skus: context.skuByIdentity, assignments: context.assignments });
  const pricing = previewGiniProductPrice(product, rules);
  const variantPricing = previewGiniVariantPrices(product, plan, rules);
  const readiness = combinedReadiness({
    product,
    plan,
    context,
    parentSkus,
    candidateOwners: candidateOwnersFromContext(context),
    pricing: { priceReview: pricing.priceReview || variantPricing.priceReview },
  });
  return {
    productId: String(product._id),
    name: productDisplayName(product),
    sku: effectiveParentSku(product),
    vendorName: vendorFromProduct(product).vendorName,
    pricing,
    variantPricing,
    readiness,
    plan,
  };
}
