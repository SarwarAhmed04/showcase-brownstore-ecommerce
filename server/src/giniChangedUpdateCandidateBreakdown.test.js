import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import {
  PREFLIGHT_BATCH_SIZE,
  classifyLocalChangedUpdate,
  runChangedUpdatePreflight,
} from "./utils/giniChangedUpdatePreflight.js";
import {
  accumulateCandidateBreakdown,
  candidateBreakdownReport,
  emptyCandidateBreakdown,
} from "./utils/giniChangedUpdateCandidateBreakdown.js";
import { parseCandidateBreakdownArgs } from "./scripts/giniChangedUpdateCandidateBreakdown.js";

const PRODUCT_ID = "6adcf9b39dedbaa3dd56914a";
const SKU = "1035-BLUE";
const GINI_ID = "602394";

function eligibility() {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-acne", { categoryId: "1", subcategoryId: "10" }]]),
  };
}

function product(extra = {}) {
  return {
    _id: extra._id || PRODUCT_ID,
    ibsherId: extra.ibsherId || "ibs-1035",
    itemCode: extra.itemCode || SKU,
    name: extra.name || { en: "Acne Patch", ar: "لصقات", ku: "پەچە" },
    description: extra.description || { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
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

function rowFor(doc, { price = 2500, quantity = 20, hash = "preserved-hash", ownerRows, protectedVariantSkuKeys, context } = {}) {
  return classifyLocalChangedUpdate({
    send: {
      _id: `send-${doc?._id || "missing"}`,
      productId: String(doc?._id || "missing-product"),
      sku: doc?.itemCode || SKU,
      skuKey: giniSkuKey(doc?.itemCode || SKU),
      giniProductId: GINI_ID,
      payloadHash: hash,
      createPayloadHash: hash,
    },
    product: doc,
    creates: doc ? [{
      classification: "CREATED",
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId: GINI_ID,
      payloadHash: hash,
      giniPrice: price,
      quantity,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }] : [],
    audits: [],
    rules: [],
    eligibility: context || eligibility(),
    ownerRows: ownerRows || (doc ? [{ _id: doc._id, itemCode: doc.itemCode }] : []),
    protectedVariantSkuKeys,
  });
}

function add(state, row) {
  accumulateCandidateBreakdown(state, row);
  return row;
}

test("price, quantity, and combined candidates stay in separate exclusive counts", () => {
  const state = emptyCandidateBreakdown();
  const price = add(state, rowFor(product(), { price: 2250, quantity: 20 }));
  const quantity = add(state, rowFor(product({ _id: "qty-1", itemCode: "QTY-1" }), { price: 2500, quantity: 5 }));
  const both = add(state, rowFor(product({ _id: "both-1", itemCode: "BOTH-1", stock: 19 }), { price: 2250, quantity: 5 }));
  assert.equal(price.candidate, "local_price");
  assert.equal(quantity.candidate, "local_quantity");
  assert.equal(both.candidate, "local_price_and_quantity");
  const report = candidateBreakdownReport(state);
  assert.equal(report.mutuallyExclusive.priceOnly, 1);
  assert.equal(report.mutuallyExclusive.quantityOnly, 1);
  assert.equal(report.mutuallyExclusive.priceAndQuantity, 1);
  assert.equal(report.mutuallyExclusive.totalCandidates, 3);
  assert.equal(report.updateAuthorization, false);
  assert.equal(JSON.stringify(report).includes("updateEligible"), false);
});

test("one candidate can carry more than one blocker code", () => {
  const state = emptyCandidateBreakdown();
  const row = add(state, rowFor(product({
    isActive: false,
    description: { en: "English description.", ar: "", ku: "وەسف" },
  }), { price: 2250, quantity: 20 }));
  assert.equal(row.candidate, "local_price");
  assert.equal(row.locallyBlocked, true);
  assert.ok(row.blockers.includes("product_inactive"));
  assert.ok(row.blockers.includes("missing_description"));
  const report = candidateBreakdownReport(state);
  assert.equal(report.mutuallyExclusive.withAnyLocalBlocker, 1);
  assert.equal(report.mutuallyExclusive.withMultipleBlockers, 1);
  assert.equal(report.overlapping.blockerCodes.product_inactive, 1);
  assert.equal(report.overlapping.blockerCodes.missing_description, 1);
  assert.equal(report.overlapping.inactiveProducts, 1);
  assert.equal(report.overlapping.blockerCodesOverlap, true);
  const codeTotal = Object.values(report.overlapping.blockerCodes).reduce((sum, count) => sum + count, 0);
  assert.ok(codeTotal > report.mutuallyExclusive.withAnyLocalBlocker);
});

test("a proven duplicate candidate is blocked and is not treated as unique", () => {
  const state = emptyCandidateBreakdown();
  const row = add(state, rowFor(product(), {
    price: 2250,
    ownerRows: [
      { _id: PRODUCT_ID, itemCode: SKU },
      { _id: "other-product", itemCode: "1035-blue" },
    ],
  }));
  assert.equal(row.duplicateOwnership, "duplicate");
  assert.equal(row.locallyBlocked, true);
  assert.ok(row.blockers.includes("duplicate_brownstore_sku"));
  const report = candidateBreakdownReport(state);
  assert.equal(report.overlaps.candidatesAndProvenDuplicates, 1);
  assert.equal(report.overlaps.candidatesAndUnresolvedOwnership, 0);
  assert.equal(report.passingKnownLocalChecks, 0);
});

test("one exact itemCode match stays unresolved and still needs ownership verification", () => {
  const state = emptyCandidateBreakdown();
  const row = add(state, rowFor(product(), { price: 2250 }));
  assert.equal(row.duplicateOwnership, "unresolved");
  assert.equal(row.locallyBlocked, false);
  const report = candidateBreakdownReport(state);
  assert.equal(report.requiringOwnershipVerification, 1);
  assert.equal(report.overlaps.candidatesAndUnresolvedOwnership, 1);
  assert.equal(report.passingKnownLocalChecks, 1);
  assert.equal(report.updateAuthorization, false);
});

test("a protected variant remains a candidate and is locally blocked", () => {
  const state = emptyCandidateBreakdown();
  const row = add(state, rowFor(product(), {
    price: 2250,
    protectedVariantSkuKeys: new Set([giniSkuKey(SKU)]),
  }));
  assert.equal(row.candidate, "local_price");
  assert.ok(row.blockers.includes("variant_parent_protected"));
  const report = candidateBreakdownReport(state);
  assert.equal(report.overlapping.protectedVariants, 1);
  assert.equal(report.mutuallyExclusive.withAnyLocalBlocker, 1);
  assert.equal(report.passingKnownLocalChecks, 0);
});

test("hash-only and missing-product rows are excluded from the candidate breakdown", () => {
  const state = emptyCandidateBreakdown();
  const hashOnly = rowFor(product(), { price: 2500, quantity: 20, hash: "old-full-hash" });
  assert.equal(hashOnly.candidate, "hash_only");
  add(state, hashOnly);
  add(state, rowFor(null, { hash: "orphan-hash" }));
  const report = candidateBreakdownReport(state);
  assert.equal(report.mutuallyExclusive.totalCandidates, 0);
  assert.equal(report.mutuallyExclusive.priceOnly, 0);
  assert.equal(report.passingKnownLocalChecks, 0);
});

test("candidate totals reconcile and blocker codes stay overlapping", () => {
  const state = emptyCandidateBreakdown();
  add(state, rowFor(product({ _id: "p1", itemCode: "P-1" }), { price: 2250 }));
  add(state, rowFor(product({ _id: "q1", itemCode: "Q-1", stock: 18 }), { price: 2500, quantity: 4 }));
  add(state, rowFor(product({ _id: "b1", itemCode: "B-1", stock: 7 }), { price: 2000, quantity: 4 }));
  add(state, rowFor(product({ _id: "d1", itemCode: "D-1" }), {
    price: 2250,
    ownerRows: [
      { _id: "d1", itemCode: "D-1" },
      { _id: "d2", itemCode: "d-1" },
    ],
  }));
  add(state, rowFor(product({ _id: "i1", itemCode: "I-1", isActive: false }), { price: 2250 }));
  add(state, rowFor(product(), { price: 2500, quantity: 20, hash: "old-full-hash" }));
  const report = candidateBreakdownReport(state);
  const exclusive = report.mutuallyExclusive;
  assert.equal(exclusive.priceOnly + exclusive.quantityOnly + exclusive.priceAndQuantity, exclusive.totalCandidates);
  assert.equal(exclusive.withProvenDuplicate + exclusive.withUnresolvedOwnership, exclusive.totalCandidates);
  assert.equal(exclusive.withAnyLocalBlocker + exclusive.passingKnownLocalChecks, exclusive.totalCandidates);
  assert.equal(report.requiringOwnershipVerification, exclusive.withUnresolvedOwnership);
  assert.equal(report.overlaps.candidatesAndBlockers, exclusive.withAnyLocalBlocker);
  assert.equal(exclusive.totalCandidates, 5);
  assert.equal(exclusive.passingKnownLocalChecks, 3);
});

test("the breakdown script cannot write, call GINI, or change the batch size", () => {
  const script = fs.readFileSync(new URL("./scripts/giniChangedUpdateCandidateBreakdown.js", import.meta.url), "utf8");
  const util = fs.readFileSync(new URL("./utils/giniChangedUpdateCandidateBreakdown.js", import.meta.url), "utf8");
  for (const source of [script, util]) {
    assert.equal(source.includes("updateOne"), false);
    assert.equal(source.includes("deleteMany"), false);
    assert.equal(source.includes("insertMany"), false);
    assert.equal(source.includes("bulkWrite"), false);
    assert.equal(source.includes("createIndex"), false);
    assert.equal(source.includes("performGini"), false);
    assert.equal(source.includes("fetchGini"), false);
    assert.equal(source.includes("startGini"), false);
    assert.equal(source.includes("buildSkuOwnerIndex"), false);
  }
  assert.equal(script.includes("PREFLIGHT_BATCH_SIZE"), true);
  assert.equal(script.includes("runChangedUpdatePreflight"), true);
  assert.equal(parseCandidateBreakdownArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseCandidateBreakdownArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseCandidateBreakdownArgs(["--batch-size=1000"]).error, "unknown_argument");
});

test("the batched preflight feeds only update candidates into the breakdown", async () => {
  const docs = [
    product({ _id: "0001", itemCode: "A-1", ibsherId: "ibs-a" }),
    product({ _id: "0002", itemCode: "A-2", ibsherId: "ibs-b", stock: 9 }),
  ];
  const sends = [
    { _id: "0001", productId: "0001", sku: "A-1", skuKey: "a-1", giniProductId: "1", payloadHash: "h1" },
    { _id: "0002", productId: "0002", sku: "A-2", skuKey: "a-2", giniProductId: "2", payloadHash: "h2" },
    { _id: "0003", productId: "missing-product", sku: "GONE", skuKey: "gone", giniProductId: "3", payloadHash: "h3" },
  ];
  const state = emptyCandidateBreakdown();
  const summary = await runChangedUpdatePreflight({
    batchSize: PREFLIGHT_BATCH_SIZE,
    rules: [],
    eligibility: eligibility(),
    readSendBatch: async ({ afterId, limit }) => {
      assert.equal(limit, 250);
      if (afterId) return [];
      return sends;
    },
    readProducts: async (ids) => docs.filter((doc) => ids.includes(String(doc._id))),
    readCreates: async () => [
      { classification: "CREATED", skuKey: "a-1", giniProductId: "1", payloadHash: "h1", giniPrice: 2250, quantity: 20, imageCount: 1, createdAt: new Date("2026-11-01T00:00:00.000Z") },
      { classification: "CREATED", skuKey: "a-2", giniProductId: "2", payloadHash: "h2", giniPrice: 2500, quantity: 4, imageCount: 1, createdAt: new Date("2026-11-01T00:00:00.000Z") },
    ],
    readAudits: async () => [],
    readOwners: async (codes) => codes.map((code) => ({ _id: docs.find((doc) => doc.itemCode === code)?._id || "other", itemCode: code })),
    onRow: (row) => accumulateCandidateBreakdown(state, row),
  });
  const report = candidateBreakdownReport(state);
  assert.equal(summary.batchSize, 250);
  assert.equal(summary.counts.localPriceCandidates, 1);
  assert.equal(summary.counts.localQuantityCandidates, 1);
  assert.equal(summary.counts.missingProducts, 1);
  assert.equal(report.mutuallyExclusive.totalCandidates, summary.counts.localPriceCandidates + summary.counts.localQuantityCandidates + summary.counts.localPriceAndQuantityCandidates);
  assert.equal(report.mutuallyExclusive.totalCandidates, 2);
  assert.equal(report.overlaps.candidatesAndUnresolvedOwnership, 2);
});
