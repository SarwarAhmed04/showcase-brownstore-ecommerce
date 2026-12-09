/**
 * Dry-run safety model for the three small-batch products.
 * It simulates a serial fail-closed sequence and does not send, write, or authorize anything.
 */
import { CANDIDATE_WRITE_GATES, candidateWriteGatesOff } from "./giniCandidateLiveIdentity.js";
import {
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  giniPilotReplayRefusal,
} from "./giniProductUpdateContract.js";
import { smallBatchExclusionsReady, smallBatchIdentityExcluded } from "./giniSmallBatchPhase1.js";
import { SMALL_BATCH_PHASE3_CANDIDATES, compareSmallBatchPhase2Report } from "./giniSmallBatchPhase3.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const SMALL_BATCH_PHASE4_STAGES = Object.freeze([
  "replay",
  "authorization",
  "local_validation",
  "preview_claim",
  "fresh_get",
  "request_sent_claim",
  "simulated_send",
  "read_back",
  "hash_confirmation",
]);

export const SMALL_BATCH_PHASE4_STANDING_BLOCKERS = Object.freeze([
  "live_executor_absent",
  "batch_authorization_absent",
  "update_authorization_absent",
  "per_sku_grant_not_issued",
]);

export const SMALL_BATCH_PHASE4_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "executionReady",
  "batchAuthorized",
  "updateAuthorization",
  "dryRun",
  "executorConnected",
  "writeGatesOff",
  "serialOrder",
  "authorizations",
  "expectedChanges",
  "simulatedSends",
  "secondSendRefused",
  "latchClosed",
  "stoppedAt",
  "reason",
  "steps",
  "simulatedCompleted",
  "replayBlocked",
  "notStarted",
  "blockers",
  "registryUntouched",
  "allowlistUntouched",
]);

const SEND_RESULTS = new Set(["accepted", "timeout", "uncertain", "rejected"]);
const GET_STOPS = new Set(["auth", "rate_limited", "server_error", "uncertain", "timeout", "error", "edge", "missing"]);

function expectedChange(candidate) {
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
  };
}

function step(candidate, stage, status, reason = "") {
  return {
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    stage,
    status,
    reason,
  };
}

function skuSet(value) {
  const set = new Set();
  if (!Array.isArray(value)) return set;
  for (const sku of value) set.add(giniSkuKey(sku));
  return set;
}

function eventsFor(input, sku) {
  const events = input.events;
  if (!events || typeof events !== "object" || Array.isArray(events)) return {};
  const found = events[sku];
  return found && typeof found === "object" && !Array.isArray(found) ? found : {};
}

function pilotsIntact() {
  if (GINI_PILOT_ALLOWLIST.length !== 1 || GINI_PILOT_ALLOWLIST[0] !== GINI_PILOT_UPDATE) return "allowlist_drift";
  if (GINI_PILOT_UPDATE.sku !== "TSF01PBEU" || GINI_PILOT_UPDATE.confirmedPrice !== 303250) return "allowlist_drift";
  if (GINI_COMPLETED_PILOT_UPDATES.length !== 2) return "completed_pilot_replay_missing";
  if (GINI_COMPLETED_PILOT_UPDATES.some((item) => item === GINI_PILOT_UPDATE)) return "allowlist_drift";
  for (const item of GINI_COMPLETED_PILOT_UPDATES) {
    if (giniPilotReplayRefusal(item) !== "completed_pilot_replay_refused") return "completed_pilot_replay_missing";
  }
  for (const candidate of SMALL_BATCH_PHASE3_CANDIDATES) {
    if (giniPilotReplayRefusal(candidate) !== "") return "batch_identity_replay_conflict";
    if (candidate.sku === GINI_PILOT_UPDATE.sku || candidate.productId === GINI_PILOT_UPDATE.productId) return "allowlist_drift";
  }
  if (!smallBatchExclusionsReady()) return "exclusion_registry_incomplete";
  return "";
}

