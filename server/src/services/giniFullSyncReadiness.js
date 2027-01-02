import crypto from "node:crypto";
import { GiniAttributeSnapshot } from "../models/GiniAttributeSnapshot.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniCategorySnapshot } from "../models/GiniCategorySnapshot.js";
import { GiniCollectionMapping } from "../models/GiniCollectionMapping.js";
import { GiniColorMapping } from "../models/GiniColorMapping.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSizeMapping } from "../models/GiniSizeMapping.js";
import { GiniVariantSku } from "../models/GiniVariantSku.js";
import { GiniVendorMapping } from "../models/GiniVendorMapping.js";
import { Product } from "../models/Product.js";
import { loadGiniCommissionRules, previewGiniProductPrice, previewGiniVariantPrices } from "../utils/giniPricing.js";
import {
  effectiveParentSku,
  productAvailability,
  productImage,
  productStock,
} from "../utils/giniSkuGroups.js";
import { normalizeGiniSku, productDisplayName, vendorFromProduct } from "../utils/giniSkuMatch.js";
import {
  classifyProductShape,
  isSupportedVariantShape,
  planProductVariants,
  productHasGenuineSizeDimension,
  productHasGenuineVariants,
  validateGiniSku,
  validateVariantImage,
  variantShapeRequiresColor,
  variantShapeRequiresSize,
} from "../utils/giniVariantPlan.js";
import { plannedSourceRows, variantImagesAreValid } from "../utils/giniVariantRows.js";
import { GiniClientError, giniGetProduct, giniListProducts } from "./giniClient.js";
import { rethrowIfRateLimited } from "./giniRateLimit.js";
import { rethrowIfEdgeBlocked } from "./giniEdgeBlock.js";
import {
  listAllGiniProductVariants,
  parentDerivedFromVariants,
  resolveExistingVariantIdentities,
} from "./giniVariantIdentity.js";
import {
  compareRemoteCategoryMapping,
  inspectCollectionMapping,
  loadBrownstoreCollections,
} from "./giniCollectionMapping.js";
import {
  collectionEligibility,
  loadEligibilityContext,
  skuConflicts,
  vendorEligibility,
} from "./giniVariantMapping.js";
import { loadLiveVendorMappingContext } from "./giniVendorMapping.js";

export const PRODUCT_SELECT =
  "_id ibsherId itemCode sku name description price discountPrice ibsherDiscountPrice isActive variants overrides createdBy category subCategory collectionName brand updatedAt";

export const PROPOSED_ACTIONS = [
  "READY_TO_CREATE_SIMPLE",
  "READY_TO_UPDATE_SIMPLE",
  "READY_TO_CREATE_COLOR_VARIANTS",
  "READY_TO_UPDATE_COLOR_VARIANTS",
  "READY_TO_CREATE_SIZE_VARIANTS",
  "READY_TO_UPDATE_SIZE_VARIANTS",
  "READY_TO_CREATE_COLOR_SIZE_VARIANTS",
  "READY_TO_UPDATE_COLOR_SIZE_VARIANTS",
  "UP_TO_DATE",
  "BLOCKED",
  "REMOTE_VERIFICATION_REQUIRED",
  "UNSUPPORTED_OPERATION",
];

export const REMOTE_STATES = [
  "verified_remote_identity",
  "provisional_audit_match",
  "verified_parent_sku_absence",
  "ambiguous_match",
  "remote_lookup_failed",
  "remote_verification_pending",
];

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function localizedText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  return String(value.en || value.ku || value.ar || "").trim();
}

function wordCount(text) {
  return String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function entityId(value) {
  if (value == null) return "";
  if (typeof value === "object") return String(value._id || value.id || "");
  return String(value);
}

function entityName(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  return localizedText(value.name || value);
}

function addCheck(checks, blockers, id, ok, reason = "") {
  checks.push({ id, ok: Boolean(ok), reason: ok ? "" : reason });
  if (!ok && reason) blockers.add(reason);
}

export function classifyPreviewProductType(product) {
  const shape = classifyProductShape(product);
  if (shape === "simple" || (shape === "missing_variants" && !productHasGenuineVariants(product))) {
    return "simple";
  }
  if (shape === "color_only") return "color_only";
  if (shape === "color_size") return "color_size";
  if (shape === "size_only") return "size_only";
  if (shape === "ambiguous") return "ambiguous";
  return "unsupported";
}

export function productTypeLabel(type) {
  if (type === "color_only") return "Color-only variant product";
  if (type === "color_size") return "Color-and-size variant product";
  if (type === "size_only") return "Size-only variant product";
  if (type === "ambiguous") return "Ambiguous variant structure";
  if (type === "unsupported") return "Unsupported or invalid variant structure";
  return "Simple product";
}

export function normalizeScope(input = {}) {
  const vendorIds = [...new Set((input.vendorIds || []).map((item) => String(item || "").trim()).filter(Boolean))];
  const categoryIds = [...new Set((input.categoryIds || []).map((item) => String(item || "").trim()).filter(Boolean))];
  const subcategoryIds = [...new Set((input.subcategoryIds || []).map((item) => String(item || "").trim()).filter(Boolean))];
  const collectionIds = [...new Set((input.collectionIds || []).map((item) => String(item || "").trim()).filter(Boolean))];
  const productTypes = ["simple", "variants"].includes(input.productTypes) ? input.productTypes : "all";
  const entireCatalog =
    input.entireCatalog !== false &&
    !vendorIds.length &&
    !categoryIds.length &&
    !subcategoryIds.length &&
    !collectionIds.length &&
    productTypes === "all";
  return { entireCatalog, vendorIds, categoryIds, subcategoryIds, collectionIds, productTypes };
}

export function productMatchesScope(product, scope) {
  const vendorId = String(product?.createdBy?._id || product?.createdBy?.id || "");
  const categoryId = entityId(product?.category);
  const subcategoryId = entityId(product?.subCategory);
  const collectionId = entityId(product?.collectionName);
  if (scope.vendorIds.length && !scope.vendorIds.includes(vendorId)) return false;
  if (scope.categoryIds.length && !scope.categoryIds.includes(categoryId)) return false;
  if (scope.subcategoryIds.length && !scope.subcategoryIds.includes(subcategoryId)) return false;
  if (scope.collectionIds.length && !scope.collectionIds.includes(collectionId)) return false;
  const type = classifyPreviewProductType(product);
  if (scope.productTypes === "simple" && type !== "simple") return false;
  if (scope.productTypes === "variants" && type === "simple") return false;
  return true;
}

function mappingRevisionStamp(context, { includeTaxonomy = true } = {}) {
  const groups = [...(context.groupsByKey?.values() || [])]
    .map((row) => `${row.groupKey}:${row.fingerprint || ""}:${row.candidateCount || 0}`)
    .sort();
  const vendors = [...context.vendorByKey.values()]
    .map((row) => `${row.groupKey}:${row.revision}:${row.status}:${row.selectedProductId}`)
    .sort();
  const collections = [...context.collectionById.values()]
    .map((row) => `${row.brownCollectionId}:${row.revision}:${row.status}`)
    .sort();
  const colors = [...context.colorByKey.values()]
    .map((row) => `${row.colorKey}:${row.revision}:${row.status}:${row.giniColorValue}`)
    .sort();
  const sizes = [...context.sizeByKey.values()]
    .map((row) => `${row.sizeKey}:${row.revision}:${row.status}:${row.giniSizeValue}`)
    .sort();
  const skus = [...context.skuByIdentity.values()]
    .map((row) => `${row.productId}:${row.variantId}:${row.sizeId}:${row.status}:${row.approvedSku}:${row.revision}`)
    .sort();
  const payload = { groups, vendors, collections, colors, sizes, skus };
  if (includeTaxonomy) payload.taxonomy = context.categorySnapshotStamp || "";
  return fingerprintOf(payload);
}

function categoryIndexFromSnapshot(snapshot) {
  const categories = new Map();
  for (const category of snapshot?.categories || []) {
    const children = new Map((category.subcategories || []).map((child) => [String(child.id), child]));
    categories.set(String(category.id), { ...category, children });
  }
  return categories;
}

function previewCollectionValidity(product, context) {
  const stored = collectionEligibility(product, context.eligibility);
  if (!stored.eligible) return stored;
  const collectionId = String(product?.collectionName?._id || "").trim();
  const source = context.brownCollections?.get(collectionId);
  const mapping = context.eligibility.collectionById.get(collectionId);
  const inspected = inspectCollectionMapping(mapping, source, context.categorySnapshot);
  if (!inspected.eligible) {
    return {
      eligible: false,
      reason: inspected.reasons.includes("mixed_hierarchy_review_required")
        ? "mixed_hierarchy_review_required"
        : inspected.reasons.includes("collection_mapping_unverified")
          ? "collection_mapping_unverified"
          : inspected.reasons.includes("brown_collection_unavailable")
            ? "brown_collection_unavailable"
            : "stale_collection_mapping",
      staleReasons: inspected.reasons,
      giniCategoryId: mapping?.giniCategoryId || "",
      giniSubcategoryId: mapping?.giniSubcategoryId || "",
    };
  }
  return {
    ...stored,
    giniCategoryId: mapping?.giniCategoryId || "",
    giniSubcategoryId: mapping?.giniSubcategoryId || "",
    revision: mapping?.revision || 1,
  };
}

function remoteCategoryReport(result, detail, context) {
  const mappedCategoryId = result?.mappingStatus?.collection?.giniCategoryId || "";
  const mappedSubcategoryId = result?.mappingStatus?.collection?.giniSubcategoryId || "";
  return compareRemoteCategoryMapping({
    remoteAvailable: Boolean(detail),
    remoteCategoryId: detail?.category_id ?? detail?.category?.id,
    remoteSubcategoryId: detail?.subcategory_id ?? detail?.subcategory?.id,
    mappedCategoryId,
    mappedSubcategoryId,
  });
}


function commissionRevisionStamp(rules) {
  return fingerprintOf(
    (rules || [])
      .map((rule) => `${rule._id}:${rule.scope}:${rule.targetId}:${rule.percentage}:${rule.isActive !== false}:${rule.updatedAt || ""}`)
      .sort()
  );
}

function sourceFingerprint(product, extras = {}) {
  return fingerprintOf({
    id: String(product._id),
    sku: effectiveParentSku(product),
    price: product.price,
    discountPrice: product.discountPrice,
    ibsherDiscountPrice: product.ibsherDiscountPrice,
    isActive: product.isActive,
    overrides: product.overrides || {},
    variants: product.variants || [],
    collectionId: entityId(product.collectionName),
    vendorId: String(product?.createdBy?._id || ""),
    updatedAt: product.updatedAt || "",
    ...extras,
  });
}

async function latestAuditId(merchantId) {
  const current = await GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).lean();
  if (current?._id && (current.catalogReady || current.uniqueCount > 0 || current.page > 0)) {
    return String(current._id);
  }
  return "";
}

