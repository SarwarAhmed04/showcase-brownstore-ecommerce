/**
 * Disabled durable-claim foundation for the three small-batch products.
 * The store is an in-memory test double. It does not connect to MongoDB or GINI,
 * and it cannot grant an authorization or send an update.
 */
import { giniPilotReplayRefusal } from "./giniProductUpdateContract.js";
import { SMALL_BATCH_PHASE3_CANDIDATES } from "./giniSmallBatchPhase3.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const SMALL_BATCH_PHASE6_BLOCKERS = Object.freeze([
  "phase6_disabled",
  "per_sku_grant_not_issued",
  "production_persistence_not_connected",
  "live_executor_absent",
  "batch_authorization_absent",
  "update_authorization_absent",
  "fresh_local_reread_required",
  "fresh_live_reread_required",
]);

export const SMALL_BATCH_PHASE6_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "executionReady",
  "batchAuthorized",
  "updateAuthorization",
  "enabled",
  "executorConnected",
  "productionPersistenceConnected",
  "serialOrder",
  "authorizations",
  "steps",
  "stoppedAt",
  "reason",
  "notStarted",
  "blockers",
]);

const SENT_OUTCOMES = new Set(["success", "timeout", "uncertain"]);

function frozenCandidate(sku) {
  const key = giniSkuKey(sku);
  return SMALL_BATCH_PHASE3_CANDIDATES.find((candidate) => giniSkuKey(candidate.sku) === key) || null;
}

function sameIdentity(candidate, row) {
  return Boolean(candidate)
    && giniSkuKey(row?.sku) === giniSkuKey(candidate.sku)
    && String(row?.productId || "") === candidate.productId
    && String(row?.giniProductId || "") === candidate.giniProductId;
}

function refusalFor(row) {
  const replay = giniPilotReplayRefusal({
    sku: row?.sku,
    productId: row?.productId,
    giniProductId: row?.giniProductId,
  });
  if (replay) return replay;
  if (!frozenCandidate(row?.sku) || !sameIdentity(frozenCandidate(row?.sku), row)) return "foreign_identity";
  return "";
}

function denyStoredGrants(memory) {
  for (const record of memory.authorizations) record.granted = false;
}

export function createPhase6Memory() {
  return {
    adapter: "memory",
    connected: false,
    authorizations: [],
    previews: [],
    jobs: [],
    locks: [],
    audits: [],
  };
}

export function exportPhase6Memory(memory) {
  denyStoredGrants(memory);
  return JSON.parse(JSON.stringify({ ...memory, connected: false }));
}

export function importPhase6Memory(snapshot) {
  const memory = createPhase6Memory();
  const source = snapshot && typeof snapshot === "object" ? snapshot : {};
  for (const key of ["authorizations", "previews", "jobs", "locks", "audits"]) {
    if (Array.isArray(source[key])) memory[key] = source[key].map((row) => ({ ...row }));
  }
  denyStoredGrants(memory);
  memory.connected = false;
  return memory;
}

export function rememberDeniedAuthorization(memory, row) {
  const reason = refusalFor(row);
  if (reason) return { ok: false, granted: false, reason };
  const candidate = frozenCandidate(row.sku);
  const existing = memory.authorizations.find((record) => sameIdentity(candidate, record));
  if (existing) {
    existing.granted = false;
    return { ok: true, granted: false, reason: "already_denied" };
  }
  memory.authorizations.push({
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    confirmedPrice: candidate.confirmedPrice,
    plannedPrice: candidate.plannedPrice,
    quantity: candidate.quantity,
    categoryId: candidate.categoryId,
    subcategoryId: candidate.subcategoryId,
    granted: false,
    persisted: true,
  });
  return { ok: true, granted: false, reason: "" };
}

export function seedDeniedAuthorizations(memory) {
  return SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => rememberDeniedAuthorization(memory, candidate));
}

