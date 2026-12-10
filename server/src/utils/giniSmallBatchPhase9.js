/**
 * Isolated replica-set checks for the Phase 8 persistence contract.
 *
 * Importing this module does not open a database. A caller must pass an
 * explicit local replica-set URI and one disposable port. Production
 * environment variables are ignored. The URI grammar is strict so the
 * driver cannot treat a different host, port, or standalone as the target.
 *
 * These tests can prove unique indexes, conditional updates, majority write
 * concern, and reconnect visibility on a disposable one-member replica set.
 * Majority on that one member is not production durability. They cannot
 * prove an operating-system crash, a network partition, disk loss, or a
 * durable batch coordinator. A write-concern error does not prove the write
 * did not occur. An ambiguous result stays non-retryable until a later read
 * reconciles the stored document. The earlier-SKU pre-read is not atomic
 * across processes. A future production executor requires one durable batch
 * coordinator. Until that coordinator exists, production execution stays
 * disabled. Acknowledged test writes are not production durability.
 */

import { Collection, Db, MongoClient } from "mongodb";
import {
  PHASE8_REQUIRED_WRITE_CONCERN,
  phase8ReplayRefusal,
  phase8SkuKey,
  SMALL_BATCH_PHASE8_CANDIDATES,
} from "./giniSmallBatchPhase8.js";

export const PHASE9_TEST_DATABASE = "gini_phase9_isolated";
export const PHASE9_COLLECTION_NAME = "skus";
export const PHASE9_REPLICA_SET_NAME = "giniPhase9";
export const PHASE9_ALLOWED_HOST = "127.0.0.1";

export const PHASE9_CANNOT_PROVE = Object.freeze([
  "an operating-system crash of the database process during a write",
  "a network partition after the server commits and before the client reads the acknowledgement",
  "loss of the replica-set disk",
  "an atomic batch coordinator across SKU documents",
  "production durability; the database is disposable and local",
  "majority acknowledgement from a one-member replica set; that majority is only that member",
]);

export const PHASE9_BATCH_FENCE =
  "every claim entrypoint re-reads earlier SKUs and refuses a later write when an earlier SKU is uncertain, unresolved, sent, or partial. A missing earlier document is not proof another process is clear. This pre-read is not atomic across processes. A future production executor requires one durable batch coordinator. Until that coordinator exists, production execution stays disabled. A write-concern error does not prove the write did not occur, and an ambiguous result stays non-retryable until a later read reconciles the stored document. A one-member replica set is not production durability.";

export const PHASE9_PRODUCTION_DEFAULTS = Object.freeze({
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
});

const MAJORITY = Object.freeze({
  w: PHASE8_REQUIRED_WRITE_CONCERN.w,
  j: PHASE8_REQUIRED_WRITE_CONCERN.j,
});

const BLOCKING_STATUSES = new Set(["claim_started", "request_sent", "completed", "uncertain"]);
const TOPOLOGY_ERRORS = new Set([
  "standalone_rejected",
  "replica_topology_rejected",
  "default_port_rejected",
  "remote_uri_rejected",
  "multiple_hosts_rejected",
  "test_database_required",
]);

export function phase9Report(extra = {}) {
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
    isolatedTestWrites: extra.isolatedTestWrites || 0,
    ambiguousTestWrites: extra.ambiguousTestWrites || 0,
    isolatedReplica: extra.isolatedReplica === true,
    batchCoordinatorPresent: false,
    batchFence: PHASE9_BATCH_FENCE,
    cannotProve: PHASE9_CANNOT_PROVE,
  };
}

function soleAllowedPort(allowedPorts) {
  if (!Array.isArray(allowedPorts) || allowedPorts.length !== 1 || !Number.isInteger(allowedPorts[0])) {
    throw new Error("test_port_required");
  }
  const port = allowedPorts[0];
  if (port === 27017 || port === 27018) throw new Error("default_port_rejected");
  if (port < 1024 || port > 65535) throw new Error("port_rejected");
  return port;
}

