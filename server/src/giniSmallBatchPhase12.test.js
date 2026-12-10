import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { phase8ReplayRefusal, SMALL_BATCH_PHASE8_CANDIDATES } from "./utils/giniSmallBatchPhase8.js";
import {
  PHASE9_REPLICA_SET_NAME,
  PHASE9_TEST_DATABASE,
  connectIsolatedClient,
  createPhase9Replica,
} from "./utils/giniSmallBatchPhase9.js";
import {
  PHASE12_AUDIT_COLLECTION,
  PHASE12_BATCH_ID,
  PHASE12_COORDINATOR_COLLECTION,
  PHASE12_RECOVERY_PROTOCOL,
  PHASE12_SKU_COLLECTION,
  createPhase12Adapter,
  executePhase12Batch,
  externalSendPermitted,
  phase12Report,
  phase12SyntheticFixture,
  preparePhase12Collections,
  validatePhase12Fixture,
} from "./utils/giniSmallBatchPhase12.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourcePath = path.join(root, "server/src/utils/giniSmallBatchPhase12.js");
const SKUS = ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"];

function filesIn(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) filesIn(full, found);
    else if (entry.name.endsWith(".js")) found.push(full);
  }
  return found;
}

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
  assert.equal(report.productionDurable, false);
  assert.equal(report.batchCoordinatorPresent, false);
  assert.equal(report.oneMemberMajorityIsProductionDurability, false);
}

test("phase 12 stays unwired and rejects unverified clients before collection work", async () => {
  const source = fs.readFileSync(sourcePath, "utf8");
  const index = fs.readFileSync(path.join(root, "server/src/index.js"), "utf8");
  const packageJson = fs.readFileSync(path.join(root, "server/package.json"), "utf8");
  assert.equal(index.includes("giniSmallBatchPhase12"), false);
  assert.equal(/from "\.\/giniSmallBatchPhase(?!8\.js|9\.js)/.test(source), false);
  assert.equal(source.includes("process.env"), false);
  assert.equal(source.includes("mongoose"), false);
  assert.equal(source.includes("performGini"), false);
  assert.equal(source.includes("fetch("), false);
  assert.equal(source.includes("function grant"), false);
  assert.equal(source.includes("mongodb+srv"), false);
  for (const method of ["PUT", "POST", "PATCH", "DELETE"]) assert.equal(source.includes(`"${method}"`), false);
  for (const file of filesIn(path.join(root, "server/src"))) {
    if (file === sourcePath || file.endsWith("giniSmallBatchPhase12.test.js")) continue;
    assert.equal(fs.readFileSync(file, "utf8").includes("giniSmallBatchPhase12"), false);
  }
  assert.equal(packageJson.split("giniSmallBatchPhase12.test.js").length, 2);
  assert.equal(externalSendPermitted(), false);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("not an atomic execution fence"), true);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("not retried"), true);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("one shot"), true);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("at-most-once"), true);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("not exactly-once"), true);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("not fresh verification"), true);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("not production durability"), true);
  assert.equal(PHASE12_RECOVERY_PROTOCOL.includes("no grant"), true);
  const report = phase12Report({
    readOnly: false,
    writesIssued: 4,
    executionReady: true,
    batchAuthorized: true,
    sendPermitted: true,
    productionDurable: true,
    batchCoordinatorPresent: true,
    enabled: true,
  });
  closedReport(report);
  assert.equal(validatePhase12Fixture(SMALL_BATCH_PHASE8_CANDIDATES[0]), "freshness_missing");
  assert.equal(phase8ReplayRefusal("NJ---138"), "completed_pilot_replay_refused");
  assert.equal(phase8ReplayRefusal("TSF01PBEU"), "completed_pilot_replay_refused");
  assert.equal(validatePhase12Fixture({ sku: "NJ---138", mock: true, label: "phase12-synthetic-verification-fixture", freshLocalRead: true, freshLiveRead: true }), "completed_pilot_replay_refused");
  let network = 0;
  const denied = executePhase12Batch({
    batchAuthorized: true,
    updateAuthorization: true,
    granted: true,
    transport: { send() { network += 1; }, connected: true },
    verification: SMALL_BATCH_PHASE8_CANDIDATES[0],
  });
  closedReport(denied);
  assert.equal(denied.reason, "authorization_denied");
  assert.equal(denied.authorizations.every((row) => row.granted === false && row.freshLocalVerified === false), true);
  assert.equal(network, 0);
  assert.deepEqual(SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => [candidate.sku, candidate.giniProductId]), [
    ["KLF03PGEU", "599059"],
    ["KLF03CHMEU", "599060"],
    ["HMF01RDEU", "599061"],
  ]);

  const calls = [];
  const client = new MongoClient(`mongodb://127.0.0.1:37119/${PHASE9_TEST_DATABASE}?replicaSet=${PHASE9_REPLICA_SET_NAME}`, {
    retryWrites: true,
    serverSelectionTimeoutMS: 200,
    monitorCommands: false,
  });
  const db = client.db(PHASE9_TEST_DATABASE);
  db.listCollections = () => { calls.push("listCollections"); throw new Error("unexpected_list"); };
  db.createCollection = () => { calls.push("createCollection"); throw new Error("unexpected_create"); };
  db.command = () => { calls.push("command"); throw new Error("unexpected_command"); };
  try {
    await assert.rejects(() => preparePhase12Collections(db), /retry_writes_rejected/);
    assert.deepEqual(calls, []);
    await assert.rejects(() => preparePhase12Collections({
      databaseName: PHASE9_TEST_DATABASE,
      listCollections() { calls.push("listCollections"); },
      createCollection() { calls.push("createCollection"); },
    }), /test_database_required|collection_rejected/);
    assert.deepEqual(calls, []);
  } finally {
    await client.close();
  }
});