function identitySetRefusal(input) {
  if (!Object.prototype.hasOwnProperty.call(input, "requestedSkus")) return "";
  const requested = input.requestedSkus;
  if (!Array.isArray(requested) || requested.length !== SMALL_BATCH_PHASE3_CANDIDATES.length) return "identity_set_refused";
  for (let index = 0; index < requested.length; index += 1) {
    if (giniSkuKey(requested[index]) !== giniSkuKey(SMALL_BATCH_PHASE3_CANDIDATES[index].sku)) return "identity_set_refused";
  }
  return "";
}

function foreignRefusal(input) {
  if (!Array.isArray(input.foreignSkus)) return "";
  const allowed = new Set(SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => giniSkuKey(candidate.sku)));
  for (const sku of input.foreignSkus) {
    if (!allowed.has(giniSkuKey(sku))) return "foreign_identity_refused";
  }
  return "";
}

function precondition(input) {
  const pilots = pilotsIntact();
  if (pilots) return pilots;
  if (candidateWriteGatesOff() !== true || CANDIDATE_WRITE_GATES.length !== 16) return "write_gates_enabled";
  const foreign = foreignRefusal(input);
  if (foreign) return foreign;
  const identities = identitySetRefusal(input);
  if (identities) return identities;
  if (compareSmallBatchPhase2Report(input.phase2Report).matches !== true) return "fresh_comparison_required";
  if (input.concurrentJob === true) return "concurrent_job";
  return "";
}

function replayFailure(candidate, completed, blocked) {
  const code = giniPilotReplayRefusal(candidate);
  if (code) return code;
  if (smallBatchIdentityExcluded(candidate)) return "identity_excluded";
  const key = giniSkuKey(candidate.sku);
  if (completed.has(key)) return "simulated_completed_replay_refused";
  if (blocked.has(key)) return "uncertain_replay_refused";
  return "";
}

function localFailure(local, expected) {
  if (!local || typeof local !== "object" || Array.isArray(local)) return "local_unspecified";
  if (local.confirmFullHash !== true) return "hash_unconfirmed";
  if (local.ownership !== "unique") return "ownership_not_unique";
  if (local.commissionMatches !== true) return "commission_mismatch";
  if (local.quantityMatches !== true || local.quantity !== expected.quantity) return "quantity_mismatch";
  if (
    local.categoryMatches !== true
    || String(local.savedCategoryId || "") !== expected.categoryId
    || String(local.savedSubcategoryId || "") !== expected.subcategoryId
  ) return "category_mismatch";
  if (local.openAudits !== 0) return "open_audit";
  if (local.openLocks !== 0) return "open_lock";
  if (local.openJobs !== 0) return "open_job";
  if (local.imageHold === true) return "image_hold";
  return "";
}

function liveIdentity(live, expected) {
  return String(live?.giniProductId || "") === expected.giniProductId
    && giniSkuKey(live?.sku) === giniSkuKey(expected.sku);
}

function freshGetFailure(live, expected) {
  if (!live || typeof live !== "object" || Array.isArray(live)) return "fresh_get_unspecified";
  if (GET_STOPS.has(live.state)) return `fresh_get_${live.state}`;
  if (live.state !== "found") return "fresh_get_unspecified";
  if (!liveIdentity(live, expected)) return "fresh_get_identity";
  if (live.price !== expected.confirmedPrice) return "fresh_get_price";
  if (live.quantity !== expected.quantity) return "fresh_get_quantity";
  if (String(live.categoryId || "") !== expected.categoryId || String(live.subcategoryId || "") !== expected.subcategoryId) {
    return "fresh_get_category";
  }
  return "";
}

function readBackFailure(live, expected) {
  if (!live || live.state !== "found") return "post_send_unverified";
  if (!liveIdentity(live, expected)) return "post_send_identity";
  if (live.price !== expected.plannedPrice) return "post_send_unverified";
  if (live.quantity !== expected.quantity) return "post_send_quantity";
  if (String(live.categoryId || "") !== expected.categoryId || String(live.subcategoryId || "") !== expected.subcategoryId) {
    return "post_send_category";
  }
  return "";
}

