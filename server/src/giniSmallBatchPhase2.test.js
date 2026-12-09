import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { CANDIDATE_WRITE_GATES } from "./utils/giniCandidateLiveIdentity.js";
import { GINI_COMPLETED_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import { giniProductUpdatePath } from "./utils/giniProductUpdateContract.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { readSampleProduct } from "./utils/giniChangedUpdateLiveSample.js";
import { createGetOnlyPerform } from "./scripts/giniSingleSkuVerification.js";
import {
  SMALL_BATCH_PHASE2_REPORT_KEYS,
  SMALL_BATCH_PHASE2_RESULT_KEYS,
  SMALL_BATCH_PHASE2_TARGETS,
  assessSmallBatchPhase2Local,
  pinSmallBatchPhase2,
  smallBatchPhase2TargetsReady,
  verifySmallBatchPhase2Live,
} from "./utils/giniSmallBatchPhase2.js";
import { parseSmallBatchPhase2Args } from "./scripts/giniSmallBatchPhase2.js";

const IDS = [
  ["6cc000000000000000000001", "710001", "4", "12"],
  ["6cc000000000000000000002", "710002", "9", "21"],
  ["6cc000000000000000000003", "710003", "11", "30"],
];

function gatesOff() {
  for (const name of CANDIDATE_WRITE_GATES) delete process.env[name];
}

function phase1Candidate(index, extra = {}) {
  const expected = SMALL_BATCH_PHASE2_TARGETS[index];
  const [productId, giniProductId, categoryId, subcategoryId] = IDS[index];
  return {
    sku: expected.sku,
    productId,
    giniProductId,
    confirmedPrice: expected.confirmedPrice,
    plannedPrice: expected.plannedPrice,
    quantity: expected.quantity,
    categoryId,
    subcategoryId,
    confirmFullHash: true,
    updateAuthorization: false,
    ...extra,
  };
}

function phase1Report(candidates = [0, 1, 2].map((index) => phase1Candidate(index))) {
  return {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: 0,
    updateAuthorization: false,
    liveVerification: "pending",
    writeGatesOff: true,
    selectedCount: candidates.length,
    candidates,
    reason: "",
  };
}

function localRow(target, extra = {}) {
  return {
    candidate: "local_price",
    productId: target.productId,
    sku: target.sku,
    skuKey: giniSkuKey(target.sku),
    giniProductId: target.giniProductId,
    categoryId: target.categoryId,
    subcategoryId: target.subcategoryId,
    confirmedPrice: target.confirmedPrice,
    currentPrice: target.plannedPrice,
    confirmedQuantity: target.quantity,
    currentQuantity: target.quantity,
    oneColor: true,
    multiColor: false,
    locallyBlocked: false,
    confirmFullHash: true,
    restoredHashMatchesSavedPayloadHash: true,
    chainOk: true,
    openWork: 0,
    ...extra,
  };
}

function ownershipFor(targets) {
  const ownersBySku = new Map();
  for (const target of targets) ownersBySku.set(giniSkuKey(target.sku), [{ id: target.productId }]);
  return ownersBySku;
}

function prepared(extraRows = []) {
  gatesOff();
  const pinned = pinSmallBatchPhase2(phase1Report());
  const rows = pinned.targets.map((target) => localRow(target));
  const local = assessSmallBatchPhase2Local(pinned, rows.concat(extraRows), {
    ownersBySku: ownershipFor(pinned.targets),
    ownerScanComplete: true,
    readsComplete: true,
    writeGatesOff: true,
  });
  return { pinned, local };
}

function liveFor(target, extra = {}) {
  return {
    state: "found",
    stop: false,
    giniProductId: target.giniProductId,
    sku: target.sku,
    price: target.confirmedPrice,
    quantity: target.quantity,
    categoryId: target.categoryId,
    subcategoryId: target.subcategoryId,
    ...extra,
  };
}

test("the phase 2 registry is exactly the three selected commercial identities", () => {
  assert.equal(smallBatchPhase2TargetsReady(), true);
  assert.deepEqual(SMALL_BATCH_PHASE2_TARGETS.map((target) => target.sku), ["KLF03PGEU", "KLF03CHMEU", "HMF01RDEU"]);
  assert.equal(parseSmallBatchPhase2Args(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseSmallBatchPhase2Args(["--execute"]).error, "execute_refused");
  assert.equal(parseSmallBatchPhase2Args(["--sku=NJ---138"]).error, "sku_not_allowed");
  assert.equal(parseSmallBatchPhase2Args(["--product-id=6cc000000000000000000001"]).error, "identity_override_refused");
  assert.equal(parseSmallBatchPhase2Args(["--sku=klf03pgeu", "--confirm-production"]).error, "");
});

test("phase 1 selection pins the three product and GINI ids and rejects any other identity", () => {
  const pinned = pinSmallBatchPhase2(phase1Report());
  assert.equal(pinned.ok, true);
  assert.deepEqual(pinned.targets.map((target) => target.productId), IDS.map((item) => item[0]));
  assert.deepEqual(pinned.targets.map((target) => target.giniProductId), IDS.map((item) => item[1]));
  assert.equal(Object.isFrozen(pinned.targets[0]), true);

  const extra = phase1Candidate(0, { sku: "OTHER-1", productId: "6cc000000000000000000009", giniProductId: "710009" });
  assert.equal(pinSmallBatchPhase2(phase1Report([extra, phase1Candidate(1), phase1Candidate(2)])).reason, "selection_mismatch");
  assert.equal(pinSmallBatchPhase2(phase1Report([phase1Candidate(0), phase1Candidate(1)])).reason, "selection_count");
  assert.equal(pinSmallBatchPhase2(phase1Report([
    phase1Candidate(0, { plannedPrice: 1 }),
    phase1Candidate(1),
    phase1Candidate(2),
  ])).reason, "selection_mismatch");
  assert.equal(pinSmallBatchPhase2(phase1Report([
    phase1Candidate(0, { productId: "" }),
    phase1Candidate(1),
    phase1Candidate(2),
  ])).reason, "identity_unresolved");
  assert.equal(pinSmallBatchPhase2(phase1Report([
    phase1Candidate(0, { giniProductId: "710002" }),
    phase1Candidate(1),
    phase1Candidate(2),
  ])).reason, "identity_conflict");
  assert.equal(pinSmallBatchPhase2(phase1Report([
    phase1Candidate(0, { productId: GINI_COMPLETED_PILOT_UPDATE.productId }),
    phase1Candidate(1),
    phase1Candidate(2),
  ])).reason, "identity_excluded");
  const authorized = phase1Report();
  authorized.candidates[0].updateAuthorization = true;
  assert.equal(pinSmallBatchPhase2(authorized).reason, "selection_unverified");
});

test("local revalidation blocks every GET when hash, chain, ownership, quantity, or category fails", async () => {
  const { local } = prepared();
  assert.equal(local.ok, true);
  let calls = 0;
  const passed = await verifySmallBatchPhase2Live(local, async (target) => {
    calls += 1;
    return liveFor(target);
  });
  assert.equal(calls, 3);
  assert.equal(passed.verified, true);
  assert.equal(passed.giniProductRequests, 3);
  assert.equal(passed.readOnly, true);
  assert.equal(passed.writesIssued, 0);
  assert.equal(passed.updateAuthorization, false);
  assert.equal(passed.liveVerification, "verified");
  assert.deepEqual(Object.keys(passed), [...SMALL_BATCH_PHASE2_REPORT_KEYS]);
  assert.deepEqual(Object.keys(passed.results[0]), [...SMALL_BATCH_PHASE2_RESULT_KEYS]);

  const pinned = pinSmallBatchPhase2(phase1Report());
  const rows = pinned.targets.map((target) => localRow(target));
  const context = {
    ownersBySku: ownershipFor(pinned.targets),
    ownerScanComplete: true,
    readsComplete: true,
    writeGatesOff: true,
  };
  rows[0] = localRow(pinned.targets[0], { confirmFullHash: false });
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, context).reason, "full_hash_unconfirmed");
  rows[0] = localRow(pinned.targets[0], { chainOk: false });
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, context).reason, "confirmation_unverified");
  rows[0] = localRow(pinned.targets[0], { openWork: null });
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, context).reason, "open_work");
  rows[0] = localRow(pinned.targets[0], { currentQuantity: 0, confirmedQuantity: 0 });
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, context).reason, "quantity_mismatch");
  rows[0] = localRow(pinned.targets[0], { categoryId: "" });
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, context).reason, "category_mapping_missing");
  const duplicateOwners = ownershipFor(pinned.targets);
  duplicateOwners.set(giniSkuKey(pinned.targets[0].sku), [{ id: pinned.targets[0].productId }, { id: "other-owner" }]);
  rows[0] = localRow(pinned.targets[0]);
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, { ...context, ownersBySku: duplicateOwners }).reason, "duplicate_ownership");
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, { ...context, ownerScanComplete: false }).reason, "owner_scan_incomplete");
  assert.equal(assessSmallBatchPhase2Local(pinned, rows, { ...context, readsComplete: false }).reason, "read_incomplete");

  calls = 0;
  const blocked = await verifySmallBatchPhase2Live(
    assessSmallBatchPhase2Local(pinned, [localRow(pinned.targets[0], { restoredHashMatchesSavedPayloadHash: false })], context),
    async () => {
      calls += 1;
      return liveFor(pinned.targets[0]);
    },
  );
  assert.equal(calls, 0);
  assert.equal(blocked.giniProductRequests, 0);
  assert.equal(blocked.liveVerification, "pending");
  assert.equal(blocked.updateAuthorization, false);
});

