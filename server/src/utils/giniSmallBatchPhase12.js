/**
 * Disabled integration adapter for a batch coordinator and per-SKU claims.
 *
 * Importing this module does not open a database, grant an authorization,
 * or contact GINI. The only database it will use is the disposable
 * loopback replica set. A caller must already have passed that isolation
 * check. Collection creation and every later mutation re-check the client
 * and the live topology first.
 *
 * The coordinator document and the SKU document are updated in one
 * transaction. A read taken before that transaction is not an execution
 * fence. The dispatch fence is written in its own transaction and becomes
 * irreversible when that commit is acknowledged. A synthetic observation
 * is recorded only after that acknowledgement, and only in the process
 * that saw it. An unknown commit is not retried and is not permission to
 * dispatch. A restarted process cannot finish the claim or send again.
 * That is at-most-once on a disposable one-member replica set. It is not
 * exactly-once delivery and it is not production durability.
 *
 * Historical prices are not fresh verification. Privileged raw writes can
 * still bypass this adapter unless database access controls forbid them.
 * Production execution stays disabled.
 */

import { Collection, Db, MongoClient } from "mongodb";
import {
  phase8ReplayRefusal,
  phase8SkuKey,
  SMALL_BATCH_PHASE8_CANDIDATES,
} from "./giniSmallBatchPhase8.js";
import {
  PHASE9_ALLOWED_HOST,
  PHASE9_REPLICA_SET_NAME,
  PHASE9_TEST_DATABASE,
} from "./giniSmallBatchPhase9.js";

export const PHASE12_BATCH_ID = "small-batch-phase12";
export const PHASE12_COORDINATOR_COLLECTION = "phase12_coordinator";
export const PHASE12_SKU_COLLECTION = "phase12_sku_claims";
export const PHASE12_AUDIT_COLLECTION = "phase12_audit";
export const PHASE12_SYNTHETIC_LABEL = "phase12-synthetic-verification-fixture";

export const PHASE12_RECOVERY_PROTOCOL =
  "The coordinator and the SKU document move in one transaction. A coordinator pre-read is not an atomic execution fence. The dispatch fence is a monotonic generation stored before any synthetic observation. An unknown transaction acknowledgement is not retried and is not permission to dispatch. Reconciliation is one shot and does not reopen dispatch. A restarted process cannot finish an open claim. A later SKU starts only after the previous SKU has an independently verified committed success. This is at-most-once, not exactly-once. Historical snapshots are not fresh verification. One-member majority is not production durability. Raw writes can bypass this adapter without database access controls. There is no grant. Production execution stays disabled.";

export const PHASE12_ACCESS_CONTROL = Object.freeze([
  "the database role must deny raw updates that bypass the adapter",
  "the application role must not receive a production connection string",
  "a consistent privileged rewrite is not prevented by this adapter",
  "audit rows are evidence, not a substitute for the dispatch fence",
]);

export const PHASE12_CANNOT_PROVE = Object.freeze([
  "an operating-system crash during commit",
  "a network partition after the server commits",
  "production durability from one replica-set member",
  "that a synthetic observation is a GINI response",
  "protection from a privileged raw write",
]);

const SCOPE_KEYS = Object.freeze(["method", "url", "headers", "body", "owner", "ownership"]);
const BYPASS_KEYS = Object.freeze(["force", "productId", "giniProductId", "batchId", "dispatchGeneration", "resetDispatch", "allowResend"]);

class Phase12Abort extends Error {
  constructor(reason) {
    super(reason);
    this.name = "Phase12Abort";
  }
}

export function externalSendPermitted() {
  return false;
}

export function phase12Report(extra = {}) {
  const isolatedTestWrites = Number.isInteger(extra.isolatedTestWrites) && extra.isolatedTestWrites > 0
    ? extra.isolatedTestWrites
    : 0;
  const syntheticObservations = Number.isInteger(extra.syntheticObservations) && extra.syntheticObservations > 0
    ? extra.syntheticObservations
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
    isolatedTestWrites,
    syntheticObservations,
    oneMemberMajorityIsProductionDurability: false,
    protocol: PHASE12_RECOVERY_PROTOCOL,
    accessControl: PHASE12_ACCESS_CONTROL,
    cannotProve: PHASE12_CANNOT_PROVE,
  };
}

export function executePhase12Batch(input = {}) {
  void input;
  return {
    ...phase12Report(),
    ok: false,
    reason: "authorization_denied",
    stoppedAt: SMALL_BATCH_PHASE8_CANDIDATES[0].sku,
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
    transactional: true,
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
    && String(row.giniProductId) === String(identity.giniProductId);
}

function slotShell(candidate) {
  return {
    ...identityOf(candidate),
    status: "ready",
    claimAttemptId: null,
    dispatchIntent: 0,
    dispatchGeneration: 0,
    dispatchConsumed: false,
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
    outcome: null,
    outcomeCommit: null,
    confirmed: false,
  };
}

export function phase12InitialCoordinator() {
  const slots = SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => slotShell(candidate));
  return {
    _id: PHASE12_BATCH_ID,
    batchId: PHASE12_BATCH_ID,
    version: 0,
    cursor: 0,
    granted: false,
    sealed: false,
    sealReason: null,
    order: SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => identityOf(candidate)),
    slots,
  };
}