function reconcileMatches(live, expected) {
  return readBackFailure(live, expected) === "";
}

function sendReason(result) {
  if (result === "timeout") return "send_timeout";
  if (result === "uncertain") return "send_uncertain";
  if (result === "rejected") return "send_rejected";
  return "send_unspecified";
}

function stopped(steps, reason, extra = {}) {
  return {
    steps,
    sends: 0,
    secondSendRefused: false,
    latchClosed: false,
    completed: false,
    replayBlocked: false,
    stop: true,
    reason,
    ...extra,
  };
}

function walkSku(candidate, input, completed, blocked) {
  const events = eventsFor(input, candidate.sku);
  const steps = [];
  const replay = replayFailure(candidate, completed, blocked);
  if (replay) {
    steps.push(step(candidate, "replay", "failed", replay));
    return stopped(steps, replay, { replayBlocked: true });
  }
  steps.push(step(candidate, "replay", "passed", ""));

  if (input.skuAuthorization?.[candidate.sku] !== true) {
    steps.push(step(candidate, "authorization", "failed", "sku_authorization_missing"));
    return stopped(steps, "sku_authorization_missing");
  }
  steps.push(step(candidate, "authorization", "passed", ""));

  const localReason = localFailure(events.local, candidate);
  if (localReason) {
    steps.push(step(candidate, "local_validation", "failed", localReason));
    return stopped(steps, localReason);
  }
  steps.push(step(candidate, "local_validation", "passed", ""));

  if (events.previewClaim !== "claimed") {
    const reason = events.previewClaim === "already_used" ? "preview_already_used" : "preview_unspecified";
    steps.push(step(candidate, "preview_claim", "failed", reason));
    return stopped(steps, reason);
  }
  steps.push(step(candidate, "preview_claim", "passed", ""));

  const getReason = freshGetFailure(events.freshGet, candidate);
  if (getReason) {
    steps.push(step(candidate, "fresh_get", "failed", getReason));
    return stopped(steps, getReason);
  }
  steps.push(step(candidate, "fresh_get", "passed", ""));

  if (events.requestClaim !== "claimed") {
    const reason = events.requestClaim === "already_sent" ? "request_already_sent" : "request_unspecified";
    steps.push(step(candidate, "request_sent_claim", "failed", reason));
    return stopped(steps, reason);
  }
  steps.push(step(candidate, "request_sent_claim", "passed", ""));

  const attempts = Array.isArray(events.send) ? events.send : [events.send];
  const first = attempts[0];
  const secondSendRefused = attempts.length > 1;
  if (!SEND_RESULTS.has(first)) {
    steps.push(step(candidate, "simulated_send", "failed", "send_unspecified"));
    return stopped(steps, "send_unspecified");
  }
  const sent = {
    sends: 1,
    secondSendRefused,
    latchClosed: true,
    replayBlocked: true,
  };
  if (first !== "accepted") {
    const reason = sendReason(first);
    steps.push(step(candidate, "simulated_send", "failed", reason));
    const reconciled = first === "timeout" && reconcileMatches(events.reconcile, candidate);
    return stopped(steps, reconciled ? "reconciled_without_second_send" : reason, sent);
  }
  steps.push(step(candidate, "simulated_send", "passed", ""));

  const readReason = readBackFailure(events.readBack, candidate);
  if (readReason) {
    steps.push(step(candidate, "read_back", "failed", readReason));
    return stopped(steps, readReason, sent);
  }
  steps.push(step(candidate, "read_back", "passed", ""));

  if (events.readBack?.hashConfirmed !== true) {
    steps.push(step(candidate, "hash_confirmation", "failed", "hash_not_stored"));
    return stopped(steps, "hash_not_stored", sent);
  }
  steps.push(step(candidate, "hash_confirmation", "passed", ""));
  return {
    steps,
    ...sent,
    completed: true,
    stop: false,
    reason: "",
  };
}

