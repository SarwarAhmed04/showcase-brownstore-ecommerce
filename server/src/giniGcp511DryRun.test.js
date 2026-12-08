import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import { buildLocalPreflightPlan, mappingForPreflight } from "./utils/giniChangedUpdatePreflight.js";
import { createOwnerIndex, observeNormalizedOwner } from "./utils/giniChangedUpdateOwnershipVerification.js";
import { createGetOnlyPerform } from "./scripts/giniSingleSkuVerification.js";
import { readSampleProduct } from "./utils/giniChangedUpdateLiveSample.js";
import { GINI_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import {
  GCP511_DRY_RUN_REPORT_KEYS,
  GCP511_DRY_RUN_TARGET,
  GCP511_WOULD_BE_CHANGE,
  GCP511_WRITE_GATES,
  assessGcp511DryRunLocal,
  gcp511TargetAllowed,
  gcp511WriteGatesOff,
  parseGcp511DryRunArgs,
  verifyGcp511DryRun,
} from "./utils/giniGcp511DryRun.js";

const TARGET = GCP511_DRY_RUN_TARGET;
const SECRET_DESCRIPTION = "SECRET-DESC-TOKEN";

function eligibility() {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-acne", { categoryId: "11", subcategoryId: "22" }]]),
  };
}

function productFor(extra = {}) {
  return {
    _id: extra._id || TARGET.productId,
    ibsherId: "ibs-gcp511",
    itemCode: extra.itemCode || TARGET.sku,
    name: { en: "Reviewed Product", ar: "منتج", ku: "بەرهەم" },
    description: { en: "English description.", ar: SECRET_DESCRIPTION, ku: "وەسف" },
    price: extra.price === undefined ? 36000 : extra.price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    createdBy: { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: extra.variants || [
      {
        color: { en: extra.color || "silver" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? TARGET.quantity : extra.stock }],
      },
      ...(extra.secondColor ? [{
        color: { en: "red" },
        images: [{ url: "/uploads/products/patch-red.webp", isMain: false }],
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
    mapping: mappingForPreflight({ categoryId: "11", subcategoryId: "22" }),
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

function savedCreate(hash, extra = {}) {
  return {
    classification: "CREATED",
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
    product: doc,
    send: extra.send || savedSend(hash),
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
    category_id: extra.categoryId === undefined ? "11" : extra.categoryId,
    subcategory_id: extra.subcategoryId === undefined ? "22" : extra.subcategoryId,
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
  assert.deepEqual(Object.keys(report), [...GCP511_DRY_RUN_REPORT_KEYS]);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.previewCreated, false);
  assert.equal(report.updateAuthorization, false);
  const json = JSON.stringify(report);
  assert.equal(json.includes(SECRET_DESCRIPTION), false);
  assert.equal(json.includes("payloadHash"), false);
  assert.equal(json.includes("signature"), false);
  assert.equal(json.includes("token"), false);
  assert.equal(/[a-f0-9]{64}/i.test(json), false);
}

test("GCP511 is the only allowed SKU and the active pilot is TSF01PBEU", () => {
  assert.equal(gcp511TargetAllowed(), true);
  assert.equal(GCP511_WRITE_GATES.length, 16);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(GINI_PILOT_UPDATE.productId, "6ad7963ddd26f959d462f8bd");
  assert.equal(GINI_PILOT_UPDATE.body, '{"price":381000}');
  assert.equal(parseGcp511DryRunArgs(["--confirm-production"]).error, "");
  assert.equal(parseGcp511DryRunArgs(["--confirm-production", "--sku=GCP511", `--product-id=${TARGET.productId}`, `--gini-product-id=${TARGET.giniProductId}`]).error, "");
  assert.equal(parseGcp511DryRunArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseGcp511DryRunArgs(["--execute=true", "--confirm-production"]).error, "execute_refused");
  assert.equal(parseGcp511DryRunArgs(["--sku", "NJ---138"]).error, "unknown_argument");
  assert.equal(parseGcp511DryRunArgs(["--sku=NJ---138"]).error, "sku_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--sku=CHP62.400SI"]).error, "sku_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--sku=1035-BLUE"]).error, "sku_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--sku=WK101AI---WK1100GR"]).error, "sku_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--sku=gcp511"]).error, "sku_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--sku=GCP511", "--sku=NJ---138"]).error, "sku_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--product-id=6ac1f5e7d59261fbdd381673"]).error, "product_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--gini-product-id=577951"]).error, "gini_product_not_allowed");
  assert.equal(parseGcp511DryRunArgs(["--force"]).error, "unknown_argument");
  assert.equal(gcp511WriteGatesOff({ GINI_UPDATE_WRITES_ENABLED: "true" }), false);
  assert.equal(gcp511WriteGatesOff({}), true);
});

