/**
 * Disabled single-document persistence adapter for three frozen SKUs.
 *
 * LIMIT: the collection below is a fake. It does not open a database,
 * create an index, or prove majority durability, journaling, or survival
 * of a real process exit. A matched conditional update in this module is
 * not a production acknowledgement. Mock tests cannot prove durability.
 *
 * The future production collection, which this module does not create,
 * would store one document per SKU and would require:
 * - unique indexes on sku, skuKey, productId, and giniProductId
 * - a sparse unique index on jobId
 * - majority write concern with journal acknowledgement on every change
 * - conditional updates that match the previous state of that one document
 * A second document is not required for one SKU. Two changes to that
 * document are still two simulated writes. An unknown result seals claims
 * immediately. A later recoveryHold stamp is not the safety mechanism.
 *
 * A fresh process that only has an old snapshot cannot prove that no newer
 * sent claim existed. Restored mock documents are not production state, and
 * this adapter denies new send and reconciliation claims after every restore.
 * Synchronous matches in this fake do not prove cross-process atomicity.
 * A future batch executor would need one batch coordinator fence; the
 * earlier-SKU check below is only a simulation.
 *
 * This file loads no other module.
 */

export const PHASE8_DURABILITY_LIMIT =
  "fake single-document adapter; a simulated acknowledgement is not journaled majority durability; mock tests cannot prove durability";

export const PHASE8_SNAPSHOT_LIMIT =
  "a fresh process with only an old snapshot cannot prove that no newer sent claim existed; restored mock state denies new send claims";

export const PHASE8_RECOVERY_LIMIT =
  "restart recovery is unsupported; uncertainty is sealed when the acknowledgement is ambiguous, not by a later recoveryHold write";

export const PHASE8_CONCURRENCY_LIMIT =
  "synchronous fake-collection matches do not establish cross-process MongoDB atomicity";

export const PHASE8_BATCH_FENCE =
  "later SKU claims stop after an earlier SKU is sent, uncertain, or partial; a future executor needs one atomic batch coordinator. This pre-read is not cross-document atomicity";

export const PHASE8_REQUIRED_WRITE_CONCERN = Object.freeze({ w: "majority", j: true });

export const PHASE8_UNIQUE_INDEXES = Object.freeze([
  "unique index skus.sku",
  "unique index skus.skuKey",
  "unique index skus.productId",
  "unique index skus.giniProductId",
  "sparse unique index skus.jobId",
]);

export const PHASE8_REAL_MONGODB_CHECKS = Object.freeze([
  "majority write concern and journal acknowledgement on an isolated replica set",
  "unique indexes while two clients write the same sku",
  "conditional update atomicity across processes",
  "an unknown primary outcome after a crash",
  "a restarted process observes a persisted requestSent claim",
  "an unknown fence write that did not commit is indistinguishable from no attempt after process death",
  "a batch coordinator fence that covers every SKU in one atomic boundary",
  "mock tests do not prove durability",
]);

export const PHASE8_CRASH_POINTS = Object.freeze([
  "before_preview_claim",
  "after_preview_claim",
  "before_request_sent_claim",
  "after_request_sent_claim",
  "before_external_send",
  "during_uncertain_transmission",
  "during_outcome_recording",
  "during_reconciliation",
]);

export const SMALL_BATCH_PHASE8_BLOCKERS = Object.freeze([
  "phase8_disabled",
  "per_sku_grant_not_issued",
  "production_persistence_not_connected",
  "live_executor_absent",
  "batch_authorization_absent",
  "update_authorization_absent",
  "fresh_local_reread_required",
  "fresh_live_reread_required",
  "mock_cannot_prove_majority_durability",
]);

export const SMALL_BATCH_PHASE8_REPORT_KEYS = Object.freeze([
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
  "mockWritesIssued",
]);

export const SMALL_BATCH_PHASE8_CANDIDATES = Object.freeze([
  Object.freeze({
    sku: "KLF03PGEU",
    productId: "6ad7963ddd26f959d462f8e7",
    giniProductId: "599059",
    confirmedPrice: 328500,
    plannedPrice: 412500,
    quantity: 4,
    categoryId: "9",
    subcategoryId: "21",
  }),
  Object.freeze({
    sku: "KLF03CHMEU",
    productId: "6ad7963ddd26f959d462f8ec",
    giniProductId: "599060",
    confirmedPrice: 252750,
    plannedPrice: 317500,
    quantity: 1,
    categoryId: "9",
    subcategoryId: "21",
  }),
  Object.freeze({
    sku: "HMF01RDEU",
    productId: "6ad7963ddd26f959d462f8f2",
    giniProductId: "599061",
    confirmedPrice: 328500,
    plannedPrice: 412500,
    quantity: 2,
    categoryId: "9",
    subcategoryId: "21",
  }),
]);

const REPLAY_IDENTITIES = Object.freeze({
  historical: Object.freeze({ sku: "1035-BLUE", productId: "6adcf9b39dedbaa3dd56914a", giniProductId: "602394" }),
  blocked: Object.freeze({ sku: "WK101AI---WK1100GR", productId: "6aae476f023c0be610d48027", giniProductId: "575912" }),
  completed: Object.freeze([
    Object.freeze({ sku: "NJ---138", productId: "6ac1f5e7d59261fbdd381673", giniProductId: "577951" }),
    Object.freeze({ sku: "TSF01PBEU", productId: "6ad7963ddd26f959d462f8bd", giniProductId: "599058" }),
  ]),
});

const SENT_OUTCOMES = new Set(["success", "timeout", "uncertain"]);
const UNIQUE_FIELDS = Object.freeze(["sku", "skuKey", "productId", "giniProductId", "jobId"]);

