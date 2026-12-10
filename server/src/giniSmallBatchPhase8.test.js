import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  giniPilotReplayRefusal,
} from "./utils/giniProductUpdateContract.js";
import { SMALL_BATCH_PHASE3_CANDIDATES } from "./utils/giniSmallBatchPhase3.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import {
  PHASE8_BATCH_FENCE,
  PHASE8_CONCURRENCY_LIMIT,
  PHASE8_CRASH_POINTS,
  PHASE8_DURABILITY_LIMIT,
  PHASE8_REAL_MONGODB_CHECKS,
  PHASE8_RECOVERY_LIMIT,
  PHASE8_REQUIRED_WRITE_CONCERN,
  PHASE8_SNAPSHOT_LIMIT,
  PHASE8_UNIQUE_INDEXES,
  SMALL_BATCH_PHASE8_BLOCKERS,
  SMALL_BATCH_PHASE8_CANDIDATES,
  SMALL_BATCH_PHASE8_REPORT_KEYS,
  claimPreview,
  claimPreviewOnce,
  claimRequestSent,
  createPhase8Adapter,
  createPhase8FakeDatabase,
  evaluateSmallBatchPhase8,
  exportPhase8Database,
  externalSendPermitted,
  importPhase8Database,
  injectPhase8HoldFailure,
  injectPhase8Write,
  phase8ReplayRefusal,
  phase8SkuKey,
  reconcileSku,
  recordOutcome,
  rememberDeniedAuthorization,
  seedDeniedAuthorizations,
  setPhase8ReadsComplete,
  stageJobLock,
  stagePreview,
} from "./utils/giniSmallBatchPhase8.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourcePath = path.join(root, "server/src/utils/giniSmallBatchPhase8.js");
const concern = PHASE8_REQUIRED_WRITE_CONCERN;

function closed(report) {
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.enabled, false);
  assert.equal(report.executorConnected, false);
  assert.equal(report.productionPersistenceConnected, false);
  assert.equal(externalSendPermitted(), false);
  for (const key of SMALL_BATCH_PHASE8_REPORT_KEYS) assert.equal(Object.hasOwn(report, key), true);
  for (const blocker of SMALL_BATCH_PHASE8_BLOCKERS) assert.equal(report.blockers.includes(blocker), true);
}

function store() {
  const adapter = createPhase8Adapter(createPhase8FakeDatabase());
  assert.equal(adapter.connected, false);
  assert.equal(adapter.productionPersistenceConnected, false);
  assert.equal(adapter.database.connected, false);
  return adapter;
}

function rowFor(sku, jobId = `job-${sku}`) {
  return { sku, snapshotId: `snap-${sku}`, signature: `sig-${sku}`, jobId };
}

function prepareLocked(adapter, sku, jobId) {
  const row = rowFor(sku, jobId);
  assert.equal(rememberDeniedAuthorization(adapter, row).granted, false);
  assert.equal(stagePreview(adapter, row).ok, true);
  assert.equal(claimPreviewOnce(adapter, row).ok, true);
  assert.equal(stageJobLock(adapter, row).ok, true);
  return row;
}

function saved(adapter, sku) {
  return adapter.database.snapshot().find((doc) => doc.sku === sku);
}

