import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Partner } from "./models/Partner.js";
import { Product } from "./models/Product.js";
import { Commission } from "./models/Commission.js";
import { PlatformTaxonomyConfig } from "./models/PlatformTaxonomyConfig.js";
import { GiniChangedPreviewSnapshot } from "./models/GiniChangedPreviewSnapshot.js";
import { GiniProductUpdateAudit } from "./models/GiniProductUpdateAudit.js";
import { GiniProductUpdateJob } from "./models/GiniProductUpdateJob.js";
import { GiniProductUpdateLock } from "./models/GiniProductUpdateLock.js";
import { GiniSyncJob } from "./models/GiniSyncJob.js";
import { GiniSyncProductResult } from "./models/GiniSyncProductResult.js";
import { GiniSyncSendState } from "./models/GiniSyncSendState.js";
import { GINI_CATEGORIES_PATH, GINI_PING_PATH, signGiniRequest } from "./utils/giniSigner.js";
import { normalizeGiniCategories } from "./utils/giniCategoryTree.js";
import { GINI_DEFAULT_BASE_URL, getGiniConnectionPublic, performGiniJsonRequest, setGiniFetch } from "./services/giniConnection.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { partnerPricePreview } from "./utils/partnerCatalog.js";
import { toResolvedProduct } from "./utils/productView.js";
import { loadEligibilityContext, taxonomyValuesForProduct } from "./utils/platformTaxonomy.js";
import { GINI_PRODUCTS_PATH, giniSkuKey } from "./utils/giniSyncOnePlan.js";
import {
  buildGiniPlanFromParts,
  giniPayloadHash,
  mappingFromTree,
} from "./utils/giniSyncEvaluate.js";
import {
  assessGiniImageChange,
  classifyGiniImageReplacement,
  approvedPinRemoteContract,
  approvedPriceQuantityContract,
  describeApprovedUpdatePin,
  explainGiniPriceQuantityChange,
  giniApprovedPinChanges,
  giniPartialUpdateBody,
  pinnedProductMismatch,
  readGiniProductSnapshot,
  GINI_APPROVED_PRICE_QUANTITY_PIN,
  GINI_APPROVED_UPDATE_PIN,
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_COMPLETED_PILOT_UPDATE,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_CHANGED_SYNC_FIELDS,
  GINI_COMPLETED_TSF01_UPDATE,
  GINI_PUT_DOCUMENTED_FIELDS,
  setGiniApprovedUpdatePinForTests,
} from "./utils/giniProductUpdateContract.js";
import { runGiniChangedPreview } from "./services/giniSyncAll.js";
import {
  resetGiniUpdateForTests,
  resumeGiniChangedSync,
  setGiniPilotLockForTests,
  startGiniChangedSync,
} from "./services/giniProductUpdate.js";

const CLIENT_ID = "gini-update-client";
const SECRET = "gini-update-secret-not-for-the-browser";
const LIVE_TREE = {
  data: [
    {
      id: 1,
      name: "Home",
      slug: "home",
      is_active: 1,
      subcategories: [{ id: 10, name: "Blenders", slug: "blenders", is_active: 1 }],
    },
  ],
};
const CATEGORIES = normalizeGiniCategories(LIVE_TREE).categories;

let memory;
let calls;
let remote;
let putMode;
let searchMode;
let searchId;
let searchPrice;
let searchQuantity;
let searchVisible;
let scriptedProductGets = [];

function mockResponse(status, body, extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders };
  return {
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function skuFromProductUrl(target) {
  const path = String(target).split("?")[0];
  const marker = "/products/";
  const index = path.indexOf(marker);
  if (index < 0) return "";
  return decodeURIComponent(path.slice(index + marker.length).replace(/\/stock$/, ""));
}

function remoteEntry(segment) {
  const key = giniSkuKey(segment);
  if (remote.has(key)) return { key, found: remote.get(key) };
  for (const [rowKey, row] of remote.entries()) {
    if (String(row?.id) === segment) return { key: rowKey, found: row };
  }
  return { key, found: undefined };
}

function headerValue(headers, name) {
  const found = Object.keys(headers || {}).find((key) => key.toLowerCase() === name.toLowerCase());
  return found ? headers[found] : "";
}

function installFetch() {
  calls = [];
  setGiniFetch(async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    const target = String(url);
    calls.push({ method, url: target, body: options.body, headers: options.headers });
    if (method !== "GET" && method !== "PUT") throw new Error(`Unexpected GINI method ${method}`);
    if (target.endsWith(GINI_PING_PATH)) return mockResponse(200, { data: { ok: true } });
    if (target.split("?")[0].endsWith(GINI_CATEGORIES_PATH)) return mockResponse(200, LIVE_TREE);
    if (method === "GET" && target.includes("/products?")) {
      const search = new URL(target).searchParams.get("search") || "";
      if (searchMode === "duplicate") {
        return mockResponse(200, {
          data: [
            { id: "1", sku: search, price: 10, quantity: 1, is_visible: 1 },
            { id: "2", sku: search, price: 10, quantity: 1, is_visible: 1 },
          ],
          meta: { last_page: 1 },
        });
      }
      if (searchMode === "one") {
        const row = {
          id: searchId,
          sku: search,
          price: searchPrice,
          quantity: searchQuantity,
          is_visible: searchVisible,
        };
        remote.set(giniSkuKey(search), row);
        return mockResponse(200, { data: [row], meta: { last_page: 1 } });
      }
      return mockResponse(200, { data: [], meta: { last_page: 1 } });
    }
    if (!target.includes("/products/")) throw new Error(`unexpected ${method} ${target}`);
    if (method === "GET" && scriptedProductGets.length) {
      const scripted = scriptedProductGets.shift();
      return mockResponse(scripted.status ?? 200, scripted.body);
    }
    const segment = skuFromProductUrl(target);
    const { key, found } = remoteEntry(segment);
    if (method === "GET") {
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, {
        data: {
          id: found.id,
          sku: found.sku,
          price: found.price,
          quantity: found.quantity,
          name: "Live product",
          ...(found.is_visible !== undefined ? { is_visible: found.is_visible } : {}),
        },
      });
    }
    const sent = JSON.parse(String(options.body || "{}"));
    if (putMode === "timeout") {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    }
    if (putMode === "timeout-applied") {
      remote.set(key, { ...found, price: sent.price ?? found.price, quantity: sent.quantity ?? found.quantity });
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    }
    if (putMode === "timeout-ambiguous") {
      remote.set(key, { ...found, quantity: 99 });
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    }
    if (putMode === "auth") return mockResponse(401, { message: "Invalid signature" });
    if (putMode === "rejected") return mockResponse(422, { message: "The quantity field is invalid." });
    if (putMode === "rate") return mockResponse(429, { message: "Too many requests" }, { "retry-after": "120" });
    if (putMode === "wrong-id") {
      return mockResponse(200, { data: { id: "999999", sku: found.sku, price: sent.price ?? found.price, quantity: sent.quantity ?? found.quantity } });
    }
    const next = { ...found, price: sent.price ?? found.price, quantity: sent.quantity ?? found.quantity };
    if (putMode === "visibility") next.is_visible = found.is_visible === 0 ? 1 : 0;
    remote.set(key, next);
    return mockResponse(200, {
      data: {
        id: found.id,
        sku: found.sku,
        price: next.price,
        quantity: next.quantity,
        ...(next.is_visible !== undefined ? { is_visible: next.is_visible } : {}),
      },
    });
  });
}

function puts() {
  return calls.filter((item) => item.method === "PUT");
}

function simpleVariant(stock = 10) {
  return [
    {
      color: { en: "white", ar: "", ku: "" },
      images: [{ url: "/uploads/products/patch.webp", isMain: true }],
      sizes: [{ size: "medium", stockQuantity: stock }],
    },
  ];
}

