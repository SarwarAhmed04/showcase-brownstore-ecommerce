/**
 * Disabled single-document batch coordinator for three frozen SKUs.
 *
 * Importing this module does not open a database and does not enable a
 * catalog update. The only database it can use is the Phase 9 disposable
 * replica set and the database gini_phase9_isolated. The coordinator is one
 * document in the collection coordinator. Progression is a chain of
 * conditional updates on that document: claim, request-sent, synthetic
 * outcome, separate confirmation, then cursor advance. No step sends a
 * catalog update, and a request-sent mark is not confirmation.
 *
 * There is no expiring lease. The fencing token is the monotonic version
 * plus an in-memory attempt id that dies with the process. A restarted
 * process cannot finish an open claim. Unknown acknowledgements seal the
 * in-memory harness and are not a reason to retry. A one-member replica set
 * is not production durability.
 *
 * Privileged raw writes can bypass coordinator invariants. This harness does
 * not prevent them. A shape-valid raw mutation is not automatically refused
 * on the next read. Detectable invalid shapes are refused. Database access
 * controls would be required before the document could be treated as
 * authoritative. The harness reads the document and then issues a separate
 * conditional update. That pair is not one transaction. SKU state lives in
 * the same document, so there is no cross-document transaction here.
 * Production execution stays disabled.
 */

import { Collection, Db, MongoClient } from "mongodb";
import {
  PHASE8_REQUIRED_WRITE_CONCERN,
  phase8ReplayRefusal,
  phase8SkuKey,
  SMALL_BATCH_PHASE8_CANDIDATES,
} from "./giniSmallBatchPhase8.js";
import {
  PHASE9_ALLOWED_HOST,
  PHASE9_REPLICA_SET_NAME,
  PHASE9_TEST_DATABASE,
  connectIsolatedClient,
  createPhase9Replica,
} from "./giniSmallBatchPhase9.js";

export const PHASE10_BATCH_ID = "small-batch-phase10";
export const PHASE10_COLLECTION_NAME = "coordinator";

export const PHASE10_CANNOT_PROVE = Object.freeze([
  "an operating-system crash of the database process during a write",
  "a network partition after the server commits and before the client reads the acknowledgement",
  "loss of the replica-set disk",
  "production durability; the database is disposable and local",
  "majority acknowledgement from a one-member replica set; that majority is only that member",
  "protection from a raw privileged database write",
]);

export const PHASE10_PROTOCOL =
  "One coordinator document holds the frozen order, cursor, version, and every SKU slot. Conditional updates are the only progression. A read followed by a later conditional update is not one transaction. There is no separate per-SKU document and no cross-document transaction. There is no lease expiry. Request-sent does not advance the cursor. A separate synthetic confirmation is required before advance. Unknown acknowledgements are not retried. A restarted process cannot finish an open claim. A one-member replica set is not production durability. Privileged raw writes can bypass coordinator invariants. This harness does not prevent them, and a shape-valid raw mutation is not automatically refused. Detectable invalid shapes are refused. Database access controls would be required before the document could be treated as authoritative. Production execution stays disabled.";

const MAJORITY = Object.freeze({
  w: PHASE8_REQUIRED_WRITE_CONCERN.w,
  j: PHASE8_REQUIRED_WRITE_CONCERN.j,
});

const SLOT_STATUS = new Set(["ready", "claim_started", "request_sent", "timed_out", "uncertain", "completed"]);

export function externalSendPermitted() {
  return false;
}

export function phase10Report(extra = {}) {
  const verified = extra.isolatedCoordinatorVerified === true;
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
    batchCoordinatorPresent: verified,
    isolatedCoordinatorVerified: verified,
    isolatedTestWrites: extra.isolatedTestWrites || 0,
    ambiguousTestWrites: extra.ambiguousTestWrites || 0,
    rawPrivilegedWritesEnforced: false,
    protocol: PHASE10_PROTOCOL,
    cannotProve: PHASE10_CANNOT_PROVE,
  };
}

function identityOf(candidate) {
  return {
    sku: candidate.sku,
    skuKey: phase8SkuKey(candidate.sku),
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
  };
}

