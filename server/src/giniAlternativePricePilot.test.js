import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import { PREFLIGHT_BATCH_SIZE, runChangedUpdatePreflight } from "./utils/giniChangedUpdatePreflight.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import {
  ALTERNATIVE_PRICE_PILOT_REPORT_KEYS,
  EXCLUDED_PRICE_PILOT,
  alternativePricePlan,
  classifyAlternativePriceCandidate,
  excludedPilotMatchesAllowlist,
  selectAlternativePricePilot,
  slimAlternativePriceRow,
} from "./utils/giniAlternativePricePilot.js";
import { parseAlternativePricePilotArgs } from "./scripts/giniAlternativePricePilot.js";

const SECRET_DESCRIPTION = "SECRET-DESC-TOKEN";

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
    _id: extra._id || "6bb0000000000000000000aa",
    ibsherId: extra.ibsherId || "ibs-alt",
    itemCode: extra.itemCode || "ALT-100",
    name: { en: "Acne Patch", ar: "لصقات", ku: "پەچە" },
    description: { en: "English description.", ar: SECRET_DESCRIPTION, ku: "وەسف" },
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

function inputFor(doc, { price = 2250, quantity = 20, hash = "pending", giniProductId = "700", protectedVariantSkuKeys } = {}) {
  return {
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
    eligibility: eligibility(),
    ownerRows: [{ _id: doc._id, itemCode: doc.itemCode }],
    protectedVariantSkuKeys,
  };
}

function restoredHash(doc, options = {}) {
  const plan = alternativePricePlan(inputFor(doc, options));
  return giniPayloadHash({
    ...plan.payloadPreview,
    price: options.price === undefined ? 2250 : options.price,
    quantity: options.quantity === undefined ? 20 : options.quantity,
  });
}

function classifyMatching(doc, options = {}) {
  return classifyAlternativePriceCandidate(inputFor(doc, { ...options, hash: restoredHash(doc, options) }));
}

function ownersFor(rows) {
  const ownersBySku = new Map();
  for (const row of rows) ownersBySku.set(row.skuKey, [{ id: row.productId, vendorId: "vendor-1" }]);
  return ownersBySku;
}

function select(rows, extra = {}) {
  return selectAlternativePricePilot(rows, {
    ownersBySku: extra.ownersBySku || ownersFor(rows),
    parents: extra.parents || new Map(),
    unreadable: extra.unreadable || new Set(),
    ownerScanComplete: extra.ownerScanComplete !== false,
  });
}

function ready(productId, sku, extra = {}) {
  return {
    candidate: "local_price",
    productId,
    sku,
    skuKey: giniSkuKey(sku),
    giniProductId: "800",
    categoryId: "1",
    subcategoryId: "10",
    confirmedPrice: 2250,
    confirmedQuantity: 20,
    currentPrice: 2500,
    currentQuantity: 20,
    locallyBlocked: false,
    duplicateOwnership: "unresolved",
    multiColor: false,
    oneColor: true,
    validConfirmedRecord: true,
    missingConfirmedFields: false,
    missingPayloadHash: false,
    confirmFullHash: true,
    restoredHashMatchesSavedPayloadHash: true,
    blockers: [],
    ...extra,
    skuKey: extra.skuKey || giniSkuKey(extra.sku || sku),
  };
}

function assertReportShape(report) {
  assert.deepEqual(Object.keys(report), [...ALTERNATIVE_PRICE_PILOT_REPORT_KEYS]);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.giniRequests, 0);
  const json = JSON.stringify(report);
  assert.equal(json.includes(SECRET_DESCRIPTION), false);
  assert.equal(json.includes("payloadHash"), false);
}

