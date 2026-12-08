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
import { GINI_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import {
  TSF01_LIVE_REPORT_KEYS,
  TSF01_LIVE_TARGET,
  TSF01_WRITE_GATES,
  assessTsf01LiveLocal,
  parseTsf01LiveArgs,
  tsf01TargetAllowed,
  tsf01WriteGatesOff,
  verifyTsf01LiveRead,
} from "./utils/giniTsf01pbeuLive.js";

const TARGET = TSF01_LIVE_TARGET;
const SECRET_DESCRIPTION = "SECRET-DESC-TOKEN";

function eligibility() {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-tsf", { categoryId: "9", subcategoryId: "21" }]]),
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
    variants: extra.variants || [
      {
        color: { en: extra.color || "pearl" },
        images: [{ url: "/uploads/products/tsf.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? TARGET.quantity : extra.stock }],
      },
      ...(extra.secondColor ? [{
        color: { en: "red" },
        images: [{ url: "/uploads/products/tsf-red.webp", isMain: false }],
        sizes: [{ size: "one", stockQuantity: 1 }],
      }] : []),
    ],
  };
}

function commissionRules() {
  return [{ scope: "all", percentage: 25, isActive: true, targetId: "" }];
}

function restoredHash(doc = productFor(), rules = commissionRules()) {
  const plan = buildLocalPreflightPlan({
    product: doc,
    rules,
    eligibility: eligibility(),
    ownerIds: [TARGET.productId],
    mapping: mappingForPreflight({ categoryId: "9", subcategoryId: "21" }),
    protectedVariantSkuKeys: new Set(),
  });
  return giniPayloadHash({
    ...plan.payloadPreview,
    price: TARGET.confirmedPrice,
    quantity: TARGET.quantity,
  });
}

function savedSend(hash, extra = {}) {
  return {
    productId: TARGET.productId,
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    giniProductId: TARGET.giniProductId,
    payloadHash: hash,
    createPayloadHash: extra.createPayloadHash === undefined ? hash : extra.createPayloadHash,
  };
}

function savedCreate(hash, extra = {}) {
  return {
    classification: extra.classification || "CREATED",
    productId: TARGET.productId,
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    giniProductId: TARGET.giniProductId,
    payloadHash: hash,
    giniPrice: extra.giniPrice === undefined ? TARGET.confirmedPrice : extra.giniPrice,
    quantity: extra.quantity === undefined ? TARGET.quantity : extra.quantity,
    imageCount: 1,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  };
}

function readyInput(extra = {}) {
  const doc = extra.product || productFor(extra);
  const hash = extra.hash === undefined ? restoredHash(doc, extra.rules || commissionRules()) : extra.hash;
  return {
    gatesOff: extra.gatesOff !== false,
    ownerScanComplete: extra.ownerScanComplete !== false,
    readLimited: extra.readLimited === true,
    product: Object.prototype.hasOwnProperty.call(extra, "product") ? extra.product : doc,
    send: extra.send || savedSend(hash, extra),
    creates: extra.creates || [savedCreate(hash, extra)],
    audits: extra.audits || [],
    rules: extra.rules || commissionRules(),
    eligibility: extra.eligibility || eligibility(),
    owners: extra.owners || [{ id: TARGET.productId, itemCode: doc.itemCode, vendorId: "vendor-1" }],
    parentOwner: extra.parentOwner || null,
    unreadable: extra.unreadable === true,
    protectedVariantSkuKeys: extra.protectedVariantSkuKeys || new Set(),
    openAudits: extra.openAudits || 0,
    openJobs: extra.openJobs || 0,
    openLocks: extra.openLocks || 0,
    imageHolds: extra.imageHolds || 0,
  };
}

function liveData(extra = {}) {
  return {
    id: extra.id === undefined ? TARGET.giniProductId : extra.id,
    sku: extra.sku === undefined ? TARGET.sku : extra.sku,
    price: extra.price === undefined ? TARGET.confirmedPrice : extra.price,
    quantity: extra.quantity === undefined ? TARGET.quantity : extra.quantity,
    category_id: extra.categoryId === undefined ? "9" : extra.categoryId,
    subcategory_id: extra.subcategoryId === undefined ? "21" : extra.subcategoryId,
  };
}

function readerFor(payload, capture = null) {
  let calls = 0;
  const readProduct = (sku) => readSampleProduct(sku, createGetOnlyPerform(async (request) => {
    calls += 1;
    if (capture) capture.requests.push(request);
    return { status: 200, json: { data: payload } };
  }, sku));
  return { readProduct, get calls() { return calls; } };
}

function assertSafeReport(report) {
  assert.deepEqual(Object.keys(report), [...TSF01_LIVE_REPORT_KEYS]);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.updateAuthorization, false);
  const json = JSON.stringify(report);
  assert.equal(json.includes(SECRET_DESCRIPTION), false);
  assert.equal(json.includes("payloadHash"), false);
  assert.equal(json.includes("signature"), false);
  assert.equal(json.includes("token"), false);
  assert.equal(/[a-f0-9]{64}/i.test(json), false);
}

test("TSF01PBEU is the only allowlist SKU and still authorizes nothing from this verifier", () => {
  assert.equal(tsf01TargetAllowed(), true);
  assert.equal(TSF01_WRITE_GATES.length, 16);
  assert.equal(TARGET.sku, "TSF01PBEU");
  assert.equal(TARGET.productId, "6ad7963ddd26f959d462f8bd");
  assert.equal(TARGET.giniProductId, "599058");
  assert.equal(TARGET.confirmedPrice, 303250);
  assert.equal(TARGET.plannedPrice, 381000);
  assert.equal(TARGET.quantity, 10);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.productId, TARGET.productId);
  assert.equal(GINI_PILOT_UPDATE.body, '{"price":381000}');
  assert.equal(parseTsf01LiveArgs(["--confirm-production"]).error, "");
  assert.equal(parseTsf01LiveArgs(["--confirm-production", "--sku=TSF01PBEU", `--product-id=${TARGET.productId}`, `--gini-product-id=${TARGET.giniProductId}`]).error, "");
  assert.equal(parseTsf01LiveArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseTsf01LiveArgs(["--sku=NJ---138"]).error, "sku_not_allowed");
  assert.equal(parseTsf01LiveArgs(["--sku=GCP511"]).error, "sku_not_allowed");
  assert.equal(parseTsf01LiveArgs(["--sku=1035-BLUE"]).error, "sku_not_allowed");
  assert.equal(parseTsf01LiveArgs(["--sku=WK101AI---WK1100GR"]).error, "sku_not_allowed");
  assert.equal(parseTsf01LiveArgs(["--sku=KLF03PGEU"]).error, "sku_not_allowed");
  assert.equal(parseTsf01LiveArgs(["--product-id=6ac1f5e7d59261fbdd381673"]).error, "product_not_allowed");
  assert.equal(parseTsf01LiveArgs(["--gini-product-id=577951"]).error, "gini_product_not_allowed");
  assert.equal(parseTsf01LiveArgs(["--force"]).error, "unknown_argument");
  assert.equal(tsf01WriteGatesOff({ GINI_UPDATE_WRITES_ENABLED: "true" }), false);
  assert.equal(tsf01WriteGatesOff({}), true);
});

