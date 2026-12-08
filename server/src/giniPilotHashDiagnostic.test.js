import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { GINI_COMPLETED_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import {
  PILOT_HASH_REPORT_KEYS,
  PILOT_HASH_TARGET,
  assemblePilotHashReport,
  currentPilotPayload,
  diagnosePilotPayloadHash,
  matchingPilotSend,
  parsePilotHashArgs,
  resolvePilotSend,
  selectPilotCreateResult,
} from "./scripts/giniPilotHashDiagnostic.js";

const TARGET = PILOT_HASH_TARGET;
const SECRET_NAME = "NameToken";
const SECRET_DESCRIPTION = "وصفتجريبي";
const SECRET_IMAGE = "pilot-secret.webp";

function product(extra = {}) {
  return {
    _id: TARGET.productId,
    itemCode: TARGET.sku,
    isActive: true,
    price: 10000,
    name: { ar: "اسمتجريبي", en: SECRET_NAME },
    description: { ar: SECRET_DESCRIPTION },
    brand: { en: "BrandToken", _id: "brand1" },
    collectionName: { _id: "col1" },
    category: { _id: "cat1" },
    subCategory: { _id: "sub1" },
    variants: [{
      images: [{ url: `https://api.brownstore.net/api/media/uploads/products/${SECRET_IMAGE}` }],
      sizes: [{ stockQuantity: 10 }],
    }],
    ...extra,
  };
}

function eligibility() {
  return {
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col1", { categoryId: "9", subcategoryId: "21" }]]),
  };
}

function payload() {
  return currentPilotPayload({ product: product(), eligibility: eligibility(), ownerIds: [TARGET.productId] });
}

function restoredHash(current, price = TARGET.confirmedPrice, quantity = TARGET.quantity) {
  return giniPayloadHash({ ...current, price, quantity });
}

function send(hash, extra = {}) {
  return {
    productId: TARGET.productId,
    sku: TARGET.sku,
    giniProductId: TARGET.giniProductId,
    payloadHash: hash,
    createPayloadHash: hash,
    ...extra,
  };
}

function createResult(hash, imageCount) {
  return {
    classification: "CREATED",
    productId: TARGET.productId,
    giniProductId: TARGET.giniProductId,
    payloadHash: hash,
    imageCount,
    createdAt: "2026-11-02T00:00:00.000Z",
  };
}

function assertNoSecrets(report, hash) {
  const json = JSON.stringify(report);
  assert.equal(json.includes(SECRET_NAME), false);
  assert.equal(json.includes(SECRET_DESCRIPTION), false);
  assert.equal(json.includes(SECRET_IMAGE), false);
  assert.equal(json.includes("uploads/products"), false);
  assert.equal(json.includes(hash), false);
  assert.equal(Object.hasOwn(report, "payloadHash"), false);
  assert.equal(Object.hasOwn(report, "description"), false);
  assert.equal(Object.hasOwn(report, "images"), false);
  assert.deepEqual(Object.keys(report), [...PILOT_HASH_REPORT_KEYS]);
}

test("the diagnostic stays locked to the pilot product", () => {
  assert.equal(TARGET.sku, GINI_COMPLETED_PILOT_UPDATE.sku);
  assert.equal(TARGET.productId, GINI_COMPLETED_PILOT_UPDATE.productId);
  assert.equal(TARGET.giniProductId, GINI_COMPLETED_PILOT_UPDATE.giniProductId);
  assert.equal(TARGET.confirmedPrice, 9500);
  assert.equal(TARGET.quantity, 10);
  assert.equal(parsePilotHashArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parsePilotHashArgs(["--confirm-production"]).error, "");
  assert.equal(parsePilotHashArgs(["--sku=NJ---138", "--product-id=6ac1f5e7d59261fbdd381673", "--gini-product-id=577951"]).error, "");
  assert.equal(parsePilotHashArgs(["--sku=WK101AI---WK1100GR"]).error, "sku_not_allowed");
  assert.equal(parsePilotHashArgs(["--sku=1035-BLUE"]).error, "sku_not_allowed");
  assert.equal(parsePilotHashArgs(["--sku=ST595SDE"]).error, "sku_not_allowed");
  assert.equal(parsePilotHashArgs(["--sku=ZJP00.000BK"]).error, "sku_not_allowed");
  assert.equal(parsePilotHashArgs(["--product-id=6aae476f023c0be610d48032"]).error, "product_not_allowed");
  assert.equal(parsePilotHashArgs(["--gini-product-id=575917"]).error, "gini_product_not_allowed");
  assert.equal(parsePilotHashArgs(["--execute"]).error, "execute_refused");
  assert.equal(parsePilotHashArgs(["--live"]).error, "unknown_argument");
  assert.equal(matchingPilotSend([send("hash"), { productId: TARGET.productId, sku: TARGET.sku, giniProductId: "999" }]).unique, false);
  assert.equal(resolvePilotSend([]).reason, "saved_confirmation_missing");
  assert.equal(resolvePilotSend([send("")]).reason, "saved_confirmation_missing");
  assert.equal(resolvePilotSend([send("hash"), send("hash")]).reason, "product_or_send_not_unique");
  assert.equal(resolvePilotSend([send("hash")]).reason, "");
});

test("a restored payload that matches the saved hash does not name a changed field", () => {
  const current = payload();
  const hash = restoredHash(current);
  const report = diagnosePilotPayloadHash({
    send: send(hash),
    createResult: createResult(hash, current.images.length),
    currentPayload: current,
  });
  assert.equal(report.ok, true);
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.giniRequests, 0);
  assert.equal(report.restoredHashMatchesSavedPayloadHash, true);
  assert.equal(report.restoredHashMatchesCreatePayloadHash, true);
  assert.equal(report.savedImageCount, current.images.length);
  assert.equal(report.currentImageCount, current.images.length);
  assert.equal(report.imageCountChanged, false);
  assert.equal(report.exactSkuMatchesSaved, true);
  assert.equal(report.currentCategoryId, 9);
  assert.equal(report.currentSubcategoryId, 21);
  assert.equal(report.currentVisibility, 1);
  assert.equal(report.currentSecurityStock, 1);
  assert.equal(report.currentNameLength, current.name.length);
  assert.equal(report.currentDescriptionLength, current.description.length);
  assert.equal(report.changedFieldIdentifiable, false);
  assert.equal(report.changedFieldEvidence, "no_hash_mismatch");
  assert.equal(report.categoryMappingSource, "saved");
  assertNoSecrets(report, hash);
});

