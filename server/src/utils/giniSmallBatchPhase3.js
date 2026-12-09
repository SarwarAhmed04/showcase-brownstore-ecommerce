/**
 * Read-only readiness audit for the three small-batch products.
 * The ids below are historical Phase 2 evidence. They are not a fresh
 * production verification and they do not authorize an update.
 */
import { CANDIDATE_WRITE_GATES, candidateWriteGatesOff } from "./giniCandidateLiveIdentity.js";
import {
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  giniPilotReplayRefusal,
} from "./giniProductUpdateContract.js";
import { smallBatchIdentityExcluded } from "./giniSmallBatchPhase1.js";
import { SMALL_BATCH_PHASE2_REPORT_KEYS, SMALL_BATCH_PHASE2_RESULT_KEYS } from "./giniSmallBatchPhase2.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const SMALL_BATCH_PHASE3_CATEGORY_ID = "9";
export const SMALL_BATCH_PHASE3_SUBCATEGORY_ID = "21";

export const SMALL_BATCH_PHASE3_CANDIDATES = Object.freeze([
  Object.freeze({
    sku: "KLF03PGEU",
    productId: "6ad7963ddd26f959d462f8e7",
    giniProductId: "599059",
    confirmedPrice: 328500,
    livePrice: 328500,
    plannedPrice: 412500,
    quantity: 4,
    categoryId: SMALL_BATCH_PHASE3_CATEGORY_ID,
    subcategoryId: SMALL_BATCH_PHASE3_SUBCATEGORY_ID,
    historicalEvidence: true,
    freshVerification: false,
  }),
  Object.freeze({
    sku: "KLF03CHMEU",
    productId: "6ad7963ddd26f959d462f8ec",
    giniProductId: "599060",
    confirmedPrice: 252750,
    livePrice: 252750,
    plannedPrice: 317500,
    quantity: 1,
    categoryId: SMALL_BATCH_PHASE3_CATEGORY_ID,
    subcategoryId: SMALL_BATCH_PHASE3_SUBCATEGORY_ID,
    historicalEvidence: true,
    freshVerification: false,
  }),
  Object.freeze({
    sku: "HMF01RDEU",
    productId: "6ad7963ddd26f959d462f8f2",
    giniProductId: "599061",
    confirmedPrice: 328500,
    livePrice: 328500,
    plannedPrice: 412500,
    quantity: 2,
    categoryId: SMALL_BATCH_PHASE3_CATEGORY_ID,
    subcategoryId: SMALL_BATCH_PHASE3_SUBCATEGORY_ID,
    historicalEvidence: true,
    freshVerification: false,
  }),
]);

export const SMALL_BATCH_PHASE3_REUSED_SAFEGUARDS = Object.freeze([
  "completed_pilot_replay_before_any_job",
  "both_update_write_gates",
  "confirm_full_hash_before_claim",
  "one_shot_preview_claim",
  "request_sent_claim_before_put",
  "per_sku_lock",
  "fresh_get_immediately_before_put",
  "price_only_body",
  "post_put_read_back",
  "timeout_reconcile_without_second_put",
  "image_hold_blocks_price_put",
]);

export const SMALL_BATCH_PHASE3_REJECTED_REUSE = Object.freeze([
  "single_allowlist_sku",
  "tsf01_category_pin",
  "shared_preview_for_three_puts",
  "scope_or_sku_list_update",
  "automatic_retry",
  "resume_of_a_sent_job",
]);

export const SMALL_BATCH_PHASE3_FUTURE_PLAN = Object.freeze([
  "fresh_readonly_selector_comparison",
  "explicit_authorization_for_each_sku",
  "no_unrelated_product",
  "immutable_identity_price_and_quantity",
  "fresh_get_before_each_put",
  "one_shot_claim_per_product",
  "conditional_full_hash",
  "post_put_read_back",
  "no_automatic_retry",
  "partial_success_stops_the_rest",
  "in_process_write_latch",
]);

export const SMALL_BATCH_PHASE3_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "updateAuthorization",
  "executionReady",
  "batchAuthorized",
  "writeGatesOff",
  "allowlistPreserved",
  "completedPilotsReplayBlocked",
  "identitiesFrozen",
  "historicalEvidence",
  "freshVerification",
  "freshComparisonStatus",
  "identitiesStillMatch",
  "freshMismatches",
  "reason",
  "blockers",
  "candidates",
  "reusedSafeguards",
  "rejectedReuse",
  "futurePlan",
]);