let previewContextCache = null;
let previewContextLoads = 0;
let previewContextHits = 0;
let previewContextIdentityRefreshes = 0;
let previewContextCacheEnabled = true;

export function previewContextCacheStats() {
  return { loads: previewContextLoads, hits: previewContextHits, identityRefreshes: previewContextIdentityRefreshes };
}

export function resetPreviewContextCache() {
  previewContextCache = null;
  previewContextLoads = 0;
  previewContextHits = 0;
  previewContextIdentityRefreshes = 0;
  publishedAdoptionContext = null;
  adoptionGeneration = 0;
}

export function setPreviewContextCacheEnabled(value) {
  previewContextCacheEnabled = value !== false;
  if (!previewContextCacheEnabled) previewContextCache = null;
}

async function previewContextStamp(merchantId) {
  const [productCount, latestProduct, mappingCount, latestMapping, vendorCount, latestVendor, colorCount, latestColor, sizeCount, latestSize, skuCount, latestSku, identityCount, latestIdentity, commissionCount, latestCommission, audit, category, attributes] =
    await Promise.all([
      Product.countDocuments(),
      Product.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
      GiniCollectionMapping.find({ merchantId, platform: "gini" }).countDocuments(),
      GiniCollectionMapping.findOne({ merchantId, platform: "gini" }).sort({ updatedAt: -1 }).select("updatedAt revision status").lean(),
      GiniVendorMapping.find({ merchantId, platform: "gini" }).countDocuments(),
      GiniVendorMapping.findOne({ merchantId, platform: "gini" }).sort({ updatedAt: -1 }).select("updatedAt revision status").lean(),
      GiniColorMapping.find({ merchantId, platform: "gini" }).countDocuments(),
      GiniColorMapping.findOne({ merchantId, platform: "gini" }).sort({ updatedAt: -1 }).select("updatedAt revision").lean(),
      GiniSizeMapping.find({ merchantId, platform: "gini" }).countDocuments(),
      GiniSizeMapping.findOne({ merchantId, platform: "gini" }).sort({ updatedAt: -1 }).select("updatedAt revision").lean(),
      GiniVariantSku.find({ merchantId, platform: "gini" }).countDocuments(),
      GiniVariantSku.findOne({ merchantId, platform: "gini" }).sort({ updatedAt: -1 }).select("updatedAt revision").lean(),
      GiniProductIdentity.countDocuments({ merchantId }),
      GiniProductIdentity.findOne({ merchantId }).sort({ updatedAt: -1 }).select("updatedAt").lean(),
      loadGiniCommissionRules({ activeOnly: false }).then((rules) => rules.length),
      loadGiniCommissionRules({ activeOnly: false }).then((rules) =>
        rules.reduce((latest, row) => {
          const stamp = row.updatedAt ? new Date(row.updatedAt).toISOString() : "";
          return stamp > latest ? stamp : latest;
        }, "")
      ),
      GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).select("updatedAt status catalogComplete uniqueCount").lean(),
      GiniCategorySnapshot.findOne({ merchantId }).select("updatedAt refreshedAt").lean(),
      GiniAttributeSnapshot.findOne({ merchantId }).select("updatedAt refreshedAt").lean(),
    ]);
  return [
    merchantId,
    productCount,
    latestProduct?.updatedAt ? new Date(latestProduct.updatedAt).toISOString() : "",
    mappingCount,
    latestMapping?.updatedAt ? new Date(latestMapping.updatedAt).toISOString() : "",
    latestMapping?.revision || 0,
    vendorCount,
    latestVendor?.updatedAt ? new Date(latestVendor.updatedAt).toISOString() : "",
    colorCount,
    latestColor?.updatedAt ? new Date(latestColor.updatedAt).toISOString() : "",
    sizeCount,
    latestSize?.updatedAt ? new Date(latestSize.updatedAt).toISOString() : "",
    skuCount,
    latestSku?.updatedAt ? new Date(latestSku.updatedAt).toISOString() : "",
    identityCount,
    latestIdentity?.updatedAt ? new Date(latestIdentity.updatedAt).toISOString() : "",
    commissionCount,
    latestCommission,
    audit?.updatedAt ? new Date(audit.updatedAt).toISOString() : "",
    audit?.status || "",
    category?.refreshedAt ? new Date(category.refreshedAt).toISOString() : "",
    attributes?.refreshedAt ? new Date(attributes.refreshedAt).toISOString() : "",
  ].join("|");
}

