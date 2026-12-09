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
  SMALL_BATCH_PHASE4_REPORT_KEYS,
  SMALL_BATCH_PHASE4_STAGES,
  SMALL_BATCH_PHASE4_STANDING_BLOCKERS,
  simulateSmallBatchPhase4,
} from "./utils/giniSmallBatchPhase4.js";

const ORDER = ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"];

function gatesOff() {
  for (const name of CANDIDATE_WRITE_GATES) delete process.env[name];
}

function phase2Result(candidate) {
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
  };
}

function matchingPhase2Report() {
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
    results: SMALL_BATCH_PHASE3_CANDIDATES.map(phase2Result),
  };
}

function happyLocal(candidate) {
  return {
    confirmFullHash: true,
    ownership: "unique",
    commissionMatches: true,
    categoryMatches: true,
    quantityMatches: true,
    quantity: candidate.quantity,
    savedCategoryId: "9",
    savedSubcategoryId: "21",
    openAudits: 0,
    openLocks: 0,
    openJobs: 0,
    imageHold: false,
  };
}

function happyGet(candidate) {
  return {
    state: "found",
    sku: candidate.sku,
    giniProductId: candidate.giniProductId,
    price: candidate.confirmedPrice,
    quantity: candidate.quantity,
    categoryId: "9",
    subcategoryId: "21",
  };
}

function happyReadBack(candidate) {
  return {
    state: "found",
    sku: candidate.sku,
    giniProductId: candidate.giniProductId,
    price: candidate.plannedPrice,
    quantity: candidate.quantity,
    categoryId: "9",
    subcategoryId: "21",
    hashConfirmed: true,
  };
}

function happyEvents(candidate, extra = {}) {
  return {
    local: happyLocal(candidate),
    previewClaim: "claimed",
    freshGet: happyGet(candidate),
    requestClaim: "claimed",
    send: "accepted",
    readBack: happyReadBack(candidate),
    ...extra,
  };
}

function allEvents(changeFor = {}) {
  const events = {};
  for (const candidate of SMALL_BATCH_PHASE3_CANDIDATES) {
    events[candidate.sku] = changeFor[candidate.sku] || happyEvents(candidate);
  }
  return events;
}

function authorized(skus = ORDER) {
  const skuAuthorization = {};
  for (const sku of skus) skuAuthorization[sku] = true;
  return skuAuthorization;
}

function scenario(extra = {}) {
  return {
    phase2Report: matchingPhase2Report(),
    skuAuthorization: authorized(),
    events: allEvents(),
    ...extra,
  };
}

function closed(report) {
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.dryRun, true);
  assert.equal(report.executorConnected, false);
  assert.equal(report.authorizations.every((item) => item.required === true && item.granted === false), true);
  for (const blocker of SMALL_BATCH_PHASE4_STANDING_BLOCKERS) {
    assert.equal(report.blockers.includes(blocker), true, blocker);
  }
}

function failedAt(report, sku, stage) {
  return report.steps.find((item) => item.sku === sku && item.stage === stage && item.status === "failed");
}

test("the dry-run keeps the three identities and stays unauthorized", () => {
  gatesOff();
  const registry = GINI_COMPLETED_PILOT_UPDATES.map((item) => item.sku);
  const report = simulateSmallBatchPhase4();
  assert.deepEqual(Object.keys(report), [...SMALL_BATCH_PHASE4_REPORT_KEYS]);
  assert.deepEqual(report.serialOrder, ORDER);
  assert.deepEqual(SMALL_BATCH_PHASE4_STAGES, [
    "replay",
    "authorization",
    "local_validation",
    "preview_claim",
    "fresh_get",
    "request_sent_claim",
    "simulated_send",
    "read_back",
    "hash_confirmation",
  ]);
  assert.deepEqual(report.expectedChanges.map((item) => [
    item.sku,
    item.productId,
    item.giniProductId,
    item.confirmedPrice,
    item.plannedPrice,
    item.quantity,
    item.categoryId,
    item.subcategoryId,
    item.priceOnly,
    item.body.price,
  ]), [
    ["KLF03PGEU", "6ad7963ddd26f959d462f8e7", "599059", 328500, 412500, 4, "9", "21", true, 412500],
    ["KLF03CHMEU", "6ad7963ddd26f959d462f8ec", "599060", 252750, 317500, 1, "9", "21", true, 317500],
    ["HMF01RDEU", "6ad7963ddd26f959d462f8f2", "599061", 328500, 412500, 2, "9", "21", true, 412500],
  ]);
  assert.equal(report.reason, "fresh_comparison_required");
  assert.equal(report.simulatedSends, 0);
  closed(report);
  assert.deepEqual(GINI_COMPLETED_PILOT_UPDATES.map((item) => item.sku), registry);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.confirmedPrice, 303250);
  const source = fs.readFileSync(new URL("./utils/giniSmallBatchPhase4.js", import.meta.url), "utf8");
  for (const word of ["mongoose", "giniConnection", "performGiniJsonRequest", "performGiniRequest", "updateOne", "\"PUT\"", "\"POST\"", "\"PATCH\"", "\"DELETE\""]) {
    assert.equal(source.includes(word), false, word);
  }
});

