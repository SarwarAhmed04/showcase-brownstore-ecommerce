import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { phase8ReplayRefusal } from "./utils/giniSmallBatchPhase8.js";
import {
  PHASE9_BATCH_FENCE,
  PHASE9_CANNOT_PROVE,
  PHASE9_COLLECTION_NAME,
  PHASE9_REPLICA_SET_NAME,
  PHASE9_TEST_DATABASE,
  assertIsolatedTestTarget,
  connectIsolatedClient,
  createPhase9Harness,
  createPhase9Replica,
  phase9Report,
  preparePhase9Collection,
} from "./utils/giniSmallBatchPhase9.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourcePath = path.join(root, "server/src/utils/giniSmallBatchPhase9.js");

function closedReport(report) {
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
  assert.equal(report.batchCoordinatorPresent, false);
}

test("phase 9 rejects remote targets and stays unwired", async () => {
  const source = fs.readFileSync(sourcePath, "utf8");
  const index = fs.readFileSync(path.join(root, "server/src/index.js"), "utf8");
  assert.equal(index.includes("giniSmallBatchPhase9"), false);
  assert.equal(source.includes("process.env"), false);
  assert.equal(source.includes("mongoose"), false);
  assert.equal(source.includes("performGini"), false);
  assert.equal(source.includes("mongodb+srv"), false);
  for (const method of ["PUT", "POST", "PATCH", "DELETE"]) assert.equal(source.includes(`"${method}"`), false);
  process.env.MONGODB_URI = "mongodb+srv://example.mongodb.net/brownstore";
  process.env.MONGO_URL = "mongodb://10.1.1.1:27017/production";
  try {
    assert.throws(() => assertIsolatedTestTarget(undefined, PHASE9_TEST_DATABASE), /test_uri_required/);
    assert.throws(() => assertIsolatedTestTarget(process.env.MONGODB_URI, PHASE9_TEST_DATABASE), /remote_uri_rejected/);
    assert.throws(() => assertIsolatedTestTarget(process.env.MONGO_URL, PHASE9_TEST_DATABASE), /remote_uri_rejected/);
    assert.throws(() => assertIsolatedTestTarget("mongodb://example.com:27019/gini_phase9_isolated?replicaSet=giniPhase9", PHASE9_TEST_DATABASE), /remote_uri_rejected/);
    assert.throws(() => assertIsolatedTestTarget("mongodb://user:secret@127.0.0.1:27099/gini_phase9_isolated?replicaSet=giniPhase9", PHASE9_TEST_DATABASE), /remote_uri_rejected/);
    assert.throws(() => assertIsolatedTestTarget("mongodb://127.0.0.1:27017/gini_phase9_isolated?replicaSet=giniPhase9", PHASE9_TEST_DATABASE), /default_port_rejected/);
    assert.throws(() => assertIsolatedTestTarget("mongodb://127.0.0.1:27111/brownstore?replicaSet=giniPhase9", PHASE9_TEST_DATABASE), /remote_uri_rejected/);
    assert.throws(() => assertIsolatedTestTarget("mongodb://127.0.0.1:27111/gini_phase9_isolated", PHASE9_TEST_DATABASE), /replica_set_required/);
  } finally {
    delete process.env.MONGODB_URI;
    delete process.env.MONGO_URL;
  }
  const report = phase9Report({ executionReady: true, writesIssued: 4, productionPersistenceConnected: true, isolatedTestWrites: 2 });
  closedReport(report);
  assert.equal(report.isolatedTestWrites, 2);
  assert.equal(report.batchCoordinatorPresent, false);
  assert.equal(report.batchFence, PHASE9_BATCH_FENCE);
  assert.equal(PHASE9_BATCH_FENCE.includes("durable batch coordinator"), true);
  assert.equal(PHASE9_BATCH_FENCE.includes("not production durability"), true);
  assert.equal(PHASE9_CANNOT_PROVE.some((item) => item.includes("network partition")), true);
  assert.equal(PHASE9_CANNOT_PROVE.some((item) => item.includes("one-member replica set")), true);
  assert.equal(phase8ReplayRefusal("NJ---138"), "completed_pilot_replay_refused");
  assert.equal(phase8ReplayRefusal("TSF01PBEU"), "completed_pilot_replay_refused");

  const allowed = [37119];
  const valid = `mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`;
  const accepted = assertIsolatedTestTarget(valid, PHASE9_TEST_DATABASE, allowed);
  assert.equal(accepted.port, 37119);
  assert.equal(accepted.host, "127.0.0.1");
  assert.equal(accepted.replicaSet, PHASE9_REPLICA_SET_NAME);
  assert.throws(() => assertIsolatedTestTarget(valid, PHASE9_TEST_DATABASE), /test_port_required/);
  assert.throws(() => assertIsolatedTestTarget(valid, PHASE9_TEST_DATABASE, [37119, 37120]), /test_port_required/);
  assert.throws(() => assertIsolatedTestTarget(valid, PHASE9_TEST_DATABASE, [27017]), /default_port_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37120/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /port_not_allowed/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:027017/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /default_port_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:027018/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /default_port_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:27018/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /default_port_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /default_port_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37119:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /port_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:65536/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /port_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://localhost:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /remote_uri_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://[::1]:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /remote_uri_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37119,127.0.0.1:37120/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /multiple_hosts_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:%32%37%30%31%37/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /remote_uri_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?appName=replicaSet=`, PHASE9_TEST_DATABASE, allowed), /replica_set_required/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?replicaSet=`, PHASE9_TEST_DATABASE, allowed), /replica_set_required/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}&replicaSet=${PHASE9_REPLICA_SET_NAME}`, PHASE9_TEST_DATABASE, allowed), /replica_set_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?replicaSet=testset`, PHASE9_TEST_DATABASE, allowed), /replica_set_rejected/);
  assert.throws(() => assertIsolatedTestTarget(`mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}&directConnection=true`, PHASE9_TEST_DATABASE, allowed), /replica_set_rejected/);

  const padded = `mongodb://127.0.0.1:027017/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`;
  const paddedView = new MongoClient(padded, { serverSelectionTimeoutMS: 200, retryWrites: false, monitorCommands: false });
  assert.equal(paddedView.options.hosts[0].port, 27017);
  assert.equal(paddedView.options.hosts.length, 1);
  const disguised = `mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?appName=replicaSet=`;
  const disguisedView = new MongoClient(disguised, { serverSelectionTimeoutMS: 200, retryWrites: false, monitorCommands: false });
  assert.equal(disguisedView.options.replicaSet, undefined);
  assert.equal(disguisedView.options.hosts.length, 1);
  await paddedView.close();
  await disguisedView.close();
});

describe("phase 9 isolated replica set", { concurrency: 1, timeout: 240000 }, () => {
  let replica;
  let primary;
  let skus;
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
    assert.deepEqual(hello.hosts, [`127.0.0.1:${replica.port}`]);
    assert.equal(hello.primary, `127.0.0.1:${replica.port}`);
    skus = await preparePhase9Collection(primary.db);
    harness = createPhase9Harness(skus);
  });

  after(async () => {
    if (primary?.client) await primary.client.close();
    if (replica?.replica) await replica.replica.stop();
  });

  test("unique indexes and majority writes reject a second identity", async () => {
    await skus.deleteMany({});
    const indexes = await skus.indexes();
    for (const name of ["sku_unique", "skuKey_unique", "productId_unique", "giniProductId_unique", "jobId_sparse_unique"]) {
      const index = indexes.find((item) => item.name === name);
      assert.equal(index?.unique, true);
    }
    assert.equal(indexes.find((item) => item.name === "jobId_sparse_unique")?.sparse, true);
    const inserted = await harness.insertDenied("KLF03PGEU");
    assert.equal(inserted.isolatedMajorityAcknowledged, true);
    assert.equal(inserted.productionDurable, false);
    assert.equal(inserted.sendPermitted, false);
    const duplicate = await harness.insertDenied("KLF03PGEU");
    assert.equal(duplicate.reason, "duplicate_key");
    assert.equal(await skus.countDocuments({}), 1);
    await assert.rejects(
      skus.insertOne({
        sku: "KLF03CHMEU",
        skuKey: "klf03chmeu",
        productId: "6ad7963ddd26f959d462f8e7",
        giniProductId: "599060",
        granted: false,
        requestSent: false,
        sendCount: 0,
        reconcileReads: 0,
        status: "locked",
      }),
      (error) => error.code === 11000,
    );
    await assert.rejects(
      skus.insertOne({
        sku: "KLF03CHMEU",
        skuKey: "klf03chmeu",
        productId: "6ad7963ddd26f959d462f8ec",
        giniProductId: "599060",
        granted: true,
        requestSent: false,
        sendCount: 0,
        reconcileReads: 0,
        status: "locked",
      }),
      (error) => error.code === 121,
    );
    assert.equal((await harness.insertDenied("NJ---138")).reason, "completed_pilot_replay_refused");
    assert.equal((await harness.insertDenied("TSF01PBEU")).reason, "completed_pilot_replay_refused");
    assert.equal(await skus.countDocuments({ sku: { $in: ["NJ---138", "TSF01PBEU"] } }), 0);
  });

  test("one request-sent claim wins across independent clients and reconnect", async () => {
    await skus.deleteMany({});
    assert.equal((await harness.insertDenied("KLF03CHMEU")).ok, true);
    const second = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    const other = createPhase9Harness(second.skus);
    const [firstClaim, secondClaim] = await Promise.all([
      harness.claimRequestSent("KLF03CHMEU"),
      other.claimRequestSent("KLF03CHMEU"),
    ]);
    const wins = [firstClaim, secondClaim].filter((item) => item.ok === true);
    const losses = [firstClaim, secondClaim].filter((item) => item.ok !== true);
    assert.equal(wins.length, 1);
    assert.equal(losses.length, 1);
    assert.equal(wins[0].sendPermitted, false);
    assert.equal(wins[0].durableClaim, false);
    assert.equal(wins[0].productionDurable, false);
    assert.equal(wins[0].isolatedMajorityAcknowledged, true);
    await second.client.close();
    await primary.client.close();
    primary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    skus = primary.skus;
    harness = createPhase9Harness(skus);
    const saved = await skus.findOne({ sku: "KLF03CHMEU" }, { readConcern: { level: "majority" } });
    assert.equal(saved.requestSent, true);
    assert.equal(saved.sendCount, 1);
    const again = await harness.claimRequestSent("KLF03CHMEU");
    assert.equal(again.reason, "request_already_sent");
    assert.equal(again.sendPermitted, false);
    assert.equal((await harness.rollbackSent()).reason, "request_already_sent");
    assert.equal((await harness.changeIdentity()).reason, "identity_conflict");
    const reread = await skus.findOne({ sku: "KLF03CHMEU" });
    assert.equal(reread.requestSent, true);
    assert.equal(reread.skuKey, "klf03chmeu");
    assert.equal(reread.giniProductId, "599060");
  });

  test("an open fence and an ambiguous acknowledgement do not authorize a retry", async () => {
    await skus.deleteMany({});
    assert.equal((await harness.insertDenied("HMF01RDEU")).ok, true);
    const started = await skus.updateOne({ sku: "HMF01RDEU", status: "locked", requestSent: false }, {
      $set: { claimAttemptId: "job-HMF01RDEU", status: "claim_started" },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(started.acknowledged, true);
    assert.equal(started.matchedCount, 1);
    await primary.client.close();
    primary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    skus = primary.skus;
    harness = createPhase9Harness(skus);
    const interrupted = await harness.claimRequestSent("HMF01RDEU");
    assert.equal(interrupted.reason, "claim_outcome_unresolved");
    assert.equal(interrupted.sendPermitted, false);
    assert.equal((await skus.findOne({ sku: "HMF01RDEU" })).requestSent, false);

    await skus.deleteMany({});
    harness = createPhase9Harness(skus);
    assert.equal((await harness.insertDenied("KLF03PGEU")).ok, true);
    const fenced = await skus.updateOne({ sku: "KLF03PGEU", status: "locked", requestSent: false }, {
      $set: { claimAttemptId: "job-KLF03PGEU", status: "claim_started" },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(fenced.acknowledged, true);
    const fresh = createPhase9Harness(skus);
    const ambiguous = await fresh.commitUnsatisfiable("KLF03PGEU");
    assert.equal(ambiguous.ambiguous, true);
    assert.equal(ambiguous.reason, "write_outcome_unknown");
    assert.equal(ambiguous.sendPermitted, false);
    assert.equal(ambiguous.durableClaim, false);
    await primary.client.close();
    primary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    skus = primary.skus;
    harness = createPhase9Harness(skus);
    const afterAmbiguous = await skus.findOne({ sku: "KLF03PGEU" }, { readConcern: { level: "majority" } });
    const retry = await harness.claimRequestSent("KLF03PGEU");
    assert.equal(retry.sendPermitted, false);
    assert.equal(retry.durableClaim, false);
    assert.equal(retry.ok, false);
    if (afterAmbiguous.requestSent === true) assert.equal(retry.reason, "request_already_sent");
    else assert.equal(retry.reason, "claim_outcome_unresolved");
    assert.equal((await skus.findOne({ sku: "KLF03PGEU" })).sendCount <= 1, true);
    const rival = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    try {
      const rivalHarness = createPhase9Harness(rival.skus);
      const rivalClaim = await rivalHarness.claimRequestSent("KLF03PGEU");
      assert.equal(rivalClaim.ok, false);
      assert.equal(rivalClaim.sendPermitted, false);
      assert.equal(rivalClaim.durableClaim, false);
      assert.equal(rivalClaim.productionDurable, false);
    } finally {
      await rival.client.close();
    }
    const once = await harness.reconcile("KLF03PGEU");
    const twice = await harness.reconcile("KLF03PGEU");
    assert.equal(once.secondSendRefused, true);
    assert.equal(once.sendPermitted, false);
    assert.equal(twice.secondSendRefused, true);
    assert.equal(twice.sendPermitted, false);
    if (afterAmbiguous.requestSent === true) {
      assert.equal(once.reads, 1);
      assert.equal(twice.reason, "already_reconciled");
    } else {
      assert.equal(once.reason, "claim_outcome_unresolved");
      assert.equal(twice.reason, "claim_outcome_unresolved");
    }
    assert.equal((await skus.findOne({ sku: "KLF03PGEU" })).sendCount <= 1, true);
  });

  test("reconciliation is once, outcomes are atomic, and later SKUs stay stopped", async () => {
    await skus.deleteMany({});
    for (const sku of ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]) {
      assert.equal((await harness.insertDenied(sku)).ok, true);
    }
    assert.equal((await harness.claimRequestSent("KLF03PGEU")).ok, true);
    const first = await harness.reconcile("KLF03PGEU");
    const second = await harness.reconcile("KLF03PGEU");
    assert.equal(first.reads, 1);
    assert.equal(first.secondSendRefused, true);
    assert.equal(second.reason, "already_reconciled");
    await primary.client.close();
    primary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    skus = primary.skus;
    harness = createPhase9Harness(skus);
    assert.equal((await harness.reconcile("KLF03PGEU")).reason, "already_reconciled");
    assert.equal((await skus.findOne({ sku: "KLF03PGEU" })).reconcileReads, 1);

    const session = primary.client.startSession();
    try {
      await session.withTransaction(async () => {
        await skus.updateOne({ sku: "KLF03PGEU", outcome: null }, {
          $set: { outcome: "success", outcomeCommit: "committed", status: "completed" },
        }, { session });
        throw new Error("force_abort");
      });
      assert.fail("transaction_should_abort");
    } catch (error) {
      assert.equal(error.message, "force_abort");
    } finally {
      await session.endSession();
    }
    assert.equal((await skus.findOne({ sku: "KLF03PGEU" })).outcome, null);
    const recorded = await harness.recordOutcome("KLF03PGEU", "uncertain");
    assert.equal(recorded.ok, true);
    assert.equal(recorded.productionDurable, false);
    assert.equal(recorded.sendPermitted, false);
    const saved = await skus.findOne({ sku: "KLF03PGEU" });
    assert.equal(saved.outcome, "uncertain");
    assert.equal(saved.outcomeCommit, "committed");
    assert.equal(saved.status, "uncertain");
    const later = await harness.claimRequestSent("KLF03CHMEU");
    assert.equal(later.reason, "earlier_sku_unresolved");
    assert.equal(later.sendPermitted, false);
    assert.equal((await skus.findOne({ sku: "KLF03CHMEU" })).requestSent, false);
    const fencedLater = await skus.updateOne({ sku: "KLF03CHMEU", status: "locked", requestSent: false }, {
      $set: { claimAttemptId: "job-KLF03CHMEU", status: "claim_started" },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(fencedLater.matchedCount, 1);
    const helper = await harness.commitUnsatisfiable("KLF03CHMEU");
    assert.equal(helper.reason, "earlier_sku_unresolved");
    assert.equal(helper.ambiguous, undefined);
    assert.equal(helper.sendPermitted, false);
    assert.equal(helper.durableClaim, false);
    assert.equal(helper.productionDurable, false);
    const untouched = await skus.findOne({ sku: "KLF03CHMEU" });
    assert.equal(untouched.requestSent, false);
    assert.equal(untouched.sendCount, 0);
    assert.equal(untouched.status, "claim_started");
    assert.equal((await harness.recordOutcome("KLF03CHMEU", "uncertain")).reason, "earlier_sku_unresolved");
    const laterReconcile = await harness.reconcile("KLF03CHMEU");
    assert.equal(laterReconcile.reason, "earlier_sku_unresolved");
    assert.equal(laterReconcile.secondSendRefused, true);
    assert.equal(laterReconcile.sendPermitted, false);

    const raw = await skus.updateOne({ sku: "HMF01RDEU", requestSent: false }, {
      $set: { requestSent: true, sendCount: 1, status: "request_sent", claimAttemptId: "job-HMF01RDEU" },
    }, { writeConcern: { w: "majority", j: true } });
    assert.equal(raw.matchedCount, 1);
    const limits = harness.report();
    closedReport(limits);
    assert.equal(limits.batchCoordinatorPresent, false);
    assert.equal(limits.writesIssued, 0);
    assert.equal(limits.isolatedTestWrites > 0, true);
    assert.equal(PHASE9_CANNOT_PROVE.includes(limits.cannotProve[3]), true);
  });

  test("an injected collection from another database is refused before writes", async () => {
    const foreignName = "phase9_foreign_rejected";
    const foreignDb = primary.client.db(foreignName);
    const foreign = foreignDb.collection(PHASE9_COLLECTION_NAME);
    assert.throws(() => createPhase9Harness(foreign), /test_database_required/);
    assert.throws(() => createPhase9Harness(primary.db.collection("not_skus")), /collection_rejected/);
    assert.throws(() => createPhase9Harness({
      dbName: PHASE9_TEST_DATABASE,
      collectionName: PHASE9_COLLECTION_NAME,
      namespace: `${PHASE9_TEST_DATABASE}.${PHASE9_COLLECTION_NAME}`,
      db: primary.db,
      client: primary.client,
      insertOne() { throw new Error("injected_write"); },
      updateOne() { throw new Error("injected_write"); },
    }), /collection_rejected/);
    await assert.rejects(
      () => preparePhase9Collection(foreignDb),
      (error) => error.message === "test_database_required",
    );
    assert.equal((await foreignDb.listCollections().toArray()).length, 0);
    assert.equal(primary.db.databaseName, PHASE9_TEST_DATABASE);
    assert.notEqual(primary.client.db().databaseName, "test");
    assert.equal(primary.client.db().databaseName, PHASE9_TEST_DATABASE);
  });

  test("a standalone topology is refused before any collection write", async () => {
    const { MongoMemoryServer } = await import("mongodb-memory-server");
    const standalone = await MongoMemoryServer.create({
      instance: { ip: "127.0.0.1", dbName: PHASE9_TEST_DATABASE },
    });
    let port = 0;
    try {
      port = standalone.instanceInfo.port;
      if (port === 27017 || port === 27018) throw new Error("default_port_rejected");
      const uri = `mongodb://127.0.0.1:${port}/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`;
      await assert.rejects(
        () => connectIsolatedClient(uri, [port]),
        (error) => error.message === "standalone_rejected" || error.message === "replica_topology_rejected",
      );
      const probe = new MongoClient(standalone.getUri(PHASE9_TEST_DATABASE), {
        directConnection: true,
        retryWrites: false,
        serverSelectionTimeoutMS: 4000,
        monitorCommands: false,
      });
      await probe.connect();
      try {
        const names = await probe.db(PHASE9_TEST_DATABASE).listCollections({ name: PHASE9_COLLECTION_NAME }).toArray();
        assert.equal(names.length, 0);
      } finally {
        await probe.close();
      }
    } finally {
      await standalone.stop();
    }
  });
});
