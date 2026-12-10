/**
 * Disabled end-to-end batch orchestrator for three frozen historical SKUs.
 *
 * Importing this module does not open a database, register a worker, or
 * contact GINI. The only adapters it will drive are the fake persistence
 * and fake transport created below. Both stay disconnected. There is no
 * grant function. Per-SKU authorization, batch authorization, and update
 * authorization stay false, so executePhase11Batch refuses every execution
 * attempt before any adapter operation.
 *
 * The historical prices and quantities are pilot snapshots. They are not
 * fresh local verification and they are not a live GINI read. Synthetic
 * fixtures are mock labels for tests. A scripted fake outcome is not an
 * independent production verification.
 *
 * Coordinator progression is a chain of separate conditional updates:
 * claim, pre-dispatch intent, one-shot dispatch marker, mock observation,
 * outcome, synthetic confirmation, then cursor advance. A read and a later
 * write are not one transaction. The dispatch marker lives in the shared
 * fake document. It moves from 0 to 1 once and is never cleared. A mock
 * transport call is appended only after that compare-and-set is proven.
 * An unknown acknowledgement is not permission to dispatch, and a new
 * harness must not send. If the marker is stored and the process stops
 * before the call, there is no automatic resend. That is at-most-once,
 * not exactly-once. Reconciliation is one shot and does not reopen
 * dispatch. Production execution stays disabled.
 */

import {
  phase8ReplayRefusal,
  phase8SkuKey,
  SMALL_BATCH_PHASE8_CANDIDATES,
} from "./giniSmallBatchPhase8.js";

const FAKE_BRAND = Symbol("phase11-fake");

export const PHASE11_BATCH_ID = "small-batch-phase11";
export const PHASE11_SYNTHETIC_LABEL = "synthetic-verification-fixture";

export const PHASE11_RECOVERY_PROTOCOL =
  "Phase 11 is a disabled fake-adapter model of the batch coordinator. A coordinator read and a later per-SKU write are not one transaction. Future integration needs one transaction that binds the irreversible request-sent mark to the send decision, or a recovery rule that treats an unknown mark as possibly sent. This module does not provide that transaction. Dispatch eligibility is a monotonic one-shot marker in the shared fake document, not an in-memory call log. An unknown acknowledgement is not permission to dispatch and is not retried. A persisted marker without a following transmission is not resent. This model is at-most-once, not exactly-once. Reconciliation is one shot and does not reopen dispatch. A restarted process cannot finish an open claim and cannot confirm a completion it did not observe. A later SKU advances only after an independently verified committed success. Synthetic confirmation is not a live verification. Historical snapshots are not fresh verification. The body is price-only. There is no grant. Fake acknowledgements are not production durability. Production execution stays disabled.";

export const PHASE11_CANNOT_PROVE = Object.freeze([
  "cross-process atomicity of a coordinator read followed by a separate SKU write",
  "that a fake transport result is a GINI response",
  "production durability from an in-memory acknowledgement",
  "a real database crash during a write",
  "a network partition after a real server commit",
  "protection from a privileged write outside this harness",
]);

export const PHASE11_BLOCKERS = Object.freeze([
  "phase11_disabled",
  "per_sku_grant_not_issued",
  "batch_authorization_absent",
  "update_authorization_absent",
  "fresh_local_reread_required",
  "fresh_live_reread_required",
  "production_persistence_not_connected",
  "live_executor_absent",
  "fake_transport_is_not_a_gini_call",
  "read_and_write_are_not_one_transaction",
]);

const SLOT_STATUS = new Set(["ready", "claim_started", "request_sent", "timed_out", "uncertain", "completed"]);
const SCOPE_KEYS = Object.freeze(["method", "url", "headers", "body", "owner", "ownership"]);

export function externalSendPermitted() {
  return false;
}

export function phase11Report(extra = {}) {
  const mockTransportCalls = Number.isInteger(extra.mockTransportCalls) && extra.mockTransportCalls > 0
    ? extra.mockTransportCalls
    : 0;
  const mockPersistenceWrites = Number.isInteger(extra.mockPersistenceWrites) && extra.mockPersistenceWrites > 0
    ? extra.mockPersistenceWrites
    : 0;
  return {
    readOnly: true,
    writesIssued: 0,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    productionPersistenceConnected: false,
    enabled: false,
    executorConnected: false,
    sendPermitted: false,
    durableClaim: false,
    productionDurable: false,
    batchCoordinatorPresent: false,
    syntheticConfirmationIsLiveVerification: false,
    mockTransportCalls,
    mockPersistenceWrites,
    protocol: PHASE11_RECOVERY_PROTOCOL,
    cannotProve: PHASE11_CANNOT_PROVE,
    blockers: [...PHASE11_BLOCKERS],
  };
}