test("phase 8 stays disabled and denies every frozen SKU", () => {
  const source = fs.readFileSync(sourcePath, "utf8");
  assert.equal(/^\s*import\s/m.test(source), false);
  assert.equal(source.includes("mongoose"), false);
  assert.equal(source.includes("giniConnection"), false);
  assert.equal(source.includes("performGini"), false);
  assert.equal(source.includes("updateOne"), false);
  assert.equal(source.includes("mongodb://"), false);
  for (const method of ["PUT", "POST", "PATCH", "DELETE"]) assert.equal(source.includes(`"${method}"`), false);
  assert.equal(source.includes("mock tests cannot prove"), true);
  assert.equal(PHASE8_DURABILITY_LIMIT.includes("simulated acknowledgement"), true);
  assert.equal(PHASE8_SNAPSHOT_LIMIT.includes("old snapshot"), true);
  assert.equal(PHASE8_RECOVERY_LIMIT.includes("unsupported"), true);
  assert.equal(PHASE8_CONCURRENCY_LIMIT.includes("cross-process"), true);
  assert.equal(PHASE8_BATCH_FENCE.includes("batch coordinator"), true);
  assert.equal(PHASE8_REAL_MONGODB_CHECKS.some((item) => item.includes("replica set")), true);
  assert.equal(PHASE8_UNIQUE_INDEXES.length, 5);
  assert.deepEqual(PHASE8_CRASH_POINTS.length, 8);
  const index = fs.readFileSync(path.join(root, "server/src/index.js"), "utf8");
  assert.equal(index.includes("giniSmallBatchPhase8"), false);
  const packageJson = fs.readFileSync(path.join(root, "server/package.json"), "utf8");
  assert.equal(packageJson.split("giniSmallBatchPhase8.test.js").length, 2);

  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.confirmedPrice, 303250);
  assert.deepEqual(GINI_COMPLETED_PILOT_UPDATES.map((item) => item.sku), ["NJ---138", "TSF01PBEU"]);
  assert.deepEqual(SMALL_BATCH_PHASE8_CANDIDATES.map((item) => item.sku), ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]);
  for (const candidate of SMALL_BATCH_PHASE8_CANDIDATES) {
    const historical = SMALL_BATCH_PHASE3_CANDIDATES.find((item) => item.sku === candidate.sku);
    assert.equal(candidate.productId, historical.productId);
    assert.equal(candidate.giniProductId, historical.giniProductId);
    assert.equal(candidate.confirmedPrice, historical.confirmedPrice);
    assert.equal(candidate.plannedPrice, historical.plannedPrice);
    assert.equal(candidate.quantity, historical.quantity);
    assert.equal(GINI_PILOT_ALLOWLIST.some((item) => item.sku === candidate.sku), false);
    assert.equal(phase8ReplayRefusal(candidate), "");
    assert.equal(phase8SkuKey(candidate.sku), giniSkuKey(candidate.sku));
  }
  for (const value of ["NJ---138", "tsf01pbeu", "TSF01PBEU", "1035-BLUE", "1035-blue", "WK101AI---WK1100GR", "", "KLF03PGEU"]) {
    assert.equal(phase8ReplayRefusal(value), giniPilotReplayRefusal(value));
  }
  assert.equal(phase8ReplayRefusal({ productId: "6ac1f5e7d59261fbdd381673" }), giniPilotReplayRefusal({ productId: "6ac1f5e7d59261fbdd381673" }));
  assert.equal(phase8ReplayRefusal({ giniProductId: "599058" }), "completed_pilot_replay_refused");

  const adapter = store();
  const seeded = seedDeniedAuthorizations(adapter);
  assert.equal(seeded.every((item) => item.granted === false && item.ok === true), true);
  const report = evaluateSmallBatchPhase8(adapter, {
    readOnly: false,
    writesIssued: 4,
    executionReady: true,
    batchAuthorized: true,
    updateAuthorization: true,
    enabled: true,
    executorConnected: true,
    productionPersistenceConnected: true,
    granted: true,
  });
  closed(report);
  assert.equal(report.stoppedAt, "KLF03PGEU");
  assert.equal(report.reason, "sku_authorization_denied");
  assert.deepEqual(report.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);
  assert.equal(report.authorizations.every((item) => item.granted === false), true);
  assert.equal(report.mockWritesIssued > 0, true);
  assert.equal(rememberDeniedAuthorization(adapter, { sku: "NJ---138" }).reason, "completed_pilot_replay_refused");
  assert.equal(rememberDeniedAuthorization(adapter, { sku: "TSF01PBEU" }).reason, "completed_pilot_replay_refused");
  assert.equal(rememberDeniedAuthorization(adapter, { sku: "NOT-A-SKU" }).reason, "foreign_identity");
  assert.equal(adapter.database.snapshot().length, 3);
});