export function phase10InitialDocument() {
  const order = SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => identityOf(candidate));
  return {
    _id: PHASE10_BATCH_ID,
    batchId: PHASE10_BATCH_ID,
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
      requestSent: false,
      sendCount: 0,
      reconcileReads: 0,
      outcome: null,
      outcomeCommit: null,
      confirmed: false,
    })),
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
    && slot.requestSent === false
    && slot.sendCount === 0
    && slot.reconcileReads === 0
    && slot.outcome == null
    && slot.outcomeCommit == null
    && slot.confirmed === false;
}

export function phase10ShapeViolation(doc) {
  if (!doc || doc.batchId !== PHASE10_BATCH_ID || doc.granted !== false) return "malformed_record";
  if (!Number.isInteger(doc.version) || doc.version < 0) return "malformed_record";
  if (!Number.isInteger(doc.cursor) || doc.cursor < 0 || doc.cursor > 3) return "malformed_record";
  if (typeof doc.sealed !== "boolean") return "malformed_record";
  if (!Array.isArray(doc.order) || doc.order.length !== 3) return "malformed_record";
  if (!Array.isArray(doc.slots) || doc.slots.length !== 3) return "malformed_record";
  const skuSeen = new Set();
  const productSeen = new Set();
  const giniSeen = new Set();
  for (const slot of doc.slots) {
    if (!slot || skuSeen.has(slot.sku) || productSeen.has(slot.productId) || giniSeen.has(slot.giniProductId)) {
      return "duplicate_identity";
    }
    skuSeen.add(slot.sku);
    productSeen.add(slot.productId);
    giniSeen.add(slot.giniProductId);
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
    if (slot.status === "ready" && !isReady(slot)) return "unsupported_state";
    if (slot.status === "claim_started") {
      if (typeof slot.claimAttemptId !== "string" || slot.requestSent || slot.confirmed || slot.outcome != null) {
        return "unsupported_state";
      }
    }
    if (slot.status === "request_sent") {
      if (!slot.requestSent || slot.confirmed) return "unsupported_state";
      if (slot.outcome != null && slot.outcome !== "success") return "unsupported_state";
    }
    if (slot.status === "timed_out" || slot.status === "uncertain") {
      if (!slot.requestSent || slot.confirmed || slot.outcomeCommit !== "committed") return "unsupported_state";
      if (slot.status === "timed_out" && slot.outcome !== "timeout") return "unsupported_state";
      if (slot.status === "uncertain" && slot.outcome !== "uncertain") return "unsupported_state";
      if (doc.sealed !== true) return "malformed_record";
    }
    if (slot.status === "completed") {
      if (!slot.confirmed || !slot.requestSent || slot.outcome !== "success" || slot.outcomeCommit !== "committed") {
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

function closed(reason, extra = {}) {
  return {
    ok: false,
    matchedCount: 0,
    reason,
    ...extra,
    granted: false,
    sendPermitted: false,
    durableClaim: false,
    productionDurable: false,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    enabled: false,
    isolatedMajorityAcknowledged: false,
  };
}

function passed(matchedCount) {
  return {
    ok: true,
    matchedCount,
    reason: "",
    granted: false,
    sendPermitted: false,
    durableClaim: false,
    productionDurable: false,
    executionReady: false,
    batchAuthorized: false,
    updateAuthorization: false,
    enabled: false,
    isolatedMajorityAcknowledged: true,
  };
}

function candidateIndex(sku) {
  return SMALL_BATCH_PHASE8_CANDIDATES.findIndex((candidate) => candidate.sku === sku);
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

function orderFilter() {
  const filter = { batchId: PHASE10_BATCH_ID, granted: false };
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

function expectedAddress(port) {
  return `${PHASE9_ALLOWED_HOST}:${port}`;
}

function assertCoordinatorClientSync(client, databaseName) {
  if (!(client instanceof MongoClient)) throw new Error("collection_rejected");
  if (databaseName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (client.options?.retryWrites !== false) throw new Error("retry_writes_rejected");
  const hosts = client.options?.hosts;
  if (!Array.isArray(hosts) || hosts.length !== 1) throw new Error("multiple_hosts_rejected");
  const host = hosts[0];
  if (!host || host.host !== PHASE9_ALLOWED_HOST) throw new Error("remote_uri_rejected");
  const port = host.port;
  if (port === 27017 || port === 27018) throw new Error("default_port_rejected");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("port_rejected");
  if (client.options.replicaSet !== PHASE9_REPLICA_SET_NAME) throw new Error("replica_set_required");
  if (client.options.dbName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (client.options.credentials || client.options.srvHost || client.options.directConnection === true || client.options.loadBalanced === true) {
    throw new Error("remote_uri_rejected");
  }
  const description = client.topology?.description;
  if (!description || typeof description.servers?.values !== "function") {
    throw new Error("replica_topology_rejected");
  }
  if (description.type === "Single") throw new Error("standalone_rejected");
  if (description.type !== "ReplicaSetWithPrimary" || description.setName !== PHASE9_REPLICA_SET_NAME) {
    throw new Error("replica_topology_rejected");
  }
  const servers = [...description.servers.values()];
  if (servers.length !== 1) throw new Error("replica_topology_rejected");
  const primary = servers[0];
  if (!primary || primary.address !== expectedAddress(port) || primary.type !== "RSPrimary") {
    throw new Error("replica_topology_rejected");
  }
  return expectedAddress(port);
}

async function assertCoordinatorHello(db, expected) {
  let hello;
  try {
    hello = await db.command({ hello: 1 });
  } catch {
    throw new Error("replica_topology_rejected");
  }
  const hosts = Array.isArray(hello?.hosts) ? hello.hosts.map((item) => String(item)) : [];
  if (!hello?.setName) throw new Error("standalone_rejected");
  if (hello.setName !== PHASE9_REPLICA_SET_NAME || hello.isWritablePrimary !== true) {
    throw new Error("replica_topology_rejected");
  }
  if (hosts.length !== 1 || hosts[0] !== expected || hello.me !== expected || hello.primary !== expected) {
    throw new Error("replica_topology_rejected");
  }
}

async function assertIsolatedCoordinator(collection) {
  if (!(collection instanceof Collection)) throw new Error("collection_rejected");
  if (collection.collectionName !== PHASE10_COLLECTION_NAME) throw new Error("collection_rejected");
  if (collection.dbName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (collection.namespace !== `${PHASE9_TEST_DATABASE}.${PHASE10_COLLECTION_NAME}`) {
    throw new Error("collection_rejected");
  }
  const db = collection.db;
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE || collection.client !== db.client) {
    throw new Error("test_database_required");
  }
  const expected = assertCoordinatorClientSync(db.client, db.databaseName);
  await assertCoordinatorHello(db, expected);
}

export function createPhase10Harness(collection) {
  if (!(collection instanceof Collection)) throw new Error("collection_rejected");
  if (collection.collectionName !== PHASE10_COLLECTION_NAME) throw new Error("collection_rejected");
  if (collection.dbName !== PHASE9_TEST_DATABASE || collection.namespace !== `${PHASE9_TEST_DATABASE}.${PHASE10_COLLECTION_NAME}`) {
    throw new Error(collection.dbName === PHASE9_TEST_DATABASE ? "collection_rejected" : "test_database_required");
  }
  const db = collection.db;
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE || collection.client !== db.client) {
    throw new Error("test_database_required");
  }
  assertCoordinatorClientSync(db.client, db.databaseName);
  const state = {
    isolatedTestWrites: 0,
    ambiguousTestWrites: 0,
    sealed: false,
    verified: false,
    localAttemptId: null,
  };

  function account(result) {
    if (result?.acknowledged === true && (result.matchedCount === 1 || result.insertedId || result.upsertedCount === 1)) {
      state.isolatedTestWrites += 1;
      return true;
    }
    return false;
  }

  async function readDoc() {
    return collection.findOne({ batchId: PHASE10_BATCH_ID }, { readConcern: { level: "majority" } });
  }

  async function readValid() {
    const doc = await readDoc();
    if (!doc) return { doc: null, reason: "batch_missing" };
    const reason = phase10ShapeViolation(doc);
    if (reason) {
      state.sealed = true;
      state.verified = false;
      return { doc, reason };
    }
    state.verified = true;
    return { doc, reason: "" };
  }

  async function missReason(attemptedVersion) {
    const again = await readDoc();
    if (!again) return "batch_missing";
    const violation = phase10ShapeViolation(again);
    if (violation) return violation;
    if (again.version !== attemptedVersion) return "stale_version";
    return "not_matched";
  }

  function report() {
    return phase10Report({
      isolatedCoordinatorVerified: state.verified === true,
      isolatedTestWrites: state.isolatedTestWrites,
      ambiguousTestWrites: state.ambiguousTestWrites,
    });
  }

  async function gate() {
    await assertIsolatedCoordinator(collection);
  }

  return {
    state,
    report,
    async openBatch() {
      await gate();
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      for (const candidate of SMALL_BATCH_PHASE8_CANDIDATES) {
        const replay = phase8ReplayRefusal(candidate);
        if (replay) return closed(replay);
      }
      const initial = phase10InitialDocument();
      if (phase10ShapeViolation(initial)) return closed("malformed_record");
      try {
        const result = await collection.insertOne(initial, { writeConcern: MAJORITY });
        if (!account(result)) {
          state.sealed = true;
          state.ambiguousTestWrites += 1;
          return closed("write_outcome_unknown", { ambiguous: true });
        }
      } catch (error) {
        if (error?.code === 11000) return closed("duplicate_batch");
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      const saved = await readValid();
      if (saved.reason) return closed(saved.reason);
      state.verified = true;
      return { ...passed(1), batchCoordinatorPresent: true };
    },
    async claimCurrent(sku, versionOverride) {
      await gate();
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const replay = phase8ReplayRefusal(sku);
      if (replay) return closed(replay);
      const loaded = await readValid();
      if (loaded.reason) return closed(loaded.reason);
      const index = candidateIndex(sku);
      if (index >= 0 && loaded.doc.slots[index]?.requestSent === true) return closed("request_already_sent");
      const position = positionRefusal(loaded.doc, index);
      if (position) return closed(position);
      const slot = loaded.doc.slots[index];
      if (slot.requestSent === true) return closed("request_already_sent");
      const staleOverride = Number.isInteger(versionOverride) && versionOverride !== loaded.doc.version;
      if (slot.claimAttemptId != null && !staleOverride) return closed("claim_outcome_unresolved");
      if (loaded.doc.sealed === true) return closed("batch_sealed");
      const attemptId = `fence-${Number.isInteger(versionOverride) ? versionOverride : loaded.doc.version}-${sku}`;
      const version = Number.isInteger(versionOverride) ? versionOverride : loaded.doc.version;
      let result;
      try {
        result = await collection.updateOne({
          ...orderFilter(),
          version,
          cursor: index,
          sealed: false,
          [`slots.${index}.status`]: "ready",
          [`slots.${index}.claimAttemptId`]: null,
          [`slots.${index}.requestSent`]: false,
          [`slots.${index}.sendCount`]: 0,
        }, {
          $set: {
            [`slots.${index}.status`]: "claim_started",
            [`slots.${index}.claimAttemptId`]: attemptId,
            version: version + 1,
          },
        }, { writeConcern: MAJORITY });
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.acknowledged !== true) {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.matchedCount !== 1) {
        if (staleOverride) return closed("stale_version");
        return closed(await missReason(version));
      }
      account(result);
      state.localAttemptId = attemptId;
      return passed(1);
    },
    async commitRequestSent(sku) {
      await gate();
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const loaded = await readValid();
      if (loaded.reason) return closed(loaded.reason);
      const index = candidateIndex(sku);
      const position = positionRefusal(loaded.doc, index);
      if (position) return closed(position);
      const slot = loaded.doc.slots[index];
      if (slot.requestSent === true) return closed("request_already_sent");
      if (slot.status !== "claim_started" || state.localAttemptId == null || state.localAttemptId !== slot.claimAttemptId) {
        return closed("claim_outcome_unresolved");
      }
      return commitSent(collection, state, account, loaded.doc, index, MAJORITY);
    },
    async commitUnsatisfiable(sku) {
      await gate();
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const loaded = await readValid();
      if (loaded.reason) return closed(loaded.reason);
      const index = candidateIndex(sku);
      const position = positionRefusal(loaded.doc, index);
      if (position) return closed(position);
      const slot = loaded.doc.slots[index];
      if (slot.requestSent === true) return closed("request_already_sent");
      if (slot.status !== "claim_started" || state.localAttemptId == null || state.localAttemptId !== slot.claimAttemptId) {
        return closed("claim_outcome_unresolved");
      }
      return commitSent(collection, state, account, loaded.doc, index, { w: 99, j: true, wtimeoutMS: 400 });
    },
    async recordOutcome(sku, outcome) {
      await gate();
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      if (outcome !== "success" && outcome !== "timeout" && outcome !== "uncertain") return closed("outcome_unspecified");
      const loaded = await readValid();
      if (loaded.reason) return closed(loaded.reason);
      const index = candidateIndex(sku);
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
        result = await collection.updateOne({
          ...orderFilter(),
          version: loaded.doc.version,
          cursor: index,
          sealed: false,
          [`slots.${index}.status`]: "request_sent",
          [`slots.${index}.requestSent`]: true,
          [`slots.${index}.sendCount`]: 1,
          [`slots.${index}.outcome`]: null,
          [`slots.${index}.outcomeCommit`]: null,
          [`slots.${index}.confirmed`]: false,
        }, { $set: changes }, { writeConcern: MAJORITY });
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.acknowledged !== true) {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.matchedCount !== 1) return closed(await missReason(loaded.doc.version));
      account(result);
      return passed(1);
    },
    async confirmSyntheticCompletion(sku) {
      await gate();
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const loaded = await readValid();
      if (loaded.reason) return closed(loaded.reason);
      const index = candidateIndex(sku);
      if (loaded.doc.sealed === true) return closed("batch_sealed");
      const position = positionRefusal(loaded.doc, index);
      if (position) return closed(position);
      const slot = loaded.doc.slots[index];
      if (slot.confirmed === true) return closed("already_confirmed");
      if (slot.outcome !== "success" || slot.outcomeCommit !== "committed" || slot.status !== "request_sent") {
        return closed("completion_unverified");
      }
      let result;
      try {
        result = await collection.updateOne({
          ...orderFilter(),
          version: loaded.doc.version,
          cursor: index,
          sealed: false,
          [`slots.${index}.status`]: "request_sent",
          [`slots.${index}.requestSent`]: true,
          [`slots.${index}.outcome`]: "success",
          [`slots.${index}.outcomeCommit`]: "committed",
          [`slots.${index}.confirmed`]: false,
        }, {
          $set: {
            [`slots.${index}.confirmed`]: true,
            [`slots.${index}.status`]: "completed",
            version: loaded.doc.version + 1,
          },
        }, { writeConcern: MAJORITY });
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.acknowledged !== true) {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.matchedCount !== 1) return closed(await missReason(loaded.doc.version));
      account(result);
      return passed(1);
    },
    async advance(sku) {
      await gate();
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const loaded = await readValid();
      if (loaded.reason) return closed(loaded.reason);
      const index = candidateIndex(sku);
      if (index < 0) return closed("foreign_identity");
      if (loaded.doc.sealed === true) return closed("batch_sealed");
      if (index < loaded.doc.cursor && loaded.doc.slots[index].confirmed === true) return closed("already_advanced");
      const position = positionRefusal(loaded.doc, index);
      if (position) return closed(position);
      const slot = loaded.doc.slots[index];
      if (slot.confirmed !== true || slot.status !== "completed" || slot.outcome !== "success") {
        return closed("completion_unverified");
      }
      let result;
      try {
        result = await collection.updateOne({
          ...orderFilter(),
          version: loaded.doc.version,
          cursor: index,
          sealed: false,
          [`slots.${index}.status`]: "completed",
          [`slots.${index}.confirmed`]: true,
          [`slots.${index}.outcome`]: "success",
          [`slots.${index}.outcomeCommit`]: "committed",
          [`slots.${index}.requestSent`]: true,
        }, {
          $set: { cursor: index + 1, version: loaded.doc.version + 1 },
        }, { writeConcern: MAJORITY });
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.acknowledged !== true) {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (result.matchedCount !== 1) return closed(await missReason(loaded.doc.version));
      account(result);
      if (index + 1 === 3) state.verified = true;
      return passed(1);
    },
    async reconcile(sku) {
      await gate();
      if (state.sealed) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "write_outcome_unknown", reads: 0 };
      const loaded = await readValid();
      if (loaded.reason) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: loaded.reason, reads: 0 };
      const index = candidateIndex(sku);
      const position = positionRefusal(loaded.doc, index);
      if (position) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: position, reads: 0 };
      const slot = loaded.doc.slots[index];
      if (slot.claimAttemptId != null && slot.requestSent !== true) {
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "claim_outcome_unresolved", reads: 0 };
      }
      if (slot.reconcileReads === 1) {
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "already_reconciled", reads: 1 };
      }
      let result;
      try {
        result = await collection.updateOne({
          ...orderFilter(),
          version: loaded.doc.version,
          [`slots.${index}.requestSent`]: true,
          [`slots.${index}.reconcileReads`]: 0,
        }, {
          $set: { [`slots.${index}.reconcileReads`]: 1, version: loaded.doc.version + 1 },
        }, { writeConcern: MAJORITY });
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "write_outcome_unknown", reads: 0 };
      }
      if (result.acknowledged !== true) {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "write_outcome_unknown", reads: 0 };
      }
      if (result.matchedCount !== 1) {
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "already_reconciled", reads: slot.reconcileReads || 1 };
      }
      account(result);
      return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "second_send_refused", reads: 1 };
    },
    async expireFence() {
      return closed("lease_expiry_rejected");
    },
    async rollbackSent() {
      return closed("request_already_sent");
    },
    async changeIdentity() {
      return closed("identity_conflict");
    },
  };
}