async function previewContextStampParts(merchantId) {
  const stamp = await previewContextStamp(merchantId);
  const parts = stamp.split("|");
  const identityStamp = `${parts[14] || ""}|${parts[15] || ""}`;
  const baseStamp = [...parts.slice(0, 14), ...parts.slice(16)].join("|");
  return { stamp, baseStamp, identityStamp };
}

let adoptionRefreshChain = Promise.resolve();
let publishedAdoptionContext = null;
let adoptionGeneration = 0;

async function adoptionCatalogProductStamp() {
  const rows = await Product.aggregate([
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        latest: { $max: "$updatedAt" },
        stampSum: { $sum: { $ifNull: [{ $toLong: "$updatedAt" }, 0] } },
      },
    },
  ]);
  if (!rows[0] && (await Product.countDocuments()) > 0) return null;
  const products = rows[0] || {};
  return [products.count || 0, products.latest || "", products.stampSum || 0].join(":");
}

async function adoptionIdentityStamp(merchantId) {
  const rows = await GiniProductIdentity.aggregate([
    { $match: { merchantId: String(merchantId || "") } },
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        latest: { $max: "$updatedAt" },
        stampSum: { $sum: { $ifNull: [{ $toLong: "$updatedAt" }, 0] } },
      },
    },
  ]);
  const identities = rows[0] || {};
  return [identities.count || 0, identities.latest || "", identities.stampSum || 0].join(":");
}

export async function adoptionInspectionStampParts(merchantId) {
  const preview = await previewContextStampParts(merchantId);
  try {
    const productStamp = await adoptionCatalogProductStamp();
    const identityStamp = await adoptionIdentityStamp(merchantId);
    if (productStamp == null || identityStamp == null) {
      return { ...preview, reliable: false };
    }
    return {
      reliable: true,
      stamp: `${preview.stamp}|${productStamp}|${identityStamp}`,
      baseStamp: `${preview.baseStamp}|${productStamp}`,
      identityStamp,
    };
  } catch {
    return { ...preview, reliable: false };
  }
}

function stampAdoptionContext(context, parts, generation) {
  if (!context) return context;
  context.adoptionStamp = parts.stamp;
  context.adoptionBaseStamp = parts.baseStamp;
  context.adoptionIdentityStamp = parts.identityStamp;
  context.adoptionGeneration = generation;
  context.adoptionReliable = parts.reliable === true;
  return context;
}

function cloneAdoptionContext(context) {
  if (!context) return context;
  return {
    ...context,
    eligibility: context.eligibility ? { ...context.eligibility } : context.eligibility,
  };
}

async function refreshAdoptionIdentities(merchantId, context) {
  const identities = await GiniProductIdentity.find({ merchantId }).lean();
  context.identities = identities;
  context.identityByProduct = new Map(identities.map((row) => [String(row.brownstoreProductId), row]));
  context.identityBySku = new Map(identities.map((row) => [normalizeGiniSku(row.sku), row]));
  context.identityByRemoteId = new Map(identities.map((row) => [String(row.giniProductId), row]));
  if (context.eligibility) context.eligibility.identityBySku = context.identityBySku;
  return context;
}

async function refreshAdoptionInspectionContextLocked(merchantId, context = null) {
  const key = String(merchantId || "");
  if (!key) return context || {};
  const parts = await adoptionInspectionStampParts(key);
  const current =
    publishedAdoptionContext && String(publishedAdoptionContext.merchantId || "") === key
      ? publishedAdoptionContext
      : context && String(context.merchantId || "") === key
        ? context
        : null;

  if (parts.reliable && current?.adoptionStamp === parts.stamp && current?.adoptionGeneration) {
    return current;
  }

  if (
    parts.reliable &&
    current &&
    current.adoptionBaseStamp === parts.baseStamp &&
    current.adoptionIdentityStamp !== parts.identityStamp
  ) {
    const next = cloneAdoptionContext(current);
    await refreshAdoptionIdentities(key, next);
    adoptionGeneration += 1;
    publishedAdoptionContext = stampAdoptionContext(next, parts, adoptionGeneration);
    return publishedAdoptionContext;
  }

  const fresh = await loadPreviewContext(key, { liveDuplicateGroups: true, bypassCache: true });
  adoptionGeneration += 1;
  publishedAdoptionContext = stampAdoptionContext(fresh, parts.reliable ? parts : { ...parts, stamp: parts.stamp, baseStamp: parts.baseStamp, identityStamp: parts.identityStamp }, adoptionGeneration);
  if (!parts.reliable) publishedAdoptionContext.adoptionReliable = false;
  return publishedAdoptionContext;
}