test("a successful dry-run reads one product and authorizes nothing", async () => {
  const local = assessGcp511DryRunLocal(readyInput());
  assert.equal(local.ok, true);
  assert.equal(local.report.giniProductRequests, 0);
  assert.equal(local.report.confirmFullHash, true);
  assert.deepEqual(local.report.wouldBeChanges, [GCP511_WOULD_BE_CHANGE]);
  const transport = readerFor(liveData());
  const report = await verifyGcp511DryRun(local, transport.readProduct);
  assert.equal(transport.calls, 1);
  assertSafeReport(report);
  assert.equal(report.dryRunPassed, true);
  assert.equal(report.giniProductRequests, 1);
  assert.equal(report.identityMatched, true);
  assert.equal(report.quantityMatched, true);
  assert.equal(report.categoryMatched, true);
  assert.equal(report.confirmFullHash, true);
  assert.equal(report.livePrice, 45750);
  assert.equal(report.liveQuantity, 3);
  assert.deepEqual(report.wouldBeChanges, [{ field: "price", old: 45750, new: 45000 }]);
  assert.equal(report.reason, "");
});

test("duplicate and mixed-case ownership fail closed before a GET", async () => {
  const index = createOwnerIndex([giniSkuKey(TARGET.sku)]);
  observeNormalizedOwner(index, { _id: TARGET.productId, itemCode: "GCP511", createdBy: "vendor-1" });
  observeNormalizedOwner(index, { _id: "6aae476f023c0be610d48999", itemCode: "gcp511", createdBy: "vendor-1" });
  const owners = index.owners.get(giniSkuKey(TARGET.sku));
  assert.equal(owners.length, 2);
  const local = assessGcp511DryRunLocal(readyInput({ owners }));
  assert.equal(local.ok, false);
  assert.equal(local.report.reason, "duplicate_ownership");
  const transport = readerFor(liveData());
  const report = await verifyGcp511DryRun(local, transport.readProduct);
  assert.equal(transport.calls, 0);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.dryRunPassed, false);
  assert.equal(report.updateAuthorization, false);
  const parent = assessGcp511DryRunLocal(readyInput({
    parentOwner: { productId: "6aae476f023c0be610d48027", conflict: false },
  }));
  assert.equal(parent.ok, false);
  assert.equal(parent.report.reason, "parent_owner_conflict");
});

test("a blank createPayloadHash accepts the create row hash and still confirms the full hash", async () => {
  const hash = restoredHash();
  const send = { ...savedSend(hash), createPayloadHash: "" };
  const local = assessGcp511DryRunLocal(readyInput({ send, hash }));
  assert.equal(local.ok, true);
  assert.equal(local.report.confirmFullHash, true);
  assert.equal(local.report.giniProductRequests, 0);
  const transport = readerFor(liveData());
  const report = await verifyGcp511DryRun(local, transport.readProduct);
  assert.equal(transport.calls, 1);
  assertSafeReport(report);
  assert.equal(report.dryRunPassed, true);
  assert.equal(report.confirmFullHash, true);
  assert.equal(report.reason, "");
  assert.equal(report.updateAuthorization, false);
});