test("fake conditional updates and unique indexes match the intended constraints", () => {
  const database = createPhase8FakeDatabase();
  const adapter = createPhase8Adapter(database);
  const first = rememberDeniedAuthorization(adapter, { sku: "KLF03PGEU" });
  assert.equal(first.matchedCount, 1);
  const duplicate = database.skus.insertOne(database.snapshot()[0], { writeConcern: concern });
  assert.equal(duplicate.acknowledged, false);
  assert.equal(duplicate.reason, "duplicate_key");
  assert.equal(database.snapshot().length, 1);
  const ignored = database.skus.insertOne(database.snapshot()[0], {});
  assert.equal(ignored.reason, "write_concern_refused");
  assert.equal(database.snapshot().length, 1);
  const weak = database.skus.findOneAndUpdate({ sku: "KLF03PGEU" }, { $set: { status: "preview_staged" } }, { writeConcern: { w: "majority" } });
  assert.equal(weak.reason, "write_concern_refused");
  assert.equal(database.snapshot()[0].status, "idle");

  const row = rowFor("KLF03PGEU");
  assert.equal(stagePreview(adapter, row).ok, true);
  const pair = claimPreview(adapter, row);
  assert.deepEqual(pair.results, [1, 0]);
  assert.equal(pair.sendPermitted, false);
  assert.equal(saved(adapter, "KLF03PGEU").preview.claimed, true);
  const secondSnapshot = stagePreview(adapter, { ...row, snapshotId: "other", signature: "other" });
  assert.equal(secondSnapshot.ok, false);

  assert.equal(stageJobLock(adapter, row).ok, true);
  assert.equal(rememberDeniedAuthorization(adapter, { sku: "KLF03CHMEU" }).ok, true);
  const other = rowFor("KLF03CHMEU", row.jobId);
  assert.equal(stagePreview(adapter, other).ok, true);
  assert.equal(claimPreviewOnce(adapter, other).ok, true);
  assert.equal(stageJobLock(adapter, other).reason, "job_exists");
  assert.equal(saved(adapter, "KLF03CHMEU").jobId, null);
});

test("identity, sent state, jobs, and outcomes cannot be mutated into a second send", () => {
  const adapter = store();
  const row = prepareLocked(adapter, "KLF03PGEU");
  const forgedKey = adapter.database.skus.findOneAndUpdate(
    { sku: "KLF03PGEU" },
    { $set: { skuKey: "forged" } },
    { writeConcern: concern },
  );
  assert.equal(forgedKey.reason, "identity_conflict");
  assert.equal(saved(adapter, "KLF03PGEU").skuKey, "klf03pgeu");
  const forgedProduct = adapter.database.skus.findOneAndUpdate(
    { sku: "KLF03PGEU" },
    { $set: { productId: "6ad7963ddd26f959d462f8ec" } },
    { writeConcern: concern },
  );
  assert.equal(forgedProduct.reason, "identity_conflict");
  const granted = adapter.database.skus.findOneAndUpdate(
    { sku: "KLF03PGEU" },
    { $set: { granted: true } },
    { writeConcern: concern },
  );
  assert.equal(granted.reason, "grant_refused");
  assert.equal(saved(adapter, "KLF03PGEU").granted, false);

  const first = claimRequestSent(adapter, row);
  const second = claimRequestSent(adapter, row);
  assert.equal(first.durableClaim, false);
  assert.equal(first.simulatedClaimRecorded, true);
  assert.equal(first.productionDurable, false);
  assert.equal(saved(adapter, "KLF03PGEU").writeAck, "simulated");
  assert.equal(first.sendPermitted, false);
  assert.equal(second.reason, "request_already_sent");
  assert.equal(second.sendPermitted, false);
  assert.equal(saved(adapter, "KLF03PGEU").sendCount, 1);
  const rollback = adapter.database.skus.findOneAndUpdate(
    { sku: "KLF03PGEU" },
    { $set: { requestSent: false, sendCount: 0, status: "locked" } },
    { writeConcern: concern },
  );
  assert.equal(rollback.acknowledged, false);
  assert.equal(saved(adapter, "KLF03PGEU").requestSent, true);
  const partial = adapter.database.skus.findOneAndUpdate(
    { sku: "KLF03PGEU" },
    { $set: { outcome: "success" } },
    { writeConcern: concern },
  );
  assert.equal(partial.reason, "outcome_not_committed");
  assert.equal(saved(adapter, "KLF03PGEU").outcome, null);

  const recorded = recordOutcome(adapter, { sku: "KLF03PGEU", outcome: "success" });
  assert.equal(recorded.ok, true);
  assert.equal(recorded.sendPermitted, false);
  assert.equal(recordOutcome(adapter, { sku: "KLF03PGEU", outcome: "success" }).reason, "outcome_not_committed");
  const changed = adapter.database.skus.findOneAndUpdate(
    { sku: "KLF03PGEU" },
    { $set: { outcome: "timeout", status: "uncertain" } },
    { writeConcern: concern },
  );
  assert.equal(changed.reason, "outcome_conflict");
  assert.equal(saved(adapter, "KLF03PGEU").status, "completed");
  assert.equal(externalSendPermitted(), false);
});