test("a mocked serial run can finish while every authorization flag stays closed", () => {
  gatesOff();
  const before = GINI_COMPLETED_PILOT_UPDATES.length;
  const report = simulateSmallBatchPhase4(scenario());
  closed(report);
  assert.equal(report.reason, "");
  assert.equal(report.stoppedAt, "");
  assert.equal(report.simulatedSends, 3);
  assert.equal(report.latchClosed, true);
  assert.equal(report.secondSendRefused, false);
  assert.deepEqual(report.simulatedCompleted, ORDER);
  assert.deepEqual(report.replayBlocked, ORDER);
  assert.deepEqual(report.notStarted, []);
  assert.equal(report.steps.filter((item) => item.status === "passed").length, ORDER.length * SMALL_BATCH_PHASE4_STAGES.length);
  assert.equal(report.authorizations.every((item) => item.simulated === true && item.granted === false), true);
  assert.equal(JSON.stringify(report).includes("payloadHash"), false);
  assert.equal(GINI_COMPLETED_PILOT_UPDATES.length, before);
  assert.equal(giniPilotReplayRefusal(SMALL_BATCH_PHASE3_CANDIDATES[0]), "");

  const replay = simulateSmallBatchPhase4(scenario({
    simulatedCompleted: report.simulatedCompleted,
    replayBlocked: report.replayBlocked,
  }));
  closed(replay);
  assert.equal(replay.simulatedSends, 0);
  assert.equal(failedAt(replay, "KLF03PGEU", "replay")?.reason, "simulated_completed_replay_refused");
  assert.deepEqual(replay.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);
});

test("missing authorization, a concurrent job, and a foreign identity send nothing", () => {
  gatesOff();
  const missing = simulateSmallBatchPhase4(scenario({ skuAuthorization: {} }));
  closed(missing);
  assert.equal(failedAt(missing, "KLF03PGEU", "authorization")?.reason, "sku_authorization_missing");
  assert.equal(missing.simulatedSends, 0);
  assert.equal(missing.latchClosed, false);
  assert.deepEqual(missing.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);

  const concurrent = simulateSmallBatchPhase4(scenario({ concurrentJob: true }));
  closed(concurrent);
  assert.equal(concurrent.reason, "concurrent_job");
  assert.equal(concurrent.simulatedSends, 0);
  assert.deepEqual(concurrent.notStarted, ORDER);

  const foreign = simulateSmallBatchPhase4(scenario({ foreignSkus: ["NJ---138", "TSF01PBEU"] }));
  closed(foreign);
  assert.equal(foreign.reason, "foreign_identity_refused");
  assert.equal(foreign.simulatedSends, 0);
  assert.equal(giniPilotReplayRefusal({ sku: "NJ---138", productId: "6ac1f5e7d59261fbdd381673", giniProductId: "577951" }), "completed_pilot_replay_refused");
  assert.equal(giniPilotReplayRefusal(GINI_PILOT_UPDATE), "completed_pilot_replay_refused");
});

test("each stage fails closed before a later product starts", () => {
  gatesOff();
  const first = SMALL_BATCH_PHASE3_CANDIDATES[0];
  const cases = [
    ["replay", { simulatedCompleted: [first.sku] }, "simulated_completed_replay_refused", 0],
    ["authorization", { skuAuthorization: {} }, "sku_authorization_missing", 0],
    ["local_validation", { events: allEvents({ [first.sku]: happyEvents(first, { local: { ...happyLocal(first), confirmFullHash: false } }) }) }, "hash_unconfirmed", 0],
    ["preview_claim", { events: allEvents({ [first.sku]: happyEvents(first, { previewClaim: "already_used" }) }) }, "preview_already_used", 0],
    ["fresh_get", { events: allEvents({ [first.sku]: happyEvents(first, { freshGet: { state: "timeout" } }) }) }, "fresh_get_timeout", 0],
    ["request_sent_claim", { events: allEvents({ [first.sku]: happyEvents(first, { requestClaim: "already_sent" }) }) }, "request_already_sent", 0],
    ["simulated_send", { events: allEvents({ [first.sku]: happyEvents(first, { send: "uncertain" }) }) }, "send_uncertain", 1],
    ["read_back", { events: allEvents({ [first.sku]: happyEvents(first, { readBack: { ...happyReadBack(first), price: first.confirmedPrice } }) }) }, "post_send_unverified", 1],
    ["hash_confirmation", { events: allEvents({ [first.sku]: happyEvents(first, { readBack: { ...happyReadBack(first), hashConfirmed: false } }) }) }, "hash_not_stored", 1],
  ];
  for (const [stage, extra, reason, sends] of cases) {
    const report = simulateSmallBatchPhase4(scenario(extra));
    closed(report);
    assert.equal(failedAt(report, first.sku, stage)?.reason, reason, stage);
    assert.equal(report.simulatedSends, sends, stage);
    assert.equal(report.stoppedAt, first.sku, stage);
    assert.deepEqual(report.notStarted, ["KLF03CHMEU", "HMF01RDEU"], stage);
    const later = SMALL_BATCH_PHASE4_STAGES.slice(SMALL_BATCH_PHASE4_STAGES.indexOf(stage) + 1);
    assert.equal(report.steps.some((item) => item.sku === first.sku && later.includes(item.stage) && item.status === "passed"), false, stage);
  }
});

