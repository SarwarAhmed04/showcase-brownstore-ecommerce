import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { createGiniPrimaryTestAdmin } from "./utils/giniTestAdmin.js";
import { Partner } from "./models/Partner.js";
import { Product } from "./models/Product.js";
import { Commission } from "./models/Commission.js";
import { PlatformTaxonomyConfig } from "./models/PlatformTaxonomyConfig.js";
import { GiniChangedPreviewJob } from "./models/GiniChangedPreviewJob.js";
import { GiniChangedPreviewSnapshot } from "./models/GiniChangedPreviewSnapshot.js";
import { GiniSyncProductResult } from "./models/GiniSyncProductResult.js";
import { GiniSyncSendState } from "./models/GiniSyncSendState.js";
import { GINI_CATEGORIES_PATH, GINI_PING_PATH } from "./utils/giniSigner.js";
import { GINI_DEFAULT_BASE_URL, setGiniFetch } from "./services/giniConnection.js";
import { partnerPricePreview } from "./utils/partnerCatalog.js";
import { toResolvedProduct } from "./utils/productView.js";
import { loadEligibilityContext, taxonomyValuesForProduct } from "./utils/platformTaxonomy.js";
import { GINI_PRODUCTS_PATH, giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { buildGiniPlanFromParts, giniPayloadHash, mappingFromTree } from "./utils/giniSyncEvaluate.js";
import { normalizeGiniCategories } from "./utils/giniCategoryTree.js";
import { GINI_CHANGED_PREVIEW_TTL_MS, giniChangedPreviewSignature } from "./utils/giniProductUpdateContract.js";
import {
  SINGLE_SKU_CHANGED_PREVIEW,
  changedPreviewSnapshotUsable,
  resetGiniBulkForTests,
  singleSkuChangedPreviewDecision,
} from "./services/giniSyncAll.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-single-sku-preview-test-secret";

const TARGET = SINGLE_SKU_CHANGED_PREVIEW;
const CLIENT_ID = "gini-single-sku-preview-client";
const SECRET = "gini-single-sku-preview-secret-not-for-the-browser";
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
const SINGLE_PATH = "/api/admin/platforms/gini/sync-all/changed-preview/single";

let memory;
let server;
let token;
let calls;
let remote;

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use("/api/admin", adminRouter);
  return instance;
}

function listen(instance) {
  return new Promise((resolve) => {
    const running = instance.listen(0, "127.0.0.1", () => resolve(running));
  });
}

function mockResponse(status, body) {
  const text = JSON.stringify(body);
  const headers = { "content-type": "application/json" };
  return { status, headers: { get: (name) => headers[String(name).toLowerCase()] ?? null }, async text() { return text; } };
}

function installFetch() {
  calls = [];
  setGiniFetch(async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    const target = String(url);
    calls.push({ method, url: target });
    if (method !== "GET") throw new Error(`GINI write attempted: ${method} ${target}`);
    if (target.endsWith(GINI_PING_PATH)) return mockResponse(200, { data: { ok: true } });
    if (target.split("?")[0].endsWith(GINI_CATEGORIES_PATH)) return mockResponse(200, LIVE_TREE);
    if (target.includes("/products/")) {
      const sku = decodeURIComponent(target.split("/products/")[1].split("?")[0]);
      const found = remote.get(giniSkuKey(sku));
      if (found) return mockResponse(200, { data: { id: found.id, sku: found.sku, price: 2250, quantity: 20 } });
      return mockResponse(404, { message: "Product not found." });
    }
    if (target.includes("/products?")) return mockResponse(200, { data: [], meta: { last_page: 1, total: 0 } });
    throw new Error(`unexpected ${target}`);
  });
}

async function call(method, urlPath, { body, auth = true } = {}) {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json };
}

function targetBody(extra = {}) {
  return {
    sku: TARGET.sku,
    productId: TARGET.productId,
    giniProductId: TARGET.giniProductId,
    ...extra,
  };
}

async function makeProduct(itemCode, id, overrides = {}) {
  return Product.create({
    _id: id,
    ibsherId: overrides.ibsherId || `ibs-${crypto.randomBytes(4).toString("hex")}`,
    itemCode,
    name: { en: `${itemCode} name`, ar: `${itemCode} اسم`, ku: itemCode },
    description: { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
    price: overrides.price === undefined ? TARGET.plannedPrice : overrides.price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    isActive: overrides.isActive !== false,
    variants: [
      {
        color: { en: "blue", ar: "", ku: "" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: overrides.stock === undefined ? TARGET.quantity : overrides.stock }],
      },
    ],
  });
}

async function mapCollection() {
  await PlatformTaxonomyConfig.findOneAndUpdate(
    { partner: "gini", brownCollectionId: "col-acne" },
    { $set: { values: { categoryId: "1", categoryName: "Home", subcategoryId: "10", subcategoryName: "Blenders" } } },
    { upsert: true }
  );
}

async function currentPlan(productId) {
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
  return plan;
}