test("a write gate stays off and blocks live reads", async () => {
  const { local } = prepared();
  process.env.GINI_UPDATE_WRITES_ENABLED = "true";
  try {
    const pinned = pinSmallBatchPhase2(phase1Report());
    const assessed = assessSmallBatchPhase2Local(pinned, pinned.targets.map((target) => localRow(target)), {
      ownersBySku: ownershipFor(pinned.targets),
      ownerScanComplete: true,
      readsComplete: true,
      writeGatesOff: true,
    });
    assert.equal(assessed.reason, "write_gates_enabled");
    let calls = 0;
    const report = await verifySmallBatchPhase2Live(local, async () => {
      calls += 1;
      return { state: "found" };
    });
    assert.equal(calls, 0);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.reason, "write_gates_enabled");
    assert.equal(report.updateAuthorization, false);
  } finally {
    delete process.env.GINI_UPDATE_WRITES_ENABLED;
  }
});

test("live verification accepts only the confirmed values and stops the remaining GETs", async () => {
  const { local } = prepared();
  const calls = [];
  const perform = async (request) => {
    calls.push(request);
    const sku = decodeURIComponent(request.path.split("/").pop());
    const target = local.targets.find((item) => item.sku === sku);
    if (sku === "KLF03PGEU") {
      return { status: 200, json: { data: { id: "999", sku, price: target.confirmedPrice, quantity: target.quantity, category_id: target.categoryId, subcategory_id: target.subcategoryId } } };
    }
    return { status: 200, json: { data: { id: target.giniProductId, sku, price: target.confirmedPrice, quantity: target.quantity, category_id: target.categoryId, subcategory_id: target.subcategoryId } } };
  };
  const mismatched = await verifySmallBatchPhase2Live(local, (target) => readSampleProduct(target.sku, perform));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(mismatched.results[0].reason, "identity_mismatch");
  assert.equal(mismatched.results[1].reason, "not_read");
  assert.equal(mismatched.results[2].reason, "not_read");
  assert.equal(mismatched.giniProductRequests, 1);
  assert.equal(mismatched.verified, false);
  assert.equal(mismatched.updateAuthorization, false);

  calls.length = 0;
  const auth = await verifySmallBatchPhase2Live(local, (target) => readSampleProduct(target.sku, async (request) => {
    calls.push(request);
    return { status: target.sku === "KLF03PGEU" ? 401 : 200, json: {} };
  }));
  assert.equal(calls.length, 1);
  assert.equal(auth.results[0].reason, "live_auth");
  assert.equal(auth.results[2].reason, "not_read");

  calls.length = 0;
  const limited = await verifySmallBatchPhase2Live(local, (target) => readSampleProduct(target.sku, async (request) => {
    calls.push(request);
    return { status: target.sku === "KLF03CHMEU" ? 429 : 200, json: { data: { id: target.giniProductId, sku: target.sku, price: target.confirmedPrice, quantity: target.quantity, category_id: target.categoryId, subcategory_id: target.subcategoryId } } };
  }));
  assert.equal(calls.length, 2);
  assert.equal(limited.results[1].reason, "live_rate_limited");
  assert.equal(limited.results[2].reason, "not_read");

  calls.length = 0;
  const server = await verifySmallBatchPhase2Live(local, (target) => readSampleProduct(target.sku, async (request) => {
    calls.push(request);
    return { status: target.sku === "HMF01RDEU" ? 500 : 200, json: { data: { id: target.giniProductId, sku: target.sku, price: target.confirmedPrice, quantity: target.quantity, category_id: target.categoryId, subcategory_id: target.subcategoryId } } };
  }));
  assert.equal(calls.length, 3);
  assert.equal(server.results[0].verified, true);
  assert.equal(server.results[1].verified, true);
  assert.equal(server.results[2].reason, "live_server_error");
  assert.equal(server.giniProductRequests, 3);

  calls.length = 0;
  const priced = await verifySmallBatchPhase2Live(local, (target) => readSampleProduct(target.sku, async (request) => {
    calls.push(request);
    const price = target.sku === "KLF03PGEU" ? target.plannedPrice : target.confirmedPrice;
    return { status: 200, json: { data: { id: target.giniProductId, sku: target.sku, price, quantity: target.quantity, category_id: target.categoryId, subcategory_id: target.subcategoryId } } };
  }));
  assert.equal(calls.length, 3);
  assert.equal(priced.results[0].priceMatched, false);
  assert.equal(priced.results[0].reason, "price_mismatch");
  assert.equal(priced.results[1].verified, true);
  assert.equal(priced.results[2].verified, true);
  assert.equal(priced.liveVerification, "failed");
  assert.equal(priced.writesIssued, 0);
});

