import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import { alternativePricePlan, classifyAlternativePriceCandidate } from "./utils/giniAlternativePricePilot.js";
import { EXCLUDED_PRICE_PILOT } from "./utils/giniAlternativePricePilot.js";
import {
  ALTERNATIVE_LIVE_REPORT_KEYS,
  ALTERNATIVE_LIVE_TARGET,
  alternativeLiveTargetAllowed,
  assessAlternativeLiveLocal,
  resolveAlternativeLiveSend,
  verifyAlternativeLiveProduct,
} from "./utils/giniAlternativePricePilotLive.js";
import { GINI_COMPLETED_PILOT_UPDATE, GINI_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import { GINI_CATEGORY_PAGE_LIMIT } from "./utils/giniCategoryTree.js";
import { GINI_CATEGORY_GET_ATTEMPTS } from "./services/giniConnection.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { createGetOnlyPerform } from "./scripts/giniSingleSkuVerification.js";
import { readSampleProduct } from "./utils/giniChangedUpdateLiveSample.js";
import { parseAlternativeLiveArgs } from "./scripts/giniAlternativePricePilotLive.js";

const TARGET = ALTERNATIVE_LIVE_TARGET;
const SECRET = "SECRET-DESC-TOKEN";
const TREE = [{
  id: "1",
  name: "Beauty",
  isActive: true,
  subcategories: [{ id: "10", name: "Skin", isActive: true }],
}];

function eligibility() {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-nj", { categoryId: "1", subcategoryId: "10" }]]),
  };
}

function product(extra = {}) {
  return {
    _id: extra._id || TARGET.productId,
    ibsherId: "ibs-nj",
    itemCode: extra.itemCode || TARGET.sku,
    name: { en: "Night Cream", ar: "كريم", ku: "کرێم" },
    description: { en: "English description.", ar: SECRET, ku: "وەسف" },
    price: extra.price === undefined ? TARGET.currentPrice : extra.price,
    discountPrice: 0,
    brand: { _id: "brand-nj", name: "NJ" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-nj", name: { en: "NJ" } },
    createdBy: { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: [{
      color: { en: "blue" },
      images: [{ url: "/uploads/products/nj.webp", isMain: true }],
      sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? TARGET.currentQuantity : extra.stock }],
    }],
  };
}

function inputFor(doc, { price = TARGET.confirmedPrice, quantity = TARGET.confirmedQuantity, hash = "pending", giniProductId = TARGET.giniProductId, protectedVariantSkuKeys } = {}) {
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
    price: options.price === undefined ? TARGET.confirmedPrice : options.price,
    quantity: options.quantity === undefined ? TARGET.confirmedQuantity : options.quantity,
  });
}

function classifyMatching(doc = product(), options = {}) {
  return classifyAlternativePriceCandidate(inputFor(doc, { ...options, hash: restoredHash(doc, options) }));
}

function ownersFor(row) {
  return [{ id: row.productId, vendorId: "vendor-1" }];
}

function context(row, extra = {}) {
  return {
    owners: extra.owners || ownersFor(row),
    parentOwner: extra.parentOwner || null,
    unreadable: extra.unreadable === true,
    ownerScanComplete: extra.ownerScanComplete !== false,
  };
}

function liveData(extra = {}) {
  return {
    id: Number(TARGET.giniProductId),
    sku: TARGET.sku,
    price: TARGET.confirmedPrice,
    quantity: TARGET.confirmedQuantity,
    category_id: 1,
    subcategory_id: 10,
    ...extra,
  };
}

function reader(data, calls, status = 200) {
  const perform = async (request) => {
    calls.push(request);
    if (request.query || String(request.path || "").includes("search")) {
      throw new Error("search_refused");
    }
    return { status, json: { data } };
  };
  const guarded = createGetOnlyPerform(perform, TARGET.sku);
  return (sku) => readSampleProduct(sku, guarded);
}

function assertClosed(report) {
  assert.equal(report.matched, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.livePrice, null);
  assert.deepEqual(Object.keys(report), [...ALTERNATIVE_LIVE_REPORT_KEYS]);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  assert.equal(JSON.stringify(report).includes("payloadHash"), false);
}

