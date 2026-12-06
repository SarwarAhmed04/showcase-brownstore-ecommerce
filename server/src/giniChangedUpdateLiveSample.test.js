import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import { assertOwnerScanComplete, createOwnerIndex } from "./utils/giniChangedUpdateOwnershipVerification.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import {
  SAMPLE_GET_LIMIT,
  classifySampleCandidate,
  compareSampleLive,
  createBoundedGetPerform,
  readSampleProduct,
  reviewedSelectionMatches,
  selectLiveSamples,
  verifySelectedSamples,
} from "./utils/giniChangedUpdateLiveSample.js";
import { parseLiveSampleArgs } from "./scripts/giniChangedUpdateLiveSample.js";

function eligibility(values = { categoryId: "1", subcategoryId: "10" }) {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-acne", values]]),
  };
}

function product(extra = {}) {
  return {
    _id: extra._id || "6adcf9b39dedbaa3dd56914a",
    ibsherId: extra.ibsherId || `ibs-${extra._id || "1035"}`,
    itemCode: extra.itemCode || "1035-BLUE",
    name: { en: "Acne Patch", ar: "لصقات", ku: "پەچە" },
    description: { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
    price: extra.price === undefined ? 2500 : extra.price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: extra.collection || "col-acne", name: { en: "Acne" } },
    createdBy: { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: extra.variants || [
      {
        color: { en: "blue" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? 20 : extra.stock }],
      },
    ],
  };
}

function classified(doc, { price = 2250, quantity = 20, hash = "hash-1", giniProductId = "602394", ownerRows, context, protectedVariantSkuKeys } = {}) {
  return classifySampleCandidate({
    send: {
      _id: `send-${doc._id}`,
      productId: String(doc._id),
      sku: doc.itemCode,
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId,
      payloadHash: hash,
      createPayloadHash: hash,
    },
    product: doc,
    creates: [{
      classification: "CREATED",
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId,
      payloadHash: hash,
      giniPrice: price,
      quantity,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }],
    audits: [],
    rules: [],
    eligibility: context || eligibility(),
    ownerRows: ownerRows || [{ _id: doc._id, itemCode: doc.itemCode }],
    protectedVariantSkuKeys,
  });
}

function uniqueOwners(rows) {
  const ownersBySku = new Map();
  for (const row of rows) ownersBySku.set(row.skuKey, [{ id: row.productId, vendorId: "vendor-1" }]);
  return ownersBySku;
}

function sampleFor(candidate, extra = {}) {
  return {
    candidate,
    productId: extra.productId || `${candidate}-product`,
    sku: extra.sku || candidate,
    normalizedSku: giniSkuKey(extra.sku || candidate),
    giniProductId: extra.giniProductId || "900",
    confirmedPrice: extra.confirmedPrice === undefined ? 1000 : extra.confirmedPrice,
    confirmedQuantity: extra.confirmedQuantity === undefined ? 4 : extra.confirmedQuantity,
    currentPrice: extra.currentPrice === undefined ? 1500 : extra.currentPrice,
    currentQuantity: extra.currentQuantity === undefined ? 4 : extra.currentQuantity,
    categoryId: extra.categoryId === undefined ? "1" : extra.categoryId,
    subcategoryId: extra.subcategoryId === undefined ? "10" : extra.subcategoryId,
  };
}

const TREE = [{
  id: "1",
  name: "Beauty",
  isActive: 1,
  subcategories: [{ id: "10", name: "Skin", isActive: 1 }],
}];

