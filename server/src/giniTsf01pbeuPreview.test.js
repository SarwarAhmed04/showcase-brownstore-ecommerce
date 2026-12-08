import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import { buildLocalPreflightPlan, mappingForPreflight } from "./utils/giniChangedUpdatePreflight.js";
import { createGetOnlyPerform } from "./scripts/giniSingleSkuVerification.js";
import { readSampleProduct } from "./utils/giniChangedUpdateLiveSample.js";
import { GINI_CATEGORIES_PATH } from "./utils/giniSigner.js";
import { GINI_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import {
  TSF01_PREVIEW_REPORT_KEYS,
  TSF01_PREVIEW_TARGET,
  assessTsf01PreviewLocal,
  createTsf01CategoryReader,
  parseTsf01PreviewArgs,
  tsf01PreviewTargetAllowed,
  verifyTsf01Preview,
} from "./utils/giniTsf01pbeuPreview.js";
import { tsf01WriteGatesOff } from "./utils/giniTsf01pbeuLive.js";

const TARGET = TSF01_PREVIEW_TARGET;
const SECRET_DESCRIPTION = "SECRET-DESC-TOKEN";

function eligibility(categoryId = TARGET.categoryId, subcategoryId = TARGET.subcategoryId) {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-tsf", { categoryId, subcategoryId }]]),
  };
}

function productFor(extra = {}) {
  return {
    _id: extra._id || TARGET.productId,
    ibsherId: "ibs-tsf01",
    itemCode: extra.itemCode || TARGET.sku,
    name: { en: "Reviewed Product", ar: "منتج", ku: "بەرهەم" },
    description: { en: "English description.", ar: SECRET_DESCRIPTION, ku: "وەسف" },
    price: extra.price === undefined ? 304800 : extra.price,
    discountPrice: 0,
    brand: { _id: "brand-tsf", name: "TSF" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-tsf", name: { en: "TSF" } },
    createdBy: { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: [{
      color: { en: "pearl" },
      images: [{ url: "/uploads/products/tsf.webp", isMain: true }],
      sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? TARGET.quantity : extra.stock }],
    }],
  };
}

function commissionRules() {
  return [{ scope: "all", percentage: 25, isActive: true, targetId: "" }];
}

function restoredHash(doc = productFor(), rules = commissionRules(), context = eligibility()) {
  const saved = context.taxonomyByCollection.get("col-tsf");
  const plan = buildLocalPreflightPlan({
    product: doc,
    rules,
    eligibility: context,
    ownerIds: [TARGET.productId],
    mapping: mappingForPreflight({ categoryId: saved.categoryId, subcategoryId: saved.subcategoryId }),
    protectedVariantSkuKeys: new Set(),
  });
  return giniPayloadHash({
    ...plan.payloadPreview,
    price: TARGET.confirmedPrice,
    quantity: TARGET.quantity,
  });
}

function savedSend(hash) {
  return {
    productId: TARGET.productId,
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    giniProductId: TARGET.giniProductId,
    payloadHash: hash,
    createPayloadHash: hash,
  };
}

function savedCreate(hash) {
  return {
    classification: "CREATED",
    productId: TARGET.productId,
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    giniProductId: TARGET.giniProductId,
    payloadHash: hash,
    giniPrice: TARGET.confirmedPrice,
    quantity: TARGET.quantity,
    imageCount: 1,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  };
}

function readyInput(extra = {}) {
  const context = extra.eligibility || eligibility();
  const doc = Object.prototype.hasOwnProperty.call(extra, "product") ? extra.product : productFor(extra);
  const hash = extra.hash === undefined ? restoredHash(doc || productFor(), extra.rules || commissionRules(), context) : extra.hash;
  return {
    gatesOff: extra.gatesOff !== false,
    ownerScanComplete: extra.ownerScanComplete !== false,
    product: doc,
    send: extra.send || savedSend(hash),
    creates: extra.creates || [savedCreate(hash)],
    audits: [],
    rules: extra.rules || commissionRules(),
    eligibility: context,
    owners: extra.owners || [{ id: TARGET.productId, itemCode: doc?.itemCode || TARGET.sku, vendorId: "vendor-1" }],
    parentOwner: null,
    protectedVariantSkuKeys: new Set(),
    openAudits: extra.openAudits || 0,
    openJobs: extra.openJobs || 0,
    openLocks: extra.openLocks || 0,
  };
}

function liveData(extra = {}) {
  return {
    id: extra.id === undefined ? TARGET.giniProductId : extra.id,
    sku: extra.sku === undefined ? TARGET.sku : extra.sku,
    price: extra.price === undefined ? TARGET.confirmedPrice : extra.price,
    quantity: extra.quantity === undefined ? TARGET.quantity : extra.quantity,
    category_id: extra.categoryId === undefined ? TARGET.categoryId : extra.categoryId,
    subcategory_id: extra.subcategoryId === undefined ? TARGET.subcategoryId : extra.subcategoryId,
  };
}