function notStartedSteps(reason) {
  return SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => step(candidate, "not_started", "not_started", reason));
}

function finish(partial) {
  const pilots = pilotsIntact();
  const reason = partial.reason || "";
  const blockers = [...SMALL_BATCH_PHASE4_STANDING_BLOCKERS];
  if (reason) blockers.push(reason);
  const report = {
    readOnly: true,
    writesIssued: 0,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    dryRun: true,
    executorConnected: false,
    writeGatesOff: candidateWriteGatesOff() === true && CANDIDATE_WRITE_GATES.length === 16,
    serialOrder: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => candidate.sku),
    authorizations: partial.authorizations,
    expectedChanges: SMALL_BATCH_PHASE3_CANDIDATES.map(expectedChange),
    simulatedSends: partial.simulatedSends,
    secondSendRefused: partial.secondSendRefused === true,
    latchClosed: partial.latchClosed === true,
    stoppedAt: partial.stoppedAt || "",
    reason,
    steps: partial.steps,
    simulatedCompleted: partial.simulatedCompleted,
    replayBlocked: partial.replayBlocked,
    notStarted: partial.notStarted,
    blockers: [...new Set(blockers)],
    registryUntouched: pilots === "" || pilots === "write_gates_enabled",
    allowlistUntouched: pilots !== "allowlist_drift",
  };
  report.readOnly = true;
  report.writesIssued = 0;
  report.executionReady = false;
  report.batchAuthorized = false;
  report.updateAuthorization = false;
  const output = {};
  for (const key of SMALL_BATCH_PHASE4_REPORT_KEYS) output[key] = report[key];
  output.readOnly = true;
  output.writesIssued = 0;
  output.executionReady = false;
  output.batchAuthorized = false;
  output.updateAuthorization = false;
  return output;
}

/**
 * Walk the three frozen products in order against mocked stage results.
 * A simulated per-SKU flag is not a grant. The returned flags stay closed.
 */
export function simulateSmallBatchPhase4(scenario = {}) {
  const input = scenario && typeof scenario === "object" && !Array.isArray(scenario) ? scenario : {};
  const authorizations = SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => ({
    sku: candidate.sku,
    required: true,
    granted: false,
    simulated: input.skuAuthorization?.[candidate.sku] === true,
  }));
  const completed = skuSet(input.simulatedCompleted);
  const blocked = skuSet(input.replayBlocked);
  const reason = precondition(input);
  if (reason) {
    return finish({
      authorizations,
      simulatedSends: 0,
      secondSendRefused: false,
      latchClosed: false,
      stoppedAt: "",
      reason,
      steps: notStartedSteps(reason),
      simulatedCompleted: [],
      replayBlocked: [],
      notStarted: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => candidate.sku),
    });
  }

  const steps = [];
  const simulatedCompleted = [];
  const replayBlocked = [];
  let simulatedSends = 0;
  let secondSendRefused = false;
  let latchClosed = false;
  let stoppedAt = "";
  let stopReason = "";
  for (const candidate of SMALL_BATCH_PHASE3_CANDIDATES) {
    if (stoppedAt) {
      steps.push(step(candidate, "not_started", "not_started", stopReason));
      continue;
    }
    const outcome = walkSku(candidate, input, completed, blocked);
    steps.push(...outcome.steps);
    simulatedSends += outcome.sends;
    if (outcome.secondSendRefused) secondSendRefused = true;
    if (outcome.latchClosed) latchClosed = true;
    if (outcome.completed) simulatedCompleted.push(candidate.sku);
    if (outcome.replayBlocked) replayBlocked.push(candidate.sku);
    if (outcome.stop) {
      stoppedAt = candidate.sku;
      stopReason = outcome.reason;
    }
  }
  return finish({
    authorizations,
    simulatedSends,
    secondSendRefused,
    latchClosed,
    stoppedAt,
    reason: stopReason,
    steps,
    simulatedCompleted,
    replayBlocked,
    notStarted: steps.filter((item) => item.status === "not_started").map((item) => item.sku),
  });
}