export function executePhase11Batch(input = {}) {
  void input;
  return {
    ...phase11Report(),
    ok: false,
    reason: "authorization_denied",
    stoppedAt: SMALL_BATCH_PHASE8_CANDIDATES[0].sku,
    notOneTransaction: true,
    authorizations: SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => ({
      sku: candidate.sku,
      productId: candidate.productId,
      giniProductId: candidate.giniProductId,
      granted: false,
      batchAuthorized: false,
      updateAuthorization: false,
      freshLocalVerified: false,
      freshLiveVerified: false,
    })),
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function pathValue(doc, path) {
  return String(path).split(".").reduce((current, key) => (current == null ? undefined : current[key]), doc);
}

function matches(doc, filter) {
  return Object.entries(filter).every(([key, value]) => pathValue(doc, key) === value);
}

function applySet(doc, changes) {
  const next = clone(doc);
  for (const [key, value] of Object.entries(changes)) {
    if (key.includes("__proto__") || key.includes("constructor") || key.includes("prototype")) {
      throw new Error("path_rejected");
    }
    const parts = key.split(".");
    let cursor = next;
    for (let index = 0; index < parts.length - 1; index += 1) cursor = cursor[parts[index]];
    cursor[parts[parts.length - 1]] = value;
  }
  return next;
}

function candidateIndex(sku) {
  const key = phase8SkuKey(sku);
  return SMALL_BATCH_PHASE8_CANDIDATES.findIndex((candidate) => phase8SkuKey(candidate.sku) === key);
}

function identityOf(candidate) {
  return {
    sku: candidate.sku,
    skuKey: phase8SkuKey(candidate.sku),
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
  };
}

function sameIdentity(row, candidate) {
  const identity = identityOf(candidate);
  return Boolean(row)
    && row.sku === identity.sku
    && row.skuKey === identity.skuKey
    && row.productId === identity.productId
    && row.giniProductId === identity.giniProductId;
}

function isReady(slot) {
  return slot.status === "ready"
    && slot.claimAttemptId == null
    && slot.jobId == null
    && slot.dispatchIntent === 0
    && slot.dispatchGeneration === 0
    && slot.requestSent === false
    && slot.sendCount === 0
    && slot.reconcileReads === 0
    && slot.outcome == null
    && slot.outcomeCommit == null
    && slot.confirmed === false;
}

export function phase11InitialDocument() {
  const order = SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => identityOf(candidate));
  return {
    batchId: PHASE11_BATCH_ID,
    version: 0,
    cursor: 0,
    granted: false,
    sealed: false,
    sealReason: null,
    order,
    slots: order.map((identity) => ({
      ...identity,
      status: "ready",
      claimAttemptId: null,
      jobId: null,
      dispatchIntent: 0,
      dispatchGeneration: 0,
      requestSent: false,
      sendCount: 0,
      reconcileReads: 0,
      outcome: null,
      outcomeCommit: null,
      confirmed: false,
    })),
  };
}

