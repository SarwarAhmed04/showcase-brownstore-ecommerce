import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { CANDIDATE_WRITE_GATES } from "./utils/giniCandidateLiveIdentity.js";
import { smallBatchPhase2Report } from "./utils/giniSmallBatchPhase2.js";
import {
  SMALL_BATCH_PHASE3_CANDIDATES,
  SMALL_BATCH_PHASE3_WORKFLOW_KEYS,
  reviewSmallBatchPhase3,
} from "./utils/giniSmallBatchPhase3.js";
import { phase2InvokedAsCli } from "./scripts/giniSmallBatchPhase2.js";
import { phase3InvokedAsCli, runSmallBatchPhase3 } from "./scripts/giniSmallBatchPhase3.js";

function gatesOff() {
  for (const name of CANDIDATE_WRITE_GATES) delete process.env[name];
}

function phase2Result(candidate, extra = {}) {
  return {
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
    ...extra,
  };
}

function phase2Success() {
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
    results: SMALL_BATCH_PHASE3_CANDIDATES.map((candidate) => phase2Result(candidate)),
  };
}

test("importing Phase 2 does not enter its command", () => {
  assert.equal(phase2InvokedAsCli(), false);
  assert.equal(phase3InvokedAsCli(), false);
  const source = fs.readFileSync(new URL("./scripts/giniSmallBatchPhase2.js", import.meta.url), "utf8");
  assert.equal(source.includes("if (phase2InvokedAsCli()) main();"), true);
  const orchestrator = fs.readFileSync(new URL("./scripts/giniSmallBatchPhase3.js", import.meta.url), "utf8");
  assert.equal(orchestrator.includes("runSmallBatchPhase2"), true);
  assert.equal(orchestrator.includes("reviewSmallBatchPhase3(outcome?.report"), true);
  for (const word of ["6ad7963ddd26f959d462f8e7", "599059", "328500", "412500", "performGiniJsonRequest", "\"PUT\"", "\"POST\"", "updateOne"]) {
    assert.equal(orchestrator.includes(word), false, word);
  }
});

test("a Phase 2 success object is compared in place and stays unauthorized", () => {
  gatesOff();
  const report = phase2Success();
  const review = reviewSmallBatchPhase3(report);
  assert.deepEqual(Object.keys(review), [...SMALL_BATCH_PHASE3_WORKFLOW_KEYS]);
  assert.equal(review.phase2Report, report);
  assert.equal(review.identitiesFrozen, true);
  assert.equal(review.freshComparisonStatus, "matched");
  assert.equal(review.identitiesStillMatch, true);
  assert.equal(review.liveVerification, "verified");
  assert.equal(review.giniProductRequests, 3);
  assert.equal(review.readOnly, true);
  assert.equal(review.writesIssued, 0);
  assert.equal(review.executionReady, false);
  assert.equal(review.batchAuthorized, false);
  assert.equal(review.updateAuthorization, false);
  assert.equal(review.historicalEvidence, true);
  assert.equal(review.freshVerification, true);
  assert.equal(review.historicalCandidates.every((candidate) => candidate.freshVerification === false), true);
  assert.equal(review.reasonCodes.includes("fresh_local_reread_required"), true);
  assert.equal(review.reasonCodes.includes("no_per_sku_authorization"), true);
  assert.equal(review.reasonCodes.includes("batch_executor_absent"), true);
});