test("the live target stays the selected product and leaves the blocked pilot unchanged", () => {
  assert.equal(alternativeLiveTargetAllowed(), true);
  assert.equal(TARGET.sku, "NJ---138");
  assert.equal(giniSkuKey(TARGET.sku), "nj---138");
  assert.equal(TARGET.productId, "6ac1f5e7d59261fbdd381673");
  assert.equal(TARGET.giniProductId, "577951");
  assert.equal(TARGET.confirmedPrice, 9500);
  assert.equal(TARGET.currentPrice, 10000);
  assert.equal(TARGET.confirmedQuantity, 10);
  assert.equal(TARGET.currentQuantity, 10);
  assert.equal(GINI_COMPLETED_PILOT_UPDATE.sku, TARGET.sku);
  assert.equal(GINI_COMPLETED_PILOT_UPDATE.productId, TARGET.productId);
  assert.equal(GINI_COMPLETED_PILOT_UPDATE.giniProductId, TARGET.giniProductId);
  assert.equal(GINI_COMPLETED_PILOT_UPDATE.body, '{"price":10000}');
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.body, '{"price":381000}');
  assert.equal(EXCLUDED_PRICE_PILOT.sku, "WK101AI---WK1100GR");
  assert.equal(TARGET.sku === EXCLUDED_PRICE_PILOT.sku, false);
  assert.equal(parseAlternativeLiveArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseAlternativeLiveArgs(["--sku=NJ---138", "--product-id=6ac1f5e7d59261fbdd381673", "--gini-product-id=577951"]).error, "");
  assert.equal(parseAlternativeLiveArgs(["--sku=WK101AI---WK1100GR"]).error, "sku_not_allowed");
  assert.equal(parseAlternativeLiveArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseAlternativeLiveArgs(["--live"]).error, "unknown_argument");
});

test("a revalidated price-only product is read once and matches the confirmed live values", async () => {
  const row = classifyMatching();
  assert.equal(row.candidate, "local_price");
  assert.equal(row.confirmFullHash, true);
  assert.equal(row.currentPrice, 10000);
  assert.equal(row.confirmedPrice, 9500);
  assert.equal(row.currentQuantity, 10);
  assert.equal(row.confirmedQuantity, 10);
  const calls = [];
  const report = await verifyAlternativeLiveProduct({
    row,
    ...context(row),
    categories: TREE,
    readProduct: reader(liveData(), calls),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(report.matched, true);
  assert.equal(report.localRevalidated, true);
  assert.equal(report.reason, "");
  assert.equal(report.giniProductRequests, 1);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.confirmedPrice, 9500);
  assert.equal(report.currentPrice, 10000);
  assert.equal(report.livePrice, 9500);
  assert.equal(report.confirmedQuantity, 10);
  assert.equal(report.currentQuantity, 10);
  assert.equal(report.liveQuantity, 10);
  assert.equal(report.liveGiniProductId, "577951");
  assert.equal(report.liveSku, "nj---138");
  assert.equal(report.identityMatched, true);
  assert.equal(report.categoryMatched, true);
  assert.equal(report.priceMatched, true);
  assert.equal(report.quantityMatched, true);
  assert.equal(report.mappingStatus, "configured");
  assert.deepEqual(report.mismatches, []);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
});

test("full-hash, ownership, blocker, and identity failures do not call GINI", async () => {
  const mismatched = classifyAlternativePriceCandidate(inputFor(product(), { hash: "saved-hash-does-not-match" }));
  const duplicate = classifyMatching();
  const unresolved = classifyMatching();
  const protectedRow = classifyAlternativePriceCandidate(inputFor(product(), {
    hash: restoredHash(product()),
    protectedVariantSkuKeys: new Set([giniSkuKey(TARGET.sku)]),
  }));
  const quantity = classifyAlternativePriceCandidate(inputFor(
    product({ stock: 10 }),
    { price: TARGET.currentPrice, quantity: 4, hash: "qty-hash" },
  ));
  const pilot = { ...classifyMatching(), productId: EXCLUDED_PRICE_PILOT.productId, sku: EXCLUDED_PRICE_PILOT.sku, skuKey: giniSkuKey(EXCLUDED_PRICE_PILOT.sku) };
  const cases = [
    [mismatched, context(mismatched), "full_hash_unconfirmed"],
    [duplicate, context(duplicate, { owners: [...ownersFor(duplicate), { id: "6ac1f5e7d59261fbdd381674", vendorId: "vendor-1" }] }), "duplicate_ownership"],
    [unresolved, context(unresolved, { owners: [] }), "unresolved_ownership"],
    [{ ...classifyMatching(), multiColor: true, oneColor: false }, context(classifyMatching()), "multi_color"],
    [protectedRow, context(protectedRow), "protected_variant_parent"],
    [quantity, context(quantity), "not_price_only"],
    [pilot, context(pilot), "blocked_pilot"],
    [classifyMatching(), context(classifyMatching(), { ownerScanComplete: false }), "owner_scan_incomplete"],
    [classifyMatching(), context(classifyMatching(), { parentOwner: { productId: "6ac1f5e7d59261fbdd381699", vendorId: "vendor-1", conflict: false } }), "duplicate_ownership"],
  ];
  for (const [row, ownership, reason] of cases) {
    let reads = 0;
    const report = await verifyAlternativeLiveProduct({
      row,
      ...ownership,
      categories: TREE,
      readProduct: async () => {
        reads += 1;
        return { state: "found" };
      },
    });
    assert.equal(reads, 0, reason);
    assert.equal(report.reason, reason);
    assertClosed(report);
  }
  assert.equal(protectedRow.blockers.includes("variant_parent_protected"), true);
  assert.equal(quantity.candidate, "local_quantity");
  assert.equal(resolveAlternativeLiveSend([]).reason, "confirmation_inconsistent");
  assert.equal(resolveAlternativeLiveSend([
    { productId: TARGET.productId, sku: TARGET.sku, giniProductId: TARGET.giniProductId, payloadHash: "h" },
    { productId: TARGET.productId, sku: TARGET.sku, giniProductId: "1", payloadHash: "h2" },
  ]).reason, "confirmation_inconsistent");
});

test("an invalid saved mapping does not read the product", async () => {
  const row = classifyMatching();
  let reads = 0;
  const report = await verifyAlternativeLiveProduct({
    row,
    ...context(row),
    categories: [{ id: "9", isActive: true, subcategories: [{ id: "10", isActive: true }] }],
    readProduct: async () => {
      reads += 1;
      return { state: "found" };
    },
  });
  assert.equal(reads, 0);
  assert.equal(report.reason, "mapping_blocked");
  assert.equal(report.mappingStatus, "invalid");
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.localRevalidated, true);
  const missingTree = await verifyAlternativeLiveProduct({
    row,
    ...context(row),
    categories: null,
    readProduct: async () => {
      reads += 1;
      return { state: "found" };
    },
  });
  assert.equal(reads, 0);
  assert.equal(missingTree.reason, "category_tree_unavailable");
});

