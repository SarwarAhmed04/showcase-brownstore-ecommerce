import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  giniPilotReplayRefusal,
} from "./utils/giniProductUpdateContract.js";
import { SMALL_BATCH_PHASE3_CANDIDATES } from "./utils/giniSmallBatchPhase3.js";
import {
  SMALL_BATCH_PHASE6_BLOCKERS,
  SMALL_BATCH_PHASE6_REPORT_KEYS,
  acquireSkuLock,
  claimPreview,
  claimRequestSent,
  createPhase6Memory,
  evaluateSmallBatchPhase6,
  exportPhase6Memory,
  importPhase6Memory,
  reconcileAfterRestart,
  recordDurableOutcome,
  rememberDeniedAuthorization,
  seedDeniedAuthorizations,
  stageUnclaimedPreview,
  stageUnsentJob,
} from "./utils/giniSmallBatchPhase6.js";

function closed(report) {
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.enabled, false);
  assert.equal(report.executorConnected, false);
  assert.equal(report.productionPersistenceConnected, false);
  for (const blocker of SMALL_BATCH_PHASE6_BLOCKERS) {
    assert.equal(report.blockers.includes(blocker), true, blocker);
  }
}

function prepareSend(memory, candidate, ids) {
  assert.equal(stageUnclaimedPreview(memory, ids.preview).ok, true);
  assert.equal(claimPreview(memory, ids.preview).ok, true);
  assert.equal(stageUnsentJob(memory, ids.job).ok, true);
  assert.equal(acquireSkuLock(memory, ids.job).ok, true);
  assert.equal(claimRequestSent(memory, ids.job).ok, true);
  assert.equal(candidate.sku, ids.job.sku);
}

test("denied records stay denied and the disabled review does not send", () => {
  const before = GINI_COMPLETED_PILOT_UPDATES.map((item) => item.sku);
  const memory = createPhase6Memory();
  const seeded = seedDeniedAuthorizations(memory);
  assert.equal(seeded.every((result) => result.ok === true && result.granted === false), true);
  memory.authorizations[0].granted = true;
  const report = evaluateSmallBatchPhase6(memory, {
    enabled: true,
    granted: true,
    executionReady: true,
    batchAuthorized: true,
    updateAuthorization: true,
    writesIssued: 3,
  });
  assert.deepEqual(Object.keys(report), [...SMALL_BATCH_PHASE6_REPORT_KEYS]);
  assert.deepEqual(report.serialOrder, ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]);
  assert.equal(report.reason, "sku_authorization_denied");
  assert.equal(report.stoppedAt, "KLF03PGEU");
  assert.deepEqual(report.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);
  assert.equal(report.authorizations.every((item) => item.granted === false && item.persisted === true), true);
  assert.equal(memory.authorizations.every((item) => item.granted === false), true);
  assert.equal(memory.jobs.length, 0);
  assert.equal(memory.audits.length, 0);
  closed(report);
  assert.deepEqual(GINI_COMPLETED_PILOT_UPDATES.map((item) => item.sku), before);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.confirmedPrice, 303250);
  const source = fs.readFileSync(new URL("./utils/giniSmallBatchPhase6.js", import.meta.url), "utf8");
  for (const word of ["mongoose", "giniConnection", "performGiniJsonRequest", "performGiniRequest", "updateOne", "\"PUT\"", "\"POST\"", "\"PATCH\"", "\"DELETE\""]) {
    assert.equal(source.includes(word), false, word);
  }
  assert.equal(source.includes("routes"), false);
});

test("a missing authorization and an unrelated product are refused", () => {
  const empty = evaluateSmallBatchPhase6(createPhase6Memory());
  closed(empty);
  assert.equal(empty.reason, "authorization_missing");
  assert.equal(empty.authorizations.every((item) => item.granted === false && item.persisted === false), true);

  const memory = createPhase6Memory();
  assert.equal(rememberDeniedAuthorization(memory, {
    sku: "NJ---138",
    productId: "6ac1f5e7d59261fbdd381673",
    giniProductId: "577951",
    granted: true,
  }).reason, "completed_pilot_replay_refused");
  assert.equal(rememberDeniedAuthorization(memory, GINI_PILOT_UPDATE).reason, "completed_pilot_replay_refused");
  assert.equal(rememberDeniedAuthorization(memory, {
    sku: "OTHER",
    productId: "6ad7963ddd26f959d462f8e7",
    giniProductId: "599059",
    granted: true,
  }).reason, "foreign_identity");
  assert.equal(memory.authorizations.length, 0);
  assert.equal(giniPilotReplayRefusal(SMALL_BATCH_PHASE3_CANDIDATES[0]), "");
  assert.equal(stageUnclaimedPreview(memory, { snapshotId: "x", sku: "NJ---138", signature: "sig" }).reason, "foreign_identity");
});