test("a hash mismatch stays unattributed", () => {
  const current = payload();
  const saved = restoredHash({ ...current, description: "نص آخر محفوظ" });
  const report = diagnosePilotPayloadHash({
    send: send(saved),
    createResult: createResult(saved, current.images.length),
    currentPayload: current,
  });
  assert.equal(report.restoredHashMatchesSavedPayloadHash, false);
  assert.equal(report.restoredHashMatchesCreatePayloadHash, false);
  assert.equal(report.imageCountChanged, false);
  assert.equal(report.changedFieldIdentifiable, false);
  assert.equal(report.changedFieldEvidence, "saved_confirmation_has_no_field_values");
  assertNoSecrets(report, saved);
});

test("a different image count is reported and is not treated as the cause", () => {
  const current = payload();
  const hash = restoredHash(current);
  const savedCount = current.images.length + 2;
  const report = diagnosePilotPayloadHash({
    send: send(hash),
    createResult: createResult(hash, savedCount),
    currentPayload: current,
  });
  assert.equal(report.savedImageCount, savedCount);
  assert.equal(report.currentImageCount, current.images.length);
  assert.equal(report.imageCountChanged, true);
  assert.equal(report.restoredHashMatchesSavedPayloadHash, true);
  assert.equal(report.changedFieldIdentifiable, false);
  assert.equal(report.changedFieldEvidence, "no_hash_mismatch");
  assertNoSecrets(report, hash);
});