test("a price-only candidate whose restored hash matches is the selection", async () => {
  const doc = product({ _id: "6bb0000000000000000000aa", itemCode: "ALT-100", ibsherId: "ibs-100" });
  const hash = restoredHash(doc);
  const retained = [];
  const summary = await runChangedUpdatePreflight({
    batchSize: PREFLIGHT_BATCH_SIZE,
    rules: [],
    eligibility: eligibility(),
    classify: classifyAlternativePriceCandidate,
    readSendBatch: async ({ afterId, limit }) => {
      assert.equal(limit, 250);
      if (afterId) return [];
      return [{
        _id: "send-aa",
        productId: doc._id,
        sku: doc.itemCode,
        skuKey: giniSkuKey(doc.itemCode),
        giniProductId: "700",
        payloadHash: hash,
        createPayloadHash: hash,
      }];
    },
    readProducts: async () => [doc],
    readCreates: async () => [{
      classification: "CREATED",
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId: "700",
      payloadHash: hash,
      giniPrice: 2250,
      quantity: 20,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }],
    readAudits: async () => [],
    readOwners: async () => [{ _id: doc._id, itemCode: doc.itemCode }],
    onRow: (row) => {
      const slim = slimAlternativePriceRow(row);
      if (slim) retained.push(slim);
    },
  });
  assert.equal(summary.batchSize, 250);
  assert.equal(summary.writesIssued, 0);
  assert.equal(summary.giniRequests, 0);
  assert.equal(retained.length, 1);
  assert.equal(retained[0].candidate, "local_price");
  assert.equal(retained[0].confirmFullHash, true);
  assert.equal(retained[0].restoredHashMatchesSavedPayloadHash, true);
  assert.equal(JSON.stringify(retained).includes(hash), false);
  const report = select(retained);
  assert.equal(report.found, true);
  assert.equal(report.productId, doc._id);
  assert.equal(report.sku, "ALT-100");
  assert.equal(report.giniProductId, "700");
  assert.equal(report.confirmedPrice, 2250);
  assert.equal(report.currentPrice, 2500);
  assert.equal(report.confirmedQuantity, 20);
  assert.equal(report.currentQuantity, 20);
  assert.equal(report.restoredHashMatchesSavedPayloadHash, true);
  assert.equal(report.confirmFullHash, true);
  assertReportShape(report);
});

test("a full-hash mismatch is not selected", () => {
  const doc = product({ _id: "6bb0000000000000000000b1", itemCode: "ALT-MISMATCH", ibsherId: "ibs-mis" });
  const mismatched = classifyAlternativePriceCandidate(inputFor(doc, { hash: "saved-hash-does-not-match" }));
  const matched = classifyMatching(product({ _id: "6bb0000000000000000000b2", itemCode: "ALT-MATCH", ibsherId: "ibs-match" }));
  assert.equal(mismatched.candidate, "local_price");
  assert.equal(mismatched.confirmFullHash, false);
  assert.equal(mismatched.restoredHashMatchesSavedPayloadHash, false);
  assert.equal(matched.confirmFullHash, true);
  const onlyMismatch = select([slimAlternativePriceRow(mismatched)]);
  assert.equal(onlyMismatch.found, false);
  assert.equal(onlyMismatch.productId, "");
  const report = select([slimAlternativePriceRow(mismatched), slimAlternativePriceRow(matched)]);
  assert.equal(report.found, true);
  assert.equal(report.productId, matched.productId);
  assertReportShape(report);
});

test("a duplicate SKU and an unresolved owner are rejected", () => {
  const row = classifyMatching(product({ _id: "6bb0000000000000000000c1", itemCode: "ALT-DUP", ibsherId: "ibs-dup" }));
  const ownersBySku = ownersFor([row]);
  ownersBySku.set(row.skuKey, [
    { id: row.productId, vendorId: "vendor-1" },
    { id: "6bb0000000000000000000c9", vendorId: "vendor-1" },
  ]);
  const duplicate = select([slimAlternativePriceRow(row)], { ownersBySku });
  assert.equal(duplicate.found, false);
  const unresolved = select([slimAlternativePriceRow(row)], { ownersBySku: new Map() });
  assert.equal(unresolved.found, false);
  const unreadable = select([slimAlternativePriceRow(row)], { unreadable: new Set([row.skuKey]) });
  assert.equal(unreadable.found, false);
});

