import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import {
  PREFLIGHT_BATCH_MIN,
  PREFLIGHT_BATCH_SIZE,
  buildLocalPreflightPlan,
  classifyLocalChangedUpdate,
  emptyPreflightCounts,
  mappingForPreflight,
  runChangedUpdatePreflight,
} from "./utils/giniChangedUpdatePreflight.js";
import { parsePreflightArgs } from "./scripts/giniChangedUpdatePreflight.js";

const PRODUCT_ID = "6adcf9b39dedbaa3dd56914a";
const SKU = "1035-BLUE";
const GINI_ID = "602394";

function eligibility(values = { categoryId: "1", subcategoryId: "10" }) {
  const taxonomyByCollection = new Map();
  if (values) taxonomyByCollection.set("col-acne", values);
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection,
  };
}

function product(extra = {}) {
  return {
    _id: extra._id || PRODUCT_ID,
    ibsherId: extra.ibsherId || "ibs-1035",
    itemCode: extra.itemCode || SKU,
    name: { en: "Acne Patch", ar: "لصقات", ku: "پەچە" },
    description: { en: "English description.", ar: extra.description || "وصف عربي للمنتج", ku: "وەسف" },
    price: extra.price === undefined ? 2500 : extra.price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    createdBy: { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: [
      {
        color: { en: "blue" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? 20 : extra.stock }],
      },
    ],
  };
}

function planOf(doc, context = eligibility()) {
  return buildLocalPreflightPlan({
    product: doc,
    rules: [],
    eligibility: context,
    ownerIds: [String(doc._id)],
    mapping: mappingForPreflight({ categoryId: "1", subcategoryId: "10" }),
  });
}

function sendFor(doc, hash) {
  return {
    _id: `send-${doc._id}`,
    productId: String(doc._id),
    sku: doc.itemCode,
    skuKey: giniSkuKey(doc.itemCode),
    giniProductId: GINI_ID,
    payloadHash: hash,
    createPayloadHash: hash,
  };
}

function created(doc, hash, price, quantity) {
  return {
    classification: "CREATED",
    productId: String(doc._id),
    sku: doc.itemCode,
    skuKey: giniSkuKey(doc.itemCode),
    giniProductId: GINI_ID,
    payloadHash: hash,
    giniPrice: price,
    quantity,
    imageCount: 1,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  };
}

function classify(doc, { hash, price, quantity, audits = [], ownerRows, context } = {}) {
  const current = planOf(doc, context);
  const preserved = hash || giniPayloadHash(current.payloadPreview);
  return classifyLocalChangedUpdate({
    send: sendFor(doc, preserved),
    product: doc,
    creates: [created(doc, preserved, price === undefined ? current.giniPrice : price, quantity === undefined ? current.quantity : quantity)],
    audits,
    rules: [],
    eligibility: context || eligibility(),
    ownerRows: ownerRows || [{ _id: doc._id, itemCode: doc.itemCode }],
  });
}

test("SKU 1035-BLUE with a preserved hash and confirmed price 2500 is hash-only", () => {
  const doc = product();
  const current = planOf(doc);
  assert.equal(current.giniPrice, 2500);
  assert.equal(current.quantity, 20);
  const preserved = giniPayloadHash({ ...current.payloadPreview, description: "الوصف الأصلي" });
  assert.notEqual(preserved, giniPayloadHash(current.payloadPreview));
  const row = classifyLocalChangedUpdate({
    send: sendFor(doc, preserved),
    product: doc,
    creates: [created(doc, preserved, 2250, 20)],
    audits: [{
      requestSent: true,
      status: "updated",
      confirmsPayloadHash: false,
      previousPayloadHash: preserved,
      nextPayloadHash: "",
      giniProductId: GINI_ID,
      skuKey: giniSkuKey(SKU),
      body: { price: 2500 },
      changes: [{ field: "price", old: 2250, new: 2500 }],
      createdAt: new Date("2026-11-02T00:00:00.000Z"),
    }],
    rules: [],
    eligibility: eligibility(),
    ownerRows: [{ _id: PRODUCT_ID, itemCode: SKU }],
  });
  assert.equal(row.candidate, "hash_only");
  assert.equal(row.localCandidate, true);
  assert.equal(row.confirmedPrice, 2500);
  assert.equal(row.currentPrice, 2500);
  assert.equal(row.confirmedQuantity, 20);
  assert.equal(row.currentQuantity, 20);
  assert.equal(row.mappingNotChecked, true);
  assert.equal(Object.hasOwn(row, "updateEligible"), false);
});