test("a missing saved confirmation does not invent a field difference", () => {
  const current = payload();
  const report = diagnosePilotPayloadHash({ send: null, createResult: null, currentPayload: current });
  assert.equal(report.savedConfirmationPresent, false);
  assert.equal(report.createResultPresent, false);
  assert.equal(report.restoredHashMatchesSavedPayloadHash, null);
  assert.equal(report.restoredHashMatchesCreatePayloadHash, null);
  assert.equal(report.savedImageCount, null);
  assert.equal(report.imageCountChanged, null);
  assert.equal(report.exactSkuMatchesSaved, null);
  assert.equal(report.currentCategoryId, 9);
  assert.equal(report.ok, false);
  assert.equal(report.changedFieldIdentifiable, false);
  assert.equal(report.changedFieldEvidence, "saved_confirmation_missing");
  assert.equal(JSON.stringify(report).includes(SECRET_DESCRIPTION), false);
});

test("the production plan refuses a different product before building its payload", () => {
  const other = product({ _id: "6aae476f023c0be610d48032", itemCode: "ST595SDE", description: { ar: "LEAKED-DESCRIPTION" } });
  const report = assemblePilotHashReport({ product: other, eligibility: eligibility() });
  assert.equal(report.ok, false);
  assert.equal(report.reason, "product_not_allowed");
  assert.equal(report.giniRequests, 0);
  assert.equal(report.writesIssued, 0);
  assert.equal(JSON.stringify(report).includes("LEAKED-DESCRIPTION"), false);
  const wrongSend = send("abc", { sku: "ST595SDE" });
  const ignored = diagnosePilotPayloadHash({ send: wrongSend, createResult: null, currentPayload: payload() });
  assert.equal(ignored.savedConfirmationPresent, false);
  assert.equal(ignored.changedFieldEvidence, "saved_confirmation_missing");
});

test("the create result is chosen from the saved create hash", () => {
  const current = payload();
  const hash = restoredHash(current);
  const older = { ...createResult("other-hash", 9), createdAt: "2026-10-01T00:00:00.000Z" };
  const matched = { ...createResult(hash, 2), createdAt: "2026-12-01T00:00:00.000Z" };
  const selected = selectPilotCreateResult(send(hash), [older, matched]);
  assert.equal(selected.imageCount, 2);
  assert.equal(selectPilotCreateResult(send("missing-create-hash"), [older, matched]), null);
  const disagreed = selectPilotCreateResult(
    { productId: TARGET.productId, sku: TARGET.sku, giniProductId: TARGET.giniProductId, payloadHash: hash },
    [older, { ...older, imageCount: 4, createdAt: "2026-10-02T00:00:00.000Z" }]
  );
  assert.equal(disagreed, null);
  const report = diagnosePilotPayloadHash({ send: send(hash), createResult: selected, currentPayload: current });
  assert.equal(report.savedImageCount, 2);
  assert.equal(report.imageCountChanged, true);
  assert.equal(report.changedFieldIdentifiable, false);
});

test("the script is read-only and makes no GINI request", () => {
  const source = fs.readFileSync(new URL("./scripts/giniPilotHashDiagnostic.js", import.meta.url), "utf8");
  assert.equal(source.includes("buildGiniPlanFromParts"), true);
  assert.equal(source.includes("giniPayloadHash"), true);
  assert.equal(source.includes("mappingWithoutCategoryTree"), true);
  assert.equal(source.includes("performGini"), false);
  assert.equal(source.includes("fetchGini"), false);
  assert.equal(source.includes("startGini"), false);
  assert.equal(source.includes("setGiniPilotLock"), false);
  assert.equal(/updateOne|updateMany|deleteOne|deleteMany|findOneAndUpdate|bulkWrite|insertOne|insertMany|replaceOne|\.save\(|\.create\(/.test(source), false);
  assert.equal(source.includes("autoIndex: false"), true);
  assert.equal(source.includes("autoCreate: false"), true);
  assert.equal(source.includes("readPreference: \"primary\""), true);
});