test("live id, sku, category, price, and quantity mismatches are reported", async () => {
  const row = classifyMatching();
  const cases = [
    [liveData({ id: 111 }), ["giniProductId"], false, true],
    [liveData({ sku: "OTHER-1" }), ["sku"], false, true],
    [liveData({ category_id: 2 }), ["category"], true, false],
    [liveData({ subcategory_id: 11 }), ["subcategory"], true, false],
    [liveData({ price: TARGET.currentPrice }), ["price"], true, true],
    [liveData({ quantity: 4 }), ["quantity"], true, true],
  ];
  for (const [data, mismatches, identity, category] of cases) {
    const calls = [];
    const report = await verifyAlternativeLiveProduct({
      row,
      ...context(row),
      categories: TREE,
      readProduct: reader(data, calls),
    });
    assert.equal(calls.length, 1);
    assert.equal(report.matched, false);
    assert.equal(report.reason, "live_mismatch");
    assert.equal(report.updateAuthorization, false);
    assert.deepEqual(report.mismatches, mismatches);
    assert.equal(report.identityMatched, identity);
    assert.equal(report.categoryMatched, category);
    assert.equal(report.giniProductRequests, 1);
  }
});

test("a missing product is one GET and does not search", async () => {
  const row = classifyMatching();
  const calls = [];
  const report = await verifyAlternativeLiveProduct({
    row,
    ...context(row),
    categories: TREE,
    readProduct: reader(null, calls, 404),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, undefined);
  assert.equal(String(calls[0].path).includes("search"), false);
  assert.equal(report.matched, false);
  assert.equal(report.reason, "product_missing");
  assert.deepEqual(report.mismatches, ["product_missing"]);
  assert.equal(report.livePrice, null);
  assert.equal(report.giniProductRequests, 1);
  const guarded = createGetOnlyPerform(async () => ({ status: 200, json: { data: liveData() } }), TARGET.sku);
  await guarded({ method: "GET", path: calls[0].path });
  await assert.rejects(
    guarded({ method: "GET", path: calls[0].path }),
    (error) => error.code === "gini_read_limit",
  );
  await assert.rejects(
    createGetOnlyPerform(async () => ({ status: 200 }), TARGET.sku)({ method: "POST", path: calls[0].path }),
    (error) => error.code === "write_method_refused",
  );
});

test("identity mismatch, missing mapping, failed GET, and the request cap stay closed", async () => {
  const row = classifyMatching();
  const identities = [
    { ...row, productId: "6ac1f5e7d59261fbdd381670" },
    { ...row, giniProductId: "1" },
    { ...row, sku: "OTHER-SKU", skuKey: "other-sku" },
  ];
  for (const changed of identities) {
    let reads = 0;
    const report = await verifyAlternativeLiveProduct({
      row: changed,
      ...context(changed),
      categories: TREE,
      readProduct: async () => {
        reads += 1;
        return { state: "found" };
      },
    });
    assert.equal(reads, 0);
    assert.equal(report.reason, "identity_mismatch");
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.updateAuthorization, false);
  }
  const blankMapping = await verifyAlternativeLiveProduct({
    row: { ...row, categoryId: "", subcategoryId: "" },
    ...context(row),
    categories: TREE,
    readProduct: async () => {
      throw new Error("product_get_refused");
    },
  });
  assert.equal(blankMapping.reason, "confirmation_inconsistent");
  assert.equal(blankMapping.giniProductRequests, 0);
  const inactive = await verifyAlternativeLiveProduct({
    row,
    ...context(row),
    categories: [{ id: "1", isActive: false, subcategories: [{ id: "10", isActive: true }] }],
    readProduct: async () => {
      throw new Error("product_get_refused");
    },
  });
  assert.equal(inactive.reason, "mapping_blocked");
  assert.equal(inactive.mappingStatus, "inactive");
  assert.equal(inactive.localRevalidated, true);
  assert.equal(inactive.giniProductRequests, 0);
  const failures = [
    [401, "live_auth"],
    [403, "live_auth"],
    [429, "live_rate_limited"],
    [500, "live_server_error"],
    [200, "live_uncertain"],
  ];
  for (const [status, reason] of failures) {
    const calls = [];
    const report = await verifyAlternativeLiveProduct({
      row,
      ...context(row),
      categories: TREE,
      readProduct: reader(status === 200 ? [] : liveData(), calls, status),
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].query, undefined);
    assert.equal(report.matched, false);
    assert.equal(report.reason, reason);
    assert.equal(report.giniProductRequests, 1);
    assert.equal(report.livePrice, null);
    assert.equal(report.updateAuthorization, false);
  }
  const open = assessAlternativeLiveLocal(row, context(row, { ownerScanComplete: false }));
  assert.equal(open.ok, false);
  assert.equal(open.report.reason, "owner_scan_incomplete");
  assert.equal(open.report.giniProductRequests, 0);
  const path = callsPath();
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    await assert.rejects(
      createGetOnlyPerform(async () => ({ status: 200, json: { data: liveData() } }), TARGET.sku)({ method, path }),
      (error) => error.code === "write_method_refused",
    );
  }
  assert.equal(GINI_CATEGORY_GET_ATTEMPTS, 4);
  assert.equal(GINI_CATEGORY_PAGE_LIMIT, 50);
  const connection = fs.readFileSync(new URL("./services/giniConnection.js", import.meta.url), "utf8");
  const treeStart = connection.indexOf("export async function fetchGiniCategoryTree");
  const treeEnd = connection.indexOf("async function rememberTest");
  const treeBody = connection.slice(treeStart, treeEnd);
  assert.equal(treeBody.includes("findOneAndUpdate"), false);
  assert.equal(treeBody.includes("rememberTest"), false);
  assert.equal(treeBody.includes("GINI_PRODUCTS_PATH"), false);
});