test("local selection keeps the lowest eligible product id in each category", () => {
  const priceLow = classified(product({ _id: "m-1", itemCode: "PRICE-LOW", ibsherId: "ibs-p1" }), { price: 2250, giniProductId: "11" });
  const priceHigh = classified(product({ _id: "m-9", itemCode: "PRICE-HIGH", ibsherId: "ibs-p9" }), { price: 2250, giniProductId: "19" });
  const quantity = classified(product({ _id: "q-1", itemCode: "QTY-ONLY", ibsherId: "ibs-q", stock: 20 }), { price: 2500, quantity: 5, giniProductId: "21" });
  const both = classified(product({ _id: "b-1", itemCode: "BOTH-ONE", ibsherId: "ibs-b", stock: 8 }), { price: 2000, quantity: 5, giniProductId: "31" });
  const hashOnly = classified(product({ _id: "h-1", itemCode: "HASH-ONLY", ibsherId: "ibs-h" }), { price: 2500, quantity: 20, hash: "old-hash", giniProductId: "41" });
  const duplicate = classified(product({ _id: "a-dup", itemCode: "DUP-SKU", ibsherId: "ibs-d" }), {
    price: 2250,
    giniProductId: "51",
    ownerRows: [
      { _id: "a-dup", itemCode: "DUP-SKU" },
      { _id: "a-other", itemCode: "dup-sku" },
    ],
  });
  const blocked = classified(product({ _id: "a-off", itemCode: "OFF-SKU", ibsherId: "ibs-off", isActive: false }), { price: 2250, giniProductId: "61" });
  const colors = [
    { color: { en: "blue" }, images: [{ url: "/uploads/products/patch.webp", isMain: true }], sizes: [{ size: "one", stockQuantity: 20 }] },
    { color: { en: "green" }, images: [{ url: "/uploads/products/patch.webp", isMain: true }], sizes: [{ size: "one", stockQuantity: 4 }] },
  ];
  const multi = classified(product({ _id: "a-color", itemCode: "COLOR-SKU", ibsherId: "ibs-c", variants: colors }), { price: 2250, giniProductId: "71" });
  const unmapped = classified(product({ _id: "a-map", itemCode: "MAP-SKU", ibsherId: "ibs-m", collection: "col-empty" }), {
    price: 2250,
    giniProductId: "81",
    context: eligibility(null),
  });
  assert.equal(priceLow.candidate, "local_price");
  assert.equal(quantity.candidate, "local_quantity");
  assert.equal(both.candidate, "local_price_and_quantity");
  assert.equal(hashOnly.candidate, "hash_only");
  assert.equal(duplicate.duplicateOwnership, "duplicate");
  assert.equal(blocked.locallyBlocked, true);
  assert.equal(multi.oneColor, false);
  assert.equal(unmapped.categoryId, "");
  const selected = selectLiveSamples([priceHigh, duplicate, blocked, multi, unmapped, hashOnly, priceLow, quantity, both], {
    ownersBySku: uniqueOwners([priceLow, priceHigh, quantity, both, hashOnly, blocked, multi, unmapped]),
  });
  assert.equal(selected.ok, true);
  assert.equal(selected.updateAuthorization, false);
  assert.deepEqual(selected.samples.map((row) => row.productId), ["m-1", "q-1", "b-1"]);
  assert.deepEqual(selected.samples.map((row) => row.candidate), ["local_price", "local_quantity", "local_price_and_quantity"]);
  assert.equal(JSON.stringify(selected).includes("updateEligible"), false);
});