test("preview, request, and lock claims are one-shot under conflict", () => {
  const memory = createPhase6Memory();
  const sku = "KLF03PGEU";
  const preview = { snapshotId: "preview-1", sku, signature: "sig-1" };
  assert.equal(stageUnclaimedPreview(memory, preview).ok, true);
  const first = claimPreview(memory, preview);
  const second = claimPreview(memory, preview);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, "preview_already_claimed");

  const job = { jobId: "job-1", sku };
  assert.equal(stageUnsentJob(memory, job).ok, true);
  assert.equal(acquireSkuLock(memory, job).ok, true);
  assert.equal(acquireSkuLock(memory, { jobId: "job-2", sku }).reason, "lock_held");
  assert.equal(claimRequestSent(memory, job).ok, true);
  assert.equal(claimRequestSent(memory, job).reason, "request_already_sent");
  assert.equal(memory.jobs[0].sendCount, 1);
});

test("restart, uncertainty, and partial completion refuse another send", () => {
  const memory = createPhase6Memory();
  seedDeniedAuthorizations(memory);
  const [first, second, third] = SMALL_BATCH_PHASE3_CANDIDATES;
  prepareSend(memory, first, {
    preview: { snapshotId: "p1", sku: first.sku, signature: "s1" },
    job: { jobId: "j1", sku: first.sku },
  });
  prepareSend(memory, second, {
    preview: { snapshotId: "p2", sku: second.sku, signature: "s2" },
    job: { jobId: "j2", sku: second.sku },
  });
  assert.equal(recordDurableOutcome(memory, { sku: first.sku, outcome: "success" }).ok, true);
  assert.equal(recordDurableOutcome(memory, { sku: first.sku, outcome: "success" }).reason, "duplicate_send_refused");
  assert.equal(recordDurableOutcome(memory, { sku: second.sku, outcome: "timeout" }).ok, true);
  assert.equal(recordDurableOutcome(memory, { sku: third.sku, outcome: "uncertain" }).reason, "request_not_claimed");

  const restarted = importPhase6Memory(exportPhase6Memory(memory));
  assert.equal(restarted.connected, false);
  assert.equal(restarted.authorizations.every((item) => item.granted === false), true);
  const firstRecovery = reconcileAfterRestart(restarted, first.sku);
  const secondRecovery = reconcileAfterRestart(restarted, second.sku);
  assert.equal(firstRecovery.secondSendRefused, true);
  assert.equal(firstRecovery.reads, 1);
  assert.equal(reconcileAfterRestart(restarted, first.sku).reason, "already_reconciled");
  assert.equal(secondRecovery.secondSendRefused, true);
  assert.equal(secondRecovery.outcome, "timeout");

  const report = evaluateSmallBatchPhase6(restarted);
  closed(report);
  assert.equal(report.reason, "second_send_refused");
  assert.equal(report.stoppedAt, first.sku);
  assert.deepEqual(report.notStarted, [second.sku, third.sku]);
  assert.equal(report.writesIssued, 0);

  const uncertain = createPhase6Memory();
  prepareSend(uncertain, third, {
    preview: { snapshotId: "p3", sku: third.sku, signature: "s3" },
    job: { jobId: "j3", sku: third.sku },
  });
  assert.equal(recordDurableOutcome(uncertain, { sku: third.sku, outcome: "uncertain" }).ok, true);
  const afterCrash = importPhase6Memory(exportPhase6Memory(uncertain));
  assert.equal(reconcileAfterRestart(afterCrash, third.sku).secondSendRefused, true);
  assert.equal(claimRequestSent(afterCrash, { jobId: "j3", sku: third.sku }).reason, "request_already_sent");
});