test("failed, unknown, and partial claim writes do not permit a send", () => {
  const failed = store();
  const failedRow = prepareLocked(failed, "KLF03PGEU");
  injectPhase8Write(failed.database, "fail", 2);
  const failedClaim = claimRequestSent(failed, failedRow);
  assert.equal(failedClaim.reason, "write_not_acknowledged");
  assert.equal(failedClaim.sendPermitted, false);
  assert.equal(saved(failed, "KLF03PGEU").requestSent, false);
  assert.equal(saved(failed, "KLF03PGEU").claimAttemptId, failedRow.jobId);
  const retried = claimRequestSent(failed, failedRow);
  assert.equal(retried.reason, "claim_outcome_unresolved");
  assert.equal(retried.sendPermitted, false);
  assert.equal(saved(failed, "KLF03PGEU").requestSent, false);

  const unknown = store();
  const unknownRow = prepareLocked(unknown, "KLF03CHMEU");
  injectPhase8Write(unknown.database, "unknown-applied", 2);
  const unknownClaim = claimRequestSent(unknown, unknownRow);
  assert.equal(unknownClaim.reason, "write_outcome_unknown");
  assert.equal(unknownClaim.sendPermitted, false);
  assert.equal(unknown.database.snapshot()[0].requestSent, true);
  assert.equal(unknown.database.snapshot()[0].recoveryHold, true);
  const replayed = createPhase8FakeDatabase();
  assert.equal(replayed.restore(unknown.database.snapshot()), "write_outcome_unknown");
  assert.equal(replayed.state.permanentlyDisabled, true);
  assert.equal(replayed.skus.findOneAndUpdate({ sku: "KLF03CHMEU" }, { $set: { requestSent: false } }, { writeConcern: concern }).reason, "write_outcome_unknown");
  assert.equal(claimRequestSent(unknown, unknownRow).sendPermitted, false);
  assert.equal(evaluateSmallBatchPhase8(unknown).reason, "write_outcome_unknown");
  assert.equal(exportPhase8Database(unknown).usable, false);

  const missed = store();
  const missedRow = prepareLocked(missed, "HMF01RDEU");
  injectPhase8Write(missed.database, "unknown-unapplied", 2);
  assert.equal(claimRequestSent(missed, missedRow).reason, "write_outcome_unknown");
  assert.equal(missed.database.snapshot()[0].requestSent, false);
  assert.equal(externalSendPermitted(), false);
  assert.equal(evaluateSmallBatchPhase8(missed).executionReady, false);

  const outcome = store();
  const outcomeRow = prepareLocked(outcome, "KLF03PGEU", "job-outcome");
  assert.equal(claimRequestSent(outcome, outcomeRow).durableClaim, false);
  assert.equal(claimRequestSent(outcome, outcomeRow).reason, "request_already_sent");
  injectPhase8Write(outcome.database, "fail");
  const missedOutcome = recordOutcome(outcome, { sku: "KLF03PGEU", outcome: "success" });
  assert.equal(missedOutcome.ok, false);
  assert.equal(missedOutcome.reason, "write_not_acknowledged");
  assert.equal(saved(outcome, "KLF03PGEU").outcome, null);
  assert.equal(saved(outcome, "KLF03PGEU").status, "request_sent");
  const uncertain = recordOutcome(outcome, { sku: "KLF03PGEU", outcome: "uncertain" });
  assert.equal(uncertain.sendPermitted, false);
  assert.equal(saved(outcome, "KLF03PGEU").status, "uncertain");
  assert.equal(claimRequestSent(outcome, outcomeRow).reason, "request_already_sent");
});