test("a direct write and a second GET for the same product are refused", async () => {
  let calls = 0;
  const guarded = createGetOnlyPerform(async () => {
    calls += 1;
    return { status: 200, json: { data: {} } };
  }, "KLF03PGEU");
  await assert.rejects(
    () => guarded({ method: "POST", path: giniProductUpdatePath("KLF03PGEU") }),
    (err) => err.code === "write_method_refused",
  );
  assert.equal(calls, 0);
  await guarded({ method: "GET", path: giniProductUpdatePath("KLF03PGEU") });
  await assert.rejects(
    () => guarded({ method: "GET", path: giniProductUpdatePath("KLF03PGEU") }),
    (err) => err.code === "gini_read_limit",
  );
  assert.equal(calls, 1);

  const source = fs.readFileSync(new URL("./scripts/giniSmallBatchPhase2.js", import.meta.url), "utf8");
  for (const word of ["updateOne", "updateMany", "deleteMany", "findOneAndUpdate", "insertMany", "bulkWrite", "performGiniJsonRequest", "\"PUT\"", "\"POST\"", "\"PATCH\"", "\"DELETE\""]) {
    assert.equal(source.includes(word), false, word);
  }
  assert.equal(source.includes("createGetOnlyPerform"), true);
  assert.equal(source.includes("autoIndex"), true);
  assert.equal(source.includes("autoCreate"), true);
});