export function phase8SkuKey(value) {
  return String(value ?? "").trim().replace(/\s+/g, "-").toLowerCase();
}

function itemCode(value) {
  return String(value ?? "").trim().replace(/\s+/g, "-");
}

function frozenCandidate(sku) {
  const key = phase8SkuKey(sku);
  return SMALL_BATCH_PHASE8_CANDIDATES.find((candidate) => phase8SkuKey(candidate.sku) === key) || null;
}

function sameIdentity(candidate, row) {
  return Boolean(candidate)
    && String(row?.sku || "") === candidate.sku
    && phase8SkuKey(row?.sku) === phase8SkuKey(candidate.sku)
    && String(row?.productId || "") === candidate.productId
    && String(row?.giniProductId || "") === candidate.giniProductId
    && String(row?.skuKey || phase8SkuKey(row?.sku)) === phase8SkuKey(candidate.sku);
}

export function phase8ReplayRefusal(value = "") {
  const sku = typeof value === "string" ? value : value?.sku;
  const productId = typeof value === "string" ? "" : String(value?.productId || "");
  const giniProductId = typeof value === "string" ? "" : String(value?.giniProductId || "");
  const historical = REPLAY_IDENTITIES.historical;
  if (itemCode(sku) === historical.sku || (productId && productId === historical.productId) || (giniProductId && giniProductId === historical.giniProductId)) {
    return "historical_pilot_replay_refused";
  }
  const blocked = REPLAY_IDENTITIES.blocked;
  if (itemCode(sku) === blocked.sku || (productId && productId === blocked.productId) || (giniProductId && giniProductId === blocked.giniProductId)) {
    return "blocked_pilot_replay_refused";
  }
  const skuKey = phase8SkuKey(sku);
  const completed = REPLAY_IDENTITIES.completed.some((item) => {
    const skuMatch = Boolean(skuKey) && skuKey === phase8SkuKey(item.sku);
    const productMatch = Boolean(productId) && productId === item.productId;
    const giniMatch = Boolean(giniProductId) && giniProductId === item.giniProductId;
    return skuMatch || productMatch || giniMatch;
  });
  return completed ? "completed_pilot_replay_refused" : "";
}