export function phase11ShapeViolation(doc) {
  if (!doc || doc.batchId !== PHASE11_BATCH_ID || doc.granted !== false) return "malformed_record";
  if (!Number.isInteger(doc.version) || doc.version < 0) return "malformed_record";
  if (!Number.isInteger(doc.cursor) || doc.cursor < 0 || doc.cursor > 3) return "malformed_record";
  if (typeof doc.sealed !== "boolean") return "malformed_record";
  if (!Array.isArray(doc.order) || doc.order.length !== 3 || !Array.isArray(doc.slots) || doc.slots.length !== 3) {
    return "malformed_record";
  }
  const seen = { sku: new Set(), product: new Set(), gini: new Set() };
  for (const slot of doc.slots) {
    if (!slot || seen.sku.has(slot.sku) || seen.product.has(slot.productId) || seen.gini.has(slot.giniProductId)) {
      return "duplicate_identity";
    }
    seen.sku.add(slot.sku);
    seen.product.add(slot.productId);
    seen.gini.add(slot.giniProductId);
  }
  for (let index = 0; index < 3; index += 1) {
    const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
    const slot = doc.slots[index];
    if (!sameIdentity(doc.order[index], candidate) || !sameIdentity(slot, candidate)) return "identity_conflict";
    if (!SLOT_STATUS.has(slot.status)) return "unsupported_state";
    if (slot.requestSent !== true && slot.requestSent !== false) return "malformed_record";
    if (slot.confirmed !== true && slot.confirmed !== false) return "malformed_record";
    if (slot.sendCount !== 0 && slot.sendCount !== 1) return "malformed_record";
    if (slot.reconcileReads !== 0 && slot.reconcileReads !== 1) return "malformed_record";
    if (slot.sendCount !== (slot.requestSent === true ? 1 : 0)) return "malformed_record";
    if ((slot.outcome == null) !== (slot.outcomeCommit == null)) return "partial_outcome";
    if (slot.outcome != null && slot.outcomeCommit !== "committed") return "partial_outcome";
    if (slot.jobId != null && typeof slot.jobId !== "string") return "malformed_record";
    if (slot.dispatchIntent !== 0 && slot.dispatchIntent !== 1) return "malformed_record";
    if (slot.dispatchGeneration !== 0 && slot.dispatchGeneration !== 1) return "malformed_record";
    if (slot.dispatchGeneration > slot.dispatchIntent) return "conflicting_dispatch";
    if ((slot.requestSent === true || slot.sendCount === 1) && slot.dispatchGeneration !== 1) return "conflicting_dispatch";
    if (slot.dispatchGeneration === 1 && (slot.requestSent !== true || slot.sendCount !== 1 || slot.dispatchIntent !== 1)) {
      return "conflicting_dispatch";
    }
    if (slot.status === "ready" && !isReady(slot)) return "unsupported_state";
    if (slot.status === "claim_started") {
      if (typeof slot.claimAttemptId !== "string" || typeof slot.jobId !== "string" || slot.requestSent || slot.confirmed || slot.outcome != null) {
        return "unsupported_state";
      }
      if (slot.dispatchGeneration !== 0) return "conflicting_dispatch";
    }
    if (slot.status === "request_sent") {
      if (!slot.requestSent || slot.confirmed || typeof slot.jobId !== "string" || slot.dispatchGeneration !== 1) return "unsupported_state";
      if (slot.outcome != null && slot.outcome !== "success") return "unsupported_state";
    }
    if (slot.status === "timed_out" || slot.status === "uncertain") {
      if (!slot.requestSent || slot.confirmed || slot.outcomeCommit !== "committed" || slot.dispatchGeneration !== 1) return "unsupported_state";
      if (slot.status === "timed_out" && slot.outcome !== "timeout") return "unsupported_state";
      if (slot.status === "uncertain" && slot.outcome !== "uncertain") return "unsupported_state";
      if (doc.sealed !== true) return "malformed_record";
    }
    if (slot.status === "completed") {
    if (!slot.confirmed || !slot.requestSent || slot.dispatchGeneration !== 1 || slot.outcome !== "success" || slot.outcomeCommit !== "committed") {
      return "unsupported_state";
    }
    }
    if (slot.confirmed === true && slot.status !== "completed") return "unsupported_state";
    if (slot.reconcileReads === 1 && slot.requestSent !== true) return "unsupported_state";
  }
  for (let index = 0; index < doc.cursor; index += 1) {
    if (doc.slots[index].status !== "completed" || doc.slots[index].confirmed !== true) return "malformed_record";
  }
  if (doc.cursor === 3) {
    for (const slot of doc.slots) {
      if (slot.status !== "completed" || slot.confirmed !== true) return "malformed_record";
    }
  } else {
    for (let index = doc.cursor + 1; index < 3; index += 1) {
      if (!isReady(doc.slots[index])) return "malformed_record";
    }
  }
  return "";
}

export function validatePhase11Fixture(fixture) {
  const replay = phase8ReplayRefusal(fixture || "");
  if (replay) return replay;
  if (!fixture || fixture.mock !== true || fixture.label !== PHASE11_SYNTHETIC_LABEL || fixture.freshLocalRead !== true || fixture.freshLiveRead !== true || fixture.live === true) {
    return "freshness_missing";
  }
  const index = candidateIndex(fixture.sku);
  if (index < 0) return "foreign_identity";
  const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
  if (fixture.sku !== candidate.sku || fixture.productId !== candidate.productId || String(fixture.giniProductId) !== String(candidate.giniProductId)) {
    return "identity_mismatch";
  }
  if (fixture.plannedPrice !== candidate.plannedPrice) return "price_snapshot_mismatch";
  if (fixture.quantity !== undefined && fixture.quantity !== candidate.quantity) return "quantity_change_rejected";
  if (fixture.categoryId !== undefined && String(fixture.categoryId) !== String(candidate.categoryId)) return "scope_rejected";
  if (fixture.subcategoryId !== undefined && String(fixture.subcategoryId) !== String(candidate.subcategoryId)) return "scope_rejected";
  for (const key of SCOPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(fixture, key)) return "scope_rejected";
  }
  return "";
}

export function phase11SyntheticFixture(sku, overrides = {}) {
  const index = candidateIndex(sku);
  if (index < 0) return null;
  const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
  return {
    mock: true,
    label: PHASE11_SYNTHETIC_LABEL,
    freshLocalRead: true,
    freshLiveRead: true,
    live: false,
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    plannedPrice: candidate.plannedPrice,
    quantity: candidate.quantity,
    ...overrides,
  };
}

function closed(reason, extra = {}) {
  return {
    ok: false,
    matchedCount: 0,
    reason,
    notOneTransaction: true,
    ...extra,
    granted: false,
    sendPermitted: false,
    durableClaim: false,
    productionDurable: false,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    enabled: false,
    executorConnected: false,
    productionPersistenceConnected: false,
    batchCoordinatorPresent: false,
  };
}