function treePayload() {
  return {
    data: [{
      id: TARGET.categoryId,
      name: "Beauty",
      is_active: 1,
      subcategories: [{ id: TARGET.subcategoryId, name: "Skin", is_active: 1 }],
    }],
  };
}

function readersFor({ payload = liveData(), tree = treePayload(), productStatus = 200, categoryStatus = 200, productCalls, categoryCalls } = {}) {
  const readProduct = (sku) => readSampleProduct(sku, createGetOnlyPerform(async (request) => {
    if (productCalls) productCalls.push(request);
    return { status: productStatus, json: { data: payload } };
  }, sku));
  const readCategoryTree = createTsf01CategoryReader(async (request) => {
    if (categoryCalls) categoryCalls.push(request);
    return { status: categoryStatus, json: tree };
  });
  return { readProduct, readCategoryTree };
}

function assertSafe(report) {
  assert.deepEqual(Object.keys(report), [...TSF01_PREVIEW_REPORT_KEYS]);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.previewCreated, false);
  assert.equal(report.sendAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  const json = JSON.stringify(report);
  assert.equal(json.includes(SECRET_DESCRIPTION), false);
  assert.equal(json.includes("payloadHash"), false);
  assert.equal(json.includes("signature"), false);
  assert.equal(/[a-f0-9]{64}/i.test(json), false);
}

test("TSF01PBEU preview matches the allowlist and still refuses other SKUs", () => {
  assert.equal(tsf01PreviewTargetAllowed(), true);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.body, '{"price":381000}');
  assert.equal(TARGET.categoryId, "9");
  assert.equal(TARGET.subcategoryId, "21");
  assert.equal(parseTsf01PreviewArgs(["--confirm-production"]).error, "");
  assert.equal(parseTsf01PreviewArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseTsf01PreviewArgs(["--sku=NJ---138"]).error, "sku_not_allowed");
  assert.equal(parseTsf01PreviewArgs(["--sku=GCP511"]).error, "sku_not_allowed");
  assert.equal(parseTsf01PreviewArgs(["--sku=1035-BLUE"]).error, "sku_not_allowed");
  assert.equal(parseTsf01PreviewArgs(["--sku=WK101AI---WK1100GR"]).error, "sku_not_allowed");
  assert.equal(parseTsf01PreviewArgs(["--sku=OTHER"]).error, "sku_not_allowed");
  assert.equal(parseTsf01PreviewArgs(["--product-id=6ac1f5e7d59261fbdd381673"]).error, "product_not_allowed");
  assert.equal(tsf01WriteGatesOff({ GINI_UPDATE_WRITES_ENABLED: "true" }), false);
});

test("a matching product and category tree pass once and authorize nothing", async () => {
  const local = assessTsf01PreviewLocal(readyInput());
  assert.equal(local.ok, true);
  assert.equal(local.report.confirmFullHash, true);
  assert.equal(local.report.historicalChainVerified, true);
  assert.equal(local.report.previewPassed, false);
  assert.equal(local.report.giniProductRequests, 0);
  const productCalls = [];
  const categoryCalls = [];
  const readers = readersFor({ productCalls, categoryCalls });
  const report = await verifyTsf01Preview(local, readers);
  assertSafe(report);
  assert.equal(productCalls.length, 1);
  assert.equal(productCalls[0].method, "GET");
  assert.equal(categoryCalls.length, 1);
  assert.equal(categoryCalls[0].method, "GET");
  assert.equal(categoryCalls[0].path, GINI_CATEGORIES_PATH);
  assert.equal(report.giniProductRequests, 1);
  assert.equal(report.giniCategoryRequests, 1);
  assert.equal(report.previewPassed, true);
  assert.equal(report.identityMatched, true);
  assert.equal(report.categoryMatched, true);
  assert.equal(report.priceMatched, true);
  assert.equal(report.quantityMatched, true);
  assert.equal(report.priceOnly, true);
  assert.equal(report.livePrice, 303250);
  assert.equal(report.plannedPrice, 381000);
  assert.equal(report.quantity, 10);
  assert.equal(report.savedCategoryId, "9");
  assert.equal(report.savedSubcategoryId, "21");
  assert.deepEqual(report.reasonCodes, []);
  const second = await readers.readCategoryTree();
  assert.equal(second.reason, "retry_refused");
  assert.equal(categoryCalls.length, 1);
});