async function makeProduct(itemCode, overrides = {}) {
  return Product.create({
    ibsherId: overrides.ibsherId || `ibs-${crypto.randomBytes(4).toString("hex")}`,
    itemCode,
    name: overrides.name || { en: `${itemCode} name`, ar: `${itemCode} اسم`, ku: itemCode },
    description: overrides.description || { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
    price: overrides.price === undefined ? 6500 : overrides.price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    isActive: overrides.isActive !== false,
    variants: overrides.variants || simpleVariant(overrides.stock ?? 10),
    ...(overrides._id ? { _id: overrides._id } : {}),
  });
}

async function mapCollection() {
  await PlatformTaxonomyConfig.findOneAndUpdate(
    { partner: "gini", brownCollectionId: "col-acne" },
    {
      $set: {
        values: { categoryId: "1", categoryName: "Home", subcategoryId: "10", subcategoryName: "Blenders" },
      },
    },
    { upsert: true }
  );
}

async function payloadFor(productId) {
  const doc = await Product.findById(productId).lean();
  const [rules, eligibility] = await Promise.all([
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
  ]);
  const plan = buildGiniPlanFromParts({
    doc,
    resolved: toResolvedProduct(doc),
    priced: partnerPricePreview(doc, rules),
    duplicateProductIds: [String(doc._id)],
    mapping: mappingFromTree(taxonomyValuesForProduct(doc, eligibility), CATEGORIES),
    existing: null,
  });
  return { hash: giniPayloadHash(plan.payloadPreview), price: plan.giniPrice, quantity: plan.quantity, payload: plan.payloadPreview };
}

async function confirmSend(product, planned, giniProductId) {
  await GiniSyncSendState.create({
    partner: "gini",
    productId: String(product._id),
    sku: product.itemCode,
    skuKey: giniSkuKey(product.itemCode),
    giniProductId,
    payloadHash: planned.hash,
    jobId: "confirmed-full-sync",
    confirmedAt: new Date("2026-11-02T11:35:20.425Z"),
  });
  await GiniSyncProductResult.create({
    jobId: new mongoose.Types.ObjectId(),
    partner: "gini",
    productId: String(product._id),
    sku: product.itemCode,
    skuKey: giniSkuKey(product.itemCode),
    classification: "CREATED",
    giniProductId,
    giniPrice: planned.price,
    quantity: planned.quantity,
    imageCount: 1,
    payloadHash: planned.hash,
  });
  remote.set(giniSkuKey(product.itemCode), {
    id: giniProductId,
    sku: product.itemCode,
    price: planned.price,
    quantity: planned.quantity,
  });
}

function enableUpdateWrites() {
  process.env.GINI_UPDATE_WRITES_ENABLED = "true";
  process.env.GINI_ALLOW_LIVE_UPDATE_WRITES = "true";
}

function disableUpdateWrites() {
  delete process.env.GINI_UPDATE_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_UPDATE_WRITES;
}

async function changedRow(sku) {
  const preview = await runGiniChangedPreview();
  const row = preview.changedProducts.find((item) => item.sku === sku);
  return { preview, row };
}

async function startRow(preview, row) {
  return startGiniChangedSync({
    confirm: true,
    previewId: preview.previewId,
    previewSignature: preview.previewSignature,
    sku: row.sku,
    expectedChanges: row.updateChanges,
  });
}

describe("GINI update contract helpers", () => {
  it("prepares one production price pin and leaves every other pin unapproved", () => {
    const pin = describeApprovedUpdatePin(GINI_APPROVED_UPDATE_PIN);
    assert.equal(pin.approved, true);
    assert.equal(pin.sku, "(TMODELT364GF01)");
    assert.equal(pin.productId, "6ad097eb9361aa64a9bfe3de");
    assert.equal(pin.price, 27000);
    assert.equal(pin.quantity, null);
    assert.equal(GINI_APPROVED_UPDATE_PIN.giniProductId, "595503");
    assert.equal(GINI_APPROVED_UPDATE_PIN.confirmedPrice, 29000);
    assert.equal(GINI_APPROVED_UPDATE_PIN.expectedQuantity, 1);
    assert.equal(GINI_APPROVED_UPDATE_PIN.expectedVisibility, 0);
    const contract = approvedPinRemoteContract(GINI_APPROVED_UPDATE_PIN);
    assert.equal(contract.ok, true);
    assert.equal(contract.path, "/api/v2.0/third-party/products/595503");
    assert.equal(contract.rawBody, "{\"price\":27000}");
    const exact = readGiniProductSnapshot({
      status: 200,
      json: { data: { id: 595503, sku: "(TMODELT364GF01)", price: 29000, quantity: 1, is_visible: 0, stock: 9 } },
    });
    assert.equal(exact.ok, true);
    assert.equal(pinnedProductMismatch(exact, {
      giniProductId: "595503",
      sku: "(TMODELT364GF01)",
      price: 29000,
      quantity: 1,
      isVisible: 0,
    }), "");
    assert.equal(readGiniProductSnapshot({ status: 200, json: { data: [{ id: "595503", sku: "(TMODELT364GF01)", price: 29000, quantity: 1, is_visible: 0 }] } }).ok, false);
    assert.equal(readGiniProductSnapshot({ status: 200, json: { data: { id: "595503", sku: "(TMODELT364GF01)", price: "29000", quantity: 1, is_visible: 0 } } }).ok, false);
    assert.equal(readGiniProductSnapshot({ status: 200, json: { data: { id: "595503", sku: "(TMODELT364GF01)", price: 29000, stock: 1, is_visible: 0 } } }).ok, false);
    assert.equal(readGiniProductSnapshot({ status: 200, json: { data: { id: "595503", sku: "(TMODELT364GF01)", price: 29000, quantity: 1, isVisible: 0 } } }).ok, false);
    const quantityContract = approvedPriceQuantityContract();
    assert.equal(quantityContract.ok, true);
    assert.equal(quantityContract.sku, "ZJP00.000BK");
    assert.equal(quantityContract.productId, "6aae476f023c0be610d48024");
    assert.equal(quantityContract.giniProductId, "570278");
    assert.equal(quantityContract.path, "/api/v2.0/third-party/products/570278");
    assert.equal(quantityContract.rawBody, "{\"price\":51000,\"quantity\":7}");
    assert.equal(quantityContract.rawBody.includes("is_visible"), false);
    assert.equal(Object.hasOwn(GINI_APPROVED_PRICE_QUANTITY_PIN, "expectedVisibility"), false);
    assert.equal(approvedPriceQuantityContract(GINI_APPROVED_UPDATE_PIN), null);
    assert.equal(approvedPinRemoteContract(GINI_APPROVED_PRICE_QUANTITY_PIN), null);
    const signedQuantity = signGiniRequest({
      method: "PUT",
      path: quantityContract.path,
      body: quantityContract.rawBody,
      timestamp: "1700000000",
      clientSecret: SECRET,
    });
    assert.equal(signedQuantity.signatureVersion, "2");
    assert.equal(signedQuantity.method, "PUT");
    assert.equal(signedQuantity.path, "/api/v2.0/third-party/products/570278");
    assert.equal(signedQuantity.body, "{\"price\":51000,\"quantity\":7}");
    const change = giniApprovedPinChanges(GINI_APPROVED_UPDATE_PIN, { price: 29000, quantity: 1 });
    assert.equal(change.ok, true);
    assert.equal(change.rawBody, "{\"price\":27000}");
    assert.equal(change.rawBody.includes("is_visible"), false);
    assert.equal(describeApprovedUpdatePin({ sku: "", productId: "", price: null, quantity: null }).approved, false);
    const pinned = describeApprovedUpdatePin({ sku: "EXCEL-1", productId: "6ad7963ddd26f959d462f8b1", price: 7000, quantity: null });
    assert.equal(pinned.quantity, null);
    const other = giniApprovedPinChanges(pinned, { price: 6500, quantity: 4 });
    assert.equal(other.rawBody, "{\"price\":7000}");
    assert.equal(other.rawBody.includes("is_visible"), false);
  });

  it("builds a quantity-only or price-only partial JSON body", () => {
    const base = {
      name: "Headphones",
      description: "Noise cancelling",
      sku: "5301ATVN",
      price: 6500,
      quantity: 10,
      security_stock: 1,
      category_id: 1,
      subcategory_id: 10,
      is_visible: 1,
      images: [{ url: "https://cdn.example/a.webp" }],
    };
    const saved = giniPayloadHash(base);
    const quantityOnly = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: { ...base, quantity: 11 },
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(quantityOnly.ok, true);
    assert.deepEqual(quantityOnly.changes, [{ field: "quantity", old: 10, new: 11 }]);
    assert.equal(giniPartialUpdateBody(quantityOnly.changes), '{"quantity":11}');
    const priceOnly = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: { ...base, price: 7000 },
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(giniPartialUpdateBody(priceOnly.changes), '{"price":7000}');
    assert.equal(priceOnly.confirmFullHash, true);
    const both = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: { ...base, price: 7000, quantity: 11 },
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(giniPartialUpdateBody(both.changes), '{"price":7000,"quantity":11}');
    const renamed = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: { ...base, name: "Other" },
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(renamed.ok, false);
    assert.equal(renamed.code, "unsupported_field_change");
    const image = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: { ...base, images: [{ url: "https://cdn.example/b.webp" }] },
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(image.ok, false);
    assert.equal(image.confirmFullHash, false);
    const mixed = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: { ...base, price: 818000, images: [{ url: "https://cdn.example/b.webp" }] },
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(mixed.ok, true);
    assert.equal(mixed.confirmFullHash, false);
    assert.equal(mixed.nextHash, "");
    assert.deepEqual(mixed.changes, [{ field: "price", old: 6500, new: 818000 }]);
    assert.equal(giniPartialUpdateBody(mixed.changes), '{"price":818000}');
    const priceAndName = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: { ...base, price: 7000, name: "Other" },
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(priceAndName.confirmFullHash, false);
    assert.equal(giniPartialUpdateBody(priceAndName.changes), '{"price":7000}');
    const same = explainGiniPriceQuantityChange({
      savedHash: saved,
      currentPayload: base,
      savedPrice: 6500,
      savedQuantity: 10,
    });
    assert.equal(same.code, "unchanged");
    for (const field of GINI_CHANGED_SYNC_FIELDS) assert.equal(GINI_PUT_DOCUMENTED_FIELDS.includes(field), true);
  });

  it("classifies image changes without inventing a missing baseline or sending a file", () => {
    const added = assessGiniImageChange({
      savedImageCount: 1,
      savedImageUrls: ["https://cdn.example/a.webp"],
      currentImageUrls: ["https://cdn.example/a.webp", "https://cdn.example/b.webp"],
    });
    assert.equal(added.status, "added");
    assert.deepEqual(added.added, ["https://cdn.example/b.webp"]);
    assert.equal(added.imageWriteSupported, false);

    const removed = assessGiniImageChange({
      savedImageCount: 2,
      savedImageUrls: ["https://cdn.example/a.webp", "https://cdn.example/b.webp"],
      currentImageUrls: ["https://cdn.example/a.webp"],
    });
    assert.equal(removed.status, "removed");
    assert.deepEqual(removed.removed, ["https://cdn.example/b.webp"]);

    const replaced = assessGiniImageChange({
      savedImageCount: 2,
      savedImageUrls: ["https://cdn.example/a.webp", "https://cdn.example/b.webp"],
      currentImageUrls: ["https://cdn.example/a.webp", "https://cdn.example/c.webp"],
    });
    assert.equal(replaced.status, "replaced_urls");
    assert.deepEqual(replaced.added, ["https://cdn.example/c.webp"]);
    assert.deepEqual(replaced.removed, ["https://cdn.example/b.webp"]);
    assert.deepEqual(replaced.previousImages, ["https://cdn.example/a.webp", "https://cdn.example/b.webp"]);

    const content = assessGiniImageChange({
      savedImageUrls: ["https://cdn.example/a.webp"],
      currentImageUrls: ["https://cdn.example/a.webp"],
      savedContentFingerprints: ["sha-old"],
      currentContentFingerprints: ["sha-new"],
    });
    assert.equal(content.status, "content_changed");
    assert.equal(content.replaced[0].previousFingerprint, "sha-old");
    assert.equal(content.replaced[0].nextFingerprint, "sha-new");
    assert.equal(content.added.length, 0);

    const sameUrl = assessGiniImageChange({
      savedImageCount: 1,
      savedImageUrls: ["https://cdn.example/a.webp"],
      currentImageUrls: ["https://cdn.example/a.webp"],
      hashExplainedByPriceQuantity: true,
    });
    assert.equal(sameUrl.status, "urls_match_content_unverified");
    assert.equal(sameUrl.contentVerified, false);

    const missing = assessGiniImageChange({
      savedImageCount: null,
      currentImageUrls: ["https://cdn.example/a.webp"],
    });
    assert.equal(missing.status, "baseline_missing");
    assert.equal(missing.verificationNeeded, true);
    assert.deepEqual(missing.previousImages, []);
    assert.deepEqual(missing.added, []);

    const countOnly = assessGiniImageChange({
      savedImageCount: 1,
      currentImageUrls: ["https://cdn.example/a.webp", "https://cdn.example/b.webp"],
    });
    assert.equal(countOnly.status, "count_changed_unverified");
    assert.deepEqual(countOnly.added, []);
    assert.deepEqual(countOnly.removed, []);

    const unchanged = assessGiniImageChange({
      savedImageUrls: ["https://cdn.example/a.webp"],
      currentImageUrls: ["https://cdn.example/a.webp"],
      savedContentFingerprints: ["sha-same"],
      currentContentFingerprints: ["sha-same"],
    });
    assert.equal(unchanged.status, "unchanged_urls");
    assert.equal(unchanged.contentVerified, true);
    assert.equal(unchanged.imageWriteSupported, false);

    const order = assessGiniImageChange({
      savedImageUrls: ["https://cdn.example/a.webp", "https://cdn.example/b.webp"],
      currentImageUrls: ["https://cdn.example/b.webp", "https://cdn.example/a.webp"],
    });
    assert.equal(order.status, "order_changed");
    assert.equal(order.orderChanged, true);
    assert.equal(order.orderSupported, false);

    const remote = assessGiniImageChange({
      savedImageUrls: ["https://cdn.example/a.webp"],
      currentImageUrls: ["https://cdn.example/a.webp"],
      remoteImageUrls: ["https://s3.example/products/img1.jpg"],
    });
    assert.equal(remote.remoteConflict, true);
    assert.equal(remote.imageWriteSupported, false);
  });

  it("keeps price and quantity on JSON PUT and leaves image replacement in its own request", () => {
    const signed = signGiniRequest({
      method: "POST",
      path: "/api/v2.0/third-party/products/5301ATVN",
      body: "",
      timestamp: "1700000000",
      clientSecret: SECRET,
    });
    assert.equal(signed.method, "POST");
    assert.equal(signed.body, "");
    assert.equal(signed.signature, crypto.createHmac("sha256", SECRET).update(`POST${signed.path}?1700000000`).digest("hex"));
    assert.equal(signed.signatureVersion, "2");
    const asPut = signGiniRequest({
      method: "PUT",
      path: signed.path,
      body: "",
      timestamp: "1700000000",
      clientSecret: SECRET,
    });
    assert.notEqual(signed.signature, asPut.signature);
    const delayed = classifyGiniImageReplacement({
      previousImages: ["https://s3.example/old.jpg"],
      deleteUrl: "https://s3.example/old.jpg",
      liveImages: ["https://s3.example/old.jpg"],
    });
    assert.equal(delayed.state, "not_applied");
    const updateSource = fs.readFileSync(new URL("./services/giniProductUpdate.js", import.meta.url), "utf8");
    assert.equal(updateSource.includes("images[]"), false);
    assert.equal(updateSource.includes("delete_images"), false);
    assert.equal(updateSource.includes('"POST"'), false);
    assert.equal(updateSource.includes('"DELETE"'), false);
    assert.equal(updateSource.includes('"PATCH"'), false);
  });

  it("rejects any verb other than PUT before a request is sent", async () => {
    await assert.rejects(
      () => performGiniJsonRequest({ method: "POST", path: GINI_PRODUCTS_PATH, rawBody: "{}" }),
      (err) => err.code === "update_method_rejected"
    );
  });
});

describe("GINI changed sync", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("gini-product-update"));
    await Partner.create({ slug: "gini", name: "Gini", isActive: true });
    installFetch();
    await saveGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
    const tested = await testGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
    assert.equal(tested.status, "connected");
  });

  after(async () => {
    resetGiniUpdateForTests();
    disableUpdateWrites();
    setGiniFetch(null);
    await mongoose.disconnect();
    if (memory) await memory.stop();
  });

  beforeEach(async () => {
    resetGiniUpdateForTests();
    setGiniPilotLockForTests(false);
    disableUpdateWrites();
    delete process.env.GINI_BULK_WRITES_ENABLED;
    delete process.env.GINI_ALLOW_LIVE_BULK_WRITES;
    remote = new Map();
    putMode = "ok";
    searchMode = "";
    searchId = "4400";
    searchPrice = 1000;
    searchQuantity = 2;
    searchVisible = 0;
    scriptedProductGets = [];
    installFetch();
    await Promise.all([
      Product.deleteMany({}),
      Commission.deleteMany({}),
      PlatformTaxonomyConfig.deleteMany({ partner: "gini" }),
      GiniSyncJob.deleteMany({}),
      GiniSyncProductResult.deleteMany({}),
      GiniSyncSendState.deleteMany({}),
      GiniChangedPreviewSnapshot.deleteMany({}),
      GiniProductUpdateAudit.deleteMany({}),
      GiniProductUpdateJob.deleteMany({}),
      GiniProductUpdateLock.deleteMany({}),
      Partner.updateOne({ slug: "gini" }, { $set: { isActive: true } }),
    ]);
    if ((await getGiniConnectionPublic()).status !== "connected") {
      await saveGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
      await testGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
    }
    calls = [];
  });

  async function stage(sku, { stock = 10, price = 6500, giniProductId = "801" } = {}) {
    await mapCollection();
    const product = await makeProduct(sku, { stock, price });
    const planned = await payloadFor(product._id);
    await confirmSend(product, planned, giniProductId);
    return { product, planned };
  }

  it("keeps update writes disabled unless both update gates are exactly true", async () => {
    await assert.rejects(
      () => startGiniChangedSync({ confirm: true, sku: "5301ATVN", expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }),
      (err) => err.code === "update_writes_disabled"
    );
    process.env.GINI_BULK_WRITES_ENABLED = "true";
    process.env.GINI_ALLOW_LIVE_BULK_WRITES = "true";
    await assert.rejects(() => startGiniChangedSync({ confirm: true, sku: "5301ATVN", expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }), (err) => err.code === "update_writes_disabled");
    process.env.GINI_UPDATE_WRITES_ENABLED = "true";
    await assert.rejects(() => startGiniChangedSync({ confirm: true, sku: "5301ATVN", expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }), (err) => err.code === "update_writes_disabled");
    process.env.GINI_UPDATE_WRITES_ENABLED = "TRUE";
    process.env.GINI_ALLOW_LIVE_UPDATE_WRITES = "true";
    await assert.rejects(() => startGiniChangedSync({ confirm: true, sku: "5301ATVN", expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }), (err) => err.code === "update_writes_disabled");
    assert.equal(puts().length, 0);
  });

  it("does not update an unchanged product, a bad preview, or a historical SKU", async () => {
    enableUpdateWrites();
    const { product } = await stage("SKU-SAME", { giniProductId: "810" });
    const preview = await runGiniChangedPreview();
    assert.equal(preview.changed, 0);
    await assert.rejects(
      () =>
        startGiniChangedSync({
          confirm: true,
          previewId: preview.previewId,
          previewSignature: preview.previewSignature,
          sku: "SKU-SAME",
          expectedChanges: [{ field: "quantity", old: 10, new: 11 }],
        }),
      (err) => err.code === "pilot_lock_disabled"
    );
    await assert.rejects(
      () => startGiniChangedSync({ confirm: true, previewId: "not-a-preview", previewSignature: "x", sku: "SKU-SAME", expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }),
      (err) => err.code === "pilot_lock_disabled"
    );
    await assert.rejects(
      () => startGiniChangedSync({ confirm: true, sku: "LP-ID141232", expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }),
      (err) => err.code === "historical_sku_unresolved"
    );
    await assert.rejects(
      () => startGiniChangedSync({ confirm: true, sku: "E6310221", expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }),
      (err) => err.code === "historical_sku_unresolved"
    );
    await assert.rejects(
      () => startGiniChangedSync({ confirm: true, scope: "all", sku: product.itemCode, expectedChanges: [{ field: "quantity", old: 10, new: 11 }] }),
      (err) => err.code === "single_product_required"
    );
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-SAME" }).lean()).payloadHash.length > 10, true);
  });

  it("sends one quantity-only PUT and stores the new hash only after the live id matches", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("5301ATVN", { stock: 10, giniProductId: "53011" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const beforeProduct = await Product.findById(product._id).lean();
    const { preview, row } = await changedRow("5301ATVN");
    assert.equal(row.updateEligible, true);
    assert.deepEqual(row.updateChanges, [{ field: "quantity", old: 10, new: 11 }]);
    calls = [];
    await assert.rejects(() => startRow(preview, row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    const state = await GiniSyncSendState.findOne({ sku: "5301ATVN" }).lean();
    assert.equal(state.payloadHash, planned.hash);
    assert.equal(state.giniProductId, "53011");
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
    assert.equal((await Product.findById(product._id).lean()).variants[0].sizes[0].stockQuantity, 11);
    assert.equal((await Product.findById(product._id).lean()).price, beforeProduct.price);
  });

  it("does not upload or delete images when price, stock, and images change together", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("SKU-IMG", { stock: 10, price: 6500, giniProductId: "901" });
    await Product.updateOne(
      { _id: product._id },
      {
        $set: {
          price: 9000,
          "variants.0.sizes.0.stockQuantity": 4,
          "variants.0.images": [
            { url: "/uploads/products/patch.webp", isMain: true },
            { url: "/uploads/products/second.webp", isMain: false },
          ],
        },
      }
    );
    const { preview, row } = await changedRow("SKU-IMG");
    assert.equal(preview.imageWriteSupported, false);
    assert.equal(preview.imageOrderSupported, false);
    assert.equal(row.images.status, "count_changed_unverified");
    assert.equal(row.images.verificationNeeded, true);
    assert.equal(row.images.savedImageCount, 1);
    assert.equal(row.images.currentImageCount, 2);
    assert.deepEqual(row.images.previousImages, []);
    assert.deepEqual(row.images.added, []);
    assert.deepEqual(row.images.removed, []);
    assert.equal(row.updateEligible, true);
    assert.equal(row.imageReplacementBlocked, true);
    assert.equal(row.images.imagePairInferred, false);
    assert.deepEqual(row.images.added, []);
    assert.deepEqual(row.images.removed, []);
    assert.deepEqual(row.updateChanges.map((change) => change.field), ["price", "quantity"]);
    assert.ok(row.changes.some((change) => change.field === "imageCount" && change.old === 1 && change.new === 2));
    calls = [];
    await assert.rejects(
      () =>
        startGiniChangedSync({
          confirm: true,
          previewId: preview.previewId,
          previewSignature: preview.previewSignature,
          sku: "SKU-IMG",
          expectedChanges: [{ field: "quantity", old: 10, new: 4 }],
        }),
      (err) => err.code === "pilot_lock_disabled"
    );
    await assert.rejects(() => startRow(preview, row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.method === "POST" || item.method === "PATCH" || item.method === "DELETE"), false);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-IMG" }).lean()).payloadHash, planned.hash);
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("sends a price-only PUT without quantity or other fields", async () => {
    enableUpdateWrites();
    const { product } = await stage("PRICE-1", { price: 6500, giniProductId: "820" });
    await Product.updateOne({ _id: product._id }, { $set: { price: 9000 } });
    const { preview, row } = await changedRow("PRICE-1");
    assert.deepEqual(row.updateChanges, [{ field: "price", old: 6500, new: 9000 }]);
    calls = [];
    await assert.rejects(() => startRow(preview, row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "PRICE-1" }).lean()).giniProductId, "820");
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("does not send when the live id differs, the product is missing, or the preview hash is stale", async () => {
    enableUpdateWrites();
    const { product } = await stage("SKU-LIVE", { stock: 10, giniProductId: "830" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const first = await changedRow("SKU-LIVE");
    remote.set(giniSkuKey("SKU-LIVE"), { ...remote.get(giniSkuKey("SKU-LIVE")), id: "999" });
    calls = [];
    await assert.rejects(() => startRow(first.preview, first.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-LIVE" }).lean()).payloadHash !== first.row.updateChanges, true);

    remote.set(giniSkuKey("SKU-LIVE"), { id: "830", sku: "SKU-LIVE", price: 6500, quantity: 10 });
    const second = await changedRow("SKU-LIVE");
    remote.delete(giniSkuKey("SKU-LIVE"));
    calls = [];
    await assert.rejects(() => startRow(second.preview, second.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);

    remote.set(giniSkuKey("SKU-LIVE"), { id: "830", sku: "SKU-LIVE", price: 6500, quantity: 10 });
    const third = await changedRow("SKU-LIVE");
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 12 } });
    calls = [];
    await assert.rejects(() => startRow(third.preview, third.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-LIVE" }).lean()).giniProductId, "830");
  });

  it("records authentication and validation failures without a second PUT or a new hash", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("SKU-AUTH", { stock: 10, giniProductId: "840" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 4 } });
    const authPreview = await changedRow("SKU-AUTH");
    putMode = "auth";
    calls = [];
    await assert.rejects(() => startRow(authPreview.preview, authPreview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-AUTH" }).lean()).payloadHash, planned.hash);

    putMode = "rejected";
    const rejectedPreview = await changedRow("SKU-AUTH");
    calls = [];
    await assert.rejects(() => startRow(rejectedPreview.preview, rejectedPreview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-AUTH" }).lean()).payloadHash, planned.hash);
  });

  it("reconciles a lost response before any later PUT", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("SKU-TIME", { stock: 10, giniProductId: "850" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const preview = await changedRow("SKU-TIME");
    putMode = "timeout";
    calls = [];
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-TIME" }).lean()).payloadHash, planned.hash);
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("confirms a lost response from the live product without sending a second PUT", async () => {
    enableUpdateWrites();
    const { product } = await stage("SKU-RECOVER", { stock: 10, giniProductId: "860" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const preview = await changedRow("SKU-RECOVER");
    putMode = "timeout-applied";
    calls = [];
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-RECOVER" }).lean()).giniProductId, "860");
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("does not send again while a lost update is still ambiguous", async () => {
    enableUpdateWrites();
    const { planned } = await stage("SKU-AMBIG", { stock: 10, giniProductId: "870" });
    const product = await Product.findOne({ itemCode: "SKU-AMBIG" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const preview = await changedRow("SKU-AMBIG");
    putMode = "timeout-ambiguous";
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    calls = [];
    putMode = "ok";
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-AMBIG" }).lean()).payloadHash, planned.hash);
  });

  it("waits out a rate limit and does not retry inside the failed attempt", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("SKU-RATE", { stock: 10, giniProductId: "880" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const preview = await changedRow("SKU-RATE");
    putMode = "rate";
    calls = [];
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "SKU-RATE" }).lean()).payloadHash, planned.hash);
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("pauses before the PUT and can resume or stop", async () => {
    enableUpdateWrites();
    const { product } = await stage("SKU-PAUSE", { stock: 10, giniProductId: "890" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const preview = await changedRow("SKU-PAUSE");
    calls = [];
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    await GiniProductUpdateJob.create({
      partner: "gini",
      status: "paused",
      requestSent: false,
      sku: "SKU-PAUSE",
      skuKey: giniSkuKey("SKU-PAUSE"),
      productId: String(product._id),
      giniProductId: "890",
      previewId: preview.preview.previewId,
      previewSignature: preview.preview.previewSignature,
      expectedChanges: preview.row.updateChanges,
    });
    await assert.rejects(() => resumeGiniChangedSync(), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("does not run a second update while one is in progress", async () => {
    enableUpdateWrites();
    const { product } = await stage("SKU-ONCE", { stock: 10, giniProductId: "900" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const preview = await changedRow("SKU-ONCE");
    calls = [];
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("keeps confirmed price and quantity after a successful update without rewriting create history", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("LIFE-10", { stock: 10, price: 6500, giniProductId: "910" });
    await Product.updateOne({ _id: product._id }, { $set: { "variants.0.sizes.0.stockQuantity": 11 } });
    const first = await changedRow("LIFE-10");
    assert.deepEqual(first.row.updateChanges, [{ field: "quantity", old: 10, new: 11 }]);
    calls = [];
    await assert.rejects(() => startRow(first.preview, first.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    const created = await GiniSyncProductResult.findOne({ sku: "LIFE-10", classification: "CREATED" }).lean();
    assert.equal(created.payloadHash, planned.hash);
    assert.equal(created.quantity, 10);
    assert.equal(created.giniPrice, planned.price);
    assert.equal(created.imageCount, 1);
    const confirmed = await GiniSyncSendState.findOne({ sku: "LIFE-10" }).lean();
    assert.equal(confirmed.payloadHash, planned.hash);
    assert.equal(confirmed.giniProductId, "910");
    assert.equal(confirmed.jobId, "confirmed-full-sync");
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("sends one price PUT for a same-count image change and leaves that image pending", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("5301ATVN", { price: 818500, stock: 10, giniProductId: "53011" });
    await Product.updateOne(
      { _id: product._id },
      { $set: { price: 818000, "variants.0.images": [{ url: "/uploads/products/next.webp", isMain: true }] } }
    );
    const first = await changedRow("5301ATVN");
    const second = await changedRow("5301ATVN");
    assert.equal(first.preview.sentToGini, 0);
    assert.equal(second.preview.sentToGini, 0);
    assert.deepEqual(first.row.updateChanges, second.row.updateChanges);
    assert.equal(first.row.updateEligible, true);
    assert.deepEqual(first.row.updateChanges, [{ field: "price", old: 818500, new: 818000 }]);
    assert.equal(first.row.images.status, "unattributed_unverified");
    assert.equal(first.row.images.verificationNeeded, true);
    assert.equal(first.row.images.selectionRequired, true);
    assert.equal(first.row.images.imagePairInferred, false);
    assert.equal(first.row.images.savedImageCount, 1);
    assert.equal(first.row.images.currentImageCount, 1);
    assert.deepEqual(first.row.images.previousImages, []);
    assert.deepEqual(first.row.images.added, []);
    assert.deepEqual(first.row.images.removed, []);
    assert.equal(first.row.imageReplacementBlocked, true);
    assert.equal(first.row.imageReplacementBlocker, "unrelated_field_unsynced");
    calls = [];
    await assert.rejects(() => startRow(first.preview, first.row), (err) => err.code === "pilot_lock_disabled");
    await assert.rejects(() => startRow(second.preview, second.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.method === "POST" || item.method === "PATCH" || item.method === "DELETE"), false);
    const state = await GiniSyncSendState.findOne({ sku: "5301ATVN" }).lean();
    assert.equal(state.payloadHash, planned.hash);
    assert.equal(state.giniProductId, "53011");
    const created = await GiniSyncProductResult.findOne({ sku: "5301ATVN", classification: "CREATED" }).lean();
    assert.equal(created.payloadHash, planned.hash);
    assert.equal(created.giniPrice, 818500);
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
  });

  it("a failed price update leaves the mixed price and image change pending", async () => {
    enableUpdateWrites();
    const { product, planned } = await stage("5301ATVN", { price: 818500, stock: 4, giniProductId: "53011" });
    await Product.updateOne(
      { _id: product._id },
      { $set: { price: 818000, "variants.0.images": [{ url: "/uploads/products/next.webp", isMain: true }] } }
    );
    const preview = await changedRow("5301ATVN");
    putMode = "rejected";
    calls = [];
    await assert.rejects(() => startRow(preview.preview, preview.row), (err) => err.code === "pilot_lock_disabled");
    assert.equal(puts().length, 0);
    const state = await GiniSyncSendState.findOne({ sku: "5301ATVN" }).lean();
    assert.equal(state.payloadHash, planned.hash);
    assert.equal(state.lastUpdateAuditId || "", "");
    assert.equal(await GiniProductUpdateAudit.countDocuments({ sku: "5301ATVN", requestSent: true }), 0);
    const created = await GiniSyncProductResult.findOne({ sku: "5301ATVN", classification: "CREATED" }).lean();
    assert.equal(created.giniPrice, 818500);
    assert.equal(created.payloadHash, planned.hash);
    const still = await changedRow("5301ATVN");
    assert.equal(still.row.updateEligible, true);
    assert.deepEqual(still.row.updateChanges, [{ field: "price", old: 818500, new: 818000 }]);
    assert.equal(still.row.images.verificationNeeded, true);
    assert.equal(still.row.images.selectionRequired, true);
    assert.equal(still.row.imageReplacementBlocked, true);
    assert.equal(still.preview.sentToGini, 0);
    calls = [];
    const repeated = await runGiniChangedPreview();
    assert.equal(repeated.sentToGini, 0);
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.method === "POST" || item.method === "PATCH" || item.method === "DELETE"), false);
  });

  it("updates one Excel SKU from an exact remote match and keeps visibility", async () => {
    enableUpdateWrites();
    setGiniPilotLockForTests(true);
    const product = await makeProduct("EXCEL-1", { price: 6500, stock: 4 });
    setGiniApprovedUpdatePinForTests({
      sku: "EXCEL-1",
      productId: String(product._id),
      price: 7000,
      quantity: null,
    });
    remote.set(giniSkuKey("EXCEL-1"), { id: "4400", sku: "EXCEL-1", price: 6500, quantity: 4, is_visible: 0 });
    calls = [];
    const updated = await startGiniChangedSync({
      confirm: true,
      sku: "EXCEL-1",
      expectedChanges: [{ field: "price", old: 6500, new: 7000 }],
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.sentToGini, 1);
    assert.equal(updated.giniProductId, "4400");
    assert.equal(puts().length, 1);
    assert.equal(puts()[0].body, "{\"price\":7000}");
    assert.equal(String(puts()[0].body).includes("is_visible"), false);
    const saved = await GiniSyncSendState.findOne({ sku: "EXCEL-1" }).lean();
    assert.equal(saved.giniProductId, "4400");
    assert.equal(saved.productId, String(product._id));
    assert.equal(remote.get(giniSkuKey("EXCEL-1")).is_visible, 0);
    assert.equal(remote.get(giniSkuKey("EXCEL-1")).quantity, 4);
  });

  it("adopts an Excel id found only by exact SKU search", async () => {
    enableUpdateWrites();
    setGiniPilotLockForTests(true);
    const product = await makeProduct("EXCEL-SEARCH", { price: 1000, stock: 2 });
    searchMode = "one";
    searchId = "4410";
    searchPrice = 1000;
    searchQuantity = 2;
    searchVisible = 1;
    setGiniApprovedUpdatePinForTests({
      sku: "EXCEL-SEARCH",
      productId: String(product._id),
      price: null,
      quantity: 5,
    });
    calls = [];
    const updated = await startGiniChangedSync({
      confirm: true,
      sku: "EXCEL-SEARCH",
      expectedChanges: [{ field: "quantity", old: 2, new: 5 }],
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.giniProductId, "4410");
    assert.equal(puts().length, 1);
    assert.equal(puts()[0].body, "{\"quantity\":5}");
    assert.equal(remote.get(giniSkuKey("EXCEL-SEARCH")).is_visible, 1);
    assert.equal(remote.get(giniSkuKey("EXCEL-SEARCH")).price, 1000);
  });

  it("refuses a second owner, a second remote id, a saved id conflict, and a visibility change", async () => {
    enableUpdateWrites();
    setGiniPilotLockForTests(true);
    const product = await makeProduct("EXCEL-DUP", { price: 1000, stock: 2 });
    await makeProduct("EXCEL-DUP", { price: 1000, stock: 2 });
    setGiniApprovedUpdatePinForTests({
      sku: "EXCEL-DUP",
      productId: String(product._id),
      price: 1200,
      quantity: null,
    });
    remote.set(giniSkuKey("EXCEL-DUP"), { id: "4500", sku: "EXCEL-DUP", price: 1000, quantity: 2, is_visible: 1 });
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: "EXCEL-DUP",
        expectedChanges: [{ field: "price", old: 1000, new: 1200 }],
      }),
      (err) => err.code === "duplicate_brownstore_sku"
    );
    assert.equal(puts().length, 0);

    await Product.deleteMany({ itemCode: "EXCEL-DUP" });
    const sole = await makeProduct("EXCEL-DUP", { price: 1000, stock: 2 });
    setGiniApprovedUpdatePinForTests({
      sku: "EXCEL-DUP",
      productId: String(sole._id),
      price: 1200,
      quantity: null,
    });
    remote.delete(giniSkuKey("EXCEL-DUP"));
    searchMode = "duplicate";
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: "EXCEL-DUP",
        expectedChanges: [{ field: "price", old: 1000, new: 1200 }],
      }),
      (err) => err.code === "duplicate_remote_sku"
    );
    assert.equal(puts().length, 0);

    searchMode = "";
    remote.set(giniSkuKey("EXCEL-DUP"), { id: "4500", sku: "EXCEL-DUP", price: 1000, quantity: 2, is_visible: 1 });
    await GiniSyncSendState.create({
      partner: "gini",
      productId: String(sole._id),
      sku: "EXCEL-DUP",
      skuKey: giniSkuKey("EXCEL-DUP"),
      giniProductId: "1111",
      payloadHash: "kept",
      jobId: "older-job",
      confirmedAt: new Date(),
    });
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: "EXCEL-DUP",
        expectedChanges: [{ field: "price", old: 1000, new: 1200 }],
      }),
      (err) => err.code === "confirmed_send_id_mismatch"
    );
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: "EXCEL-DUP" }).lean()).giniProductId, "1111");

    await GiniSyncSendState.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    putMode = "visibility";
    const drifted = await startGiniChangedSync({
      confirm: true,
      sku: "EXCEL-DUP",
      expectedChanges: [{ field: "price", old: 1000, new: 1200 }],
    });
    assert.equal(drifted.ok, false);
    assert.equal(drifted.code, "visibility_changed");
    assert.equal(puts().length, 1);
    assert.equal(calls.filter((item) => item.method === "PUT").length, 1);
  });

  const PILOT_SKU = "(TMODELT364GF01)";
  const PILOT_PRODUCT = "6ad097eb9361aa64a9bfe3de";

  function pilotRow(overrides = {}) {
    return {
      id: "595503",
      sku: PILOT_SKU,
      price: 29000,
      quantity: 1,
      is_visible: 0,
      ...overrides,
    };
  }

  async function stagePinnedPilot(overrides) {
    enableUpdateWrites();
    setGiniPilotLockForTests(true);
    await makeProduct(PILOT_SKU, { _id: PILOT_PRODUCT, stock: 1, price: 27000 });
    remote.set(giniSkuKey(PILOT_SKU), pilotRow(overrides));
    calls = [];
  }

  function startPinnedPilot(expectedChanges = [{ field: "price", old: 29000, new: 27000 }]) {
    return startGiniChangedSync({ confirm: true, sku: PILOT_SKU, expectedChanges });
  }

  function assertNoPut() {
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.method === "PUT" || item.method === "POST" || item.method === "PATCH" || item.method === "DELETE"), false);
  }

  it("refuses a pinned pre-PUT SKU, price, quantity, or visibility mismatch without sending", async () => {
    const cases = [
      [{ sku: "OTHER-SKU" }, "pilot_live_sku_mismatch"],
      [{ price: 28000 }, "pilot_live_price_mismatch"],
      [{ quantity: 2 }, "pilot_live_quantity_mismatch"],
      [{ is_visible: 1 }, "pilot_live_visibility_mismatch"],
    ];
    for (const [overrides, code] of cases) {
      await Product.deleteMany({});
      await GiniSyncSendState.deleteMany({});
      await GiniProductUpdateJob.deleteMany({});
      await GiniProductUpdateLock.deleteMany({});
      await GiniProductUpdateAudit.deleteMany({});
      await stagePinnedPilot(overrides);
      await assert.rejects(() => startPinnedPilot(), (err) => err.code === code);
      assertNoPut();
    }
  });

  it("refuses a different or missing remote id for the pinned GET without sending", async () => {
    await stagePinnedPilot();
    scriptedProductGets = [{ status: 200, body: { data: pilotRow({ id: "111111" }) } }];
    await assert.rejects(() => startPinnedPilot(), (err) => err.code === "pilot_live_id_mismatch");
    assertNoPut();

    await Product.deleteMany({});
    await GiniSyncSendState.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await stagePinnedPilot();
    scriptedProductGets = [{ status: 404, body: { message: "Product not found." } }];
    await assert.rejects(() => startPinnedPilot(), (err) => err.code === "confirmed_send_missing");
    assertNoPut();
  });

  it("refuses a malformed pinned product, including stock used in place of quantity", async () => {
    const bodies = [
      { data: { id: "595503", sku: PILOT_SKU, price: "29000", quantity: 1, is_visible: 0 } },
      { data: { id: "595503", sku: PILOT_SKU, price: 29000, stock: 1, is_visible: 0 } },
      { data: { id: "595503", sku: PILOT_SKU, price: 29000, quantity: 1, isVisible: 0 } },
      { data: [{ id: "595503", sku: PILOT_SKU, price: 29000, quantity: 1, is_visible: 0 }] },
    ];
    for (const body of bodies) {
      await Product.deleteMany({});
      await GiniSyncSendState.deleteMany({});
      await GiniProductUpdateJob.deleteMany({});
      await GiniProductUpdateLock.deleteMany({});
      scriptedProductGets = [{ status: 200, body }];
      await stagePinnedPilot();
      scriptedProductGets = [{ status: 200, body }];
      await assert.rejects(() => startPinnedPilot(), (err) => err.code === "pilot_live_unverified");
      assertNoPut();
    }
  });

  it("sends one price-only PUT to remote id 595503 and confirms the follow-up read", async () => {
    await stagePinnedPilot();
    const updated = await startPinnedPilot();
    assert.equal(updated.ok, true);
    assert.equal(updated.sentToGini, 1);
    assert.equal(updated.giniProductId, "595503");
    assert.equal(puts().length, 1);
    assert.equal(puts()[0].body, "{\"price\":27000}");
    assert.equal(puts()[0].url.endsWith("/api/v2.0/third-party/products/595503"), true);
    assert.equal(puts()[0].url.includes(PILOT_SKU), false);
    assert.equal(calls.filter((item) => item.method === "PUT").length, 1);
    const live = remote.get(giniSkuKey(PILOT_SKU));
    assert.equal(live.price, 27000);
    assert.equal(live.quantity, 1);
    assert.equal(live.is_visible, 0);
    assert.equal(live.id, "595503");
    const gets = calls.filter((item) => item.method === "GET" && item.url.includes("/products/595503"));
    assert.equal(gets.length, 2);
  });

  it("does not retry when the confirming read mismatches the pinned product", async () => {
    await stagePinnedPilot();
    putMode = "visibility";
    const drifted = await startPinnedPilot();
    assert.equal(drifted.ok, false);
    assert.equal(drifted.sentToGini, 1);
    assert.equal(drifted.code, "pilot_live_visibility_mismatch");
    assert.equal(drifted.message.includes("The PUT may already have occurred"), true);
    assert.equal(drifted.message.includes("No retry"), true);
    assert.equal(puts().length, 1);
    assert.equal(puts()[0].body, "{\"price\":27000}");
    assert.equal(calls.filter((item) => item.method === "PUT").length, 1);
    assert.equal(remote.get(giniSkuKey(PILOT_SKU)).is_visible, 1);
  });

  it("keeps a completed pilot refused when it is written into the new pin", async () => {
    enableUpdateWrites();
    setGiniPilotLockForTests(true);
    setGiniApprovedUpdatePinForTests({
      sku: GINI_COMPLETED_TSF01_UPDATE.sku,
      productId: GINI_COMPLETED_TSF01_UPDATE.productId,
      price: 400000,
      quantity: null,
    });
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: GINI_COMPLETED_TSF01_UPDATE.sku,
        expectedChanges: [{ field: "price", old: 381000, new: 400000 }],
      }),
      (err) => err.code === "completed_pilot_replay_refused"
    );
    assert.equal(puts().length, 0);
  });

  const QUANTITY_SKU = "ZJP00.000BK";
  const QUANTITY_PRODUCT = "6aae476f023c0be610d48024";
  const QUANTITY_GINI = "570278";
  const QUANTITY_BODY = "{\"price\":51000,\"quantity\":7}";
  const QUANTITY_CHANGES = [
    { field: "price", old: 43250, new: 51000 },
    { field: "quantity", old: 10, new: 7 },
  ];

  async function stageQuantityPilot(remoteOverrides = {}) {
    enableUpdateWrites();
    setGiniPilotLockForTests(true);
    await makeProduct(QUANTITY_SKU, { _id: QUANTITY_PRODUCT, price: 51000, stock: 7 });
    await GiniSyncSendState.create({
      partner: "gini",
      productId: QUANTITY_PRODUCT,
      sku: QUANTITY_SKU,
      skuKey: giniSkuKey(QUANTITY_SKU),
      giniProductId: QUANTITY_GINI,
      payloadHash: "frozen-hash-not-advanced",
      jobId: "existing-create",
      confirmedAt: new Date(),
    });
    remote.set(giniSkuKey(QUANTITY_SKU), {
      id: QUANTITY_GINI,
      sku: QUANTITY_SKU,
      price: 43250,
      quantity: 10,
      is_visible: 1,
      ...remoteOverrides,
    });
    calls = [];
  }

  function startQuantityPilot(expectedChanges = QUANTITY_CHANGES) {
    return startGiniChangedSync({ confirm: true, sku: QUANTITY_SKU, expectedChanges });
  }

  it("sends one price-and-quantity PUT to remote id 570278 and keeps the read visibility", async () => {
    await stageQuantityPilot();
    const updated = await startQuantityPilot();
    assert.equal(updated.ok, true);
    assert.equal(updated.sentToGini, 1);
    assert.equal(updated.giniProductId, QUANTITY_GINI);
    assert.equal(puts().length, 1);
    assert.equal(puts()[0].body, QUANTITY_BODY);
    assert.equal(String(puts()[0].body).includes("is_visible"), false);
    assert.equal(puts()[0].url.endsWith("/api/v2.0/third-party/products/570278"), true);
    assert.equal(puts()[0].url.includes(QUANTITY_SKU), false);
    assert.equal(headerValue(puts()[0].headers, "X-SIGNATURE-VERSION"), "2");
    assert.equal(calls.filter((item) => item.method === "PUT").length, 1);
    const live = remote.get(giniSkuKey(QUANTITY_SKU));
    assert.equal(live.price, 51000);
    assert.equal(live.quantity, 7);
    assert.equal(live.is_visible, 1);
    assert.equal(live.id, QUANTITY_GINI);
    const state = await GiniSyncSendState.findOne({ sku: QUANTITY_SKU }).lean();
    assert.equal(state.payloadHash, "frozen-hash-not-advanced");
    assert.equal(state.giniProductId, QUANTITY_GINI);
    const audit = await GiniProductUpdateAudit.findOne({ sku: QUANTITY_SKU }).lean();
    assert.equal(audit.confirmsPayloadHash, false);
    assert.equal(audit.nextPayloadHash, "");
    assert.equal(audit.method, "PUT");
    assert.equal(audit.path, "/api/v2.0/third-party/products/570278");
  });

  it("refuses the price-and-quantity pilot for the wrong live values, commission, stock, owner, or send-state", async () => {
    await stageQuantityPilot({ price: 40000 });
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "pilot_live_price_mismatch");
    assertNoPut();

    await Product.deleteMany({});
    await GiniSyncSendState.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await stageQuantityPilot({ quantity: 4 });
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "pilot_live_quantity_mismatch");
    assertNoPut();

    await Product.deleteMany({});
    await GiniSyncSendState.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await stageQuantityPilot();
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 10, isActive: true });
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "pilot_price_mismatch");
    assertNoPut();

    await Commission.deleteMany({});
    await Product.updateOne({ _id: QUANTITY_PRODUCT }, { $set: { "variants.0.sizes.0.stockQuantity": 8 } });
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "pilot_stock_mismatch");
    assertNoPut();

    await Product.updateOne({ _id: QUANTITY_PRODUCT }, { $set: { "variants.0.sizes.0.stockQuantity": 7 } });
    await makeProduct(QUANTITY_SKU, { price: 51000, stock: 7 });
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "duplicate_brownstore_sku");
    assertNoPut();

    await Product.deleteMany({ _id: { $ne: QUANTITY_PRODUCT } });
    await GiniSyncSendState.updateOne({ productId: QUANTITY_PRODUCT }, { $set: { giniProductId: "111111" } });
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "confirmed_send_id_mismatch");
    assertNoPut();

    await GiniSyncSendState.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "confirmed_send_missing");
    assertNoPut();
  });

  it("rejects every other SKU and does not replay a finished or uncertain pilot", async () => {
    enableUpdateWrites();
    setGiniPilotLockForTests(true);
    for (const sku of ["11819", "8096", "EXCEL-1"]) {
      await assert.rejects(
        () => startGiniChangedSync({
          confirm: true,
          sku,
          expectedChanges: QUANTITY_CHANGES,
        }),
        (err) => err.code === "pilot_sku_not_allowed" || err.code === "historical_pilot_replay_refused" || err.code === "completed_pilot_replay_refused" || err.code === "blocked_pilot_replay_refused"
      );
    }
    for (const sku of [GINI_HISTORICAL_PILOT_UPDATE.sku, GINI_BLOCKED_PILOT_UPDATE.sku, GINI_COMPLETED_PILOT_UPDATE.sku, GINI_COMPLETED_TSF01_UPDATE.sku]) {
      await assert.rejects(
        () => startGiniChangedSync({ confirm: true, sku, expectedChanges: QUANTITY_CHANGES }),
        (err) => err.code === "historical_pilot_replay_refused" || err.code === "blocked_pilot_replay_refused" || err.code === "completed_pilot_replay_refused"
      );
    }
    await stageQuantityPilot();
    await GiniProductUpdateAudit.create({
      partner: "gini",
      sku: QUANTITY_SKU,
      skuKey: giniSkuKey(QUANTITY_SKU),
      giniProductId: QUANTITY_GINI,
      method: "PUT",
      status: "uncertain",
      requestSent: true,
      confirmsPayloadHash: false,
    });
    calls = [];
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "update_uncertain");
    assertNoPut();
  });

  it("does not send the price-and-quantity pilot unless both update gates are true and foreign gates are off", async () => {
    await stageQuantityPilot();
    disableUpdateWrites();
    process.env.GINI_UPDATE_WRITES_ENABLED = "true";
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "update_writes_disabled");
    assertNoPut();
    enableUpdateWrites();
    process.env.GINI_BULK_WRITES_ENABLED = "true";
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await assert.rejects(() => startQuantityPilot(), (err) => err.code === "foreign_write_gate");
    assertNoPut();
    delete process.env.GINI_BULK_WRITES_ENABLED;
  });

  it("does not send a second PUT when the price-and-quantity confirmation is lost or mismatched", async () => {
    await stageQuantityPilot();
    putMode = "timeout";
    const lost = await startQuantityPilot();
    assert.equal(lost.ok, false);
    assert.equal(lost.sentToGini, 1);
    assert.equal(puts().length, 1);
    assert.equal(remote.get(giniSkuKey(QUANTITY_SKU)).price, 43250);
    assert.equal(remote.get(giniSkuKey(QUANTITY_SKU)).quantity, 10);
    assert.equal((await GiniSyncSendState.findOne({ sku: QUANTITY_SKU }).lean()).payloadHash, "frozen-hash-not-advanced");

    await Product.deleteMany({});
    await GiniSyncSendState.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await GiniProductUpdateAudit.deleteMany({});
    await stageQuantityPilot();
    putMode = "timeout-applied";
    const recovered = await startQuantityPilot();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.sentToGini, 1);
    assert.equal(puts().length, 1);
    assert.equal(remote.get(giniSkuKey(QUANTITY_SKU)).is_visible, 1);
    assert.equal((await GiniSyncSendState.findOne({ sku: QUANTITY_SKU }).lean()).payloadHash, "frozen-hash-not-advanced");

    await Product.deleteMany({});
    await GiniSyncSendState.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    await GiniProductUpdateAudit.deleteMany({});
    await stageQuantityPilot();
    putMode = "visibility";
    const drifted = await startQuantityPilot();
    assert.equal(drifted.ok, false);
    assert.equal(drifted.sentToGini, 1);
    assert.equal(drifted.code, "pilot_live_visibility_mismatch");
    assert.equal(puts().length, 1);
    assert.equal(calls.filter((item) => item.method === "PUT").length, 1);
  });

  it("does not enable update gates in source or environment files", () => {
    const source = fs.readFileSync(new URL("./services/giniProductUpdate.js", import.meta.url), "utf8");
    const page = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniSyncAll.jsx", import.meta.url), "utf8");
    assert.equal(source.includes('method: "POST"'), false);
    assert.equal(source.includes('method: "DELETE"'), false);
    assert.equal(source.includes('method: "PATCH"'), false);
    assert.equal(source.includes('method: "PUT"'), true);
    assert.equal(page.includes('scope: "changed"'), false);
    assert.equal(page.includes("process.env"), false);
    for (const name of ["../.env", "../.env.local", "../.env.example", "./.env", "./.env.local", "./.env.example"]) {
      const file = new URL(name, import.meta.url);
      if (!fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      assert.equal(/GINI_UPDATE_WRITES_ENABLED\s*=\s*true/.test(text), false);
      assert.equal(/GINI_ALLOW_LIVE_UPDATE_WRITES\s*=\s*true/.test(text), false);
    }
  });
});
