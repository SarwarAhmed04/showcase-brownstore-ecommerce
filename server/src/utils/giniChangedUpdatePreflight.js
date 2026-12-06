/**
 * Local candidate counts for a future GINI Changed Update.
 * This is not a Changed Preview, not Changed Sync, and not update authorization.
 * No row is updateEligible. Live identity and the live category tree are unchecked.
 */
import { holdCatalogStock } from "./catalogBlocks.js";
import { confirmedFieldsFromRecords } from "./giniConfirmedFields.js";
import { partnerPricePreview } from "./partnerCatalog.js";
import { evaluatePlatformEligibility } from "./platformEligibility.js";
import { taxonomyValuesForProduct } from "./platformTaxonomy.js";
import { toResolvedProduct } from "./productView.js";
import { buildGiniPlanFromParts, giniPayloadHash } from "./giniSyncEvaluate.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import { variantParentProtected } from "./giniVariantGuard.js";

export const PREFLIGHT_BATCH_SIZE = 250;
export const PREFLIGHT_BATCH_MIN = 200;
export const PREFLIGHT_BATCH_MAX = 300;

export const PREFLIGHT_COUNT_KEYS = Object.freeze([
  "totalConfirmedSends",
  "validConfirmedRecords",
  "localPriceCandidates",
  "localQuantityCandidates",
  "localPriceAndQuantityCandidates",
  "hashOnlyCandidates",
  "unchangedCandidates",
  "missingMapping",
  "mappingNotChecked",
  "duplicateOwnershipCandidates",
  "duplicateOwnershipUnresolved",
  "missingConfirmedFields",
  "missingPayloadHash",
  "missingProducts",
  "identityUnverified",
  "locallyBlocked",
  "inspectionErrors",
]);

const CANDIDATE_COUNTS = Object.freeze({
  local_price: "localPriceCandidates",
  local_quantity: "localQuantityCandidates",
  local_price_and_quantity: "localPriceAndQuantityCandidates",
  hash_only: "hashOnlyCandidates",
  unchanged: "unchangedCandidates",
});

function numericId(value) {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text);
  return text;
}

export function emptyPreflightCounts() {
  return Object.fromEntries(PREFLIGHT_COUNT_KEYS.map((key) => [key, 0]));
}

/**
 * Saved ids are copied into the payload. The live tree is not loaded, so a
 * present mapping is not_checked and is never reported as invalid_mapping.
 */
export function mappingForPreflight(saved) {
  const categoryId = String(saved?.categoryId || "").trim();
  const subcategoryId = String(saved?.subcategoryId || "").trim();
  if (!categoryId && !subcategoryId) {
    return { status: "missing", blockers: ["missing_mapping"], category: null, subcategory: null };
  }
  return {
    status: "not_checked",
    blockers: [],
    category: { id: numericId(categoryId), name: "" },
    subcategory: { id: numericId(subcategoryId), name: "" },
  };
}

export function indexedOwnership(product, send, ownerRows) {
  const key = giniSkuKey(send?.sku || product?.itemCode);
  const ids = [];
  for (const row of ownerRows || []) {
    if (!key || giniSkuKey(row?.itemCode) !== key) continue;
    const id = String(row?._id || "");
    if (id && !ids.includes(id)) ids.push(id);
  }
  const self = product?._id ? String(product._id) : "";
  if (ids.length > 1 || (ids.length === 1 && self && ids[0] !== self)) {
    const ownerIds = self && !ids.includes(self) ? [...ids, self] : ids;
    return { ownership: "duplicate", ownerIds };
  }
  return { ownership: "unresolved", ownerIds: self ? [self] : ids };
}

