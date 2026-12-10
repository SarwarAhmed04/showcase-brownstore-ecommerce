import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { phase8ReplayRefusal } from "./utils/giniSmallBatchPhase8.js";
import { PHASE9_REPLICA_SET_NAME, PHASE9_TEST_DATABASE } from "./utils/giniSmallBatchPhase9.js";
import {
  PHASE10_BATCH_ID,
  PHASE10_CANNOT_PROVE,
  PHASE10_COLLECTION_NAME,
  PHASE10_PROTOCOL,
  connectIsolatedClient,
  createPhase10Harness,
  createPhase9Replica,
  externalSendPermitted,
  phase10InitialDocument,
  phase10Report,
  phase10ShapeViolation,
  preparePhase10Collection,
} from "./utils/giniSmallBatchPhase10.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourcePath = path.join(root, "server/src/utils/giniSmallBatchPhase10.js");
const SKUS = ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"];

function closedReport(report, coordinatorPresent) {
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.productionPersistenceConnected, false);
  assert.equal(report.enabled, false);
  assert.equal(report.executorConnected, false);
  assert.equal(report.sendPermitted, false);
  assert.equal(report.durableClaim, false);
  assert.equal(report.productionDurable, false);
  assert.equal(report.batchCoordinatorPresent, coordinatorPresent);
  assert.equal(report.rawPrivilegedWritesEnforced, false);
}

function filesIn(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) filesIn(full, found);
    else if (entry.name.endsWith(".js")) found.push(full);
  }
  return found;
}

test("phase 10 stays unwired and rejects incomplete coordinator records", () => {
  const source = fs.readFileSync(sourcePath, "utf8");
  const index = fs.readFileSync(path.join(root, "server/src/index.js"), "utf8");
  const packageJson = fs.readFileSync(path.join(root, "server/package.json"), "utf8");
  assert.equal(index.includes("giniSmallBatchPhase10"), false);
  assert.equal(source.includes("process.env"), false);
  assert.equal(source.includes("mongoose"), false);
  assert.equal(source.includes("performGini"), false);
  assert.equal(source.includes("mongodb+srv"), false);
  assert.equal(source.includes("mongodb-memory-server"), false);
  assert.equal(source.includes("connectIsolatedClient"), true);
  for (const method of ["PUT", "POST", "PATCH", "DELETE"]) assert.equal(source.includes(`"${method}"`), false);
  for (const file of filesIn(path.join(root, "server/src"))) {
    if (file === sourcePath || file.endsWith("giniSmallBatchPhase10.test.js")) continue;
    assert.equal(fs.readFileSync(file, "utf8").includes("giniSmallBatchPhase10"), false);
  }
  assert.equal(packageJson.split("giniSmallBatchPhase10.test.js").length, 2);
  assert.equal(externalSendPermitted(), false);
  const report = phase10Report({
    executionReady: true,
    writesIssued: 4,
    batchCoordinatorPresent: true,
    productionDurable: true,
    isolatedTestWrites: 2,
  });
  closedReport(report, false);
  assert.equal(report.isolatedTestWrites, 2);
  assert.equal(PHASE10_PROTOCOL.includes("no lease expiry"), true);
  assert.equal(PHASE10_PROTOCOL.includes("not production durability"), true);
  assert.equal(PHASE10_PROTOCOL.includes("not one transaction"), true);
  assert.equal(PHASE10_PROTOCOL.includes("Privileged raw writes can bypass"), true);
  assert.equal(PHASE10_PROTOCOL.includes("shape-valid raw mutation is not automatically refused"), true);
  assert.equal(source.includes("fails closed on the next read"), false);
  assert.equal(PHASE10_CANNOT_PROVE.some((item) => item.includes("one-member replica set")), true);
  assert.equal(phase8ReplayRefusal("NJ---138"), "completed_pilot_replay_refused");
  assert.equal(phase8ReplayRefusal("TSF01PBEU"), "completed_pilot_replay_refused");
  assert.equal(phase10ShapeViolation(null), "malformed_record");
  assert.equal(phase10ShapeViolation({ batchId: PHASE10_BATCH_ID }), "malformed_record");
  const duplicate = phase10InitialDocument();
  duplicate.slots[1] = { ...duplicate.slots[0] };
  duplicate.order[1] = { ...duplicate.order[0] };
  assert.equal(phase10ShapeViolation(duplicate), "duplicate_identity");
  const unsupported = phase10InitialDocument();
  unsupported.slots[0].status = "sending";
  assert.equal(phase10ShapeViolation(unsupported), "unsupported_state");
  const partial = phase10InitialDocument();
  partial.slots[0].outcome = "success";
  assert.equal(phase10ShapeViolation(partial), "partial_outcome");
  assert.equal(phase10ShapeViolation(phase10InitialDocument()), "");
});

