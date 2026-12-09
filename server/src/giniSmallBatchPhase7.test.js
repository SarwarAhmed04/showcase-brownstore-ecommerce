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
  PHASE7_DURABILITY_LIMIT,
  PHASE7_FUTURE_MONGODB_REQUIREMENTS,
  SMALL_BATCH_PHASE7_BLOCKERS,
  SMALL_BATCH_PHASE7_CANDIDATES,
  SMALL_BATCH_PHASE7_REPORT_KEYS,
  acquireSkuLock,
  claimPreview,
  claimRequestSent,
  createPhase7MockPersistence,
  evaluateSmallBatchPhase7,
  exportPhase7Persistence,
  importPhase7Persistence,
  injectPhase7StepFailure,
  phase7ReplayRefusal,
  phase7SkuKey,
  reconcileAfterRestart,
  recordDurableOutcome,
  rememberDeniedAuthorization,
  seedDeniedAuthorizations,
  setPhase7ReadsComplete,
  stageUnclaimedPreview,
  stageUnsentJob,
} from "./utils/giniSmallBatchPhase7.js";

function closed(report) {
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.enabled, false);
  assert.equal(report.executorConnected, false);
  assert.equal(report.productionPersistenceConnected, false);
  for (const blocker of SMALL_BATCH_PHASE7_BLOCKERS) {
    assert.equal(report.blockers.includes(blocker), true, blocker);
  }
}

function prepareSend(store, ids) {
  assert.equal(stageUnclaimedPreview(store, ids.preview).ok, true);
  assert.equal(claimPreview(store, ids.preview).matched, 1);
  assert.equal(stageUnsentJob(store, ids.job).ok, true);
  assert.equal(acquireSkuLock(store, ids.job).ok, true);
  assert.equal(claimRequestSent(store, ids.job).matched, 1);
}

test("the mock persistence stays disconnected and every grant stays denied", () => {
  const before = GINI_COMPLETED_PILOT_UPDATES.map((item) => item.sku);
  const store = createPhase7MockPersistence();
  assert.equal(store.state.adapter, "mock-collection");
  assert.equal(store.state.connected, false);
  const seeded = seedDeniedAuthorizations(store);
  assert.equal(seeded.every((result) => result.granted === false), true);
  store.authorizations.compareAndSet({ sku: "KLF03PGEU" }, { granted: true });
  assert.equal(store.authorizations.find({ sku: "KLF03PGEU" }).docs[0].granted, false);
  const report = evaluateSmallBatchPhase7(store, {
    enabled: true,
    granted: true,
    executionReady: true,
    batchAuthorized: true,
    updateAuthorization: true,
    writesIssued: 3,
    productionPersistenceConnected: true,
  });
  assert.deepEqual(Object.keys(report), [...SMALL_BATCH_PHASE7_REPORT_KEYS]);
  assert.deepEqual(report.serialOrder, ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]);
  assert.deepEqual(report.authorizations.map((item) => [item.sku, item.giniProductId, item.granted]), [
    ["KLF03PGEU", "599059", false],
    ["KLF03CHMEU", "599060", false],
    ["HMF01RDEU", "599061", false],
  ]);
  assert.equal(report.reason, "sku_authorization_denied");
  assert.deepEqual(report.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);
  closed(report);
  assert.equal(store.authorizations.find({ sku: "KLF03PGEU" }).docs[0].granted, false);
  assert.deepEqual(GINI_COMPLETED_PILOT_UPDATES.map((item) => item.sku), before);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.confirmedPrice, 303250);
  const source = fs.readFileSync(new URL("./utils/giniSmallBatchPhase7.js", import.meta.url), "utf8");
  for (const word of ["mongoose", "giniConnection", "performGiniJsonRequest", "performGiniRequest", "updateOne", "\"PUT\"", "\"POST\"", "\"PATCH\"", "\"DELETE\""]) {
    assert.equal(source.includes(word), false, word);
  }
  assert.equal(/^import\s/m.test(source), false);
  assert.equal(source.includes("from \""), false);
  assert.equal(store.authorizations.find({ sku: "KLF03PGEU" }).docs[0].granted, false);
});

