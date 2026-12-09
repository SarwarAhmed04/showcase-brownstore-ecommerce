/**
 * Local eligibility for price and quantity candidates only.
 * Ownership is proven with indexed itemCode batches. This is not update authorization.
 */
import {
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_PILOT_UPDATE,
} from "./giniProductUpdateContract.js";
import { isLocalUpdateCandidate } from "./giniChangedUpdateCandidateBreakdown.js";
import { normalizedOwnershipDecision } from "./giniChangedUpdateOwnershipVerification.js";
import { giniSkuKey, normalizeGiniItemCode } from "./giniSyncOnePlan.js";

export const ELIGIBILITY_QUERY_BATCH = 250;
export const REVIEW_SAMPLE_LIMIT = 5;
export const INCOMPLETE_JOB_READ_LIMIT = 200;
export const OPEN_AUDIT_STATUSES = Object.freeze(["pending", "uncertain", "rate_limited", "pending_verification"]);
export const INCOMPLETE_JOB_STATUSES = Object.freeze(["running", "paused"]);

const REQUIRED_DATA_BLOCKERS = new Set([
  "missing_sku",
  "missing_brand",
  "missing_name",
  "missing_description",
  "name_too_long",
  "description_too_long",
  "price_needs_review",
  "invalid_price",
  "invalid_quantity",
  "missing_image",
  "invalid_image",
]);

const CHANGE_KEYS = Object.freeze({
  local_price: "priceOnly",
  local_quantity: "quantityOnly",
  local_price_and_quantity: "priceAndQuantity",
});

const DISPOSITION_FOR_REASON = Object.freeze({
  pending_live_verification: "locallyEligiblePendingLiveVerification",
  missing_gini_product_id: "blocked",
  unresolved_audit_or_job: "unresolved",
  duplicate_sku: "blocked",
  variant_parent_protected: "blocked",
  multi_color: "blocked",
  parent_sku_owner_conflict: "blocked",
  product_inactive: "blocked",
  missing_mapping: "blocked",
  missing_required_data: "blocked",
  ownership_unresolved: "unresolved",
});

export const ELIGIBILITY_REASONS = Object.freeze(Object.keys(DISPOSITION_FOR_REASON));

const RESERVED_REVIEW_KEYS = new Set([
  giniSkuKey(GINI_PILOT_UPDATE.sku),
  ...GINI_COMPLETED_PILOT_UPDATES.map((item) => giniSkuKey(item.sku)),
  giniSkuKey(GINI_BLOCKED_PILOT_UPDATE.sku),
  giniSkuKey(GINI_HISTORICAL_PILOT_UPDATE.sku),
]);

const RISK = Object.freeze({
  local_price: 0,
  local_quantity: 1,
  local_price_and_quantity: 2,
});

function emptyChangeCounts() {
  return { priceOnly: 0, quantityOnly: 0, priceAndQuantity: 0 };
}

function emptyHashOnly() {
  return {
    total: 0,
    excludedFromEligibility: true,
    automaticUpdateCandidates: false,
    countsOverlap: true,
    locallyBlocked: 0,
    missingMapping: 0,
    duplicateOwnership: 0,
    multiColor: 0,
    protectedVariantParent: 0,
  };
}

export function emptyEligibilityState() {
  const reasons = {};
  for (const reason of ELIGIBILITY_REASONS) reasons[reason] = 0;
  return {
    evaluated: 0,
    byChange: emptyChangeCounts(),
    disposition: {
      locallyEligiblePendingLiveVerification: 0,
      blocked: 0,
      unresolved: 0,
    },
    byChangeAndDisposition: {
      locallyEligiblePendingLiveVerification: emptyChangeCounts(),
      blocked: emptyChangeCounts(),
      unresolved: emptyChangeCounts(),
    },
    reasons,
    separate: {
      hashOnly: emptyHashOnly(),
      missingProducts: 0,
      missingGiniProductId: 0,
      unchanged: 0,
    },
    pilot: {
      sku: GINI_PILOT_UPDATE.sku,
      productId: GINI_PILOT_UPDATE.productId,
      giniProductId: GINI_PILOT_UPDATE.giniProductId,
      seen: false,
      candidate: "",
      outstandingPriceQuantityChange: false,
    },
    eligible: [],
    openWorkReadComplete: true,
  };
}

/** Exact itemCode values an index can match for one raw code. */
export function indexedItemCodeQueries(codes) {
  const values = new Set();
  for (const code of codes || []) {
    const raw = String(code ?? "").trim();
    if (!raw) continue;
    values.add(raw);
    const normalized = normalizeGiniItemCode(raw);
    if (normalized) values.add(normalized);
    const key = giniSkuKey(raw);
    if (key) values.add(key);
  }
  return [...values];
}