function passed(matchedCount, extra = {}) {
  return {
    ok: true,
    matchedCount,
    reason: "",
    notOneTransaction: true,
    ...extra,
    granted: false,
    sendPermitted: false,
    durableClaim: false,
    productionDurable: false,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    enabled: false,
    executorConnected: false,
    productionPersistenceConnected: false,
    batchCoordinatorPresent: false,
  };
}

function orderFilter() {
  const filter = { batchId: PHASE11_BATCH_ID, granted: false };
  for (let index = 0; index < 3; index += 1) {
    const identity = identityOf(SMALL_BATCH_PHASE8_CANDIDATES[index]);
    filter[`order.${index}.sku`] = identity.sku;
    filter[`order.${index}.productId`] = identity.productId;
    filter[`order.${index}.giniProductId`] = identity.giniProductId;
    filter[`slots.${index}.sku`] = identity.sku;
    filter[`slots.${index}.skuKey`] = identity.skuKey;
    filter[`slots.${index}.productId`] = identity.productId;
    filter[`slots.${index}.giniProductId`] = identity.giniProductId;
  }
  return filter;
}

function positionRefusal(doc, index) {
  if (index < 0) return "foreign_identity";
  for (let cursor = 0; cursor < index; cursor += 1) {
    const slot = doc.slots[cursor];
    if (slot.confirmed === true && slot.status === "completed") continue;
    if (isReady(slot)) return "sku_order_violation";
    return "earlier_sku_unresolved";
  }
  if (index !== doc.cursor) return "sku_order_violation";
  return "";
}

function assertFake(adapter, brand, code) {
  if (!adapter || adapter[FAKE_BRAND] !== brand || adapter.connected !== false || adapter.production !== false) {
    throw new Error(code);
  }
  if (adapter.client || adapter.db || adapter.collection || adapter.url) throw new Error(code);
}

export function createPhase11FakePersistence() {
  let document = null;
  let mockWrites = 0;
  let ambiguousWrites = 0;
  let fault = "";
  let failRead = false;
  const jobs = new Set();
  function dispatchDecreased(before, changes) {
    if (!before?.slots) return false;
    return before.slots.some((slot, index) => {
      const intent = changes[`slots.${index}.dispatchIntent`];
      const generation = changes[`slots.${index}.dispatchGeneration`];
      return (intent != null && intent < slot.dispatchIntent) || (generation != null && generation < slot.dispatchGeneration);
    });
  }
  function read() {
    if (failRead) {
      failRead = false;
      return { ok: false, reason: "read_incomplete", doc: null };
    }
    return { ok: true, reason: "", doc: document ? clone(document) : null };
  }
  function compareAndSet(filter, changes) {
    const mode = fault;
    fault = "";
    if (mode === "throw") throw new Error("write_failed");
    if (!document || !matches(document, filter) || dispatchDecreased(document, changes)) {
      return { acknowledged: true, matchedCount: 0 };
    }
    document = applySet(document, changes);
    mockWrites += 1;
    if (mode === "ambiguous") {
      ambiguousWrites += 1;
      return { acknowledged: "unknown", matchedCount: 1 };
    }
    return { acknowledged: true, matchedCount: 1 };
  }
  const persistence = {
    kind: "phase11-fake-persistence",
    connected: false,
    production: false,
    read,
    compareAndSet,
    hasJob(jobId) {
      return jobs.has(jobId);
    },
    rememberJob(jobId) {
      jobs.add(jobId);
    },
    insertInitial(doc) {
      if (document) return { acknowledged: true, matchedCount: 0, reason: "duplicate_batch" };
      document = clone(doc);
      mockWrites += 1;
      return { acknowledged: true, matchedCount: 1, reason: "" };
    },
    armAmbiguousWrite() {
      fault = "ambiguous";
    },
    armFailedWrite() {
      fault = "throw";
    },
    armIncompleteRead() {
      failRead = true;
    },
    installStoredDocument(doc) {
      if (document?.slots && doc?.slots) {
        for (let index = 0; index < document.slots.length; index += 1) {
          const previous = document.slots[index];
          const next = doc.slots[index];
          if (!next || next.dispatchGeneration < previous.dispatchGeneration || next.dispatchIntent < previous.dispatchIntent) {
            return { ok: false, reason: "dispatch_irreversible" };
          }
          if (previous.dispatchGeneration >= 1 && next.requestSent !== true) return { ok: false, reason: "dispatch_irreversible" };
        }
      }
      document = clone(doc);
      return { ok: true, reason: "" };
    },
    stats() {
      return { mockWrites, ambiguousWrites };
    },
  };
  Object.defineProperty(persistence, FAKE_BRAND, { value: "persistence" });
  return persistence;
}

export function createPhase11FakeTransport() {
  const calls = [];
  const script = [];
  const transport = {
    kind: "phase11-fake-transport",
    connected: false,
    production: false,
    live: false,
    calls,
    script,
  };
  Object.defineProperty(transport, FAKE_BRAND, { value: "transport" });
  return transport;
}

