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
import { GINI_PILOT_ALLOWLIST, GINI_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import {
  TSF01_CONFIRMATION_REPORT_KEYS,
  TSF01_CONFIRMATION_TARGET,
  assessTsf01Confirmation,
  parseTsf01ConfirmationArgs,
  tsf01ConfirmationAllowed,
  verifyTsf01ConfirmationRead,
} from "./utils/giniTsf01pbeuConfirmation.js";

const TARGET = TSF01_CONFIRMATION_TARGET;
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
        color: { en: "pearl" },
        images: [{ url: "/uploads/products/tsf.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? TARGET.quantity : extra.stock }],
      },
    ],
  };
}

function commissionRules() {
  return [{ scope: "all", percentage: 25, isActive: true, targetId: "" }];
}

function hashes(doc = productFor(), rules = commissionRules()) {
  const plan = buildLocalPreflightPlan({
    product: doc,
    rules,
    eligibility: eligibility(),
    ownerIds: [TARGET.productId],
    mapping: mappingForPreflight({ categoryId: "9", subcategoryId: "21" }),
    protectedVariantSkuKeys: new Set(),
  });
  const current = giniPayloadHash(plan.payloadPreview);
  const previous = giniPayloadHash({
    ...plan.payloadPreview,
    price: TARGET.previousPrice,
    quantity: TARGET.quantity,
  });
  return { current, previous };
}

function savedSend(pair, extra = {}) {
  return {
    productId: TARGET.productId,
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    giniProductId: TARGET.giniProductId,
    payloadHash: extra.payloadHash === undefined ? pair.current : extra.payloadHash,
    createPayloadHash: extra.createPayloadHash === undefined ? pair.previous : extra.createPayloadHash,
  };
}

function savedCreate(pair, extra = {}) {
  return {
    classification: extra.classification || "CREATED",
    productId: TARGET.productId,
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    giniProductId: TARGET.giniProductId,
    payloadHash: extra.payloadHash === undefined ? pair.previous : extra.payloadHash,
    giniPrice: extra.giniPrice === undefined ? TARGET.previousPrice : extra.giniPrice,
    quantity: extra.quantity === undefined ? TARGET.quantity : extra.quantity,
    imageCount: 1,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  };
}

function savedAudit(pair, extra = {}) {
  return {
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    giniProductId: TARGET.giniProductId,
    kind: extra.kind === undefined ? "json_put" : extra.kind,
    method: extra.method === undefined ? "PUT" : extra.method,
    status: extra.status === undefined ? "updated" : extra.status,
    requestSent: extra.requestSent !== false,
    httpStatus: extra.httpStatus === undefined ? 200 : extra.httpStatus,
    responseGiniProductId: extra.responseGiniProductId === undefined ? TARGET.giniProductId : extra.responseGiniProductId,
    responseSku: extra.responseSku === undefined ? TARGET.sku : extra.responseSku,
    errorCode: extra.errorCode || "",
    confirmsPayloadHash: extra.confirmsPayloadHash !== false,
    previousPayloadHash: extra.previousPayloadHash === undefined ? pair.previous : extra.previousPayloadHash,
    nextPayloadHash: extra.nextPayloadHash === undefined ? pair.current : extra.nextPayloadHash,
    changes: extra.changes || [{ field: "price", old: TARGET.previousPrice, new: TARGET.confirmedPrice }],
    body: extra.body === undefined ? { price: TARGET.confirmedPrice } : extra.body,
    createdAt: new Date("2026-12-08T12:00:00.000Z"),
  };
}

function savedJob(extra = {}) {
  return {
    sku: TARGET.sku,
    skuKey: giniSkuKey(TARGET.sku),
    productId: TARGET.productId,
    giniProductId: TARGET.giniProductId,
    status: extra.status === undefined ? "completed" : extra.status,
    requestSent: extra.requestSent !== false,
    sentToGini: extra.sentToGini === undefined ? 1 : extra.sentToGini,
    httpStatus: extra.httpStatus === undefined ? 200 : extra.httpStatus,
    errorCode: extra.errorCode || "",
  };
}