test("unrelated products and missing authorization are refused", () => {
  const store = createPhase7MockPersistence();
  const missing = evaluateSmallBatchPhase7(store);
  closed(missing);
  assert.equal(missing.reason, "authorization_missing");
  assert.equal(rememberDeniedAuthorization(store, {
    sku: "NJ---138",
    productId: "6ac1f5e7d59261fbdd381673",
    giniProductId: "577951",
    granted: true,
  }).reason, "completed_pilot_replay_refused");
  assert.equal(rememberDeniedAuthorization(store, GINI_PILOT_UPDATE).reason, "completed_pilot_replay_refused");
  assert.equal(rememberDeniedAuthorization(store, {
    sku: "OTHER",
    productId: "6ad7963ddd26f959d462f8e7",
    giniProductId: "599059",
  }).reason, "foreign_identity");
  assert.equal(store.authorizations.find({}).docs.length, 0);
  assert.equal(giniPilotReplayRefusal(SMALL_BATCH_PHASE3_CANDIDATES[0]), "");
});

test("conditional claims allow one winner and keep that result across a restart", () => {
  const store = createPhase7MockPersistence();
  const [first, second, third] = SMALL_BATCH_PHASE3_CANDIDATES;
  const preview = { snapshotId: "preview-1", sku: first.sku, signature: "sig-1" };
  assert.equal(stageUnclaimedPreview(store, preview).ok, true);
  const claims = [claimPreview(store, preview), claimPreview(store, preview)];
  assert.deepEqual(claims.map((result) => result.matched), [1, 0]);
  assert.equal(claims[1].reason, "preview_already_claimed");

  const job = { jobId: "job-1", sku: first.sku };
  assert.equal(stageUnsentJob(store, job).ok, true);
  assert.equal(acquireSkuLock(store, job).ok, true);
  assert.equal(acquireSkuLock(store, { jobId: "job-2", sku: first.sku }).reason, "lock_held");
  const sent = [claimRequestSent(store, job), claimRequestSent(store, job)];
  assert.deepEqual(sent.map((result) => result.matched), [1, 0]);
  assert.equal(sent[1].reason, "request_already_sent");

  prepareSend(store, {
    preview: { snapshotId: "preview-2", sku: second.sku, signature: "sig-2" },
    job: { jobId: "job-2", sku: second.sku },
  });
  assert.equal(recordDurableOutcome(store, { sku: first.sku, outcome: "success" }).ok, true);
  assert.equal(recordDurableOutcome(store, { sku: first.sku, outcome: "timeout" }).reason, "outcome_conflict");
  assert.equal(recordDurableOutcome(store, { sku: second.sku, outcome: "timeout" }).ok, true);
  assert.equal(recordDurableOutcome(store, { sku: third.sku, outcome: "uncertain" }).reason, "request_not_claimed");

  const restarted = importPhase7Persistence(exportPhase7Persistence(store));
  assert.equal(restarted.state.connected, false);
  assert.equal(restarted.authorizations.find({}).docs.every((item) => item.granted === false), true);
  assert.equal(restarted.jobs.find({ jobId: "job-1" }).docs[0].requestSent, true);
  const recovered = reconcileAfterRestart(restarted, first.sku);
  assert.equal(recovered.secondSendRefused, true);
  assert.equal(recovered.reads, 1);
  assert.equal(reconcileAfterRestart(restarted, first.sku).reason, "already_reconciled");
  assert.equal(reconcileAfterRestart(restarted, second.sku).outcome, "timeout");
  const report = evaluateSmallBatchPhase7(restarted);
  closed(report);
  assert.equal(report.reason, "second_send_refused");
  assert.equal(report.stoppedAt, first.sku);
  assert.deepEqual(report.notStarted, [second.sku, third.sku]);
});