test("duplicates, protected parents, and an incomplete owner scan cannot be selected", () => {
  const visible = classified(product({ _id: "m-9", itemCode: "PRICE-VISIBLE", ibsherId: "ibs-visible" }), { price: 2250, giniProductId: "19" });
  const hiddenCase = classified(product({ _id: "m-1", itemCode: "PRICE-CASE", ibsherId: "ibs-case" }), { price: 2250, giniProductId: "18" });
  const parentProtected = classified(product({ _id: "m-0", itemCode: "PRICE-PARENT", ibsherId: "ibs-parent" }), {
    price: 2250,
    giniProductId: "17",
    protectedVariantSkuKeys: new Set([giniSkuKey("PRICE-PARENT")]),
  });
  const quantity = classified(product({ _id: "q-1", itemCode: "QTY-ONLY", ibsherId: "ibs-q", stock: 20 }), { price: 2500, quantity: 5, giniProductId: "21" });
  const both = classified(product({ _id: "b-1", itemCode: "BOTH-ONE", ibsherId: "ibs-b", stock: 8 }), { price: 2000, quantity: 5, giniProductId: "31" });
  assert.ok(parentProtected.blockers.includes("variant_parent_protected"));
  const ownersBySku = uniqueOwners([visible, hiddenCase, parentProtected, quantity, both]);
  ownersBySku.set(hiddenCase.skuKey, [
    { id: hiddenCase.productId, vendorId: "vendor-1" },
    { id: "other-case-owner", vendorId: "vendor-1" },
  ]);
  const selected = selectLiveSamples([hiddenCase, parentProtected, visible, quantity, both], { ownersBySku });
  assert.equal(selected.samples[0].productId, "m-9");
  const open = createOwnerIndex(["price-case"]);
  assert.equal(open.complete, false);
  assert.throws(() => assertOwnerScanComplete(open), (error) => error.code === "owner_scan_incomplete");
});

test("an incomplete category or an unreadable owner fails closed", () => {
  const price = classified(product({ _id: "only-price", itemCode: "ONLY-PRICE", ibsherId: "ibs-only" }), { price: 2250, giniProductId: "11" });
  const missing = selectLiveSamples([price], { ownersBySku: uniqueOwners([price]) });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "sample_incomplete");
  assert.deepEqual(missing.samples, []);
  assert.ok(missing.missing.includes("local_quantity"));
  const unreadable = selectLiveSamples([price], {
    ownersBySku: uniqueOwners([price]),
    unreadable: new Set([price.skuKey]),
  });
  assert.equal(unreadable.ok, false);
  assert.equal(unreadable.samples.length, 0);
});

test("a mapping that is not configured blocks that sample and does not read a replacement", async () => {
  const samples = [
    sampleFor("local_price", { productId: "price-1", categoryId: "99", subcategoryId: "10" }),
    sampleFor("local_quantity", { productId: "qty-1", currentQuantity: 9 }),
    sampleFor("local_price_and_quantity", { productId: "both-1", currentQuantity: 9 }),
  ];
  let reads = 0;
  const result = await verifySelectedSamples({
    samples,
    reviewed: samples,
    categories: TREE,
    readProduct: async () => {
      reads += 1;
      return { state: "found", stop: false, giniProductId: "900", sku: "unused", price: 1000, quantity: 4, categoryId: "1", subcategoryId: "10" };
    },
  });
  assert.equal(result.giniRequests, 2);
  assert.equal(result.samples[0].outcome, "mapping_blocked");
  assert.equal(result.samples[0].productId, "price-1");
  assert.equal(result.samples[0].mappingStatus, "invalid");
  assert.equal(reads, 2);
  assert.equal(result.updateAuthorization, false);
});

test("direct product reads stop at three and a 404 does not search", async () => {
  const calls = [];
  const network = async (request) => {
    calls.push(request);
    return { status: 404, json: {} };
  };
  const budget = createBoundedGetPerform(network, SAMPLE_GET_LIMIT);
  const first = await readSampleProduct("SKU 1", budget);
  await readSampleProduct("SKU-2", budget);
  await readSampleProduct("SKU-3", budget);
  const fourth = await readSampleProduct("SKU-4", budget);
  assert.equal(first.state, "missing");
  assert.equal(fourth.state, "gini_read_limit");
  assert.equal(calls.length, 3);
  assert.equal(calls.some((request) => request.query || request.method !== "GET"), false);
  assert.equal(calls[0].path.includes("SKU-1"), true);
});