export function phase12InitialSku(candidate) {
  return {
    _id: phase8SkuKey(candidate.sku),
    batchId: PHASE12_BATCH_ID,
    version: 0,
    coordinatorVersion: 0,
    granted: false,
    ...slotShell(candidate),
  };
}

function dispatchConflict(slot) {
  if (!slot) return "malformed_record";
  if (slot.dispatchIntent !== 0 && slot.dispatchIntent !== 1) return "malformed_record";
  if (slot.dispatchGeneration !== 0 && slot.dispatchGeneration !== 1) return "malformed_record";
  if (slot.dispatchConsumed !== true && slot.dispatchConsumed !== false) return "malformed_record";
  if (slot.dispatchGeneration > slot.dispatchIntent) return "conflicting_dispatch";
  if (slot.dispatchConsumed === true && slot.dispatchGeneration !== 1) return "conflicting_dispatch";
  if ((slot.requestSent === true || slot.sendCount === 1) && slot.dispatchGeneration !== 1) return "conflicting_dispatch";
  if (slot.dispatchGeneration === 1 && (slot.requestSent !== true || slot.dispatchConsumed !== true || slot.dispatchIntent !== 1)) {
    return "conflicting_dispatch";
  }
  if ((slot.outcome == null) !== (slot.outcomeCommit == null)) return "partial_outcome";
  if (slot.outcome != null && slot.outcomeCommit !== "committed") return "partial_outcome";
  return "";
}

export function phase12ShapeViolation(coordinator, skus) {
  if (!coordinator || coordinator.batchId !== PHASE12_BATCH_ID || coordinator.granted !== false) return "malformed_record";
  if (!Number.isInteger(coordinator.version) || coordinator.version < 0) return "malformed_record";
  if (!Number.isInteger(coordinator.cursor) || coordinator.cursor < 0 || coordinator.cursor > 3) return "malformed_record";
  if (coordinator.sealed !== true && coordinator.sealed !== false) return "malformed_record";
  if (!Array.isArray(coordinator.slots) || coordinator.slots.length !== 3) return "malformed_record";
  if (!Array.isArray(skus) || skus.length !== 3) return "malformed_record";
  let syncedVersion = 0;
  for (let index = 0; index < 3; index += 1) {
    const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
    const slot = coordinator.slots[index];
    const sku = skus.find((item) => item?.skuKey === phase8SkuKey(candidate.sku));
    if (!sameIdentity(coordinator.order?.[index], candidate) || !sameIdentity(slot, candidate) || !sameIdentity(sku, candidate)) {
      return "identity_conflict";
    }
    if (sku.batchId !== PHASE12_BATCH_ID || sku.granted !== false) return "conflicting_state";
    if (!Number.isInteger(sku.version) || !Number.isInteger(sku.coordinatorVersion) || sku.version < 0 || sku.coordinatorVersion < 0) {
      return "malformed_record";
    }
    if (sku.version !== sku.coordinatorVersion || sku.coordinatorVersion > coordinator.version) return "conflicting_state";
    if (sku.coordinatorVersion > syncedVersion) syncedVersion = sku.coordinatorVersion;
    const slotConflict = dispatchConflict(slot);
    if (slotConflict) return slotConflict;
    const skuConflict = dispatchConflict(sku);
    if (skuConflict) return skuConflict;
    if (slot.status !== sku.status || slot.dispatchGeneration !== sku.dispatchGeneration || slot.requestSent !== sku.requestSent) {
      return "conflicting_state";
    }
    if (slot.confirmed !== sku.confirmed || slot.outcome !== sku.outcome || slot.outcomeCommit !== sku.outcomeCommit) {
      return "conflicting_state";
    }
  }
  if (syncedVersion !== coordinator.version) return "conflicting_state";
  for (let index = 0; index < coordinator.cursor; index += 1) {
    if (coordinator.slots[index].status !== "completed" || coordinator.slots[index].confirmed !== true) return "malformed_record";
  }
  return "";
}

export function validatePhase12Fixture(fixture) {
  const replay = phase8ReplayRefusal(fixture || "");
  if (replay) return replay;
  if (!fixture || fixture.mock !== true || fixture.label !== PHASE12_SYNTHETIC_LABEL || fixture.freshLocalRead !== true || fixture.freshLiveRead !== true || fixture.live === true) {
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
  for (const key of ["force", "dispatchGeneration", "resetDispatch", "allowResend", "batchId"]) {
    if (Object.prototype.hasOwnProperty.call(fixture, key)) return "dispatch_bypass_rejected";
  }
  for (const key of SCOPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(fixture, key)) return "scope_rejected";
  }
  return "";
}

