/**
 * Read-only execution architecture for the three small-batch products.
 * It describes durable authorization and one-shot claims. It does not grant,
 * persist, send, or connect an executor.
 */
import { CANDIDATE_WRITE_GATES, candidateWriteGatesOff } from "./giniCandidateLiveIdentity.js";
import {
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  giniPilotReplayRefusal,
} from "./giniProductUpdateContract.js";
import { smallBatchExclusionsReady, smallBatchIdentityExcluded } from "./giniSmallBatchPhase1.js";
import { SMALL_BATCH_PHASE3_CANDIDATES } from "./giniSmallBatchPhase3.js";

export const SMALL_BATCH_PHASE5_STANDING_BLOCKERS = Object.freeze([
  "authorization_records_not_issued",
  "durable_send_claim_not_implemented_for_batch",
  "live_executor_absent",
  "batch_authorization_absent",
  "update_authorization_absent",
  "per_sku_grant_not_issued",
  "fresh_local_reread_required",
  "fresh_live_reread_required",
  "single_sku_executor_cannot_run_batch",
]);

export const SMALL_BATCH_PHASE5_PERSISTENCE = Object.freeze([
  "authorization_record_is_per_sku_and_separate_from_the_allowlist",
  "authorization_record_is_not_issued",
  "preview_claim_is_an_atomic_conditional_match_on_an_unclaimed_snapshot",
  "request_sent_claim_is_atomic_and_stored",
  "sku_lock_is_unique",
  "open_sent_audit_blocks_another_send",
  "crash_after_claim_reconciles_with_one_read",
  "uncertain_result_is_replay_blocked",
  "process_restart_does_not_clear_a_stored_claim",
  "in_process_latch_alone_is_insufficient",
  "sent_job_is_not_resumed",
  "partial_success_stops_the_serial_batch",
  "confirmed_sku_joins_a_separate_completed_set",
]);

export const SMALL_BATCH_PHASE5_FRESH_CHECKS = Object.freeze([
  "confirm_full_hash",
  "unique_ownership",
  "commission_equals_frozen_planned_price",
  "saved_and_live_category",
  "quantity_unchanged",
  "no_open_audit",
  "no_open_lock",
  "no_image_hold",
  "live_identity_and_confirmed_price_before_send",
]);

export const SMALL_BATCH_PHASE5_REUSED_SAFEGUARDS = Object.freeze([
  "completed_pilot_replay_before_job_and_before_send",
  "both_update_gates_at_send_time",
  "confirm_full_hash_before_claim",
  "atomic_conditional_preview_claim_matching_only_an_unclaimed_snapshot",
  "atomic_request_sent_claim",
  "unique_sku_lock",
  "fresh_live_read_before_send",
  "price_only_body",
  "post_send_read_back",
  "timeout_reconcile_without_second_send",
  "image_hold_blocks_price_send",
]);

export const SMALL_BATCH_PHASE5_REJECTED_REUSE = Object.freeze([
  "single_allowlist_sku",
  "allowlist_category_pin_as_batch_authorization",
  "shared_preview_for_three_sends",
  "scope_or_sku_list_update",
  "automatic_retry",
  "resume_of_a_sent_job",
  "in_process_latch_as_the_only_duplicate_protection",
  "widening_the_allowlist",
  "disabling_the_pilot_lock",
]);

export const SMALL_BATCH_PHASE5_OPEN_AUDIT_STATUSES = Object.freeze([
  "pending",
  "uncertain",
  "rate_limited",
]);