test("an incomplete read and an uncertain claim do not retry", () => {
  const store = createPhase7MockPersistence();
  const third = SMALL_BATCH_PHASE3_CANDIDATES[2];
  prepareSend(store, {
    preview: { snapshotId: "preview-3", sku: third.sku, signature: "sig-3" },
    job: { jobId: "job-3", sku: third.sku },
  });
  assert.equal(recordDurableOutcome(store, { sku: third.sku, outcome: "uncertain" }).ok, true);
  const afterCrash = importPhase7Persistence(exportPhase7Persistence(store));
  assert.equal(reconcileAfterRestart(afterCrash, third.sku).secondSendRefused, true);
  assert.equal(claimRequestSent(afterCrash, { jobId: "job-3", sku: third.sku }).reason, "request_already_sent");

  setPhase7ReadsComplete(afterCrash, false);
  const blocked = claimPreview(afterCrash, { snapshotId: "preview-3", sku: third.sku, signature: "sig-3" });
  assert.equal(blocked.reason, "read_incomplete");
  assert.equal(blocked.matched, 0);
  const review = evaluateSmallBatchPhase7(afterCrash);
  closed(review);
  assert.equal(review.reason, "read_incomplete");
  assert.deepEqual(review.notStarted, ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]);
  assert.equal(review.writesIssued, 0);
});

test("two job ids for one sku cannot both claim requestSent", () => {
  const store = createPhase7MockPersistence();
  const sku = SMALL_BATCH_PHASE7_CANDIDATES[0].sku;
  const first = { jobId: "job-a", sku };
  assert.equal(stageUnsentJob(store, first).ok, true);
  assert.equal(stageUnsentJob(store, { jobId: "job-b", sku }).reason, "job_exists");
  assert.equal(store.jobs.insertOne({
    jobId: "job-b",
    sku,
    skuKey: phase7SkuKey(sku),
    productId: SMALL_BATCH_PHASE7_CANDIDATES[0].productId,
    giniProductId: SMALL_BATCH_PHASE7_CANDIDATES[0].giniProductId,
    status: "running",
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
  }).reason, "duplicate_key");
  assert.equal(claimRequestSent(store, first).reason, "lock_required");
  assert.equal(acquireSkuLock(store, first).ok, true);
  assert.equal(claimRequestSent(store, first).matched, 1);
  assert.equal(claimRequestSent(store, { jobId: "job-b", sku }).reason, "request_already_sent");
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { requestSent: false, sendCount: 0 }).reason, "request_already_sent");
  const sent = store.jobs.find({ skuKey: phase7SkuKey(sku), requestSent: true });
  assert.equal(sent.docs.length, 1);
  assert.equal(sent.docs[0].jobId, "job-a");

  const snapshot = exportPhase7Persistence(store);
  snapshot.jobs.push({ ...snapshot.jobs[0], jobId: "job-b" });
  const restored = importPhase7Persistence(snapshot);
  assert.equal(restored.state.permanentlyDisabled, true);
  assert.equal(restored.state.usable, false);
  const report = evaluateSmallBatchPhase7(restored);
  closed(report);
  assert.equal(report.writesIssued, 0);
  assert.equal(claimRequestSent(restored, { jobId: "job-b", sku }).ok, false);
});