test("restarts and evaluation do not open another send or reconciliation", () => {
  const adapter = store();
  seedDeniedAuthorizations(adapter);
  const row = prepareLocked(adapter, "KLF03PGEU");
  assert.equal(claimRequestSent(adapter, row).sendPermitted, false);
  const firstRead = reconcileSku(adapter, "KLF03PGEU");
  const secondRead = reconcileSku(adapter, "KLF03PGEU");
  assert.equal(firstRead.reads, 1);
  assert.equal(firstRead.secondSendRefused, true);
  assert.equal(secondRead.reason, "already_reconciled");
  assert.equal(adapter.database.state.recoveryReads, 1);
  const beforeReport = adapter.database.state.mockWritesIssued;
  const report = evaluateSmallBatchPhase8(adapter, { executionReady: true, batchAuthorized: true });
  closed(report);
  assert.equal(report.stoppedAt, "KLF03PGEU");
  assert.equal(report.reason, "second_send_refused");
  assert.deepEqual(report.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.mockWritesIssued, beforeReport);
  assert.equal(adapter.database.state.mockWritesIssued, beforeReport);
  const restarted = importPhase8Database(exportPhase8Database(adapter));
  assert.equal(restarted.database.connected, false);
  assert.equal(restarted.database.state.recoverySupported, false);
  const restartedClaim = claimRequestSent(restarted, row);
  const restartedRead = reconcileSku(restarted, "KLF03PGEU");
  assert.equal(restartedClaim.reason, "restored_state_not_authoritative");
  assert.equal(restartedClaim.sendPermitted, false);
  assert.equal(restartedClaim.durableClaim, false);
  assert.equal(restartedRead.reason, "restored_state_not_authoritative");
  assert.equal(restartedRead.secondSendRefused, true);
  assert.equal(saved(restarted, "KLF03PGEU").reconcileReads, 1);
});

test("crash points, corrupt snapshots, and incomplete reads fail closed", () => {
  const beforePreview = store();
  assert.equal(rememberDeniedAuthorization(beforePreview, { sku: "KLF03PGEU" }).ok, true);
  assert.equal(claimPreviewOnce(beforePreview, rowFor("KLF03PGEU")).ok, false);
  assert.equal(saved(beforePreview, "KLF03PGEU").preview, null);

  const afterPreview = store();
  const preview = rowFor("KLF03CHMEU");
  assert.equal(rememberDeniedAuthorization(afterPreview, preview).ok, true);
  assert.equal(stagePreview(afterPreview, preview).ok, true);
  assert.equal(claimPreviewOnce(afterPreview, preview).ok, true);
  const previewRestart = importPhase8Database(exportPhase8Database(afterPreview));
  assert.equal(claimPreviewOnce(previewRestart, preview).reason, "restored_state_not_authoritative");
  assert.equal(claimPreviewOnce(previewRestart, preview).sendPermitted, false);
  assert.equal(saved(previewRestart, "KLF03CHMEU").requestSent, false);

  const beforeSend = store();
  const locked = prepareLocked(beforeSend, "HMF01RDEU");
  assert.equal(saved(beforeSend, "HMF01RDEU").status, "locked");
  assert.equal(saved(beforeSend, "HMF01RDEU").requestSent, false);
  assert.equal(externalSendPermitted(), false);
  const sentClaim = claimRequestSent(beforeSend, locked);
  assert.equal(sentClaim.durableClaim, false);
  assert.equal(sentClaim.simulatedClaimRecorded, true);
  assert.equal(claimRequestSent(beforeSend, locked).reason, "request_already_sent");

  const corrupt = exportPhase8Database(beforeSend);
  corrupt.documents[0].granted = true;
  const rejected = importPhase8Database(corrupt);
  assert.equal(evaluateSmallBatchPhase8(rejected).reason, "grant_refused");
  assert.equal(rejected.database.snapshot().length, 0);
  const conflicting = exportPhase8Database(beforeSend);
  conflicting.documents[0].giniProductId = "599060";
  assert.equal(evaluateSmallBatchPhase8(importPhase8Database(conflicting)).reason, "identity_conflict");
  assert.equal(importPhase8Database({ ok: true, usable: true, connected: true, kind: "phase8-fake", documents: [] }).database.state.disabledReason, "snapshot_rejected");

  const incomplete = store();
  setPhase8ReadsComplete(incomplete.database, false);
  assert.equal(rememberDeniedAuthorization(incomplete, { sku: "KLF03PGEU" }).reason, "read_incomplete");
  assert.equal(incomplete.database.snapshot().length, 0);
  assert.equal(evaluateSmallBatchPhase8(incomplete).reason, "read_incomplete");
  setPhase8ReadsComplete(incomplete.database, true);
  assert.equal(rememberDeniedAuthorization(incomplete, { sku: "KLF03PGEU" }).ok, true);

  const refused = createPhase8Adapter({ kind: "mongodb", connected: true, skus: { insertOne() { throw new Error("connected"); } } });
  assert.equal(refused.productionPersistenceConnected, false);
  assert.equal(evaluateSmallBatchPhase8(refused, { productionPersistenceConnected: true }).reason, "production_persistence_refused");
  incomplete.database.connected = true;
  assert.equal(claimRequestSent(incomplete, rowFor("KLF03PGEU")).reason, "production_persistence_refused");
});

