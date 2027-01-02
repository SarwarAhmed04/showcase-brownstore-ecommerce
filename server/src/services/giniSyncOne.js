import crypto from "node:crypto";
import mongoose from "mongoose";
import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniCategorySnapshot } from "../models/GiniCategorySnapshot.js";
import { GiniCollectionMapping } from "../models/GiniCollectionMapping.js";
import { GiniSyncOnePreview } from "../models/GiniSyncOnePreview.js";
import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import {
  GiniClientError,
  giniGetProduct,
  giniListProducts,
  giniPatchProductStock,
} from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import {
  evaluateGiniVendorEligibility,
  loadLiveVendorMappingContext,
  productSharesDuplicateSku,
} from "./giniVendorMapping.js";
import { compareRemoteCategoryMapping, evaluateGiniCollectionEligibility } from "./giniCollectionMapping.js";
import { loadGiniCommissionRules, previewGiniProductPrice } from "../utils/giniPricing.js";
import {
  effectiveParentSku,
  productAvailability,
  productImage,
  productStock,
} from "../utils/giniSkuGroups.js";
import { normalizeGiniSku, productDisplayName, vendorFromProduct } from "../utils/giniSkuMatch.js";
import { classifyProductShape, isSupportedVariantShape, productHasGenuineVariants } from "../utils/giniVariantPlan.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { assertGiniSkuWriteAllowed } from "./giniUnresolvedWriteLock.js";
import { persistVerifiedSyncOneUpdate } from "./giniVerifiedPersistence.js";
import {
  claimReadyGiniPreview,
  expireGiniPreviewAfterLookupFailure,
  isUncertainGiniWrite,
  lookupFailureFields,
  releaseGiniPreviewClaim,
  withGiniReadRetry,
} from "../utils/giniRetry.js";

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const SEARCH_LIMIT_MAX = 24;
const APPROVED_FIELDS = ["price", "quantity"];
const PRODUCT_SELECT =
  "_id ibsherId itemCode sku name description price discountPrice ibsherDiscountPrice isActive variants overrides createdBy category subCategory collectionName brand";

const updateLocks = new Set();

export function resetGiniSyncOneLocks() {
  updateLocks.clear();
}

export function giniSyncOneLockOwner(productId) {
  return `sync_one:${String(productId || "")}`;
}

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function localizedText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  return String(value.en || value.ku || value.ar || "").trim();
}

function escapeRegex(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function asInt(value) {
  const amount = Number(value);
  return Number.isInteger(amount) ? amount : null;
}

function asMoney(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount) : null;
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function publicAttempt(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    merchantId: row.merchantId,
    brownstoreProductId: row.brownstoreProductId,
    remoteProductId: row.remoteProductId || "",
    sku: row.sku || "",
    previewId: row.previewId || "",
    previewTimestamp: row.previewTimestamp,
    approvedFields: row.approvedFields || [],
    before: row.before || {},
    after: row.after || {},
    verificationEvidence: row.verificationEvidence || {},
    requestStatus: row.requestStatus,
    operation: row.operation || "update_existing",
    verificationResult: row.verificationResult || "",
    errorMessage: row.errorMessage || "",
    administratorId: row.administratorId || "",
    administratorEmail: row.administratorEmail || "",
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
  };
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) {
    fail("Test the Gini connection before syncing a product.", 409, "not_connected");
  }
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

async function latestAuditId(merchantId) {
  const current = await GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).lean();
  if (current?._id && (current.catalogReady || current.uniqueCount > 0 || current.page > 0)) {
    return String(current._id);
  }
  return "";
}

async function loadProduct(productId) {
  const id = String(productId || "").trim();
  if (!id) fail("Select exactly one BrownStore product.", 400, "missing_product");
  const product = mongoose.isValidObjectId(id)
    ? await Product.findById(id).select(PRODUCT_SELECT).lean()
    : await Product.findOne({ $or: [{ ibsherId: id }, { itemCode: id }, { sku: id }] })
        .select(PRODUCT_SELECT)
        .lean();
  if (!product) fail("BrownStore product was not found.", 404, "missing_product");
  return product;
}

function productCard(product) {
  const vendor = vendorFromProduct(product);
  const availability = productAvailability(product);
  return {
    productId: String(product._id),
    ibsherId: String(product.ibsherId || ""),
    name: productDisplayName(product),
    sku: effectiveParentSku(product),
    itemCode: String(product.itemCode || ""),
    vendorId: vendor.vendorId,
    vendorName: vendor.vendorName,
    image: productImage(product),
    stock: productStock(product),
    available: availability.available,
    isActive: availability.isActive,
  };
}