test("a blank createPayloadHash with a mismatched create hash performs zero GINI reads", async () => {
  const hash = restoredHash();
  const send = { ...savedSend(hash), createPayloadHash: "" };
  const mismatched = assessGcp511DryRunLocal(readyInput({
    send,
    hash,
    creates: [savedCreate("different-create-hash")],
  }));
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.report.reason, "audit_chain_broken");
  assert.equal(mismatched.report.confirmFullHash, false);
  const missing = assessGcp511DryRunLocal(readyInput({
    send,
    hash,
    creates: [savedCreate("")],
  }));
  assert.equal(missing.ok, false);
  assert.equal(missing.report.reason, "confirmation_unverified");
  const transport = readerFor(liveData());
  for (const local of [mismatched, missing]) {
    const report = await verifyGcp511DryRun(local, transport.readProduct);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.dryRunPassed, false);
    assert.equal(report.updateAuthorization, false);
  }
  assert.equal(transport.calls, 0);
});

test("a stored createPayloadHash must match the create hash", async () => {
  const hash = restoredHash();
  const valid = assessGcp511DryRunLocal(readyInput({
    hash,
    send: savedSend(hash),
    audits: [{
      requestSent: true,
      status: "updated",
      kind: "price",
      method: "PUT",
      skuKey: giniSkuKey(TARGET.sku),
      giniProductId: TARGET.giniProductId,
      previousPayloadHash: hash,
      confirmsPayloadHash: false,
      changes: [],
      body: {},
      createdAt: new Date("2026-11-02T00:00:00.000Z"),
    }],
  }));
  assert.equal(valid.ok, true);
  assert.equal(valid.report.confirmFullHash, true);
  const broken = assessGcp511DryRunLocal(readyInput({
    hash,
    send: { ...savedSend(hash), createPayloadHash: "other-origin" },
  }));
  assert.equal(broken.ok, false);
  assert.equal(broken.report.reason, "audit_chain_broken");
  assert.equal(broken.report.confirmFullHash, false);
  const transport = readerFor(liveData());
  const report = await verifyGcp511DryRun(broken, transport.readProduct);
  assert.equal(transport.calls, 0);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.dryRunPassed, false);
  assert.equal(report.updateAuthorization, false);
});

test("conflicting create rows fail closed before a GET", async () => {
  const hash = restoredHash();
  const local = assessGcp511DryRunLocal(readyInput({
    hash,
    creates: [
      savedCreate(hash),
      { ...savedCreate(hash), classification: "ALREADY_EXISTS", createdAt: new Date("2026-11-03T00:00:00.000Z") },
    ],
  }));
  assert.equal(local.ok, false);
  assert.equal(local.report.reason, "confirmation_inconsistent");
  assert.equal(local.report.confirmFullHash, false);
  const transport = readerFor(liveData());
  const report = await verifyGcp511DryRun(local, transport.readProduct);
  assert.equal(transport.calls, 0);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.dryRunPassed, false);
  assert.equal(report.updateAuthorization, false);
});

test("an invalid historical hash chain performs zero GINI reads", async () => {
  const hash = restoredHash();
  const broken = assessGcp511DryRunLocal(readyInput({
    audits: [{
      requestSent: true,
      status: "updated",
      kind: "price",
      method: "PUT",
      skuKey: giniSkuKey(TARGET.sku),
      giniProductId: TARGET.giniProductId,
      previousPayloadHash: "not-the-create-hash",
      nextPayloadHash: hash,
      confirmsPayloadHash: true,
      changes: [],
      body: {},
      createdAt: new Date("2026-11-02T00:00:00.000Z"),
    }],
  }));
  assert.equal(broken.ok, false);
  assert.equal(broken.report.reason, "audit_chain_broken");
  const drifted = assessGcp511DryRunLocal(readyInput({
    hash: "historical-hash-that-does-not-restore",
  }));
  assert.equal(drifted.ok, false);
  assert.equal(drifted.report.reason, "full_hash_unconfirmed");
  const transport = readerFor(liveData());
  const report = await verifyGcp511DryRun(broken, transport.readProduct);
  await verifyGcp511DryRun(drifted, transport.readProduct);
  assert.equal(transport.calls, 0);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.dryRunPassed, false);
});