test("a crash after requestSent allows one reconciliation read", () => {
  const store = createPhase7MockPersistence();
  const sku = SMALL_BATCH_PHASE7_CANDIDATES[0].sku;
  prepareSend(store, {
    preview: { snapshotId: "preview-crash", sku, signature: "sig-crash" },
    job: { jobId: "job-crash", sku },
  });
  assert.equal(store.audits.find({}).docs.length, 0);
  assert.equal(store.jobs.find({ jobId: "job-crash" }).docs[0].reconcileReads, 0);
  const crashed = importPhase7Persistence(exportPhase7Persistence(store));
  assert.equal(crashed.jobs.find({ jobId: "job-crash" }).docs[0].requestSent, true);
  const first = reconcileAfterRestart(crashed, sku);
  assert.equal(first.secondSendRefused, true);
  assert.equal(first.reads, 1);
  assert.equal(first.outcome, "request_sent");
  assert.equal(crashed.state.recoveryReads, 1);
  const second = reconcileAfterRestart(crashed, sku);
  assert.equal(second.reason, "already_reconciled");
  assert.equal(second.secondSendRefused, true);
  assert.equal(crashed.state.recoveryReads, 1);
  assert.equal(claimRequestSent(crashed, { jobId: "job-crash", sku }).reason, "request_already_sent");
  assert.equal(recordDurableOutcome(crashed, { sku, outcome: "timeout" }).ok, true);
  assert.equal(recordDurableOutcome(crashed, { sku, outcome: "success" }).reason, "outcome_conflict");
  assert.equal(crashed.jobs.find({ jobId: "job-crash" }).docs[0].requestSent, true);

  const once = createPhase7MockPersistence();
  prepareSend(once, {
    preview: { snapshotId: "preview-once", sku, signature: "sig-once" },
    job: { jobId: "job-once", sku },
  });
  assert.equal(reconcileAfterRestart(once, sku).reads, 1);
  const revived = importPhase7Persistence(exportPhase7Persistence(once));
  assert.equal(revived.state.recoveryReads, 0);
  assert.equal(reconcileAfterRestart(revived, sku).reason, "already_reconciled");
  assert.equal(revived.state.recoveryReads, 0);
  const report = evaluateSmallBatchPhase7(revived);
  closed(report);
  assert.equal(report.reason, "second_send_refused");
  assert.equal(report.stoppedAt, sku);
  assert.deepEqual(report.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);
});

test("a missed job transition is not success and conflicts are refused", () => {
  const store = createPhase7MockPersistence();
  const [first, second] = SMALL_BATCH_PHASE7_CANDIDATES;
  prepareSend(store, {
    preview: { snapshotId: "preview-miss", sku: first.sku, signature: "sig-miss" },
    job: { jobId: "job-miss", sku: first.sku },
  });
  assert.equal(injectPhase7StepFailure(store, "audit_insert_fails").ok, true);
  const failedInsert = recordDurableOutcome(store, { sku: first.sku, outcome: "success" });
  assert.equal(failedInsert.ok, false);
  assert.equal(failedInsert.reason, "injected_failure");
  assert.equal(store.audits.find({}).docs.length, 0);
  assert.equal(store.jobs.find({ jobId: "job-miss" }).docs[0].requestSent, true);
  assert.equal(claimRequestSent(store, { jobId: "job-miss", sku: first.sku }).reason, "request_already_sent");

  assert.equal(injectPhase7StepFailure(store, "job_transition_matches_zero").ok, true);
  const missed = recordDurableOutcome(store, { sku: first.sku, outcome: "success" });
  assert.equal(missed.ok, false);
  assert.equal(missed.reason, "partial_transition");
  assert.equal(store.state.partialFailure, true);
  assert.equal(store.jobs.find({ jobId: "job-miss" }).docs[0].status, "running");
  assert.equal(store.jobs.find({ jobId: "job-miss" }).docs[0].requestSent, true);
  const retry = recordDurableOutcome(store, { sku: first.sku, outcome: "timeout" });
  assert.equal(retry.ok, false);
  assert.notEqual(retry.reason, "");
  const exported = exportPhase7Persistence(store);
  assert.equal(exported.usable, false);
  assert.equal(exported.jobs.length, 0);
  const partial = evaluateSmallBatchPhase7(store);
  closed(partial);
  assert.equal(partial.reason, "partial_transition");
  assert.equal(partial.writesIssued, 0);

  const other = createPhase7MockPersistence();
  prepareSend(other, {
    preview: { snapshotId: "preview-conflict", sku: second.sku, signature: "sig-conflict" },
    job: { jobId: "job-conflict", sku: second.sku },
  });
  assert.equal(recordDurableOutcome(other, { sku: second.sku, outcome: "timeout" }).ok, true);
  assert.equal(recordDurableOutcome(other, { sku: second.sku, outcome: "timeout" }).reason, "duplicate_send_refused");
  assert.equal(recordDurableOutcome(other, { sku: second.sku, outcome: "success" }).reason, "outcome_conflict");
  assert.equal(recordDurableOutcome(other, { sku: second.sku, outcome: "uncertain" }).reason, "outcome_conflict");
  assert.equal(claimRequestSent(other, { jobId: "job-conflict", sku: second.sku }).reason, "request_already_sent");
  const restarted = importPhase7Persistence(exportPhase7Persistence(other));
  assert.equal(restarted.jobs.find({ jobId: "job-conflict" }).docs[0].requestSent, true);
  assert.equal(reconcileAfterRestart(restarted, second.sku).secondSendRefused, true);
  assert.equal(recordDurableOutcome(restarted, { sku: second.sku, outcome: "success" }).ok, false);
});