function classifyQuery(query) {
  if (query.length === 0) throw new Error("replica_set_required");
  const parts = query.split("&");
  const exact = parts.filter((part) => part.startsWith("replicaSet="));
  if (exact.length === 0) throw new Error("replica_set_required");
  if (exact.length === 1 && exact[0] === "replicaSet=") throw new Error("replica_set_required");
  throw new Error("replica_set_rejected");
}

function classifyUnparsed(uri) {
  if (!uri.startsWith("mongodb://")) throw new Error("remote_uri_rejected");
  const body = uri.slice("mongodb://".length);
  const pathStart = body.indexOf("/");
  const queryStart = body.indexOf("?");
  const hostEnd = pathStart >= 0 ? pathStart : (queryStart >= 0 ? queryStart : body.length);
  const hostport = body.slice(0, hostEnd);
  if (hostport.includes(",")) throw new Error("multiple_hosts_rejected");
  if (hostport !== "127.0.0.1" && !hostport.startsWith("127.0.0.1:")) throw new Error("remote_uri_rejected");
  if (hostport === "127.0.0.1") throw new Error("default_port_rejected");
  const colon = hostport.indexOf(":");
  if (colon !== hostport.lastIndexOf(":") || colon !== "127.0.0.1".length) throw new Error("port_rejected");
  const portText = hostport.slice(colon + 1);
  if (!/^[0-9]+$/.test(portText)) throw new Error("port_rejected");
  if (!/^[1-9][0-9]{0,4}$/.test(portText)) {
    const numeric = Number(portText);
    if (numeric === 27017 || numeric === 27018) throw new Error("default_port_rejected");
    throw new Error("port_rejected");
  }
  const port = Number(portText);
  if (port === 27017 || port === 27018) throw new Error("default_port_rejected");
  const path = pathStart >= 0 ? body.slice(pathStart + 1, queryStart >= 0 ? queryStart : undefined) : "";
  if (path !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (queryStart < 0) throw new Error("replica_set_required");
  classifyQuery(body.slice(queryStart + 1));
}

function assertDriverAgrees(uri, port) {
  let client;
  try {
    client = new MongoClient(uri, {
      retryWrites: false,
      directConnection: false,
      serverSelectionTimeoutMS: 5000,
      writeConcern: MAJORITY,
      monitorCommands: false,
    });
  } catch {
    throw new Error("driver_target_disagreed");
  }
  const hosts = client.options?.hosts;
  const observed = Array.isArray(hosts) && hosts.length === 1 ? hosts[0] : null;
  if (!observed || observed.host !== PHASE9_ALLOWED_HOST || observed.port !== port || String(observed.port) !== String(port)) {
    throw new Error("driver_target_disagreed");
  }
  if (!uri.includes(`${PHASE9_ALLOWED_HOST}:${port}/`)) throw new Error("driver_target_disagreed");
  if (client.options.replicaSet !== PHASE9_REPLICA_SET_NAME) throw new Error("driver_target_disagreed");
  if (client.options.dbName !== PHASE9_TEST_DATABASE) throw new Error("driver_target_disagreed");
  if (client.options.directConnection === true || client.options.credentials || client.options.srvHost || client.options.loadBalanced === true) {
    throw new Error("driver_target_disagreed");
  }
}

export function assertIsolatedTestTarget(uri, databaseName, allowedPorts) {
  if (databaseName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (typeof uri !== "string" || uri.length === 0) throw new Error("test_uri_required");
  const lower = uri.toLowerCase();
  if (
    uri.includes("@")
    || uri.includes("%")
    || uri.includes("#")
    || uri.includes("\\")
    || /\s/.test(uri)
    || lower.includes("+srv")
    || lower.includes("mongodb.net")
    || lower.includes("hostinger")
    || lower.includes("production")
    || lower.includes("brownstore")
  ) {
    throw new Error("remote_uri_rejected");
  }
  if (uri.includes(",")) throw new Error("multiple_hosts_rejected");
  const match = /^mongodb:\/\/127\.0\.0\.1:([0-9]+)\/([^/?]*)\?(.*)$/.exec(uri);
  if (!match) classifyUnparsed(uri);
  const portText = match[1];
  const path = match[2];
  const query = match[3];
  if (path !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (!/^[1-9][0-9]{0,4}$/.test(portText)) {
    const numeric = Number(portText);
    if (numeric === 27017 || numeric === 27018) throw new Error("default_port_rejected");
    throw new Error("port_rejected");
  }
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || String(port) !== portText || port < 1024 || port > 65535) {
    throw new Error("port_rejected");
  }
  if (port === 27017 || port === 27018) throw new Error("default_port_rejected");
  if (query !== `replicaSet=${PHASE9_REPLICA_SET_NAME}`) classifyQuery(query);
  const allowed = soleAllowedPort(allowedPorts);
  if (port !== allowed) throw new Error("port_not_allowed");
  assertDriverAgrees(uri, port);
  return {
    host: PHASE9_ALLOWED_HOST,
    port,
    databaseName: PHASE9_TEST_DATABASE,
    replicaSet: PHASE9_REPLICA_SET_NAME,
  };
}

function expectedAddress(port) {
  return `${PHASE9_ALLOWED_HOST}:${port}`;
}

function assertClientTarget(client) {
  if (!(client instanceof MongoClient)) throw new Error("collection_rejected");
  const hosts = client.options?.hosts;
  if (!Array.isArray(hosts) || hosts.length !== 1) throw new Error("multiple_hosts_rejected");
  const host = hosts[0];
  if (host?.host !== PHASE9_ALLOWED_HOST) throw new Error("remote_uri_rejected");
  const port = host.port;
  if (port === 27017 || port === 27018) throw new Error("default_port_rejected");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("port_rejected");
  if (client.options.replicaSet !== PHASE9_REPLICA_SET_NAME) throw new Error("replica_set_required");
  if (client.options.dbName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (client.options.credentials || client.options.srvHost || client.options.directConnection === true || client.options.loadBalanced === true) {
    throw new Error("remote_uri_rejected");
  }
  const description = client.topology?.description;
  if (!description || description.type !== "ReplicaSetWithPrimary" || description.setName !== PHASE9_REPLICA_SET_NAME) {
    throw new Error(description?.type === "Single" ? "standalone_rejected" : "replica_topology_rejected");
  }
  const servers = [...description.servers.values()];
  if (servers.length !== 1 || servers[0].address !== expectedAddress(port) || servers[0].type !== "RSPrimary") {
    throw new Error("replica_topology_rejected");
  }
  return port;
}

async function assertLiveTopology(client, port) {
  const db = client.db(PHASE9_TEST_DATABASE);
  const hello = await db.command({ hello: 1 });
  const expected = expectedAddress(port);
  const hosts = Array.isArray(hello.hosts) ? hello.hosts.map((item) => String(item)) : [];
  if (!hello.setName) throw new Error("standalone_rejected");
  if (hello.setName !== PHASE9_REPLICA_SET_NAME || hello.isWritablePrimary !== true) {
    throw new Error("replica_topology_rejected");
  }
  if (hosts.length !== 1 || hosts[0] !== expected || hello.me !== expected || hello.primary !== expected) {
    throw new Error("replica_topology_rejected");
  }
  assertClientTarget(client);
}

function assertOwnedCollection(collection) {
  if (!(collection instanceof Collection)) throw new Error("collection_rejected");
  if (collection.collectionName !== PHASE9_COLLECTION_NAME) throw new Error("collection_rejected");
  if (collection.dbName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  if (collection.namespace !== `${PHASE9_TEST_DATABASE}.${PHASE9_COLLECTION_NAME}`) {
    throw new Error("collection_rejected");
  }
  const db = collection.db;
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE || collection.client !== db.client) {
    throw new Error("test_database_required");
  }
  assertClientTarget(db.client);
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
    isolatedMajorityAcknowledged: false,
  };
}

function candidateFor(sku) {
  const key = phase8SkuKey(sku);
  return SMALL_BATCH_PHASE8_CANDIDATES.find((candidate) => phase8SkuKey(candidate.sku) === key) || null;
}

function blocksLater(doc) {
  return Boolean(doc)
    && (
      doc.requestSent === true
      || doc.claimAttemptId != null
      || doc.outcome != null
      || doc.outcomeCommit != null
      || doc.sendCount > 0
      || doc.reconcileReads > 0
      || BLOCKING_STATUSES.has(doc.status)
    );
}

export function createPhase9Harness(collection) {
  assertOwnedCollection(collection);
  const state = { isolatedTestWrites: 0, ambiguousTestWrites: 0, sealed: false };
  function account(result) {
    if (result?.acknowledged === true && (result.matchedCount === 1 || result.insertedId || result.upsertedCount === 1)) {
      state.isolatedTestWrites += 1;
      return true;
    }
    return false;
  }
  async function earlierBlock(sku) {
    const index = SMALL_BATCH_PHASE8_CANDIDATES.findIndex((candidate) => candidate.sku === sku);
    if (index <= 0) return "";
    try {
      for (let cursor = 0; cursor < index; cursor += 1) {
        const prior = await collection.findOne(
          { skuKey: phase8SkuKey(SMALL_BATCH_PHASE8_CANDIDATES[cursor].sku) },
          { readConcern: { level: "majority" } },
        );
        if (blocksLater(prior)) return "earlier_sku_unresolved";
      }
    } catch {
      state.sealed = true;
      state.ambiguousTestWrites += 1;
      return "write_outcome_unknown";
    }
    return "";
  }
  async function commitSent(sku, skuKey, jobId) {
    const batch = await earlierBlock(sku);
    if (batch) return closed(batch);
    try {
      const commit = await collection.updateOne({
        skuKey,
        jobId,
        lockJobId: jobId,
        claimAttemptId: jobId,
        requestSent: false,
        sendCount: 0,
        status: "claim_started",
      }, {
        $set: { requestSent: true, sendCount: 1, reconcileReads: 0, status: "request_sent", writeAck: "isolated-majority" },
      }, { writeConcern: MAJORITY });
      if (commit.acknowledged !== true) {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (commit.matchedCount !== 1) return closed("claim_outcome_unresolved");
      account(commit);
      return {
        ok: true,
        granted: false,
        sendPermitted: false,
        durableClaim: false,
        productionDurable: false,
        isolatedMajorityAcknowledged: true,
        matchedCount: 1,
        reason: "",
      };
    } catch {
      state.sealed = true;
      state.ambiguousTestWrites += 1;
      return closed("write_outcome_unknown", { ambiguous: true });
    }
  }
  return {
    state,
    report() {
      return phase9Report({
        isolatedTestWrites: state.isolatedTestWrites,
        ambiguousTestWrites: state.ambiguousTestWrites,
        isolatedReplica: true,
      });
    },
    async insertDenied(sku) {
      if (state.sealed) return closed("write_outcome_unknown");
      const replay = phase8ReplayRefusal(sku);
      if (replay) return closed(replay);
      const candidate = candidateFor(sku);
      if (!candidate) return closed("foreign_identity");
      const batch = await earlierBlock(candidate.sku);
      if (batch) return closed(batch);
      try {
        const result = await collection.insertOne({
          sku: candidate.sku,
          skuKey: phase8SkuKey(candidate.sku),
          productId: candidate.productId,
          giniProductId: candidate.giniProductId,
          granted: false,
          preview: { snapshotId: `snap-${candidate.sku}`, signature: `sig-${candidate.sku}`, claimed: true },
          jobId: `job-${candidate.sku}`,
          lockJobId: `job-${candidate.sku}`,
          requestSent: false,
          sendCount: 0,
          reconcileReads: 0,
          status: "locked",
          outcome: null,
          outcomeCommit: null,
        }, { writeConcern: MAJORITY });
        if (!account(result)) return closed("write_not_acknowledged");
        return { ok: true, granted: false, sendPermitted: false, durableClaim: false, productionDurable: false, isolatedMajorityAcknowledged: true, matchedCount: 1, reason: "" };
      } catch (error) {
        if (error?.code === 11000) return closed("duplicate_key");
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown");
      }
    },
    async claimRequestSent(sku) {
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const replay = phase8ReplayRefusal(sku);
      if (replay) return closed(replay);
      const candidate = candidateFor(sku);
      if (!candidate) return closed("foreign_identity");
      const skuKey = phase8SkuKey(candidate.sku);
      const batch = await earlierBlock(candidate.sku);
      if (batch) return closed(batch);
      const current = await collection.findOne({ skuKey }, { readConcern: { level: "majority" } });
      if (!current) return closed("authorization_missing");
      if (current.requestSent === true) return closed("request_already_sent");
      if (current.claimAttemptId != null) return closed("claim_outcome_unresolved");
      let begin;
      try {
        begin = await collection.updateOne({
          skuKey,
          status: "locked",
          jobId: current.jobId,
          lockJobId: current.jobId,
          claimAttemptId: null,
          requestSent: false,
          sendCount: 0,
        }, {
          $set: { claimAttemptId: current.jobId, status: "claim_started" },
        }, { writeConcern: MAJORITY });
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (begin.acknowledged !== true) {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
      if (begin.matchedCount !== 1) return closed("not_matched");
      account(begin);
      return commitSent(candidate.sku, skuKey, current.jobId);
    },
    async commitUnsatisfiable(sku) {
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const replay = phase8ReplayRefusal(sku);
      if (replay) return closed(replay);
      const candidate = candidateFor(sku);
      if (!candidate) return closed("foreign_identity");
      const batch = await earlierBlock(candidate.sku);
      if (batch) return closed(batch);
      const skuKey = phase8SkuKey(candidate.sku);
      try {
        const result = await collection.updateOne({
          skuKey,
          status: "claim_started",
          requestSent: false,
          sendCount: 0,
        }, {
          $set: { requestSent: true, sendCount: 1, reconcileReads: 0, status: "request_sent", writeAck: "isolated-majority" },
        }, { writeConcern: { w: 99, j: true, wtimeoutMS: 400 } });
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        if (result?.acknowledged === true && result.matchedCount === 1) account(result);
        return closed("unsatisfiable_write_concern_was_acknowledged", { ambiguous: true });
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
    },
    async rollbackSent() {
      return closed("request_already_sent");
    },
    async changeIdentity() {
      return closed("identity_conflict");
    },
    async recordOutcome(sku, outcome) {
      if (state.sealed) return closed("write_outcome_unknown", { ambiguous: true });
      const candidate = candidateFor(sku);
      if (!candidate) return closed("foreign_identity");
      if (outcome !== "success" && outcome !== "timeout" && outcome !== "uncertain") return closed("outcome_unspecified");
      const batch = await earlierBlock(candidate.sku);
      if (batch) return closed(batch);
      try {
        const result = await collection.updateOne({
          skuKey: phase8SkuKey(candidate.sku),
          requestSent: true,
          sendCount: 1,
          status: "request_sent",
          outcome: null,
          outcomeCommit: null,
        }, {
          $set: {
            outcome,
            outcomeCommit: "committed",
            status: outcome === "success" ? "completed" : "uncertain",
          },
        }, { writeConcern: MAJORITY });
        if (result.acknowledged !== true) {
          state.sealed = true;
          state.ambiguousTestWrites += 1;
          return closed("write_outcome_unknown", { ambiguous: true });
        }
        if (result.matchedCount !== 1) return closed("outcome_not_committed");
        account(result);
        return { ok: true, granted: false, sendPermitted: false, durableClaim: false, productionDurable: false, isolatedMajorityAcknowledged: true, matchedCount: 1, reason: "" };
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return closed("write_outcome_unknown", { ambiguous: true });
      }
    },
    async reconcile(sku) {
      if (state.sealed) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "write_outcome_unknown", reads: 0 };
      const candidate = candidateFor(sku);
      if (!candidate) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "foreign_identity", reads: 0 };
      const batch = await earlierBlock(candidate.sku);
      if (batch) return { ok: false, secondSendRefused: true, sendPermitted: false, reason: batch, reads: 0 };
      const skuKey = phase8SkuKey(candidate.sku);
      const current = await collection.findOne({ skuKey }, { readConcern: { level: "majority" } });
      if (current?.claimAttemptId != null && current.requestSent !== true) {
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "claim_outcome_unresolved", reads: 0 };
      }
      try {
        const result = await collection.updateOne({
          skuKey,
          requestSent: true,
          reconcileReads: 0,
        }, {
          $set: { reconcileReads: 1 },
        }, { writeConcern: MAJORITY });
        if (result.acknowledged !== true) {
          state.sealed = true;
          state.ambiguousTestWrites += 1;
          return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "write_outcome_unknown", reads: 0 };
        }
        if (result.matchedCount !== 1) {
          return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "already_reconciled", reads: current?.reconcileReads || 1 };
        }
        account(result);
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "second_send_refused", reads: 1 };
      } catch {
        state.sealed = true;
        state.ambiguousTestWrites += 1;
        return { ok: false, secondSendRefused: true, sendPermitted: false, reason: "write_outcome_unknown", reads: 0 };
      }
    },
  };
}