test("a matching live product is read once and authorizes nothing", async () => {
  const local = assessTsf01LiveLocal(readyInput());
  assert.equal(local.ok, true);
  assert.equal(local.report.giniProductRequests, 0);
  assert.equal(local.report.liveIdentity, "pending");
  assert.equal(local.report.confirmFullHash, true);
  assert.equal(local.report.chainAccepted, true);
  assert.equal(local.report.ownershipUnique, true);
  assert.equal(local.report.plannedPrice, 381000);
  assert.equal(local.report.quantity, 10);
  const capture = { requests: [] };
  const transport = readerFor(liveData(), capture);
  const report = await verifyTsf01LiveRead(local, transport.readProduct);
  assertSafeReport(report);
  assert.equal(transport.calls, 1);
  assert.equal(capture.requests.length, 1);
  assert.equal(capture.requests[0].method, "GET");
  assert.equal(report.giniProductRequests, 1);
  assert.equal(report.liveVerified, true);
  assert.equal(report.liveIdentity, "verified");
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.identityMatched, true);
  assert.equal(report.categoryMatched, true);
  assert.equal(report.priceMatched, true);
  assert.equal(report.quantityMatched, true);
  assert.equal(report.livePrice, 303250);
  assert.equal(report.liveQuantity, 10);
  assert.equal(report.savedCategoryId, "9");
  assert.equal(report.savedSubcategoryId, "21");
  assert.equal(report.liveCategoryId, "9");
  assert.equal(report.liveSubcategoryId, "21");
  assert.deepEqual(report.reasonCodes, []);
});

