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
import { smallBatchIdentityExcluded } from "./utils/giniSmallBatchPhase1.js";
import {
  SMALL_BATCH_PHASE3_CANDIDATES,
  SMALL_BATCH_PHASE3_FUTURE_PLAN,
  SMALL_BATCH_PHASE3_REPORT_KEYS,
  assessSmallBatchPhase3Readiness,
  compareSmallBatchHistoricalEvidence,
} from "./utils/giniSmallBatchPhase3.js";

function gatesOff() {
  for (const name of CANDIDATE_WRITE_GATES) delete process.env[name];
}

function matchingFresh() {
  return {
    phase1Candidates: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => ({
      sku: candidate.sku,
      productId: candidate.productId,
      giniProductId: candidate.giniProductId,
      confirmedPrice: candidate.confirmedPrice,
      plannedPrice: candidate.plannedPrice,
      quantity: candidate.quantity,
      categoryId: "9",
      subcategoryId: "21",
      confirmFullHash: true,
      updateAuthorization: false,
    })),
    phase2Results: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => ({
      sku: candidate.sku,
      productId: candidate.productId,
      giniProductId: candidate.giniProductId,
      livePrice: candidate.confirmedPrice,
      quantity: candidate.quantity,
      savedCategoryId: "9",
      savedSubcategoryId: "21",
      liveCategoryId: "9",
      liveSubcategoryId: "21",
      identityMatched: true,
      categoryMatched: true,
      priceMatched: true,
      quantityMatched: true,
      verified: true,
      updateAuthorization: false,
    })),
  };
}

test("historical Phase 2 identities are frozen and execution stays unauthorized", () => {
  gatesOff();
  assert.equal(CANDIDATE_WRITE_GATES.length, 16);
  assert.deepEqual(SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => [
    candidate.sku,
    candidate.productId,
    candidate.giniProductId,
    candidate.confirmedPrice,
    candidate.plannedPrice,
    candidate.quantity,
    candidate.categoryId,
    candidate.subcategoryId,
  ]), [
    ["KLF03PGEU", "6ad7963ddd26f959d462f8e7", "599059", 328500, 412500, 4, "9", "21"],
    ["KLF03CHMEU", "6ad7963ddd26f959d462f8ec", "599060", 252750, 317500, 1, "9", "21"],
    ["HMF01RDEU", "6ad7963ddd26f959d462f8f2", "599061", 328500, 412500, 2, "9", "21"],
  ]);
  for (const candidate of SMALL_BATCH_PHASE3_CANDIDATES) {
    assert.equal(candidate.historicalEvidence, true);
    assert.equal(candidate.freshVerification, false);
    assert.equal(candidate.livePrice, candidate.confirmedPrice);
    assert.equal(smallBatchIdentityExcluded(candidate), false);
    assert.equal(giniPilotReplayRefusal(candidate), "");
  }
  const report = assessSmallBatchPhase3Readiness({ gatesOff: true });
  assert.deepEqual(Object.keys(report), [...SMALL_BATCH_PHASE3_REPORT_KEYS]);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.identitiesFrozen, true);
  assert.equal(report.historicalEvidence, true);
  assert.equal(report.freshVerification, false);
  assert.equal(report.freshComparisonStatus, "pending");
  assert.equal(report.identitiesStillMatch, false);
  assert.equal(report.blockers.includes("fresh_selector_comparison_required"), true);
  assert.equal(report.blockers.includes("fresh_local_reread_required"), true);
  assert.equal(report.blockers.includes("no_per_sku_authorization"), true);
  assert.equal(report.blockers.includes("batch_executor_absent"), true);
  assert.equal(report.blockers.includes("identity_unfrozen"), false);
  assert.deepEqual(report.candidates.map((candidate) => candidate.productId), [
    "6ad7963ddd26f959d462f8e7",
    "6ad7963ddd26f959d462f8ec",
    "6ad7963ddd26f959d462f8f2",
  ]);
  assert.deepEqual(report.futurePlan, [...SMALL_BATCH_PHASE3_FUTURE_PLAN]);
});