test("phase 10 rejects unverified clients before any collection operation", async () => {
  const calls = [];
  const fakeDb = {
    databaseName: PHASE9_TEST_DATABASE,
    client: {
      options: {
        retryWrites: false,
        hosts: [{ host: "127.0.0.1", port: 37119 }],
        replicaSet: PHASE9_REPLICA_SET_NAME,
        dbName: PHASE9_TEST_DATABASE,
      },
      topology: {
        description: {
          type: "ReplicaSetWithPrimary",
          setName: PHASE9_REPLICA_SET_NAME,
          servers: new Map([["127.0.0.1:37119", { address: "127.0.0.1:37119", type: "RSPrimary" }]]),
        },
      },
    },
    listCollections() { calls.push("listCollections"); },
    createCollection() { calls.push("createCollection"); },
    command() { calls.push("command"); },
    collection() { calls.push("collection"); },
  };
  await assert.rejects(() => preparePhase10Collection(fakeDb), /test_database_required|collection_rejected/);
  assert.deepEqual(calls, []);
  assert.throws(() => createPhase10Harness({
    collectionName: PHASE10_COLLECTION_NAME,
    dbName: PHASE9_TEST_DATABASE,
    namespace: `${PHASE9_TEST_DATABASE}.${PHASE10_COLLECTION_NAME}`,
    insertOne() { calls.push("insertOne"); },
    updateOne() { calls.push("updateOne"); },
    findOne() { calls.push("findOne"); },
    db: fakeDb,
    client: fakeDb.client,
  }), /collection_rejected|test_database_required/);
  assert.deepEqual(calls, []);

  async function rejectsUntouched(uri, options, databaseName, topology, expected) {
    const client = new MongoClient(uri, {
      retryWrites: false,
      monitorCommands: false,
      serverSelectionTimeoutMS: 200,
      directConnection: false,
      ...options,
    });
    if (topology) client.topology = topology;
    const db = client.db(databaseName);
    const seen = [];
    db.listCollections = () => { seen.push("listCollections"); throw new Error("unexpected_list"); };
    db.createCollection = () => { seen.push("createCollection"); throw new Error("unexpected_create"); };
    db.command = () => { seen.push("command"); throw new Error("unexpected_command"); };
    try {
      await assert.rejects(() => preparePhase10Collection(db), expected);
      assert.deepEqual(seen, []);
    } finally {
      client.topology = undefined;
      await client.close();
    }
  }

  const base = `mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`;
  await rejectsUntouched("mongodb://10.0.0.1:37119/gini_phase9_isolated?replicaSet=giniPhase9", {}, PHASE9_TEST_DATABASE, null, /remote_uri_rejected/);
  await rejectsUntouched("mongodb://127.0.0.1:27017/gini_phase9_isolated?replicaSet=giniPhase9", {}, PHASE9_TEST_DATABASE, null, /default_port_rejected/);
  await rejectsUntouched("mongodb://127.0.0.1:37119/gini_phase9_isolated?replicaSet=otherSet", {}, PHASE9_TEST_DATABASE, null, /replica_set_required/);
  await rejectsUntouched(base, { retryWrites: true }, PHASE9_TEST_DATABASE, null, /retry_writes_rejected/);
  await rejectsUntouched(base, {}, "other_database", null, /test_database_required/);
  await rejectsUntouched(base, {}, PHASE9_TEST_DATABASE, null, /replica_topology_rejected/);
  await rejectsUntouched(base, {}, PHASE9_TEST_DATABASE, {
    description: { type: "Single", setName: null, servers: new Map() },
  }, /standalone_rejected/);
  await rejectsUntouched(base, {}, PHASE9_TEST_DATABASE, {
    description: {
      type: "ReplicaSetWithPrimary",
      setName: PHASE9_REPLICA_SET_NAME,
      servers: new Map([
        ["127.0.0.1:37119", { address: "127.0.0.1:37119", type: "RSPrimary" }],
        ["127.0.0.1:37120", { address: "127.0.0.1:37120", type: "RSSecondary" }],
      ]),
    },
  }, /replica_topology_rejected/);
  await rejectsUntouched(base, {}, PHASE9_TEST_DATABASE, {
    description: {
      type: "ReplicaSetWithPrimary",
      setName: PHASE9_REPLICA_SET_NAME,
      servers: new Map([["10.0.0.5:37119", { address: "10.0.0.5:37119", type: "RSPrimary" }]]),
    },
  }, /replica_topology_rejected/);
  await rejectsUntouched(base, {}, PHASE9_TEST_DATABASE, {
    description: {
      type: "ReplicaSetWithPrimary",
      setName: "otherSet",
      servers: new Map([["127.0.0.1:37119", { address: "127.0.0.1:37119", type: "RSPrimary" }]]),
    },
  }, /replica_set_required|replica_topology_rejected/);
  await rejectsUntouched(base, {}, PHASE9_TEST_DATABASE, { description: {} }, /replica_topology_rejected/);
});