async function confirmSend(product, { giniProductId = TARGET.giniProductId, payloadHash, price = TARGET.confirmedPrice, quantity = TARGET.quantity, imageCount = 1 }) {
  await GiniSyncSendState.create({
    partner: "gini",
    productId: String(product._id),
    sku: product.itemCode,
    skuKey: giniSkuKey(product.itemCode),
    giniProductId,
    payloadHash,
    jobId: "confirmed-single-sku",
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
    giniPrice: price,
    quantity,
    imageCount,
    payloadHash,
  });
}

async function preparePilot({ price = TARGET.plannedPrice, stock = TARGET.quantity, liveId = TARGET.giniProductId, savedHash } = {}) {
  await mapCollection();
  const product = await makeProduct(TARGET.sku, TARGET.productId, { price, stock });
  const plan = await currentPlan(product._id);
  const restored = { ...plan.payloadPreview, price: TARGET.confirmedPrice, quantity: TARGET.quantity };
  const hash = savedHash === undefined ? giniPayloadHash(restored) : savedHash;
  await confirmSend(product, { payloadHash: hash, imageCount: plan.imageCount });
  remote.set(giniSkuKey(TARGET.sku), { id: liveId, sku: TARGET.sku });
  return { product, plan, hash };
}

describe("single-SKU Changed Preview contract", () => {
  it("keeps the full Changed Preview route unchanged and does not start a product update", () => {
    const routes = fs.readFileSync(new URL("./routes/giniConnection.js", import.meta.url), "utf8");
    const syncAll = fs.readFileSync(new URL("./services/giniSyncAll.js", import.meta.url), "utf8");
    const fullRoute = routes.slice(
      routes.indexOf('"/platforms/gini/sync-all/changed-preview"'),
      routes.indexOf('"/platforms/gini/sync-all/changed-preview/single"')
    );
    assert.match(fullRoute, /startGiniChangedPreview\(\)/);
    assert.equal(fullRoute.includes("startGiniSingleSkuChangedPreview"), false);
    const singleSku = syncAll.slice(
      syncAll.indexOf("export async function startGiniSingleSkuChangedPreview"),
      syncAll.indexOf("async function scanChangedPreview")
    );
    assert.equal(singleSku.includes("startGiniChangedSync"), false);
    assert.equal(singleSku.includes("buildSkuOwnerIndex"), false);
    assert.equal(singleSku.includes("GiniChangedPreviewJob"), false);
    assert.equal(/Product\.(update|updateOne|updateMany|findOneAndUpdate|delete|deleteMany)/.test(singleSku), false);
    assert.equal(/GiniSyncSendState\.(update|delete)/.test(singleSku), false);
    const rejected = singleSkuChangedPreviewDecision({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      classification: "CHANGED",
      identityMatched: true,
      updateEligible: true,
      updateChanges: [{ field: "price", old: 2250, new: 0 }],
      changes: [],
    }, { quantity: 20 });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "price_values_mismatch");
  });
});