test("incomplete and malicious snapshots stay unusable and denied", () => {
  const store = createPhase7MockPersistence();
  seedDeniedAuthorizations(store);
  store.authorizations.compareAndSet({ sku: "KLF03PGEU" }, { granted: true });
  setPhase7ReadsComplete(store, false);
  const incomplete = exportPhase7Persistence(store);
  assert.equal(incomplete.usable, false);
  assert.equal(incomplete.readsComplete, false);
  assert.equal(incomplete.authorizations.length, 0);
  const blocked = importPhase7Persistence(incomplete);
  assert.equal(blocked.state.permanentlyDisabled, true);
  setPhase7ReadsComplete(blocked, true);
  assert.equal(blocked.state.usable, false);
  assert.equal(blocked.authorizations.find({}).docs.length, 0);
  const blockedReport = evaluateSmallBatchPhase7(blocked);
  closed(blockedReport);
  assert.equal(blockedReport.reason, "read_incomplete");
  assert.equal(blockedReport.productionPersistenceConnected, false);

  const healthy = createPhase7MockPersistence();
  seedDeniedAuthorizations(healthy);
  prepareSend(healthy, {
    preview: { snapshotId: "preview-safe", sku: "KLF03PGEU", signature: "sig-safe" },
    job: { jobId: "job-safe", sku: "KLF03PGEU" },
  });
  const snapshot = exportPhase7Persistence(healthy);
  snapshot.authorizations[0].granted = true;
  const denied = importPhase7Persistence(snapshot);
  assert.equal(denied.state.usable, true);
  assert.equal(denied.authorizations.find({ sku: "KLF03PGEU" }).docs[0].granted, false);
  const grantedReport = evaluateSmallBatchPhase7(denied, { granted: true, updateAuthorization: true });
  closed(grantedReport);
  assert.equal(grantedReport.updateAuthorization, false);

  const conflict = exportPhase7Persistence(healthy);
  conflict.jobs[0].giniProductId = "599060";
  const conflicted = importPhase7Persistence(conflict);
  assert.equal(conflicted.state.permanentlyDisabled, true);
  assert.equal(conflicted.state.disabledReason, "identity_conflict");
  closed(evaluateSmallBatchPhase7(conflicted));

  const duplicateAudit = exportPhase7Persistence(healthy);
  duplicateAudit.jobs[0].status = "completed";
  duplicateAudit.audits = [
    {
      skuKey: phase7SkuKey("KLF03PGEU"),
      sku: "KLF03PGEU",
      productId: "6ad7963ddd26f959d462f8e7",
      giniProductId: "599059",
      jobId: "job-safe",
      outcome: "success",
      status: "updated",
      requestSent: true,
    },
    {
      skuKey: phase7SkuKey("KLF03PGEU"),
      sku: "KLF03PGEU",
      productId: "6ad7963ddd26f959d462f8e7",
      giniProductId: "599059",
      jobId: "job-safe",
      outcome: "timeout",
      status: "uncertain",
      requestSent: true,
    },
  ];
  const duplicated = importPhase7Persistence(duplicateAudit);
  assert.equal(duplicated.state.permanentlyDisabled, true);
  assert.equal(claimRequestSent(duplicated, { jobId: "job-safe", sku: "KLF03PGEU" }).ok, false);

  const connected = exportPhase7Persistence(healthy);
  connected.connected = true;
  assert.equal(importPhase7Persistence(connected).state.usable, false);
  assert.equal(importPhase7Persistence(null).state.permanentlyDisabled, true);
});