export function buildLocalPreflightPlan({ product, rules, eligibility, ownerIds, mapping, protectedVariantSkuKeys }) {
  const held = holdCatalogStock(product, eligibility?.catalogBlocks);
  const resolved = toResolvedProduct(held);
  return buildGiniPlanFromParts({
    doc: product,
    resolved,
    priced: partnerPricePreview(product, rules || []),
    duplicateProductIds: ownerIds?.length ? ownerIds : [String(product?._id || "")],
    mapping,
    existing: null,
    protectedVariantSku: variantParentProtected(giniSkuKey(product?.itemCode), protectedVariantSkuKeys),
  });
}

function locallyInactive(product, resolved, eligibility) {
  if (!product || !eligibility) return false;
  if (resolved?.isActive === false) return true;
  const decision = evaluatePlatformEligibility(product, eligibility);
  return (decision.reasons || []).some((reason) => reason.code !== "taxonomy_config_missing");
}

/**
 * One confirmed send compared with current BrownStore data.
 * `localCandidate` marks a price, quantity, or hash difference. It is not authorization.
 */
export function classifyLocalChangedUpdate({
  send,
  product,
  creates,
  audits,
  rules,
  eligibility,
  ownerRows,
  protectedVariantSkuKeys,
} = {}) {
  const ownership = indexedOwnership(product, send, ownerRows);
  const result = {
    localCandidate: false,
    candidate: "",
    validConfirmedRecord: false,
    missingMapping: false,
    mappingNotChecked: false,
    duplicateOwnership: ownership.ownership,
    missingConfirmedFields: false,
    missingPayloadHash: !String(send?.payloadHash || ""),
    missingProduct: !product,
    identityUnverified: true,
    locallyBlocked: false,
    blockers: [],
    confirmedPrice: null,
    confirmedQuantity: null,
    currentPrice: null,
    currentQuantity: null,
  };
  if (!product) return result;

  const saved = taxonomyValuesForProduct(product, eligibility);
  const mapping = mappingForPreflight(saved);
  result.missingMapping = mapping.status === "missing";
  result.mappingNotChecked = mapping.status === "not_checked";
  const plan = buildLocalPreflightPlan({
    product,
    rules,
    eligibility,
    ownerIds: ownership.ownerIds,
    mapping,
    protectedVariantSkuKeys,
  });
  const blocked = (plan.blockers || []).filter((code) => code && code !== "existing_gini_product");
  const inactive = locallyInactive(product, toResolvedProduct(holdCatalogStock(product, eligibility?.catalogBlocks)), eligibility);
  result.blockers = inactive ? ["product_inactive", ...blocked] : blocked;
  result.locallyBlocked = result.blockers.length > 0;
  result.currentPrice = Number.isInteger(plan.giniPrice) ? plan.giniPrice : null;
  result.currentQuantity = Number.isInteger(plan.quantity) ? plan.quantity : null;
  if (result.missingPayloadHash) return result;

  const confirmed = confirmedFieldsFromRecords(send, creates, audits);
  if (!confirmed) {
    result.missingConfirmedFields = true;
    return result;
  }
  result.confirmedPrice = confirmed.giniPrice;
  result.confirmedQuantity = confirmed.quantity;
  result.validConfirmedRecord = true;
  if (result.currentPrice == null || result.currentQuantity == null) return result;

  const priceDiffers = result.currentPrice !== result.confirmedPrice;
  const quantityDiffers = result.currentQuantity !== result.confirmedQuantity;
  if (priceDiffers && quantityDiffers) result.candidate = "local_price_and_quantity";
  else if (priceDiffers) result.candidate = "local_price";
  else if (quantityDiffers) result.candidate = "local_quantity";
  else if (giniPayloadHash(plan.payloadPreview) !== String(send.payloadHash || "")) result.candidate = "hash_only";
  else result.candidate = "unchanged";
  result.localCandidate = result.candidate !== "unchanged" && result.candidate !== "";
  return result;
}