describe("phase 10 isolated batch coordinator", { concurrency: 1, timeout: 240000 }, () => {
  let replica;
  let primary;
  let coordinator;
  let harness;

  before(async () => {
    try {
      replica = await createPhase9Replica();
    } catch (error) {
      throw new Error(`isolated_replica_unavailable:${error?.name || "startup_failed"}`);
    }
    primary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    const hello = await primary.db.command({ hello: 1 });
    assert.equal(hello.setName, PHASE9_REPLICA_SET_NAME);
    assert.equal(primary.db.databaseName, PHASE9_TEST_DATABASE);
    coordinator = await preparePhase10Collection(primary.db);
    harness = createPhase10Harness(coordinator);
  });

  after(async () => {
    if (primary?.client) await primary.client.close();
    if (replica?.replica) await replica.replica.stop();
  });

  async function reopen() {
    await primary.client.close();
    primary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    coordinator = await preparePhase10Collection(primary.db);
    harness = createPhase10Harness(coordinator);
  }

  test("one batch document rejects a second batch and a foreign collection", async () => {
    await coordinator.deleteMany({});
    const names = (await primary.db.listCollections().toArray()).map((item) => item.name);
    assert.equal(names.includes("skus"), false);
    const beforeOpen = harness.report();
    closedReport(beforeOpen, false);
    const opened = await harness.openBatch();
    assert.equal(opened.ok, true);
    assert.equal(opened.batchCoordinatorPresent, true);
    assert.equal(opened.sendPermitted, false);
    assert.equal(opened.productionDurable, false);
    const saved = await coordinator.findOne({ batchId: PHASE10_BATCH_ID }, { readConcern: { level: "majority" } });
    assert.equal(saved.cursor, 0);
    assert.deepEqual(saved.order.map((item) => item.sku), SKUS);
    assert.deepEqual(saved.order.map((item) => item.giniProductId), ["599059", "599060", "599061"]);
    const duplicate = await harness.openBatch();
    assert.equal(duplicate.reason, "duplicate_batch");
    assert.equal(await coordinator.countDocuments({}), 1);
    const indexes = await coordinator.indexes();
    assert.equal(indexes.find((item) => item.name === "batchId_unique")?.unique, true);
    await assert.rejects(
      coordinator.insertOne({ ...phase10InitialDocument(), _id: "other-batch", batchId: "other-batch", granted: true }),
      (error) => error.code === 121,
    );
    const wrongCollection = primary.db.collection("not_coordinator");
    let wrongWrites = 0;
    wrongCollection.insertOne = () => { wrongWrites += 1; };
    wrongCollection.updateOne = () => { wrongWrites += 1; };
    assert.throws(() => createPhase10Harness(wrongCollection), /collection_rejected/);
    assert.equal(wrongWrites, 0);
    assert.throws(() => createPhase10Harness({
      collectionName: PHASE10_COLLECTION_NAME,
      dbName: PHASE9_TEST_DATABASE,
      namespace: `${PHASE9_TEST_DATABASE}.${PHASE10_COLLECTION_NAME}`,
    }), /collection_rejected/);
    await assert.rejects(
      () => preparePhase10Collection(primary.client.db("phase10_foreign_rejected")),
      (error) => error.message === "test_database_required",
    );
    assert.equal((await harness.changeIdentity()).reason, "identity_conflict");
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).slots[0].productId, "6ad7963ddd26f959d462f8e7");
    const verified = harness.report();
    closedReport(verified, true);
    assert.equal(verified.isolatedTestWrites > 0, true);
  });

  test("two clients cannot both claim, and a stale version cannot fence the winner", async () => {
    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    const version = (await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).version;
    const second = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    try {
      const rival = createPhase10Harness(await preparePhase10Collection(second.db));
      const [firstClaim, secondClaim] = await Promise.all([
        harness.claimCurrent("KLF03PGEU"),
        rival.claimCurrent("KLF03PGEU"),
      ]);
      const wins = [firstClaim, secondClaim].filter((item) => item.ok === true);
      assert.equal(wins.length, 1);
      assert.equal(wins[0].sendPermitted, false);
      assert.equal(wins[0].productionDurable, false);
      assert.equal(wins[0].isolatedMajorityAcknowledged, true);
      const saved = await coordinator.findOne({ batchId: PHASE10_BATCH_ID }, { readConcern: { level: "majority" } });
      assert.equal(saved.slots[0].status, "claim_started");
      assert.equal(saved.slots[0].requestSent, false);
      assert.equal(saved.slots[0].sendCount, 0);
      const stale = await rival.claimCurrent("KLF03PGEU", version);
      assert.equal(stale.reason, "stale_version");
      assert.equal(stale.ok, false);
      const afterStale = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
      assert.equal(afterStale.slots[0].claimAttemptId, saved.slots[0].claimAttemptId);
      const winner = firstClaim.ok ? harness : rival;
      const loser = firstClaim.ok ? rival : harness;
      const loserCommit = await loser.commitRequestSent("KLF03PGEU");
      assert.equal(loserCommit.reason, "claim_outcome_unresolved");
      assert.equal((await winner.commitRequestSent("KLF03PGEU")).ok, true);
      const sent = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
      assert.equal(sent.slots[0].requestSent, true);
      assert.equal(sent.slots[0].sendCount, 1);
      assert.equal(sent.cursor, 0);
      assert.equal((await loser.commitRequestSent("KLF03PGEU")).reason, "request_already_sent");
    } finally {
      await second.client.close();
    }
    await reopen();
    const again = await harness.claimCurrent("KLF03PGEU");
    assert.equal(again.reason, "request_already_sent");
    assert.equal(again.sendPermitted, false);
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).slots[0].sendCount, 1);
  });

  test("request-sent does not advance, and a later SKU cannot skip the earlier one", async () => {
    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03CHMEU")).reason, "sku_order_violation");
    assert.equal((await harness.claimCurrent("HMF01RDEU")).reason, "sku_order_violation");
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
    assert.equal((await harness.advance("KLF03PGEU")).reason, "completion_unverified");
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).cursor, 0);
    assert.equal((await harness.recordOutcome("KLF03PGEU", "success")).ok, true);
    assert.equal((await harness.advance("KLF03PGEU")).reason, "completion_unverified");
    assert.equal((await harness.claimCurrent("KLF03CHMEU")).reason, "earlier_sku_unresolved");
    assert.equal((await harness.confirmSyntheticCompletion("KLF03PGEU")).ok, true);
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).cursor, 0);
    assert.equal((await harness.claimCurrent("KLF03CHMEU")).reason, "sku_order_violation");
    assert.equal((await harness.advance("KLF03PGEU")).ok, true);
    const saved = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
    assert.equal(saved.cursor, 1);
    assert.equal(saved.slots[0].confirmed, true);
    assert.equal(saved.slots[1].requestSent, false);
    assert.equal((await harness.advance("KLF03PGEU")).reason, "already_advanced");
    assert.equal((await harness.rollbackSent()).reason, "request_already_sent");
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).slots[0].requestSent, true);
  });

  test("an open fence, an unknown acknowledgement, and a lease expiry do not authorize another send", async () => {
    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    const fenced = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
    await reopen();
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).reason, "claim_outcome_unresolved");
    assert.equal((await harness.expireFence()).reason, "lease_expiry_rejected");
    const held = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
    assert.equal(held.slots[0].requestSent, false);
    assert.equal(held.slots[0].claimAttemptId, fenced.slots[0].claimAttemptId);
    assert.equal(held.version, fenced.version);
    assert.equal((await harness.reconcile("KLF03PGEU")).reason, "claim_outcome_unresolved");

    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    const ambiguous = await harness.commitUnsatisfiable("KLF03PGEU");
    assert.equal(ambiguous.ambiguous, true);
    assert.equal(ambiguous.reason, "write_outcome_unknown");
    assert.equal(ambiguous.sendPermitted, false);
    assert.equal(ambiguous.productionDurable, false);
    await reopen();
    const retry = await harness.claimCurrent("KLF03PGEU");
    assert.equal(retry.ok, false);
    assert.equal(retry.sendPermitted, false);
    const after = await coordinator.findOne({ batchId: PHASE10_BATCH_ID }, { readConcern: { level: "majority" } });
    if (after.slots[0].requestSent === true) assert.equal(retry.reason, "request_already_sent");
    else assert.equal(retry.reason, "claim_outcome_unresolved");
    assert.equal(after.slots[0].sendCount <= 1, true);
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, false);

    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
    const beforeLease = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
    assert.equal((await harness.expireFence()).reason, "lease_expiry_rejected");
    const afterLease = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
    assert.equal(afterLease.slots[0].requestSent, true);
    assert.equal(afterLease.slots[0].sendCount, 1);
    assert.equal(afterLease.version, beforeLease.version);
    const once = await harness.reconcile("KLF03PGEU");
    const twice = await harness.reconcile("KLF03PGEU");
    assert.equal(once.reads, 1);
    assert.equal(once.secondSendRefused, true);
    assert.equal(twice.reason, "already_reconciled");
    await reopen();
    assert.equal((await harness.reconcile("KLF03PGEU")).reason, "already_reconciled");
    assert.equal((await harness.confirmSyntheticCompletion("KLF03PGEU")).reason, "completion_unverified");
  });

  test("timeout, uncertainty, partial writes, and aborted transactions fail closed", async () => {
    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
    assert.equal((await harness.commitUnsatisfiable("KLF03CHMEU")).reason, "earlier_sku_unresolved");
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).slots[1].requestSent, false);
    assert.equal((await harness.recordOutcome("KLF03PGEU", "timeout")).ok, true);
    const timedOut = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
    assert.equal(timedOut.sealed, true);
    assert.equal(timedOut.slots[0].status, "timed_out");
    assert.equal(timedOut.cursor, 0);
    assert.equal((await harness.claimCurrent("KLF03CHMEU")).reason, "earlier_sku_unresolved");
    assert.equal((await harness.advance("KLF03PGEU")).reason, "batch_sealed");
    assert.equal((await harness.confirmSyntheticCompletion("KLF03PGEU")).reason, "batch_sealed");

    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
    assert.equal((await harness.recordOutcome("KLF03PGEU", "uncertain")).ok, true);
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).slots[0].status, "uncertain");
    assert.equal((await harness.claimCurrent("HMF01RDEU")).reason, "earlier_sku_unresolved");

    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
    const session = primary.client.startSession();
    try {
      await session.withTransaction(async () => {
        await coordinator.updateOne({ batchId: PHASE10_BATCH_ID, "slots.0.outcome": null }, {
          $set: { "slots.0.outcome": "success", "slots.0.outcomeCommit": "committed" },
        }, { session });
        throw new Error("force_abort");
      });
      assert.fail("transaction_should_abort");
    } catch (error) {
      assert.equal(error.message, "force_abort");
    } finally {
      await session.endSession();
    }
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).slots[0].outcome, null);
    const rawPartial = await coordinator.updateOne({ batchId: PHASE10_BATCH_ID }, {
      $set: { "slots.0.outcome": "success" },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(rawPartial.matchedCount, 1);
    const partial = await harness.recordOutcome("KLF03PGEU", "success");
    assert.equal(partial.reason, "partial_outcome");
    assert.equal(partial.sendPermitted, false);
    assert.equal((await coordinator.findOne({ batchId: PHASE10_BATCH_ID })).slots[0].confirmed, false);

    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
    assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
    const rawIdentity = await coordinator.updateOne({ batchId: PHASE10_BATCH_ID }, {
      $set: { "slots.0.productId": "raw-privileged-write" },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(rawIdentity.matchedCount, 1);
    const refused = await harness.claimCurrent("KLF03CHMEU");
    assert.equal(refused.reason, "identity_conflict");
    assert.equal(refused.sendPermitted, false);
    const limits = harness.report();
    closedReport(limits, false);
    assert.equal(limits.rawPrivilegedWritesEnforced, false);
  });

  test("synthetic confirmation can walk the frozen order without enabling a send", async () => {
    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    for (const sku of SKUS) {
      assert.equal((await harness.claimCurrent(sku)).ok, true);
      assert.equal((await harness.commitRequestSent(sku)).ok, true);
      assert.equal((await harness.advance(sku)).reason, "completion_unverified");
      assert.equal((await harness.recordOutcome(sku, "success")).ok, true);
      assert.equal((await harness.advance(sku)).reason, "completion_unverified");
      assert.equal((await harness.confirmSyntheticCompletion(sku)).ok, true);
      assert.equal((await harness.confirmSyntheticCompletion(sku)).reason, "already_confirmed");
      assert.equal((await harness.advance(sku)).ok, true);
    }
    const saved = await coordinator.findOne({ batchId: PHASE10_BATCH_ID }, { readConcern: { level: "majority" } });
    assert.equal(saved.cursor, 3);
    assert.equal(saved.slots.every((slot) => slot.confirmed === true && slot.sendCount === 1), true);
    assert.equal((await harness.claimCurrent("KLF03PGEU")).reason, "request_already_sent");
    const progressed = harness.report();
    closedReport(progressed, true);
    assert.equal(progressed.writesIssued, 0);
    assert.equal(progressed.isolatedTestWrites > 0, true);
    await reopen();
    assert.equal((await harness.claimCurrent("HMF01RDEU")).ok, false);
    assert.equal((await harness.commitRequestSent("HMF01RDEU")).ok, false);
    const report = harness.report();
    closedReport(report, true);
    assert.equal(report.writesIssued, 0);
    assert.equal(externalSendPermitted(), false);
    assert.equal(PHASE10_CANNOT_PROVE.includes(report.cannotProve[4]), true);
  });

  test("a shape-valid privileged write is not harness enforcement", async () => {
    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    const broken = await coordinator.updateOne({ batchId: PHASE10_BATCH_ID }, {
      $set: { cursor: 2 },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(broken.matchedCount, 1);
    const detected = await harness.claimCurrent("HMF01RDEU");
    assert.equal(detected.reason, "malformed_record");
    assert.equal(detected.sendPermitted, false);
    assert.equal(detected.productionDurable, false);

    await coordinator.deleteMany({});
    harness = createPhase10Harness(coordinator);
    assert.equal((await harness.openBatch()).ok, true);
    const raw = await coordinator.updateOne({ batchId: PHASE10_BATCH_ID, "slots.0.status": "ready" }, {
      $set: {
        "slots.0.status": "request_sent",
        "slots.0.requestSent": true,
        "slots.0.sendCount": 1,
      },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(raw.matchedCount, 1);
    const stored = await coordinator.findOne({ batchId: PHASE10_BATCH_ID });
    assert.equal(phase10ShapeViolation(stored), "");
    const continued = await harness.recordOutcome("KLF03PGEU", "success");
    assert.equal(continued.ok, true);
    assert.equal(continued.sendPermitted, false);
    assert.equal(continued.productionDurable, false);
    assert.equal(continued.executionReady, false);
    assert.equal(continued.batchAuthorized, false);
    assert.equal((await harness.advance("KLF03PGEU")).reason, "completion_unverified");
    const limits = harness.report();
    assert.equal(limits.enabled, false);
    assert.equal(limits.executorConnected, false);
    assert.equal(limits.rawPrivilegedWritesEnforced, false);
    assert.equal(limits.writesIssued, 0);
  });
});
