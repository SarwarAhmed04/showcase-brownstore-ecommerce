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
import { SMALL_BATCH_PHASE2_REPORT_KEYS, SMALL_BATCH_PHASE2_RESULT_KEYS } from "./utils/giniSmallBatchPhase2.js";
import {
  SMALL_BATCH_PHASE3_CANDIDATES,
  SMALL_BATCH_PHASE3_FUTURE_PLAN,
  SMALL_BATCH_PHASE3_REPORT_KEYS,
  assessSmallBatchPhase3Readiness,
  compareSmallBatchPhase2Report,
} from "./utils/giniSmallBatchPhase3.js";

function gatesOff() {
  for (const name of CANDIDATE_WRITE_GATES) delete process.env[name];
}

function phase2Result(candidate, extra = {}) {
  const result = {
    sku: candidate.sku,
    productId: candidate.productId,
    giniProductId: candidate.giniProductId,
    confirmedPrice: candidate.confirmedPrice,
    plannedPrice: candidate.plannedPrice,
    quantity: candidate.quantity,
    livePrice: candidate.confirmedPrice,
    liveQuantity: candidate.quantity,
    liveSku: candidate.sku,
    liveGiniProductId: candidate.giniProductId,
    savedCategoryId: "9",
    savedSubcategoryId: "21",
    liveCategoryId: "9",
    liveSubcategoryId: "21",
    identityMatched: true,
    categoryMatched: true,
    priceMatched: true,
    quantityMatched: true,
    verified: true,
    reason: "",
    updateAuthorization: false,
  };
  return { ...result, ...extra };
}

function matchingPhase2Report(results = SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => phase2Result(candidate))) {
  return {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: 3,
    updateAuthorization: false,
    liveVerification: "verified",
    writeGatesOff: true,
    verified: true,
    reason: "",
    sku: "",
    selectedCount: 3,
    results,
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
  assert.deepEqual(report.freshMismatches, ["fresh_selector_comparison_required"]);
  assert.equal(report.candidates.every((candidate) => candidate.historicalEvidence === true && candidate.freshVerification === false), true);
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

test("a complete Phase 2 report can match without authorizing the batch", () => {
  gatesOff();
  const pending = compareSmallBatchPhase2Report(undefined);
  assert.equal(pending.status, "pending");
  assert.equal(pending.matches, false);
  const historical = compareSmallBatchPhase2Report({ candidates: SMALL_BATCH_PHASE3_CANDIDATES });
  assert.equal(historical.matches, false);
  assert.equal(historical.mismatches.includes("report_shape"), true);
  const matched = assessSmallBatchPhase3Readiness({ gatesOff: true, freshPhase2Report: matchingPhase2Report() });
  assert.equal(matched.freshComparisonStatus, "matched");
  assert.equal(matched.identitiesStillMatch, true);
  assert.equal(matched.freshVerification, true);
  assert.equal(matched.historicalEvidence, true);
  assert.equal(matched.candidates.every((candidate) => candidate.freshVerification === false), true);
  assert.equal(matched.executionReady, false);
  assert.equal(matched.batchAuthorized, false);
  assert.equal(matched.updateAuthorization, false);
  assert.equal(matched.writesIssued, 0);
  assert.deepEqual(matched.freshMismatches, []);
  assert.equal(matched.blockers.includes("fresh_report_rejected"), false);
  assert.equal(matched.blockers.includes("fresh_local_reread_required"), true);
  assert.equal(matched.blockers.includes("batch_executor_absent"), true);
  assert.deepEqual(Object.keys(matchingPhase2Report()), [...SMALL_BATCH_PHASE2_REPORT_KEYS]);
  assert.deepEqual(Object.keys(matchingPhase2Report().results[0]), [...SMALL_BATCH_PHASE2_RESULT_KEYS]);
});

test("partial, duplicate, and mismatched Phase 2 reports are rejected", () => {
  gatesOff();
  const fresh = matchingPhase2Report();
  fresh.results[2] = phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[2], { liveCategoryId: "8", categoryMatched: false, verified: false });
  const category = assessSmallBatchPhase3Readiness({ gatesOff: true, freshPhase2Report: fresh });
  assert.equal(category.freshComparisonStatus, "mismatch");
  assert.equal(category.identitiesStillMatch, false);
  assert.equal(category.freshVerification, false);
  assert.equal(category.blockers.includes("fresh_report_rejected"), true);
  assert.equal(category.freshMismatches.includes("HMF01RDEU:category"), true);
  assert.equal(category.freshMismatches.includes("HMF01RDEU:verification"), true);
  assert.equal(category.executionReady, false);

  const partial = matchingPhase2Report(fresh.results.slice(0, 2));
  partial.giniProductRequests = 2;
  partial.selectedCount = 2;
  partial.verified = false;
  partial.liveVerification = "failed";
  const missing = assessSmallBatchPhase3Readiness({ gatesOff: true, freshPhase2Report: partial });
  assert.equal(missing.identitiesStillMatch, false);
  assert.equal(missing.freshMismatches.includes("result_count"), true);
  assert.equal(missing.freshMismatches.includes("request_count"), true);

  const duplicate = matchingPhase2Report([
    phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[0]),
    phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[0]),
    phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[1]),
  ]);
  const duplicated = assessSmallBatchPhase3Readiness({ gatesOff: true, freshPhase2Report: duplicate });
  assert.equal(duplicated.freshMismatches.includes("KLF03PGEU:duplicate"), true);
  assert.equal(duplicated.freshMismatches.includes("HMF01RDEU:missing"), true);
  assert.equal(duplicated.executionReady, false);
  assert.equal(duplicated.updateAuthorization, false);

  const priced = matchingPhase2Report();
  priced.results[0] = phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[0], { livePrice: 412500, priceMatched: false });
  const price = assessSmallBatchPhase3Readiness({ gatesOff: true, freshPhase2Report: priced });
  assert.equal(price.freshMismatches.includes("KLF03PGEU:price"), true);
  assert.equal(price.freshMismatches.includes("KLF03PGEU:verification"), true);
  assert.equal(price.batchAuthorized, false);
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
    const report = assessSmallBatchPhase3Readiness({ gatesOff: true, freshPhase2Report: matchingPhase2Report() });
    assert.equal(report.writeGatesOff, false);
    assert.equal(report.executionReady, false);
    assert.equal(report.blockers[0], "write_gates_enabled");
    assert.equal(report.updateAuthorization, false);
    assert.equal(report.identitiesStillMatch, true);
  } finally {
    delete process.env.GINI_ALLOW_LIVE_UPDATE_WRITES;
  }
});
