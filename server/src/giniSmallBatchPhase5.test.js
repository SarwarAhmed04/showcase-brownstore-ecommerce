import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { CANDIDATE_WRITE_GATES } from "./utils/giniCandidateLiveIdentity.js";
import {
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  giniPilotReplayRefusal,
} from "./utils/giniProductUpdateContract.js";
import { SMALL_BATCH_PHASE3_CANDIDATES } from "./utils/giniSmallBatchPhase3.js";
import {
  SMALL_BATCH_PHASE5_PERSISTENCE,
  SMALL_BATCH_PHASE5_REPORT_KEYS,
  SMALL_BATCH_PHASE5_STANDING_BLOCKERS,
  SMALL_BATCH_PHASE5_WRITE_PATHS,
  assessSmallBatchPhase5Readiness,
  smallBatchPhase5ClaimDurability,
} from "./utils/giniSmallBatchPhase5.js";

function gatesOff() {
  for (const name of CANDIDATE_WRITE_GATES) delete process.env[name];
  delete process.env.GINI_VARIANT_STOCK_PATCH_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_VARIANT_STOCK_PATCH;
  delete process.env.GINI_VARIANT_TEST_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_VARIANT_TEST;
}

function closed(report) {
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.executorConnected, false);
  for (const blocker of SMALL_BATCH_PHASE5_STANDING_BLOCKERS) {
    assert.equal(report.blockers.includes(blocker), true, blocker);
  }
}

test("the architecture keeps three ungranted price-only records and stays closed", () => {
  gatesOff();
  const before = GINI_COMPLETED_PILOT_UPDATES.map((item) => [item.sku, item.productId, item.giniProductId]);
  const report = assessSmallBatchPhase5Readiness({
    granted: true,
    executionReady: true,
    batchAuthorized: true,
    updateAuthorization: true,
    writesIssued: 3,
    authorizations: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => ({ sku: candidate.sku, granted: true })),
  });
  assert.deepEqual(Object.keys(report), [...SMALL_BATCH_PHASE5_REPORT_KEYS]);
  assert.deepEqual(report.serialOrder, ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]);
  assert.deepEqual(report.authorizations.map((item) => [
    item.sku,
    item.productId,
    item.giniProductId,
    item.confirmedPrice,
    item.plannedPrice,
    item.quantity,
    item.categoryId,
    item.subcategoryId,
    item.body.price,
    item.granted,
    item.persisted,
    item.priceOnly,
  ]), [
    ["KLF03PGEU", "6ad7963ddd26f959d462f8e7", "599059", 328500, 412500, 4, "9", "21", 412500, false, false, true],
    ["KLF03CHMEU", "6ad7963ddd26f959d462f8ec", "599060", 252750, 317500, 1, "9", "21", 317500, false, false, true],
    ["HMF01RDEU", "6ad7963ddd26f959d462f8f2", "599061", 328500, 412500, 2, "9", "21", 412500, false, false, true],
  ]);
  assert.equal(report.authorizations.every((item) => Object.keys(item.body).length === 1), true);
  closed(report);
  assert.equal(report.writeGatesOff, true);
  assert.equal(report.independentWritePathsOff, true);
  assert.equal(report.registryUntouched, true);
  assert.equal(report.allowlistUntouched, true);
  assert.deepEqual(GINI_COMPLETED_PILOT_UPDATES.map((item) => [item.sku, item.productId, item.giniProductId]), before);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.confirmedPrice, 303250);
  assert.equal(giniPilotReplayRefusal({ sku: "NJ---138", productId: "6ac1f5e7d59261fbdd381673", giniProductId: "577951" }), "completed_pilot_replay_refused");
  assert.equal(giniPilotReplayRefusal(GINI_PILOT_UPDATE), "completed_pilot_replay_refused");
  assert.equal(giniPilotReplayRefusal(SMALL_BATCH_PHASE3_CANDIDATES[0]), "");
});

test("stored claims survive a restart and a sent job cannot be repeated", () => {
  const durability = smallBatchPhase5ClaimDurability();
  assert.equal(durability.inProcessLatchDurable, false);
  assert.equal(durability.storedPreviewClaim, true);
  assert.equal(durability.previewClaimAtomic, true);
  assert.equal(durability.previewClaimMatchesUnclaimedOnly, true);
  assert.equal(SMALL_BATCH_PHASE5_PERSISTENCE.includes("preview_claim_is_an_atomic_conditional_match_on_an_unclaimed_snapshot"), true);
  assert.equal(durability.storedRequestSentClaim, true);
  assert.equal(durability.uniqueSkuLock, true);
  assert.equal(durability.openAuditBlocksResend, true);
  assert.equal(durability.crashRecoveryReadsOnce, true);
  assert.equal(durability.sentJobResume, false);
  assert.equal(durability.secondSendAfterSuccess, false);
  assert.equal(durability.secondSendAfterUncertain, false);
  assert.equal(durability.secondSendAfterTimeout, false);
  assert.equal(durability.sendsPerAuthorizedSku, 1);
  assert.equal(durability.priceOnly, true);
  for (const rule of [
    "process_restart_does_not_clear_a_stored_claim",
    "in_process_latch_alone_is_insufficient",
    "sent_job_is_not_resumed",
    "partial_success_stops_the_serial_batch",
    "confirmed_sku_joins_a_separate_completed_set",
    "authorization_record_is_not_issued",
  ]) {
    assert.equal(SMALL_BATCH_PHASE5_PERSISTENCE.includes(rule), true, rule);
  }
});

test("every independent write path stays off and cannot be turned on by the review", () => {
  gatesOff();
  const quiet = assessSmallBatchPhase5Readiness();
  assert.equal(CANDIDATE_WRITE_GATES.length, 16);
  assert.equal(quiet.writePaths.length, SMALL_BATCH_PHASE5_WRITE_PATHS.length);
  assert.equal(quiet.writePaths.every((path) => path.enabled === false && path.mustStayOff === true), true);
  const noisy = assessSmallBatchPhase5Readiness({
    env: {
      GINI_ALLOW_LIVE_UPDATE_WRITES: "true",
      GINI_VARIANT_STOCK_PATCH_ENABLED: "true",
    },
  });
  closed(noisy);
  assert.equal(noisy.writeGatesOff, false);
  assert.equal(noisy.independentWritePathsOff, false);
  assert.equal(noisy.blockers.includes("write_gates_enabled"), true);
  assert.equal(noisy.blockers.includes("independent_write_path_enabled"), true);
  assert.equal(noisy.executionReady, false);
  assert.equal(process.env.GINI_ALLOW_LIVE_UPDATE_WRITES, undefined);
  const source = fs.readFileSync(new URL("./utils/giniSmallBatchPhase5.js", import.meta.url), "utf8");
  for (const word of ["mongoose", "giniConnection", "performGiniJsonRequest", "performGiniRequest", "updateOne", "\"PUT\"", "\"POST\"", "\"PATCH\"", "\"DELETE\""]) {
    assert.equal(source.includes(word), false, word);
  }
});