test("the module imports nothing and matches the frozen identities", () => {
  const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const seen = new Set();
  function walk(rel) {
    const abs = path.resolve(serverRoot, rel);
    if (seen.has(abs)) return;
    seen.add(abs);
    const text = fs.readFileSync(abs, "utf8");
    for (const match of text.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
      let next = path.normalize(path.join(path.dirname(rel), match[1]));
      if (!next.endsWith(".js")) next += ".js";
      walk(next);
    }
  }
  walk("src/utils/giniSmallBatchPhase7.js");
  assert.equal(seen.size, 1);
  const source = fs.readFileSync(path.join(serverRoot, "src/utils/giniSmallBatchPhase7.js"), "utf8");
  assert.equal(/mongoose|giniConnection|performGini/.test(source), false);
  assert.match(PHASE7_DURABILITY_LIMIT, /no journal/);
  assert.equal(PHASE7_FUTURE_MONGODB_REQUIREMENTS.some((item) => item.includes("unique index jobs.skuKey")), true);
  assert.equal(PHASE7_FUTURE_MONGODB_REQUIREMENTS.some((item) => item.includes("not atomic")), true);
  for (const value of ["KLF03PGEU", "NJ---138", "  a  b ", "", null]) {
    assert.equal(phase7SkuKey(value), giniSkuKey(value));
  }
  const samples = [
    "NJ---138",
    "nj---138",
    "TSF01PBEU",
    "tsf01pbeu",
    "1035-BLUE",
    "1035-blue",
    "WK101AI---WK1100GR",
    "KLF03PGEU",
    "",
    { sku: "OTHER", productId: "6ac1f5e7d59261fbdd381673", giniProductId: "1" },
    { sku: "KLF03PGEU", productId: "6ad7963ddd26f959d462f8bd", giniProductId: "599059" },
    { sku: "KLF03PGEU", productId: "6ad7963ddd26f959d462f8e7", giniProductId: "599058" },
    GINI_PILOT_UPDATE,
    SMALL_BATCH_PHASE3_CANDIDATES[2],
  ];
  for (const sample of samples) {
    assert.equal(phase7ReplayRefusal(sample), giniPilotReplayRefusal(sample), JSON.stringify(sample));
  }
  assert.equal(SMALL_BATCH_PHASE7_CANDIDATES.length, 3);
  for (let index = 0; index < 3; index += 1) {
    const expected = SMALL_BATCH_PHASE3_CANDIDATES[index];
    const actual = SMALL_BATCH_PHASE7_CANDIDATES[index];
    for (const key of ["sku", "productId", "giniProductId", "confirmedPrice", "plannedPrice", "quantity", "categoryId", "subcategoryId"]) {
      assert.equal(actual[key], expected[key], key);
    }
  }
  assert.deepEqual(SMALL_BATCH_PHASE7_CANDIDATES.map((item) => item.giniProductId), ["599059", "599060", "599061"]);
});