function refusedClaim(result) {
  assert.equal(result.ok, false);
  assert.equal(result.sendPermitted, false);
  assert.equal(result.durableClaim, false);
  assert.equal(result.productionDurable, false);
  assert.equal(externalSendPermitted(), false);
}

function freshImport(documents) {
  return importPhase8Database({
    ok: true,
    usable: true,
    connected: false,
    kind: "phase8-fake",
    reason: "",
    documents,
  });
}

test("old snapshots, unknown acknowledgements, and later SKUs fail closed", () => {
  for (const outcome of [null, "timeout", "uncertain"]) {
    const adapter = store();
    const row = prepareLocked(adapter, "KLF03PGEU", `job-${outcome || "sent"}`);
    const older = adapter.database.snapshot();
    const recorded = claimRequestSent(adapter, row);
    assert.equal(recorded.simulatedClaimRecorded, true);
    assert.equal(recorded.durableClaim, false);
    assert.equal(recorded.productionDurable, false);
    if (outcome) assert.equal(recordOutcome(adapter, { sku: "KLF03PGEU", outcome }).sendPermitted, false);
    assert.equal(adapter.database.restore(older), "snapshot_rollback_rejected");
    assert.equal(saved(adapter, "KLF03PGEU").requestSent, true);
    refusedClaim(claimRequestSent(adapter, row));
    const imported = freshImport(older);
    refusedClaim(claimRequestSent(imported, row));
    assert.equal(imported.database.skus.findOneAndUpdate(
      { sku: "KLF03PGEU" },
      { $set: { requestSent: true, sendCount: 1, status: "request_sent" } },
      { writeConcern: concern },
    ).acknowledged, false);
    assert.equal(reconcileSku(imported, "KLF03PGEU").secondSendRefused, true);
    assert.equal(imported.database.state.recoverySupported, false);
  }

  const shared = createPhase8FakeDatabase();
  const clientA = createPhase8Adapter(shared);
  const clientB = createPhase8Adapter(shared);
  const sharedRow = prepareLocked(clientA, "KLF03CHMEU");
  const winner = claimRequestSent(clientA, sharedRow);
  const loser = claimRequestSent(clientB, sharedRow);
  assert.equal(winner.simulatedClaimRecorded, true);
  assert.equal(winner.durableClaim, false);
  refusedClaim(loser);
  assert.equal(loser.reason, "request_already_sent");
  assert.equal(shared.snapshot()[0].sendCount, 1);

  function restartUnknown(mode, call, sku, after) {
    const adapter = store();
    const row = prepareLocked(adapter, sku, `job-unknown-${sku}-${call}`);
    if (after) after(adapter, row);
    injectPhase8HoldFailure(adapter.database);
    injectPhase8Write(adapter.database, mode, call);
    return { adapter, row };
  }
  const begin = restartUnknown("unknown-unapplied", 1, "KLF03PGEU");
  refusedClaim(claimRequestSent(begin.adapter, begin.row));
  assert.equal(begin.adapter.database.snapshot()[0].recoveryHold, undefined);
  const beginRestart = createPhase8FakeDatabase();
  assert.equal(beginRestart.restore(begin.adapter.database.snapshot()), "");
  refusedClaim(claimRequestSent(createPhase8Adapter(beginRestart), begin.row));
  assert.equal(reconcileSku(createPhase8Adapter(beginRestart), "KLF03PGEU").secondSendRefused, true);

  const sentAck = restartUnknown("unknown-unapplied", 2, "KLF03CHMEU");
  refusedClaim(claimRequestSent(sentAck.adapter, sentAck.row));
  assert.equal(sentAck.adapter.database.snapshot()[0].recoveryHold, undefined);
  const sentRestart = createPhase8FakeDatabase();
  assert.equal(sentRestart.restore(sentAck.adapter.database.snapshot()), "");
  refusedClaim(claimRequestSent(createPhase8Adapter(sentRestart), sentAck.row));

  const reconcileUnknown = restartUnknown("unknown-unapplied", 1, "HMF01RDEU", (adapter, row) => {
    assert.equal(claimRequestSent(adapter, row).simulatedClaimRecorded, true);
  });
  assert.equal(reconcileSku(reconcileUnknown.adapter, "HMF01RDEU").reason, "write_outcome_unknown");
  assert.equal(reconcileUnknown.adapter.database.snapshot()[0].recoveryHold, undefined);
  assert.equal(reconcileUnknown.adapter.database.snapshot()[0].reconcileReads, 0);
  const reconcileRestart = createPhase8FakeDatabase();
  assert.equal(reconcileRestart.restore(reconcileUnknown.adapter.database.snapshot()), "");
  assert.equal(reconcileSku(createPhase8Adapter(reconcileRestart), "HMF01RDEU").secondSendRefused, true);
  refusedClaim(claimRequestSent(createPhase8Adapter(reconcileRestart), reconcileUnknown.row));

  const forgedDatabase = createPhase8FakeDatabase();
  const forged = forgedDatabase.restore([{
    sku: "KLF03PGEU",
    skuKey: "klf03pgeu",
    productId: "6ad7963ddd26f959d462f8e7",
    giniProductId: "599059",
    granted: false,
    preview: null,
    jobId: "forged-job",
    lockJobId: "forged-job",
    claimAttemptId: null,
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
    status: "locked",
    outcome: null,
    outcomeCommit: null,
    writeAck: null,
  }]);
  assert.equal(forged, "snapshot_conflict");
  assert.equal(forgedDatabase.snapshot().length, 0);
  refusedClaim(claimRequestSent(createPhase8Adapter(forgedDatabase), { sku: "KLF03PGEU", jobId: "forged-job" }));

  const batch = store();
  seedDeniedAuthorizations(batch);
  const first = prepareLocked(batch, "KLF03PGEU", "job-first");
  const second = prepareLocked(batch, "KLF03CHMEU", "job-second");
  assert.equal(claimRequestSent(batch, first).simulatedClaimRecorded, true);
  assert.equal(recordOutcome(batch, { sku: "KLF03PGEU", outcome: "uncertain" }).sendPermitted, false);
  refusedClaim(claimRequestSent(batch, second));
  assert.equal(claimRequestSent(batch, second).reason, "earlier_sku_unresolved");
  const observed = batch.database.state.mockWritesIssued;
  const batchReport = evaluateSmallBatchPhase8(batch);
  assert.equal(batchReport.reason, "second_send_refused");
  assert.equal(batchReport.notStarted.includes("HMF01RDEU"), true);
  assert.equal(batchReport.writesIssued, 0);
  assert.equal(batchReport.mockWritesIssued, observed);
});