describe("phase 12 isolated coordinator and sku transactions", { concurrency: 1, timeout: 240000 }, () => {
  let replica;
  let primary;
  let secondary;
  let handles;

  before(async () => {
    try {
      replica = await createPhase9Replica();
    } catch (error) {
      throw new Error(`isolated_replica_unavailable:${error?.name || "startup_failed"}`);
    }
    primary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    secondary = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    const hello = await primary.db.command({ hello: 1 });
    assert.equal(hello.setName, PHASE9_REPLICA_SET_NAME);
    assert.equal(hello.primary, `127.0.0.1:${replica.port}`);
    handles = await preparePhase12Collections(primary.db);
  });

  after(async () => {
    if (primary?.client) await primary.client.close();
    if (secondary?.client) await secondary.client.close();
    if (replica?.replica) await replica.replica.stop();
  });

  async function reset() {
    await handles.coordinator.deleteMany({});
    await handles.skus.deleteMany({});
    await handles.audit.deleteMany({});
  }

  async function opened() {
    await reset();
    const adapter = await createPhase12Adapter(primary.db);
    assert.equal((await adapter.openBatch()).ok, true);
    return adapter;
  }

  test("one transaction wins the claim and a pre-read is not the fence", async () => {
    const left = await opened();
    const right = await createPhase12Adapter(secondary.db);
    const leftSnap = await left.readCoordinatorSnapshot();
    const rightSnap = await right.readCoordinatorSnapshot();
    assert.equal(leftSnap.atomic, false);
    assert.equal(leftSnap.version, rightSnap.version);
    const [first, second] = await Promise.all([
      left.claimCurrent("KLF03PGEU"),
      right.claimCurrent("KLF03PGEU"),
    ]);
    const wins = [first, second].filter((result) => result.ok);
    assert.equal(wins.length, 1);
    assert.equal([first, second].some((result) => result.reason === "claim_conflict" || result.reason === "claim_outcome_unresolved"), true);
    assert.equal(await handles.audit.countDocuments({ action: "claim" }), 1);
    assert.equal(left.syntheticCalls().length + right.syntheticCalls().length, 0);
    const stored = await left.document();
    assert.equal(stored.docs[0].status, "claim_started");
    assert.equal(stored.docs[0].coordinatorVersion, stored.batch.version);
    assert.equal((await left.claimCurrent("KLF03PGEU", { jobId: "other-job" })).reason, "duplicate_job");
    assert.equal((await left.expireLease()).reason, "lease_expiry_rejected");
    assert.equal((await left.document()).docs[0].claimAttemptId, stored.docs[0].claimAttemptId);
    closedReport(left.report());
    assert.ok(left.report().isolatedTestWrites > 0);
    assert.equal(left.report().writesIssued, 0);
  });

  test("an aborted claim writes neither document", async () => {
    const adapter = await opened();
    const aborted = await adapter.abortClaimAfterCoordinatorWrite("KLF03PGEU");
    assert.equal(aborted.reason, "aborted_before_sku_write");
    assert.equal(await handles.audit.countDocuments({ action: "claim" }), 0);
    const stored = await adapter.document();
    assert.equal(stored.batch.version, 0);
    assert.equal(stored.docs[0].status, "ready");
    assert.equal(stored.docs[1].status, "ready");
    assert.equal(adapter.syntheticCalls().length, 0);
  });

  test("unknown commit, restart, timeout, and reconciliation do not dispatch again", async () => {
    const adapter = await opened();
    const fixture = phase12SyntheticFixture("KLF03PGEU");
    assert.equal((await adapter.runSyntheticAttempt("KLF03PGEU", SMALL_BATCH_PHASE8_CANDIDATES[0])).reason, "freshness_missing");
    assert.equal(adapter.syntheticCalls().length, 0);
    assert.equal((await adapter.changeIdentity()).reason, "identity_conflict");
    const unknown = await adapter.unknownFence("KLF03PGEU", fixture);
    assert.equal(unknown.reason, "write_outcome_unknown");
    assert.equal(unknown.sendPermitted, false);
    assert.equal(adapter.syntheticCalls().length, 0);
    const hidden = await adapter.document();
    assert.equal(hidden.docs[0].requestSent, true);
    assert.equal(hidden.docs[0].dispatchGeneration, 1);
    assert.equal(hidden.batch.slots[0].dispatchConsumed, true);
    const restarted = await createPhase12Adapter(primary.db);
    assert.equal((await restarted.noteSyntheticDispatch("KLF03PGEU", fixture)).reason, "request_already_sent");
    assert.equal((await restarted.runSyntheticAttempt("KLF03CHMEU", phase12SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
    assert.equal(restarted.syntheticCalls().length, 0);
    const reconciled = await restarted.reconcile("KLF03PGEU");
    assert.equal(reconciled.reason, "second_send_refused");
    assert.equal(reconciled.reads, 1);
    assert.equal((await restarted.reconcile("KLF03PGEU")).reason, "already_reconciled");
    const reconnected = await connectIsolatedClient(replica.uri, replica.allowedPorts);
    try {
      const recovered = await createPhase12Adapter(reconnected.db);
      assert.equal((await recovered.noteSyntheticDispatch("KLF03PGEU", fixture)).reason, "request_already_sent");
      assert.equal((await recovered.reconcile("KLF03PGEU")).reason, "already_reconciled");
      assert.equal(recovered.syntheticCalls().length, 0);
    } finally {
      await reconnected.client.close();
    }
  });

  test("a fence without transmission is not resent, and a later sku waits", async () => {
    const adapter = await opened();
    const fixture = phase12SyntheticFixture("KLF03PGEU");
    assert.equal((await adapter.crashBeforeDispatch("KLF03PGEU", fixture)).reason, "crashed_before_dispatch");
    assert.equal(adapter.syntheticCalls().length, 0);
    let restarted = await createPhase12Adapter(primary.db);
    assert.equal((await restarted.noteSyntheticDispatch("KLF03PGEU", fixture)).reason, "dispatch_not_proven");
    assert.equal((await restarted.commitDispatchFence("KLF03PGEU")).reason, "dispatch_not_proven");
    assert.equal(restarted.syntheticCalls().length, 0);

    await reset();
    const fenced = await createPhase12Adapter(primary.db);
    assert.equal((await fenced.openBatch()).ok, true);
    assert.equal((await fenced.crashAfterFence("KLF03PGEU", fixture)).reason, "crashed_after_fence");
    assert.equal(fenced.syntheticCalls().length, 0);
    const afterFence = await fenced.document();
    assert.equal(afterFence.docs[0].dispatchGeneration, 1);
    restarted = await createPhase12Adapter(secondary.db);
    assert.equal((await restarted.noteSyntheticDispatch("KLF03PGEU", fixture)).reason, "request_already_sent");
    assert.equal((await restarted.runSyntheticAttempt("KLF03CHMEU", phase12SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
    assert.equal(restarted.syntheticCalls().length, 0);

    await reset();
    const partial = await createPhase12Adapter(primary.db);
    assert.equal((await partial.openBatch()).ok, true);
    assert.equal((await partial.runSyntheticAttempt("KLF03CHMEU", phase12SyntheticFixture("KLF03CHMEU"))).reason, "sku_order_violation");
    const first = await partial.runSyntheticAttempt("KLF03PGEU", fixture);
    assert.equal(first.ok, true);
    assert.equal(first.sendPermitted, false);
    assert.equal(partial.syntheticCalls().length, 1);
    assert.deepEqual(partial.syntheticCalls()[0].body, { price: 412500 });
    assert.deepEqual(Object.keys(partial.syntheticCalls()[0].body), ["price"]);
    assert.equal((await partial.noteSyntheticDispatch("KLF03PGEU", fixture)).reason, "request_already_sent");
    assert.equal((await partial.advance("KLF03PGEU")).reason, "completion_unverified");
    assert.equal((await partial.confirmSynthetic("KLF03PGEU")).ok, true);
    assert.equal((await partial.advance("KLF03PGEU")).ok, true);
    const timeout = await partial.runSyntheticAttempt("KLF03CHMEU", phase12SyntheticFixture("KLF03CHMEU"), "timeout");
    assert.equal(timeout.stopBatch, true);
    assert.equal((await partial.runSyntheticAttempt("HMF01RDEU", phase12SyntheticFixture("HMF01RDEU"))).reason, "earlier_sku_unresolved");
    assert.equal(partial.syntheticCalls().length, 2);
    assert.deepEqual(partial.syntheticCalls().map((entry) => entry.sku), ["KLF03PGEU", "KLF03CHMEU"]);
    const blocked = await createPhase12Adapter(secondary.db);
    assert.equal((await blocked.noteSyntheticDispatch("HMF01RDEU", phase12SyntheticFixture("HMF01RDEU"))).reason, "earlier_sku_unresolved");
    assert.equal(blocked.syntheticCalls().length, 0);
    closedReport(partial.report());
  });

  test("uncertainty and a stale coordinator version stay closed", async () => {
    const adapter = await opened();
    const uncertain = await adapter.runSyntheticAttempt("KLF03PGEU", phase12SyntheticFixture("KLF03PGEU"), "uncertain");
    assert.equal(uncertain.stopBatch, true);
    assert.equal(uncertain.sendPermitted, false);
    const stored = await adapter.document();
    assert.equal(stored.batch.sealed, true);
    assert.equal(stored.batch.sealReason, "earlier_sku_uncertain");
    assert.equal(stored.docs[0].status, "uncertain");
    assert.equal((await adapter.runSyntheticAttempt("KLF03CHMEU", phase12SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
    assert.equal((await adapter.runSyntheticAttempt("HMF01RDEU", phase12SyntheticFixture("HMF01RDEU"))).reason, "earlier_sku_unresolved");
    assert.equal(adapter.syntheticCalls().length, 1);
    const restarted = await createPhase12Adapter(secondary.db);
    assert.equal((await restarted.noteSyntheticDispatch("KLF03CHMEU", phase12SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
    assert.equal(restarted.syntheticCalls().length, 0);

    await reset();
    const fresh = await createPhase12Adapter(primary.db);
    assert.equal((await fresh.openBatch()).ok, true);
    await handles.coordinator.updateOne({ batchId: PHASE12_BATCH_ID }, { $set: { version: 4 } });
    assert.equal((await fresh.claimCurrent("KLF03PGEU")).reason, "conflicting_state");
    assert.equal(fresh.syntheticCalls().length, 0);
  });

  test("corrupted identity and partial outcomes fail closed", async () => {
    const adapter = await opened();
    await handles.skus.updateOne({ sku: "KLF03PGEU" }, { $set: { productId: "forged-product" } });
    assert.equal((await adapter.claimCurrent("KLF03PGEU")).reason, "identity_conflict");
    assert.equal(adapter.syntheticCalls().length, 0);
    await handles.skus.updateOne({ sku: "KLF03PGEU" }, { $set: { productId: "6ad7963ddd26f959d462f8e7", outcome: "success" } });
    assert.equal((await adapter.claimCurrent("KLF03PGEU")).reason, "partial_outcome");
    assert.equal(adapter.syntheticCalls().length, 0);
    assert.equal((await adapter.noteSyntheticDispatch("KLF03PGEU", phase12SyntheticFixture("KLF03PGEU", {
      force: true,
      dispatchGeneration: 0,
    }))).reason, "dispatch_bypass_rejected");
    assert.equal(await handles.coordinator.countDocuments({}), 1);
    assert.equal(await handles.skus.countDocuments({}), 3);
    assert.equal(handles.coordinator.collectionName, PHASE12_COORDINATOR_COLLECTION);
    assert.equal(handles.skus.collectionName, PHASE12_SKU_COLLECTION);
    assert.equal(handles.audit.collectionName, PHASE12_AUDIT_COLLECTION);
    assert.deepEqual(SKUS, SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => candidate.sku));
  });
});