test("local, live, and network failures do not model a send", () => {
  gatesOff();
  const first = SMALL_BATCH_PHASE3_CANDIDATES[0];
  const localCases = [
    [{ ownership: "conflict" }, "ownership_not_unique"],
    [{ commissionMatches: false }, "commission_mismatch"],
    [{ quantity: first.quantity + 1 }, "quantity_mismatch"],
    [{ savedCategoryId: "8" }, "category_mismatch"],
    [{ openAudits: 1 }, "open_audit"],
    [{ openLocks: 1 }, "open_lock"],
    [{ openJobs: 1 }, "open_job"],
    [{ imageHold: true }, "image_hold"],
  ];
  for (const [patch, reason] of localCases) {
    const report = simulateSmallBatchPhase4(scenario({
      events: allEvents({ [first.sku]: happyEvents(first, { local: { ...happyLocal(first), ...patch } }) }),
    }));
    assert.equal(failedAt(report, first.sku, "local_validation")?.reason, reason);
    assert.equal(report.simulatedSends, 0);
    assert.equal(report.writesIssued, 0);
  }
  const liveCases = [
    [{ state: "uncertain" }, "fresh_get_uncertain"],
    [{ state: "auth" }, "fresh_get_auth"],
    [{ state: "rate_limited" }, "fresh_get_rate_limited"],
    [{ state: "server_error" }, "fresh_get_server_error"],
    [{ ...happyGet(first), price: first.plannedPrice }, "fresh_get_price"],
    [{ ...happyGet(first), giniProductId: "599058" }, "fresh_get_identity"],
    [{ ...happyGet(first), categoryId: "8" }, "fresh_get_category"],
    [{ ...happyGet(first), quantity: first.quantity + 1 }, "fresh_get_quantity"],
  ];
  for (const [freshGet, reason] of liveCases) {
    const report = simulateSmallBatchPhase4(scenario({
      events: allEvents({ [first.sku]: happyEvents(first, { freshGet }) }),
    }));
    assert.equal(failedAt(report, first.sku, "fresh_get")?.reason, reason);
    assert.equal(report.simulatedSends, 0);
    assert.equal(report.latchClosed, false);
  }
});

test("a partial success blocks another send and leaves the rest unstarted", () => {
  gatesOff();
  const [first, second] = SMALL_BATCH_PHASE3_CANDIDATES;
  const report = simulateSmallBatchPhase4(scenario({
    events: allEvents({
      [second.sku]: happyEvents(second, { send: ["timeout", "accepted"] }),
    }),
  }));
  closed(report);
  assert.deepEqual(report.simulatedCompleted, [first.sku]);
  assert.deepEqual(report.replayBlocked, [first.sku, second.sku]);
  assert.equal(report.simulatedSends, 2);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.latchClosed, true);
  assert.equal(report.secondSendRefused, true);
  assert.equal(failedAt(report, second.sku, "simulated_send")?.reason, "send_timeout");
  assert.deepEqual(report.notStarted, ["HMF01RDEU"]);
  assert.equal(report.steps.some((item) => item.sku === second.sku && item.stage === "read_back"), false);

  const again = simulateSmallBatchPhase4(scenario({
    simulatedCompleted: report.simulatedCompleted,
    replayBlocked: report.replayBlocked,
  }));
  assert.equal(failedAt(again, first.sku, "replay")?.reason, "simulated_completed_replay_refused");
  assert.equal(again.simulatedSends, 0);
  assert.equal(again.executionReady, false);

  const reconciled = simulateSmallBatchPhase4(scenario({
    events: allEvents({
      [first.sku]: happyEvents(first, {
        send: "timeout",
        reconcile: { ...happyReadBack(first) },
      }),
    }),
  }));
  assert.equal(reconciled.reason, "reconciled_without_second_send");
  assert.equal(reconciled.simulatedSends, 1);
  assert.equal(reconciled.simulatedCompleted.length, 0);
  assert.deepEqual(reconciled.replayBlocked, [first.sku]);
  assert.deepEqual(reconciled.notStarted, ["KLF03CHMEU", "HMF01RDEU"]);
});

test("a caller cannot turn the dry-run into authorization", () => {
  gatesOff();
  const report = simulateSmallBatchPhase4(scenario({
    executionReady: true,
    batchAuthorized: true,
    updateAuthorization: true,
    writesIssued: 3,
    readOnly: false,
    granted: true,
  }));
  closed(report);
  assert.equal(report.simulatedSends, 3);
  assert.equal(report.registryUntouched, true);
  assert.equal(report.allowlistUntouched, true);
  const source = fs.readFileSync(new URL("./utils/giniSmallBatchPhase4.js", import.meta.url), "utf8");
  assert.equal(source.includes("payloadHash"), false);
  assert.equal(JSON.stringify(report).includes("token"), false);
});