function readyInput(extra = {}) {
  const doc = extra.product || productFor(extra);
  const pair = extra.pair || hashes(doc, extra.rules || commissionRules());
  return {
    gatesOff: extra.gatesOff !== false,
    env: extra.env || {},
    ownerScanComplete: extra.ownerScanComplete !== false,
    readLimited: extra.readLimited === true,
    product: Object.prototype.hasOwnProperty.call(extra, "product") ? extra.product : doc,
    sends: extra.sends || [savedSend(pair, extra)],
    creates: extra.creates || [savedCreate(pair, extra)],
    audits: extra.audits || [savedAudit(pair, extra)],
    jobs: extra.jobs || [savedJob(extra)],
    rules: extra.rules || commissionRules(),
    eligibility: extra.eligibility || eligibility(),
    owners: extra.owners || [{ id: TARGET.productId, itemCode: doc.itemCode, vendorId: "vendor-1" }],
    parentOwner: extra.parentOwner || null,
    unreadable: extra.unreadable === true,
    protectedVariantSkuKeys: extra.protectedVariantSkuKeys || new Set(),
    openAudits: extra.openAudits || 0,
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

function readerFor(payload) {
  let calls = 0;
  const readProduct = (sku) => readSampleProduct(sku, createGetOnlyPerform(async () => {
    calls += 1;
    return { status: 200, json: { data: payload } };
  }, sku));
  return { readProduct, get calls() { return calls; } };
}

function assertSafeReport(report, pair) {
  assert.deepEqual(Object.keys(report), [...TSF01_CONFIRMATION_REPORT_KEYS]);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  const json = JSON.stringify(report);
  assert.equal(json.includes(SECRET_DESCRIPTION), false);
  assert.equal(json.includes("payloadHash"), false);
  assert.equal(json.includes(pair.current), false);
  assert.equal(json.includes(pair.previous), false);
  assert.equal(/[a-f0-9]{64}/i.test(json), false);
}

test("the completed TSF01PBEU confirmation stays on the existing allowlist and authorizes nothing", () => {
  assert.equal(tsf01ConfirmationAllowed(), true);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.confirmedPrice, 303250);
  assert.equal(GINI_PILOT_UPDATE.plannedPrice, 381000);
  assert.equal(GINI_PILOT_UPDATE.body, '{"price":381000}');
  assert.equal(TARGET.confirmedPrice, 381000);
  assert.equal(TARGET.previousPrice, 303250);
  assert.equal(parseTsf01ConfirmationArgs(["--confirm-production"]).error, "");
  assert.equal(parseTsf01ConfirmationArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseTsf01ConfirmationArgs(["--sku=NJ---138"]).error, "sku_not_allowed");
  assert.equal(parseTsf01ConfirmationArgs(["--sku=GCP511"]).error, "sku_not_allowed");
  assert.equal(parseTsf01ConfirmationArgs(["--sku=1035-BLUE"]).error, "sku_not_allowed");
  assert.equal(parseTsf01ConfirmationArgs(["--sku=WK101AI---WK1100GR"]).error, "sku_not_allowed");
  assert.equal(parseTsf01ConfirmationArgs([]).confirmProduction, false);
});

test("one completed price update and one live GET confirm TSF01PBEU", async () => {
  const input = readyInput();
  const pair = hashes();
  const local = assessTsf01Confirmation(input);
  assert.equal(local.ok, true);
  assert.equal(local.report.confirmationComplete, false);
  assert.equal(local.report.giniProductRequests, 0);
  assert.equal(local.report.sendCount, 1);
  assert.equal(local.report.auditStatus, "updated");
  assert.equal(local.report.jobStatus, "completed");
  assert.equal(local.report.savedConfirmationPresent, true);
  assert.equal(local.report.currentHashMatchesSavedConfirmation, true);
  assert.equal(local.report.confirmedPrice, 381000);
  assert.equal(local.report.confirmedQuantity, 10);
  const transport = readerFor(liveData());
  const report = await verifyTsf01ConfirmationRead(local, transport.readProduct);
  assertSafeReport(report, pair);
  assert.equal(transport.calls, 1);
  assert.equal(report.giniProductRequests, 1);
  assert.equal(report.confirmationComplete, true);
  assert.equal(report.identityMatched, true);
  assert.equal(report.categoryMatched, true);
  assert.deepEqual(report.reasonCodes, []);
  assert.equal(report.writesIssued, 0);
});

test("local failures do not call GINI", async () => {
  const cases = [
    [{ gatesOff: false }, "gates_enabled"],
    [{ env: { GINI_UPDATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_UPDATE_WRITES: "true" } }, "gates_enabled"],
    [{ product: null }, "product_missing"],
    [{ product: productFor({ itemCode: "OTHER-SKU" }) }, "identity_mismatch"],
    [{ sends: [] }, "confirmation_inconsistent"],
    [{ creates: [] }, "confirmation_inconsistent"],
    [{ audits: [] }, "update_request_missing"],
    [{ readLimited: true }, "read_incomplete"],
    [{ ownerScanComplete: false }, "owner_scan_incomplete"],
    [{ openAudits: 1 }, "unresolved_work"],
    [{ openLocks: 1 }, "unresolved_work"],
    [{ imageHolds: 1 }, "unresolved_work"],
    [{ jobs: [] }, "job_missing"],
    [{ jobs: [savedJob({ status: "paused", requestSent: false, sentToGini: 0, httpStatus: 0 })] }, "job_incomplete"],
    [{ jobs: [savedJob({ status: "running" })] }, "job_incomplete"],
    [{ jobs: [savedJob(), savedJob()] }, "job_conflict"],
    [{ jobs: [savedJob({ httpStatus: 500 })] }, "job_conflict"],
    [{ jobs: [savedJob({ sentToGini: 2 })] }, "job_conflict"],
  ];
  for (const [extra, reason] of cases) {
    const local = assessTsf01Confirmation(readyInput(extra));
    assert.equal(local.ok, false, reason);
    assert.deepEqual(local.report.reasonCodes, [reason]);
    assert.equal(local.report.confirmationComplete, false);
    assert.equal(local.report.giniProductRequests, 0);
    const transport = readerFor(liveData());
    const report = await verifyTsf01ConfirmationRead(local, transport.readProduct);
    assert.equal(transport.calls, 0, reason);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.confirmationComplete, false);
    assert.deepEqual(report.reasonCodes, [reason]);
  }
});