test("a parent-owner conflict is rejected", () => {
  const row = classifyMatching(product({ _id: "6bb0000000000000000000d1", itemCode: "ALT-PARENT", ibsherId: "ibs-parent" }));
  const parents = new Map([[row.skuKey, {
    productId: "6bb0000000000000000000d9",
    vendorId: "vendor-1",
    status: "approved",
    conflict: false,
  }]]);
  const report = select([slimAlternativePriceRow(row)], { parents });
  assert.equal(report.found, false);
  assert.equal(report.productId, "");
});

test("quantity-only and combined changes are excluded", () => {
  const quantity = classifyAlternativePriceCandidate(inputFor(
    product({ _id: "6bb0000000000000000000e1", itemCode: "ALT-QTY", ibsherId: "ibs-qty", stock: 20 }),
    { price: 2500, quantity: 5, hash: "qty-hash" },
  ));
  const combined = classifyAlternativePriceCandidate(inputFor(
    product({ _id: "6bb0000000000000000000e2", itemCode: "ALT-BOTH", ibsherId: "ibs-both", stock: 8 }),
    { price: 2000, quantity: 5, hash: "both-hash" },
  ));
  assert.equal(quantity.candidate, "local_quantity");
  assert.equal(combined.candidate, "local_price_and_quantity");
  assert.equal(slimAlternativePriceRow(quantity), null);
  assert.equal(slimAlternativePriceRow(combined), null);
  const forced = [quantity, combined].map((row) => ({
    ...row,
    confirmFullHash: true,
    restoredHashMatchesSavedPayloadHash: true,
  }));
  const report = select(forced);
  assert.equal(report.found, false);
});

test("a protected variant parent is excluded", () => {
  const doc = product({ _id: "6bb0000000000000000000f1", itemCode: "ALT-PROTECTED", ibsherId: "ibs-protected" });
  const row = classifyAlternativePriceCandidate(inputFor(doc, {
    hash: restoredHash(doc),
    protectedVariantSkuKeys: new Set([giniSkuKey(doc.itemCode)]),
  }));
  assert.ok(row.blockers.includes("variant_parent_protected"));
  assert.equal(row.locallyBlocked, true);
  assert.equal(row.confirmFullHash, false);
  const forced = {
    ...slimAlternativePriceRow({ ...row, candidate: "local_price" }),
    confirmFullHash: true,
    restoredHashMatchesSavedPayloadHash: true,
    locallyBlocked: true,
  };
  const report = select([forced]);
  assert.equal(report.found, false);
});

test("the blocked WK101AI pilot is excluded", () => {
  assert.equal(excludedPilotMatchesAllowlist(), true);
  assert.equal(EXCLUDED_PRICE_PILOT.sku, "WK101AI---WK1100GR");
  assert.equal(EXCLUDED_PRICE_PILOT.productId, "6aae476f023c0be610d48027");
  const pilot = ready(EXCLUDED_PRICE_PILOT.productId, EXCLUDED_PRICE_PILOT.sku, { giniProductId: "575912" });
  const alternative = ready("6bb000000000000000000111", "ALT-AFTER-PILOT", { giniProductId: "711" });
  const report = select([pilot, alternative]);
  assert.equal(report.found, true);
  assert.equal(report.productId, alternative.productId);
  assert.equal(report.sku, "ALT-AFTER-PILOT");
  const onlyPilot = select([pilot]);
  assert.equal(onlyPilot.found, false);
  assert.equal(onlyPilot.productId, "");
});

test("the lowest product id wins", () => {
  const higher = ready("6bb000000000000000000122", "ALT-HIGHER", { giniProductId: "722" });
  const lower = ready("6bb000000000000000000121", "ALT-LOWER", { giniProductId: "721" });
  const report = select([higher, lower]);
  assert.equal(report.found, true);
  assert.equal(report.productId, lower.productId);
  assert.equal(report.sku, "ALT-LOWER");
  assert.equal(report.giniProductId, "721");
  assertReportShape(report);
});