test("a matching fresh selector comparison still does not authorize the batch", () => {
  gatesOff();
  const pending = compareSmallBatchHistoricalEvidence(undefined);
  assert.equal(pending.status, "pending");
  assert.equal(pending.matches, false);
  const matched = assessSmallBatchPhase3Readiness({ gatesOff: true, freshComparison: matchingFresh() });
  assert.equal(matched.freshComparisonStatus, "matched");
  assert.equal(matched.identitiesStillMatch, true);
  assert.equal(matched.freshVerification, false);
  assert.equal(matched.executionReady, false);
  assert.equal(matched.batchAuthorized, false);
  assert.equal(matched.updateAuthorization, false);
  assert.equal(matched.writesIssued, 0);
  assert.equal(matched.blockers.includes("identity_or_category_mismatch"), false);
  assert.equal(matched.blockers.includes("fresh_local_reread_required"), true);
  assert.equal(matched.blockers.includes("batch_executor_absent"), true);
});

test("a changed identity or category is a mismatch and stays unauthorized", () => {
  gatesOff();
  const fresh = matchingFresh();
  fresh.phase2Results[2] = { ...fresh.phase2Results[2], liveCategoryId: "8", categoryMatched: false, verified: false };
  const category = assessSmallBatchPhase3Readiness({ gatesOff: true, freshComparison: fresh });
  assert.equal(category.freshComparisonStatus, "mismatch");
  assert.equal(category.identitiesStillMatch, false);
  assert.equal(category.blockers.includes("identity_or_category_mismatch"), true);
  assert.equal(category.executionReady, false);

  const swapped = matchingFresh();
  swapped.phase1Candidates[0] = { ...swapped.phase1Candidates[0], giniProductId: "599058" };
  const identity = assessSmallBatchPhase3Readiness({ gatesOff: true, freshComparison: swapped });
  assert.equal(identity.identitiesStillMatch, false);
  assert.equal(identity.executionReady, false);
  assert.equal(identity.updateAuthorization, false);
});

test("a caller cannot authorize the batch or replace the historical rows", () => {
  gatesOff();
  const report = assessSmallBatchPhase3Readiness({
    gatesOff: true,
    updateAuthorization: true,
    executionReady: true,
    batchAuthorized: true,
    candidates: [{ sku: "NJ---138", productId: "6ac1f5e7d59261fbdd381673", giniProductId: "577951" }],
  });
  assert.equal(report.executionReady, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.batchAuthorized, false);
  assert.deepEqual(report.candidates.map((candidate) => candidate.sku), ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]);
  assert.deepEqual(report.candidates.map((candidate) => candidate.giniProductId), ["599059", "599060", "599061"]);
});

test("completed pilots stay replay-blocked and the allowlist stays on TSF01PBEU", () => {
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_ALLOWLIST[0], GINI_PILOT_UPDATE);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.confirmedPrice, 303250);
  assert.equal(GINI_PILOT_UPDATE.productId, "6ad7963ddd26f959d462f8bd");
  assert.equal(GINI_PILOT_UPDATE.giniProductId, "599058");
  assert.equal(GINI_COMPLETED_PILOT_UPDATES.some((item) => item === GINI_PILOT_UPDATE), false);
  for (const item of GINI_COMPLETED_PILOT_UPDATES) {
    assert.equal(giniPilotReplayRefusal(item.sku), "completed_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ productId: item.productId }), "completed_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ giniProductId: item.giniProductId }), "completed_pilot_replay_refused");
  }
  assert.equal(giniPilotReplayRefusal("NJ---138"), "completed_pilot_replay_refused");
  assert.equal(giniPilotReplayRefusal("TSF01PBEU"), "completed_pilot_replay_refused");
  const source = fs.readFileSync(new URL("./utils/giniSmallBatchPhase3.js", import.meta.url), "utf8");
  for (const word of ["performGiniJsonRequest", "performGiniRequest", "mongoose", "updateOne", "\"PUT\"", "\"POST\"", "\"PATCH\"", "\"DELETE\""]) {
    assert.equal(source.includes(word), false, word);
  }
});

test("gates that are on keep the readiness report closed", () => {
  process.env.GINI_ALLOW_LIVE_UPDATE_WRITES = "true";
  try {
    const report = assessSmallBatchPhase3Readiness({ gatesOff: true, freshComparison: matchingFresh() });
    assert.equal(report.writeGatesOff, false);
    assert.equal(report.executionReady, false);
    assert.equal(report.blockers[0], "write_gates_enabled");
    assert.equal(report.updateAuthorization, false);
    assert.equal(report.identitiesStillMatch, true);
  } finally {
    delete process.env.GINI_ALLOW_LIVE_UPDATE_WRITES;
  }
});