test("a blank create hash still confirms the full hash before the GET", async () => {
  const local = assessTsf01LiveLocal(readyInput({ createPayloadHash: "" }));
  assert.equal(local.ok, true);
  assert.equal(local.report.confirmFullHash, true);
  const transport = readerFor(liveData());
  const report = await verifyTsf01LiveRead(local, transport.readProduct);
  assert.equal(report.liveVerified, true);
  assert.equal(transport.calls, 1);
});

test("local failures perform zero GINI reads", async () => {
  const transport = readerFor(liveData());
  const cases = [
    [{ gatesOff: false }, "gates_enabled"],
    [{ ownerScanComplete: false }, "owner_scan_incomplete"],
    [{ readLimited: true }, "read_incomplete"],
    [{ product: null }, "product_missing"],
    [{ product: productFor({ itemCode: "OTHER-SKU" }) }, "identity_mismatch"],
    [{ owners: [{ id: "other-owner", vendorId: "vendor-2" }, { id: TARGET.productId, vendorId: "vendor-1" }] }, "duplicate_ownership"],
    [{ parentOwner: { productId: "6aae476f023c0be610d483b8", conflict: false } }, "parent_owner_conflict"],
    [{ product: productFor({ secondColor: true }) }, "multi_color"],
    [{ eligibility: { ...eligibility(), taxonomyByCollection: new Map() } }, "missing_mapping"],
    [{ product: productFor({ price: 1000 }) }, "price_mismatch"],
    [{ product: productFor({ stock: 0 }) }, "quantity_mismatch"],
    [{ hash: "different-restored-hash" }, "full_hash_unconfirmed"],
    [{ creates: [savedCreate("other-create-hash"), savedCreate(restoredHash(), { classification: "ALREADY_EXISTS" })] }, "confirmation_inconsistent"],
    [{ openAudits: 1 }, "unresolved_audit_or_job"],
    [{ openJobs: 1 }, "unresolved_audit_or_job"],
    [{ openLocks: 1 }, "unresolved_audit_or_job"],
    [{ imageHolds: 1 }, "unresolved_audit_or_job"],
    [{ protectedVariantSkuKeys: new Set([giniSkuKey(TARGET.sku)]) }, "protected_variant"],
  ];
  for (const [extra, reason] of cases) {
    const local = assessTsf01LiveLocal(readyInput(extra));
    assert.equal(local.ok, false, reason);
    assert.equal(local.report.reason, reason);
    const report = await verifyTsf01LiveRead(local, transport.readProduct);
    assertSafeReport(report);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.liveVerified, false);
    assert.equal(report.liveIdentity, "pending");
    assert.equal(report.updateAuthorization, false);
    assert.deepEqual(report.reasonCodes, [reason]);
  }
  assert.equal(transport.calls, 0);
});

test("a blank origin with a mismatched create hash performs zero GETs", async () => {
  const hash = restoredHash();
  const local = assessTsf01LiveLocal(readyInput({
    hash,
    createPayloadHash: "",
    creates: [savedCreate("different-create-hash")],
  }));
  assert.equal(local.ok, false);
  assert.equal(local.report.reason, "audit_chain_broken");
  const transport = readerFor(liveData());
  const report = await verifyTsf01LiveRead(local, transport.readProduct);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(transport.calls, 0);
});