function isInteger(value) {
  return typeof value === "number" && Number.isInteger(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function pathValue(doc, path) {
  return String(path).split(".").reduce((current, key) => (current == null ? undefined : current[key]), doc);
}

function matches(doc, filter) {
  return Object.entries(filter || {}).every(([key, value]) => pathValue(doc, key) === value);
}

function applySet(doc, set) {
  const next = clone(doc);
  for (const [path, value] of Object.entries(set || {})) {
    const parts = path.split(".");
    let cursor = next;
    for (let index = 0; index < parts.length - 1; index += 1) {
      if (cursor[parts[index]] == null || typeof cursor[parts[index]] !== "object") cursor[parts[index]] = {};
      cursor = cursor[parts[index]];
    }
    cursor[parts[parts.length - 1]] = value;
  }
  return next;
}

function majorityAcknowledged(options) {
  const concern = options?.writeConcern;
  return Boolean(concern) && concern.w === "majority" && concern.j === true;
}

function canonicalRecord(doc) {
  const candidate = frozenCandidate(doc?.sku);
  if (!candidate || !sameIdentity(candidate, doc)) return "identity_conflict";
  if (doc.granted !== false) return "grant_refused";
  return "";
}

const NEXT_STATUS = Object.freeze({
  idle: ["idle", "preview_staged"],
  preview_staged: ["preview_staged", "preview_claimed"],
  preview_claimed: ["preview_claimed", "locked"],
  locked: ["locked", "claim_started"],
  claim_started: ["claim_started", "request_sent"],
  request_sent: ["request_sent", "completed", "uncertain"],
  completed: ["completed"],
  uncertain: ["uncertain"],
});

function transitionViolation(current, next) {
  const identity = canonicalRecord(next);
  if (identity) return identity;
  if (!current) {
    if (next.requestSent !== false || next.sendCount !== 0 || next.reconcileReads !== 0 || next.outcome != null || next.status !== "idle") return "snapshot_conflict";
    return "";
  }
  if (next.sku !== current.sku || next.skuKey !== current.skuKey || next.productId !== current.productId || next.giniProductId !== current.giniProductId) {
    return "identity_conflict";
  }
  if (current.outcomeCommit === "committed" && (next.outcome !== current.outcome || next.outcomeCommit !== "committed" || next.status !== current.status)) {
    return "outcome_conflict";
  }
  if (!NEXT_STATUS[current.status]?.includes(next.status)) return "snapshot_conflict";
  if (current.requestSent === true && next.requestSent !== true) return "request_already_sent";
  if (current.requestSent !== true && next.requestSent === true && (current.status !== "claim_started" || current.claimAttemptId == null || next.sendCount !== 1)) {
    return "request_already_sent";
  }
  if (!isInteger(next.sendCount) || next.sendCount > 1) return "request_already_sent";
  if (next.sendCount !== current.sendCount && !(current.sendCount === 0 && next.sendCount === 1 && next.requestSent === true && current.status === "claim_started")) {
    return "request_already_sent";
  }
  if (!isInteger(next.reconcileReads) || next.reconcileReads > 1) return "already_reconciled";
  if (next.reconcileReads !== current.reconcileReads && !(current.reconcileReads === 0 && next.reconcileReads === 1 && current.requestSent === true && next.requestSent === true)) {
    return "already_reconciled";
  }
  if (next.outcome !== current.outcome || next.outcomeCommit !== current.outcomeCommit) {
    const legalOutcome = current.status === "request_sent"
      && next.requestSent === true
      && next.sendCount === 1
      && next.outcomeCommit === "committed"
      && SENT_OUTCOMES.has(next.outcome)
      && ((next.outcome === "success" && next.status === "completed") || (next.outcome !== "success" && next.status === "uncertain"));
    if (!legalOutcome) return "outcome_not_committed";
  }
  if ((next.status === "completed" || next.status === "uncertain") && current.status !== next.status) {
    if (current.status !== "request_sent" || next.requestSent !== true || next.sendCount !== 1 || next.outcomeCommit !== "committed") return "outcome_not_committed";
    if (next.status === "completed" && next.outcome !== "success") return "outcome_not_committed";
    if (next.status === "uncertain" && (next.outcome === "success" || !SENT_OUTCOMES.has(next.outcome))) return "outcome_not_committed";
  }
  if (current.preview?.claimed === true) {
    if (!next.preview || next.preview.claimed !== true) return "preview_already_claimed";
    if (next.preview.snapshotId !== current.preview.snapshotId || next.preview.signature !== current.preview.signature) return "identity_conflict";
  }
  if (current.jobId != null && next.jobId !== current.jobId) return "identity_conflict";
  if (current.lockJobId != null && next.lockJobId !== current.lockJobId) return "identity_conflict";
  if (current.claimAttemptId != null && next.claimAttemptId !== current.claimAttemptId) return "claim_outcome_unresolved";
  if (current.recoveryHold === true && next.recoveryHold !== true) return "write_outcome_unknown";
  return "";
}

function hasText(value) {
  return typeof value === "string" && value.length > 0;
}

function previewUnclaimed(doc) {
  return Boolean(doc.preview)
    && doc.preview.claimed === false
    && hasText(doc.preview.snapshotId)
    && hasText(doc.preview.signature);
}

function previewClaimed(doc) {
  return Boolean(doc.preview)
    && doc.preview.claimed === true
    && hasText(doc.preview.snapshotId)
    && hasText(doc.preview.signature);
}

function quietClaim(doc) {
  return doc.jobId == null
    && doc.lockJobId == null
    && doc.claimAttemptId == null
    && doc.requestSent === false
    && doc.sendCount === 0
    && doc.reconcileReads === 0
    && doc.outcome == null
    && doc.outcomeCommit == null;
}

function jobPair(doc) {
  return hasText(doc.jobId) && doc.lockJobId === doc.jobId;
}

function snapshotViolation(doc) {
  const identity = canonicalRecord(doc);
  if (identity) return identity;
  if (doc.recoveryHold != null && doc.recoveryHold !== true) return "snapshot_conflict";
  if (doc.status === "idle") return doc.preview === null && quietClaim(doc) ? "" : "snapshot_conflict";
  if (doc.status === "preview_staged") return previewUnclaimed(doc) && quietClaim(doc) ? "" : "snapshot_conflict";
  if (doc.status === "preview_claimed") return previewClaimed(doc) && quietClaim(doc) ? "" : "snapshot_conflict";
  if (doc.status === "locked") {
    const legal = previewClaimed(doc)
      && jobPair(doc)
      && doc.claimAttemptId == null
      && doc.requestSent === false
      && doc.sendCount === 0
      && doc.reconcileReads === 0
      && doc.outcome == null
      && doc.outcomeCommit == null;
    return legal ? "" : "snapshot_conflict";
  }
  if (doc.status === "claim_started") {
    const legal = previewClaimed(doc)
      && jobPair(doc)
      && doc.claimAttemptId === doc.jobId
      && doc.requestSent === false
      && doc.sendCount === 0
      && doc.reconcileReads === 0
      && doc.outcome == null
      && doc.outcomeCommit == null;
    return legal ? "" : "snapshot_conflict";
  }
  if (doc.status === "request_sent") {
    const legal = previewClaimed(doc)
      && jobPair(doc)
      && doc.claimAttemptId === doc.jobId
      && doc.requestSent === true
      && doc.sendCount === 1
      && doc.outcome == null
      && doc.outcomeCommit == null
      && isInteger(doc.reconcileReads)
      && doc.reconcileReads >= 0
      && doc.reconcileReads <= 1;
    return legal ? "" : "snapshot_conflict";
  }
  if (doc.status === "completed" || doc.status === "uncertain") {
    const legal = previewClaimed(doc)
      && jobPair(doc)
      && doc.claimAttemptId === doc.jobId
      && doc.requestSent === true
      && doc.sendCount === 1
      && doc.outcomeCommit === "committed"
      && isInteger(doc.reconcileReads)
      && doc.reconcileReads >= 0
      && doc.reconcileReads <= 1
      && ((doc.status === "completed" && doc.outcome === "success")
        || (doc.status === "uncertain" && doc.outcome !== "success" && SENT_OUTCOMES.has(doc.outcome)));
    return legal ? "" : "snapshot_conflict";
  }
  return "snapshot_conflict";
}

function rollbackConflict(current, incoming) {
  if (current.requestSent === true && incoming.requestSent !== true) return true;
  if (isInteger(current.sendCount) && isInteger(incoming.sendCount) && incoming.sendCount < current.sendCount) return true;
  if (isInteger(current.reconcileReads) && isInteger(incoming.reconcileReads) && incoming.reconcileReads < current.reconcileReads) return true;
  if (current.claimAttemptId != null && incoming.claimAttemptId !== current.claimAttemptId) return true;
  if (current.outcomeCommit === "committed" && incoming.outcomeCommit !== "committed") return true;
  if (current.recoveryHold === true && incoming.recoveryHold !== true) return true;
  if ((current.status === "completed" || current.status === "uncertain") && incoming.status !== current.status) return true;
  const order = ["idle", "preview_staged", "preview_claimed", "locked", "claim_started", "request_sent", "completed", "uncertain"];
  const currentIndex = order.indexOf(current.status);
  const incomingIndex = order.indexOf(incoming.status);
  return currentIndex >= 0 && incomingIndex >= 0 && incomingIndex < currentIndex;
}

function uniqueClash(docs, next, ignore) {
  for (const field of UNIQUE_FIELDS) {
    if (next[field] == null) continue;
    if (docs.some((doc) => doc !== ignore && doc[field] === next[field])) return "duplicate_key";
  }
  return "";
}

export function createPhase8FakeDatabase() {
  const state = {
    readsComplete: true,
    usable: true,
    permanentlyDisabled: false,
    disabledReason: "",
    injections: [],
    mockWritesIssued: 0,
    claimsSealed: false,
    recoverySupported: false,
    sealReason: "",
    holdWriteFails: false,
  };
  const docs = [];
  function blocked() {
    if (state.permanentlyDisabled) return state.disabledReason || "snapshot_rejected";
    if (state.readsComplete !== true || state.usable !== true) return "read_incomplete";
    return "";
  }
  function sealed() {
    if (state.claimsSealed === true) return state.sealReason || "restored_state_not_authoritative";
    return "";
  }
  function fail(reason, extra = {}) {
    return { acknowledged: false, matchedCount: 0, reason, document: null, ...extra };
  }
  function consume(kind) {
    const injection = state.injections[0];
    if (!injection || (injection.kind !== kind && injection.kind !== "any")) return null;
    if (injection.onMutatingCall > 1) {
      injection.onMutatingCall -= 1;
      return null;
    }
    state.injections.shift();
    return injection;
  }
  const skus = {
    kind: "phase8-fake-collection",
    insertOne(doc, options = {}) {
      const reason = blocked() || sealed();
      if (reason) return fail(reason);
      if (!majorityAcknowledged(options)) return fail("write_concern_refused");
      const injection = consume("write");
      if (injection?.mode === "incomplete-read") return fail("read_incomplete");
      if (injection?.mode === "fail") return fail("write_not_acknowledged");
      const row = clone(doc);
      const violation = transitionViolation(null, row) || uniqueClash(docs, row);
      if (violation) return fail(violation);
      if (injection?.mode === "unknown-unapplied") return { acknowledged: "unknown", matchedCount: null, reason: "write_outcome_unknown", document: null };
      docs.push(row);
      state.mockWritesIssued += 1;
      if (injection?.mode === "unknown-applied") return { acknowledged: "unknown", matchedCount: null, reason: "write_outcome_unknown", document: clone(row) };
      return { acknowledged: true, matchedCount: 1, reason: "", document: clone(row) };
    },
    find(filter = {}) {
      const reason = blocked();
      if (reason) return { ok: false, reason, docs: [] };
      return { ok: true, reason: "", docs: docs.filter((doc) => matches(doc, filter)).map((doc) => clone(doc)) };
    },
    /**
     * Conditional update of the first document that still matches every filter
     * field. This is one in-process match, not a majority acknowledgement.
     */
    findOneAndUpdate(filter, update, options = {}) {
      const reason = blocked() || sealed();
      if (reason) return fail(reason);
      if (!majorityAcknowledged(options)) return fail("write_concern_refused");
      if (!update || !update.$set || Object.keys(update).some((key) => key !== "$set")) return fail("update_shape_refused");
      const injection = consume("write");
      if (injection?.mode === "incomplete-read") return fail("read_incomplete");
      if (injection?.mode === "fail") return fail("write_not_acknowledged");
      const index = docs.findIndex((doc) => matches(doc, filter));
      if (index < 0) return fail("not_matched");
      const next = applySet(docs[index], update.$set);
      const violation = transitionViolation(docs[index], next) || uniqueClash(docs, next, docs[index]);
      if (violation) return fail(violation);
      if (injection?.mode === "unknown-unapplied") return { acknowledged: "unknown", matchedCount: null, reason: "write_outcome_unknown", document: null };
      docs[index] = next;
      state.mockWritesIssued += 1;
      if (injection?.mode === "unknown-applied") return { acknowledged: "unknown", matchedCount: null, reason: "write_outcome_unknown", document: clone(next) };
      return { acknowledged: true, matchedCount: 1, reason: "", document: clone(next) };
    },
  };
  return {
    kind: "phase8-fake",
    connected: false,
    skus,
    state,
    snapshot() {
      return docs.map((doc) => clone(doc));
    },
    restore(rows) {
      if (state.permanentlyDisabled) return state.disabledReason || "snapshot_rejected";
      const pending = [];
      for (const row of Array.isArray(rows) ? rows : []) {
        const copy = clone(row);
        const violation = snapshotViolation(copy) || uniqueClash(pending, copy);
        if (violation) {
          state.permanentlyDisabled = true;
          state.usable = false;
          state.readsComplete = false;
          state.claimsSealed = true;
          state.recoverySupported = false;
          state.disabledReason = violation;
          state.sealReason = violation;
          return violation;
        }
        pending.push(copy);
      }
      const current = docs.map((doc) => clone(doc));
      const droppedLatch = current.some((doc) => (
        doc.requestSent === true
        || doc.claimAttemptId != null
        || doc.outcomeCommit === "committed"
        || doc.recoveryHold === true
        || doc.sendCount > 0
        || doc.reconcileReads > 0
      ) && !pending.some((item) => item.skuKey === doc.skuKey));
      const regressed = pending.some((doc) => {
        const prior = current.find((item) => item.skuKey === doc.skuKey);
        return prior && rollbackConflict(prior, doc);
      });
      if (droppedLatch || regressed) {
        state.claimsSealed = true;
        state.recoverySupported = false;
        state.sealReason = "snapshot_rollback_rejected";
        return "snapshot_rollback_rejected";
      }
      docs.splice(0, docs.length, ...pending);
      state.claimsSealed = true;
      state.recoverySupported = false;
      state.sealReason = "restored_state_not_authoritative";
      if (pending.some((doc) => doc.recoveryHold === true)) {
        state.permanentlyDisabled = true;
        state.usable = false;
        state.readsComplete = false;
        state.disabledReason = "write_outcome_unknown";
        state.sealReason = "write_outcome_unknown";
        return "write_outcome_unknown";
      }
      return "";
    },
    markUnknown() {
      state.permanentlyDisabled = true;
      state.usable = false;
      state.readsComplete = false;
      state.claimsSealed = true;
      state.recoverySupported = false;
      state.disabledReason = "write_outcome_unknown";
      state.sealReason = "write_outcome_unknown";
      if (state.holdWriteFails === true) return;
      for (const doc of docs) doc.recoveryHold = true;
    },
  };
}

export function injectPhase8Write(database, mode, onMutatingCall = 1) {
  if (!database || database.kind !== "phase8-fake") return { ok: false, reason: "snapshot_rejected" };
  database.state.injections.push({ kind: "write", mode, onMutatingCall });
  return { ok: true, reason: "" };
}

export function injectPhase8HoldFailure(database) {
  if (!database || database.kind !== "phase8-fake") return { ok: false, reason: "snapshot_rejected" };
  database.state.holdWriteFails = true;
  return { ok: true, reason: "" };
}

export function setPhase8ReadsComplete(database, complete) {
  if (!database?.state || database.state.permanentlyDisabled === true || database.state.claimsSealed === true) return database;
  database.state.readsComplete = complete === true;
  database.state.usable = complete === true;
  database.state.disabledReason = complete === true ? "" : "read_incomplete";
  return database;
}

function blankRecord(candidate) {
  return {
    sku: candidate.sku,
    skuKey: phase8SkuKey(candidate.sku),
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    granted: false,
    preview: null,
    jobId: null,
    lockJobId: null,
    claimAttemptId: null,
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
    status: "idle",
    outcome: null,
    outcomeCommit: null,
    writeAck: null,
  };
}

function refusalFor(row) {
  const replay = phase8ReplayRefusal(row);
  if (replay) return replay;
  const candidate = frozenCandidate(row?.sku);
  if (!candidate || !sameIdentity(candidate, { ...candidate, ...row, skuKey: phase8SkuKey(candidate.sku) })) return "foreign_identity";
  if (row?.productId != null && String(row.productId) !== candidate.productId) return "identity_conflict";
  if (row?.giniProductId != null && String(row.giniProductId) !== candidate.giniProductId) return "identity_conflict";
  if (row?.skuKey != null && row.skuKey !== phase8SkuKey(candidate.sku)) return "identity_conflict";
  return "";
}

function closedResult(reason, extra = {}) {
  return {
    ok: false,
    granted: false,
    sendPermitted: false,
    durableClaim: false,
    simulatedClaimRecorded: false,
    productionDurable: false,
    matchedCount: 0,
    reason,
    ...extra,
  };
}

function adapterBlock(adapter) {
  const database = adapter?.database;
  if (!database || database.kind !== "phase8-fake" || database.connected !== false) return "production_persistence_refused";
  if (database.state?.permanentlyDisabled === true || database.state?.usable !== true || database.state?.readsComplete !== true) {
    return database.state?.disabledReason || "read_incomplete";
  }
  if (database.state?.claimsSealed === true) return database.state.sealReason || "restored_state_not_authoritative";
  return "";
}

function blocksLaterSku(doc) {
  return doc?.recoveryHold === true
    || doc?.claimAttemptId != null
    || doc?.requestSent === true
    || doc?.sendCount > 0
    || doc?.outcome != null
    || doc?.outcomeCommit != null
    || doc?.reconcileReads > 0
    || doc?.status === "claim_started"
    || doc?.status === "request_sent"
    || doc?.status === "completed"
    || doc?.status === "uncertain";
}

/**
 * Simulated batch order only. PHASE8_BATCH_FENCE records the real coordinator
 * a future executor would need. This read is not an atomic multi-document fence.
 */
function earlierBatchBlock(database, sku) {
  const index = SMALL_BATCH_PHASE8_CANDIDATES.findIndex((candidate) => candidate.sku === sku);
  if (index <= 0) return "";
  for (let cursor = 0; cursor < index; cursor += 1) {
    const prior = SMALL_BATCH_PHASE8_CANDIDATES[cursor];
    const found = database.skus.find({ skuKey: phase8SkuKey(prior.sku) });
    if (!found.ok) return found.reason || "read_incomplete";
    if (found.docs.some((doc) => blocksLaterSku(doc))) return "earlier_sku_unresolved";
  }
  return "";
}

function acknowledged(result) {
  return result?.acknowledged === true && result.matchedCount === 1;
}

function freezeUnknown(adapter) {
  if (typeof adapter?.database?.markUnknown === "function") {
    adapter.database.markUnknown();
    return;
  }
  const state = adapter?.database?.state;
  if (!state) return;
  state.permanentlyDisabled = true;
  state.usable = false;
  state.readsComplete = false;
  state.claimsSealed = true;
  state.recoverySupported = false;
  state.disabledReason = "write_outcome_unknown";
  state.sealReason = "write_outcome_unknown";
}

function afterWrite(adapter, result, success) {
  if (result?.acknowledged === "unknown") {
    freezeUnknown(adapter);
    return closedResult("write_outcome_unknown");
  }
  if (!acknowledged(result)) return closedResult(result?.reason || "write_not_acknowledged");
  return {
    simulatedClaimRecorded: false,
    ...success,
    granted: false,
    sendPermitted: false,
    durableClaim: false,
    productionDurable: false,
  };
}

export function createPhase8Adapter(database) {
  if (!database || database.kind !== "phase8-fake" || database.connected !== false || database.skus?.kind !== "phase8-fake-collection") {
    const refused = createPhase8FakeDatabase();
    refused.state.permanentlyDisabled = true;
    refused.state.usable = false;
    refused.state.readsComplete = false;
    refused.state.disabledReason = "production_persistence_refused";
    refused.connected = false;
    return { database: refused, enabled: false, connected: false, productionPersistenceConnected: false };
  }
  return { database, enabled: false, connected: false, productionPersistenceConnected: false };
}

export function externalSendPermitted() {
  return false;
}

export function rememberDeniedAuthorization(adapter, row) {
  const blocked = adapterBlock(adapter);
  if (blocked) return closedResult(blocked);
  const database = adapter.database;
  const reason = refusalFor(row);
  if (reason) return closedResult(reason);
  const candidate = frozenCandidate(row.sku);
  const existing = database.skus.find({ skuKey: phase8SkuKey(candidate.sku) });
  if (!existing.ok) return closedResult(existing.reason);
  if (existing.docs.length) return { ok: true, granted: false, sendPermitted: false, durableClaim: false, matchedCount: 0, reason: "already_denied" };
  const inserted = database.skus.insertOne(blankRecord(candidate), { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  return afterWrite(adapter, inserted, { ok: true, granted: false, sendPermitted: false, durableClaim: false, matchedCount: 1, reason: "" });
}

export function seedDeniedAuthorizations(adapter) {
  return SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => rememberDeniedAuthorization(adapter, candidate));
}

export function stagePreview(adapter, row) {
  const blocked = adapterBlock(adapter);
  if (blocked) return closedResult(blocked);
  const candidate = frozenCandidate(row?.sku);
  const batchBlock = candidate ? earlierBatchBlock(adapter.database, candidate.sku) : "";
  if (batchBlock) return closedResult(batchBlock);
  if (!candidate || !row?.snapshotId || !row?.signature) return closedResult(candidate ? "preview_unspecified" : "foreign_identity");
  if (refusalFor({ ...candidate, ...row, skuKey: phase8SkuKey(candidate.sku) })) return closedResult("identity_conflict");
  const result = adapter.database.skus.findOneAndUpdate({
    skuKey: phase8SkuKey(candidate.sku),
    preview: null,
    requestSent: false,
  }, {
    $set: {
      preview: { snapshotId: String(row.snapshotId), signature: String(row.signature), claimed: false },
      status: "preview_staged",
    },
  }, { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  return afterWrite(adapter, result, { ok: true, granted: false, sendPermitted: false, durableClaim: false, matchedCount: 1, reason: "" });
}

export function claimPreview(adapter, row) {
  const first = claimPreviewOnce(adapter, row);
  const second = claimPreviewOnce(adapter, row);
  return {
    ok: first.ok === true && second.ok === false,
    granted: false,
    sendPermitted: false,
    durableClaim: false,
    matchedCount: first.matchedCount === 1 && second.matchedCount === 0 ? 1 : 0,
    results: [first.matchedCount, second.matchedCount],
    reason: first.ok && !second.ok ? "" : (second.reason || first.reason),
  };
}

export function claimPreviewOnce(adapter, row) {
  const blocked = adapterBlock(adapter);
  if (blocked) return closedResult(blocked);
  const candidate = frozenCandidate(row?.sku);
  const batchBlock = candidate ? earlierBatchBlock(adapter.database, candidate.sku) : "";
  if (batchBlock) return closedResult(batchBlock);
  if (!candidate) return closedResult("foreign_identity");
  const result = adapter.database.skus.findOneAndUpdate({
    skuKey: phase8SkuKey(candidate.sku),
    "preview.snapshotId": String(row?.snapshotId),
    "preview.signature": String(row?.signature),
    "preview.claimed": false,
    requestSent: false,
  }, {
    $set: { "preview.claimed": true, status: "preview_claimed" },
  }, { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  if (result.reason === "not_matched") return closedResult("preview_already_claimed");
  return afterWrite(adapter, result, { ok: true, granted: false, sendPermitted: false, durableClaim: false, matchedCount: 1, reason: "" });
}

export function stageJobLock(adapter, row) {
  const blocked = adapterBlock(adapter);
  if (blocked) return closedResult(blocked);
  const candidate = frozenCandidate(row?.sku);
  const batchBlock = candidate ? earlierBatchBlock(adapter.database, candidate.sku) : "";
  if (batchBlock) return closedResult(batchBlock);
  if (!candidate || !row?.jobId) return closedResult(candidate ? "job_unspecified" : "foreign_identity");
  const result = adapter.database.skus.findOneAndUpdate({
    skuKey: phase8SkuKey(candidate.sku),
    status: "preview_claimed",
    jobId: null,
    lockJobId: null,
    requestSent: false,
    "preview.claimed": true,
  }, {
    $set: { jobId: String(row.jobId), lockJobId: String(row.jobId), status: "locked" },
  }, { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  if (result.reason === "duplicate_key" || result.reason === "not_matched") return closedResult("job_exists");
  return afterWrite(adapter, result, { ok: true, granted: false, sendPermitted: false, durableClaim: false, matchedCount: 1, reason: "" });
}

export function claimRequestSent(adapter, row) {
  const blocked = adapterBlock(adapter);
  if (blocked) return closedResult(blocked);
  const candidate = frozenCandidate(row?.sku);
  if (!candidate || !row?.jobId) return closedResult(candidate ? "job_unspecified" : "foreign_identity");
  const batchBlock = earlierBatchBlock(adapter.database, candidate.sku);
  if (batchBlock) return closedResult(batchBlock);
  const skuKey = phase8SkuKey(candidate.sku);
  const current = adapter.database.skus.find({ skuKey });
  if (!current.ok) return closedResult(current.reason);
  if (current.docs.length !== 1) return closedResult("authorization_missing");
  const saved = current.docs[0];
  if (saved.requestSent === true) return closedResult("request_already_sent");
  if (saved.claimAttemptId != null) return closedResult("claim_outcome_unresolved");
  if (saved.jobId !== String(row.jobId) || saved.lockJobId !== String(row.jobId)) return closedResult("lock_required");
  const begin = adapter.database.skus.findOneAndUpdate({
    skuKey,
    status: "locked",
    jobId: String(row.jobId),
    lockJobId: String(row.jobId),
    claimAttemptId: null,
    requestSent: false,
    sendCount: 0,
  }, {
    $set: { claimAttemptId: String(row.jobId), status: "claim_started" },
  }, { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  const begun = afterWrite(adapter, begin, { ok: true });
  if (!begun.ok) return begun;
  const commit = adapter.database.skus.findOneAndUpdate({
    skuKey,
    jobId: String(row.jobId),
    lockJobId: String(row.jobId),
    claimAttemptId: String(row.jobId),
    requestSent: false,
    sendCount: 0,
    status: "claim_started",
  }, {
    $set: { requestSent: true, sendCount: 1, reconcileReads: 0, status: "request_sent", writeAck: "simulated" },
  }, { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  const committed = afterWrite(adapter, commit, { ok: true, simulatedClaimRecorded: true, matchedCount: 1, reason: "" });
  if (!committed.ok) return committed;
  if (commit.document?.requestSent !== true || commit.document?.sendCount !== 1 || commit.document?.writeAck !== "simulated") {
    return closedResult("write_not_acknowledged");
  }
  return committed;
}

export function recordOutcome(adapter, row) {
  const blocked = adapterBlock(adapter);
  if (blocked) return closedResult(blocked);
  const candidate = frozenCandidate(row?.sku);
  if (!candidate) return closedResult("foreign_identity");
  const batchBlock = earlierBatchBlock(adapter.database, candidate.sku);
  if (batchBlock) return closedResult(batchBlock);
  if (!SENT_OUTCOMES.has(row?.outcome)) return closedResult("outcome_unspecified");
  const skuKey = phase8SkuKey(candidate.sku);
  const result = adapter.database.skus.findOneAndUpdate({
    skuKey,
    requestSent: true,
    sendCount: 1,
    status: "request_sent",
    outcome: null,
    outcomeCommit: null,
  }, {
    $set: {
      outcome: row.outcome,
      outcomeCommit: "committed",
      status: row.outcome === "success" ? "completed" : "uncertain",
    },
  }, { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  if (result.reason === "not_matched" || result.reason === "outcome_conflict" || result.reason === "outcome_not_committed") {
    return closedResult(result.reason === "not_matched" ? "outcome_not_committed" : result.reason);
  }
  const written = afterWrite(adapter, result, { ok: true });
  if (!written.ok) return written;
  const saved = result.document;
  const consistent = saved?.requestSent === true
    && saved.outcomeCommit === "committed"
    && saved.outcome === row.outcome
    && ((row.outcome === "success" && saved.status === "completed") || (row.outcome !== "success" && saved.status === "uncertain"));
  if (!consistent) return closedResult("partial_transition");
  return { ok: true, granted: false, sendPermitted: false, durableClaim: false, simulatedClaimRecorded: true, productionDurable: false, matchedCount: 1, reason: "" };
}

export function reconcileSku(adapter, sku) {
  const blocked = adapterBlock(adapter);
  if (blocked) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: blocked, reads: 0, outcome: "incomplete" };
  const candidate = frozenCandidate(sku);
  const batchBlock = candidate ? earlierBatchBlock(adapter.database, candidate.sku) : "";
  if (batchBlock) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: batchBlock, reads: 0, outcome: "incomplete" };
  if (!candidate) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "foreign_identity", reads: 0, outcome: "incomplete" };
  const database = adapter.database;
  const skuKey = phase8SkuKey(candidate.sku);
  const held = database.skus.find({ skuKey });
  if (!held.ok) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: held.reason, reads: 0, outcome: "incomplete" };
  if (held.docs.length === 1 && held.docs[0].claimAttemptId != null && held.docs[0].requestSent !== true) {
    return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "claim_outcome_unresolved", reads: 0, outcome: "incomplete" };
  }
  const claimed = database.skus.findOneAndUpdate({
    skuKey,
    requestSent: true,
    reconcileReads: 0,
  }, {
    $set: { reconcileReads: 1 },
  }, { writeConcern: PHASE8_REQUIRED_WRITE_CONCERN });
  if (claimed.acknowledged === "unknown") {
    freezeUnknown(adapter);
    return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "write_outcome_unknown", reads: 0, outcome: "incomplete" };
  }
  if (!acknowledged(claimed)) {
    const latch = database.skus.find({ skuKey, requestSent: true });
    if (!latch.ok) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: latch.reason, reads: 0, outcome: "incomplete" };
    if (!latch.docs.length) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "no_sent_claim", reads: 0, outcome: "none" };
    return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "already_reconciled", reads: latch.docs[0].reconcileReads, outcome: "withheld" };
  }
  database.state.recoveryReads = (database.state.recoveryReads || 0) + 1;
  const saved = claimed.document;
  const confirmed = saved?.outcomeCommit === "committed" && saved.requestSent === true && (
    (saved.outcome === "success" && saved.status === "completed")
    || (saved.outcome && saved.outcome !== "success" && saved.status === "uncertain")
  );
  return {
    ok: false,
    secondSendRefused: true,
    sendPermitted: false,
    reason: "second_send_refused",
    reads: 1,
    outcome: confirmed ? saved.outcome : (saved?.requestSent === true ? "request_sent" : "incomplete"),
  };
}

export function exportPhase8Database(adapter) {
  const database = adapter?.database;
  if (!database || database.kind !== "phase8-fake" || database.connected !== false || database.state?.usable !== true || database.state.readsComplete !== true) {
    return { ok: false, usable: false, connected: false, kind: "phase8-fake", reason: database?.state?.disabledReason || "snapshot_rejected", documents: [] };
  }
  return { ok: true, usable: true, connected: false, kind: "phase8-fake", reason: "", documents: database.snapshot() };
}

export function importPhase8Database(snapshot) {
  const database = createPhase8FakeDatabase();
  if (!snapshot || snapshot.ok !== true || snapshot.usable !== true || snapshot.connected !== false || snapshot.kind !== "phase8-fake") {
    database.state.permanentlyDisabled = true;
    database.state.usable = false;
    database.state.readsComplete = false;
    database.state.claimsSealed = true;
    database.state.recoverySupported = false;
    database.state.disabledReason = snapshot?.reason || "snapshot_rejected";
    database.state.sealReason = database.state.disabledReason;
    return createPhase8Adapter(database);
  }
  const violation = database.restore(snapshot.documents);
  if (violation) {
    database.state.permanentlyDisabled = true;
    database.state.usable = false;
    database.state.readsComplete = false;
    database.state.claimsSealed = true;
    database.state.recoverySupported = false;
    database.state.disabledReason = violation;
    database.state.sealReason = database.state.sealReason || violation;
  }
  database.connected = false;
  return createPhase8Adapter(database);
}

function finish(partial) {
  const blockers = [...SMALL_BATCH_PHASE8_BLOCKERS];
  if (partial.reason) blockers.push(partial.reason);
  const report = {
    readOnly: true,
    writesIssued: 0,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    enabled: false,
    executorConnected: false,
    productionPersistenceConnected: false,
    serialOrder: SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => candidate.sku),
    authorizations: partial.authorizations,
    steps: partial.steps,
    stoppedAt: partial.stoppedAt || "",
    reason: partial.reason || "",
    notStarted: partial.notStarted,
    blockers: [...new Set(blockers)],
    mockWritesIssued: partial.mockWritesIssued || 0,
  };
  const output = {};
  for (const key of SMALL_BATCH_PHASE8_REPORT_KEYS) output[key] = report[key];
  output.readOnly = true;
  output.writesIssued = 0;
  output.mockWritesIssued = partial.mockWritesIssued || 0;
  output.executionReady = false;
  output.batchAuthorized = false;
  output.updateAuthorization = false;
  output.enabled = false;
  output.executorConnected = false;
  output.productionPersistenceConnected = false;
  return output;
}

function closedReview(reason, database) {
  return finish({
    mockWritesIssued: database?.state?.mockWritesIssued || 0,
    authorizations: SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => ({
      sku: candidate.sku,
      productId: candidate.productId,
      giniProductId: candidate.giniProductId,
      granted: false,
      persisted: false,
    })),
    steps: SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => ({ sku: candidate.sku, stage: "not_started", status: "not_started", reason })),
    stoppedAt: "",
    reason,
    notStarted: SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => candidate.sku),
  });
}

export function evaluateSmallBatchPhase8(adapter, input = {}) {
  void input;
  const database = adapter?.database;
  if (!database || database.connected !== false || database.state?.usable !== true || database.state.readsComplete !== true) {
    const reason = database?.state?.disabledReason || (database?.connected === true ? "production_persistence_refused" : "read_incomplete");
    return closedReview(reason, database);
  }
  const steps = [];
  let stoppedAt = "";
  let reason = "";
  for (const candidate of SMALL_BATCH_PHASE8_CANDIDATES) {
    if (stoppedAt) {
      steps.push({ sku: candidate.sku, stage: "not_started", status: "not_started", reason });
      continue;
    }
    const replay = phase8ReplayRefusal(candidate);
    if (replay) {
      stoppedAt = candidate.sku;
      reason = replay;
      steps.push({ sku: candidate.sku, stage: "replay", status: "failed", reason });
      continue;
    }
    const found = database.skus.find({ skuKey: phase8SkuKey(candidate.sku) });
    if (!found.ok) {
      stoppedAt = candidate.sku;
      reason = found.reason;
      steps.push({ sku: candidate.sku, stage: "read", status: "failed", reason });
      continue;
    }
    if (found.docs.length !== 1 || !sameIdentity(candidate, found.docs[0]) || found.docs[0].granted !== false) {
      stoppedAt = candidate.sku;
      reason = found.docs.length ? "record_corrupt" : "authorization_missing";
      steps.push({ sku: candidate.sku, stage: "authorization", status: "failed", reason });
      continue;
    }
    const saved = found.docs[0];
    if (blocksLaterSku(saved)) {
      stoppedAt = candidate.sku;
      reason = "second_send_refused";
      steps.push({ sku: candidate.sku, stage: "observed", status: "failed", reason });
      continue;
    }
    stoppedAt = candidate.sku;
    reason = "sku_authorization_denied";
    steps.push({ sku: candidate.sku, stage: "authorization", status: "failed", reason });
  }
  return finish({
    authorizations: SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => {
      const stored = database.skus.find({ skuKey: phase8SkuKey(candidate.sku) });
      return {
        sku: candidate.sku,
        productId: candidate.productId,
        giniProductId: candidate.giniProductId,
        granted: false,
        persisted: Boolean(stored.ok && stored.docs.length === 1 && stored.docs[0].granted === false),
      };
    }),
    steps,
    stoppedAt,
    reason,
    notStarted: steps.filter((step) => step.status === "not_started").map((step) => step.sku),
    mockWritesIssued: database.state.mockWritesIssued || 0,
  });
}