async function commitSent(collection, state, account, doc, index, concern) {
  const unsatisfiable = concern?.w === 99;
  try {
    const result = await collection.updateOne({
      ...orderFilter(),
      version: doc.version,
      cursor: index,
      sealed: false,
      [`slots.${index}.status`]: "claim_started",
      [`slots.${index}.claimAttemptId`]: state.localAttemptId,
      [`slots.${index}.requestSent`]: false,
      [`slots.${index}.sendCount`]: 0,
    }, {
      $set: {
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.sendCount`]: 1,
        [`slots.${index}.reconcileReads`]: 0,
        [`slots.${index}.status`]: "request_sent",
        version: doc.version + 1,
      },
    }, { writeConcern: concern });
    if (unsatisfiable) {
      state.sealed = true;
      state.ambiguousTestWrites += 1;
      state.localAttemptId = null;
      if (result?.acknowledged === true && result.matchedCount === 1) account(result);
      return closed("unsatisfiable_write_concern_was_acknowledged", { ambiguous: true });
    }
    if (result.acknowledged !== true) {
      state.sealed = true;
      state.ambiguousTestWrites += 1;
      state.localAttemptId = null;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
    if (result.matchedCount !== 1) return closed("claim_outcome_unresolved");
    account(result);
    state.localAttemptId = null;
    return passed(1);
  } catch {
    state.sealed = true;
    state.ambiguousTestWrites += 1;
    state.localAttemptId = null;
    return closed("write_outcome_unknown", { ambiguous: true });
  }
}

export async function preparePhase10Collection(db) {
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  const expected = assertCoordinatorClientSync(db.client, db.databaseName);
  await assertCoordinatorHello(db, expected);
  const existing = await db.listCollections({ name: PHASE10_COLLECTION_NAME }).toArray();
  if (existing.length === 0) {
    await db.createCollection(PHASE10_COLLECTION_NAME, {
      validator: {
        $jsonSchema: {
          bsonType: "object",
          required: ["batchId", "version", "cursor", "granted", "sealed", "order", "slots"],
          properties: {
            batchId: { enum: [PHASE10_BATCH_ID] },
            granted: { enum: [false] },
            cursor: { minimum: 0, maximum: 3 },
            sealed: { bsonType: "bool" },
            slots: {
              bsonType: "array",
              minItems: 3,
              maxItems: 3,
              items: {
                bsonType: "object",
                required: ["sku", "skuKey", "productId", "giniProductId", "status", "requestSent", "sendCount", "reconcileReads", "confirmed"],
                properties: {
                  status: { enum: ["ready", "claim_started", "request_sent", "timed_out", "uncertain", "completed"] },
                  sendCount: { minimum: 0, maximum: 1 },
                  reconcileReads: { minimum: 0, maximum: 1 },
                  confirmed: { bsonType: "bool" },
                  requestSent: { bsonType: "bool" },
                },
              },
            },
          },
        },
      },
      validationAction: "error",
    });
  }
  const coordinator = db.collection(PHASE10_COLLECTION_NAME);
  if (coordinator.collectionName !== PHASE10_COLLECTION_NAME || coordinator.namespace !== `${PHASE9_TEST_DATABASE}.${PHASE10_COLLECTION_NAME}`) {
    throw new Error("collection_rejected");
  }
  await coordinator.createIndex({ batchId: 1 }, { unique: true, name: "batchId_unique" });
  return coordinator;
}

export { connectIsolatedClient, createPhase9Replica };
