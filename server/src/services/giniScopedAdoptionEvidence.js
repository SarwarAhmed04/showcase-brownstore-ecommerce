import crypto from "node:crypto";
import { inspectCollectionMapping } from "./giniCollectionMapping.js";
import { collectProductSkuEntries, productVariants } from "../utils/giniSkuGroups.js";
import { colorKeyFromColor, sizeKeyFromSize } from "../utils/giniVariantPlan.js";
import { winningCommission } from "../utils/commission.js";

export const ADOPTION_EVIDENCE_VERSION = 2;

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function entityId(value) {
  if (value == null) return "";
  if (typeof value === "object") return String(value._id || value.id || "");
  return String(value);
}

function sorted(rows) {
  return [...rows].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function productIds(product) {
  return {
    vendorId: entityId(product?.createdBy),
    brandId: entityId(product?.brand),
    categoryId: entityId(product?.category),
    subCategoryId: entityId(product?.subCategory),
    collectionId: entityId(product?.collectionName),
  };
}

function mapOf(value) {
  if (value instanceof Map) return value;
  return new Map();
}

function commissionRelevant(rule, ids) {
  if (!rule || rule.isActive === false) return false;
  if (rule.scope === "all") return true;
  const target = String(rule.targetId || "");
  const owned = [ids.vendorId, ids.brandId, ids.categoryId, ids.subCategoryId, ids.collectionId].filter(Boolean);
  if (target && owned.includes(target)) return true;
  if (rule.scope === "filter") {
    const vendor = String(rule.vendorId || rule.filterPath?.vendorId || "");
    return Boolean(vendor && ids.vendorId && vendor === ids.vendorId);
  }
  return false;
}

function ruleStamp(rule) {
  if (!rule) return "";
  return [
    String(rule._id || rule.id || ""),
    String(rule.scope || ""),
    String(rule.targetId || ""),
    String(rule.percentage ?? ""),
    rule.isActive === false ? "0" : "1",
  ].join(":");
}

export function scopedMappingDependencies(product, context = {}) {
  const ids = productIds(product);
  const groupsByKey = mapOf(context.groupsByKey || context.eligibility?.groupsByKey);
  const vendorByKey = mapOf(context.vendorByKey || context.eligibility?.vendorByKey);
  const collectionById = mapOf(context.collectionById || context.eligibility?.collectionById);
  const colorByKey = mapOf(context.colorByKey || context.eligibility?.colorByKey);
  const sizeByKey = mapOf(context.sizeByKey || context.eligibility?.sizeByKey);
  const skuKeys = [...new Set(collectProductSkuEntries(product).map((entry) => entry.key))];
  const groups = sorted(
    skuKeys
      .map((key) => groupsByKey.get(key))
      .filter(Boolean)
      .map((group) => ({
        groupKey: String(group.groupKey || ""),
        fingerprint: String(group.fingerprint || ""),
        candidateCount: Number(group.candidateCount || 0),
        candidateProductIds: [...(group.candidateProductIds || [])].map(String).sort(),
      }))
  );
  const vendors = sorted(
    skuKeys.map((key) => {
      const mapping = vendorByKey.get(key) || null;
      return {
        groupKey: key,
        status: String(mapping?.status || "missing"),
        revision: Number(mapping?.revision || 0),
        selectedProductId: String(mapping?.selectedProductId || ""),
      };
    })
  );
  const collectionId = ids.collectionId;
  const mapping = collectionId ? collectionById.get(collectionId) || null : null;
  const source = context.brownCollections?.get?.(collectionId) || null;
  const inspected = mapping ? inspectCollectionMapping(mapping, source, context.categorySnapshot) : { eligible: false, reasons: ["missing_collection_mapping"] };
  const collection = {
    collectionId,
    status: String(mapping?.status || "missing"),
    revision: Number(mapping?.revision || 0),
    giniCategoryId: String(mapping?.giniCategoryId || ""),
    giniSubcategoryId: String(mapping?.giniSubcategoryId || ""),
    eligible: inspected.eligible === true,
    reasons: [...(inspected.reasons || [])].map(String).sort(),
  };
  const colorKeys = new Set();
  const sizeKeys = new Set();
  for (const variant of productVariants(product)) {
    const colorKey = colorKeyFromColor(variant?.color);
    if (colorKey) colorKeys.add(colorKey);
    for (const size of variant?.sizes || []) {
      const sizeKey = sizeKeyFromSize(size?.size || size?.name || "");
      if (sizeKey) sizeKeys.add(sizeKey);
    }
  }
  const colors = sorted(
    [...colorKeys].map((key) => {
      const row = colorByKey.get(key) || null;
      return {
        colorKey: key,
        status: String(row?.status || "missing"),
        revision: Number(row?.revision || 0),
        giniColorValue: String(row?.giniColorValue || ""),
      };
    })
  );
  const sizes = sorted(
    [...sizeKeys].map((key) => {
      const row = sizeByKey.get(key) || null;
      return {
        sizeKey: key,
        status: String(row?.status || "missing"),
        revision: Number(row?.revision || 0),
        giniSizeValue: String(row?.giniSizeValue || ""),
      };
    })
  );
  const productId = String(product?._id || product?.id || "");
  const skuRows = [
    ...(context.variantSkus || []),
    ...[...(context.eligibility?.skuByIdentity?.values?.() || [])],
  ];
  const seenSku = new Set();
  const variantSkus = sorted(
    skuRows
      .filter((row) => String(row.productId || "") === productId)
      .filter((row) => {
        const stamp = `${row.variantId || ""}:${row.sizeId || ""}:${row.status || ""}:${row.revision || 0}:${row.approvedSku || ""}`;
        if (seenSku.has(stamp)) return false;
        seenSku.add(stamp);
        return true;
      })
      .map((row) => ({
        variantId: String(row.variantId || ""),
        sizeId: String(row.sizeId || ""),
        status: String(row.status || ""),
        revision: Number(row.revision || 0),
        approvedSku: String(row.approvedSku || ""),
        candidateSku: String(row.candidateSku || ""),
      }))
  );
  return { groups, vendors, collection, colors, sizes, variantSkus };
}

export function scopedCommissionDependencies(product, rules = []) {
  const ids = productIds(product);
  const relevant = (rules || []).filter((rule) => commissionRelevant(rule, ids));
  const winner = winningCommission(product, rules);
  return {
    winningRule: ruleStamp(winner),
    relevantRules: relevant.map(ruleStamp).sort(),
  };
}

export function buildScopedAdoptionEvidence(input = {}) {
  const product = input.product || {};
  const context = input.context || {};
  const mapping = scopedMappingDependencies(product, context);
  const commission = scopedCommissionDependencies(product, context.rules || []);
  const commercial = {
    version: ADOPTION_EVIDENCE_VERSION,
    merchantId: String(input.merchantId || ""),
    brownstoreProductId: String(input.brownstoreProductId || product._id || ""),
    sku: String(input.sku || ""),
    sourceFingerprint: String(input.sourceFingerprint || ""),
    localApprovedPrice: input.localApprovedPrice ?? null,
    localApprovedStock: input.localApprovedStock ?? null,
    giniProductId: String(input.giniProductId || ""),
    remoteSku: String(input.remoteSku || ""),
    remotePrice: input.remotePrice ?? null,
    remoteStock: input.remoteStock ?? null,
    remoteVisibility: input.remoteVisibility ?? null,
    result: String(input.result || ""),
    blockers: input.blockers || [],
    duplicateGroups: mapping.groups,
    vendorSelections: mapping.vendors,
    collectionMapping: mapping.collection,
    colorMappings: mapping.colors,
    sizeMappings: mapping.sizes,
    variantSkuMappings: mapping.variantSkus,
    commission,
  };
  return {
    evidenceVersion: ADOPTION_EVIDENCE_VERSION,
    scopedMappingStamp: fingerprintOf({
      duplicateGroups: mapping.groups,
      vendorSelections: mapping.vendors,
      collectionMapping: mapping.collection,
      colorMappings: mapping.colors,
      sizeMappings: mapping.sizes,
      variantSkuMappings: mapping.variantSkus,
    }),
    scopedCommissionStamp: fingerprintOf(commission),
    fingerprint: fingerprintOf(commercial),
    dependencies: {
      duplicateGroupKeys: mapping.groups.map((row) => row.groupKey),
      vendorStatuses: mapping.vendors,
      collectionStatus: mapping.collection.status,
      collectionEligible: mapping.collection.eligible,
      commissionWinningRule: commission.winningRule,
    },
  };
}