test("missing, drifted, incomplete, duplicate, and failed Phase 2 results stay closed", () => {
  gatesOff();
  const missing = reviewSmallBatchPhase3(null);
  assert.equal(missing.freshComparisonStatus, "pending");
  assert.equal(missing.identitiesStillMatch, false);
  assert.equal(missing.liveVerification, "pending");
  assert.equal(missing.giniProductRequests, 0);
  assert.equal(missing.executionReady, false);
  assert.equal(missing.phase2Report, null);

  const drifted = phase2Success();
  drifted.results[0] = phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[0], { giniProductId: "599058", liveGiniProductId: "599058" });
  const identity = reviewSmallBatchPhase3(drifted);
  assert.equal(identity.identitiesStillMatch, false);
  assert.equal(identity.freshVerification, false);
  assert.equal(identity.reasonCodes.includes("identity"), true);
  assert.equal(identity.executionReady, false);

  const category = phase2Success();
  category.results[1] = phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[1], { liveCategoryId: "8", categoryMatched: false, verified: false });
  const categoryReview = reviewSmallBatchPhase3(category);
  assert.equal(categoryReview.reasonCodes.includes("KLF03CHMEU:category"), true);
  assert.equal(categoryReview.batchAuthorized, false);

  const partial = phase2Success();
  partial.results = partial.results.slice(0, 1);
  partial.giniProductRequests = 1;
  partial.selectedCount = 1;
  partial.verified = false;
  partial.liveVerification = "failed";
  partial.reason = "live_auth";
  const incomplete = reviewSmallBatchPhase3(partial);
  assert.equal(incomplete.giniProductRequests, 1);
  assert.equal(incomplete.liveVerification, "failed");
  assert.equal(incomplete.reasonCodes.includes("result_count"), true);
  assert.equal(incomplete.reasonCodes.includes("request_count"), true);
  assert.equal(incomplete.reasonCodes.includes("live_auth"), true);
  assert.equal(incomplete.updateAuthorization, false);

  const duplicate = phase2Success();
  duplicate.results = [
    phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[0]),
    phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[0]),
    phase2Result(SMALL_BATCH_PHASE3_CANDIDATES[2]),
  ];
  const duplicated = reviewSmallBatchPhase3(duplicate);
  assert.equal(duplicated.reasonCodes.includes("KLF03PGEU:duplicate"), true);
  assert.equal(duplicated.reasonCodes.includes("KLF03CHMEU:missing"), true);
  assert.equal(duplicated.identitiesStillMatch, false);

  const failed = reviewSmallBatchPhase3(smallBatchPhase2Report({ reason: "live_error", writeGatesOff: true }));
  assert.equal(failed.giniProductRequests, 0);
  assert.equal(failed.liveVerification, "pending");
  assert.equal(failed.reasonCodes.includes("live_error"), true);
  assert.equal(failed.reasonCodes.includes("fresh_report_rejected"), true);
  assert.equal(failed.reasonCodes.includes("fresh_local_reread_required"), true);
  assert.equal(failed.reasonCodes.includes("no_per_sku_authorization"), true);
  assert.equal(failed.reasonCodes.includes("batch_executor_absent"), true);
  assert.equal(failed.writesIssued, 0);
  assert.equal(failed.executionReady, false);
  assert.equal(failed.batchAuthorized, false);
  assert.equal(failed.updateAuthorization, false);
});

test("the orchestrator calls Phase 2 once and does not run it for a refused command", async () => {
  gatesOff();
  let calls = 0;
  let produced = null;
  const success = await runSmallBatchPhase3(["--confirm-production"], async () => {
    calls += 1;
    produced = phase2Success();
    return { report: produced, exitCode: 0 };
  });
  assert.equal(calls, 1);
  assert.equal(success.phase2Calls, 1);
  assert.equal(success.review.phase2Report, produced);
  assert.equal(success.review.identitiesStillMatch, true);
  assert.equal(success.review.executionReady, false);
  assert.equal(success.exitCode, 0);

  let refusedCalls = 0;
  const refused = await runSmallBatchPhase3(["--execute"], async () => {
    refusedCalls += 1;
    return { report: phase2Success(), exitCode: 0 };
  });
  assert.equal(refusedCalls, 0);
  assert.equal(refused.phase2Calls, 0);
  assert.equal(refused.review.phase2Report, null);
  assert.equal(refused.review.reasonCodes[0], "execute_refused");
  assert.equal(refused.review.batchAuthorized, false);
  assert.equal(refused.exitCode, 2);
});
