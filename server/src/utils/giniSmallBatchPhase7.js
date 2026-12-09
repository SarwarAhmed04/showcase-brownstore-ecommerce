/**
 * Disabled in-memory persistence contract for three frozen small-batch SKUs.
 *
 * LIMIT: this store is not MongoDB. It has no journal, no write concern,
 * no cross-process atomicity, and no survival of a real process exit.
 * Export and import copy objects inside one process. A matched conditional
 * update here is not a durable acknowledgement. Do not treat a result from
 * this module as production persistence.
 *
 * A future production adapter is not implemented here. It would need these
 * unique indexes and single-document conditional updates:
 * - authorizations.skuKey
 * - previews.snapshotId and previews.skuKey
 * - jobs.jobId and jobs.skuKey
 * - locks.skuKey
 * - audits.skuKey
 * - preview claim matches snapshotId, sku, signature, and claimed false
 * - request-sent claim matches one job for that skuKey while requestSent
 *   is false, sendCount is 0, and the lock jobId matches; the same update
 *   leaves reconcileReads at 0
 * - reconciliation claim matches that sent job while reconcileReads is 0,
 *   and it runs before the recovery read
 * The audit insert and the later job status change are different documents.
 * They are not one atomic update. A miss on the later document is a
 * permanent partial failure in this mock, never a successful outcome.
 *
 * This file loads no other module, so opening it does not load a database
 * driver or an HTTP client.
 */

export const PHASE7_DURABILITY_LIMIT =
  "in-memory mock; no journal, no cross-process atomicity, no process-crash persistence";

export const PHASE7_FUTURE_MONGODB_REQUIREMENTS = Object.freeze([
  "unique index authorizations.skuKey",
  "unique index previews.snapshotId",
  "unique index previews.skuKey",
  "unique index jobs.jobId",
  "unique index jobs.skuKey",
  "unique index locks.skuKey",
  "unique index audits.skuKey",
  "single-document conditional update claims a preview only while claimed is false",
  "single-document conditional update claims requestSent only while requestSent is false, sendCount is 0, and the sku lock jobId matches",
  "that same request-sent update initializes reconcileReads at 0",
  "single-document conditional update claims reconciliation only while requestSent is true and reconcileReads is 0, before any recovery read",
  "audit insert is a different document from the job status change and is not atomic with it",
  "sku, normalized sku key, product id, and gini product id are one immutable tuple derived from the frozen sku",
  "requestSent stays true after the claim and sendCount never decreases",
  "a future recovery protocol must commit the audit marker and the job status together before an outcome is success",
]);

export const SMALL_BATCH_PHASE7_BLOCKERS = Object.freeze([
  "phase7_disabled",
  "per_sku_grant_not_issued",
  "production_persistence_not_connected",
  "live_executor_absent",
  "batch_authorization_absent",
  "update_authorization_absent",
  "fresh_local_reread_required",
  "fresh_live_reread_required",
  "in_memory_mock_not_durable",
]);