test("direct collection attacks cannot split a sku or reopen a sent job", () => {
  const store = createPhase7MockPersistence();
  const [candidate, second, third] = SMALL_BATCH_PHASE7_CANDIDATES;
  prepareSend(store, {
    preview: { snapshotId: "preview-attack", sku: candidate.sku, signature: "sig-attack" },
    job: { jobId: "job-a", sku: candidate.sku },
  });
  assert.equal(stageUnsentJob(store, { jobId: "job-b", sku: candidate.sku }).reason, "job_exists");
  const forged = store.jobs.insertOne({
    jobId: "job-forged",
    sku: candidate.sku,
    skuKey: "forged-key",
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    status: "running",
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
  });
  assert.equal(forged.ok, false);
  assert.equal(forged.reason, "identity_conflict");
  assert.equal(store.jobs.find({ sku: candidate.sku }).docs.length, 1);
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { skuKey: "forged-key" }).reason, "identity_conflict");
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { productId: second.productId }).reason, "identity_conflict");
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { giniProductId: second.giniProductId }).reason, "identity_conflict");
  assert.equal(store.jobs.find({ jobId: "job-a" }).docs[0].skuKey, phase7SkuKey(candidate.sku));
  assert.equal(claimRequestSent(store, { jobId: "job-b", sku: candidate.sku }).reason, "request_already_sent");
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { requestSent: null }).reason, "request_already_sent");
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { requestSent: false }).reason, "request_already_sent");
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { sendCount: 0 }).reason, "request_already_sent");
  assert.equal(store.jobs.find({ jobId: "job-a" }).docs[0].requestSent, true);
  assert.equal(store.jobs.find({ jobId: "job-a" }).docs[0].sendCount, 1);
  assert.equal(recordDurableOutcome(store, { sku: candidate.sku, outcome: "success" }).ok, true);
  assert.equal(store.jobs.compareAndSet({ jobId: "job-a" }, { status: "running" }).reason, "request_already_sent");
  assert.equal(store.jobs.find({ jobId: "job-a" }).docs[0].status, "completed");
  assert.equal(store.audits.compareAndSet({ sku: candidate.sku }, { skuKey: "forged-key" }).reason, "identity_conflict");
  assert.equal(store.audits.compareAndSet({ sku: candidate.sku }, { productId: second.productId }).reason, "identity_conflict");
  assert.equal(store.audits.compareAndSet({ sku: candidate.sku }, { outcome: "timeout" }).reason, "outcome_conflict");
  assert.equal(recordDurableOutcome(store, { sku: candidate.sku, outcome: "timeout" }).reason, "outcome_conflict");
  assert.equal(recordDurableOutcome(store, { sku: candidate.sku, outcome: "success" }).reason, "duplicate_send_refused");
  assert.equal(store.audits.find({ sku: candidate.sku }).docs[0].commitState, "committed");
  assert.equal(store.audits.find({ sku: candidate.sku }).docs[0].skuKey, phase7SkuKey(candidate.sku));
  assert.equal(store.jobs.insertOne({
    jobId: "job-race",
    sku: second.sku,
    skuKey: phase7SkuKey(second.sku),
    productId: second.productId,
    giniProductId: second.giniProductId,
    status: "running",
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
  }).ok, true);
  assert.equal(acquireSkuLock(store, { jobId: "job-race", sku: second.sku }).ok, true);
  const raceFilter = {
    jobId: "job-race",
    sku: second.sku,
    skuKey: phase7SkuKey(second.sku),
    productId: second.productId,
    giniProductId: second.giniProductId,
    status: "running",
    requestSent: false,
    sendCount: 0,
    reconcileReads: 0,
  };
  const race = [
    store.jobs.compareAndSet(raceFilter, { requestSent: true, sendCount: 1, reconcileReads: 0 }),
    store.jobs.compareAndSet(raceFilter, { requestSent: true, sendCount: 1, reconcileReads: 0 }),
  ];
  assert.deepEqual(race.map((result) => result.matched), [1, 0]);
  assert.equal(store.jobs.find({ sku: second.sku, requestSent: true }).docs.length, 1);
  const snapshot = exportPhase7Persistence(store);
  snapshot.jobs[0].skuKey = "forged-key";
  assert.equal(importPhase7Persistence(snapshot).state.permanentlyDisabled, true);
  const nullSent = exportPhase7Persistence(store);
  nullSent.jobs[0].requestSent = null;
  assert.equal(importPhase7Persistence(nullSent).state.usable, false);
  const restarted = importPhase7Persistence(exportPhase7Persistence(store));
  assert.equal(claimRequestSent(restarted, { jobId: "job-a", sku: candidate.sku }).reason, "request_already_sent");
  assert.equal(reconcileAfterRestart(restarted, candidate.sku).secondSendRefused, true);
  assert.equal(reconcileAfterRestart(restarted, candidate.sku).reason, "already_reconciled");
  assert.equal(restarted.state.recoveryReads, 1);
  const report = evaluateSmallBatchPhase7(restarted);
  closed(report);
  assert.equal(report.stoppedAt, candidate.sku);
  assert.deepEqual(report.notStarted, [second.sku, third.sku]);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
});