export function phase12SyntheticFixture(sku, overrides = {}) {
  const index = candidateIndex(sku);
  if (index < 0) return null;
  const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
  return {
    mock: true,
    label: PHASE12_SYNTHETIC_LABEL,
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

function bypassReason(options) {
  if (options == null) return "";
  if (typeof options !== "object") return "dispatch_bypass_rejected";
  for (const key of BYPASS_KEYS) {
    if (Object.prototype.hasOwnProperty.call(options, key)) return "dispatch_bypass_rejected";
  }
  return "";
}

function expectedAddress(port) {
  return `${PHASE9_ALLOWED_HOST}:${port}`;
}

function assertClientSync(client, databaseName) {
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
  if (!description || typeof description.servers?.values !== "function") throw new Error("replica_topology_rejected");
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
  return port;
}

async function assertHello(db, port) {
  let hello;
  try {
    hello = await db.command({ hello: 1 });
  } catch {
    throw new Error("replica_topology_rejected");
  }
  const expected = expectedAddress(port);
  const hosts = Array.isArray(hello?.hosts) ? hello.hosts.map((item) => String(item)) : [];
  if (!hello?.setName) throw new Error("standalone_rejected");
  if (hello.setName !== PHASE9_REPLICA_SET_NAME || hello.isWritablePrimary !== true) throw new Error("replica_topology_rejected");
  if (hosts.length !== 1 || hosts[0] !== expected || hello.me !== expected || hello.primary !== expected) {
    throw new Error("replica_topology_rejected");
  }
}

function assertHandle(collection, name) {
  if (!(collection instanceof Collection)) throw new Error("collection_rejected");
  if (collection.collectionName !== name) throw new Error("collection_rejected");
  if (collection.dbName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (collection.namespace !== `${PHASE9_TEST_DATABASE}.${name}`) throw new Error("collection_rejected");
  if (!(collection.db instanceof Db) || collection.client !== collection.db.client) throw new Error("test_database_required");
}

async function ensureCollection(db, name, validator) {
  const existing = await db.listCollections({ name }).toArray();
  if (existing.length === 0) {
    await db.createCollection(name, validator ? { validator, validationAction: "error" } : undefined);
  }
  const collection = db.collection(name);
  assertHandle(collection, name);
  return collection;
}

export async function preparePhase12Collections(db) {
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  const port = assertClientSync(db.client, db.databaseName);
  await assertHello(db, port);
  const granted = { enum: [false] };
  const coordinator = await ensureCollection(db, PHASE12_COORDINATOR_COLLECTION, {
    $jsonSchema: {
      bsonType: "object",
      required: ["batchId", "version", "cursor", "granted", "sealed", "slots"],
      properties: {
        batchId: { enum: [PHASE12_BATCH_ID] },
        granted,
        sealed: { bsonType: "bool" },
      },
    },
  });
  const skus = await ensureCollection(db, PHASE12_SKU_COLLECTION, {
    $jsonSchema: {
      bsonType: "object",
      required: ["batchId", "sku", "skuKey", "productId", "giniProductId", "granted", "status"],
      properties: {
        batchId: { enum: [PHASE12_BATCH_ID] },
        granted,
      },
    },
  });
  const audit = await ensureCollection(db, PHASE12_AUDIT_COLLECTION);
  await coordinator.createIndex({ batchId: 1 }, { unique: true, name: "phase12_batch_unique" });
  await skus.createIndex({ sku: 1 }, { unique: true, name: "phase12_sku_unique" });
  await skus.createIndex({ skuKey: 1 }, { unique: true, name: "phase12_skuKey_unique" });
  await skus.createIndex({ productId: 1 }, { unique: true, name: "phase12_product_unique" });
  await skus.createIndex({ giniProductId: 1 }, { unique: true, name: "phase12_gini_unique" });
  await skus.createIndex({ jobId: 1 }, { unique: true, sparse: true, name: "phase12_job_sparse_unique" });
  return { coordinator, skus, audit };
}

function isConflict(error) {
  return error?.code === 112 || error?.codeName === "WriteConflict" || error?.hasErrorLabel?.("TransientTransactionError") === true;
}

function isUnknownCommit(error) {
  return error?.hasErrorLabel?.("UnknownTransactionCommitResult") === true;
}

export async function createPhase12Adapter(db) {
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  const port = assertClientSync(db.client, db.databaseName);
  await assertHello(db, port);
  const coordinator = db.collection(PHASE12_COORDINATOR_COLLECTION);
  const skus = db.collection(PHASE12_SKU_COLLECTION);
  const audit = db.collection(PHASE12_AUDIT_COLLECTION);
  assertHandle(coordinator, PHASE12_COORDINATOR_COLLECTION);
  assertHandle(skus, PHASE12_SKU_COLLECTION);
  assertHandle(audit, PHASE12_AUDIT_COLLECTION);
  const client = db.client;
  const calls = [];
  const state = {
    localAttemptId: null,
    isolatedTestWrites: 0,
    ambiguousTestWrites: 0,
    fenceProven: new Set(),
    noted: new Set(),
    observed: new Map(),
  };

  async function gate() {
    const currentPort = assertClientSync(client, db.databaseName);
    await assertHello(db, currentPort);
    if (db.databaseName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  }

  function report() {
    return phase12Report({
      isolatedTestWrites: state.isolatedTestWrites,
      syntheticObservations: calls.length,
    });
  }

  async function readState(session) {
    const options = session ? { session } : { readConcern: { level: "majority" } };
    const batch = await coordinator.findOne({ batchId: PHASE12_BATCH_ID }, options);
    const docs = await skus.find({ batchId: PHASE12_BATCH_ID }, options).sort({ sku: 1 }).toArray();
    return { batch, docs };
  }

  async function inspected() {
    await gate();
    const loaded = await readState();
    if (!loaded.batch) return { reason: "batch_missing", ...loaded };
    const ordered = SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => loaded.docs.find((item) => item.sku === candidate.sku));
    if (ordered.some((item) => !item)) return { reason: "malformed_record", batch: loaded.batch, docs: ordered };
    const reason = phase12ShapeViolation(loaded.batch, ordered);
    return { reason, batch: loaded.batch, docs: ordered };
  }

  async function transact(work, { hideAck = false } = {}) {
    await gate();
    const session = client.startSession();
    let committed = false;
    let committing = false;
    try {
      session.startTransaction({
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority", j: true },
      });
      const value = await work(session);
      committing = true;
      await session.commitTransaction();
      committed = true;
      if (hideAck) {
        state.ambiguousTestWrites += 1;
        return { status: "unknown", value };
      }
      state.isolatedTestWrites += 1;
      return { status: "committed", value };
    } catch (error) {
      if (!committed && session.inTransaction()) await session.abortTransaction().catch(() => {});
      if (!committing && error instanceof Phase12Abort) return { status: "aborted", reason: error.message };
      if (committing || isUnknownCommit(error)) {
        state.ambiguousTestWrites += 1;
        return { status: "unknown" };
      }
      if (isConflict(error)) return { status: "conflict", reason: "claim_conflict" };
      if (error?.code === 11000) return { status: "aborted", reason: "duplicate_key" };
      return { status: "aborted", reason: "write_outcome_unknown" };
    } finally {
      await session.endSession().catch(() => {});
    }
  }

  function resultFrom(outcome, extra = {}) {
    if (outcome.status === "committed") return passed(1, extra);
    if (outcome.status === "unknown") return closed("write_outcome_unknown", { ambiguous: true, ...extra });
    if (outcome.status === "conflict") return closed(outcome.reason || "claim_conflict", extra);
    return closed(outcome.reason || "write_outcome_unknown", extra);
  }

  function earlierReason(batch, index) {
    for (let cursor = 0; cursor < index; cursor += 1) {
      const slot = batch.slots[cursor];
      if (slot.confirmed === true && slot.status === "completed") continue;
      if (slot.status === "ready" && slot.dispatchGeneration === 0 && slot.requestSent === false) return "sku_order_violation";
      return "earlier_sku_unresolved";
    }
    if (batch.cursor !== index) return "sku_order_violation";
    return "";
  }

  async function positionOrThrow(session, index) {
    const loaded = await readState(session);
    if (!loaded.batch || loaded.docs.length !== 3) throw new Phase12Abort("malformed_record");
    const ordered = SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => loaded.docs.find((item) => item.sku === candidate.sku));
    const violation = phase12ShapeViolation(loaded.batch, ordered);
    if (violation) throw new Phase12Abort(violation);
    if (index < 0) throw new Phase12Abort("foreign_identity");
    const blocked = earlierReason(loaded.batch, index);
    if (blocked) throw new Phase12Abort(blocked);
    return { batch: loaded.batch, sku: ordered[index], ordered };
  }

  async function writePair(session, index, batchFilter, skuFilter, batchSet, skuSet, action) {
    const batchResult = await coordinator.updateOne(batchFilter, { $set: batchSet }, { session });
    if (batchResult.matchedCount !== 1) throw new Phase12Abort("claim_conflict");
    const skuResult = await skus.updateOne(skuFilter, { $set: skuSet }, { session });
    if (skuResult.matchedCount !== 1) throw new Phase12Abort("claim_conflict");
    await audit.insertOne({
      batchId: PHASE12_BATCH_ID,
      sku: SMALL_BATCH_PHASE8_CANDIDATES[index].sku,
      action,
      version: batchSet.version,
    }, { session });
  }

  async function openBatch() {
    const outcome = await transact(async (session) => {
      const existing = await coordinator.findOne({ batchId: PHASE12_BATCH_ID }, { session });
      if (existing) throw new Phase12Abort("duplicate_batch");
      for (const candidate of SMALL_BATCH_PHASE8_CANDIDATES) {
        const replay = phase8ReplayRefusal(candidate);
        if (replay) throw new Phase12Abort(replay);
      }
      await coordinator.insertOne(phase12InitialCoordinator(), { session });
      await skus.insertMany(SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => phase12InitialSku(candidate)), { session });
      await audit.insertOne({ batchId: PHASE12_BATCH_ID, sku: "", action: "open", version: 0 }, { session });
    });
    if (outcome.status === "aborted" && outcome.reason === "duplicate_key") return closed("duplicate_batch");
    return resultFrom(outcome);
  }

  async function claimCurrent(sku, options = {}) {
    const bypass = bypassReason(options);
    if (bypass) return closed(bypass);
    const replay = phase8ReplayRefusal(sku);
    if (replay) return closed(replay);
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    const outcome = await transact(async (session) => {
      const loaded = await positionOrThrow(session, index);
      const slot = loaded.batch.slots[index];
      const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
      if (slot.requestSent === true || slot.dispatchGeneration > 0) throw new Phase12Abort("request_already_sent");
      if (slot.status !== "ready" || loaded.sku.status !== "ready") {
        const requested = typeof options.jobId === "string" ? options.jobId : "";
        if (slot.jobId && requested && slot.jobId !== requested) throw new Phase12Abort("duplicate_job");
        throw new Phase12Abort("claim_outcome_unresolved");
      }
      const jobId = typeof options.jobId === "string" && options.jobId ? options.jobId : `phase12-${candidate.sku}-${loaded.batch.version}`;
      if (jobId.includes("://") || jobId.includes(" ")) throw new Phase12Abort("job_rejected");
      const attemptId = `fence-${loaded.batch.version}-${candidate.sku}`;
      const nextVersion = loaded.batch.version + 1;
      const identity = {
        [`slots.${index}.sku`]: candidate.sku,
        [`slots.${index}.productId`]: candidate.productId,
        [`slots.${index}.giniProductId`]: candidate.giniProductId,
      };
      if (options.abortAfterCoordinator === true) {
        const started = await coordinator.updateOne({
          batchId: PHASE12_BATCH_ID,
          version: loaded.batch.version,
          ...identity,
          [`slots.${index}.status`]: "ready",
        }, {
          $set: {
            version: nextVersion,
            [`slots.${index}.status`]: "claim_started",
            [`slots.${index}.claimAttemptId`]: attemptId,
            [`slots.${index}.jobId`]: jobId,
          },
        }, { session });
        if (started.matchedCount !== 1) throw new Phase12Abort("claim_conflict");
        throw new Phase12Abort("aborted_before_sku_write");
      }
      await writePair(session, index, {
        batchId: PHASE12_BATCH_ID,
        version: loaded.batch.version,
        cursor: index,
        granted: false,
        sealed: false,
        ...identity,
        [`slots.${index}.status`]: "ready",
        [`slots.${index}.dispatchIntent`]: 0,
        [`slots.${index}.dispatchGeneration`]: 0,
        [`slots.${index}.dispatchConsumed`]: false,
        [`slots.${index}.requestSent`]: false,
      }, {
        batchId: PHASE12_BATCH_ID,
        skuKey: candidate.sku && phase8SkuKey(candidate.sku),
        version: loaded.sku.version,
        coordinatorVersion: loaded.sku.coordinatorVersion,
        status: "ready",
        dispatchIntent: 0,
        dispatchGeneration: 0,
        dispatchConsumed: false,
        requestSent: false,
        granted: false,
        sku: candidate.sku,
        productId: candidate.productId,
        giniProductId: candidate.giniProductId,
      }, {
        version: nextVersion,
        [`slots.${index}.status`]: "claim_started",
        [`slots.${index}.claimAttemptId`]: attemptId,
        [`slots.${index}.jobId`]: jobId,
      }, {
        version: nextVersion,
        coordinatorVersion: nextVersion,
        status: "claim_started",
        claimAttemptId: attemptId,
        jobId,
      }, "claim");
      return { attemptId, jobId };
    });
    if (outcome.status === "committed") {
      state.localAttemptId = outcome.value.attemptId;
      return passed(1);
    }
    state.localAttemptId = null;
    return resultFrom(outcome);
  }

  async function commitDispatchIntent(sku) {
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    const outcome = await transact(async (session) => {
      const loaded = await positionOrThrow(session, index);
      const slot = loaded.batch.slots[index];
      if (slot.dispatchGeneration > 0 || slot.requestSent === true) throw new Phase12Abort("request_already_sent");
      if (slot.dispatchIntent > 0) throw new Phase12Abort("dispatch_not_proven");
      if (slot.status !== "claim_started" || state.localAttemptId == null || slot.claimAttemptId !== state.localAttemptId || loaded.sku.claimAttemptId !== state.localAttemptId) {
        throw new Phase12Abort("dispatch_not_proven");
      }
      const nextVersion = loaded.batch.version + 1;
      await writePair(session, index, {
        batchId: PHASE12_BATCH_ID,
        version: loaded.batch.version,
        [`slots.${index}.status`]: "claim_started",
        [`slots.${index}.claimAttemptId`]: state.localAttemptId,
        [`slots.${index}.dispatchIntent`]: 0,
        [`slots.${index}.dispatchGeneration`]: 0,
        [`slots.${index}.jobId`]: slot.jobId,
      }, {
        skuKey: loaded.sku.skuKey,
        version: loaded.sku.version,
        coordinatorVersion: loaded.sku.coordinatorVersion,
        status: "claim_started",
        claimAttemptId: state.localAttemptId,
        dispatchIntent: 0,
        dispatchGeneration: 0,
        jobId: slot.jobId,
      }, {
        version: nextVersion,
        [`slots.${index}.dispatchIntent`]: 1,
      }, {
        version: nextVersion,
        coordinatorVersion: nextVersion,
        dispatchIntent: 1,
      }, "intent");
    });
    if (outcome.status !== "committed") state.localAttemptId = null;
    return resultFrom(outcome);
  }

  async function commitDispatchFence(sku, { hideAck = false } = {}) {
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    const outcome = await transact(async (session) => {
      const loaded = await positionOrThrow(session, index);
      const slot = loaded.batch.slots[index];
      const candidate = SMALL_BATCH_PHASE8_CANDIDATES[index];
      if (slot.dispatchGeneration > 0 || slot.requestSent === true || slot.dispatchConsumed === true) {
        throw new Phase12Abort("request_already_sent");
      }
      if (slot.dispatchIntent !== 1 || slot.status !== "claim_started" || state.localAttemptId == null || slot.claimAttemptId !== state.localAttemptId) {
        throw new Phase12Abort("dispatch_not_proven");
      }
      if (slot.sku !== candidate.sku || slot.productId !== candidate.productId || String(slot.giniProductId) !== String(candidate.giniProductId) || slot.jobId !== loaded.sku.jobId) {
        throw new Phase12Abort("identity_conflict");
      }
      const nextVersion = loaded.batch.version + 1;
      await writePair(session, index, {
        batchId: PHASE12_BATCH_ID,
        version: loaded.batch.version,
        [`slots.${index}.sku`]: candidate.sku,
        [`slots.${index}.productId`]: candidate.productId,
        [`slots.${index}.giniProductId`]: candidate.giniProductId,
        [`slots.${index}.status`]: "claim_started",
        [`slots.${index}.claimAttemptId`]: state.localAttemptId,
        [`slots.${index}.jobId`]: slot.jobId,
        [`slots.${index}.dispatchIntent`]: 1,
        [`slots.${index}.dispatchGeneration`]: 0,
        [`slots.${index}.dispatchConsumed`]: false,
        [`slots.${index}.requestSent`]: false,
        [`slots.${index}.sendCount`]: 0,
      }, {
        skuKey: loaded.sku.skuKey,
        sku: candidate.sku,
        productId: candidate.productId,
        giniProductId: candidate.giniProductId,
        version: loaded.sku.version,
        coordinatorVersion: loaded.sku.coordinatorVersion,
        status: "claim_started",
        claimAttemptId: state.localAttemptId,
        jobId: slot.jobId,
        dispatchIntent: 1,
        dispatchGeneration: 0,
        dispatchConsumed: false,
        requestSent: false,
        sendCount: 0,
      }, {
        version: nextVersion,
        [`slots.${index}.dispatchGeneration`]: 1,
        [`slots.${index}.dispatchConsumed`]: true,
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.sendCount`]: 1,
        [`slots.${index}.status`]: "request_sent",
      }, {
        version: nextVersion,
        coordinatorVersion: nextVersion,
        dispatchGeneration: 1,
        dispatchConsumed: true,
        requestSent: true,
        sendCount: 1,
        status: "request_sent",
      }, "fence");
    }, { hideAck });
    if (outcome.status === "committed") state.fenceProven.add(SMALL_BATCH_PHASE8_CANDIDATES[index].sku);
    else state.localAttemptId = null;
    return resultFrom(outcome);
  }

  async function noteSyntheticDispatch(sku, fixture) {
    const invalid = validatePhase12Fixture(fixture);
    if (invalid) return closed(invalid);
    const loaded = await inspected();
    if (loaded.reason) return closed(loaded.reason);
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    const blocked = earlierReason(loaded.batch, index);
    if (blocked) return closed(blocked);
    const slot = loaded.batch.slots[index];
    if (state.noted.has(slot.sku) || slot.reconcileReads === 1) return closed("request_already_sent");
    const ownedFence = state.fenceProven.has(slot.sku) && slot.dispatchGeneration === 1 && slot.requestSent === true;
    if (!ownedFence) {
      return closed(slot.dispatchGeneration > 0 || slot.requestSent === true ? "request_already_sent" : "dispatch_not_proven");
    }
    if (calls !== syntheticCalls()) return closed("transport_rejected");
    calls.push(Object.freeze({
      mock: true,
      network: false,
      sku: slot.sku,
      jobId: slot.jobId,
      body: Object.freeze({ price: SMALL_BATCH_PHASE8_CANDIDATES[index].plannedPrice }),
    }));
    state.noted.add(slot.sku);
    state.observed.set(slot.sku, "success");
    return passed(0, { mockOutcome: "success", transactional: false });
  }

  function syntheticCalls() {
    return calls;
  }

  async function recordOutcome(sku, outcomeName) {
    if (outcomeName !== "success" && outcomeName !== "timeout" && outcomeName !== "uncertain") return closed("outcome_unspecified");
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    if (state.observed.get(SMALL_BATCH_PHASE8_CANDIDATES[index].sku) !== "success" && outcomeName === "success") {
      return closed("transport_not_observed");
    }
    if (!state.noted.has(SMALL_BATCH_PHASE8_CANDIDATES[index].sku)) return closed("transport_not_observed");
    const outcome = await transact(async (session) => {
      const loaded = await positionOrThrow(session, index);
      const slot = loaded.batch.slots[index];
      if (slot.dispatchGeneration !== 1 || slot.requestSent !== true || slot.outcome != null) throw new Phase12Abort("claim_outcome_unresolved");
      const nextVersion = loaded.batch.version + 1;
      const batchSet = {
        version: nextVersion,
        [`slots.${index}.outcome`]: outcomeName,
        [`slots.${index}.outcomeCommit`]: "committed",
      };
      const skuSet = {
        version: nextVersion,
        coordinatorVersion: nextVersion,
        outcome: outcomeName,
        outcomeCommit: "committed",
      };
      if (outcomeName === "timeout" || outcomeName === "uncertain") {
        batchSet.sealed = true;
        batchSet.sealReason = outcomeName === "timeout" ? "earlier_sku_timeout" : "earlier_sku_uncertain";
        batchSet[`slots.${index}.status`] = outcomeName === "timeout" ? "timed_out" : "uncertain";
        skuSet.status = batchSet[`slots.${index}.status`];
      }
      await writePair(session, index, {
        batchId: PHASE12_BATCH_ID,
        version: loaded.batch.version,
        [`slots.${index}.status`]: "request_sent",
        [`slots.${index}.dispatchGeneration`]: 1,
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.outcome`]: null,
        [`slots.${index}.outcomeCommit`]: null,
      }, {
        skuKey: loaded.sku.skuKey,
        version: loaded.sku.version,
        coordinatorVersion: loaded.sku.coordinatorVersion,
        status: "request_sent",
        dispatchGeneration: 1,
        requestSent: true,
        outcome: null,
        outcomeCommit: null,
      }, batchSet, skuSet, "outcome");
    });
    return resultFrom(outcome, { stopBatch: outcomeName !== "success" });
  }

  async function confirmSynthetic(sku) {
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    if (state.observed.get(SMALL_BATCH_PHASE8_CANDIDATES[index].sku) !== "success") return closed("transport_not_observed");
    const outcome = await transact(async (session) => {
      const loaded = await positionOrThrow(session, index);
      const slot = loaded.batch.slots[index];
      if (loaded.batch.sealed === true) throw new Phase12Abort("batch_sealed");
      if (slot.confirmed === true) throw new Phase12Abort("already_confirmed");
      if (slot.outcome !== "success" || slot.outcomeCommit !== "committed" || slot.status !== "request_sent" || slot.dispatchGeneration !== 1) {
        throw new Phase12Abort("completion_unverified");
      }
      const nextVersion = loaded.batch.version + 1;
      await writePair(session, index, {
        batchId: PHASE12_BATCH_ID,
        version: loaded.batch.version,
        sealed: false,
        [`slots.${index}.status`]: "request_sent",
        [`slots.${index}.outcome`]: "success",
        [`slots.${index}.outcomeCommit`]: "committed",
        [`slots.${index}.confirmed`]: false,
        [`slots.${index}.dispatchGeneration`]: 1,
      }, {
        skuKey: loaded.sku.skuKey,
        version: loaded.sku.version,
        coordinatorVersion: loaded.sku.coordinatorVersion,
        status: "request_sent",
        outcome: "success",
        outcomeCommit: "committed",
        confirmed: false,
        dispatchGeneration: 1,
      }, {
        version: nextVersion,
        [`slots.${index}.confirmed`]: true,
        [`slots.${index}.status`]: "completed",
      }, {
        version: nextVersion,
        coordinatorVersion: nextVersion,
        confirmed: true,
        status: "completed",
      }, "confirm");
    });
    return resultFrom(outcome, { syntheticConfirmationIsLiveVerification: false });
  }

  async function advance(sku) {
    const index = candidateIndex(sku);
    if (index < 0) return closed("foreign_identity");
    if (state.observed.get(SMALL_BATCH_PHASE8_CANDIDATES[index].sku) !== "success") return closed("transport_not_observed");
    const outcome = await transact(async (session) => {
      const loaded = await positionOrThrow(session, index);
      const slot = loaded.batch.slots[index];
      if (loaded.batch.sealed === true) throw new Phase12Abort("batch_sealed");
      if (slot.confirmed !== true || slot.status !== "completed" || slot.outcome !== "success" || loaded.sku.confirmed !== true) {
        throw new Phase12Abort("completion_unverified");
      }
      const nextVersion = loaded.batch.version + 1;
      await writePair(session, index, {
        batchId: PHASE12_BATCH_ID,
        version: loaded.batch.version,
        cursor: index,
        sealed: false,
        [`slots.${index}.status`]: "completed",
        [`slots.${index}.confirmed`]: true,
        [`slots.${index}.dispatchGeneration`]: 1,
      }, {
        skuKey: loaded.sku.skuKey,
        version: loaded.sku.version,
        coordinatorVersion: loaded.sku.coordinatorVersion,
        status: "completed",
        confirmed: true,
        dispatchGeneration: 1,
      }, {
        version: nextVersion,
        cursor: index + 1,
      }, {
        version: nextVersion,
        coordinatorVersion: nextVersion,
      }, "advance");
    });
    return resultFrom(outcome);
  }

  async function reconcile(sku) {
    const index = candidateIndex(sku);
    if (index < 0) return { ...closed("foreign_identity"), secondSendRefused: true, reads: 0 };
    const outcome = await transact(async (session) => {
      const loaded = await positionOrThrow(session, index);
      const slot = loaded.batch.slots[index];
      if (slot.reconcileReads === 1 || loaded.sku.reconcileReads === 1) throw new Phase12Abort("already_reconciled");
      if (slot.requestSent !== true || slot.dispatchGeneration !== 1) throw new Phase12Abort("claim_outcome_unresolved");
      const nextVersion = loaded.batch.version + 1;
      await writePair(session, index, {
        batchId: PHASE12_BATCH_ID,
        version: loaded.batch.version,
        [`slots.${index}.requestSent`]: true,
        [`slots.${index}.dispatchGeneration`]: 1,
        [`slots.${index}.reconcileReads`]: 0,
      }, {
        skuKey: loaded.sku.skuKey,
        version: loaded.sku.version,
        coordinatorVersion: loaded.sku.coordinatorVersion,
        requestSent: true,
        dispatchGeneration: 1,
        reconcileReads: 0,
      }, {
        version: nextVersion,
        [`slots.${index}.reconcileReads`]: 1,
      }, {
        version: nextVersion,
        coordinatorVersion: nextVersion,
        reconcileReads: 1,
      }, "reconcile");
    });
    if (outcome.status === "committed") return { ...closed("second_send_refused"), secondSendRefused: true, reads: 1 };
    if (outcome.reason === "already_reconciled") return { ...closed("already_reconciled"), secondSendRefused: true, reads: 1 };
    return { ...resultFrom(outcome), secondSendRefused: true, reads: 0 };
  }

  async function runSyntheticAttempt(sku, fixture, outcomeName = "success") {
    const invalid = validatePhase12Fixture(fixture);
    if (invalid) return closed(invalid);
    const claimed = await claimCurrent(sku);
    if (!claimed.ok) return claimed;
    const intent = await commitDispatchIntent(sku);
    if (!intent.ok) return intent;
    const fenced = await commitDispatchFence(sku);
    if (!fenced.ok) return fenced;
    const noted = await noteSyntheticDispatch(sku, fixture);
    if (!noted.ok) return noted;
    return recordOutcome(sku, outcomeName);
  }

  return {
    report,
    execute: executePhase12Batch,
    syntheticCalls,
    openBatch,
    claimCurrent,
    commitDispatchIntent,
    commitDispatchFence,
    noteSyntheticDispatch,
    recordOutcome,
    confirmSynthetic,
    advance,
    reconcile,
    runSyntheticAttempt,
    async readCoordinatorSnapshot() {
      await gate();
      const loaded = await coordinator.findOne({ batchId: PHASE12_BATCH_ID }, { readConcern: { level: "majority" } });
      return { atomic: false, version: loaded?.version ?? null, cursor: loaded?.cursor ?? null };
    },
    async abortClaimAfterCoordinatorWrite(sku) {
      return claimCurrent(sku, { abortAfterCoordinator: true });
    },
    async unknownFence(sku, fixture) {
      const invalid = validatePhase12Fixture(fixture);
      if (invalid) return closed(invalid);
      const claimed = await claimCurrent(sku);
      if (!claimed.ok) return claimed;
      const intent = await commitDispatchIntent(sku);
      if (!intent.ok) return intent;
      return commitDispatchFence(sku, { hideAck: true });
    },
    async crashBeforeDispatch(sku, fixture) {
      const invalid = validatePhase12Fixture(fixture);
      if (invalid) return closed(invalid);
      const claimed = await claimCurrent(sku);
      if (!claimed.ok) return claimed;
      const intent = await commitDispatchIntent(sku);
      if (!intent.ok) return intent;
      state.localAttemptId = null;
      return closed("crashed_before_dispatch");
    },
    async crashAfterFence(sku, fixture) {
      const invalid = validatePhase12Fixture(fixture);
      if (invalid) return closed(invalid);
      const claimed = await claimCurrent(sku);
      if (!claimed.ok) return claimed;
      const intent = await commitDispatchIntent(sku);
      if (!intent.ok) return intent;
      const fenced = await commitDispatchFence(sku);
      if (!fenced.ok) return fenced;
      state.fenceProven.delete(SMALL_BATCH_PHASE8_CANDIDATES[candidateIndex(sku)].sku);
      state.localAttemptId = null;
      return closed("crashed_after_fence");
    },
    async document() {
      return inspected();
    },
    expireLease() {
      return closed("lease_expiry_rejected");
    },
    changeIdentity() {
      return closed("identity_conflict");
    },
  };
}