export function accumulatePreflightRow(counts, row) {
  if (!row) return counts;
  if (row.validConfirmedRecord) counts.validConfirmedRecords += 1;
  const candidateKey = CANDIDATE_COUNTS[row.candidate];
  if (candidateKey) counts[candidateKey] += 1;
  if (row.missingMapping) counts.missingMapping += 1;
  if (row.mappingNotChecked) counts.mappingNotChecked += 1;
  if (row.duplicateOwnership === "duplicate") counts.duplicateOwnershipCandidates += 1;
  if (row.duplicateOwnership === "unresolved") counts.duplicateOwnershipUnresolved += 1;
  if (row.missingConfirmedFields) counts.missingConfirmedFields += 1;
  if (row.missingPayloadHash) counts.missingPayloadHash += 1;
  if (row.missingProduct) counts.missingProducts += 1;
  if (row.locallyBlocked) counts.locallyBlocked += 1;
  return counts;
}

function assertForwardBatch(sends, afterId) {
  let previous = afterId == null ? "" : String(afterId);
  const seen = new Set();
  for (const send of sends) {
    const id = String(send?._id || "");
    if (!id || seen.has(id) || (previous && id <= previous)) {
      const error = new Error("preflight_batch_not_forward");
      error.code = "preflight_batch_not_forward";
      throw error;
    }
    seen.add(id);
    previous = id;
  }
}

/**
 * Counts one _id batch at a time. Callers must page sends with `_id > afterId`,
 * sorted ascending, and must not return more than `batchSize` rows.
 * `onRow` runs only after a row is counted. A callback error is not an inspection error.
 */
export async function runChangedUpdatePreflight({
  readSendBatch,
  readProducts,
  readCreates,
  readAudits,
  readOwners,
  rules = [],
  eligibility = null,
  protectedVariantSkuKeys = new Set(),
  classify = classifyLocalChangedUpdate,
  onRow = null,
  batchSize = PREFLIGHT_BATCH_SIZE,
} = {}) {
  if (!Number.isInteger(batchSize) || batchSize < PREFLIGHT_BATCH_MIN || batchSize > PREFLIGHT_BATCH_MAX) {
    const error = new Error("batch_size_refused");
    error.code = "batch_size_refused";
    throw error;
  }
  const counts = emptyPreflightCounts();
  let afterId = null;
  let batches = 0;
  while (batches < 100000) {
    const sends = await readSendBatch({ afterId, limit: batchSize });
    if (!Array.isArray(sends) || !sends.length) break;
    if (sends.length > batchSize) {
      const error = new Error("batch_limit_exceeded");
      error.code = "batch_limit_exceeded";
      throw error;
    }
    assertForwardBatch(sends, afterId);
    batches += 1;
    const productIds = [...new Set(sends.map((send) => String(send?.productId || "")).filter(Boolean))];
    const products = await readProducts(productIds);
    const byId = new Map((products || []).map((product) => [String(product._id), product]));
    const creates = await readCreates(sends);
    const audits = await readAudits(sends);
    const codes = [...new Set(sends.flatMap((send) => {
      const product = byId.get(String(send?.productId || ""));
      return [send?.sku, product?.itemCode].filter(Boolean);
    }))];
    const ownerRows = codes.length ? await readOwners(codes) : [];
    counts.totalConfirmedSends += sends.length;
    for (const send of sends) {
      counts.identityUnverified += 1;
      let row = null;
      try {
        row = classify({
          send,
          product: byId.get(String(send?.productId || "")) || null,
          creates,
          audits,
          rules,
          eligibility,
          ownerRows,
          protectedVariantSkuKeys,
        });
        accumulatePreflightRow(counts, row);
      } catch {
        counts.inspectionErrors += 1;
        row = null;
      }
      if (row && onRow) onRow(row);
    }
    afterId = sends[sends.length - 1]._id;
    if (sends.length < batchSize) break;
  }
  return {
    readOnly: true,
    writesIssued: 0,
    giniRequests: 0,
    localCandidateOnly: true,
    batchSize,
    batches,
    counts,
  };
}