function allowlistPreserved() {
  const only = GINI_PILOT_ALLOWLIST.length === 1 ? GINI_PILOT_ALLOWLIST[0] : null;
  const batchIds = new Set(SMALL_BATCH_PHASE3_CANDIDATES.flatMap((candidate) => [candidate.productId, candidate.giniProductId]));
  return Boolean(only)
    && only === GINI_PILOT_UPDATE
    && only.sku === "TSF01PBEU"
    && only.productId === "6ad7963ddd26f959d462f8bd"
    && only.giniProductId === "599058"
    && only.confirmedPrice === 303250
    && only.plannedPrice === 381000
    && only.quantity === 10
    && only.categoryId === "9"
    && only.subcategoryId === "21"
    && GINI_COMPLETED_PILOT_UPDATES.every((item) => item !== only)
    && SMALL_BATCH_PHASE3_CANDIDATES.every((candidate) => candidate.sku !== only.sku)
    && !batchIds.has(only.productId)
    && !batchIds.has(only.giniProductId);
}

function completedPilotsReplayBlocked() {
  return GINI_COMPLETED_PILOT_UPDATES.length === 2
    && GINI_COMPLETED_PILOT_UPDATES.every((item) => (
      giniPilotReplayRefusal({
        sku: item.sku,
        productId: item.productId,
        giniProductId: item.giniProductId,
      }) === "completed_pilot_replay_refused"
      && smallBatchIdentityExcluded(item)
    ))
    && SMALL_BATCH_PHASE3_CANDIDATES.every((candidate) => giniPilotReplayRefusal(candidate) === "");
}

function historicalEvidenceReady() {
  const expected = [
    ["KLF03PGEU", "6ad7963ddd26f959d462f8e7", "599059", 328500, 412500, 4],
    ["KLF03CHMEU", "6ad7963ddd26f959d462f8ec", "599060", 252750, 317500, 1],
    ["HMF01RDEU", "6ad7963ddd26f959d462f8f2", "599061", 328500, 412500, 2],
  ];
  if (SMALL_BATCH_PHASE3_CANDIDATES.length !== expected.length) return false;
  const productIds = new Set();
  const giniIds = new Set();
  return expected.every((item, index) => {
    const candidate = SMALL_BATCH_PHASE3_CANDIDATES[index];
    const [sku, productId, giniProductId, confirmedPrice, plannedPrice, quantity] = item;
    if (!candidate || candidate.sku !== sku || candidate.productId !== productId || candidate.giniProductId !== giniProductId) return false;
    if (candidate.confirmedPrice !== confirmedPrice || candidate.livePrice !== confirmedPrice || candidate.plannedPrice !== plannedPrice || candidate.quantity !== quantity) return false;
    if (candidate.categoryId !== SMALL_BATCH_PHASE3_CATEGORY_ID || candidate.subcategoryId !== SMALL_BATCH_PHASE3_SUBCATEGORY_ID) return false;
    if (candidate.historicalEvidence !== true || candidate.freshVerification !== false) return false;
    if (productIds.has(productId) || giniIds.has(giniProductId)) return false;
    if (smallBatchIdentityExcluded(candidate)) return false;
    productIds.add(productId);
    giniIds.add(giniProductId);
    return true;
  });
}

function publicCandidate(candidate) {
  return {
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    confirmedPrice: candidate.confirmedPrice,
    livePrice: candidate.livePrice,
    plannedPrice: candidate.plannedPrice,
    quantity: candidate.quantity,
    categoryId: candidate.categoryId,
    subcategoryId: candidate.subcategoryId,
    historicalEvidence: true,
    freshVerification: false,
    priceOnly: candidate.plannedPrice !== candidate.livePrice,
    quantityUnchanged: true,
  };
}

function sameIdentity(row, expected) {
  return giniSkuKey(row?.sku) === giniSkuKey(expected.sku)
    && String(row?.productId || "") === expected.productId
    && String(row?.giniProductId || "") === expected.giniProductId;
}