export function stageUnclaimedPreview(memory, { snapshotId, sku, signature }) {
  const candidate = frozenCandidate(sku);
  if (!candidate || !snapshotId || !signature) return { ok: false, reason: candidate ? "preview_unspecified" : "foreign_identity" };
  if (memory.previews.some((preview) => preview.snapshotId === snapshotId)) return { ok: false, reason: "preview_exists" };
  memory.previews.push({
    snapshotId: String(snapshotId),
    sku: candidate.sku,
    signature: String(signature),
    claimed: false,
  });
  return { ok: true, reason: "" };
}

/**
 * One conditional match: the snapshot must still be unclaimed.
 * A second call sees the claimed snapshot and does not claim it again.
 */
export function claimPreview(memory, { snapshotId, sku, signature }) {
  const candidate = frozenCandidate(sku);
  if (!candidate) return { ok: false, reason: "foreign_identity" };
  const preview = memory.previews.find((item) => (
    item.snapshotId === String(snapshotId)
    && item.sku === candidate.sku
    && item.signature === String(signature)
    && item.claimed === false
  ));
  if (!preview) {
    const exists = memory.previews.some((item) => item.snapshotId === String(snapshotId));
    return { ok: false, reason: exists ? "preview_already_claimed" : "preview_not_unclaimed" };
  }
  preview.claimed = true;
  return { ok: true, reason: "" };
}

export function stageUnsentJob(memory, { jobId, sku }) {
  const candidate = frozenCandidate(sku);
  if (!candidate || !jobId) return { ok: false, reason: candidate ? "job_unspecified" : "foreign_identity" };
  if (memory.jobs.some((job) => job.jobId === String(jobId) || giniSkuKey(job.sku) === giniSkuKey(candidate.sku))) {
    return { ok: false, reason: "job_exists" };
  }
  memory.jobs.push({
    jobId: String(jobId),
    sku: candidate.sku,
    status: "running",
    requestSent: false,
    sendCount: 0,
  });
  return { ok: true, reason: "" };
}

export function claimRequestSent(memory, { jobId, sku }) {
  const candidate = frozenCandidate(sku);
  if (!candidate) return { ok: false, reason: "foreign_identity" };
  const job = memory.jobs.find((item) => (
    item.jobId === String(jobId)
    && item.sku === candidate.sku
    && item.status === "running"
    && item.requestSent === false
  ));
  if (!job) {
    const exists = memory.jobs.some((item) => item.jobId === String(jobId));
    return { ok: false, reason: exists ? "request_already_sent" : "job_missing" };
  }
  job.requestSent = true;
  job.sendCount = 1;
  return { ok: true, reason: "" };
}

export function acquireSkuLock(memory, { sku, jobId }) {
  const candidate = frozenCandidate(sku);
  if (!candidate || !jobId) return { ok: false, reason: candidate ? "lock_unspecified" : "foreign_identity" };
  const skuKey = giniSkuKey(candidate.sku);
  if (memory.locks.some((lock) => lock.skuKey === skuKey)) return { ok: false, reason: "lock_held" };
  memory.locks.push({ skuKey, jobId: String(jobId) });
  return { ok: true, reason: "" };
}

export function recordDurableOutcome(memory, { sku, outcome }) {
  const candidate = frozenCandidate(sku);
  if (!candidate) return { ok: false, reason: "foreign_identity" };
  if (!SENT_OUTCOMES.has(outcome)) return { ok: false, reason: "outcome_unspecified" };
  const job = memory.jobs.find((item) => item.sku === candidate.sku && item.requestSent === true && item.sendCount === 1);
  if (!job) return { ok: false, reason: "request_not_claimed" };
  if (memory.audits.some((audit) => audit.sku === candidate.sku && audit.requestSent === true)) {
    return { ok: false, reason: "duplicate_send_refused" };
  }
  memory.audits.push({
    sku: candidate.sku,
    outcome,
    status: outcome === "success" ? "updated" : "uncertain",
    requestSent: true,
    reconcileReads: 0,
  });
  if (outcome === "success") job.status = "completed";
  else job.status = "uncertain";
  return { ok: true, reason: "" };
}