test("an incomplete owner scan fails before selection", () => {
  const row = ready("6bb000000000000000000131", "ALT-OPEN");
  assert.throws(
    () => selectAlternativePricePilot([row], { ownersBySku: ownersFor([row]), ownerScanComplete: false }),
    (error) => error.code === "owner_scan_incomplete",
  );
  assert.throws(
    () => selectAlternativePricePilot([row]),
    (error) => error.code === "owner_scan_incomplete",
  );
});

test("no qualifying candidate returns found false", () => {
  const missing = ready("6bb000000000000000000141", "ALT-MISSING", { validConfirmedRecord: false, giniProductId: "" });
  const repeated = ready("6bb000000000000000000142", "ALT-REPEAT");
  const colorless = ready("6bb000000000000000000143", "ALT-NO-COLOR", { oneColor: false });
  const none = select([]);
  const rejected = select([missing, repeated, { ...repeated, sku: "ALT-REPEAT-2" }, colorless]);
  assert.equal(none.found, false);
  assert.equal(rejected.found, false);
  assert.equal(rejected.productId, "");
  assert.equal(rejected.confirmedPrice, null);
  assert.equal(rejected.confirmFullHash, false);
  assert.equal(rejected.restoredHashMatchesSavedPayloadHash, false);
  assertReportShape(none);
  assertReportShape(rejected);
});

test("the selector does not write, call GINI, or query by SKU regex", () => {
  const script = fs.readFileSync(new URL("./scripts/giniAlternativePricePilot.js", import.meta.url), "utf8");
  const util = fs.readFileSync(new URL("./utils/giniAlternativePricePilot.js", import.meta.url), "utf8");
  for (const source of [script, util]) {
    assert.equal(source.includes("updateOne"), false);
    assert.equal(source.includes("updateMany"), false);
    assert.equal(source.includes("deleteOne"), false);
    assert.equal(source.includes("deleteMany"), false);
    assert.equal(source.includes("insertOne"), false);
    assert.equal(source.includes("insertMany"), false);
    assert.equal(source.includes("bulkWrite"), false);
    assert.equal(source.includes("replaceOne"), false);
    assert.equal(source.includes("findOneAndUpdate"), false);
    assert.equal(source.includes("createIndex"), false);
    assert.equal(source.includes("performGini"), false);
    assert.equal(source.includes("fetch("), false);
    assert.equal(source.includes("$regex"), false);
    assert.equal(source.includes("skuKeyCandidatePattern"), false);
    assert.equal(source.includes("updateEligible"), false);
    assert.equal(source.includes("createHash"), false);
  }
  assert.equal(script.includes("GINI_PILOT_ALLOWLIST"), false);
  assert.equal(util.includes("excludedPilotMatchesAllowlist"), true);
  assert.equal(util.includes("GINI_PILOT_ALLOWLIST"), true);
  assert.equal(script.includes("runChangedUpdatePreflight"), true);
  assert.equal(script.includes("createPreflightReaders"), true);
  assert.equal(script.includes("classifyAlternativePriceCandidate"), true);
  assert.equal(script.includes("PREFLIGHT_BATCH_SIZE"), true);
  assert.equal(script.includes('itemCode: { $type: "string", $ne: "" }'), true);
  assert.equal(script.includes('.select("_id itemCode createdBy")'), true);
  assert.equal(script.includes("observeNormalizedOwner"), true);
  assert.equal(script.includes("assertOwnerScanComplete"), true);
  assert.equal(script.includes("autoIndex: false"), true);
  assert.equal(script.includes("autoCreate: false"), true);
  assert.equal(util.includes("classifySampleCandidate"), true);
  assert.equal(util.includes("explainGiniPriceQuantityChange"), true);
  assert.equal(util.includes("passesLocalSampleGates"), true);
  assert.equal(util.includes("normalizedOwnershipDecision"), true);
  assert.equal(util.includes("buildLocalPreflightPlan"), true);
  assert.equal(util.includes("giniSkuKey"), true);
  assert.equal(parseAlternativePricePilotArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseAlternativePricePilotArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseAlternativePricePilotArgs(["--batch-size=1000"]).error, "unknown_argument");
  assert.equal(parseAlternativePricePilotArgs(["--live"]).error, "unknown_argument");
});