test("live identity, category, price, and quantity mismatches are reported", async () => {
  const local = assessTsf01LiveLocal(readyInput());
  const mismatches = [
    [{ id: "1" }, "identity_mismatch"],
    [{ sku: "OTHER" }, "identity_mismatch"],
    [{ categoryId: "99" }, "pilot_live_category_mismatch"],
    [{ subcategoryId: "99" }, "pilot_live_subcategory_mismatch"],
    [{ price: TARGET.plannedPrice }, "live_price_mismatch"],
    [{ quantity: 9 }, "live_quantity_mismatch"],
  ];
  for (const [extra, reason] of mismatches) {
    const transport = readerFor(liveData(extra));
    const report = await verifyTsf01LiveRead(local, transport.readProduct);
    assertSafeReport(report);
    assert.equal(transport.calls, 1);
    assert.equal(report.giniProductRequests, 1);
    assert.equal(report.liveVerified, false);
    assert.equal(report.liveIdentity, "rejected");
    assert.equal(report.updateAuthorization, false);
    assert.equal(report.reason, reason);
    assert.deepEqual(report.reasonCodes, [reason]);
    assert.equal(report.confirmFullHash, true);
  }
});

test("a failed GET is not retried and no write method is accepted", async () => {
  const local = assessTsf01LiveLocal(readyInput());
  let calls = 0;
  const readProduct = (sku) => readSampleProduct(sku, createGetOnlyPerform(async () => {
    calls += 1;
    return { status: 503, json: {} };
  }, sku));
  const report = await verifyTsf01LiveRead(local, readProduct);
  assert.equal(calls, 1);
  assert.equal(report.giniProductRequests, 1);
  assert.equal(report.liveVerified, false);
  assert.equal(report.reason, "live_server_error");
  assert.equal(report.liveIdentity, "rejected");
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "PUT", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "POST", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "DELETE", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
  const limited = createGetOnlyPerform(async () => ({ status: 200, json: { data: liveData() } }), TARGET.sku);
  const first = await verifyTsf01LiveRead(local, (sku) => readSampleProduct(sku, limited));
  assert.equal(first.liveVerified, true);
  const second = await readSampleProduct(TARGET.sku, limited);
  assert.equal(second.state, "gini_read_limit");
});

test("the verifier issues zero database writes and keeps NJ---138 off the allowlist", () => {
  const root = new URL("./", import.meta.url);
  const utilSource = fs.readFileSync(new URL("./utils/giniTsf01pbeuLive.js", root), "utf8");
  const scriptSource = fs.readFileSync(new URL("./scripts/giniTsf01pbeuLive.js", root), "utf8");
  const contract = fs.readFileSync(new URL("./utils/giniProductUpdateContract.js", root), "utf8");
  const routes = fs.readFileSync(new URL("./routes/giniConnection.js", root), "utf8");
  const syncAll = fs.readFileSync(new URL("./services/giniSyncAll.js", root), "utf8");
  const updater = fs.readFileSync(new URL("./services/giniProductUpdate.js", root), "utf8");
  const writeCall = /\.(updateOne|updateMany|findOneAndUpdate|findOneAndDelete|deleteOne|deleteMany|insertMany|bulkWrite|replaceOne|create)\s*\(/;
  assert.equal(writeCall.test(utilSource), false);
  assert.equal(writeCall.test(scriptSource), false);
  assert.equal(scriptSource.includes("createGetOnlyPerform"), true);
  assert.equal(scriptSource.includes("performGiniRequest"), true);
  assert.equal(scriptSource.indexOf("if (!local.ok") < scriptSource.indexOf("performGiniRequest"), true);
  assert.equal(scriptSource.includes('"PUT"'), false);
  assert.equal(scriptSource.includes('"POST"'), false);
  assert.equal(scriptSource.includes('"DELETE"'), false);
  assert.equal(scriptSource.includes("startGiniChangedSync"), false);
  assert.equal(scriptSource.includes("GiniChangedPreviewSnapshot"), false);
  assert.equal(contract.includes("TSF01PBEU"), true);
  assert.match(contract, /sku: "NJ---138"/);
  assert.match(contract, /sku: "TSF01PBEU"/);
  assert.equal(routes.includes("TSF01PBEU"), false);
  assert.equal(syncAll.includes("TSF01PBEU"), false);
  assert.equal(updater.includes("TSF01PBEU"), false);
});