export async function searchGiniSyncOneProducts(query = {}) {
  const q = String(query.q || "").trim();
  const vendor = String(query.vendor || "").trim();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(SEARCH_LIMIT_MAX, Math.max(1, Number(query.limit) || 12));
  if (!q && !vendor) {
    return { products: [], pagination: { page, limit, total: 0, pages: 0 }, requiresSelection: true };
  }
  const filter = {};
  const and = [];
  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    const clauses = [
      { "name.en": rx },
      { "name.ku": rx },
      { "name.ar": rx },
      { "overrides.name.en": rx },
      { "overrides.name.ku": rx },
      { "overrides.name.ar": rx },
      { sku: rx },
      { itemCode: rx },
      { ibsherId: rx },
      { "overrides.sku": rx },
      { "createdBy.name": rx },
    ];
    if (mongoose.isValidObjectId(q)) clauses.push({ _id: q });
    and.push({ $or: clauses });
  }
  if (vendor) {
    const vendorRx = new RegExp(escapeRegex(vendor), "i");
    and.push({ $or: [{ "createdBy.name": vendorRx }, { "createdBy._id": vendor }] });
  }
  if (and.length === 1) Object.assign(filter, and[0]);
  else if (and.length > 1) filter.$and = and;
  const [total, rows] = await Promise.all([
    Product.countDocuments(filter),
    Product.find(filter)
      .select(PRODUCT_SELECT)
      .sort({ updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);
  const products = rows.map(productCard);
  const merchantId = String((await GiniConnection.findOne({ singletonKey: "default" }).lean())?.merchantId || "");
  const live = await loadLiveVendorMappingContext(merchantId);
  return {
    products: products.map((row, index) => ({
      ...row,
      sharedOutboundSku: productSharesDuplicateSku(rows[index], live.groupsByKey),
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    requiresSelection: true,
    autoSelected: false,
  };
}

async function mappingRevisions(merchantId, product) {
  const collectionId = String(product?.collectionName?._id || product?.collectionId || "").trim();
  const [collection, live] = await Promise.all([
    collectionId
      ? GiniCollectionMapping.findOne({ merchantId, platform: "gini", brownCollectionId: collectionId }).lean()
      : null,
    loadLiveVendorMappingContext(merchantId),
  ]);
  const vendors = [...live.vendorByKey.values()];
  return {
    collectionRevision: Number(collection?.revision || 0),
    collectionStatus: collection?.status || "",
    collectionCategoryId: collection?.giniCategoryId || "",
    collectionSubcategoryId: collection?.giniSubcategoryId || "",
    vendorRevisions: vendors.map((row) => `${row.groupKey}:${row.revision}:${row.status}:${row.selectedProductId}`).sort(),
  };
}

async function mappedTaxonomy(merchantId, product, collection) {
  const snapshot = await GiniCategorySnapshot.findOne({ merchantId }).lean();
  const category = (snapshot?.categories || []).find((row) => String(row.id) === String(collection?.giniCategoryId || ""));
  const subcategory = (category?.subcategories || []).find(
    (row) => String(row.id) === String(collection?.giniSubcategoryId || "")
  );
  return {
    giniCategoryId: collection?.giniCategoryId || "",
    giniCategoryName: category?.name || "",
    giniSubcategoryId: collection?.giniSubcategoryId || "",
    giniSubcategoryName: subcategory?.name || "",
    brownCollectionId: String(product?.collectionName?._id || ""),
  };
}

export async function validateGiniSyncOneProduct(productId) {
  const merchant = await currentMerchant();
  const product = await loadProduct(productId);
  const sku = effectiveParentSku(product);
  const availability = productAvailability(product);
  const stock = productStock(product);
  const image = productImage(product);
  const genuineVariants = productHasGenuineVariants(product);
  const rules = await loadGiniCommissionRules({ activeOnly: true });
  const pricing = previewGiniProductPrice(product, rules);
  const checks = [];

  const add = (id, ok, reason = "") => {
    checks.push({ id, ok: Boolean(ok), reason: ok ? "" : reason });
  };

  add("api_connection", merchant.connected, "not_connected");
  let vendor;
  try {
    vendor = await evaluateGiniVendorEligibility(String(product._id));
  } catch (err) {
    vendor = { eligible: false, reason: err.code || "vendor_mapping" };
  }
  add("vendor_mapping", vendor.eligible, vendor.reason || "vendor_mapping");

  let collection;
  try {
    collection = await evaluateGiniCollectionEligibility(product);
  } catch (err) {
    collection = { eligible: false, reason: err.code || "collection_mapping" };
  }
  add("collection_mapping", collection.eligible, collection.reason || "collection_mapping");
  add("availability", availability.available, "unavailable");
  add("sku", Boolean(sku), "missing_sku");
  add("price", !pricing.priceReview && Number(pricing.finalPrice) > 0, pricing.priceReviewReason || "invalid_price");
  add(
    "stock",
    Number.isInteger(Number(stock)) && Number(stock) >= 0 && Number(stock) <= 500000,
    "invalid_stock"
  );
  add("image", Boolean(image), "missing_image");
  add("simple_product", !genuineVariants, "genuine_variants");
  add("commission", !pricing.priceReview, pricing.priceReviewReason || "price_review");

  const taxonomy = await mappedTaxonomy(merchant.merchantId, product, collection);
  const blocked = checks.some((check) => !check.ok);
  return {
    merchant,
    product: {
      ...productCard(product),
      description: localizedText(product?.overrides?.description || product.description),
      title: productDisplayName(product),
    },
    sku,
    stock: Number(stock),
    image,
    genuineVariants,
    vendor,
    collection,
    taxonomy,
    pricing,
    noRuleApplies: Boolean(pricing.noRuleApplies),
    requiresNoRuleAcknowledgment: Boolean(pricing.noRuleApplies),
    checks,
    blocked,
    colorMappingRequired: false,
    sizeMappingRequired: false,
  };
}

function remoteProductFrom(json) {
  const data = json?.data && !Array.isArray(json.data) ? json.data : json;
  if (!data || typeof data !== "object") return null;
  if (data.id == null && !data.sku) return null;
  return data;
}

function remoteListFrom(json) {
  if (Array.isArray(json?.data)) return json.data;
  if (Array.isArray(json)) return json;
  return [];
}

async function readRemoteById(credentials, productId) {
  try {
    const result = await withGiniReadRetry(() => giniGetProduct({ ...credentials, timeoutMs: 15000 }, productId));
    return remoteProductFrom(result.json);
  } catch (err) {
    if (err instanceof GiniClientError && (err.httpStatus === 404 || err.code === "not_found")) return null;
    throw err;
  }
}

async function auditReference(merchantId, sku, productId) {
  const auditId = await latestAuditId(merchantId);
  if (!auditId) return null;
  const key = normalizeGiniSku(sku);
  const rows = await GiniCatalogAuditProduct.find({
    merchantId,
    auditId,
    $or: [{ skuNormalized: key }, { brownstoreProductId: String(productId) }],
  })
    .limit(8)
    .lean();
  if (!rows.length) return null;
  const exact = rows.filter((row) => normalizeGiniSku(row.sku) === key);
  const chosen = exact[0] || rows[0];
  return {
    auditId,
    giniProductId: chosen.giniProductId || "",
    sku: chosen.sku || "",
    matchStatus: chosen.matchStatus || "",
    protectionStatus: chosen.protectionStatus || "unknown",
    variantStatus: chosen.variantStatus || "pending",
    provisional: true,
  };
}

function remoteHasGenuineVariants(detail) {
  const variants = Array.isArray(detail?.variants) ? detail.variants : [];
  return variants.length > 0;
}

export async function validateGiniSyncOneSelected(productId, mode = "") {
  if (mode === "simple") {
    return validateGiniSyncOneProduct(productId);
  }
  if (mode === "create_variants") {
    const { validateGiniSyncOneVariantCreate } = await import("./giniSyncOneCreateVariants.js");
    return validateGiniSyncOneVariantCreate(productId);
  }
  if (mode === "update_variants") {
    const { validateGiniSyncOneVariantUpdate } = await import("./giniSyncOneUpdateVariants.js");
    return validateGiniSyncOneVariantUpdate(productId);
  }
  const product = await loadProduct(productId);
  if (isSupportedVariantShape(classifyProductShape(product))) {
    const identity = await (await import("../models/GiniProductIdentity.js")).GiniProductIdentity.findOne({
      brownstoreProductId: String(product._id),
    }).lean();
    if (identity?.giniProductId) {
      const { validateGiniSyncOneVariantUpdate } = await import("./giniSyncOneUpdateVariants.js");
      return validateGiniSyncOneVariantUpdate(productId);
    }
    const { validateGiniSyncOneVariantCreate } = await import("./giniSyncOneCreateVariants.js");
    return validateGiniSyncOneVariantCreate(productId);
  }
  return validateGiniSyncOneProduct(productId);
}

export async function verifyGiniSyncOneRemote(productId, options = {}) {
  const product = options.product || (await loadProduct(productId));
  if (isSupportedVariantShape(classifyProductShape(product))) {
    const { verifyGiniSyncOneVariantUpdateRemote } = await import("./giniSyncOneUpdateVariants.js");
    const identity = await (await import("../models/GiniProductIdentity.js")).GiniProductIdentity.findOne({
      brownstoreProductId: String(product._id),
    }).lean();
    if (identity?.giniProductId) {
      return verifyGiniSyncOneVariantUpdateRemote(productId);
    }
  }
  const local = options.local || (await validateGiniSyncOneProduct(productId));
  const credentials = await resolveGiniCredentials();
  const sku = local.sku;
  let remoteGetCount = 0;
  if (!sku) {
    return {
      ...local,
      remoteIdentity: {
        verified: false,
        status: "missing_sku",
        reason: "missing_sku",
        createBlocked: true,
      },
    };
  }

  const audit = await auditReference(local.merchant.merchantId, sku, local.product.productId);
  let listed;
  let lookupError = null;
  try {
    listed = await withGiniReadRetry(() => giniListProducts({ ...credentials, timeoutMs: 15000 }, { sku, per_page: 5 }));
    remoteGetCount += 1;
  } catch (err) {
    lookupError = err;
    remoteGetCount += 1;
    return {
      ...local,
      remoteGetCount,
      remoteIdentity: {
        verified: false,
        confirmedAbsent: false,
        lookupFailed: true,
        status: "lookup_failed",
        reason: err.code || "lookup_failed",
        createBlocked: true,
        updateBlocked: true,
        operatingMode: "blocked",
        merchantId: local.merchant.merchantId,
        merchantName: local.merchant.merchantName,
        remoteProductId: "",
        remoteSku: "",
        identifiedByName: false,
        ...lookupFailureFields(err),
      },
      remoteDetail: null,
    };
  }
  if (!Array.isArray(listed.json?.data) && !Array.isArray(listed.json)) {
    return {
      ...local,
      remoteGetCount,
      remoteIdentity: {
        verified: false,
        confirmedAbsent: false,
        lookupFailed: true,
        status: "lookup_failed",
        reason: "incomplete_response",
        createBlocked: true,
        updateBlocked: true,
        operatingMode: "blocked",
        merchantId: local.merchant.merchantId,
        merchantName: local.merchant.merchantName,
        remoteProductId: "",
        remoteSku: "",
        identifiedByName: false,
      },
      remoteDetail: null,
    };
  }
  const matches = remoteListFrom(listed.json).filter((row) => String(row?.sku || "") === sku);
  const normalizedMatches = remoteListFrom(listed.json).filter(
    (row) => normalizeGiniSku(row?.sku) === normalizeGiniSku(sku)
  );

  let status = "verified";
  let reason = "";
  if (matches.length > 1 || (matches.length === 0 && normalizedMatches.length > 1)) {
    status = "ambiguous";
    reason = "ambiguous_remote_match";
  } else if (matches.length === 0 && normalizedMatches.length === 1 && String(normalizedMatches[0].sku) !== sku) {
    status = "normalization_collision";
    reason = "normalization_collision";
  } else if (matches.length === 0) {
    status = "missing";
    reason = "missing_remote_product";
  }

  let detail = null;
  if (status === "verified") {
    const listedMatch = matches[0];
    const remoteId = String(listedMatch.id || "");
    if (audit?.giniProductId && String(audit.giniProductId) !== remoteId) {
      const byAuditId = await readRemoteById(credentials, audit.giniProductId);
      remoteGetCount += 1;
      if (byAuditId && String(byAuditId.id) !== remoteId) {
        status = "mismatch";
        reason = "remote_identity_mismatch";
      }
    }
    if (status === "verified") {
      detail = (await readRemoteById(credentials, remoteId)) || listedMatch;
      remoteGetCount += 1;
      if (!detail) {
        status = "missing";
        reason = "missing_remote_product";
      } else if (String(detail.sku || "") !== sku) {
        status = "mismatch";
        reason = "remote_sku_mismatch";
      } else if (audit?.matchStatus === "ambiguous") {
        status = "manual_review";
        reason = "audit_ambiguous";
      } else if (remoteHasGenuineVariants(detail)) {
        status = "remote_variants";
        reason = "remote_genuine_variants";
      }
    }
  } else if (audit?.giniProductId && status === "missing") {
    try {
      const byAuditId = await readRemoteById(credentials, audit.giniProductId);
      remoteGetCount += 1;
      if (byAuditId) {
        status = "mismatch";
        reason = "remote_identity_mismatch";
        detail = byAuditId;
      }
    } catch (err) {
      status = "lookup_failed";
      reason = err.code || "lookup_failed";
      lookupError = err;
    }
  }

  const confirmedAbsent = status === "missing";
  const lookupFailed = status === "lookup_failed";

  const protectionStatus =
    audit?.protectionStatus === "protected" || audit?.protectionStatus === "unknown"
      ? audit.protectionStatus
      : "unknown";

  return {
    ...local,
    remoteGetCount,
    remoteIdentity: {
      verified: status === "verified",
      confirmedAbsent,
      lookupFailed,
      status,
      reason,
      createBlocked: !confirmedAbsent,
      updateBlocked: status !== "verified",
      operatingMode: status === "verified" ? "update_existing" : confirmedAbsent ? "create_new" : "blocked",
      merchantId: local.merchant.merchantId,
      merchantName: local.merchant.merchantName,
      remoteProductId: detail?.id != null ? String(detail.id) : "",
      remoteSku: detail?.sku || "",
      remoteName: detail?.name || "",
      remoteVariants: Array.isArray(detail?.variants) ? detail.variants.length : 0,
      visibility: detail?.is_visible,
      protectionStatus,
      orderHistory: protectionStatus === "protected" ? "Protected" : "Unknown",
      auditReference: audit,
      identifiedByName: false,
      ...(lookupFailed ? lookupFailureFields(lookupError) : {}),
    },
    remoteDetail: detail
      ? {
          id: String(detail.id || ""),
          sku: detail.sku || "",
          name: detail.name || "",
          description: detail.description || "",
          price: detail.price,
          quantity: detail.quantity,
          security_stock: detail.security_stock,
          is_visible: detail.is_visible,
          category: detail.category || null,
          subcategory: detail.subcategory || null,
          product_brand: detail.product_brand || null,
          category_id: detail.category_id,
          subcategory_id: detail.subcategory_id,
          product_brand_id: detail.product_brand_id,
          variants: Array.isArray(detail.variants) ? detail.variants : [],
        }
      : null,
  };
}

function comparisonRows(local, remote) {
  const proposedPrice = local.pricing.finalPrice;
  const proposedQty = local.stock;
  const mappedCategory = local.taxonomy.giniCategoryName || local.taxonomy.giniCategoryId || "";
  const mappedSubcategory = local.taxonomy.giniSubcategoryName || local.taxonomy.giniSubcategoryId || "";
  const remoteCategory = remote?.category?.name || (remote?.category_id != null ? String(remote.category_id) : "");
  const remoteSubcategory =
    remote?.subcategory?.name || (remote?.subcategory_id != null ? String(remote.subcategory_id) : "");
  const remoteBrand = remote?.product_brand?.name || (remote?.product_brand_id != null ? String(remote.product_brand_id) : "");
  const categoryCheck = compareRemoteCategoryMapping({
    remoteAvailable: Boolean(remote),
    remoteCategoryId: remote?.category_id ?? remote?.category?.id,
    remoteSubcategoryId: remote?.subcategory_id ?? remote?.subcategory?.id,
    mappedCategoryId: local.taxonomy.giniCategoryId,
    mappedSubcategoryId: local.taxonomy.giniSubcategoryId,
  });
  return [
    { field: "title", current: remote?.name ?? null, proposed: local.product.title || null, writable: false },
    { field: "description", current: remote?.description ?? null, proposed: local.product.description || null, writable: false },
    { field: "sku", current: remote?.sku ?? null, proposed: remote?.sku ?? null, writable: false, preserved: true },
    { field: "giniProductId", current: remote?.id ?? null, proposed: remote?.id ?? null, writable: false, preserved: true },
    {
      field: "category",
      current: remoteCategory || null,
      proposed: remoteCategory || null,
      mapped: mappedCategory || null,
      writable: false,
      preserved: true,
      changed: categoryCheck.state === "mismatch" && categoryCheck.categoryMatch === false,
      verification: categoryCheck.state,
    },
    {
      field: "subcategory",
      current: remoteSubcategory || null,
      proposed: remoteSubcategory || null,
      mapped: mappedSubcategory || null,
      writable: false,
      preserved: true,
      changed: categoryCheck.state === "mismatch" && categoryCheck.subcategoryMatch === false,
      verification: categoryCheck.state,
    },
    { field: "brand", current: remoteBrand || null, proposed: remoteBrand || null, writable: false, preserved: true },
    { field: "price", current: remote?.price ?? null, proposed: proposedPrice, writable: true },
    { field: "quantity", current: remote?.quantity ?? null, proposed: proposedQty, writable: true },
    {
      field: "securityStock",
      current: remote?.security_stock ?? null,
      proposed: remote?.security_stock ?? null,
      writable: false,
      preserved: true,
    },
    {
      field: "visibility",
      current: remote?.is_visible ?? null,
      proposed: remote?.is_visible ?? null,
      writable: false,
      preserved: true,
    },
    {
      field: "commission",
      current: null,
      proposed: local.pricing.noRuleApplies ? "0%" : `${local.pricing.commissionPercentage}%`,
      writable: false,
    },
    { field: "finalPrice", current: remote?.price ?? null, proposed: proposedPrice, writable: true },
  ];
}

async function buildFingerprint(local, remote) {
  const revisions = await mappingRevisions(local.merchant.merchantId, await loadProduct(local.product.productId));
  return fingerprintOf({
    merchantId: local.merchant.merchantId,
    productId: local.product.productId,
    sku: local.sku,
    stock: local.stock,
    finalPrice: local.pricing.finalPrice,
    commissionPercentage: local.pricing.commissionPercentage,
    noRuleApplies: local.pricing.noRuleApplies,
    winningRuleId: local.pricing.winningRule?.id || "",
    remoteId: remote?.id || "",
    remoteSku: remote?.sku || "",
    remotePrice: remote?.price ?? null,
    remoteQuantity: remote?.quantity ?? null,
    remoteVisibility: remote?.is_visible ?? null,
    ...revisions,
  });
}

export async function previewGiniSyncOneProduct(productId, administrator = {}, options = {}) {
  const verified = await verifyGiniSyncOneRemote(productId);
  const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
  await assertRejectedAdoptionWriteAllowed(verified.merchant?.merchantId, {
    productId: verified.product?.productId || productId,
    sku: verified.sku,
    remoteGiniId: verified.remoteIdentity?.giniProductId || verified.remoteDetail?.id || "",
  });
  const requestedMode = options.mode || verified.remoteIdentity?.operatingMode || "blocked";
  if (requestedMode === "update_variants") {
    const { previewGiniSyncOneUpdateVariants } = await import("./giniSyncOneUpdateVariants.js");
    return previewGiniSyncOneUpdateVariants(productId, administrator);
  }
  if (requestedMode === "create_variants") {
    const { previewGiniSyncOneCreateVariants } = await import("./giniSyncOneCreateVariants.js");
    return previewGiniSyncOneCreateVariants(productId, administrator, options);
  }
  if (requestedMode === "create_new" || (requestedMode !== "update_existing" && verified.remoteIdentity?.confirmedAbsent)) {
    const { previewGiniSyncOneCreateFromRequest } = await import("./giniSyncOneCreate.js");
    return previewGiniSyncOneCreateFromRequest(productId, administrator, options);
  }
  const remote = verified.remoteDetail;
  const payload = {
    price: verified.pricing.finalPrice,
    quantity: verified.stock,
  };
  const comparison = comparisonRows(verified, remote);
  const blocked =
    verified.blocked ||
    !verified.remoteIdentity.verified ||
    verified.pricing.priceReview ||
    payload.price == null ||
    payload.quantity == null;
  const fingerprint = await buildFingerprint(verified, remote);
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
  const preview = await GiniSyncOnePreview.create({
    merchantId: verified.merchant.merchantId,
    brownstoreProductId: verified.product.productId,
    remoteProductId: verified.remoteIdentity.remoteProductId,
    sku: verified.sku,
    fingerprint,
    status: blocked ? "preview_only" : "ready_for_confirmation",
    payload,
    comparison,
    localValidation: {
      checks: verified.checks,
      blocked: verified.blocked,
      noRuleApplies: verified.noRuleApplies,
      pricing: verified.pricing,
    },
    remoteIdentity: verified.remoteIdentity,
    expiresAt,
    createdBy: String(administrator.id || ""),
  });

  const attempt = await GiniSyncOneAttempt.create({
    merchantId: verified.merchant.merchantId,
    brownstoreProductId: verified.product.productId,
    remoteProductId: verified.remoteIdentity.remoteProductId,
    sku: verified.sku,
    previewId: String(preview._id),
    previewTimestamp: preview.createdAt,
    approvedFields: [],
    before: { price: remote?.price ?? null, quantity: remote?.quantity ?? null, visibility: remote?.is_visible ?? null },
    after: { price: payload.price, quantity: payload.quantity, visibility: remote?.is_visible ?? null },
    requestStatus: blocked ? "preview_only" : "ready_for_confirmation",
    verificationResult: blocked ? "blocked" : "preview_ready",
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    startedAt: new Date(),
    finishedAt: new Date(),
  });

  return {
    previewId: String(preview._id),
    expiresAt,
    status: preview.status,
    blocked,
    merchant: verified.merchant,
    product: verified.product,
    checks: verified.checks,
    pricing: verified.pricing,
    noRuleApplies: verified.noRuleApplies,
    requiresNoRuleAcknowledgment: verified.requiresNoRuleAcknowledgment,
    remoteIdentity: verified.remoteIdentity,
    comparison,
    remoteCategoryCheck: compareRemoteCategoryMapping({
      remoteAvailable: Boolean(remote),
      remoteCategoryId: remote?.category_id ?? remote?.category?.id,
      remoteSubcategoryId: remote?.subcategory_id ?? remote?.subcategory?.id,
      mappedCategoryId: verified.taxonomy?.giniCategoryId,
      mappedSubcategoryId: verified.taxonomy?.giniSubcategoryId,
    }),
    payload,
    approvedFields: APPROVED_FIELDS,
    visibilityUnchanged: true,
    createsProduct: false,
    confirmation: {
      merchantId: verified.merchant.merchantId,
      merchantName: verified.merchant.merchantName,
      brownstoreProductId: verified.product.productId,
      brownstoreName: verified.product.name,
      remoteProductId: verified.remoteIdentity.remoteProductId,
      sku: verified.sku,
      currentPrice: remote?.price ?? null,
      proposedPrice: payload.price,
      currentStock: remote?.quantity ?? null,
      proposedStock: payload.quantity,
      noNewProduct: true,
      visibilityUnchanged: true,
    },
    attempt: publicAttempt(attempt),
  };
}

async function loadFreshPreview(previewId) {
  const preview = await GiniSyncOnePreview.findById(previewId);
  if (!preview) fail("Update preview was not found.", 404, "missing_preview");
  if (preview.consumedAt) fail("This preview was already used.", 409, "duplicate_submission");
  if (preview.expiresAt.getTime() <= Date.now()) fail("This preview has expired. Generate a new preview.", 409, "expired_preview");
  if (preview.status !== "ready_for_confirmation") {
    fail("This preview is not ready for confirmation.", 409, "preview_not_ready");
  }
  return preview;
}

function preservedFieldCheck(beforeValue, afterValue) {
  if (beforeValue == null || beforeValue === "" || afterValue == null || afterValue === "") return "unavailable";
  return String(beforeValue) === String(afterValue) ? "verified" : "changed";
}

async function verifyApplied(credentials, remoteProductId, payload, visibility, before = {}) {
  const detail = await readRemoteById(credentials, remoteProductId);
  if (!detail) {
    return { ok: false, uncertain: true, detail: null, reason: "readback_missing" };
  }
  const priceOk = asMoney(detail.price) === asMoney(payload.price);
  const qtyOk = asInt(detail.quantity) === asInt(payload.quantity);
  const visibilityOk = detail.is_visible === visibility || String(detail.is_visible) === String(visibility);
  const preserved = {
    productId: preservedFieldCheck(before.remoteProductId || remoteProductId, detail.id),
    sku: preservedFieldCheck(before.sku, detail.sku),
    category: preservedFieldCheck(before.categoryId, detail.category_id ?? detail.category?.id),
    subcategory: preservedFieldCheck(before.subcategoryId, detail.subcategory_id ?? detail.subcategory?.id),
    visibility: preservedFieldCheck(visibility, detail.is_visible),
    image: preservedFieldCheck(before.image, detail.image || detail.images?.[0] || ""),
    variants: Array.isArray(before.variants)
      ? before.variants.length === (Array.isArray(detail.variants) ? detail.variants.length : 0)
        ? "verified"
        : "changed"
      : "unavailable",
  };
  const preservedChanged = Object.values(preserved).includes("changed");
  return {
    ok: priceOk && qtyOk && visibilityOk && !preservedChanged,
    uncertain: false,
    detail,
    preserved,
    reason: !priceOk || !qtyOk ? "readback_mismatch" : preservedChanged ? "preserved_field_changed" : visibilityOk ? "verified" : "visibility_changed",
  };
}

export async function confirmGiniSyncOneUpdate(input = {}, administrator = {}, options = {}) {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeNoCreate !== true) {
    fail("Confirm that no new Gini product will be created.", 400, "confirmation_required");
  }
  if (input.acknowledgeVisibilityUnchanged !== true) {
    fail("Confirm that visibility will remain unchanged.", 400, "confirmation_required");
  }

  let preview = await loadFreshPreview(input.previewId);
  const merchant = await currentMerchant();
  if (merchant.merchantId !== preview.merchantId) fail("Merchant isolation check failed.", 409, "merchant_mismatch");

  const lockKey = `${preview.merchantId}:${preview.brownstoreProductId}`;
  if (updateLocks.has(lockKey)) fail("An update for this product is already in progress.", 409, "concurrent_update");
  updateLocks.add(lockKey);
  const lockOwner = String(options.lockOwner || giniSyncOneLockOwner(preview.brownstoreProductId));
  let writeLock;
  let claimedPreview = preview;
  let attempt;
  try {
    const sending = await GiniSyncOneAttempt.findOne({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      requestStatus: "sending",
    }).lean();
    if (sending) fail("An update for this product is already in progress.", 409, "concurrent_update");
    writeLock = await acquireGiniProductWriteLock({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      sku: preview.sku,
      owner: lockOwner,
      jobId: options.jobId || "",
    });
    claimedPreview = await claimReadyGiniPreview(preview._id);
    preview = claimedPreview;
    const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
    await assertRejectedAdoptionWriteAllowed(preview.merchantId, {
      productId: preview.brownstoreProductId,
      sku: preview.sku,
      remoteGiniId: preview.remoteGiniId || preview.giniProductId || "",
    });
    await assertGiniSkuWriteAllowed(preview.merchantId, preview.sku);
    const local = await validateGiniSyncOneProduct(preview.brownstoreProductId);
    if (local.blocked) fail("Local validation failed. Generate a new preview.", 409, "validation_failed");
    if (local.noRuleApplies && input.acknowledgeNoCommissionRule !== true) {
      fail("Acknowledge the 0% commission before this test update.", 400, "no_rule_acknowledgment_required");
    }
    const verified = await verifyGiniSyncOneRemote(preview.brownstoreProductId);
    if (verified.remoteIdentity.lookupFailed) {
      await expireGiniPreviewAfterLookupFailure(claimedPreview);
      const lookupErr = new GiniClientError("Remote lookup failed. Generate a new preview after revalidation.", {
        status: 409,
        code: verified.remoteIdentity.reason === "rate_limited" ? "rate_limited" : "lookup_failed",
      });
      lookupErr.retryAfter = verified.remoteIdentity.retryAfter;
      lookupErr.retryAt = verified.remoteIdentity.retryAt;
      throw lookupErr;
    }
    if (!verified.remoteIdentity.verified) {
      fail("Remote identity could not be revalidated.", 409, "identity_failed");
    }
    if (
      verified.remoteIdentity.remoteProductId !== preview.remoteProductId ||
      verified.sku !== preview.sku ||
      verified.remoteIdentity.remoteSku !== preview.sku
    ) {
      fail("Remote product identity changed after the preview.", 409, "identity_changed");
    }
    const fingerprint = await buildFingerprint(verified, verified.remoteDetail);
    if (fingerprint !== preview.fingerprint) {
      fail("The preview is no longer current. Generate a new preview.", 409, "preview_changed");
    }

    const payload = {
      price: local.pricing.finalPrice,
      quantity: local.stock,
    };
    if (payload.price !== preview.payload.price || payload.quantity !== preview.payload.quantity) {
      fail("Source price or stock changed after the preview.", 409, "preview_changed");
    }

    claimedPreview.consumedAt = new Date();
    claimedPreview.status = "sending";
    await claimedPreview.save();
    preview.consumedAt = claimedPreview.consumedAt;
    preview.status = claimedPreview.status;

    attempt = await GiniSyncOneAttempt.create({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      remoteProductId: preview.remoteProductId,
      sku: preview.sku,
      previewId: String(preview._id),
      previewTimestamp: preview.createdAt,
      approvedFields: APPROVED_FIELDS,
      before: {
        price: verified.remoteDetail?.price ?? null,
        quantity: verified.remoteDetail?.quantity ?? null,
        visibility: verified.remoteDetail?.is_visible ?? null,
      },
      after: {
        price: payload.price,
        quantity: payload.quantity,
        visibility: verified.remoteDetail?.is_visible ?? null,
      },
      requestStatus: "sending",
      administratorId: String(administrator.id || ""),
      administratorEmail: String(administrator.email || ""),
      startedAt: new Date(),
    });

    const credentials = await resolveGiniCredentials();
    const visibility = verified.remoteDetail?.is_visible;
    let writeResult = null;
    try {
      await assertGiniSkuWriteAllowed(preview.merchantId, preview.sku);
      writeResult = await giniPatchProductStock(
        { ...credentials, timeoutMs: 15000 },
        preview.remoteProductId,
        payload
      );
    } catch (err) {
      const timedOut = isUncertainGiniWrite(err);
      if (timedOut) {
        const readback = await verifyApplied(credentials, preview.remoteProductId, payload, visibility, {
          remoteProductId: preview.remoteProductId,
          sku: preview.sku,
          categoryId: verified.remoteDetail?.category_id ?? verified.remoteDetail?.category?.id,
          subcategoryId: verified.remoteDetail?.subcategory_id ?? verified.remoteDetail?.subcategory?.id,
          image: verified.remoteDetail?.image || verified.remoteDetail?.images?.[0] || "",
          variants: verified.remoteDetail?.variants,
        }).catch(() => ({
          ok: false,
          uncertain: true,
          detail: null,
          reason: "timeout_readback_failed",
        }));
        attempt.requestStatus = readback.ok ? "verified_success" : "uncertain_outcome";
        attempt.verificationResult = readback.ok
          ? "verified_after_timeout"
          : err?.code === "edge_blocked"
            ? "uncertain_edge_blocked"
            : "uncertain_timeout";
        attempt.errorMessage = sanitizeGiniText(err.message);
        attempt.finishedAt = new Date();
        if (readback.detail) {
          attempt.after = {
            price: readback.detail.price,
            quantity: readback.detail.quantity,
            visibility: readback.detail.is_visible,
            preserved: readback.preserved || null,
          };
        }
        if (readback.ok) {
          attempt.verificationEvidence = {
            before: {
              price: attempt.before?.price ?? null,
              quantity: attempt.before?.quantity ?? null,
              visibility: attempt.before?.visibility ?? null,
            },
            after: attempt.after || {},
          };
        }
        await attempt.save();
        claimedPreview.status = attempt.requestStatus;
        await claimedPreview.save();
        preview.status = claimedPreview.status;
        const persistence = await persistVerifiedUpdateBaseline(preview, attempt, "update_existing");
        return {
          status: attempt.requestStatus,
          verified: readback.ok,
          retried: false,
          remoteProductId: preview.remoteProductId,
          persisted: persistence.persisted === true,
          persistence,
          attempt: publicAttempt(attempt),
        };
      }
      attempt.requestStatus = "failed";
      attempt.verificationResult = "write_failed";
      attempt.errorMessage = sanitizeGiniText(err.message);
      attempt.finishedAt = new Date();
      await attempt.save();
      claimedPreview.status = "failed";
      await claimedPreview.save();
      preview.status = claimedPreview.status;
      throw err;
    }

    attempt.requestStatus = "accepted_or_queued";
    attempt.verificationResult = "accepted";
    await attempt.save();

    const acceptedPrice = writeResult?.json?.data?.price;
    const acceptedQty = writeResult?.json?.data?.quantity;
    const readback = await verifyApplied(credentials, preview.remoteProductId, payload, visibility, {
      remoteProductId: preview.remoteProductId,
      sku: preview.sku,
      categoryId: verified.remoteDetail?.category_id ?? verified.remoteDetail?.category?.id,
      subcategoryId: verified.remoteDetail?.subcategory_id ?? verified.remoteDetail?.subcategory?.id,
      image: verified.remoteDetail?.image || verified.remoteDetail?.images?.[0] || "",
      variants: verified.remoteDetail?.variants,
    });
    if (readback.ok) {
      attempt.requestStatus = "verified_success";
      attempt.verificationResult = "verified";
      attempt.after = {
        price: readback.detail.price,
        quantity: readback.detail.quantity,
        visibility: readback.detail.is_visible,
        preserved: readback.preserved || null,
      };
      attempt.verificationEvidence = {
        before: {
          price: attempt.before?.price ?? null,
          quantity: attempt.before?.quantity ?? null,
          visibility: attempt.before?.visibility ?? null,
        },
        after: attempt.after,
      };
    } else if (writeResult?.httpStatus === 202) {
      attempt.requestStatus = "accepted_or_queued";
      attempt.verificationResult = "queued_unverified";
    } else {
      attempt.requestStatus = "failed";
      attempt.verificationResult = readback.reason;
      attempt.errorMessage = "The remote product was re-read, but the applied price or quantity did not match the approved values.";
    }
    if (acceptedPrice != null || acceptedQty != null) {
      attempt.after = {
        ...(attempt.after || {}),
        acceptedPrice: acceptedPrice ?? null,
        acceptedQuantity: acceptedQty ?? null,
      };
    }
    if (attempt.requestStatus === "verified_success") {
      attempt.verificationEvidence = {
        before: {
          price: attempt.before?.price ?? null,
          quantity: attempt.before?.quantity ?? null,
          visibility: attempt.before?.visibility ?? null,
        },
        after: attempt.after || {},
      };
    }
    attempt.finishedAt = new Date();
    await attempt.save();
    claimedPreview.status = attempt.requestStatus;
    await claimedPreview.save();
    preview.status = claimedPreview.status;
    const persistence = await persistVerifiedUpdateBaseline(preview, attempt, "update_existing");
    return {
      status: attempt.requestStatus,
      verified: attempt.requestStatus === "verified_success",
      retried: false,
      remoteProductId: preview.remoteProductId,
      persisted: persistence.persisted === true,
      persistence,
      attempt: publicAttempt(attempt),
    };
  } catch (err) {
    if (attempt && attempt.requestStatus === "sending") {
      attempt.requestStatus = "failed";
      attempt.errorMessage = sanitizeGiniText(err.message);
      attempt.finishedAt = new Date();
      await attempt.save();
    }
    throw err;
  } finally {
    await releaseGiniPreviewClaim(claimedPreview);
    updateLocks.delete(lockKey);
    if (writeLock && writeLock.created !== false) {
      await releaseGiniProductWriteLock({
        merchantId: preview.merchantId,
        brownstoreProductId: preview.brownstoreProductId,
        owner: lockOwner,
      });
    }
  }
}

async function persistVerifiedUpdateBaseline(preview, attempt, action) {
  if (attempt?.requestStatus !== "verified_success") {
    return { persisted: false, reason: "not_verified" };
  }
  return persistVerifiedSyncOneUpdate({
    merchantId: preview.merchantId,
    productId: preview.brownstoreProductId,
    remoteGiniId: preview.remoteProductId,
    sku: preview.sku,
    attemptId: String(attempt._id),
    action,
  });
}

function previewExpired(preview) {
  return Boolean(preview?.expiresAt && new Date(preview.expiresAt).getTime() <= Date.now());
}

function historyDisplayStatus(row, preview, completedAttempt) {
  if (preview?.consumedAt && row.requestStatus === "ready_for_confirmation") {
    if (completedAttempt?.requestStatus === "verified_success" || preview.status === "verified_success") {
      return "completed";
    }
    return "consumed";
  }
  if (row.requestStatus === "ready_for_confirmation" && previewExpired(preview) && !preview?.consumedAt) {
    return "expired";
  }
  return row.requestStatus;
}

export async function listGiniSyncOneAttempts(query = {}) {
  const merchant = await currentMerchant();
  const limit = Math.min(24, Math.max(1, Number(query.limit) || 12));
  const rows = await GiniSyncOneAttempt.find({ merchantId: merchant.merchantId })
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
  const previewIds = [...new Set(rows.map((row) => String(row.previewId || "")).filter(Boolean))];
  const [previews, relatedAttempts] = previewIds.length
    ? await Promise.all([
        GiniSyncOnePreview.find({ _id: { $in: previewIds } }).lean(),
        GiniSyncOneAttempt.find({
          merchantId: merchant.merchantId,
          previewId: { $in: previewIds },
        }).lean(),
      ])
    : [[], []];
  const previewById = new Map(previews.map((row) => [String(row._id), row]));
  const completedByPreview = new Map();
  for (const row of relatedAttempts) {
    if (row.requestStatus === "verified_success") completedByPreview.set(String(row.previewId), row);
  }
  return {
    attempts: rows.map((row) => {
      const preview = previewById.get(String(row.previewId || ""));
      const completed = completedByPreview.get(String(row.previewId || ""));
      const consumed = Boolean(preview?.consumedAt);
      const expired = previewExpired(preview);
      return {
        ...publicAttempt(row),
        persistedStatus: row.requestStatus,
        displayStatus: historyDisplayStatus(row, preview, completed),
        consumed,
        expired,
        confirmable:
          row.requestStatus === "ready_for_confirmation" &&
          !consumed &&
          !expired &&
          preview?.status === "ready_for_confirmation",
        remoteProductId: row.remoteProductId || completed?.remoteProductId || preview?.remoteProductId || "",
      };
    }),
  };
}