export async function createPhase9Replica() {
  const { MongoMemoryReplSet } = await import("mongodb-memory-server");
  const replica = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      dbName: PHASE9_TEST_DATABASE,
      ip: PHASE9_ALLOWED_HOST,
      storageEngine: "wiredTiger",
      name: PHASE9_REPLICA_SET_NAME,
    },
  });
  const uri = replica.getUri(PHASE9_TEST_DATABASE);
  const port = replica.servers[0]?.instanceInfo?.port;
  const allowedPorts = Object.freeze([port]);
  assertIsolatedTestTarget(uri, PHASE9_TEST_DATABASE, allowedPorts);
  return { replica, uri, allowedPorts, port };
}

function rejectionFromConnect(error) {
  if (error instanceof Error && TOPOLOGY_ERRORS.has(error.message)) return error;
  const reasonType = error?.reason?.type;
  const serverTypes = [];
  if (error?.reason?.servers && typeof error.reason.servers.values === "function") {
    for (const server of error.reason.servers.values()) {
      if (server?.type) serverTypes.push(server.type);
    }
  }
  if (reasonType === "Single" || serverTypes.includes("Standalone")) return new Error("standalone_rejected");
  return new Error("replica_topology_rejected");
}

export async function connectIsolatedClient(uri, allowedPorts) {
  const target = assertIsolatedTestTarget(uri, PHASE9_TEST_DATABASE, allowedPorts);
  const client = new MongoClient(uri, {
    retryWrites: false,
    directConnection: false,
    serverSelectionTimeoutMS: 8000,
    writeConcern: MAJORITY,
    monitorCommands: false,
  });
  try {
    await client.connect();
    await assertLiveTopology(client, target.port);
  } catch (error) {
    await client.close().catch(() => {});
    throw rejectionFromConnect(error);
  }
  const db = client.db(PHASE9_TEST_DATABASE);
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE) {
    await client.close();
    throw new Error("test_database_required");
  }
  return { client, db, skus: db.collection(PHASE9_COLLECTION_NAME), port: target.port };
}