test("a second sent update, a wrong body, or a broken chain is refused before a GET", async () => {
  const pair = hashes();
  const second = savedAudit(pair, { createdAt: new Date("2026-12-08T13:00:00.000Z") });
  const cases = [
    [{ audits: [savedAudit(pair), second] }, "conflicting_update_requests"],
    [{ audits: [savedAudit(pair, { body: { price: 381000, quantity: 10 } })] }, "audit_body_rejected"],
    [{ audits: [savedAudit(pair, { body: { price: 303250 } })] }, "audit_body_rejected"],
    [{ audits: [savedAudit(pair, { changes: [{ field: "price", old: 303250, new: 380000 }] })] }, "audit_change_rejected"],
    [{ audits: [savedAudit(pair, { status: "uncertain" })] }, "audit_not_updated"],
    [{ audits: [savedAudit(pair, { httpStatus: 500 })] }, "audit_response_rejected"],
    [{ audits: [savedAudit(pair, { responseGiniProductId: "1" })] }, "audit_response_rejected"],
    [{ audits: [savedAudit(pair, { responseSku: "" })] }, "audit_response_rejected"],
    [{ audits: [savedAudit(pair, { previousPayloadHash: "not-the-create-hash" })] }, "audit_chain_broken"],
    [{ audits: [savedAudit(pair, { confirmsPayloadHash: false, nextPayloadHash: "" })] }, "audit_chain_broken"],
    [{
      sends: [savedSend(pair, { payloadHash: "saved-but-not-current" })],
      audits: [savedAudit(pair, { nextPayloadHash: "saved-but-not-current" })],
    }, "hash_mismatch"],
    [{ creates: [savedCreate(pair), savedCreate(pair, { classification: "ALREADY_EXISTS" })] }, "confirmation_inconsistent"],
  ];
  for (const [extra, reason] of cases) {
    const local = assessTsf01Confirmation(readyInput(extra));
    assert.equal(local.ok, false, reason);
    assert.deepEqual(local.report.reasonCodes, [reason]);
    const transport = readerFor(liveData());
    await verifyTsf01ConfirmationRead(local, transport.readProduct);
    assert.equal(transport.calls, 0, reason);
  }
});

