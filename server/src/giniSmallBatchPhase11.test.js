import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { phase8ReplayRefusal, SMALL_BATCH_PHASE8_CANDIDATES } from "./utils/giniSmallBatchPhase8.js";
import {
  PHASE11_BLOCKERS,
  PHASE11_RECOVERY_PROTOCOL,
  createPhase11FakePersistence,
  createPhase11FakeTransport,
  createPhase11Harness,
  executePhase11Batch,
  externalSendPermitted,
  phase11Report,
  phase11ShapeViolation,
  phase11SyntheticFixture,
  validatePhase11Fixture,
} from "./utils/giniSmallBatchPhase11.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourcePath = path.join(root, "server/src/utils/giniSmallBatchPhase11.js");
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
  assert.equal(report.syntheticConfirmationIsLiveVerification, false);
}

function pair() {
  const persistence = createPhase11FakePersistence();
  const transport = createPhase11FakeTransport();
  const harness = createPhase11Harness(persistence, transport);
  return { persistence, transport, harness };
}

test("phase 11 stays unwired and denies every execution attempt", () => {
  const source = fs.readFileSync(sourcePath, "utf8");
  const index = fs.readFileSync(path.join(root, "server/src/index.js"), "utf8");
  const packageJson = fs.readFileSync(path.join(root, "server/package.json"), "utf8");
  assert.equal(index.includes("giniSmallBatchPhase11"), false);
  assert.equal(source.includes("process.env"), false);
  assert.equal(source.includes("mongoose"), false);
  assert.equal(source.includes("mongodb"), false);
  assert.equal(source.includes("performGini"), false);
  assert.equal(source.includes("giniProductUpdate"), false);
  assert.equal(source.includes("fetch("), false);
  assert.equal(source.includes("axios"), false);
  assert.equal(source.includes("function grant"), false);
  assert.equal(source.includes("grantAuthorization"), false);
  for (const method of ["PUT", "POST", "PATCH", "DELETE"]) assert.equal(source.includes(`"${method}"`), false);
  for (const file of filesIn(path.join(root, "server/src"))) {
    if (file === sourcePath || file.endsWith("giniSmallBatchPhase11.test.js")) continue;
    assert.equal(fs.readFileSync(file, "utf8").includes("giniSmallBatchPhase11"), false);
  }
  assert.equal(packageJson.split("giniSmallBatchPhase11.test.js").length, 2);
  assert.equal(externalSendPermitted(), false);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("not one transaction"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("not retried"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("one shot"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("not a live verification"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("Historical snapshots are not fresh verification"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("price-only"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("no grant"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("not production durability"), true);
  const report = phase11Report({
    readOnly: false,
    writesIssued: 4,
    executionReady: true,
    batchAuthorized: true,
    updateAuthorization: true,
    productionPersistenceConnected: true,
    enabled: true,
    executorConnected: true,
    sendPermitted: true,
    productionDurable: true,
    batchCoordinatorPresent: true,
  });
  closedReport(report);
  assert.equal(report.mockTransportCalls, 0);
  assert.equal(PHASE11_BLOCKERS.includes("per_sku_grant_not_issued"), true);
  assert.equal(validatePhase11Fixture(SMALL_BATCH_PHASE8_CANDIDATES[0]), "freshness_missing");
  assert.equal(phase8ReplayRefusal("NJ---138"), "completed_pilot_replay_refused");
  assert.equal(phase8ReplayRefusal("TSF01PBEU"), "completed_pilot_replay_refused");
  assert.equal(validatePhase11Fixture({ sku: "NJ---138", mock: true, label: "synthetic-verification-fixture", freshLocalRead: true, freshLiveRead: true }), "completed_pilot_replay_refused");
  assert.equal(validatePhase11Fixture({ sku: "TSF01PBEU", mock: true, label: "synthetic-verification-fixture", freshLocalRead: true, freshLiveRead: true }), "completed_pilot_replay_refused");

  let network = 0;
  const live = {
    kind: "live-client",
    connected: true,
    url: "https://example.invalid/products",
    send() { network += 1; },
  };
  const denied = executePhase11Batch({
    batchAuthorized: true,
    updateAuthorization: true,
    granted: true,
    transport: live,
    verification: SMALL_BATCH_PHASE8_CANDIDATES[0],
  });
  closedReport(denied);
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "authorization_denied");
  assert.equal(denied.authorizations.every((row) => row.granted === false && row.freshLocalVerified === false && row.freshLiveVerified === false), true);
  assert.equal(network, 0);
  assert.deepEqual(SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => candidate.sku), SKUS);
  assert.deepEqual(SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => candidate.giniProductId), ["599059", "599060", "599061"]);
  assert.deepEqual(SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => candidate.plannedPrice), [412500, 317500, 412500]);
  assert.deepEqual(SMALL_BATCH_PHASE8_CANDIDATES.map((candidate) => candidate.quantity), [4, 1, 2]);
});

test("phase 11 rejects unverified adapters before any mutation or transport call", () => {
  const { persistence, transport, harness } = pair();
  let writes = 0;
  let sends = 0;
  assert.throws(() => createPhase11Harness({
    kind: "phase11-fake-persistence",
    connected: false,
    production: false,
    compareAndSet() { writes += 1; },
    insertInitial() { writes += 1; },
  }, transport), /persistence_rejected/);
  assert.throws(() => createPhase11Harness(persistence, {
    kind: "phase11-fake-transport",
    connected: false,
    production: false,
    calls: [],
    script: [],
    send() { sends += 1; },
  }), /transport_rejected/);
  assert.equal(writes, 0);
  assert.equal(sends, 0);
  transport.send = () => { sends += 1; };
  const executed = harness.execute({ batchAuthorized: true, transport });
  assert.equal(executed.reason, "authorization_denied");
  assert.equal(sends, 0);
  assert.equal(transport.calls.length, 0);
  closedReport(harness.report());
});

test("synthetic claims stay ordered, one-shot, and price-only", async () => {
  const { persistence, transport, harness } = pair();
  transport.script.push("success", "success", "success");
  assert.equal((await harness.openBatch()).ok, true);
  assert.equal((await harness.openBatch()).reason, "duplicate_batch");
  const historical = await harness.runSyntheticAttempt("KLF03PGEU", SMALL_BATCH_PHASE8_CANDIDATES[0]);
  assert.equal(historical.reason, "freshness_missing");
  assert.equal(transport.calls.length, 0);
  const mismatch = phase11SyntheticFixture("KLF03PGEU", { productId: "6ad7963ddd26f959d462f8e0" });
  assert.equal((await harness.runSyntheticAttempt("KLF03PGEU", mismatch)).reason, "identity_mismatch");
  const quantity = phase11SyntheticFixture("KLF03PGEU", { quantity: 9 });
  assert.equal((await harness.runSyntheticAttempt("KLF03PGEU", quantity)).reason, "quantity_change_rejected");
  const category = phase11SyntheticFixture("KLF03PGEU", { categoryId: "99" });
  assert.equal((await harness.runSyntheticAttempt("KLF03PGEU", category)).reason, "scope_rejected");
  assert.equal((await harness.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"))).reason, "sku_order_violation");
  assert.equal(transport.calls.length, 0);
  assert.equal((await harness.changeIdentity()).reason, "identity_conflict");
  assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
  assert.equal((await harness.claimCurrent("KLF03PGEU", undefined, "other-job")).reason, "duplicate_job");
  assert.equal(transport.calls.length, 0);
  assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
  assert.equal((await harness.noteMockTransport("KLF03PGEU")).ok, true);
  const first = await harness.recordOutcome("KLF03PGEU", "success");
  assert.equal(first.ok, true);
  assert.equal(first.sendPermitted, false);
  assert.equal(transport.calls.length, 1);
  assert.deepEqual(transport.calls[0].body, { price: 412500 });
  assert.deepEqual(Object.keys(transport.calls[0].body), ["price"]);
  assert.equal(transport.calls[0].network, false);
  const earlyAdvance = await harness.advance("KLF03PGEU");
  assert.equal(earlyAdvance.reason, "completion_unverified");
  const duplicate = await harness.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"));
  assert.equal(duplicate.reason, "request_already_sent");
  assert.equal(transport.calls.length, 1);
  assert.equal((await harness.confirmSyntheticCompletion("KLF03PGEU")).ok, true);
  assert.equal((await harness.confirmSyntheticCompletion("KLF03PGEU")).reason, "already_confirmed");
  assert.equal((await harness.advance("KLF03PGEU")).ok, true);
  const restarted = createPhase11Harness(persistence, transport);
  assert.equal((await restarted.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"))).reason, "completion_unverified");
  assert.equal(transport.calls.length, 1);
  assert.equal((await harness.advance("KLF03PGEU")).reason, "already_advanced");
  const second = await harness.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"));
  assert.equal(second.ok, true);
  assert.deepEqual(transport.calls[1].body, { price: 317500 });
  const thirdBlocked = await harness.runSyntheticAttempt("HMF01RDEU", phase11SyntheticFixture("HMF01RDEU"));
  assert.equal(thirdBlocked.reason, "earlier_sku_unresolved");
  assert.equal(transport.calls.length, 2);
  const doc = await harness.document();
  assert.equal(doc.slots[0].confirmed, true);
  assert.equal(doc.slots[1].requestSent, true);
  assert.equal(doc.slots[1].confirmed, false);
  assert.equal(doc.slots[2].status, "ready");
  assert.equal(doc.cursor, 1);
  closedReport(harness.report());
  assert.equal(harness.report().writesIssued, 0);
  assert.ok(harness.report().mockTransportCalls > 0);
  assert.ok(harness.report().mockPersistenceWrites > 1);
});

test("concurrent claims, stale versions, crashes, and restarts do not send twice", async () => {
  const persistence = createPhase11FakePersistence();
  const transport = createPhase11FakeTransport();
  transport.script.push("success", "success");
  const first = createPhase11Harness(persistence, transport);
  const rival = createPhase11Harness(persistence, transport);
  assert.equal((await first.openBatch()).ok, true);
  const [left, right] = await Promise.all([
    first.claimCurrent("KLF03PGEU"),
    rival.claimCurrent("KLF03PGEU"),
  ]);
  const winner = left.ok ? first : rival;
  const loser = left.ok ? rival : first;
  assert.equal([left, right].filter((result) => result.ok).length, 1);
  assert.equal((await loser.claimCurrent("KLF03PGEU", 0)).reason, "stale_version");
  assert.equal((await loser.commitRequestSent("KLF03PGEU")).reason, "claim_outcome_unresolved");
  assert.equal((await winner.commitRequestSent("KLF03PGEU")).ok, true);
  assert.equal((await winner.noteMockTransport("KLF03PGEU")).ok, true);
  assert.equal(transport.calls.length, 1);
  assert.equal((await loser.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal(transport.calls.length, 1);
  const restarted = createPhase11Harness(persistence, transport);
  assert.equal((await restarted.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal((await restarted.confirmSyntheticCompletion("KLF03PGEU")).reason, "transport_not_observed");
  assert.equal(transport.calls.length, 1);

  const crashed = pair();
  crashed.transport.script.push("success");
  assert.equal((await crashed.harness.openBatch()).ok, true);
  assert.equal((await crashed.harness.crashBeforeSend("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "crashed_before_send");
  assert.equal(crashed.transport.calls.length, 0);
  const before = createPhase11Harness(crashed.persistence, crashed.transport);
  assert.equal((await before.commitRequestSent("KLF03PGEU")).reason, "claim_outcome_unresolved");
  const openClaim = await before.document();
  assert.equal((await before.claimCurrent("KLF03PGEU", undefined, openClaim.slots[0].jobId)).reason, "claim_outcome_unresolved");
  assert.equal((await before.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "duplicate_job");
  assert.equal((await before.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
  assert.equal(crashed.transport.calls.length, 0);

  const ambiguous = pair();
  ambiguous.transport.script.push("success");
  assert.equal((await ambiguous.harness.openBatch()).ok, true);
  const unknown = await ambiguous.harness.crashAfterPossibleSend("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"));
  assert.equal(unknown.reason, "write_outcome_unknown");
  assert.equal(unknown.sendPermitted, false);
  assert.equal(ambiguous.transport.calls.length, 0);
  const recovered = createPhase11Harness(ambiguous.persistence, ambiguous.transport);
  assert.equal((await recovered.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "request_already_sent");
  assert.equal((await recovered.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
  assert.equal(ambiguous.transport.calls.length, 0);
  const stored = await recovered.document();
  assert.equal(stored.slots[0].requestSent, true);
  assert.equal(stored.slots[0].sendCount, 1);
  closedReport(recovered.report());
});

test("timeout, unknown acknowledgement, partial completion, and reconciliation stop the batch", async () => {
  const timed = pair();
  timed.transport.script.push("timeout");
  assert.equal((await timed.harness.openBatch()).ok, true);
  const timeout = await timed.harness.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"));
  assert.equal(timeout.ok, true);
  assert.equal(timeout.stopBatch, true);
  assert.equal(timed.transport.calls.length, 1);
  const timedDoc = await timed.harness.document();
  assert.equal(timedDoc.sealed, true);
  assert.equal(timedDoc.slots[0].status, "timed_out");
  assert.equal(timedDoc.cursor, 0);
  assert.equal((await timed.harness.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
  assert.equal((await timed.harness.advance("KLF03PGEU")).reason, "batch_sealed");
  assert.equal(timed.transport.calls.length, 1);
  const again = await timed.harness.reconcile("KLF03PGEU");
  assert.equal(again.reads, 1);
  assert.equal(again.reason, "second_send_refused");
  assert.equal((await timed.harness.reconcile("KLF03PGEU")).reason, "already_reconciled");
  assert.equal(timed.transport.calls.length, 1);

  const unknown = pair();
  unknown.transport.script.push("unknown");
  assert.equal((await unknown.harness.openBatch()).ok, true);
  const ambiguous = await unknown.harness.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"));
  assert.equal(ambiguous.stopBatch, true);
  const unknownDoc = await unknown.harness.document();
  assert.equal(unknownDoc.slots[0].status, "uncertain");
  assert.equal(unknownDoc.sealed, true);
  assert.equal((await unknown.harness.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "request_already_sent");
  assert.equal(unknown.transport.calls.length, 1);
  const reopened = createPhase11Harness(unknown.persistence, unknown.transport);
  assert.equal((await reopened.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal(unknown.transport.calls.length, 1);

  const partial = pair();
  partial.transport.script.push("success", "timeout");
  assert.equal((await partial.harness.openBatch()).ok, true);
  assert.equal((await partial.harness.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).ok, true);
  assert.equal((await partial.harness.confirmSyntheticCompletion("KLF03PGEU")).ok, true);
  assert.equal((await partial.harness.advance("KLF03PGEU")).ok, true);
  const stopped = await partial.harness.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"));
  assert.equal(stopped.stopBatch, true);
  assert.equal((await partial.harness.runSyntheticAttempt("HMF01RDEU", phase11SyntheticFixture("HMF01RDEU"))).reason, "earlier_sku_unresolved");
  assert.equal(partial.transport.calls.length, 2);
  assert.deepEqual(partial.transport.calls.map((entry) => entry.sku), ["KLF03PGEU", "KLF03CHMEU"]);
  const resumed = createPhase11Harness(partial.persistence, partial.transport);
  assert.equal((await resumed.runSyntheticAttempt("HMF01RDEU", phase11SyntheticFixture("HMF01RDEU"))).reason, "earlier_sku_unresolved");
  assert.equal(partial.transport.calls.length, 2);
  partial.harness.armIncompleteRead();
  const incomplete = await partial.harness.claimCurrent("HMF01RDEU");
  assert.equal(incomplete.reason, "read_incomplete");
  assert.equal(partial.transport.calls.length, 2);
  closedReport(partial.harness.report());
  assert.equal(partial.harness.execute().sendPermitted, false);
});

test("a persisted dispatch marker blocks every later harness", async () => {
  const persistence = createPhase11FakePersistence();
  const transport = createPhase11FakeTransport();
  transport.script.push("success", "timeout", "unknown");
  const harness = createPhase11Harness(persistence, transport);
  assert.equal((await harness.openBatch()).ok, true);
  assert.equal((await harness.claimCurrent("KLF03PGEU")).ok, true);
  assert.equal((await harness.commitRequestSent("KLF03PGEU")).ok, true);
  const [firstDispatch, secondDispatch] = await Promise.all([
    harness.noteMockTransport("KLF03PGEU"),
    harness.noteMockTransport("KLF03PGEU"),
  ]);
  assert.equal([firstDispatch, secondDispatch].filter((result) => result.ok).length, 1);
  assert.equal(transport.calls.length, 1);
  transport.calls.splice(0, transport.calls.length);
  const shared = createPhase11Harness(persistence, transport);
  assert.equal((await shared.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal(transport.calls.length, 0);
  const freshTransport = createPhase11FakeTransport();
  freshTransport.script.push("success");
  const restarted = createPhase11Harness(persistence, freshTransport);
  assert.equal((await restarted.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal((await restarted.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "request_already_sent");
  assert.equal(freshTransport.calls.length, 0);
  assert.equal((await restarted.noteMockTransport("KLF03PGEU", {
    force: true,
    dispatchGeneration: 0,
    jobId: "forged-job",
    productId: "forged-product",
    giniProductId: "forged-gini",
    batchId: "forged-batch",
  })).reason, "dispatch_bypass_rejected");
  assert.equal(freshTransport.calls.length, 0);

  const reconciled = await harness.reconcile("KLF03PGEU");
  assert.equal(reconciled.reason, "second_send_refused");
  assert.equal(reconciled.reads, 1);
  const afterReconcile = createPhase11Harness(persistence, freshTransport);
  assert.equal((await afterReconcile.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal((await afterReconcile.reconcile("KLF03PGEU")).reason, "already_reconciled");
  assert.equal(freshTransport.calls.length, 0);
  assert.equal((await harness.rollbackDispatch()).reason, "dispatch_irreversible");
  const stored = await harness.document();
  const rolledBack = JSON.parse(JSON.stringify(stored));
  rolledBack.slots[0].dispatchGeneration = 0;
  rolledBack.slots[0].requestSent = false;
  rolledBack.slots[0].sendCount = 0;
  rolledBack.slots[0].status = "claim_started";
  assert.equal(persistence.installStoredDocument(rolledBack).reason, "dispatch_irreversible");
  assert.equal((await stored).slots ? stored.slots[0].dispatchGeneration : (await harness.document()).slots[0].dispatchGeneration, 1);

  const timed = pair();
  timed.transport.script.push("timeout");
  assert.equal((await timed.harness.openBatch()).ok, true);
  assert.equal((await timed.harness.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).stopBatch, true);
  const timedRestart = createPhase11Harness(timed.persistence, createPhase11FakeTransport());
  assert.equal((await timedRestart.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal((await timedRestart.noteMockTransport("KLF03CHMEU")).reason, "earlier_sku_unresolved");
  assert.equal(timedRestart.report().mockTransportCalls, 0);

  const uncertain = pair();
  uncertain.transport.script.push("unknown");
  assert.equal((await uncertain.harness.openBatch()).ok, true);
  assert.equal((await uncertain.harness.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).stopBatch, true);
  const uncertainRestart = createPhase11Harness(uncertain.persistence, createPhase11FakeTransport());
  assert.equal((await uncertainRestart.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal((await uncertainRestart.runSyntheticAttempt("HMF01RDEU", phase11SyntheticFixture("HMF01RDEU"))).reason, "earlier_sku_unresolved");
  assert.equal(uncertainRestart.report().mockTransportCalls, 0);

  const ambiguous = pair();
  assert.equal((await ambiguous.harness.openBatch()).ok, true);
  const unknownAck = await ambiguous.harness.crashAfterPossibleSend("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"));
  assert.equal(unknownAck.reason, "write_outcome_unknown");
  assert.equal(ambiguous.transport.calls.length, 0);
  const ambiguousDoc = await ambiguous.harness.document();
  assert.equal(ambiguousDoc.slots[0].requestSent, true);
  assert.equal(ambiguousDoc.slots[0].dispatchGeneration, 1);
  assert.equal(ambiguousDoc.sealed, false);
  ambiguous.harness.armFailedWrite();
  assert.equal((await ambiguous.harness.recoveryHold("KLF03PGEU")).reason, "recovery_hold_failed");
  const ambiguousRestart = createPhase11Harness(ambiguous.persistence, createPhase11FakeTransport());
  assert.equal((await ambiguousRestart.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal((await ambiguousRestart.runSyntheticAttempt("KLF03CHMEU", phase11SyntheticFixture("KLF03CHMEU"))).reason, "earlier_sku_unresolved");
  assert.equal(ambiguousRestart.report().mockTransportCalls, 0);

  const before = pair();
  assert.equal((await before.harness.openBatch()).ok, true);
  assert.equal((await before.harness.crashBeforeSend("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "crashed_before_send");
  const beforeRestart = createPhase11Harness(before.persistence, createPhase11FakeTransport());
  assert.equal((await beforeRestart.noteMockTransport("KLF03PGEU")).reason, "dispatch_not_proven");
  assert.equal(beforeRestart.report().mockTransportCalls, 0);

  const marked = pair();
  marked.transport.script.push("success");
  assert.equal((await marked.harness.openBatch()).ok, true);
  assert.equal((await marked.harness.crashAfterDispatchMarker("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "crashed_after_dispatch_marker");
  assert.equal(marked.transport.calls.length, 0);
  const markedDoc = await marked.harness.document();
  assert.equal(markedDoc.slots[0].dispatchGeneration, 1);
  const markedRestart = createPhase11Harness(marked.persistence, createPhase11FakeTransport());
  assert.equal((await markedRestart.noteMockTransport("KLF03PGEU")).reason, "request_already_sent");
  assert.equal((await markedRestart.runSyntheticAttempt("KLF03PGEU", phase11SyntheticFixture("KLF03PGEU"))).reason, "request_already_sent");
  assert.equal(markedRestart.report().mockTransportCalls, 0);

  const conflict = pair();
  assert.equal((await conflict.harness.openBatch()).ok, true);
  const base = await conflict.harness.document();
  const broken = JSON.parse(JSON.stringify(base));
  broken.slots[0].status = "request_sent";
  broken.slots[0].requestSent = true;
  broken.slots[0].sendCount = 1;
  assert.equal(phase11ShapeViolation(broken), "conflicting_dispatch");
  assert.equal(conflict.persistence.installStoredDocument(broken).ok, true);
  assert.equal((await conflict.harness.noteMockTransport("KLF03PGEU")).reason, "conflicting_dispatch");
  assert.equal(conflict.transport.calls.length, 0);
  conflict.harness.armIncompleteRead();
  const reopened = createPhase11Harness(conflict.persistence, conflict.transport);
  assert.equal((await reopened.noteMockTransport("KLF03PGEU")).reason, "read_incomplete");
  assert.equal(conflict.transport.calls.length, 0);
  closedReport(reopened.report());
  assert.equal(reopened.execute().reason, "authorization_denied");
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("at-most-once"), true);
  assert.equal(PHASE11_RECOVERY_PROTOCOL.includes("not exactly-once"), true);
});
