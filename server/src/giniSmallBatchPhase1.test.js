import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { CANDIDATE_LIVE_TARGETS, CANDIDATE_WRITE_GATES } from "./utils/giniCandidateLiveIdentity.js";
import {
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_HISTORICAL_PILOT_UPDATE,
} from "./utils/giniProductUpdateContract.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import {
  assessSmallBatchChain,
  classifySmallBatchCandidate,
  selectSmallBatchPhase1,
  smallBatchExclusionsReady,
  SMALL_BATCH_CANDIDATE_KEYS,
  SMALL_BATCH_REPORT_KEYS,
} from "./utils/giniSmallBatchPhase1.js";
import { parseSmallBatchPhase1Args } from "./scripts/giniSmallBatchPhase1.js";

function row(index, extra = {}) {
  const productId = extra.productId || `6bb00000000000000000000${index}`;
  const sku = extra.sku || `BATCH-${index}`;
  return {
    candidate: "local_price",
    productId,
    sku,
    skuKey: giniSkuKey(extra.skuKey || sku),
    giniProductId: extra.giniProductId || String(8000 + index),
    categoryId: extra.categoryId === undefined ? "9" : extra.categoryId,
    subcategoryId: extra.subcategoryId === undefined ? "21" : extra.subcategoryId,
    confirmedPrice: extra.confirmedPrice === undefined ? 1000 + index : extra.confirmedPrice,
    currentPrice: extra.currentPrice === undefined ? 1250 + index : extra.currentPrice,
    confirmedQuantity: extra.confirmedQuantity === undefined ? 4 : extra.confirmedQuantity,
    currentQuantity: extra.currentQuantity === undefined ? 4 : extra.currentQuantity,
    oneColor: extra.oneColor !== false,
    multiColor: extra.multiColor === true,
    locallyBlocked: extra.locallyBlocked === true,
    validConfirmedRecord: true,
    missingConfirmedFields: false,
    missingPayloadHash: false,
    duplicateOwnership: "unresolved",
    confirmFullHash: extra.confirmFullHash !== false,
    restoredHashMatchesSavedPayloadHash: extra.restoredHashMatchesSavedPayloadHash !== false,
    chainOk: extra.chainOk !== false,
    openWork: extra.openWork === undefined ? 0 : extra.openWork,
    blockers: extra.blockers || [],
  };
}

function ownersFor(items) {
  const ownersBySku = new Map();
  for (const item of items) ownersBySku.set(item.skuKey, [{ id: item.productId }]);
  return ownersBySku;
}

function select(items, extra = {}) {
  return selectSmallBatchPhase1(items, {
    ownersBySku: ownersFor(items),
    ownerScanComplete: true,
    readsComplete: true,
    writeGatesOff: true,
    ...extra,
  });
}

test("exclusions stay independent of the allowlist and cover every blocked identity", () => {
  assert.equal(smallBatchExclusionsReady(), true);
  assert.equal(GINI_COMPLETED_PILOT_UPDATES.includes(GINI_HISTORICAL_PILOT_UPDATE), false);
  for (const item of [
    ...GINI_COMPLETED_PILOT_UPDATES,
    GINI_HISTORICAL_PILOT_UPDATE,
    GINI_BLOCKED_PILOT_UPDATE,
    CANDIDATE_LIVE_TARGETS.find((target) => target.sku === "GCP511"),
  ]) {
    assert.equal(select([row(1, { sku: item.sku, productId: "other-product", giniProductId: "1" })]).selectedCount, 0);
    assert.equal(select([row(1, { sku: item.sku.toLowerCase(), productId: "other-product", giniProductId: "1" })]).selectedCount, 0);
    assert.equal(select([row(1, { productId: item.productId, giniProductId: "1" })]).selectedCount, 0);
    assert.equal(select([row(1, { giniProductId: item.giniProductId })]).selectedCount, 0);
  }
});

test("selects three distinct in-stock price-only rows and leaves the rest unselected", () => {
  for (const name of CANDIDATE_WRITE_GATES) delete process.env[name];
  const items = [1, 2, 3, 4].map((index) => row(index));
  const report = select(items);
  assert.deepEqual(Object.keys(report), [...SMALL_BATCH_REPORT_KEYS]);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.liveVerification, "pending");
  assert.equal(report.writeGatesOff, true);
  assert.equal(report.reason, "");
  assert.equal(report.selectedCount, 3);
  assert.deepEqual(report.candidates.map((item) => item.productId), items.slice(0, 3).map((item) => item.productId));
  for (const candidate of report.candidates) {
    assert.deepEqual(Object.keys(candidate), [...SMALL_BATCH_CANDIDATE_KEYS]);
    assert.equal(candidate.confirmFullHash, true);
    assert.equal(candidate.updateAuthorization, false);
    assert.equal(candidate.quantity > 0, true);
    assert.equal(JSON.stringify(candidate).includes("payloadHash"), false);
  }
});