export function reconcileAfterRestart(memory, sku) {
  const candidate = frozenCandidate(sku);
  if (!candidate) return { ok: false, secondSendRefused: true, reason: "foreign_identity", reads: 0 };
  const audit = memory.audits.find((item) => item.sku === candidate.sku && item.requestSent === true);
  const job = memory.jobs.find((item) => item.sku === candidate.sku && item.requestSent === true);
  if (!audit && !job) return { ok: true, secondSendRefused: false, reason: "no_sent_claim", reads: 0 };
  if (audit && audit.reconcileReads >= 1) {
    return { ok: false, secondSendRefused: true, reason: "already_reconciled", reads: audit.reconcileReads };
  }
  if (audit) audit.reconcileReads = 1;
  return { ok: false, secondSendRefused: true, reason: "second_send_refused", reads: audit ? 1 : 0, outcome: audit?.outcome || "request_sent" };
}

function sentClaim(memory, candidate) {
  return memory.audits.some((audit) => audit.sku === candidate.sku && audit.requestSent === true)
    || memory.jobs.some((job) => job.sku === candidate.sku && job.requestSent === true);
}

function finish(partial) {
  const report = {
    readOnly: true,
    writesIssued: 0,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    enabled: false,
    executorConnected: false,
    productionPersistenceConnected: false,
    serialOrder: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => candidate.sku),
    authorizations: partial.authorizations,
    steps: partial.steps,
    stoppedAt: partial.stoppedAt || "",
    reason: partial.reason || "",
    notStarted: partial.notStarted,
    blockers: [...SMALL_BATCH_PHASE6_BLOCKERS],
  };
  if (report.reason) report.blockers = [...new Set([...report.blockers, report.reason])];
  const output = {};
  for (const key of SMALL_BATCH_PHASE6_REPORT_KEYS) output[key] = report[key];
  output.readOnly = true;
  output.writesIssued = 0;
  output.executionReady = false;
  output.batchAuthorized = false;
  output.updateAuthorization = false;
  output.enabled = false;
  output.executorConnected = false;
  output.productionPersistenceConnected = false;
  return output;
}

/**
 * Disabled serial review. A stored send claim blocks another send.
 * A missing or denied authorization stops the batch before any claim.
 */
export function evaluateSmallBatchPhase6(memory, input = {}) {
  const store = memory && typeof memory === "object" ? memory : createPhase6Memory();
  denyStoredGrants(store);
  void input;
  const steps = [];
  let stoppedAt = "";
  let reason = "";
  for (const candidate of SMALL_BATCH_PHASE3_CANDIDATES) {
    if (stoppedAt) {
      steps.push({ sku: candidate.sku, stage: "not_started", status: "not_started", reason });
      continue;
    }
    const replay = giniPilotReplayRefusal(candidate);
    if (replay) {
      stoppedAt = candidate.sku;
      reason = replay;
      steps.push({ sku: candidate.sku, stage: "replay", status: "failed", reason });
      continue;
    }
    if (sentClaim(store, candidate)) {
      const recovery = reconcileAfterRestart(store, candidate.sku);
      stoppedAt = candidate.sku;
      reason = recovery.reason === "already_reconciled" ? "second_send_refused" : recovery.reason;
      steps.push({ sku: candidate.sku, stage: "recovery", status: "failed", reason });
      continue;
    }
    const authorization = store.authorizations.find((record) => sameIdentity(candidate, record));
    if (!authorization) {
      stoppedAt = candidate.sku;
      reason = "authorization_missing";
      steps.push({ sku: candidate.sku, stage: "authorization", status: "failed", reason });
      continue;
    }
    authorization.granted = false;
    stoppedAt = candidate.sku;
    reason = "sku_authorization_denied";
    steps.push({ sku: candidate.sku, stage: "authorization", status: "failed", reason });
  }
  return finish({
    authorizations: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => {
      const stored = store.authorizations.find((record) => sameIdentity(candidate, record));
      return {
        sku: candidate.sku,
        productId: candidate.productId,
        giniProductId: candidate.giniProductId,
        granted: false,
        persisted: Boolean(stored),
      };
    }),
    steps,
    stoppedAt,
    reason,
    notStarted: steps.filter((step) => step.status === "not_started").map((step) => step.sku),
  });
}