test("a wrong live price fails closed and is not retried", async () => {
  const local = assessGcp511DryRunLocal(readyInput());
  const transport = readerFor(liveData({ price: TARGET.plannedPrice }));
  const report = await verifyGcp511DryRun(local, transport.readProduct);
  assert.equal(transport.calls, 1);
  assertSafeReport(report);
  assert.equal(report.dryRunPassed, false);
  assert.equal(report.reason, "live_price_mismatch");
  assert.equal(report.identityMatched, true);
  assert.equal(report.categoryMatched, true);
  assert.equal(report.quantityMatched, true);
  assert.equal(report.confirmFullHash, true);
  assert.equal(report.livePrice, 45000);
  assert.equal(report.giniProductRequests, 1);
  assert.deepEqual(report.wouldBeChanges, [GCP511_WOULD_BE_CHANGE]);
  assert.equal(report.updateAuthorization, false);
});

test("a category or quantity mismatch fails closed after the one GET", async () => {
  const local = assessGcp511DryRunLocal(readyInput());
  const category = readerFor(liveData({ categoryId: "99" }));
  const categoryReport = await verifyGcp511DryRun(local, category.readProduct);
  assert.equal(category.calls, 1);
  assert.equal(categoryReport.dryRunPassed, false);
  assert.equal(categoryReport.categoryMatched, false);
  assert.equal(categoryReport.identityMatched, true);
  assert.equal(categoryReport.reason, "pilot_live_category_mismatch");
  const quantity = readerFor(liveData({ quantity: 4 }));
  const quantityReport = await verifyGcp511DryRun(local, quantity.readProduct);
  assert.equal(quantity.calls, 1);
  assert.equal(quantityReport.dryRunPassed, false);
  assert.equal(quantityReport.quantityMatched, false);
  assert.equal(quantityReport.categoryMatched, true);
  assert.equal(quantityReport.reason, "live_quantity_mismatch");
});

test("an active write gate, unfinished scan, or partial read performs zero GETs", async () => {
  const gated = assessGcp511DryRunLocal(readyInput({ gatesOff: false }));
  assert.equal(gated.ok, false);
  assert.equal(gated.report.reason, "gates_enabled");
  const unfinished = assessGcp511DryRunLocal(readyInput({ ownerScanComplete: false }));
  assert.equal(unfinished.report.reason, "owner_scan_incomplete");
  const partial = assessGcp511DryRunLocal(readyInput({ readLimited: true }));
  assert.equal(partial.report.reason, "read_incomplete");
  const transport = readerFor(liveData());
  for (const local of [gated, unfinished, partial]) {
    const report = await verifyGcp511DryRun(local, transport.readProduct);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.dryRunPassed, false);
  }
  assert.equal(transport.calls, 0);
});

test("an open audit, job, lock, or image hold performs zero GETs", async () => {
  const transport = readerFor(liveData());
  for (const extra of [{ openAudits: 1 }, { openJobs: 1 }, { openLocks: 1 }, { imageHolds: 1 }]) {
    const local = assessGcp511DryRunLocal(readyInput(extra));
    assert.equal(local.ok, false);
    assert.equal(local.report.reason, "unresolved_audit_or_job");
    const report = await verifyGcp511DryRun(local, transport.readProduct);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.dryRunPassed, false);
  }
  assert.equal(transport.calls, 0);
});