function keySetMatches(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function exactInt(value, expected) {
  return Number.isInteger(value) && value === expected;
}

function resultMismatches(result, expected) {
  const mismatches = [];
  if (!exactInt(result.confirmedPrice, expected.confirmedPrice) || !exactInt(result.plannedPrice, expected.plannedPrice) || !exactInt(result.livePrice, expected.confirmedPrice)) {
    mismatches.push(`${expected.sku}:price`);
  }
  if (!exactInt(result.quantity, expected.quantity) || !exactInt(result.liveQuantity, expected.quantity)) {
    mismatches.push(`${expected.sku}:quantity`);
  }
  if (giniSkuKey(result.liveSku) !== giniSkuKey(expected.sku) || String(result.liveGiniProductId || "") !== expected.giniProductId) {
    mismatches.push(`${expected.sku}:live_identity`);
  }
  if (String(result.savedCategoryId || "") !== expected.categoryId || String(result.liveCategoryId || "") !== expected.categoryId) {
    mismatches.push(`${expected.sku}:category`);
  }
  if (String(result.savedSubcategoryId || "") !== expected.subcategoryId || String(result.liveSubcategoryId || "") !== expected.subcategoryId) {
    mismatches.push(`${expected.sku}:subcategory`);
  }
  if (
    result.identityMatched !== true
    || result.categoryMatched !== true
    || result.priceMatched !== true
    || result.quantityMatched !== true
    || result.verified !== true
  ) mismatches.push(`${expected.sku}:verification`);
  if (result.updateAuthorization !== false || result.reason !== "") mismatches.push(`${expected.sku}:result_flags`);
  return mismatches;
}

/**
 * Compare one complete Phase 2 report with the historical identities.
 * A missing report stays pending. Historical candidate rows are not a report.
 * A match is fresh proof of identity only and does not authorize a send.
 */
export function compareSmallBatchPhase2Report(report) {
  if (report == null) {
    return { status: "pending", matches: false, mismatches: ["fresh_selector_comparison_required"] };
  }
  const mismatches = [];
  if (!keySetMatches(report, SMALL_BATCH_PHASE2_REPORT_KEYS)) mismatches.push("report_shape");
  else {
    if (report.readOnly !== true) mismatches.push("read_only");
    if (report.writesIssued !== 0) mismatches.push("writes_issued");
    if (report.giniProductRequests !== SMALL_BATCH_PHASE3_CANDIDATES.length) mismatches.push("request_count");
    if (report.updateAuthorization !== false) mismatches.push("update_authorization");
    if (report.liveVerification !== "verified") mismatches.push("live_verification");
    if (report.writeGatesOff !== true) mismatches.push("write_gates");
    if (report.verified !== true) mismatches.push("verified");
    if (report.reason !== "" || report.sku !== "") mismatches.push("report_flags");
    if (report.selectedCount !== SMALL_BATCH_PHASE3_CANDIDATES.length) mismatches.push("selection_count");
  }
  const results = Array.isArray(report?.results) ? report.results : null;
  if (!results || results.length !== SMALL_BATCH_PHASE3_CANDIDATES.length) mismatches.push("result_count");
  const used = new Set();
  if (results) {
    for (const result of results) {
      if (!keySetMatches(result, SMALL_BATCH_PHASE2_RESULT_KEYS)) {
        mismatches.push("result_shape");
        continue;
      }
      const found = SMALL_BATCH_PHASE3_CANDIDATES.filter((expected) => sameIdentity(result, expected));
      if (found.length !== 1) {
        mismatches.push("identity");
        continue;
      }
      const expected = found[0];
      if (used.has(expected.sku)) {
        mismatches.push(`${expected.sku}:duplicate`);
        continue;
      }
      used.add(expected.sku);
      mismatches.push(...resultMismatches(result, expected));
    }
    for (const expected of SMALL_BATCH_PHASE3_CANDIDATES) {
      if (!used.has(expected.sku)) mismatches.push(`${expected.sku}:missing`);
    }
  }
  const status = mismatches.length ? "mismatch" : "matched";
  return { status, matches: status === "matched", mismatches };
}

export function compareSmallBatchHistoricalEvidence(report) {
  return compareSmallBatchPhase2Report(report);
}

/**
 * Historical ids are frozen for a later comparison. Execution stays unauthorized.
 * Caller arguments cannot supply replacement ids or turn authorization on.
 */
export function assessSmallBatchPhase3Readiness({ gatesOff = false, freshPhase2Report = null } = {}) {
  const gatesOk = gatesOff === true && candidateWriteGatesOff() === true && CANDIDATE_WRITE_GATES.length === 16;
  const allowlistOk = allowlistPreserved();
  const replayOk = completedPilotsReplayBlocked();
  const historicalOk = historicalEvidenceReady();
  const comparison = compareSmallBatchPhase2Report(freshPhase2Report);
  const blockers = [];
  if (!gatesOk) blockers.push("write_gates_enabled");
  if (!allowlistOk) blockers.push("allowlist_drift");
  if (!replayOk) blockers.push("completed_pilot_replay_missing");
  if (!historicalOk) blockers.push("historical_evidence_invalid");
  if (comparison.status === "pending") blockers.push("fresh_selector_comparison_required");
  if (comparison.status === "mismatch") blockers.push("fresh_report_rejected");
  blockers.push("fresh_local_reread_required", "no_per_sku_authorization", "batch_executor_absent");
  const report = {
    readOnly: true,
    writesIssued: 0,
    updateAuthorization: false,
    executionReady: false,
    batchAuthorized: false,
    writeGatesOff: gatesOk,
    allowlistPreserved: allowlistOk,
    completedPilotsReplayBlocked: replayOk,
    identitiesFrozen: historicalOk,
    historicalEvidence: historicalOk,
    freshVerification: comparison.matches === true,
    freshComparisonStatus: comparison.status,
    identitiesStillMatch: comparison.matches === true,
    freshMismatches: [...comparison.mismatches],
    reason: blockers[0] || "execution_not_authorized",
    blockers,
    candidates: SMALL_BATCH_PHASE3_CANDIDATES.map(publicCandidate),
    reusedSafeguards: [...SMALL_BATCH_PHASE3_REUSED_SAFEGUARDS],
    rejectedReuse: [...SMALL_BATCH_PHASE3_REJECTED_REUSE],
    futurePlan: [...SMALL_BATCH_PHASE3_FUTURE_PLAN],
  };
  report.executionReady = false;
  report.batchAuthorized = false;
  report.updateAuthorization = false;
  report.writesIssued = 0;
  report.readOnly = true;
  report.freshVerification = comparison.matches === true;
  report.historicalEvidence = historicalOk;
  const output = {};
  for (const key of SMALL_BATCH_PHASE3_REPORT_KEYS) output[key] = report[key];
  return output;
}

export const SMALL_BATCH_PHASE3_WORKFLOW_KEYS = Object.freeze([
  "identitiesFrozen",
  "freshComparisonStatus",
  "identitiesStillMatch",
  "liveVerification",
  "reasonCodes",
  "giniProductRequests",
  "readOnly",
  "writesIssued",
  "executionReady",
  "batchAuthorized",
  "updateAuthorization",
  "historicalEvidence",
  "freshVerification",
  "historicalCandidates",
  "phase2Report",
]);

/**
 * Pass one Phase 2 report object through the comparison.
 * The historical rows stay in historicalCandidates. This does not rebuild the report.
 */
export function reviewSmallBatchPhase3(phase2Report) {
  const report = phase2Report ?? null;
  const comparison = compareSmallBatchPhase2Report(report);
  const readiness = assessSmallBatchPhase3Readiness({
    gatesOff: report?.writeGatesOff === true,
    freshPhase2Report: report,
  });
  const requests = Number.isInteger(report?.giniProductRequests) && report.giniProductRequests >= 0
    ? report.giniProductRequests
    : 0;
  const liveVerification = report?.liveVerification === "verified" || report?.liveVerification === "failed" || report?.liveVerification === "pending"
    ? report.liveVerification
    : "pending";
  const reasonCodes = [...new Set([
    ...(report?.reason ? [String(report.reason)] : []),
    ...readiness.blockers,
    ...comparison.mismatches,
  ])];
  const review = {
    identitiesFrozen: readiness.identitiesFrozen === true,
    freshComparisonStatus: comparison.status,
    identitiesStillMatch: comparison.matches === true,
    liveVerification,
    reasonCodes,
    giniProductRequests: requests,
    readOnly: true,
    writesIssued: 0,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    historicalEvidence: readiness.historicalEvidence === true,
    freshVerification: comparison.matches === true,
    historicalCandidates: readiness.candidates,
    phase2Report: report,
  };
  review.executionReady = false;
  review.batchAuthorized = false;
  review.updateAuthorization = false;
  review.writesIssued = 0;
  review.readOnly = true;
  const output = {};
  for (const key of SMALL_BATCH_PHASE3_WORKFLOW_KEYS) output[key] = review[key];
  return output;
}