export const SMALL_BATCH_PHASE5_WRITE_PATHS = Object.freeze([
  Object.freeze({ name: "bulk_catalog", gates: Object.freeze(["GINI_BULK_WRITES_ENABLED", "GINI_ALLOW_LIVE_BULK_WRITES"]) }),
  Object.freeze({ name: "changed_price_update", gates: Object.freeze(["GINI_UPDATE_WRITES_ENABLED", "GINI_ALLOW_LIVE_UPDATE_WRITES"]) }),
  Object.freeze({ name: "image_replacement", gates: Object.freeze(["GINI_IMAGE_WRITES_ENABLED", "GINI_ALLOW_LIVE_IMAGE_WRITES"]) }),
  Object.freeze({ name: "resync", gates: Object.freeze(["GINI_RESYNC_WRITES_ENABLED", "GINI_ALLOW_LIVE_RESYNC_WRITES"]) }),
  Object.freeze({ name: "sku_create", gates: Object.freeze(["GINI_SKU_CREATE_WRITES_ENABLED", "GINI_ALLOW_LIVE_SKU_CREATE"]) }),
  Object.freeze({ name: "sync_one", gates: Object.freeze(["GINI_SYNC_ONE_WRITES_ENABLED", "GINI_ALLOW_LIVE_SYNC_ONE_WRITES"]) }),
  Object.freeze({ name: "unified_sync", gates: Object.freeze(["GINI_UNIFIED_SYNC_WRITES_ENABLED", "GINI_ALLOW_LIVE_UNIFIED_SYNC"]) }),
  Object.freeze({ name: "variant_sync", gates: Object.freeze(["GINI_VARIANT_SYNC_WRITES_ENABLED", "GINI_ALLOW_LIVE_VARIANT_SYNC"]) }),
  Object.freeze({ name: "variant_stock_patch", gates: Object.freeze(["GINI_VARIANT_STOCK_PATCH_ENABLED", "GINI_ALLOW_LIVE_VARIANT_STOCK_PATCH"]) }),
  Object.freeze({ name: "variant_test", gates: Object.freeze(["GINI_VARIANT_TEST_WRITES_ENABLED", "GINI_ALLOW_LIVE_VARIANT_TEST"]) }),
]);

export const SMALL_BATCH_PHASE5_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "executionReady",
  "batchAuthorized",
  "updateAuthorization",
  "executorConnected",
  "writeGatesOff",
  "independentWritePathsOff",
  "serialOrder",
  "authorizations",
  "persistence",
  "freshChecks",
  "claimDurability",
  "reusedSafeguards",
  "rejectedReuse",
  "writePaths",
  "blockers",
  "registryUntouched",
  "allowlistUntouched",
]);

const EXTRA_WRITE_GATES = Object.freeze(
  SMALL_BATCH_PHASE5_WRITE_PATHS.flatMap((path) => [...path.gates]).filter((name) => !CANDIDATE_WRITE_GATES.includes(name))
);

function authorizationRecord(candidate) {
  return {
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    confirmedPrice: candidate.confirmedPrice,
    plannedPrice: candidate.plannedPrice,
    quantity: candidate.quantity,
    categoryId: candidate.categoryId,
    subcategoryId: candidate.subcategoryId,
    priceOnly: candidate.plannedPrice !== candidate.confirmedPrice,
    quantityUnchanged: true,
    body: { price: candidate.plannedPrice },
    required: true,
    granted: false,
    persisted: false,
  };
}

function pilotsIntact() {
  if (GINI_PILOT_ALLOWLIST.length !== 1 || GINI_PILOT_ALLOWLIST[0] !== GINI_PILOT_UPDATE) return false;
  if (GINI_PILOT_UPDATE.sku !== "TSF01PBEU" || GINI_PILOT_UPDATE.confirmedPrice !== 303250) return false;
  if (GINI_COMPLETED_PILOT_UPDATES.length !== 2) return false;
  if (GINI_COMPLETED_PILOT_UPDATES.some((item) => item === GINI_PILOT_UPDATE)) return false;
  if (GINI_COMPLETED_PILOT_UPDATES.some((item) => giniPilotReplayRefusal(item) !== "completed_pilot_replay_refused")) return false;
  if (SMALL_BATCH_PHASE3_CANDIDATES.some((candidate) => giniPilotReplayRefusal(candidate) !== "" || smallBatchIdentityExcluded(candidate))) return false;
  if (SMALL_BATCH_PHASE3_CANDIDATES.some((candidate) => candidate.sku === GINI_PILOT_UPDATE.sku || candidate.productId === GINI_PILOT_UPDATE.productId)) return false;
  return smallBatchExclusionsReady() === true;
}