test("a failed GET is not retried and no write method is accepted", async () => {
  const local = assessGcp511DryRunLocal(readyInput());
  let calls = 0;
  const readProduct = (sku) => readSampleProduct(sku, createGetOnlyPerform(async () => {
    calls += 1;
    return { status: 503, json: {} };
  }, sku));
  const report = await verifyGcp511DryRun(local, readProduct);
  assert.equal(calls, 1);
  assert.equal(report.giniProductRequests, 1);
  assert.equal(report.dryRunPassed, false);
  assert.equal(report.reason, "live_server_error");
  let refused = 0;
  const limited = createGetOnlyPerform(async (request) => {
    refused += 1;
    assert.equal(request.method, "GET");
    return { status: 200, json: { data: liveData() } };
  }, TARGET.sku);
  const writeAttempt = (sku) => readSampleProduct(sku, limited);
  await assert.rejects(
    () => createGetOnlyPerform(async () => ({ status: 200, json: {} }), TARGET.sku)({ method: "PUT", path: "/api/v2.0/third-party/products/GCP511" }),
    (err) => err.code === "write_method_refused"
  );
  const passed = await verifyGcp511DryRun(local, writeAttempt);
  assert.equal(refused, 1);
  assert.equal(passed.dryRunPassed, true);
  const second = await writeAttempt(TARGET.sku);
  assert.equal(refused, 1);
  assert.equal(second.state, "gini_read_limit");
});

test("the dry-run issues zero database and GINI writes and keeps NJ---138 completed", () => {
  const root = new URL("./", import.meta.url);
  const utilSource = fs.readFileSync(new URL("./utils/giniGcp511DryRun.js", root), "utf8");
  const scriptSource = fs.readFileSync(new URL("./scripts/giniGcp511DryRun.js", root), "utf8");
  const contract = fs.readFileSync(new URL("./utils/giniProductUpdateContract.js", root), "utf8");
  const routes = fs.readFileSync(new URL("./routes/giniConnection.js", root), "utf8");
  const syncAll = fs.readFileSync(new URL("./services/giniSyncAll.js", root), "utf8");
  const updater = fs.readFileSync(new URL("./services/giniProductUpdate.js", root), "utf8");
  const writeCall = /\.(updateOne|updateMany|findOneAndUpdate|findOneAndDelete|deleteOne|deleteMany|insertMany|bulkWrite|replaceOne|create)\s*\(/;
  assert.equal(writeCall.test(utilSource), false);
  assert.equal(writeCall.test(scriptSource), false);
  assert.equal(utilSource.includes("GiniChangedPreviewSnapshot"), false);
  assert.equal(scriptSource.includes("GiniChangedPreviewSnapshot"), false);
  assert.equal(scriptSource.includes("startGiniChangedSync"), false);
  assert.equal(scriptSource.includes("startGiniSingleSkuChangedPreview"), false);
  assert.equal(scriptSource.includes("fetchGiniCategoryTree"), false);
  assert.equal(scriptSource.includes("performGiniJsonRequest"), false);
  assert.equal(scriptSource.includes("createGetOnlyPerform"), true);
  assert.equal(scriptSource.includes('"PUT"'), false);
  assert.equal(scriptSource.includes('"POST"'), false);
  assert.equal(scriptSource.includes('"DELETE"'), false);
  assert.equal(contract.includes("GCP511"), false);
  assert.match(contract, /sku: "NJ---138"/);
  assert.equal(routes.includes("giniGcp511DryRun"), false);
  assert.equal(routes.includes("GCP511"), false);
  assert.equal(syncAll.includes("GCP511"), false);
  assert.equal(updater.includes("GCP511"), false);
  const local = assessGcp511DryRunLocal(readyInput());
  assert.equal(local.report.writesIssued, 0);
  assert.equal(local.report.previewCreated, false);
  assert.equal(local.report.updateAuthorization, false);
});