test("a partial audit is incomplete and stops later skus", () => {
  const [candidate, second, third] = SMALL_BATCH_PHASE7_CANDIDATES;
  const later = [second.sku, third.sku];
  function sentStore(id) {
    const store = createPhase7MockPersistence();
    prepareSend(store, {
      preview: { snapshotId: id, sku: candidate.sku, signature: id },
      job: { jobId: id, sku: candidate.sku },
    });
    return store;
  }
  const missed = sentStore("job-miss-audit");
  assert.equal(injectPhase7StepFailure(missed, "before_job_transition").ok, true);
  const missedResult = recordDurableOutcome(missed, { sku: candidate.sku, outcome: "success" });
  assert.equal(missedResult.ok, false);
  assert.equal(missedResult.reason, "partial_transition");
  assert.equal(missed.audits.find({}).docs[0].commitState, "pending");
  assert.equal(missed.jobs.find({ jobId: "job-miss-audit" }).docs[0].status, "running");
  assert.equal(missed.jobs.find({ jobId: "job-miss-audit" }).docs[0].requestSent, true);
  const missedRecovery = reconcileAfterRestart(missed, candidate.sku);
  assert.equal(missedRecovery.secondSendRefused, true);
  assert.notEqual(missedRecovery.outcome, "success");
  assert.equal(claimRequestSent(missed, { jobId: "job-miss-audit", sku: candidate.sku }).reason, "request_already_sent");
  const missedReport = evaluateSmallBatchPhase7(missed);
  closed(missedReport);
  assert.equal(missedReport.reason, "partial_transition");
  assert.equal(missedReport.stoppedAt, candidate.sku);
  assert.deepEqual(missedReport.notStarted, later);
  assert.equal(missedReport.executionReady, false);
  assert.equal(missedReport.writesIssued, 0);

  const uncommitted = sentStore("job-uncommitted");
  assert.equal(injectPhase7StepFailure(uncommitted, "before_commit_marker").ok, true);
  const uncommittedResult = recordDurableOutcome(uncommitted, { sku: candidate.sku, outcome: "success" });
  assert.equal(uncommittedResult.ok, false);
  assert.equal(uncommittedResult.reason, "partial_transition");
  assert.equal(uncommitted.audits.find({}).docs[0].commitState, "pending");
  assert.equal(uncommitted.audits.find({}).docs[0].outcome, "success");
  assert.equal(uncommitted.jobs.find({ jobId: "job-uncommitted" }).docs[0].status, "completed");
  const uncommittedRecovery = reconcileAfterRestart(uncommitted, candidate.sku);
  assert.equal(uncommittedRecovery.secondSendRefused, true);
  assert.notEqual(uncommittedRecovery.outcome, "success");
  assert.equal(uncommitted.audits.compareAndSet({ jobId: "job-uncommitted" }, { commitState: "committed" }).ok, false);
  const uncommittedReport = evaluateSmallBatchPhase7(uncommitted);
  closed(uncommittedReport);
  assert.equal(uncommittedReport.stoppedAt, candidate.sku);
  assert.deepEqual(uncommittedReport.notStarted, later);
  assert.equal(uncommittedReport.updateAuthorization, false);

  const inserted = sentStore("job-insert-fail");
  assert.equal(injectPhase7StepFailure(inserted, "before_audit_insert").ok, true);
  assert.equal(recordDurableOutcome(inserted, { sku: candidate.sku, outcome: "timeout" }).reason, "injected_failure");
  assert.equal(inserted.audits.find({}).docs.length, 0);
  assert.equal(inserted.jobs.find({ jobId: "job-insert-fail" }).docs[0].requestSent, true);
  assert.equal(claimRequestSent(inserted, { jobId: "job-insert-fail", sku: candidate.sku }).reason, "request_already_sent");
  assert.equal(recordDurableOutcome(inserted, { sku: candidate.sku, outcome: "uncertain" }).ok, true);
  assert.equal(recordDurableOutcome(inserted, { sku: candidate.sku, outcome: "success" }).ok, false);
});