test("live identity, drift, and already-matching values stay distinct", () => {
  const price = sampleFor("local_price");
  const mismatch = compareSampleLive(price, {
    state: "found",
    giniProductId: "other",
    sku: price.sku,
    price: 1000,
    quantity: 4,
    categoryId: "1",
    subcategoryId: "10",
  });
  const drifted = compareSampleLive(price, {
    state: "found",
    giniProductId: price.giniProductId,
    sku: price.sku,
    price: 1700,
    quantity: 4,
    categoryId: "1",
    subcategoryId: "10",
  });
  const current = compareSampleLive(price, {
    state: "found",
    giniProductId: price.giniProductId,
    sku: ` ${price.sku} `,
    price: 1500,
    quantity: 4,
    categoryId: "1",
    subcategoryId: "10",
  });
  const confirmed = compareSampleLive(price, {
    state: "found",
    giniProductId: price.giniProductId,
    sku: price.sku,
    price: 1000,
    quantity: 4,
    categoryId: "1",
    subcategoryId: "10",
  });
  assert.equal(mismatch.outcome, "identity_mismatch");
  assert.equal(drifted.outcome, "drifted");
  assert.equal(drifted.price.relation, "drifted");
  assert.equal(current.outcome, "already_matching");
  assert.equal(confirmed.outcome, "at_confirmed");
  assert.equal(confirmed.updateAuthorization, false);
  assert.deepEqual(
    [confirmed.price.confirmed, confirmed.price.live, confirmed.price.current],
    [1000, 1000, 1500],
  );
});

test("each candidate type keeps confirmed, live, and current values distinct", () => {
  const found = (sample, price, quantity, categoryId = "1") => compareSampleLive(sample, {
    state: "found",
    giniProductId: sample.giniProductId,
    sku: sample.sku,
    price,
    quantity,
    categoryId,
    subcategoryId: "10",
  });
  const price = sampleFor("local_price");
  const quantity = sampleFor("local_quantity", { confirmedPrice: 1000, currentPrice: 1000, confirmedQuantity: 4, currentQuantity: 9 });
  const both = sampleFor("local_price_and_quantity", { confirmedPrice: 1000, currentPrice: 1500, confirmedQuantity: 4, currentQuantity: 9 });
  assert.equal(found(price, 1000, 4).outcome, "at_confirmed");
  assert.equal(found(price, 1500, 4).outcome, "already_matching");
  assert.equal(found(price, 1700, 4).outcome, "drifted");
  assert.equal(found(quantity, 1000, 4).outcome, "at_confirmed");
  assert.equal(found(quantity, 1000, 9).outcome, "already_matching");
  assert.equal(found(quantity, 1000, 2).outcome, "drifted");
  assert.equal(found(both, 1000, 4).outcome, "at_confirmed");
  assert.equal(found(both, 1500, 9).outcome, "already_matching");
  assert.equal(found(both, 1000, 9).outcome, "drifted");
  assert.equal(found(price, 1000, 4, "99").outcome, "category_mismatch");
  assert.equal(found(price, 1000, 4, "99").updateAuthorization, false);
});

test("a reviewed identity mismatch and an unreadable response make no further product reads", async () => {
  const samples = [
    sampleFor("local_price", { productId: "price-1", sku: "PRICE-1", giniProductId: "11" }),
    sampleFor("local_quantity", { productId: "qty-1", sku: "QTY-1", giniProductId: "21", confirmedPrice: 1000, currentPrice: 1000, currentQuantity: 9 }),
    sampleFor("local_price_and_quantity", { productId: "both-1", sku: "BOTH-1", giniProductId: "31", currentQuantity: 9 }),
  ];
  const changed = samples.map((row, index) => (index === 0 ? { ...row, giniProductId: "999" } : row));
  let reads = 0;
  const mismatch = await verifySelectedSamples({
    samples,
    reviewed: changed,
    categories: TREE,
    readProduct: async () => {
      reads += 1;
      return { state: "found", stop: false };
    },
  });
  assert.equal(mismatch.reason, "selection_not_reviewed");
  assert.equal(mismatch.giniRequests, 0);
  assert.equal(reads, 0);
  const calls = [];
  const unreadable = await readSampleProduct("PRICE-1", async () => ({ status: 200, json: { data: [] } }));
  assert.equal(unreadable.state, "uncertain");
  assert.equal(unreadable.stop, true);
  const stopped = await verifySelectedSamples({
    samples,
    reviewed: samples,
    categories: TREE,
    readProduct: async (sample) => {
      calls.push(sample.productId);
      return { state: "uncertain", status: 200, stop: true, price: null, quantity: null };
    },
  });
  assert.deepEqual(calls, ["price-1"]);
  assert.equal(stopped.giniRequests, 1);
  assert.equal(stopped.samples[0].outcome, "uncertain");
  assert.equal(stopped.samples[1].outcome, "not_read");
  assert.equal(stopped.samples[2].outcome, "not_read");
});