export async function preparePhase9Collection(db) {
  if (!(db instanceof Db) || db.databaseName !== PHASE9_TEST_DATABASE) throw new Error("test_database_required");
  assertClientTarget(db.client);
  const existing = await db.listCollections({ name: PHASE9_COLLECTION_NAME }).toArray();
  if (existing.length === 0) {
    await db.createCollection(PHASE9_COLLECTION_NAME, {
      validator: {
        $jsonSchema: {
          bsonType: "object",
          required: ["sku", "skuKey", "productId", "giniProductId", "granted", "requestSent", "sendCount", "reconcileReads", "status"],
          properties: {
            granted: { enum: [false] },
            sendCount: { minimum: 0, maximum: 1 },
            reconcileReads: { minimum: 0, maximum: 1 },
            status: { enum: ["idle", "preview_staged", "preview_claimed", "locked", "claim_started", "request_sent", "completed", "uncertain"] },
          },
        },
      },
      validationAction: "error",
    });
  }
  const skus = db.collection(PHASE9_COLLECTION_NAME);
  assertOwnedCollection(skus);
  await skus.createIndex({ sku: 1 }, { unique: true, name: "sku_unique" });
  await skus.createIndex({ skuKey: 1 }, { unique: true, name: "skuKey_unique" });
  await skus.createIndex({ productId: 1 }, { unique: true, name: "productId_unique" });
  await skus.createIndex({ giniProductId: 1 }, { unique: true, name: "giniProductId_unique" });
  await skus.createIndex({ jobId: 1 }, { unique: true, sparse: true, name: "jobId_sparse_unique" });
  return skus;
}