export const SMALL_BATCH_PHASE7_REPORT_KEYS = Object.freeze([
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

export const SMALL_BATCH_PHASE7_CANDIDATES = Object.freeze([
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
const JOB_FIELDS = Object.freeze(["jobId", "sku", "skuKey", "productId", "giniProductId", "status", "requestSent", "sendCount", "reconcileReads"]);
const LOCK_FIELDS = Object.freeze(["skuKey", "sku", "jobId", "productId", "giniProductId"]);
const PREVIEW_FIELDS = Object.freeze(["snapshotId", "sku", "skuKey", "productId", "giniProductId", "signature", "claimed"]);
const AUDIT_FIELDS = Object.freeze(["skuKey", "sku", "productId", "giniProductId", "jobId", "outcome", "status", "requestSent", "commitState"]);
const AUTH_FIELDS = Object.freeze(["skuKey", "sku", "productId", "giniProductId", "confirmedPrice", "plannedPrice", "quantity", "categoryId", "subcategoryId", "granted", "persisted"]);
const loaders = new WeakMap();

export function phase7SkuKey(value) {
  return String(value ?? "").trim().replace(/\s+/g, "-").toLowerCase();
}

function itemCode(value) {
  return String(value ?? "").trim().replace(/\s+/g, "-");
}

function frozenCandidate(sku) {
  const key = phase7SkuKey(sku);
  return SMALL_BATCH_PHASE7_CANDIDATES.find((candidate) => phase7SkuKey(candidate.sku) === key) || null;
}

function sameIdentity(candidate, row) {
  return Boolean(candidate)
    && phase7SkuKey(row?.sku) === phase7SkuKey(candidate.sku)
    && String(row?.sku || "") === candidate.sku
    && String(row?.productId || "") === candidate.productId
    && String(row?.giniProductId || "") === candidate.giniProductId;
}

export function phase7ReplayRefusal(value = "") {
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
  const skuKey = phase7SkuKey(sku);
  const completed = REPLAY_IDENTITIES.completed.some((item) => {
    const skuMatch = Boolean(skuKey) && skuKey === phase7SkuKey(item.sku);
    const productMatch = Boolean(productId) && productId === item.productId;
    const giniMatch = Boolean(giniProductId) && giniProductId === item.giniProductId;
    return skuMatch || productMatch || giniMatch;
  });
  if (completed) return "completed_pilot_replay_refused";
  return "";
}

function refusalFor(row) {
  const replay = phase7ReplayRefusal(row);
  if (replay) return replay;
  const candidate = frozenCandidate(row?.sku);
  if (!candidate || !sameIdentity(candidate, row)) return "foreign_identity";
  return "";
}

function matches(doc, filter) {
  return Object.entries(filter).every(([key, value]) => doc[key] === value);
}

function isInteger(value) {
  return typeof value === "number" && Number.isInteger(value);
}

function pick(doc, fields) {
  const copy = {};
  for (const field of fields) copy[field] = doc[field];
  return copy;
}

function hasOwn(doc, field) {
  return Object.prototype.hasOwnProperty.call(doc || {}, field);
}

function canonicalIdentity(doc) {
  const candidate = SMALL_BATCH_PHASE7_CANDIDATES.find((item) => item.sku === doc?.sku);
  if (!candidate) return { reason: "identity_conflict" };
  const skuKey = phase7SkuKey(candidate.sku);
  if (hasOwn(doc, "skuKey") && doc.skuKey != null && doc.skuKey !== skuKey) return { reason: "identity_conflict" };
  if (doc?.productId == null || String(doc.productId) !== candidate.productId) return { reason: "identity_conflict" };
  if (doc?.giniProductId == null || String(doc.giniProductId) !== candidate.giniProductId) return { reason: "identity_conflict" };
  return {
    fields: {
      sku: candidate.sku,
      skuKey,
      productId: candidate.productId,
      giniProductId: candidate.giniProductId,
    },
  };
}

function identityChange(current, patch, fields) {
  for (const field of fields) {
    if (hasOwn(patch, field) && patch[field] !== current[field]) return "identity_conflict";
  }
  return "";
}

function jobSendViolation(current, patch) {
  if (hasOwn(patch, "sendCount") && (!isInteger(patch.sendCount) || patch.sendCount < current.sendCount || patch.sendCount > 1)) {
    return "request_already_sent";
  }
  if (current.status !== "running" && hasOwn(patch, "status") && patch.status !== current.status) return "request_already_sent";
  if (current.requestSent === true) {
    if (hasOwn(patch, "requestSent") && patch.requestSent !== true) return "request_already_sent";
    if (hasOwn(patch, "sendCount") && patch.sendCount !== current.sendCount) return "request_already_sent";
    if (hasOwn(patch, "status") && current.status === "running" && !["running", "completed", "uncertain"].includes(patch.status)) {
      return "snapshot_conflict";
    }
  } else if (hasOwn(patch, "requestSent") && patch.requestSent !== false && patch.requestSent !== true) {
    return "snapshot_conflict";
  }
  if (current.reconcileReads >= 1 && hasOwn(patch, "reconcileReads") && patch.reconcileReads !== current.reconcileReads) {
    return "already_reconciled";
  }
  return "";
}

function sameFrozenSku(left, right) {
  return left !== right && (left.sku === right.sku || left.skuKey === right.skuKey || left.productId === right.productId || left.giniProductId === right.giniProductId);
}

function createMockCollection(state, { unique = [], kind = "", guardInsert = null, guardUpdate = null } = {}) {
  const docs = [];
  function blocked() {
    if (state.permanentlyDisabled === true) return state.disabledReason || "snapshot_rejected";
    if (state.readsComplete !== true) return "read_incomplete";
    if (state.usable !== true) return state.disabledReason || "snapshot_rejected";
    return "";
  }
  function refusal(reason) {
    return { ok: false, reason, matched: 0, docs: [] };
  }
  function seal(doc) {
    const copy = { ...doc };
    if (kind === "authorizations") copy.granted = false;
    return copy;
  }
  const api = {
    find(filter = {}) {
      const reason = blocked();
      if (reason) return refusal(reason);
      const found = docs.filter((doc) => matches(doc, filter)).map((doc) => seal(doc));
      return { ok: true, reason: "", matched: found.length, docs: found };
    },
    insertOne(doc) {
      const reason = blocked();
      if (reason) return refusal(reason);
      if (state.failNext === "insertOne") {
        state.failNext = "";
        return refusal("injected_failure");
      }
      const identity = canonicalIdentity(doc);
      if (identity.reason) return refusal(identity.reason);
      const row = seal({ ...doc, ...identity.fields });
      if (kind === "jobs" && (row.requestSent !== false || row.sendCount !== 0 || row.reconcileReads !== 0 || row.status !== "running")) {
        return refusal("snapshot_conflict");
      }
      if (kind === "audits") {
        if (row.commitState === "committed") return refusal("partial_transition");
        row.commitState = "pending";
      }
      if (kind === "authorizations") {
        const candidate = frozenCandidate(row.sku);
        if (!candidate || row.confirmedPrice !== candidate.confirmedPrice || row.plannedPrice !== candidate.plannedPrice || row.quantity !== candidate.quantity || row.categoryId !== candidate.categoryId || row.subcategoryId !== candidate.subcategoryId) {
          return refusal("identity_conflict");
        }
      }
      if (typeof guardInsert === "function") {
        const guardReason = guardInsert(row);
        if (guardReason) return refusal(guardReason);
      }
      if (unique.some((field) => docs.some((item) => item[field] === row[field]))) return refusal("duplicate_key");
      docs.push(row);
      return { ok: true, reason: "", matched: 1, docs: [] };
    },
    /**
     * One in-process conditional update of the first matching document.
     * This is not a journaled or cross-process update.
     */
    compareAndSet(filter, patch) {
      const reason = blocked();
      if (reason) return refusal(reason);
      if (state.failNext === "compareAndSet") {
        if (state.skipCompareFailures > 0) state.skipCompareFailures -= 1;
        else {
          state.failNext = "";
          state.skipCompareFailures = 0;
          return refusal("not_matched");
        }
      }
      const index = docs.findIndex((doc) => matches(doc, filter));
      if (index < 0) return refusal("not_matched");
      const current = docs[index];
      const immutable = ["sku", "skuKey", "productId", "giniProductId"];
      if (kind === "jobs" || kind === "audits" || kind === "locks") immutable.push("jobId");
      const changed = identityChange(current, patch, immutable);
      if (changed) return refusal(changed);
      if (kind === "jobs") {
        const sendReason = jobSendViolation(current, patch);
        if (sendReason) return refusal(sendReason);
        if (patch.requestSent === true && current.requestSent !== true && docs.some((item) => sameFrozenSku(item, current) && item.requestSent === true)) {
          return refusal("request_already_sent");
        }
      }
      if (kind === "previews" && current.claimed === true && hasOwn(patch, "claimed") && patch.claimed !== true) return refusal("preview_already_claimed");
      if (kind === "audits") {
        if (identityChange(current, patch, ["outcome", "status", "requestSent"])) return refusal("outcome_conflict");
        if (hasOwn(patch, "commitState") && patch.commitState !== current.commitState) {
          if (!(current.commitState === "pending" && patch.commitState === "committed")) return refusal("outcome_conflict");
          if (state.partialFailure === true) return refusal("partial_transition");
        }
      }
      if (kind === "authorizations" && identityChange(current, patch, ["confirmedPrice", "plannedPrice", "quantity", "categoryId", "subcategoryId"])) {
        return refusal("identity_conflict");
      }
      if (typeof guardUpdate === "function") {
        const guardReason = guardUpdate(current, patch);
        if (guardReason) return refusal(guardReason);
      }
      const next = seal({ ...current, ...patch });
      if (next.sku !== current.sku || next.skuKey !== current.skuKey || next.productId !== current.productId || next.giniProductId !== current.giniProductId) {
        return refusal("identity_conflict");
      }
      if (kind === "jobs" && current.requestSent === true && next.requestSent !== true) return refusal("request_already_sent");
      if (kind === "jobs" && current.sendCount === 1 && next.sendCount !== 1) return refusal("request_already_sent");
      if (kind === "jobs" && current.status !== "running" && next.status !== current.status) return refusal("request_already_sent");
      docs[index] = next;
      return { ok: true, reason: "", matched: 1, docs: [seal(next)] };
    },
    snapshotRows() {
      if (blocked()) return [];
      return docs.map((doc) => seal(pick(doc, kind === "jobs" ? JOB_FIELDS : kind === "locks" ? LOCK_FIELDS : kind === "previews" ? PREVIEW_FIELDS : kind === "audits" ? AUDIT_FIELDS : AUTH_FIELDS)));
    },
  };
  loaders.set(api, (rows) => {
    const pending = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const identity = canonicalIdentity(row);
      if (identity.reason) return { ok: false, reason: identity.reason };
      const sealed = seal({
        ...pick(row, kind === "jobs" ? JOB_FIELDS : kind === "locks" ? LOCK_FIELDS : kind === "previews" ? PREVIEW_FIELDS : kind === "audits" ? AUDIT_FIELDS : AUTH_FIELDS),
        ...identity.fields,
      });
      if (unique.some((field) => pending.some((item) => item[field] === sealed[field]) || docs.some((item) => item[field] === sealed[field]))) {
        return { ok: false, reason: "snapshot_duplicate" };
      }
      pending.push(sealed);
    }
    for (const row of pending) docs.push(row);
    return { ok: true, reason: "" };
  });
  return api;
}

function exactCandidate(row) {
  const candidate = frozenCandidate(row?.sku);
  if (!candidate || !sameIdentity(candidate, row)) return null;
  return candidate;
}

function validateIdentity(row) {
  const candidate = exactCandidate(row);
  if (!candidate) return "identity_conflict";
  if (phase7SkuKey(row.sku) !== row.skuKey) return "identity_conflict";
  return "";
}

function validateSnapshot(snapshot) {
  const names = ["authorizations", "previews", "jobs", "locks", "audits"];
  for (const name of names) {
    if (!Array.isArray(snapshot[name])) return "snapshot_incomplete";
  }
  const authorizations = [];
  const authKeys = new Set();
  for (const row of snapshot.authorizations) {
    if (!row || typeof row !== "object") return "snapshot_incomplete";
    const candidate = exactCandidate(row);
    if (!candidate || validateIdentity(row)) return "identity_conflict";
    if (authKeys.has(row.skuKey)) return "snapshot_duplicate";
    authKeys.add(row.skuKey);
    if (!isInteger(row.confirmedPrice) || row.confirmedPrice !== candidate.confirmedPrice) return "identity_conflict";
    if (!isInteger(row.plannedPrice) || row.plannedPrice !== candidate.plannedPrice) return "identity_conflict";
    if (!isInteger(row.quantity) || row.quantity !== candidate.quantity) return "identity_conflict";
    if (row.categoryId !== candidate.categoryId || row.subcategoryId !== candidate.subcategoryId) return "identity_conflict";
    if (typeof row.granted !== "boolean" || row.persisted !== true) return "snapshot_incomplete";
    authorizations.push({ ...pick(row, AUTH_FIELDS), granted: false });
  }
  const previews = [];
  const previewIds = new Set();
  const previewSkus = new Set();
  for (const row of snapshot.previews) {
    if (!row || typeof row !== "object") return "snapshot_incomplete";
    if (validateIdentity(row)) return "identity_conflict";
    if (typeof row.snapshotId !== "string" || !row.snapshotId || typeof row.signature !== "string" || !row.signature) return "snapshot_incomplete";
    if (typeof row.claimed !== "boolean") return "snapshot_incomplete";
    if (previewIds.has(row.snapshotId) || previewSkus.has(row.skuKey)) return "snapshot_duplicate";
    previewIds.add(row.snapshotId);
    previewSkus.add(row.skuKey);
    previews.push(pick(row, PREVIEW_FIELDS));
  }
  const jobs = [];
  const jobIds = new Set();
  const jobSkus = new Set();
  for (const row of snapshot.jobs) {
    if (!row || typeof row !== "object") return "snapshot_incomplete";
    if (validateIdentity(row)) return "identity_conflict";
    if (typeof row.jobId !== "string" || !row.jobId) return "snapshot_incomplete";
    if (!["running", "completed", "uncertain"].includes(row.status)) return "snapshot_conflict";
    if (typeof row.requestSent !== "boolean" || !isInteger(row.sendCount) || !isInteger(row.reconcileReads)) return "snapshot_incomplete";
    if (row.sendCount !== 0 && row.sendCount !== 1) return "snapshot_conflict";
    if (row.reconcileReads !== 0 && row.reconcileReads !== 1) return "snapshot_conflict";
    if (row.requestSent === true && (row.sendCount !== 1 || !["running", "completed", "uncertain"].includes(row.status))) return "snapshot_conflict";
    if (row.requestSent === false && (row.sendCount !== 0 || row.reconcileReads !== 0 || row.status !== "running")) return "snapshot_conflict";
    if (row.requestSent === true && row.status === "running" && row.reconcileReads > 1) return "snapshot_conflict";
    if (jobIds.has(row.jobId) || jobSkus.has(row.skuKey)) return "snapshot_duplicate";
    jobIds.add(row.jobId);
    jobSkus.add(row.skuKey);
    jobs.push(pick(row, JOB_FIELDS));
  }
  const locks = [];
  const lockSkus = new Set();
  for (const row of snapshot.locks) {
    if (!row || typeof row !== "object") return "snapshot_incomplete";
    if (validateIdentity(row) || typeof row.jobId !== "string" || !row.jobId) return "identity_conflict";
    const job = jobs.find((item) => item.skuKey === row.skuKey && item.jobId === row.jobId);
    if (!job) return "snapshot_conflict";
    if (lockSkus.has(row.skuKey)) return "snapshot_duplicate";
    lockSkus.add(row.skuKey);
    locks.push(pick(row, LOCK_FIELDS));
  }
  for (const job of jobs) {
    if (job.requestSent === true && !locks.some((lock) => lock.skuKey === job.skuKey && lock.jobId === job.jobId)) return "snapshot_incomplete";
  }
  const audits = [];
  const auditSkus = new Set();
  for (const row of snapshot.audits) {
    if (!row || typeof row !== "object") return "snapshot_incomplete";
    if (validateIdentity(row) || typeof row.jobId !== "string" || !row.jobId) return "identity_conflict";
    if (!SENT_OUTCOMES.has(row.outcome) || row.requestSent !== true || row.commitState !== "committed") return "snapshot_conflict";
    const job = jobs.find((item) => item.skuKey === row.skuKey && item.jobId === row.jobId && item.requestSent === true);
    if (!job) return "snapshot_conflict";
    if (row.outcome === "success" && (row.status !== "updated" || job.status !== "completed")) return "snapshot_conflict";
    if (row.outcome !== "success" && (row.status !== "uncertain" || job.status !== "uncertain")) return "snapshot_conflict";
    if (auditSkus.has(row.skuKey)) return "snapshot_duplicate";
    auditSkus.add(row.skuKey);
    audits.push(pick(row, AUDIT_FIELDS));
  }
  const sentSkus = jobs.filter((job) => job.requestSent === true).map((job) => job.skuKey);
  if (new Set(sentSkus).size !== sentSkus.length) return "snapshot_duplicate";
  for (const job of jobs) {
    const audit = audits.find((item) => item.skuKey === job.skuKey);
    if (job.status === "completed" && (!audit || audit.outcome !== "success")) return "snapshot_conflict";
    if (job.status === "uncertain" && (!audit || audit.outcome === "success")) return "snapshot_conflict";
    if (job.status === "running" && audit) return "snapshot_conflict";
  }
  return { ok: true, authorizations, previews, jobs, locks, audits };
}

function unusableStore(reason) {
  const store = createPhase7MockPersistence();
  store.state.readsComplete = false;
  store.state.usable = false;
  store.state.permanentlyDisabled = true;
  store.state.disabledReason = reason || "snapshot_rejected";
  store.state.connected = false;
  store.state.partialFailure = false;
  return store;
}

function disabledSnapshot(reason) {
  return {
    ok: false,
    usable: false,
    readsComplete: false,
    connected: false,
    adapter: "mock-collection",
    reason: reason || "snapshot_rejected",
    authorizations: [],
    previews: [],
    jobs: [],
    locks: [],
    audits: [],
  };
}

export function createPhase7MockPersistence() {
  const state = {
    readsComplete: true,
    usable: true,
    permanentlyDisabled: false,
    disabledReason: "",
    connected: false,
    adapter: "mock-collection",
    partialFailure: false,
    failNext: "",
    skipCompareFailures: 0,
    recoveryReads: 0,
  };
  const store = { state };
  store.authorizations = createMockCollection(state, { unique: ["sku", "skuKey", "productId", "giniProductId"], kind: "authorizations" });
  store.previews = createMockCollection(state, { unique: ["snapshotId", "sku", "skuKey", "productId", "giniProductId"], kind: "previews" });
  store.locks = createMockCollection(state, {
    unique: ["sku", "skuKey", "productId", "giniProductId"],
    kind: "locks",
    guardInsert(row) {
      const job = store.jobs.find({ skuKey: row.skuKey, jobId: row.jobId, sku: row.sku, productId: row.productId, giniProductId: row.giniProductId });
      if (!job.ok) return job.reason;
      if (job.docs.length !== 1) return "job_missing";
      return "";
    },
  });
  store.jobs = createMockCollection(state, {
    unique: ["jobId", "sku", "skuKey", "productId", "giniProductId"],
    kind: "jobs",
    guardUpdate(current, patch) {
      if (patch.requestSent !== true || current.requestSent === true) return "";
      if (patch.sendCount !== 1 || patch.reconcileReads !== 0) return "partial_transition";
      const lock = store.locks.find({
        skuKey: current.skuKey,
        jobId: current.jobId,
        sku: current.sku,
        productId: current.productId,
        giniProductId: current.giniProductId,
      });
      if (!lock.ok) return lock.reason;
      if (!lock.docs.length) return "lock_required";
      return "";
    },
  });
  store.audits = createMockCollection(state, {
    unique: ["jobId", "sku", "skuKey", "productId", "giniProductId"],
    kind: "audits",
    guardInsert(row) {
      const job = store.jobs.find({
        skuKey: row.skuKey,
        jobId: row.jobId,
        sku: row.sku,
        productId: row.productId,
        giniProductId: row.giniProductId,
        requestSent: true,
        sendCount: 1,
      });
      if (!job.ok) return job.reason;
      if (job.docs.length !== 1) return "request_not_claimed";
      return "";
    },
    guardUpdate(current, patch) {
      if (patch.commitState !== "committed" || current.commitState === "committed") return "";
      if (state.partialFailure === true) return "partial_transition";
      const job = store.jobs.find({
        skuKey: current.skuKey,
        jobId: current.jobId,
        sku: current.sku,
        productId: current.productId,
        giniProductId: current.giniProductId,
        requestSent: true,
        sendCount: 1,
      });
      if (!job.ok || job.docs.length !== 1) return "partial_transition";
      if (current.outcome === "success" && (job.docs[0].status !== "completed" || current.status !== "updated")) return "partial_transition";
      if (current.outcome !== "success" && (job.docs[0].status !== "uncertain" || current.status !== "uncertain")) return "partial_transition";
      return "";
    },
  });
  return store;
}

export function setPhase7ReadsComplete(store, complete) {
  if (!store?.state || store.state.permanentlyDisabled === true || store.state.partialFailure === true) return store;
  const enabled = complete === true;
  store.state.readsComplete = enabled;
  store.state.usable = enabled;
  if (!enabled) store.state.disabledReason = "read_incomplete";
  else store.state.disabledReason = "";
  return store;
}

export function injectPhase7StepFailure(store, step) {
  if (!store?.state || store.state.usable !== true) return { ok: false, reason: "snapshot_rejected" };
  if (step === "audit_insert_fails" || step === "before_audit_insert") store.state.failNext = "insertOne";
  else if (step === "job_transition_matches_zero" || step === "before_job_transition") store.state.failNext = "compareAndSet";
  else if (step === "commit_marker_fails" || step === "before_commit_marker") {
    store.state.failNext = "compareAndSet";
    store.state.skipCompareFailures = 1;
  } else return { ok: false, reason: "outcome_unspecified" };
  return { ok: true, reason: "" };
}

function denyStoredGrants(store) {
  const found = store.authorizations.find({});
  if (!found.ok) return found;
  for (const record of found.docs) {
    const cleared = store.authorizations.compareAndSet({ skuKey: record.skuKey }, { granted: false });
    if (!cleared.ok || cleared.docs.some((doc) => doc.granted === true)) return { ok: false, reason: "snapshot_conflict" };
  }
  return { ok: true, reason: "" };
}

export function exportPhase7Persistence(store) {
  if (!store?.state || store.state.usable !== true || store.state.readsComplete !== true || store.state.partialFailure === true || store.state.permanentlyDisabled === true) {
    const reason = store?.state?.partialFailure === true
      ? "partial_transition"
      : store?.state?.readsComplete !== true
        ? "read_incomplete"
        : (store?.state?.disabledReason || "snapshot_rejected");
    return disabledSnapshot(reason);
  }
  const denied = denyStoredGrants(store);
  if (!denied.ok) return disabledSnapshot(denied.reason);
  return {
    ok: true,
    usable: true,
    readsComplete: true,
    connected: false,
    adapter: "mock-collection",
    reason: "",
    authorizations: store.authorizations.snapshotRows(),
    previews: store.previews.snapshotRows(),
    jobs: store.jobs.snapshotRows(),
    locks: store.locks.snapshotRows(),
    audits: store.audits.snapshotRows(),
  };
}

export function importPhase7Persistence(snapshot) {
  const source = snapshot && typeof snapshot === "object" ? snapshot : null;
  if (!source || source.ok !== true || source.usable !== true || source.readsComplete !== true || source.connected === true || source.adapter !== "mock-collection") {
    return unusableStore(source?.reason || "snapshot_rejected");
  }
  for (const flag of ["productionPersistenceConnected", "enabled", "executionReady", "batchAuthorized", "updateAuthorization"]) {
    if (source[flag] === true) return unusableStore("snapshot_conflict");
  }
  const validated = validateSnapshot(source);
  if (validated === "snapshot_incomplete" || typeof validated === "string") return unusableStore(validated);
  const store = createPhase7MockPersistence();
  const loaded = [
    loaders.get(store.authorizations)(validated.authorizations),
    loaders.get(store.previews)(validated.previews),
    loaders.get(store.jobs)(validated.jobs),
    loaders.get(store.locks)(validated.locks),
    loaders.get(store.audits)(validated.audits),
  ];
  if (loaded.some((result) => !result.ok)) return unusableStore("snapshot_duplicate");
  store.state.connected = false;
  const denied = denyStoredGrants(store);
  if (!denied.ok) return unusableStore(denied.reason);
  return store;
}

export function rememberDeniedAuthorization(store, row) {
  if (store?.state?.usable !== true || store.state.readsComplete !== true) return { ok: false, granted: false, reason: store?.state?.disabledReason || "read_incomplete" };
  const reason = refusalFor(row);
  if (reason) return { ok: false, granted: false, reason };
  const candidate = frozenCandidate(row.sku);
  const skuKey = phase7SkuKey(candidate.sku);
  const existing = store.authorizations.find({ skuKey });
  if (!existing.ok) return { ok: false, granted: false, reason: existing.reason };
  if (existing.docs.length) {
    store.authorizations.compareAndSet({ skuKey }, { granted: false });
    return { ok: true, granted: false, reason: "already_denied" };
  }
  const inserted = store.authorizations.insertOne({
    skuKey,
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
  return { ok: inserted.ok, granted: false, reason: inserted.ok ? "" : inserted.reason };
}

export function seedDeniedAuthorizations(store) {
  return SMALL_BATCH_PHASE7_CANDIDATES.map((candidate) => rememberDeniedAuthorization(store, candidate));
}

function identityConflict(candidate, row) {
  if (row?.productId != null && String(row.productId) !== candidate.productId) return true;
  if (row?.giniProductId != null && String(row.giniProductId) !== candidate.giniProductId) return true;
  return false;
}

export function stageUnclaimedPreview(store, row) {
  const candidate = frozenCandidate(row?.sku);
  if (!candidate || !row?.snapshotId || !row?.signature) return { ok: false, reason: candidate ? "preview_unspecified" : "foreign_identity", matched: 0 };
  if (identityConflict(candidate, row)) return { ok: false, reason: "identity_conflict", matched: 0 };
  const inserted = store.previews.insertOne({
    snapshotId: String(row.snapshotId),
    sku: candidate.sku,
    skuKey: phase7SkuKey(candidate.sku),
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    signature: String(row.signature),
    claimed: false,
  });
  if (inserted.reason === "duplicate_key") return { ok: false, reason: "preview_exists", matched: 0 };
  return inserted;
}

export function claimPreview(store, row) {
  const candidate = frozenCandidate(row?.sku);
  if (!candidate) return { ok: false, reason: "foreign_identity", matched: 0 };
  if (identityConflict(candidate, row)) return { ok: false, reason: "identity_conflict", matched: 0 };
  const result = store.previews.compareAndSet({
    snapshotId: String(row?.snapshotId),
    sku: candidate.sku,
    skuKey: phase7SkuKey(candidate.sku),
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    signature: String(row?.signature),
    claimed: false,
  }, { claimed: true });
  if (result.matched === 1) return { ok: true, reason: "", matched: 1 };
  if (result.reason && result.reason !== "not_matched") return { ok: false, reason: result.reason, matched: 0 };
  const exists = store.previews.find({ snapshotId: String(row?.snapshotId) });
  if (!exists.ok) return { ok: false, reason: exists.reason, matched: 0 };
  return { ok: false, reason: exists.docs.length ? "preview_already_claimed" : "preview_not_unclaimed", matched: 0 };
}

export function stageUnsentJob(store, row) {
  const candidate = frozenCandidate(row?.sku);
  if (!candidate || !row?.jobId) return { ok: false, reason: candidate ? "job_unspecified" : "foreign_identity", matched: 0 };
  if (identityConflict(candidate, row)) return { ok: false, reason: "identity_conflict", matched: 0 };
  const skuKey = phase7SkuKey(candidate.sku);
  const existing = store.jobs.find({});
  if (!existing.ok) return { ok: false, reason: existing.reason, matched: 0 };
  if (existing.docs.some((job) => job.jobId === String(row.jobId) || job.skuKey === skuKey)) {
    return { ok: false, reason: "job_exists", matched: 0 };
  }
  const inserted = store.jobs.insertOne({
    jobId: String(row.jobId),
    sku: candidate.sku,
    skuKey,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    status: "running",
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
  });
  if (inserted.reason === "duplicate_key") return { ok: false, reason: "job_exists", matched: 0 };
  return inserted;
}

export function acquireSkuLock(store, row) {
  const candidate = frozenCandidate(row?.sku);
  if (!candidate || !row?.jobId) return { ok: false, reason: candidate ? "lock_unspecified" : "foreign_identity", matched: 0 };
  if (identityConflict(candidate, row)) return { ok: false, reason: "identity_conflict", matched: 0 };
  const skuKey = phase7SkuKey(candidate.sku);
  const held = store.locks.find({ skuKey });
  if (!held.ok) return { ok: false, reason: held.reason, matched: 0 };
  if (held.docs.length) return { ok: false, reason: "lock_held", matched: 0 };
  const job = store.jobs.find({ skuKey, jobId: String(row.jobId), sku: candidate.sku, productId: candidate.productId, giniProductId: candidate.giniProductId });
  if (!job.ok) return { ok: false, reason: job.reason, matched: 0 };
  if (!job.docs.length) return { ok: false, reason: "job_missing", matched: 0 };
  const inserted = store.locks.insertOne({
    skuKey,
    sku: candidate.sku,
    jobId: String(row.jobId),
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
  });
  if (inserted.reason === "duplicate_key") return { ok: false, reason: "lock_held", matched: 0 };
  return inserted;
}

function lockHeld(store, candidate, jobId) {
  return store.locks.find({
    skuKey: phase7SkuKey(candidate.sku),
    sku: candidate.sku,
    jobId: String(jobId),
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
  });
}

export function claimRequestSent(store, row) {
  const candidate = frozenCandidate(row?.sku);
  if (!candidate) return { ok: false, reason: "foreign_identity", matched: 0 };
  if (identityConflict(candidate, row)) return { ok: false, reason: "identity_conflict", matched: 0 };
  const skuKey = phase7SkuKey(candidate.sku);
  const sent = store.jobs.find({ skuKey, requestSent: true });
  if (!sent.ok) return { ok: false, reason: sent.reason, matched: 0 };
  if (sent.docs.length) return { ok: false, reason: "request_already_sent", matched: 0 };
  if (store.state.partialFailure === true) return { ok: false, reason: "partial_transition", matched: 0 };
  const lock = lockHeld(store, candidate, row?.jobId);
  if (!lock.ok) return { ok: false, reason: lock.reason, matched: 0 };
  if (!lock.docs.length) return { ok: false, reason: "lock_required", matched: 0 };
  const result = store.jobs.compareAndSet({
    jobId: String(row?.jobId),
    sku: candidate.sku,
    skuKey,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    status: "running",
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
  }, { requestSent: true, sendCount: 1, reconcileReads: 0 });
  if (result.matched === 1 && result.docs[0]?.requestSent === true && result.docs[0]?.reconcileReads === 0) {
    return { ok: true, reason: "", matched: 1 };
  }
  if (result.reason && result.reason !== "not_matched") return { ok: false, reason: result.reason, matched: 0 };
  const exists = store.jobs.find({ jobId: String(row?.jobId) });
  if (!exists.ok) return { ok: false, reason: exists.reason, matched: 0 };
  return { ok: false, reason: exists.docs.length ? "request_already_sent" : "job_missing", matched: 0 };
}

export function recordDurableOutcome(store, { sku, outcome } = {}) {
  const candidate = frozenCandidate(sku);
  if (!candidate) return { ok: false, reason: "foreign_identity" };
  if (!SENT_OUTCOMES.has(outcome)) return { ok: false, reason: "outcome_unspecified" };
  if (store?.state?.partialFailure === true) return { ok: false, reason: "partial_transition" };
  if (store?.state?.usable !== true || store.state.readsComplete !== true) return { ok: false, reason: store?.state?.disabledReason || "read_incomplete" };
  const skuKey = phase7SkuKey(candidate.sku);
  const job = store.jobs.find({
    sku: candidate.sku,
    skuKey,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    requestSent: true,
    sendCount: 1,
  });
  if (!job.ok) return { ok: false, reason: job.reason };
  if (job.docs.length !== 1) return { ok: false, reason: "request_not_claimed" };
  const existing = store.audits.find({ skuKey });
  if (!existing.ok) return { ok: false, reason: existing.reason };
  if (existing.docs.length) {
    return { ok: false, reason: existing.docs[0].outcome === outcome ? "duplicate_send_refused" : "outcome_conflict" };
  }
  if (job.docs[0].status !== "running") return { ok: false, reason: "partial_transition" };
  // The pending audit, the job status change, and the commit marker are three
  // separate in-memory writes. A future adapter would need a transaction or an
  // explicit recovery protocol before treating the outcome as success.
  const inserted = store.audits.insertOne({
    skuKey,
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    jobId: job.docs[0].jobId,
    outcome,
    status: outcome === "success" ? "updated" : "uncertain",
    requestSent: true,
    commitState: "pending",
  });
  if (!inserted.ok) return { ok: false, reason: inserted.reason === "duplicate_key" ? "duplicate_send_refused" : inserted.reason };
  const updated = store.jobs.compareAndSet({
    sku: candidate.sku,
    skuKey,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    requestSent: true,
    sendCount: 1,
    status: "running",
  }, { status: outcome === "success" ? "completed" : "uncertain" });
  if (updated.matched !== 1 || updated.docs[0]?.status !== (outcome === "success" ? "completed" : "uncertain") || updated.docs[0]?.requestSent !== true) {
    store.state.partialFailure = true;
    return { ok: false, reason: "partial_transition", matched: 0 };
  }
  const committed = store.audits.compareAndSet({
    skuKey,
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    jobId: job.docs[0].jobId,
    outcome,
    commitState: "pending",
  }, { commitState: "committed" });
  if (committed.matched !== 1 || committed.docs[0]?.commitState !== "committed") {
    store.state.partialFailure = true;
    return { ok: false, reason: "partial_transition", matched: 0 };
  }
  if (settlementOutcome(store, candidate) !== outcome) {
    store.state.partialFailure = true;
    return { ok: false, reason: "partial_transition" };
  }
  return { ok: true, reason: "" };
}

function settlementOutcome(store, candidate) {
  if (store?.state?.partialFailure === true) return "incomplete";
  const skuKey = phase7SkuKey(candidate.sku);
  const audit = store.audits.find({
    skuKey,
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    requestSent: true,
  });
  const job = store.jobs.find({
    skuKey,
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    requestSent: true,
    sendCount: 1,
  });
  if (!audit?.ok || !job?.ok || job.docs.length !== 1) return "incomplete";
  if (!audit.docs.length) return "request_sent";
  if (audit.docs.length !== 1) return "incomplete";
  const row = audit.docs[0];
  const saved = job.docs[0];
  const success = row.commitState === "committed" && row.outcome === "success" && row.status === "updated" && saved.status === "completed";
  const uncertain = row.commitState === "committed" && row.outcome !== "success" && SENT_OUTCOMES.has(row.outcome) && row.status === "uncertain" && saved.status === "uncertain";
  if (success || uncertain) return row.outcome;
  return "incomplete";
}

export function reconcileAfterRestart(store, sku) {
  const candidate = frozenCandidate(sku);
  if (!candidate) return { ok: false, secondSendRefused: true, reason: "foreign_identity", reads: 0 };
  if (store?.state?.usable !== true || store.state.readsComplete !== true) {
    return { ok: false, secondSendRefused: true, reason: store?.state?.disabledReason || "read_incomplete", reads: 0 };
  }
  const skuKey = phase7SkuKey(candidate.sku);
  const claimed = store.jobs.compareAndSet({
    sku: candidate.sku,
    skuKey,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    requestSent: true,
    reconcileReads: 0,
  }, { reconcileReads: 1 });
  if (!claimed.ok && claimed.reason !== "not_matched") {
    return { ok: false, secondSendRefused: true, reason: claimed.reason, reads: 0 };
  }
  if (claimed.matched !== 1) {
    const latch = store.jobs.find({ skuKey, requestSent: true });
    if (!latch.ok) return { ok: false, secondSendRefused: true, reason: latch.reason, reads: 0 };
    if (!latch.docs.length) return { ok: true, secondSendRefused: false, reason: "no_sent_claim", reads: 0 };
    return { ok: false, secondSendRefused: true, reason: "already_reconciled", reads: latch.docs[0].reconcileReads };
  }
  store.state.recoveryReads += 1;
  const outcome = settlementOutcome(store, candidate);
  return {
    ok: false,
    secondSendRefused: true,
    reason: outcome === "incomplete" ? "partial_transition" : "second_send_refused",
    reads: 1,
    outcome,
  };
}

function sentClaim(store, candidate) {
  const skuKey = phase7SkuKey(candidate.sku);
  const audit = store.audits.find({ skuKey, requestSent: true });
  const job = store.jobs.find({ skuKey, requestSent: true });
  if (!audit.ok || !job.ok) return { ok: false, reason: audit.ok ? job.reason : audit.reason, sent: false };
  if (audit.docs.length > 0 && job.docs.length !== 1) return { ok: false, reason: "snapshot_conflict", sent: false };
  return { ok: true, reason: "", sent: job.docs.length === 1 };
}

function finish(partial) {
  const blockers = [...SMALL_BATCH_PHASE7_BLOCKERS];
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
    serialOrder: SMALL_BATCH_PHASE7_CANDIDATES.map((candidate) => candidate.sku),
    authorizations: partial.authorizations,
    steps: partial.steps,
    stoppedAt: partial.stoppedAt || "",
    reason: partial.reason || "",
    notStarted: partial.notStarted,
    blockers: [...new Set(blockers)],
  };
  const output = {};
  for (const key of SMALL_BATCH_PHASE7_REPORT_KEYS) output[key] = report[key];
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

function partialReview(store) {
  let stoppedAt = "";
  for (const candidate of SMALL_BATCH_PHASE7_CANDIDATES) {
    const skuKey = phase7SkuKey(candidate.sku);
    const job = store.jobs.find({ skuKey, requestSent: true });
    const audit = store.audits.find({ skuKey });
    if ((job.ok && job.docs.length > 0) || (audit.ok && audit.docs.length > 0)) {
      stoppedAt = candidate.sku;
      break;
    }
  }
  if (!stoppedAt) stoppedAt = SMALL_BATCH_PHASE7_CANDIDATES[0].sku;
  const steps = [];
  for (const candidate of SMALL_BATCH_PHASE7_CANDIDATES) {
    if (candidate.sku === stoppedAt) steps.push({ sku: candidate.sku, stage: "recovery", status: "failed", reason: "partial_transition" });
    else steps.push({ sku: candidate.sku, stage: "not_started", status: "not_started", reason: "partial_transition" });
  }
  return finish({
    authorizations: SMALL_BATCH_PHASE7_CANDIDATES.map((candidate) => ({
      sku: candidate.sku,
      productId: candidate.productId,
      giniProductId: candidate.giniProductId,
      granted: false,
      persisted: false,
    })),
    steps,
    stoppedAt,
    reason: "partial_transition",
    notStarted: steps.filter((step) => step.status === "not_started").map((step) => step.sku),
  });
}

function closedReview(reason) {
  return finish({
    authorizations: SMALL_BATCH_PHASE7_CANDIDATES.map((candidate) => ({
      sku: candidate.sku,
      productId: candidate.productId,
      giniProductId: candidate.giniProductId,
      granted: false,
      persisted: false,
    })),
    steps: SMALL_BATCH_PHASE7_CANDIDATES.map((candidate) => ({
      sku: candidate.sku,
      stage: "not_started",
      status: "not_started",
      reason,
    })),
    stoppedAt: "",
    reason,
    notStarted: SMALL_BATCH_PHASE7_CANDIDATES.map((candidate) => candidate.sku),
  });
}

/**
 * Disabled serial review over the mock collections.
 * A stored sent claim blocks another send. Denied authorization stops the rest.
 * Nothing in this function opens a database or sends an update.
 */
export function evaluateSmallBatchPhase7(store, input = {}) {
  const persistence = store && store.authorizations ? store : createPhase7MockPersistence();
  void input;
  if (persistence.state.usable !== true || persistence.state.readsComplete !== true) {
    const reason = persistence.state.permanentlyDisabled === true
      ? (persistence.state.disabledReason || "snapshot_rejected")
      : "read_incomplete";
    return closedReview(reason);
  }
  if (persistence.state.partialFailure === true) return partialReview(persistence);
  const denied = denyStoredGrants(persistence);
  if (!denied.ok) return closedReview(denied.reason || "read_incomplete");
  const steps = [];
  let stoppedAt = "";
  let reason = "";
  for (const candidate of SMALL_BATCH_PHASE7_CANDIDATES) {
    if (stoppedAt) {
      steps.push({ sku: candidate.sku, stage: "not_started", status: "not_started", reason });
      continue;
    }
    const replay = phase7ReplayRefusal(candidate);
    if (replay) {
      stoppedAt = candidate.sku;
      reason = replay;
      steps.push({ sku: candidate.sku, stage: "replay", status: "failed", reason });
      continue;
    }
    const durable = sentClaim(persistence, candidate);
    if (!durable.ok) {
      stoppedAt = candidate.sku;
      reason = durable.reason;
      steps.push({ sku: candidate.sku, stage: "recovery", status: "failed", reason });
      continue;
    }
    if (durable.sent) {
      const recovery = reconcileAfterRestart(persistence, candidate.sku);
      stoppedAt = candidate.sku;
      reason = recovery.reason === "already_reconciled" ? "second_send_refused" : recovery.reason;
      steps.push({ sku: candidate.sku, stage: "recovery", status: "failed", reason });
      continue;
    }
    const authorization = persistence.authorizations.find({ skuKey: phase7SkuKey(candidate.sku) });
    if (!authorization.ok) {
      stoppedAt = candidate.sku;
      reason = authorization.reason;
      steps.push({ sku: candidate.sku, stage: "authorization", status: "failed", reason });
      continue;
    }
    if (!authorization.docs.length || !sameIdentity(candidate, authorization.docs[0]) || authorization.docs[0].granted !== false) {
      stoppedAt = candidate.sku;
      reason = "authorization_missing";
      steps.push({ sku: candidate.sku, stage: "authorization", status: "failed", reason });
      continue;
    }
    persistence.authorizations.compareAndSet({ skuKey: phase7SkuKey(candidate.sku) }, { granted: false });
    stoppedAt = candidate.sku;
    reason = "sku_authorization_denied";
    steps.push({ sku: candidate.sku, stage: "authorization", status: "failed", reason });
  }
  return finish({
    authorizations: SMALL_BATCH_PHASE7_CANDIDATES.map((candidate) => {
      const stored = persistence.authorizations.find({ skuKey: phase7SkuKey(candidate.sku) });
      return {
        sku: candidate.sku,
        productId: candidate.productId,
        giniProductId: candidate.giniProductId,
        granted: false,
        persisted: Boolean(stored.ok && stored.docs.length && stored.docs[0].granted === false),
      };
    }),
    steps,
    stoppedAt,
    reason,
    notStarted: steps.filter((step) => step.status === "not_started").map((step) => step.sku),
  });
}