test("auth and rate limits stop the remaining reads without a retry", async () => {
  const samples = [
    sampleFor("local_price"),
    sampleFor("local_quantity", { currentQuantity: 9 }),
    sampleFor("local_price_and_quantity", { currentQuantity: 9 }),
  ];
  const calls = [];
  const result = await verifySelectedSamples({
    samples,
    reviewed: samples.map((row) => ({ ...row, sku: row.normalizedSku })),
    categories: TREE,
    readProduct: async (sample) => {
      calls.push(sample.productId);
      return { state: "rate_limited", status: 429, stop: true, price: null, quantity: null };
    },
  });
  assert.deepEqual(calls, ["local_price-product"]);
  assert.equal(result.giniRequests, 1);
  assert.equal(result.samples[0].outcome, "rate_limited");
  assert.equal(result.samples[1].outcome, "not_read");
  assert.equal(result.samples[2].outcome, "not_read");
  const skipped = await verifySelectedSamples({
    samples,
    reviewed: [{ candidate: "local_price", productId: "other", sku: "x", giniProductId: "1" }],
    categories: TREE,
    readProduct: async () => {
      throw new Error("should not read");
    },
  });
  assert.equal(skipped.reason, "selection_not_reviewed");
  assert.equal(skipped.giniRequests, 0);
  assert.equal(reviewedSelectionMatches(samples, samples), true);
});

test("the sampler cannot write, search, or authorize an update", () => {
  const script = fs.readFileSync(new URL("./scripts/giniChangedUpdateLiveSample.js", import.meta.url), "utf8");
  const util = fs.readFileSync(new URL("./utils/giniChangedUpdateLiveSample.js", import.meta.url), "utf8");
  for (const source of [script, util]) {
    assert.equal(source.includes("updateOne"), false);
    assert.equal(source.includes("deleteMany"), false);
    assert.equal(source.includes("insertMany"), false);
    assert.equal(source.includes("bulkWrite"), false);
    assert.equal(source.includes("createIndex"), false);
    assert.equal(source.includes("findExistingGiniProduct"), false);
    assert.equal(source.includes("startGini"), false);
    assert.equal(source.includes("GiniChangedPreview"), false);
    assert.equal(source.includes("updateEligible"), false);
    assert.equal(source.includes('method: "PUT"'), false);
    assert.equal(source.includes('method: "POST"'), false);
    assert.equal(source.includes('method: "PATCH"'), false);
    assert.equal(source.includes('method: "DELETE"'), false);
  }
  assert.ok(script.indexOf("assertOwnerScanComplete") < script.indexOf("fetchGiniCategoryTree"));
  assert.ok(script.indexOf("selection_not_reviewed") < script.indexOf("fetchGiniCategoryTree"));
  assert.equal(script.includes("fetchGiniCategoryTree"), true);
  assert.equal(script.includes("SAMPLE_GET_LIMIT"), true);
  assert.equal(parseLiveSampleArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseLiveSampleArgs(["--confirm-production"]).live, false);
  assert.equal(parseLiveSampleArgs(["--confirm-production", "--live"]).error, "reviewed_required");
});