function callsPath() {
  return `/api/v2.0/third-party/products/${encodeURIComponent(TARGET.sku)}`;
}

test("the live script cannot write, search, or authorize an update", () => {
  const script = fs.readFileSync(new URL("./scripts/giniAlternativePricePilotLive.js", import.meta.url), "utf8");
  const util = fs.readFileSync(new URL("./utils/giniAlternativePricePilotLive.js", import.meta.url), "utf8");
  for (const source of [script, util]) {
    assert.equal(source.includes("updateOne"), false);
    assert.equal(source.includes("updateMany"), false);
    assert.equal(source.includes("deleteOne"), false);
    assert.equal(source.includes("deleteMany"), false);
    assert.equal(source.includes("insertOne"), false);
    assert.equal(source.includes("bulkWrite"), false);
    assert.equal(source.includes("createIndex"), false);
    assert.equal(source.includes("findExistingGiniProduct"), false);
    assert.equal(source.includes("performGiniJsonRequest"), false);
    assert.equal(source.includes("$regex"), false);
    assert.equal(source.includes("GINI_PILOT_ALLOWLIST"), false);
    assert.equal(source.includes("updateEligible"), false);
  }
  assert.equal(script.includes("classifyAlternativePriceCandidate"), true);
  assert.equal(script.includes("readSampleProduct"), true);
  assert.equal(script.includes("createGetOnlyPerform"), true);
  assert.equal(script.includes("fetchGiniCategoryTree"), true);
  assert.equal(script.includes("giniMappingStatus") || util.includes("giniMappingStatus"), true);
  assert.ok(script.indexOf("assessAlternativeLiveLocal(loaded.row") < script.indexOf("await fetchGiniCategoryTree()"));
  assert.ok(script.indexOf("await fetchGiniCategoryTree()") < script.indexOf("readSampleProduct(sku"));
  assert.equal(script.includes("autoIndex: false"), true);
  assert.equal(script.includes("autoCreate: false"), true);
  assert.equal(util.includes("confirmFullHash !== true"), true);
  const local = assessAlternativeLiveLocal(null, { ownerScanComplete: true });
  assert.equal(local.ok, false);
  assert.equal(local.report.updateAuthorization, false);
});