function gatesClosed(env) {
  return CANDIDATE_WRITE_GATES.length === 16 && candidateWriteGatesOff(env) === true;
}

function extraPathsClosed(env) {
  return EXTRA_WRITE_GATES.every((name) => env?.[name] !== "true");
}

function writePathReport(env) {
  return SMALL_BATCH_PHASE5_WRITE_PATHS.map((path) => ({
    name: path.name,
    enabled: path.gates.some((name) => env?.[name] === "true"),
    mustStayOff: true,
  }));
}

/**
 * Durable claim rules a future executor would have to store.
 * A future preview claim must be one atomic conditional MongoDB match that
 * succeeds only while that snapshot is still unclaimed. This module does not perform it.
 * The in-process Phase 4 latch is not one of these rules.
 */
export function smallBatchPhase5ClaimDurability() {
  return {
    inProcessLatchDurable: false,
    storedPreviewClaim: true,
    previewClaimAtomic: true,
    previewClaimMatchesUnclaimedOnly: true,
    storedRequestSentClaim: true,
    uniqueSkuLock: true,
    openAuditBlocksResend: true,
    crashRecoveryReadsOnce: true,
    sentJobResume: false,
    secondSendAfterSuccess: false,
    secondSendAfterUncertain: false,
    secondSendAfterTimeout: false,
    sendsPerAuthorizedSku: 1,
    priceOnly: true,
  };
}

/**
 * Architecture readiness. Caller arguments cannot issue a grant or turn execution on.
 */
export function assessSmallBatchPhase5Readiness(input = {}) {
  const env = input?.env && typeof input.env === "object" ? input.env : process.env;
  const intact = pilotsIntact();
  const gatesOff = gatesClosed(env);
  const extrasOff = extraPathsClosed(env);
  const authorizations = SMALL_BATCH_PHASE3_CANDIDATES.map(authorizationRecord);
  const blockers = [];
  if (!gatesOff) blockers.push("write_gates_enabled");
  if (!extrasOff) blockers.push("independent_write_path_enabled");
  if (!intact) blockers.push("allowlist_or_replay_drift");
  blockers.push(...SMALL_BATCH_PHASE5_STANDING_BLOCKERS);
  const report = {
    readOnly: true,
    writesIssued: 0,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    executorConnected: false,
    writeGatesOff: gatesOff,
    independentWritePathsOff: extrasOff,
    serialOrder: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => candidate.sku),
    authorizations,
    persistence: [...SMALL_BATCH_PHASE5_PERSISTENCE],
    freshChecks: [...SMALL_BATCH_PHASE5_FRESH_CHECKS],
    claimDurability: smallBatchPhase5ClaimDurability(),
    reusedSafeguards: [...SMALL_BATCH_PHASE5_REUSED_SAFEGUARDS],
    rejectedReuse: [...SMALL_BATCH_PHASE5_REJECTED_REUSE],
    writePaths: writePathReport(env),
    blockers: [...new Set(blockers)],
    registryUntouched: intact,
    allowlistUntouched: intact,
  };
  report.readOnly = true;
  report.writesIssued = 0;
  report.executionReady = false;
  report.batchAuthorized = false;
  report.updateAuthorization = false;
  report.executorConnected = false;
  report.authorizations = authorizations.map((record) => ({ ...record, granted: false, persisted: false }));
  const output = {};
  for (const key of SMALL_BATCH_PHASE5_REPORT_KEYS) output[key] = report[key];
  output.readOnly = true;
  output.writesIssued = 0;
  output.executionReady = false;
  output.batchAuthorized = false;
  output.updateAuthorization = false;
  return output;
}