export function chunkValues(values, size = ELIGIBILITY_QUERY_BATCH) {
  const list = [...(values || [])];
  const chunks = [];
  const width = Number.isInteger(size) && size > 0 ? size : ELIGIBILITY_QUERY_BATCH;
  for (let index = 0; index < list.length; index += width) chunks.push(list.slice(index, index + width));
  return chunks;
}

function changeKey(candidate) {
  return CHANGE_KEYS[candidate] || "";
}

function parentConflicts(row, parentOwner) {
  if (!parentOwner) return false;
  if (parentOwner.conflict === true) return true;
  const parentId = String(parentOwner.productId || "");
  return Boolean(parentId) && parentId !== String(row?.productId || "");
}

function itemOwnerDecision(row, owners, unreadable) {
  return normalizedOwnershipDecision(row, owners, null, { unreadable: unreadable === true });
}

function hasRequiredDataBlocker(row) {
  return (row?.blockers || []).some((code) => REQUIRED_DATA_BLOCKERS.has(code));
}

function hasOtherBlocker(row) {
  return (row?.blockers || []).some((code) => (
    code
    && code !== "existing_gini_product"
    && code !== "duplicate_brownstore_sku"
    && code !== "variant_parent_protected"
    && code !== "product_inactive"
    && code !== "missing_mapping"
    && !REQUIRED_DATA_BLOCKERS.has(code)
  ));
}

/**
 * One primary reason. The first match wins, so reason totals do not overlap.
 * Live GINI identity stays pending on the eligible reason.
 */
export function classifyCandidateEligibility(row, {
  owners = [],
  parentOwner = null,
  unreadable = false,
  openWork = false,
  openWorkReadComplete = true,
} = {}) {
  const change = changeKey(row?.candidate);
  if (!change) return null;
  let reason = "pending_live_verification";
  const ownersDuplicate = row?.duplicateOwnership === "duplicate"
    || (row?.blockers || []).includes("duplicate_brownstore_sku")
    || itemOwnerDecision(row, owners, false) === "duplicate";
  if (!String(row?.giniProductId || "").trim()) reason = "missing_gini_product_id";
  else if (openWork === true) reason = "unresolved_audit_or_job";
  else if (ownersDuplicate) reason = "duplicate_sku";
  else if ((row?.blockers || []).includes("variant_parent_protected")) reason = "variant_parent_protected";
  else if (row?.multiColor === true) reason = "multi_color";
  else if (parentConflicts(row, parentOwner)) reason = "parent_sku_owner_conflict";
  else if ((row?.blockers || []).includes("product_inactive")) reason = "product_inactive";
  else if (row?.missingMapping === true || (row?.blockers || []).includes("missing_mapping")) reason = "missing_mapping";
  else if (hasRequiredDataBlocker(row) || hasOtherBlocker(row) || (row?.locallyBlocked === true && reason === "pending_live_verification")) reason = "missing_required_data";
  else if (unreadable === true || itemOwnerDecision(row, owners, unreadable) !== "unique") reason = "ownership_unresolved";
  if (reason === "pending_live_verification" && openWorkReadComplete !== true) reason = "unresolved_audit_or_job";
  return {
    change,
    reason,
    disposition: DISPOSITION_FOR_REASON[reason],
  };
}

function pilotMatches(row) {
  const target = GINI_PILOT_UPDATE;
  return giniSkuKey(row?.skuKey || row?.itemCode) === giniSkuKey(target.sku)
    || String(row?.productId || "") === target.productId
    || String(row?.giniProductId || "") === target.giniProductId;
}

function observePilot(state, row) {
  if (!pilotMatches(row)) return;
  state.pilot.seen = true;
  if (!state.pilot.candidate) state.pilot.candidate = row?.candidate || "";
  if (isLocalUpdateCandidate(row)) state.pilot.outstandingPriceQuantityChange = true;
}

function observeHashOnly(state, row) {
  if (row?.candidate !== "hash_only") return;
  const hashOnly = state.separate.hashOnly;
  hashOnly.total += 1;
  if (row.locallyBlocked === true) hashOnly.locallyBlocked += 1;
  if (row.missingMapping === true) hashOnly.missingMapping += 1;
  if (row.duplicateOwnership === "duplicate") hashOnly.duplicateOwnership += 1;
  if (row.multiColor === true) hashOnly.multiColor += 1;
  if ((row.blockers || []).includes("variant_parent_protected")) hashOnly.protectedVariantParent += 1;
}

function observeSeparated(state, row) {
  observePilot(state, row);
  observeHashOnly(state, row);
  if (row?.missingProduct === true) state.separate.missingProducts += 1;
  if (row?.candidate === "unchanged") state.separate.unchanged += 1;
  const giniProductId = String(row?.giniProductId || "").trim();
  if (!row?.missingProduct && !giniProductId && !isLocalUpdateCandidate(row)) state.separate.missingGiniProductId += 1;
}