test("a local price change is not a quantity change", () => {
  const row = classify(product(), { price: 2250, quantity: 20 });
  assert.equal(row.candidate, "local_price");
  assert.equal(row.localCandidate, true);
  assert.equal(row.confirmedPrice, 2250);
  assert.equal(row.currentPrice, 2500);
});

test("a local quantity change is not a price change", () => {
  const row = classify(product({ stock: 20 }), { price: 2500, quantity: 5 });
  assert.equal(row.candidate, "local_quantity");
  assert.equal(row.currentQuantity, 20);
  assert.equal(row.confirmedQuantity, 5);
});

test("a local price and quantity change stays in its own count", () => {
  const row = classify(product({ stock: 20 }), { price: 2250, quantity: 5 });
  assert.equal(row.candidate, "local_price_and_quantity");
});

test("matching price, quantity, and hash is unchanged", () => {
  const row = classify(product());
  assert.equal(row.candidate, "unchanged");
  assert.equal(row.localCandidate, false);
  assert.equal(row.validConfirmedRecord, true);
});

test("a collection without saved category ids is missing mapping and is not invalid_mapping", () => {
  const doc = product();
  const row = classify(doc, { context: eligibility(null) });
  assert.equal(row.missingMapping, true);
  assert.equal(row.mappingNotChecked, false);
  assert.equal(row.locallyBlocked, true);
  assert.equal(row.blockers.includes("missing_mapping"), true);
  assert.equal(row.blockers.includes("invalid_mapping"), false);
});

test("one exact indexed owner is unresolved, and two normalized owners are a duplicate", () => {
  const doc = product();
  const unresolved = classify(doc, { ownerRows: [{ _id: PRODUCT_ID, itemCode: SKU }] });
  assert.equal(unresolved.duplicateOwnership, "unresolved");
  const duplicate = classify(doc, {
    ownerRows: [
      { _id: PRODUCT_ID, itemCode: SKU },
      { _id: "other-product", itemCode: "1035-blue" },
    ],
  });
  assert.equal(duplicate.duplicateOwnership, "duplicate");
  assert.equal(duplicate.locallyBlocked, true);
  assert.equal(duplicate.blockers.includes("duplicate_brownstore_sku"), true);
});

test("a send without a create baseline is missing confirmed fields", () => {
  const doc = product();
  const row = classifyLocalChangedUpdate({
    send: sendFor(doc, "abc123"),
    product: doc,
    creates: [],
    audits: [],
    rules: [],
    eligibility: eligibility(),
    ownerRows: [{ _id: PRODUCT_ID, itemCode: SKU }],
  });
  assert.equal(row.missingConfirmedFields, true);
  assert.equal(row.validConfirmedRecord, false);
  assert.equal(row.candidate, "");
});

test("a missing product is counted without becoming a candidate", () => {
  const doc = product();
  const row = classifyLocalChangedUpdate({
    send: sendFor(doc, "abc123"),
    product: null,
    creates: [],
    audits: [],
    ownerRows: [],
  });
  assert.equal(row.missingProduct, true);
  assert.equal(row.localCandidate, false);
  assert.equal(row.identityUnverified, true);
});

test("a missing preserved hash is not compared", () => {
  const doc = product();
  const send = sendFor(doc, "");
  const row = classifyLocalChangedUpdate({
    send,
    product: doc,
    creates: [created(doc, "unused", 2500, 20)],
    audits: [],
    rules: [],
    eligibility: eligibility(),
    ownerRows: [{ _id: PRODUCT_ID, itemCode: SKU }],
  });
  assert.equal(row.missingPayloadHash, true);
  assert.equal(row.missingConfirmedFields, false);
  assert.equal(row.candidate, "");
});