test("live mismatches and a failed GET do not retry", async () => {
  const local = assessTsf01Confirmation(readyInput());
  const mismatches = [
    [{ price: 303250 }, "live_price_mismatch"],
    [{ quantity: 9 }, "live_quantity_mismatch"],
    [{ categoryId: "8", subcategoryId: "20" }, "pilot_live_category_mismatch"],
    [{ id: "1" }, "identity_mismatch"],
    [{ sku: "OTHER-SKU" }, "identity_mismatch"],
  ];
  for (const [extra, reason] of mismatches) {
    const transport = readerFor(liveData(extra));
    const report = await verifyTsf01ConfirmationRead(local, transport.readProduct);
    assertSafeReport(report, hashes());
    assert.equal(transport.calls, 1);
    assert.equal(report.confirmationComplete, false);
    assert.equal(report.giniProductRequests, 1);
    assert.deepEqual(report.reasonCodes, [reason]);
    assert.equal(report.writesIssued, 0);
  }
  let calls = 0;
  const failed = await verifyTsf01ConfirmationRead(local, (sku) => readSampleProduct(sku, createGetOnlyPerform(async () => {
    calls += 1;
    return { status: 503, json: {} };
  }, sku)));
  assert.equal(calls, 1);
  assert.equal(failed.confirmationComplete, false);
  assert.deepEqual(failed.reasonCodes, ["live_server_error"]);
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "PUT", path: "/api/v2.0/third-party/products/TSF01PBEU" }),
    (err) => err.code === "write_method_refused",
  );
  const limited = createGetOnlyPerform(async () => ({ status: 200, json: { data: liveData() } }), TARGET.sku);
  const first = await verifyTsf01ConfirmationRead(local, (sku) => readSampleProduct(sku, limited));
  assert.equal(first.confirmationComplete, true);
  const second = await readSampleProduct(TARGET.sku, limited);
  assert.equal(second.state, "gini_read_limit");
});

test("the confirmation diagnostic does not write and does not change the allowlist", () => {
  const root = new URL("./", import.meta.url);
  const utilSource = fs.readFileSync(new URL("./utils/giniTsf01pbeuConfirmation.js", root), "utf8");
  const scriptSource = fs.readFileSync(new URL("./scripts/giniTsf01pbeuConfirmation.js", root), "utf8");
  const contract = fs.readFileSync(new URL("./utils/giniProductUpdateContract.js", root), "utf8");
  const writeCall = /\.(updateOne|updateMany|findOneAndUpdate|findOneAndDelete|deleteOne|deleteMany|insertMany|bulkWrite|replaceOne|create)\s*\(/;
  assert.equal(writeCall.test(utilSource), false);
  assert.equal(writeCall.test(scriptSource), false);
  assert.equal(scriptSource.includes("createGetOnlyPerform"), true);
  assert.equal(scriptSource.includes("performGiniRequest"), true);
  assert.equal(scriptSource.indexOf("if (!local.ok") < scriptSource.indexOf("performGiniRequest"), true);
  assert.equal(scriptSource.includes('"PUT"'), false);
  assert.equal(scriptSource.includes('"POST"'), false);
  assert.equal(scriptSource.includes('"PATCH"'), false);
  assert.equal(scriptSource.includes('"DELETE"'), false);
  assert.equal(scriptSource.includes("startGiniChangedSync"), false);
  assert.equal(scriptSource.includes("GiniChangedPreviewSnapshot"), false);
  assert.match(contract, /sku: "NJ---138"/);
  assert.match(contract, /sku: "TSF01PBEU"/);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.categoryId, "9");
  assert.equal(GINI_PILOT_UPDATE.subcategoryId, "21");
});