export async function refreshAdoptionInspectionContext(merchantId, context = null) {
  const run = adoptionRefreshChain.then(() => refreshAdoptionInspectionContextLocked(merchantId, context));
  adoptionRefreshChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

export async function syncPreviewIdentityStamp(merchantId) {
  if (!previewContextCache || previewContextCache.merchantId !== String(merchantId || "")) return;
  const parts = await previewContextStampParts(merchantId);
  previewContextCache.stamp = parts.stamp;
  previewContextCache.baseStamp = parts.baseStamp;
  previewContextCache.identityStamp = parts.identityStamp;
}

export async function refreshPreviewEligibilityFromLive(merchantId, context) {
  const live = await loadLiveVendorMappingContext(merchantId);
  if (!context?.eligibility) return live;
  context.eligibility.identityBySku = live.identityBySku;
  context.eligibility.groupsByKey = live.groupsByKey;
  context.eligibility.vendorByKey = live.vendorByKey;
  context.eligibility.productsById = live.productsById;
  context.identityBySku = live.identityBySku || context.identityBySku;
  return live;
}

async function refreshPreviewContextIdentities(merchantId, context) {
  const identities = await GiniProductIdentity.find({ merchantId }).lean();
  const live = await refreshPreviewEligibilityFromLive(merchantId, context);
  context.identities = identities;
  context.identityByProduct = new Map(identities.map((row) => [String(row.brownstoreProductId), row]));
  context.identityBySku = live.identityBySku || new Map(identities.map((row) => [normalizeGiniSku(row.sku), row]));
  context.identityByRemoteId = new Map(identities.map((row) => [String(row.giniProductId), row]));
}

export function rememberPreviewIdentity(identity) {
  if (!previewContextCache || !identity) return;
  if (previewContextCache.merchantId !== String(identity.merchantId || "")) return;
  const context = previewContextCache.context;
  const plain = identity.toObject ? identity.toObject() : identity;
  const productId = String(plain.brownstoreProductId || "");
  context.identities = [...(context.identities || []).filter((row) => String(row.brownstoreProductId) !== productId), plain];
  context.identityByProduct.set(productId, plain);
  if (plain.giniProductId) context.identityByRemoteId.set(String(plain.giniProductId), plain);
  const skuKey = normalizeGiniSku(plain.sku);
  if (skuKey) {
    context.identityBySku.set(skuKey, plain);
    context.eligibility?.identityBySku?.set(skuKey, plain);
  }
}

async function loadPreviewContextUncached(merchantId, { liveDuplicateGroups = true } = {}) {
  void liveDuplicateGroups;
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const connected = stored?.lastStatus === "connected" && stored?.lastAuthOk === true;
  const [eligibility, rules, identities, variantSkus, snapshot, categorySnapshot, taxonomy, auditId] =
    await Promise.all([
      loadEligibilityContext(merchantId),
      loadGiniCommissionRules({ activeOnly: true }),
      GiniProductIdentity.find({ merchantId }).lean(),
      GiniVariantSku.find({ merchantId, platform: "gini" }).lean(),
      GiniAttributeSnapshot.findOne({ merchantId }).lean(),
      GiniCategorySnapshot.findOne({ merchantId }).lean(),
      loadBrownstoreCollections(),
      latestAuditId(merchantId),
    ]);
  const auditJob = auditId ? await GiniCatalogAuditJob.findById(auditId).lean() : null;
  const auditComplete = Boolean(auditJob && (auditJob.catalogComplete === true || auditJob.status === "complete"));
  const auditRows = auditId
    ? await GiniCatalogAuditProduct.find({ merchantId, auditId })
        .select(
          "giniProductId sku skuNormalized variantSkus variantStatus brownstoreProductId matchStatus protectionStatus price quantity visibility"
        )
        .lean()
    : [];
  const auditBySku = new Map();
  const auditByProduct = new Map();
  for (const row of auditRows) {
    const key = normalizeGiniSku(row.sku);
    if (key) {
      const list = auditBySku.get(key) || [];
      list.push(row);
      auditBySku.set(key, list);
    }
    if (row.brownstoreProductId) auditByProduct.set(String(row.brownstoreProductId), row);
  }
  const identityByProduct = new Map(identities.map((row) => [String(row.brownstoreProductId), row]));
  const identityBySku = eligibility.identityBySku || new Map(identities.map((row) => [normalizeGiniSku(row.sku), row]));
  const identityByRemoteId = new Map(identities.map((row) => [String(row.giniProductId), row]));
  const colorAttribute =
    (snapshot?.attributes || []).find((row) => row.type === "color") ||
    (snapshot?.attributes || []).find((row) => /color|colour|لون|ڕەنگ/i.test(row.name)) ||
    null;
  const sizeAttribute = (snapshot?.attributes || []).find((row) => /size|مقاس|قەبارە|قياس/i.test(row.name)) || null;
  const context = {
    merchantId,
    connected,
    eligibility,
    rules,
    identities,
    identityByProduct,
    identityBySku,
    identityByRemoteId,
    variantSkus,
    auditId,
    auditComplete,
    auditBySku,
    auditByProduct,
    colorValues: colorAttribute?.values || [],
    sizeAttributeId: sizeAttribute?.id || "",
    sizeValues: sizeAttribute?.values || [],
    sizeConfigurationRequired: !sizeAttribute,
    brownCollections: new Map((taxonomy.collections || []).map((row) => [row.collectionId, row])),
    categorySnapshot,
    categoryIndex: categoryIndexFromSnapshot(categorySnapshot),
    categorySnapshotStamp: fingerprintOf({
      refreshedAt: categorySnapshot?.refreshedAt || "",
      categories: (categorySnapshot?.categories || []).map((row) => `${row.id}:${(row.subcategories || []).map((child) => child.id).join(",")}`),
    }),
    mappingRevisionStamp: mappingRevisionStamp({
      ...eligibility,
      categorySnapshotStamp: fingerprintOf({
        refreshedAt: categorySnapshot?.refreshedAt || "",
        categories: (categorySnapshot?.categories || []).map((row) => `${row.id}:${(row.subcategories || []).map((child) => child.id).join(",")}`),
      }),
    }),
    legacyMappingRevisionStamp: mappingRevisionStamp(eligibility, { includeTaxonomy: false }),
    commissionRevisionStamp: commissionRevisionStamp(rules),
  };
  return context;
}

export async function loadPreviewContext(merchantId, options = {}) {
  const { stamp, baseStamp, identityStamp } = await previewContextStampParts(merchantId);
  if (
    options.bypassCache !== true &&
    previewContextCacheEnabled &&
    previewContextCache &&
    previewContextCache.merchantId === String(merchantId) &&
    previewContextCache.baseStamp === baseStamp
  ) {
    if (previewContextCache.identityStamp !== identityStamp) {
      previewContextIdentityRefreshes += 1;
      await refreshPreviewContextIdentities(merchantId, previewContextCache.context);
      previewContextCache.stamp = stamp;
      previewContextCache.identityStamp = identityStamp;
    } else {
      previewContextHits += 1;
      await refreshPreviewEligibilityFromLive(merchantId, previewContextCache.context);
    }
    return previewContextCache.context;
  }
  previewContextLoads += 1;
  const context = await loadPreviewContextUncached(merchantId, options);
  if (previewContextCacheEnabled && options.bypassCache !== true) {
    previewContextCache = { merchantId: String(merchantId), stamp, baseStamp, identityStamp, context };
  }
  return context;
}

function localSkuConflictReasons(product, sku, context, plan) {
  const reasons = [];
  const productId = String(product._id);
  const key = normalizeGiniSku(sku);
  const identity = context.identityBySku.get(key);
  if (identity && identity.brownstoreProductId === productId) reasons.push("already_created");
  if (identity && identity.brownstoreProductId !== productId) reasons.push("local_identity_sku");
  const variantOwner = context.variantSkus.find(
    (row) =>
      String(row.productId) !== productId &&
      (normalizeGiniSku(row.approvedSku) === key || normalizeGiniSku(row.candidateSku) === key)
  );
  if (variantOwner) reasons.push("local_variant_sku");
  const auditOwners = context.eligibility.auditSkus.get(key) || [];
  if (auditOwners.some((row) => row.owner && row.owner !== productId)) reasons.push("audit_sku");
  if (plan) {
    const conflicts = skuConflicts(plan, context.eligibility, new Map(), new Map());
    reasons.push(...conflicts);
  }
  return [...new Set(reasons)];
}

function colorMappingState(row, context) {
  const mapping = context.eligibility.colorByKey.get(row.colorKey);
  const mappedValue = mapping?.status === "active" ? String(mapping.giniColorValue || "") : "";
  const liveOk = !context.colorValues.length || (Boolean(mappedValue) && context.colorValues.some((value) => String(value) === mappedValue));
  return {
    mapping,
    mappedValue,
    mappingStatus: mapping?.status || "unmapped",
    liveOk,
  };
}

function sizeMappingState(row, context) {
  const mapping = context.eligibility.sizeByKey.get(row.sizeKey);
  const mappedValue = mapping?.status === "active" ? String(mapping.giniSizeValue || "") : "";
  const liveOk =
    Boolean(context.sizeValues?.length) && Boolean(mappedValue) && context.sizeValues.some((value) => String(value) === mappedValue);
  return {
    mapping,
    mappedValue,
    mappingStatus: mapping?.status || "unmapped",
    liveOk,
  };
}

function createVariantAction(productType) {
  if (productType === "size_only") return "READY_TO_CREATE_SIZE_VARIANTS";
  if (productType === "color_size") return "READY_TO_CREATE_COLOR_SIZE_VARIANTS";
  return "READY_TO_CREATE_COLOR_VARIANTS";
}

function updateVariantAction(productType) {
  if (productType === "size_only") return "READY_TO_UPDATE_SIZE_VARIANTS";
  if (productType === "color_size") return "READY_TO_UPDATE_COLOR_SIZE_VARIANTS";
  return "READY_TO_UPDATE_COLOR_VARIANTS";
}

export function evaluateLocalReadiness(product, context) {
  const checks = [];
  const blockers = new Set();
  const vendor = vendorFromProduct(product);
  const sku = effectiveParentSku(product);
  const availability = productAvailability(product);
  const stock = productStock(product);
  const image = productImage(product);
  const productType = classifyPreviewProductType(product);
  const genuineVariants = productHasGenuineVariants(product);
  const genuineSize = productHasGenuineSizeDimension(product);
  const pricing = previewGiniProductPrice(product, context.rules);
  const plan = planProductVariants(product, {
    assignments: context.eligibility.assignments,
    skus: context.eligibility.skuByIdentity,
  });
  const variantPricing = genuineVariants ? previewGiniVariantPrices(product, plan, context.rules) : null;
  const title = localizedText(product?.overrides?.name || product.name);
  const description = localizedText(product?.overrides?.description || product.description);
  const imageCheck = validateVariantImage(image);
  const skuCheck = validateGiniSku(sku);

  addCheck(checks, blockers, "api_connection", context.connected, "not_connected");
  const vendorResult = vendorEligibility(product, context.eligibility);
  addCheck(checks, blockers, "vendor_mapping", vendorResult.eligible, vendorResult.reason || "vendor_mapping");
  const collectionResult = previewCollectionValidity(product, context);
  addCheck(
    checks,
    blockers,
    "collection_mapping",
    collectionResult.eligible,
    collectionResult.reason || "collection_mapping"
  );
  addCheck(checks, blockers, "availability", availability.available, "unavailable");
  addCheck(checks, blockers, "sku", skuCheck.ok, skuCheck.reason || "missing_sku");
  addCheck(
    checks,
    blockers,
    "price",
    !pricing.priceReview && Number(pricing.finalPrice) > 0,
    pricing.priceReviewReason || "invalid_price"
  );
  addCheck(
    checks,
    blockers,
    "stock",
    Number.isInteger(Number(stock)) && Number(stock) >= 0 && Number(stock) <= 500000,
    "invalid_stock"
  );
  addCheck(checks, blockers, "image", imageCheck.ok, imageCheck.reason || "missing_image");
  addCheck(checks, blockers, "commission", !pricing.priceReview, pricing.priceReviewReason || "price_review");

  const variantRows = [];
  if (productType === "simple") {
    addCheck(checks, blockers, "title", Boolean(title), "missing_title");
    addCheck(
      checks,
      blockers,
      "description",
      Boolean(description) && wordCount(description) <= 1000,
      description ? "description_too_long" : "missing_description"
    );
  }

  if (isSupportedVariantShape(productType)) {
    addCheck(checks, blockers, "title", Boolean(title), "missing_title");
    addCheck(
      checks,
      blockers,
      "description",
      Boolean(description) && wordCount(description) <= 1000,
      description ? "description_too_long" : "missing_description"
    );
    if (variantShapeRequiresSize(productType) && context.sizeConfigurationRequired) {
      blockers.add("size_attribute_missing");
    }
    for (const row of plannedSourceRows(plan)) {
      const color = colorMappingState(row, context);
      const size = sizeMappingState(row, context);
      const approved = context.eligibility.skuByIdentity.get(`${String(product._id)}:${row.variantId}:${row.sizeId}`);
      const approvedSku = String(approved?.approvedSku || "").trim();
      const approvedCheck = validateGiniSku(approvedSku);
      const rowPricing =
        variantPricing?.rows?.find((item) => item.variantId === row.variantId && item.sizeId === row.sizeId) ||
        variantPricing?.rows?.find((item) => item.variantId === row.variantId) ||
        {};
      const rowBlockers = [];
      if (variantShapeRequiresColor(productType)) {
        if (color.mappingStatus !== "active" || !color.mappedValue) {
          rowBlockers.push(color.mappingStatus === "stale" ? "stale_color_mapping" : "unmapped_color");
        } else if (!color.liveOk) {
          rowBlockers.push("mapped_color_not_on_gini");
        }
      }
      if (variantShapeRequiresSize(productType)) {
        if (!row.sizeId) rowBlockers.push("missing_source_id");
        if (context.sizeConfigurationRequired) rowBlockers.push("size_attribute_missing");
        else if (size.mappingStatus !== "active" || !size.mappedValue) {
          rowBlockers.push(size.mappingStatus === "stale" ? "stale_size_mapping" : "unmapped_size");
        } else if (!size.liveOk) {
          rowBlockers.push("mapped_size_not_on_gini");
        }
      }
      if (!(approved?.status === "approved" && approvedSku && approvedCheck.ok)) {
        rowBlockers.push("variant_sku_not_approved");
      }
      if (!(Number.isInteger(row.stock) && row.stock >= 0)) rowBlockers.push("invalid_variant_stock");
      if (!row.imageCheck?.ok) rowBlockers.push(row.imageCheck?.reason || "invalid_variant_image");
      if (!(Number(rowPricing.finalPrice) > 0) || rowPricing.priceReview) {
        rowBlockers.push(rowPricing.priceReviewReason || "invalid_price");
      }
      for (const reason of rowBlockers) blockers.add(reason);
      variantRows.push({
        variantId: row.variantId,
        sizeId: row.sizeId,
        colorKey: row.colorKey,
        sizeKey: row.sizeKey,
        sourceColor: row.colorLabels,
        mappedColor: color.mappedValue,
        mappedSize: size.mappedValue,
        mappingStatus: color.mappingStatus,
        sizeMappingStatus: size.mappingStatus,
        sizeLabel: row.sizeLabel,
        approvedSku,
        skuApproved: approved?.status === "approved" && Boolean(approvedSku),
        image: row.image,
        imageCheck: row.imageCheck,
        stock: row.stock,
        sourcePrice: rowPricing.sourcePrice ?? null,
        finalPrice: rowPricing.finalPrice ?? null,
        blockers: rowBlockers,
      });
    }
    addCheck(checks, blockers, "variant_count", variantRows.length >= 2, variantShapeRequiresSize(productType) ? "insufficient_variants" : "insufficient_colors");
    if (variantShapeRequiresColor(productType)) {
      addCheck(
        checks,
        blockers,
        "color_mapping",
        variantRows.every((row) => row.mappingStatus === "active" && row.mappedColor),
        variantRows.find((row) => row.mappingStatus === "stale") ? "stale_color_mapping" : "unmapped_color"
      );
    }
    if (variantShapeRequiresSize(productType)) {
      addCheck(
        checks,
        blockers,
        "size_mapping",
        !context.sizeConfigurationRequired && variantRows.every((row) => row.sizeMappingStatus === "active" && row.mappedSize),
        context.sizeConfigurationRequired
          ? "size_attribute_missing"
          : variantRows.find((row) => row.sizeMappingStatus === "stale")
            ? "stale_size_mapping"
            : "unmapped_size"
      );
    }
    addCheck(
      checks,
      blockers,
      "approved_variant_skus",
      variantRows.every((row) => row.skuApproved),
      "variant_sku_not_approved"
    );
    addCheck(
      checks,
      blockers,
      "variant_stock",
      variantRows.every((row) => Number.isInteger(row.stock) && row.stock >= 0),
      "invalid_variant_stock"
    );
    addCheck(checks, blockers, "variant_images", variantImagesAreValid(productType, variantRows), "invalid_variant_image");
    addCheck(
      checks,
      blockers,
      "variant_prices",
      variantRows.every((row) => Number(row.finalPrice) > 0),
      "invalid_price"
    );
  }

  if (productType === "ambiguous") {
    blockers.add("ambiguous_variant_structure");
  }

  if (productType === "unsupported") {
    blockers.add("unsupported_variant_structure");
  }

  const conflictReasons = sku ? localSkuConflictReasons(product, sku, context, genuineVariants ? plan : null) : [];
  if (isSupportedVariantShape(productType)) {
    for (const row of variantRows) {
      if (!row.approvedSku) continue;
      conflictReasons.push(...localSkuConflictReasons(product, row.approvedSku, context, null));
      if (normalizeGiniSku(row.approvedSku) === normalizeGiniSku(sku)) conflictReasons.push("variant_sku_matches_parent");
    }
  }
  const uniqueConflicts = [...new Set(conflictReasons.filter((reason) => reason !== "already_created"))];
  if (uniqueConflicts.length) {
    for (const reason of uniqueConflicts) blockers.add(reason);
    addCheck(checks, blockers, "sku_conflicts", false, uniqueConflicts[0]);
  } else {
    addCheck(checks, blockers, "sku_conflicts", true, "");
  }

  const identity = context.identityByProduct.get(String(product._id)) || null;
  const audit = context.auditByProduct.get(String(product._id)) || (sku ? (context.auditBySku.get(normalizeGiniSku(sku)) || [])[0] : null);
  const unsupported = productType === "unsupported" || productType === "ambiguous";
  const hardBlockers = [...blockers].filter(
    (code) =>
      code !== "already_created" &&
      !code.endsWith("_not_supported") &&
      code !== "unsupported_variant_structure"
  );
  const localEligible = !unsupported && hardBlockers.length === 0;

  let proposedAction = "REMOTE_VERIFICATION_REQUIRED";
  if (unsupported) proposedAction = "UNSUPPORTED_OPERATION";
  else if (!localEligible) proposedAction = "BLOCKED";

  const freshness = {
    sourceFingerprint: sourceFingerprint(product),
    effectiveSku: sku,
    vendorMappingRevision: context.mappingRevisionStamp,
    collectionMappingRevision: context.mappingRevisionStamp,
    colorMappingRevision: context.mappingRevisionStamp,
    variantSkuApprovalState: context.mappingRevisionStamp,
    commissionRuleState: context.commissionRevisionStamp,
    remoteVerificationTimestamp: null,
  };

  return {
    brownstoreProductId: String(product._id),
    ibsherId: String(product.ibsherId || ""),
    name: productDisplayName(product),
    searchText: [productDisplayName(product), sku, vendor.vendorName, entityName(product.collectionName), String(product.ibsherId || "")]
      .join(" ")
      .toLowerCase(),
    sku,
    skuNormalized: normalizeGiniSku(sku),
    vendorId: vendor.vendorId,
    vendorName: vendor.vendorName,
    categoryId: entityId(product.category),
    subcategoryId: entityId(product.subCategory),
    collectionId: entityId(product.collectionName),
    collectionName: entityName(product.collectionName),
    productType,
    image,
    sourceStock: Number.isFinite(Number(stock)) ? Number(stock) : null,
    sourcePrice: pricing.storePrice,
    discountPrice: pricing.discountPrice || 0,
    sellingPrice: pricing.sellingPrice,
    commissionRule: pricing.winningRule,
    commissionPercentage: pricing.commissionPercentage,
    proposedPrice:
      isSupportedVariantShape(productType) && variantRows.length
        ? parentDerivedFromVariants(variantRows).price
        : pricing.finalPrice,
    proposedStock:
      isSupportedVariantShape(productType) && variantRows.length
        ? parentDerivedFromVariants(variantRows).quantity
        : Number.isFinite(Number(stock))
          ? Number(stock)
          : null,
    remotePrice: null,
    priceDifference: null,
    remoteStock: null,
    remoteGiniId: identity?.giniProductId || "",
    remoteSku: identity?.sku || "",
    remoteVisibility: null,
    proposedVisibility: 0,
    visibilityPolicy: "new_products_hidden",
    visibilityChangeProposed: false,
    protectionStatus: audit?.protectionStatus === "protected" ? "protected" : "unknown",
    remoteVerificationState: identity || audit ? "provisional_audit_match" : "remote_verification_pending",
    remoteVerifiedAt: null,
    proposedAction,
    primaryBlocker: [...blockers][0] || "",
    blockers: [...blockers],
    checks,
    mappingStatus: {
      vendor: vendorResult,
      collection: collectionResult,
      colorRequired: productType === "color_only" || productType === "color_size",
      sizeRequired: genuineSize,
    },
    remoteCategoryCheck: compareRemoteCategoryMapping({
      remoteAvailable: false,
      mappedCategoryId: collectionResult.giniCategoryId,
      mappedSubcategoryId: collectionResult.giniSubcategoryId,
    }),
    variantPreview:
      productType === "simple"
        ? null
        : {
            parentSku: sku,
            variantCount: variantRows.length || plan.childCount || plan.variantCount,
            sourceColors: [...new Set(plan.rows.map((row) => row.colorLabels?.en || row.colorKey).filter(Boolean))],
            sourceSizes: [...new Set(plan.rows.map((row) => row.sizeLabel).filter(Boolean))],
            mappedColors: variantRows.map((row) => row.mappedColor).filter(Boolean),
            approvedSkus: variantRows.map((row) => row.approvedSku).filter(Boolean),
            totalStock: variantRows.reduce((sum, row) => sum + (Number(row.stock) || 0), 0),
            rows: variantRows.length
              ? variantRows
              : plan.rows.map((row) => ({
                  variantId: row.variantId,
                  sizeId: row.sizeId,
                  colorKey: row.colorKey,
                  sourceColor: row.colorLabels,
                  sizeLabel: row.sizeLabel,
                  image: row.image,
                  stock: row.stock,
                  approvedSku: row.approvedSku,
                  blockers: [],
                })),
          },
    localEligible,
    localComplete: true,
    remoteComplete: false,
    evaluationFailed: false,
    evaluationError: "",
    stale: false,
    freshness,
    sourceFingerprint: freshness.sourceFingerprint,
    identity,
    audit,
    pricing,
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

function incompleteList(json) {
  return !Array.isArray(json?.data) && !Array.isArray(json);
}

async function readOnlyGet(fn) {
  return fn();
}

async function lookupSkuExact(credentials, sku) {
  const listed = await readOnlyGet(() => giniListProducts({ ...credentials, timeoutMs: 15000 }, { sku, per_page: 5 }));
  if (incompleteList(listed.json)) {
    const error = new GiniClientError("The Gini SKU lookup returned an incomplete response.", {
      status: 502,
      code: "lookup_failed",
    });
    throw error;
  }
  const rows = remoteListFrom(listed.json);
  return {
    exact: rows.filter((row) => String(row?.sku || "") === sku),
    normalized: rows.filter((row) => normalizeGiniSku(row?.sku) === normalizeGiniSku(sku)),
    rows,
    rateLimitRemaining: listed.rateLimitRemaining,
  };
}

async function readRemoteById(credentials, productId) {
  try {
    const result = await readOnlyGet(() => giniGetProduct({ ...credentials, timeoutMs: 15000 }, productId));
    return { detail: remoteProductFrom(result.json), failed: false, rateLimitRemaining: result.rateLimitRemaining };
  } catch (err) {
    if (err instanceof GiniClientError && (err.httpStatus === 404 || err.code === "not_found")) {
      return { detail: null, failed: false, missing: true };
    }
    throw err;
  }
}

export async function verifyRemoteIdentity({ result, credentials, context }) {
  const sku = result.sku;
  const productId = result.brownstoreProductId;
  const identity = context.identityByProduct.get(productId) || null;
  const auditMatches = sku ? context.auditBySku.get(normalizeGiniSku(sku)) || [] : [];
  const audit = context.auditByProduct.get(productId) || auditMatches[0] || null;

  if (!sku) {
    return {
      remoteVerificationState: "remote_verification_pending",
      proposedAction: result.proposedAction === "UNSUPPORTED_OPERATION" ? "UNSUPPORTED_OPERATION" : "BLOCKED",
      blockers: [...new Set([...(result.blockers || []), "missing_sku"])],
      primaryBlocker: result.primaryBlocker || "missing_sku",
      remoteComplete: true,
    };
  }

  let listed;
  try {
    listed = await lookupSkuExact(credentials, sku);
  } catch (err) {
    rethrowIfRateLimited(err);
      rethrowIfEdgeBlocked(err);
    return {
      remoteVerificationState: "remote_lookup_failed",
      remoteGiniId: identity?.giniProductId || result.remoteGiniId || "",
      proposedAction: result.proposedAction === "UNSUPPORTED_OPERATION" ? "UNSUPPORTED_OPERATION" : "REMOTE_VERIFICATION_REQUIRED",
      blockers: [...new Set([...(result.blockers || []), "failed_remote_lookup"])],
      primaryBlocker: result.primaryBlocker || "failed_remote_lookup",
      remoteComplete: true,
      lookupFailed: true,
      error: err.code || "lookup_failed",
    };
  }

  if (listed.exact.length > 1 || (listed.exact.length === 0 && listed.normalized.length > 1)) {
    return {
      remoteVerificationState: "ambiguous_match",
      proposedAction: "BLOCKED",
      blockers: [...new Set([...(result.blockers || []), "ambiguous_remote_identity"])],
      primaryBlocker: "ambiguous_remote_identity",
      remoteComplete: true,
    };
  }
  if (listed.exact.length === 0 && listed.normalized.length === 1 && String(listed.normalized[0].sku) !== sku) {
    return {
      remoteVerificationState: "ambiguous_match",
      proposedAction: "BLOCKED",
      blockers: [...new Set([...(result.blockers || []), "normalization_collision"])],
      primaryBlocker: "normalization_collision",
      remoteComplete: true,
    };
  }

  let detail = null;
  let remoteId = "";
  if (listed.exact.length === 1) {
    remoteId = String(listed.exact[0].id || "");
    try {
      const fetched = await readRemoteById(credentials, remoteId);
      if (fetched.failed) {
        throw new GiniClientError("Remote product detail lookup failed.", { status: 502, code: "lookup_failed" });
      }
      detail = fetched.detail || listed.exact[0];
    } catch (err) {
      rethrowIfRateLimited(err);
      rethrowIfEdgeBlocked(err);
      return {
        remoteVerificationState: "remote_lookup_failed",
        remoteGiniId: remoteId,
        proposedAction: result.proposedAction === "UNSUPPORTED_OPERATION" ? "UNSUPPORTED_OPERATION" : "REMOTE_VERIFICATION_REQUIRED",
        blockers: [...new Set([...(result.blockers || []), "failed_remote_lookup"])],
        primaryBlocker: result.primaryBlocker || "failed_remote_lookup",
        remoteComplete: true,
        lookupFailed: true,
        error: err.code || "lookup_failed",
      };
    }
    if (identity?.giniProductId && String(identity.giniProductId) !== remoteId) {
      try {
        const byIdentity = await readRemoteById(credentials, identity.giniProductId);
        if (byIdentity.detail && String(byIdentity.detail.id) !== remoteId) {
          return {
            remoteVerificationState: "ambiguous_match",
            remoteGiniId: remoteId,
            proposedAction: "BLOCKED",
            blockers: [...new Set([...(result.blockers || []), "stale_identity"])],
            primaryBlocker: "stale_identity",
            remoteComplete: true,
          };
        }
      } catch (err) {
        rethrowIfRateLimited(err);
      rethrowIfEdgeBlocked(err);
        return {
          remoteVerificationState: "remote_lookup_failed",
          proposedAction: "REMOTE_VERIFICATION_REQUIRED",
          blockers: [...new Set([...(result.blockers || []), "failed_remote_lookup"])],
          primaryBlocker: result.primaryBlocker || "failed_remote_lookup",
          remoteComplete: true,
          lookupFailed: true,
          error: err.code || "lookup_failed",
        };
      }
    }
    if (detail && String(detail.sku || "") !== sku) {
      return {
        remoteVerificationState: "ambiguous_match",
        remoteGiniId: remoteId,
        proposedAction: "BLOCKED",
        blockers: [...new Set([...(result.blockers || []), "remote_sku_mismatch"])],
        primaryBlocker: "remote_sku_mismatch",
        remoteComplete: true,
      };
    }
  } else if (identity?.giniProductId) {
    try {
      const byIdentity = await readRemoteById(credentials, identity.giniProductId);
      if (byIdentity.detail) {
        return {
          remoteVerificationState: "ambiguous_match",
          remoteGiniId: String(byIdentity.detail.id || identity.giniProductId),
          remoteSku: byIdentity.detail.sku || "",
          proposedAction: "BLOCKED",
          blockers: [...new Set([...(result.blockers || []), "stale_identity"])],
          primaryBlocker: "stale_identity",
          remoteComplete: true,
        };
      }
    } catch (err) {
      rethrowIfRateLimited(err);
      rethrowIfEdgeBlocked(err);
      return {
        remoteVerificationState: "remote_lookup_failed",
        remoteGiniId: identity.giniProductId,
        proposedAction: "REMOTE_VERIFICATION_REQUIRED",
        blockers: [...new Set([...(result.blockers || []), "failed_remote_lookup"])],
        primaryBlocker: result.primaryBlocker || "failed_remote_lookup",
        remoteComplete: true,
        lookupFailed: true,
        error: err.code || "lookup_failed",
      };
    }
  } else if (audit?.giniProductId) {
    try {
      const byAudit = await readRemoteById(credentials, audit.giniProductId);
      if (byAudit.detail) {
        return {
          remoteVerificationState: "ambiguous_match",
          remoteGiniId: String(byAudit.detail.id || audit.giniProductId),
          proposedAction: "BLOCKED",
          blockers: [...new Set([...(result.blockers || []), "stale_identity"])],
          primaryBlocker: "stale_identity",
          remoteComplete: true,
        };
      }
    } catch (err) {
      rethrowIfRateLimited(err);
      rethrowIfEdgeBlocked(err);
      return {
        remoteVerificationState: "remote_lookup_failed",
        proposedAction: "REMOTE_VERIFICATION_REQUIRED",
        blockers: [...new Set([...(result.blockers || []), "failed_remote_lookup"])],
        primaryBlocker: result.primaryBlocker || "failed_remote_lookup",
        remoteComplete: true,
        lookupFailed: true,
        error: err.code || "lookup_failed",
      };
    }
  }

  let remoteVariants = Array.isArray(detail?.variants) ? detail.variants : [];
  if (detail && result.productType !== "simple") {
    try {
      remoteVariants = await readOnlyGet(() => listAllGiniProductVariants(credentials, String(detail.id || remoteId)));
    } catch (err) {
      rethrowIfRateLimited(err);
      rethrowIfEdgeBlocked(err);
      return {
        remoteVerificationState: "remote_lookup_failed",
        remoteGiniId: String(detail.id || remoteId),
        proposedAction: "REMOTE_VERIFICATION_REQUIRED",
        blockers: [...new Set([...(result.blockers || []), "failed_remote_lookup"])],
        primaryBlocker: result.primaryBlocker || "failed_remote_lookup",
        remoteComplete: true,
        lookupFailed: true,
        error: err.code || "lookup_failed",
        visibilityChangeProposed: false,
      };
    }
  }
  const remoteHasVariants = remoteVariants.length > 0;
  const verifiedAt = new Date();
  const remotePrice = detail?.price != null ? Number(detail.price) : null;
  const remoteStock = detail?.quantity != null ? Number(detail.quantity) : null;
  const priceDifference =
    remotePrice != null && result.proposedPrice != null ? Number(result.proposedPrice) - Number(remotePrice) : null;

  if (!detail) {
    const variantSkuChecks = [];
    if (isSupportedVariantShape(result.productType)) {
      const approved = result.variantPreview?.approvedSkus || [];
      if (!approved.length) {
        return {
          remoteVerificationState: "verified_parent_sku_absence",
          proposedAction: result.localEligible ? "BLOCKED" : result.proposedAction,
          blockers: [...new Set([...(result.blockers || []), "incomplete_nested_variant_sku_coverage"])],
          primaryBlocker: result.primaryBlocker || "incomplete_nested_variant_sku_coverage",
          remoteComplete: true,
          remoteVerifiedAt: verifiedAt,
        };
      }
      for (const variantSku of approved) {
        try {
          const found = await lookupSkuExact(credentials, variantSku);
          variantSkuChecks.push({
            sku: variantSku,
            confirmedAbsent: found.exact.length === 0 && found.normalized.length === 0,
            matches: found.exact,
          });
          if (found.exact.length || found.normalized.length) {
            return {
              remoteVerificationState: "verified_parent_sku_absence",
              proposedAction: "BLOCKED",
              blockers: [...new Set([...(result.blockers || []), "known_remote_sku_conflict"])],
              primaryBlocker: "known_remote_sku_conflict",
              remoteComplete: true,
              remoteVerifiedAt: verifiedAt,
              variantSkuChecks,
            };
          }
        } catch (err) {
          rethrowIfRateLimited(err);
      rethrowIfEdgeBlocked(err);
          return {
            remoteVerificationState: "remote_lookup_failed",
            proposedAction: "REMOTE_VERIFICATION_REQUIRED",
            blockers: [...new Set([...(result.blockers || []), "failed_remote_lookup", "incomplete_nested_variant_sku_coverage"])],
            primaryBlocker: result.primaryBlocker || "failed_remote_lookup",
            remoteComplete: true,
            lookupFailed: true,
            error: err.code || "lookup_failed",
          };
        }
      }
    }

    const blockers = [...(result.blockers || [])];
    let proposedAction = "BLOCKED";
    if (result.proposedAction === "UNSUPPORTED_OPERATION") proposedAction = "UNSUPPORTED_OPERATION";
    else if (!result.localEligible || (result.blockers || []).some((code) => code !== "already_created")) proposedAction = "BLOCKED";
    else if (result.productType === "simple") proposedAction = "READY_TO_CREATE_SIMPLE";
    else if (isSupportedVariantShape(result.productType)) proposedAction = createVariantAction(result.productType);
    else proposedAction = "UNSUPPORTED_OPERATION";

    return {
      remoteVerificationState: "verified_parent_sku_absence",
      remoteGiniId: "",
      remoteSku: "",
      remotePrice: null,
      remoteStock: null,
      priceDifference: null,
      remoteVisibility: null,
      proposedVisibility: 0,
      visibilityPolicy: "new_products_hidden",
      visibilityChangeProposed: false,
      proposedAction,
      blockers,
      primaryBlocker: blockers[0] || "",
      remoteComplete: true,
      remoteVerifiedAt: verifiedAt,
      variantSkuChecks,
      nestedCoverage:
        isSupportedVariantShape(result.productType) ? "parent_and_approved_variant_skus_checked" : "parent_sku_absence_only",
      remoteCategoryCheck: compareRemoteCategoryMapping({
        remoteAvailable: false,
        mappedCategoryId: result?.mappingStatus?.collection?.giniCategoryId,
        mappedSubcategoryId: result?.mappingStatus?.collection?.giniSubcategoryId,
      }),
    };
  }

  const blockers = [...(result.blockers || [])];
  let proposedAction = result.proposedAction;
  let identityResolution = null;
  if (isSupportedVariantShape(result.productType) && remoteHasVariants) {
    identityResolution = resolveExistingVariantIdentities({
      identity,
      parentSku: sku,
      remoteParent: detail,
      sourceRows: result.variantPreview?.rows || [],
      remoteVariants,
      shape: result.productType,
    });
    if (!result.localEligible || !identityResolution.ok) {
      proposedAction = "BLOCKED";
      blockers.push(...identityResolution.blockers);
      if (!identity) blockers.push("missing_parent_identity");
    } else {
      const unchanged = identityResolution.rows.every((row) => !row.changed);
      proposedAction = unchanged ? "UP_TO_DATE" : updateVariantAction(result.productType);
    }
  } else if (result.productType !== "simple" || remoteHasVariants) {
    proposedAction = "UNSUPPORTED_OPERATION";
    blockers.push(remoteHasVariants ? "existing_remote_variant_update" : "unsupported_variant_structure");
  } else if (!result.localEligible) {
    proposedAction = "BLOCKED";
  } else {
    const priceSame = Number(remotePrice) === Number(result.proposedPrice);
    const stockSame = Number(remoteStock) === Number(result.proposedStock);
    proposedAction = priceSame && stockSame ? "UP_TO_DATE" : "READY_TO_UPDATE_SIMPLE";
  }

  const variantPreview = result.variantPreview
    ? {
        ...result.variantPreview,
        remoteVariants: remoteVariants.map((row) => ({
          id: String(row.id || ""),
          sku: row.sku || "",
          price: row.price ?? null,
          quantity: row.quantity ?? null,
          image: row.image || "",
        })),
        resolvedVariants: identityResolution?.rows || [],
        exclusionReason:
          proposedAction === "UNSUPPORTED_OPERATION"
            ? remoteHasVariants
              ? "existing_remote_variant_update"
              : result.variantPreview.exclusionReason || ""
            : "",
      }
    : result.variantPreview;

  return {
    remoteVerificationState: "verified_remote_identity",
    remoteGiniId: String(detail.id || remoteId),
    remoteSku: detail.sku || sku,
    remotePrice,
    remoteStock,
    priceDifference,
    remoteVisibility: detail.is_visible,
    proposedVisibility: detail.is_visible,
    visibilityPolicy: "preserve_existing",
    visibilityChangeProposed: false,
    protectionStatus: result.protectionStatus === "protected" ? "protected" : "unknown",
    variantPreview,
    proposedAction,
    blockers: [...new Set(blockers)],
    primaryBlocker: proposedAction === "BLOCKED" || proposedAction === "UNSUPPORTED_OPERATION" ? blockers[0] || result.primaryBlocker : "",
    remoteComplete: true,
    remoteVerifiedAt: verifiedAt,
    remoteCategoryId: detail.category_id ?? detail.category?.id ?? "",
    remoteSubcategoryId: detail.subcategory_id ?? detail.subcategory?.id ?? "",
    remoteCategoryCheck: remoteCategoryReport(result, detail, context),
  };
}

export function currentFreshness(product, context, previous = {}) {
  const next = {
    sourceFingerprint: sourceFingerprint(product),
    effectiveSku: effectiveParentSku(product),
    vendorMappingRevision: context.mappingRevisionStamp,
    collectionMappingRevision: context.mappingRevisionStamp,
    colorMappingRevision: context.mappingRevisionStamp,
    variantSkuApprovalState: context.mappingRevisionStamp,
    commissionRuleState: context.commissionRevisionStamp,
    remoteVerificationTimestamp: previous.remoteVerificationTimestamp || null,
  };
  const mappingFresh =
    previous.vendorMappingRevision === next.vendorMappingRevision ||
    previous.vendorMappingRevision === context.legacyMappingRevisionStamp;
  // Collection eligibility is a blocker, not a freshness signal. An already
  // unmapped collection must stay BLOCKED without marking the preview stale.
  // Genuine mapping, taxonomy, source, or commission drift is detected by the
  // revision stamps and source fingerprint above.
  const stale =
    previous.sourceFingerprint !== next.sourceFingerprint ||
    previous.effectiveSku !== next.effectiveSku ||
    !mappingFresh ||
    previous.commissionRuleState !== next.commissionRuleState;
  return { freshness: next, stale };
}

export { fingerprintOf, sourceFingerprint };