function addDecision(state, decision) {
  state.evaluated += 1;
  state.byChange[decision.change] += 1;
  state.disposition[decision.disposition] += 1;
  state.byChangeAndDisposition[decision.disposition][decision.change] += 1;
  state.reasons[decision.reason] += 1;
}

function sampleRow(row) {
  return {
    candidate: row.candidate,
    productId: String(row.productId || ""),
    skuKey: String(row.skuKey || ""),
    itemCode: String(row.itemCode || ""),
    giniProductId: String(row.giniProductId || ""),
    confirmedPrice: row.confirmedPrice,
    currentPrice: row.currentPrice,
    confirmedQuantity: row.confirmedQuantity,
    currentQuantity: row.currentQuantity,
  };
}

export function selectReviewSamples(rows, limit = REVIEW_SAMPLE_LIMIT) {
  const chosen = [...(rows || [])]
    .filter((row) => row && !RESERVED_REVIEW_KEYS.has(giniSkuKey(row.skuKey || row.itemCode)))
    .sort((left, right) => (
      (RISK[left.candidate] ?? 9) - (RISK[right.candidate] ?? 9)
      || String(left.productId).localeCompare(String(right.productId))
      || String(left.skuKey).localeCompare(String(right.skuKey))
    ))
    .slice(0, limit);
  return chosen.map((row) => ({
    candidate: row.candidate,
    productId: String(row.productId),
    sku: normalizeGiniItemCode(row.itemCode || row.skuKey),
    giniProductId: String(row.giniProductId || ""),
    confirmedPrice: row.confirmedPrice,
    currentPrice: row.currentPrice,
    confirmedQuantity: row.confirmedQuantity,
    currentQuantity: row.currentQuantity,
    updateAuthorization: false,
    manualReviewOnly: true,
  }));
}

function sumCounts(counts) {
  return Object.values(counts).reduce((total, value) => total + value, 0);
}

export function evaluateEligibilityRows(rows, contexts = new Map(), { openWorkReadComplete = true } = {}) {
  const state = emptyEligibilityState();
  state.openWorkReadComplete = openWorkReadComplete === true;
  const eligible = [];
  for (const row of rows || []) {
    observeSeparated(state, row);
    if (!isLocalUpdateCandidate(row)) continue;
    const key = `${String(row?.productId || "")}|${String(row?.skuKey || "")}`;
    const context = contexts.get(key) || {};
    const decision = classifyCandidateEligibility(row, { ...context, openWorkReadComplete: state.openWorkReadComplete });
    if (!decision) continue;
    addDecision(state, decision);
    if (decision.disposition === "locallyEligiblePendingLiveVerification") eligible.push(sampleRow(row));
  }
  return eligibilityReport(state, selectReviewSamples(eligible));
}

export function eligibilityReport(state, reviewSamples = null) {
  const source = state || emptyEligibilityState();
  const samples = reviewSamples || selectReviewSamples(source.eligible || []);
  const dispositionSum = sumCounts(source.disposition);
  const changeSum = sumCounts(source.byChange);
  const reasonSum = sumCounts(source.reasons);
  const dispositionChanges = Object.entries(source.byChangeAndDisposition).every(([name, counts]) => sumCounts(counts) === source.disposition[name]);
  return {
    readOnly: true,
    giniRequests: 0,
    writesIssued: 0,
    updateAuthorization: false,
    manualReviewOnly: true,
    catalogScan: false,
    ownershipMethod: "indexed_itemCode_batches",
    identityVerification: "pending_live_gini",
    evaluatedCandidates: source.evaluated,
    reconciled: changeSum === source.evaluated && dispositionSum === source.evaluated && reasonSum === source.evaluated && dispositionChanges,
    byChange: { ...source.byChange },
    disposition: { ...source.disposition },
    byChangeAndDisposition: {
      locallyEligiblePendingLiveVerification: { ...source.byChangeAndDisposition.locallyEligiblePendingLiveVerification },
      blocked: { ...source.byChangeAndDisposition.blocked },
      unresolved: { ...source.byChangeAndDisposition.unresolved },
    },
    blockerReasons: { ...source.reasons },
    separate: {
      hashOnly: { ...source.separate.hashOnly },
      missingProducts: source.separate.missingProducts,
      missingGiniProductId: source.separate.missingGiniProductId,
      unchanged: source.separate.unchanged,
    },
    pilot: { ...source.pilot },
    openWorkReadComplete: source.openWorkReadComplete === true,
    reviewSampleLimit: REVIEW_SAMPLE_LIMIT,
    reviewSampleCount: samples.length,
    reviewSamples: samples,
  };
}