describe("GINI single-SKU changed preview", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("gini-single-sku-preview"));
    token = (await createGiniPrimaryTestAdmin()).token;
    await Partner.create({ slug: "gini", name: "Gini", isActive: true });
    server = await listen(app());
    installFetch();
    await call("PUT", "/api/admin/platforms/gini/connection", {
      body: { baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET },
    });
    const tested = await call("POST", "/api/admin/platforms/gini/connection/test", {
      body: { baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET },
    });
    assert.equal(tested.json.status, "connected");
  });

  after(async () => {
    resetGiniBulkForTests();
    setGiniFetch(null);
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (memory) await memory.stop();
  });

  beforeEach(async () => {
    resetGiniBulkForTests();
    remote = new Map();
    installFetch();
    await Promise.all([
      Product.deleteMany({}),
      Commission.deleteMany({}),
      PlatformTaxonomyConfig.deleteMany({ partner: "gini" }),
      GiniSyncSendState.deleteMany({}),
      GiniSyncProductResult.deleteMany({}),
      GiniChangedPreviewSnapshot.deleteMany({}),
      GiniChangedPreviewJob.deleteMany({}),
    ]);
  });

  it("saves one signed snapshot for the exact price change and leaves every other record unchanged", async () => {
    const other = await makeProduct("OTHER-SKU", new mongoose.Types.ObjectId(), { price: 9000, stock: 4 });
    await confirmSend(other, { giniProductId: "777", payloadHash: "other-hash", price: 9000, quantity: 4, imageCount: 1 });
    const existing = await GiniChangedPreviewJob.create({ partner: "gini", status: "preview", previewId: "existing-preview", previewSignature: "existing-signature" });
    const { hash } = await preparePilot();
    calls = [];
    const response = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.classification, "CHANGED");
    assert.equal(response.json.updateEligible, true);
    assert.equal(response.json.identityMatched, true);
    assert.deepEqual(response.json.updateChanges, [{ field: "price", old: 2250, new: 2500 }]);
    assert.equal(response.json.quantity, 20);
    assert.equal(response.json.sendAuthorized, false);
    assert.equal(response.json.sentToGini, 0);
    assert.equal(response.json.giniWrites, 0);
    assert.equal(calls.every((item) => item.method === "GET"), true);
    assert.equal(calls.some((item) => item.url.includes("OTHER-SKU")), false);
    const snapshot = await GiniChangedPreviewSnapshot.findById(response.json.previewId).lean();
    assert.equal(snapshot.rows.length, 1);
    assert.equal(snapshot.rows[0].sku, TARGET.sku);
    assert.equal(giniChangedPreviewSignature(snapshot.rows), snapshot.signature);
    assert.equal(changedPreviewSnapshotUsable(snapshot), true);
    assert.equal(snapshot.signature, response.json.previewSignature);
    const remaining = new Date(snapshot.expiresAt).getTime() - Date.now();
    assert.equal(remaining > GINI_CHANGED_PREVIEW_TTL_MS - 5000, true);
    assert.equal(remaining <= GINI_CHANGED_PREVIEW_TTL_MS, true);
    snapshot.expiresAt = new Date(Date.now() - 1000);
    assert.equal(changedPreviewSnapshotUsable(snapshot), false);
    const product = await Product.findById(TARGET.productId).lean();
    const send = await GiniSyncSendState.findOne({ productId: TARGET.productId }).lean();
    const otherSend = await GiniSyncSendState.findOne({ productId: String(other._id) }).lean();
    const job = await GiniChangedPreviewJob.findById(existing._id).lean();
    assert.equal(product.price, TARGET.plannedPrice);
    assert.equal(send.payloadHash, hash);
    assert.equal(otherSend.payloadHash, "other-hash");
    assert.equal(job.status, "preview");
    assert.equal(job.previewSignature, "existing-signature");
    assert.equal(JSON.stringify(response.json).includes(SECRET), false);
  });

  it("refuses another SKU, a duplicate send, a mismatched identity, a matching hash, and a quantity change without a snapshot", async () => {
    const otherSku = await call("POST", SINGLE_PATH, { body: targetBody({ sku: "OTHER-SKU" }) });
    assert.equal(otherSku.status, 409);
    assert.equal(otherSku.json.code, "sku_not_allowed");
    const hidden = await call("POST", SINGLE_PATH, { body: targetBody(), auth: false });
    assert.equal(hidden.status, 401);

    await preparePilot();
    const other = await makeProduct("OTHER-SKU", new mongoose.Types.ObjectId(), { price: 1000 });
    await confirmSend(other, { giniProductId: TARGET.giniProductId, payloadHash: "duplicate-hash", price: 1000, quantity: 1 });
    calls = [];
    const duplicate = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.code, "duplicate_send");
    assert.equal(calls.length, 0);
    await GiniSyncSendState.deleteOne({ productId: String(other._id) });

    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: "111" } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: "111" } });
    const mismatched = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(mismatched.status, 409);
    assert.equal(mismatched.json.code, "send_mismatch");

    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: TARGET.giniProductId } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: TARGET.giniProductId } });
    const plan = await currentPlan(TARGET.productId);
    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: giniPayloadHash(plan.payloadPreview) } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: giniPayloadHash(plan.payloadPreview), giniPrice: TARGET.plannedPrice } });
    const unchanged = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(unchanged.status, 409);
    assert.equal(unchanged.json.code, "local_payload_hash_matches");

    await Product.updateOne({ _id: TARGET.productId }, { $set: { "variants.0.sizes.0.stockQuantity": 5 } });
    const changedQuantity = await currentPlan(TARGET.productId);
    const restored = { ...changedQuantity.payloadPreview, price: TARGET.confirmedPrice, quantity: 5 };
    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: giniPayloadHash(restored) } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, {
      $set: { payloadHash: giniPayloadHash(restored), giniPrice: TARGET.confirmedPrice, quantity: 5, imageCount: changedQuantity.imageCount },
    });
    const quantity = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(quantity.status, 409);
    assert.equal(quantity.json.code, "quantity_not_confirmed");

    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: "" } });
    const missingHash = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(missingHash.status, 409);
    assert.equal(missingHash.json.code, "send_mismatch");
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
    const product = await Product.findById(TARGET.productId).lean();
    assert.equal(product.price, TARGET.plannedPrice);
  });

  it("does not save a snapshot when the live GINI id does not match", async () => {
    await preparePilot({ liveId: "999" });
    const response = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(response.status, 409);
    assert.equal(response.json.code, "confirmed_send_id_mismatch");
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
    assert.equal(calls.every((item) => item.method === "GET"), true);
  });

  it("refuses to start while a Changed Preview job is already running", async () => {
    const job = await GiniChangedPreviewJob.create({ partner: "gini", status: "running" });
    await preparePilot();
    const response = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(response.status, 409);
    assert.equal(response.json.code, "changed_preview_active");
    const fresh = await GiniChangedPreviewJob.findById(job._id).lean();
    assert.equal(fresh.status, "running");
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
  });
});