export function createPhase11Harness(persistence, transport) {
  assertFake(persistence, "persistence", "persistence_rejected");
  assertFake(transport, "transport", "transport_rejected");
  const read = persistence.read;
  const compareAndSet = persistence.compareAndSet;
  const insertInitial = persistence.insertInitial;
  const hasJob = persistence.hasJob;
  const rememberJob = persistence.rememberJob;
  const armAmbiguousWrite = persistence.armAmbiguousWrite;
  const armFailedWrite = persistence.armFailedWrite;
  const armIncompleteRead = persistence.armIncompleteRead;
  const stats = persistence.stats;
  const calls = transport.calls;
  const script = transport.script;
  const state = {
    sealed: false,
    localAttemptId: null,
    observed: new Map(),
  };

  function flagsStillFake() {
    return persistence.connected === false
      && persistence.production === false
      && transport.connected === false
      && transport.production === false
      && transport.live !== true
      && transport.calls === calls
      && transport.script === script;
  }

  function report() {
    const counts = stats();
    return phase11Report({
      mockTransportCalls: calls.length,
      mockPersistenceWrites: counts.mockWrites,
    });
  }

  async function readValid() {
    await Promise.resolve();
    if (!flagsStillFake()) return { doc: null, reason: "persistence_rejected" };
    const loaded = read();
    if (!loaded.ok) {
      state.sealed = true;
      return { doc: null, reason: loaded.reason || "read_incomplete" };
    }
    if (!loaded.doc) return { doc: null, reason: "batch_missing" };
    const reason = phase11ShapeViolation(loaded.doc);
    if (reason) {
      state.sealed = true;
      return { doc: loaded.doc, reason };
    }
    return { doc: loaded.doc, reason: "" };
  }

  function precheck(fixture) {
    const reason = validatePhase11Fixture(fixture);
    return reason ? closed(reason) : null;
  }

  async function missReason(version) {
    const again = await readValid();
    if (!again.doc) return again.reason || "batch_missing";
    if (again.reason) return again.reason;
    if (again.doc.version !== version) return "stale_version";
    return "not_matched";
  }

  async function openBatch() {
    if (!flagsStillFake()) return closed("persistence_rejected");
    if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
    for (const candidate of SMALL_BATCH_PHASE8_CANDIDATES) {
      const replay = phase8ReplayRefusal(candidate);
      if (replay) return closed(replay);
    }
    const initial = phase11InitialDocument();
    if (phase11ShapeViolation(initial)) return closed("malformed_record");
    const inserted = insertInitial(initial);
    if (inserted.reason === "duplicate_batch") return closed("duplicate_batch");
    if (inserted.acknowledged !== true || inserted.matchedCount !== 1) {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    const saved = await readValid();
    if (saved.reason) return closed(saved.reason);
    return passed(1);
  }

  async function claimCurrent(sku, versionOverride, jobOverride) {
    if (!flagsStillFake()) return closed("persistence_rejected");
    if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
    const replay = phase8ReplayRefusal(sku);
    if (replay) return closed(replay);
    const loaded = await readValid();
    if (loaded.reason) return closed(loaded.reason);
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    if (loaded.doc.slots[index]?.requestSent === true) return closed("request_already_sent");
    const position = positionRefusal(loaded.doc, index);
    if (position) return closed(position);
    for (let earlier = 0; earlier < index; earlier += 1) {
      if (state.observed.get(loaded.doc.slots[earlier].sku) !== "success") return closed("completion_unverified");
    }
    const slot = loaded.doc.slots[index];
    const staleOverride = Number.isInteger(versionOverride) && versionOverride !== loaded.doc.version;
    const jobId = typeof jobOverride === "string" && jobOverride ? jobOverride : `phase11-${slot.sku}-${loaded.doc.version}`;
    if (jobId.includes("://") || jobId.includes(" ")) return closed("job_rejected");
    if (!staleOverride && slot.jobId && slot.jobId !== jobId) return closed("duplicate_job");
    if (!staleOverride && hasJob(jobId) && slot.jobId !== jobId) return closed("duplicate_job");
    if (slot.claimAttemptId != null && !staleOverride) return closed("claim_outcome_unresolved");
    if (loaded.doc.sealed === true) return closed("batch_sealed");
    const version = staleOverride ? versionOverride : loaded.doc.version;
    await Promise.resolve();
    let result;
    try {
      result = compareAndSet({
        ...orderFilter(),
        version,
        cursor: index,
        sealed: false,
        [`slots.${index}.status`]: "ready",
        [`slots.${index}.claimAttemptId`]: null,
        [`slots.${index}.jobId`]: null,
        [`slots.${index}.dispatchIntent`]: 0,
        [`slots.${index}.dispatchGeneration`]: 0,
        [`slots.${index}.requestSent`]: false,
        [`slots.${index}.sendCount`]: 0,
      }, {
        [`slots.${index}.status`]: "claim_started",
        [`slots.${index}.claimAttemptId`]: `fence-${version}-${slot.sku}`,
        [`slots.${index}.jobId`]: jobId,
        version: version + 1,
      });
    } catch {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.acknowledged !== true) {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.matchedCount !== 1) {
      if (staleOverride) return closed("stale_version");
      return closed(await missReason(version));
    }
    rememberJob(jobId);
    state.localAttemptId = `fence-${version}-${slot.sku}`;
    return passed(1);
  }

  async function commitRequestSent(sku) {
    if (!flagsStillFake()) return closed("persistence_rejected");
    const loaded = await readValid();
    if (loaded.reason) return closed(loaded.reason);
    const index = candidateIndex(sku);
    const position = positionRefusal(loaded.doc, index);
    if (position) return closed(position);
    const slot = loaded.doc.slots[index];
    if (slot.dispatchGeneration > 0 || slot.requestSent === true) return closed("request_already_sent");
    if (slot.dispatchIntent > 0) return closed("dispatch_not_proven");
    if (slot.status !== "claim_started" || state.localAttemptId == null || state.localAttemptId !== slot.claimAttemptId) {
      return closed("claim_outcome_unresolved");
    }
    let result;
    try {
      result = compareAndSet({
        ...orderFilter(),
        version: loaded.doc.version,
        cursor: index,
        sealed: false,
        [`slots.${index}.status`]: "claim_started",
        [`slots.${index}.claimAttemptId`]: state.localAttemptId,
        [`slots.${index}.jobId`]: slot.jobId,
        [`slots.${index}.dispatchIntent`]: 0,
        [`slots.${index}.dispatchGeneration`]: 0,
        [`slots.${index}.requestSent`]: false,
        [`slots.${index}.sendCount`]: 0,
      }, {
        [`slots.${index}.dispatchIntent`]: 1,
        version: loaded.doc.version + 1,
      });
    } catch {
      state.localAttemptId = null;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.acknowledged !== true) {
      state.localAttemptId = null;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.matchedCount !== 1) return closed(await missReason(loaded.doc.version));
    return passed(1);
  }

  async function persistDispatchMarker(sku) {
    if (!flagsStillFake()) return closed("persistence_rejected");
    const loaded = await readValid();
    if (loaded.reason) return closed(loaded.reason);
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    const position = positionRefusal(loaded.doc, index);
    if (position) return closed(position);
    const slot = loaded.doc.slots[index];
    const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
    if (slot.sku !== candidate.sku || slot.productId !== candidate.productId || String(slot.giniProductId) !== String(candidate.giniProductId)) {
      return closed("identity_conflict");
    }
    if (slot.dispatchGeneration > 0 || slot.requestSent === true || slot.sendCount > 0) return closed("request_already_sent");
    if (slot.dispatchIntent !== 1 || slot.status !== "claim_started" || typeof slot.jobId !== "string" || state.localAttemptId == null || state.localAttemptId !== slot.claimAttemptId) {
      return closed("dispatch_not_proven");
    }
    await Promise.resolve();
    let result;
    try {
      result = compareAndSet({
        ...orderFilter(),
        version: loaded.doc.version,
        cursor: index,
        sealed: false,
        [`slots.${index}.sku`]: candidate.sku,
        [`slots.${index}.productId`]: candidate.productId,
        [`slots.${index}.giniProductId`]: candidate.giniProductId,
        [`slots.${index}.status`]: "claim_started",
        [`slots.${index}.claimAttemptId`]: state.localAttemptId,
        [`slots.${index}.jobId`]: slot.jobId,
        [`slots.${index}.dispatchIntent`]: 1,
        [`slots.${index}.dispatchGeneration`]: 0,
        [`slots.${index}.requestSent`]: false,
        [`slots.${index}.sendCount`]: 0,
      }, {
        [`slots.${index}.dispatchGeneration`]: 1,
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.sendCount`]: 1,
        [`slots.${index}.status`]: "request_sent",
        version: loaded.doc.version + 1,
      });
    } catch {
      state.localAttemptId = null;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.acknowledged !== true) {
      state.localAttemptId = null;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.matchedCount !== 1) {
      state.localAttemptId = null;
      return closed("request_already_sent");
    }
    return passed(1, { jobId: slot.jobId });
  }

  async function noteMockTransport(sku, overrides) {
    if (overrides != null) return closed("dispatch_bypass_rejected");
    const marked = await persistDispatchMarker(sku);
    if (!marked.ok) return marked;
    if (!flagsStillFake() || transport.calls !== calls) return closed("transport_rejected");
    const scripted = script.length ? script.shift() : "unknown";
    const mockOutcome = scripted === "timeout" || scripted === "success" ? scripted : "uncertain";
    const candidate = SMALL_BATCH_PHASE8_CANDIDATES[candidateIndex(sku)];
    calls.push(Object.freeze({
      mock: true,
      network: false,
      sku: candidate.sku,
      jobId: marked.jobId,
      body: Object.freeze({ price: candidate.plannedPrice }),
    }));
    state.observed.set(candidate.sku, mockOutcome);
    state.localAttemptId = null;
    return passed(0, { mockOutcome });
  }

  async function recordOutcome(sku, outcome) {
    if (!flagsStillFake()) return closed("persistence_rejected");
    if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
    if (outcome !== "success" && outcome !== "timeout" && outcome !== "uncertain") return closed("outcome_unspecified");
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    if (state.observed.get(SMALL_BATCH_PHASE8_CANDIDATES[index].sku) !== outcome) return closed("transport_not_observed");
    const loaded = await readValid();
    if (loaded.reason) return closed(loaded.reason);
    const position = positionRefusal(loaded.doc, index);
    if (position) return closed(position);
    const slot = loaded.doc.slots[index];
    if (slot.requestSent !== true || slot.sendCount !== 1) return closed("claim_outcome_unresolved");
    if (slot.outcome != null) return closed("outcome_already_recorded");
    const changes = {
      [`slots.${index}.outcome`]: outcome,
      [`slots.${index}.outcomeCommit`]: "committed",
      version: loaded.doc.version + 1,
    };
    if (outcome === "timeout") {
      changes[`slots.${index}.status`] = "timed_out";
      changes.sealed = true;
      changes.sealReason = "earlier_sku_timeout";
    } else if (outcome === "uncertain") {
      changes[`slots.${index}.status`] = "uncertain";
      changes.sealed = true;
      changes.sealReason = "earlier_sku_uncertain";
    }
    let result;
    try {
      result = compareAndSet({
        ...orderFilter(),
        version: loaded.doc.version,
        cursor: index,
        sealed: false,
        [`slots.${index}.status`]: "request_sent",
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.sendCount`]: 1,
        [`slots.${index}.dispatchIntent`]: 1,
        [`slots.${index}.dispatchGeneration`]: 1,
        [`slots.${index}.outcome`]: null,
        [`slots.${index}.outcomeCommit`]: null,
        [`slots.${index}.confirmed`]: false,
      }, changes);
    } catch {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.acknowledged !== true) {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.matchedCount !== 1) return closed(await missReason(loaded.doc.version));
    return passed(1, { mockOutcome: outcome, stopBatch: outcome !== "success" });
  }

  async function confirmSyntheticCompletion(sku) {
    if (!flagsStillFake()) return closed("persistence_rejected");
    if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
    const loaded = await readValid();
    if (loaded.reason) return closed(loaded.reason);
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    if (loaded.doc.sealed === true) return closed("batch_sealed");
    if (state.observed.get(loaded.doc.slots[index].sku) !== "success") return closed("transport_not_observed");
    const position = positionRefusal(loaded.doc, index);
    if (position) return closed(position);
    const slot = loaded.doc.slots[index];
    if (slot.confirmed === true) return closed("already_confirmed");
    if (slot.outcome !== "success" || slot.outcomeCommit !== "committed" || slot.status !== "request_sent") {
      return closed("completion_unverified");
    }
    let result;
    try {
      result = compareAndSet({
        ...orderFilter(),
        version: loaded.doc.version,
        cursor: index,
        sealed: false,
        [`slots.${index}.status`]: "request_sent",
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.dispatchGeneration`]: 1,
        [`slots.${index}.outcome`]: "success",
        [`slots.${index}.outcomeCommit`]: "committed",
        [`slots.${index}.confirmed`]: false,
      }, {
        [`slots.${index}.confirmed`]: true,
        [`slots.${index}.status`]: "completed",
        version: loaded.doc.version + 1,
      });
    } catch {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.acknowledged !== true) {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.matchedCount !== 1) return closed(await missReason(loaded.doc.version));
    return passed(1, { syntheticConfirmationIsLiveVerification: false });
  }

  async function advance(sku) {
    if (!flagsStillFake()) return closed("persistence_rejected");
    if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
    const loaded = await readValid();
    if (loaded.reason) return closed(loaded.reason);
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    if (loaded.doc.sealed === true) return closed("batch_sealed");
    if (state.observed.get(loaded.doc.slots[index].sku) !== "success") return closed("transport_not_observed");
    if (index < loaded.doc.cursor && loaded.doc.slots[index].confirmed === true) return closed("already_advanced");
    const position = positionRefusal(loaded.doc, index);
    if (position) return closed(position);
    const slot = loaded.doc.slots[index];
    if (slot.confirmed !== true || slot.status !== "completed" || slot.outcome !== "success" || slot.outcomeCommit !== "committed") {
      return closed("completion_unverified");
    }
    let result;
    try {
      result = compareAndSet({
        ...orderFilter(),
        version: loaded.doc.version,
        cursor: index,
        sealed: false,
        [`slots.${index}.status`]: "completed",
        [`slots.${index}.confirmed`]: true,
        [`slots.${index}.outcome`]: "success",
        [`slots.${index}.outcomeCommit`]: "committed",
        [`slots.${index}.requestSent`]: true,
      }, { cursor: index + 1, version: loaded.doc.version + 1 });
    } catch {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.acknowledged !== true) {
      state.sealed = true;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.matchedCount !== 1) return closed(await missReason(loaded.doc.version));
    return passed(1);
  }

  async function reconcile(sku) {
    if (!flagsStillFake()) return { ...closed("persistence_rejected"), secondSendRefused: true, reads: 0 };
    if (state.sealed) return { ...closed("write_outcome_unknown", { ambiguous: true }), secondSendRefused: true, reads: 0 };
    const loaded = await readValid();
    if (loaded.reason) return { ...closed(loaded.reason), secondSendRefused: true, reads: 0 };
    const index = candidateIndex(sku);
    const position = positionRefusal(loaded.doc, index);
    if (position) return { ...closed(position), secondSendRefused: true, reads: 0 };
    const slot = loaded.doc.slots[index];
    if (slot.claimAttemptId != null && slot.requestSent !== true) {
      return { ...closed("claim_outcome_unresolved"), secondSendRefused: true, reads: 0 };
    }
    if (slot.reconcileReads === 1) return { ...closed("already_reconciled"), secondSendRefused: true, reads: 1 };
    let result;
    try {
      result = compareAndSet({
        ...orderFilter(),
        version: loaded.doc.version,
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.dispatchGeneration`]: 1,
        [`slots.${index}.reconcileReads`]: 0,
      }, {
        [`slots.${index}.reconcileReads`]: 1,
        version: loaded.doc.version + 1,
      });
    } catch {
      state.sealed = true;
      return { ...closed("write_outcome_unknown", { ambiguous: true }), secondSendRefused: true, reads: 0 };
    }
    if (result.acknowledged !== true) {
      state.sealed = true;
      return { ...closed("write_outcome_unknown", { ambiguous: true }), secondSendRefused: true, reads: 0 };
    }
    if (result.matchedCount !== 1) return { ...closed("already_reconciled"), secondSendRefused: true, reads: slot.reconcileReads || 1 };
    return { ...closed("second_send_refused"), secondSendRefused: true, reads: 1 };
  }

  async function runSyntheticAttempt(sku, fixture) {
    const refused = precheck(fixture);
    if (refused) return refused;
    const claimed = await claimCurrent(sku);
    if (!claimed.ok) return claimed;
    const committed = await commitRequestSent(sku);
    if (!committed.ok) return committed;
    const noted = await noteMockTransport(sku);
    if (!noted.ok) return noted;
    return recordOutcome(sku, noted.mockOutcome);
  }

  async function crashBeforeSend(sku, fixture) {
    const refused = precheck(fixture);
    if (refused) return refused;
    const claimed = await claimCurrent(sku);
    if (!claimed.ok) return claimed;
    return closed("crashed_before_send");
  }

  async function crashAfterPossibleSend(sku, fixture) {
    const refused = precheck(fixture);
    if (refused) return refused;
    const claimed = await claimCurrent(sku);
    if (!claimed.ok) return claimed;
    const intent = await commitRequestSent(sku);
    if (!intent.ok) return intent;
    armAmbiguousWrite();
    return persistDispatchMarker(sku);
  }

  async function crashAfterDispatchMarker(sku, fixture) {
    const refused = precheck(fixture);
    if (refused) return refused;
    const claimed = await claimCurrent(sku);
    if (!claimed.ok) return claimed;
    const intent = await commitRequestSent(sku);
    if (!intent.ok) return intent;
    const marked = await persistDispatchMarker(sku);
    if (!marked.ok) return marked;
    state.localAttemptId = null;
    return closed("crashed_after_dispatch_marker");
  }

  async function recoveryHold(sku) {
    const loaded = await readValid();
    if (loaded.reason || !loaded.doc) return closed(loaded.reason || "read_incomplete");
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    const slot = loaded.doc.slots[index];
    try {
      const result = compareAndSet({
        version: loaded.doc.version,
        [`slots.${index}.dispatchIntent`]: slot.dispatchIntent,
        [`slots.${index}.dispatchGeneration`]: slot.dispatchGeneration,
      }, {
        recoveryHold: "refused",
        version: loaded.doc.version + 1,
      });
      if (result.acknowledged !== true || result.matchedCount !== 1) return closed("recovery_hold_failed");
    } catch {
      return closed("recovery_hold_failed");
    }
    return closed("recovery_hold_rejected");
  }

  async function document() {
    const loaded = await readValid();
    return loaded.doc;
  }

  return {
    report,
    execute: executePhase11Batch,
    openBatch,
    claimCurrent,
    commitRequestSent,
    noteMockTransport,
    recordOutcome,
    confirmSyntheticCompletion,
    advance,
    reconcile,
    runSyntheticAttempt,
    crashBeforeSend,
    crashAfterPossibleSend,
    crashAfterDispatchMarker,
    recoveryHold,
    rollbackDispatch() {
      return closed("dispatch_irreversible");
    },
    armIncompleteRead,
    armFailedWrite,
    changeIdentity() {
      return closed("identity_conflict");
    },
    document,
  };
}