test("duplicate ownership, a hash failure, a wrong price, and active gates perform zero GINI reads", async () => {
  const cases = [
    [readyInput({ owners: [{ id: "other-owner", vendorId: "vendor-2" }, { id: TARGET.productId, vendorId: "vendor-1" }] }), "duplicate_ownership"],
    [readyInput({ hash: "different-restored-hash" }), "full_hash_unconfirmed"],
    [readyInput({ product: productFor({ price: 1000 }) }), "price_mismatch"],
    [readyInput({ gatesOff: false }), "gates_enabled"],
    [readyInput({ eligibility: eligibility("1", "10") }), "saved_category_mismatch"],
  ];
  for (const [input, reason] of cases) {
    const local = assessTsf01PreviewLocal(input);
    assert.equal(local.ok, false, reason);
    assert.equal(local.report.reason, reason);
    const productCalls = [];
    const categoryCalls = [];
    const report = await verifyTsf01Preview(local, readersFor({ productCalls, categoryCalls }));
    assertSafe(report);
    assert.equal(report.previewPassed, false);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.giniCategoryRequests, 0);
    assert.deepEqual(report.reasonCodes, [reason]);
    assert.equal(productCalls.length, 0);
    assert.equal(categoryCalls.length, 0);
  }
});

test("a live category or quantity mismatch stops before the category tree", async () => {
  const local = assessTsf01PreviewLocal(readyInput());
  for (const [extra, reason] of [
    [{ categoryId: "99" }, "pilot_live_category_mismatch"],
    [{ quantity: 9 }, "live_quantity_mismatch"],
    [{ price: TARGET.plannedPrice }, "live_price_mismatch"],
  ]) {
    const productCalls = [];
    const categoryCalls = [];
    const report = await verifyTsf01Preview(local, readersFor({
      payload: liveData(extra),
      productCalls,
      categoryCalls,
    }));
    assertSafe(report);
    assert.equal(report.previewPassed, false);
    assert.equal(report.reason, reason);
    assert.equal(report.giniProductRequests, 1);
    assert.equal(report.giniCategoryRequests, 0);
    assert.equal(productCalls.length, 1);
    assert.equal(categoryCalls.length, 0);
  }
});

test("a failed product or category GET is not retried", async () => {
  const local = assessTsf01PreviewLocal(readyInput());
  const productCalls = [];
  const categoryCalls = [];
  const productFailure = await verifyTsf01Preview(local, readersFor({
    productStatus: 503,
    productCalls,
    categoryCalls,
  }));
  assert.equal(productFailure.reason, "live_server_error");
  assert.equal(productFailure.giniProductRequests, 1);
  assert.equal(productFailure.giniCategoryRequests, 0);
  assert.equal(productCalls.length, 1);
  assert.equal(categoryCalls.length, 0);
  const treeCalls = [];
  const treeFailure = await verifyTsf01Preview(local, readersFor({
    categoryStatus: 503,
    categoryCalls: treeCalls,
  }));
  assert.equal(treeFailure.reason, "live_server_error");
  assert.equal(treeFailure.previewPassed, false);
  assert.equal(treeFailure.giniProductRequests, 1);
  assert.equal(treeFailure.giniCategoryRequests, 1);
  assert.equal(treeCalls.length, 1);
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "PUT", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "POST", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "PATCH", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "DELETE", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
});

test("the preview creates no snapshot and keeps NJ---138 off the allowlist", () => {
  const root = new URL("./", import.meta.url);
  const utilSource = fs.readFileSync(new URL("./utils/giniTsf01pbeuPreview.js", root), "utf8");
  const scriptSource = fs.readFileSync(new URL("./scripts/giniTsf01pbeuPreview.js", root), "utf8");
  const contract = fs.readFileSync(new URL("./utils/giniProductUpdateContract.js", root), "utf8");
  const routes = fs.readFileSync(new URL("./routes/giniConnection.js", root), "utf8");
  const writeCall = /\.(updateOne|updateMany|findOneAndUpdate|findOneAndDelete|deleteOne|deleteMany|insertMany|bulkWrite|replaceOne|create)\s*\(/;
  assert.equal(writeCall.test(utilSource), false);
  assert.equal(writeCall.test(scriptSource), false);
  assert.equal(scriptSource.includes("GiniChangedPreviewSnapshot"), false);
  assert.equal(scriptSource.includes("startGiniSingleSkuChangedPreview"), false);
  assert.equal(scriptSource.includes("startGiniChangedSync"), false);
  assert.equal(scriptSource.includes("fetchGiniCategoryTree"), false);
  assert.equal(scriptSource.includes("createGetOnlyPerform"), true);
  assert.equal(scriptSource.includes("createTsf01CategoryReader"), true);
  assert.equal(scriptSource.indexOf("if (!local.ok") < scriptSource.indexOf("performGiniRequest"), true);
  assert.equal(scriptSource.includes('"PUT"'), false);
  assert.equal(scriptSource.includes('"POST"'), false);
  assert.equal(scriptSource.includes('"PATCH"'), false);
  assert.equal(scriptSource.includes('"DELETE"'), false);
  assert.equal(contract.includes("TSF01PBEU"), true);
  assert.match(contract, /sku: "NJ---138"/);
  assert.match(contract, /body: '\{\"price\":381000\}'/);
  assert.equal(routes.includes("giniTsf01pbeuPreview"), false);
});