test("the preflight script cannot write, call GINI, or scan the catalog", () => {
  const script = fs.readFileSync(new URL("./scripts/giniChangedUpdatePreflight.js", import.meta.url), "utf8");
  const util = fs.readFileSync(new URL("./utils/giniChangedUpdatePreflight.js", import.meta.url), "utf8");
  for (const source of [script, util]) {
    assert.equal(source.includes("updateOne"), false);
    assert.equal(source.includes("deleteMany"), false);
    assert.equal(source.includes("deleteOne"), false);
    assert.equal(source.includes("insertMany"), false);
    assert.equal(source.includes("findOneAndUpdate"), false);
    assert.equal(source.includes("bulkWrite"), false);
    assert.equal(source.includes("createIndex"), false);
    assert.equal(source.includes("ensureIndex"), false);
    assert.equal(source.includes("syncIndexes"), false);
    assert.equal(source.includes("buildSkuOwnerIndex"), false);
    assert.equal(source.includes("performGini"), false);
    assert.equal(source.includes("fetchGini"), false);
    assert.equal(source.includes("startGini"), false);
    assert.equal(source.includes("GiniChangedPreview"), false);
  }
  assert.equal(script.includes("itemCode: { $in: codes }"), true);
  assert.equal(parsePreflightArgs(["--execute"]).error, "execute_refused");
  assert.equal(parsePreflightArgs(["--batch-size=50"]).error, "batch_size_refused");
  assert.equal(parsePreflightArgs(["--batch-size=250"]).batchSize, 250);
  assert.equal(parsePreflightArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(JSON.stringify(emptyPreflightCounts()).includes("updateEligible"), false);
});

test("batches stay inside the limit and advance by _id", async () => {
  const total = 520;
  const sends = Array.from({ length: total }, (_, index) => {
    const id = String(index).padStart(4, "0");
    return {
      _id: id,
      productId: id,
      sku: `SKU-${id}`,
      skuKey: giniSkuKey(`SKU-${id}`),
      giniProductId: String(1000 + index),
      payloadHash: "hash",
    };
  });
  const calls = [];
  let largestProductRead = 0;
  const summary = await runChangedUpdatePreflight({
    batchSize: PREFLIGHT_BATCH_SIZE,
    rules: [],
    eligibility: eligibility(),
    readSendBatch: async ({ afterId, limit }) => {
      assert.equal(limit, PREFLIGHT_BATCH_SIZE);
      calls.push(afterId == null ? "" : String(afterId));
      const start = afterId == null ? 0 : sends.findIndex((send) => String(send._id) === String(afterId)) + 1;
      return sends.slice(start, start + limit);
    },
    readProducts: async (ids) => {
      largestProductRead = Math.max(largestProductRead, ids.length);
      assert.ok(ids.length <= PREFLIGHT_BATCH_SIZE);
      return ids.map((id) => product({ _id: id, itemCode: `SKU-${id}`, ibsherId: `ibs-${id}` }));
    },
    readCreates: async (batch) => {
      assert.ok(batch.length <= PREFLIGHT_BATCH_SIZE);
      return [];
    },
    readAudits: async (batch) => {
      assert.ok(batch.length <= PREFLIGHT_BATCH_SIZE);
      return [];
    },
    readOwners: async (codes) => codes.map((code) => ({ _id: code.slice(4), itemCode: code })),
  });
  assert.deepEqual(calls, ["", "0249", "0499"]);
  assert.equal(summary.batches, 3);
  assert.equal(summary.counts.totalConfirmedSends, total);
  assert.equal(summary.counts.identityUnverified, total);
  assert.equal(summary.counts.missingConfirmedFields, total);
  assert.equal(largestProductRead, PREFLIGHT_BATCH_SIZE);
  assert.equal(Object.hasOwn(summary, "rows"), false);
  assert.equal(summary.giniRequests, 0);
  assert.equal(summary.writesIssued, 0);
  assert.equal(JSON.stringify(summary).includes("updateEligible"), false);
});

test("a reader that repeats or reverses an _id is refused", async () => {
  const batch = Array.from({ length: PREFLIGHT_BATCH_SIZE }, (_, index) => ({
    _id: String(PREFLIGHT_BATCH_SIZE - index).padStart(4, "0"),
    productId: "p",
    sku: "A",
    skuKey: "a",
    giniProductId: "1",
    payloadHash: "h",
  }));
  await assert.rejects(() => runChangedUpdatePreflight({
    batchSize: PREFLIGHT_BATCH_SIZE,
    readSendBatch: async () => batch,
    readProducts: async () => { throw new Error("products_should_not_load"); },
    readCreates: async () => [],
    readAudits: async () => [],
    readOwners: async () => [],
  }), (err) => err.code === "preflight_batch_not_forward");
});

test("a classifier failure stays inside inspectionErrors", async () => {
  const summary = await runChangedUpdatePreflight({
    batchSize: PREFLIGHT_BATCH_MIN,
    readSendBatch: async () => [{ _id: "0001", productId: "p", sku: "THROW", skuKey: "throw", giniProductId: "1", payloadHash: "h" }],
    readProducts: async () => [product({ _id: "p", itemCode: "THROW" })],
    readCreates: async () => [],
    readAudits: async () => [],
    readOwners: async () => [],
    classify: () => { throw new Error("boom"); },
  });
  assert.equal(summary.counts.inspectionErrors, 1);
  assert.equal(summary.counts.totalConfirmedSends, 1);
  assert.equal(summary.counts.identityUnverified, 1);
  assert.equal(summary.counts.localPriceCandidates, 0);
});