test("drops out-of-stock, quantity changes, hash failures, broken chains, open work, and uncertain ownership", () => {
  const stock = row(1, { confirmedQuantity: 0, currentQuantity: 0 });
  const changedQuantity = row(2, { currentQuantity: 5 });
  const hash = row(3, { confirmFullHash: false, restoredHashMatchesSavedPayloadHash: false });
  const chain = row(4, { chainOk: false });
  const open = row(5, { openWork: 1 });
  const missingOpen = row(6, { openWork: null });
  const missingCategory = row(7, { categoryId: "" });
  const ready = row(8);
  const report = select([stock, changedQuantity, hash, chain, open, missingOpen, missingCategory, ready]);
  assert.deepEqual(report.candidates.map((item) => item.productId), [ready.productId]);
  assert.throws(
    () => select([ready], { ownerScanComplete: false }),
    (err) => err.code === "owner_scan_incomplete"
  );
  assert.throws(
    () => select([ready], { readsComplete: false }),
    (err) => err.code === "read_incomplete"
  );
  const unreadable = select([ready], { unreadable: new Set([ready.skuKey]) });
  assert.equal(unreadable.selectedCount, 0);
  const shared = select([
    row(1, { giniProductId: "900" }),
    row(2, { giniProductId: "900" }),
    ready,
  ]);
  assert.deepEqual(shared.candidates.map((item) => item.productId), [ready.productId]);
});

test("refuses every candidate when a write gate is on", () => {
  process.env.GINI_UPDATE_WRITES_ENABLED = "true";
  try {
    const report = select([row(1)]);
    assert.equal(report.selectedCount, 0);
    assert.equal(report.reason, "write_gates_enabled");
    assert.equal(report.writeGatesOff, false);
    assert.equal(report.updateAuthorization, false);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.liveVerification, "pending");
  } finally {
    delete process.env.GINI_UPDATE_WRITES_ENABLED;
  }
});

test("a single create hash chain passes and a broken or extra create fails", () => {
  const send = { skuKey: "batch-1", giniProductId: "801", payloadHash: "origin", createPayloadHash: "" };
  const create = {
    classification: "CREATED",
    skuKey: "batch-1",
    giniProductId: "801",
    payloadHash: "origin",
    giniPrice: 1000,
    quantity: 4,
  };
  const priced = { skuKey: "batch-1", giniProductId: "801", confirmedPrice: 1000, confirmedQuantity: 4 };
  assert.equal(assessSmallBatchChain(send, [create], [], priced), "");
  assert.equal(assessSmallBatchChain(send, [create, { ...create }], [], priced), "confirmation_inconsistent");
  assert.equal(assessSmallBatchChain(
    { ...send, payloadHash: "next" },
    [create],
    [{
      requestSent: true,
      status: "updated",
      skuKey: "batch-1",
      giniProductId: "801",
      previousPayloadHash: "origin",
      nextPayloadHash: "other",
      confirmsPayloadHash: true,
      changes: [],
      createdAt: new Date("2026-11-02T00:00:00.000Z"),
    }],
    priced
  ), "audit_chain_broken");
});

test("classification requires the restored full hash and the historical chain", () => {
  const doc = {
    _id: "6bb0000000000000000000aa",
    ibsherId: "ibs-batch",
    itemCode: "BATCH-100",
    name: { en: "Patch", ar: "لصقات", ku: "پەچە" },
    description: { en: "English", ar: "وصف", ku: "وەسف" },
    price: 1250,
    discountPrice: 0,
    brand: { _id: "brand", name: "Brand" },
    category: { _id: "cat", name: { en: "Beauty" } },
    subCategory: { _id: "sub", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    createdBy: { _id: "vendor-1" },
    isActive: true,
    variants: [{
      color: { en: "blue" },
      images: [{ url: "/uploads/products/patch.webp", isMain: true }],
      sizes: [{ size: "one", stockQuantity: 4 }],
    }],
  };
  const eligibility = {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-acne", { categoryId: "9", subcategoryId: "21" }]]),
  };
  const restored = { name: "placeholder" };
  const hash = giniPayloadHash({
    ...restored,
    price: 1000,
    quantity: 4,
  });
  const base = {
    product: doc,
    rules: [],
    eligibility,
    ownerRows: [{ _id: doc._id, itemCode: doc.itemCode }],
    creates: [{
      classification: "CREATED",
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId: "801",
      payloadHash: "saved-hash",
      giniPrice: 1000,
      quantity: 4,
      imageCount: 1,
    }],
    audits: [],
  };
  const mismatched = classifySmallBatchCandidate({
    ...base,
    send: {
      productId: doc._id,
      sku: doc.itemCode,
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId: "801",
      payloadHash: "saved-hash",
      createPayloadHash: "",
    },
  });
  assert.equal(mismatched.confirmFullHash, false);
  assert.equal(mismatched.chainOk, true);
  assert.equal(typeof hash, "string");
  assert.equal(parseSmallBatchPhase1Args(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseSmallBatchPhase1Args(["--execute"]).error, "execute_refused");
  const source = fs.readFileSync(new URL("./scripts/giniSmallBatchPhase1.js", import.meta.url), "utf8");
  assert.equal(source.includes("selectSmallBatchPhase1"), true);
  assert.equal(source.includes("candidateWriteGatesOff"), true);
  assert.equal(source.includes("performGini"), false);
  assert.equal(/updateOne|updateMany|deleteMany|findOneAndUpdate|insertMany|bulkWrite/.test(source), false);
  assert.equal(source.includes("\"PUT\"") || source.includes("'PUT'") || source.includes("\"POST\"") || source.includes("'POST'"), false);
});
