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
import { GINI_BLOCKED_PILOT_UPDATE, GINI_COMPLETED_PILOT_UPDATE, GINI_HISTORICAL_PILOT_UPDATE, GINI_PILOT_ALLOWLIST, GINI_PILOT_UPDATE, GINI_PILOT_UPDATE_BODY, giniCompletedPilotReplay, giniPartialUpdateBody } from "./utils/giniProductUpdateContract.js";
import { readDirectGiniProduct } from "./services/giniSkuLookup.js";
import {
  SINGLE_SKU_CHANGED_PREVIEW,
  assertSingleSkuChangedPreviewTarget,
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
let previewMode;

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
      if (previewMode === "auth") return mockResponse(401, { message: "unauthorized" });
      if (previewMode === "server") return mockResponse(503, { message: "unavailable" });
      if (previewMode === "limited") return mockResponse(429, { message: "slow", retry_after: 2 });
      if (found) {
        const data = { id: found.id, sku: found.sku, price: found.price, quantity: found.quantity };
        if (found.omitCategory !== true) {
          data.category_id = found.categoryId === undefined ? 1 : found.categoryId;
          data.subcategory_id = found.subcategoryId === undefined ? 10 : found.subcategoryId;
        }
        return mockResponse(200, { data });
      }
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
  remote.set(giniSkuKey(TARGET.sku), {
    id: liveId,
    sku: TARGET.sku,
    price: TARGET.confirmedPrice,
    quantity: TARGET.quantity,
    categoryId: 1,
    subcategoryId: 10,
  });
  return { product, plan, hash };
}

describe("single-SKU Changed Preview contract", () => {
  it("keeps the full Changed Preview route unchanged and does not start a product update", async () => {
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
    assert.equal(singleSku.includes("pilotLock"), false);
    assert.equal(singleSku.indexOf("completed_pilot_replay_refused") < singleSku.indexOf("GiniChangedPreviewSnapshot.create"), true);
    assert.equal(singleSku.includes("readDirectGiniProduct"), true);
    assert.equal(singleSku.includes("directOnly"), true);
    assert.equal(singleSku.includes("findExistingGiniProduct"), false);
    assert.equal(singleSku.includes("confirmFullHash"), true);
    assert.equal(singleSku.includes("giniPilotLiveCategoryViolation"), true);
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
      updateChanges: [{ field: "price", old: TARGET.confirmedPrice, new: 0 }],
      changes: [],
    }, { quantity: TARGET.quantity }, { confirmFullHash: true });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "completed_pilot_replay_refused");
    const unhashed = singleSkuChangedPreviewDecision({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      classification: "CHANGED",
      identityMatched: true,
      updateEligible: true,
      updateChanges: [{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }],
      changes: [],
    }, { quantity: TARGET.quantity }, { confirmFullHash: false });
    assert.equal(unhashed.reason, "completed_pilot_replay_refused");
    assert.equal(GINI_COMPLETED_PILOT_UPDATE === GINI_PILOT_UPDATE, false);
    assert.equal(GINI_PILOT_ALLOWLIST[0], GINI_PILOT_UPDATE);
    assert.equal(giniCompletedPilotReplay({ sku: TARGET.sku }), true);
    assert.equal(giniCompletedPilotReplay({ productId: TARGET.productId }), true);
    assert.equal(giniCompletedPilotReplay({ giniProductId: TARGET.giniProductId }), true);
    assert.equal(assertSingleSkuChangedPreviewTarget({ sku: TARGET.sku, productId: "other-product", giniProductId: "1" }), "completed_pilot_replay_refused");
    assert.equal(assertSingleSkuChangedPreviewTarget({ sku: "OTHER-SKU", productId: TARGET.productId, giniProductId: "1" }), "completed_pilot_replay_refused");
    assert.equal(assertSingleSkuChangedPreviewTarget({ sku: "OTHER-SKU", productId: "other-product", giniProductId: TARGET.giniProductId }), "completed_pilot_replay_refused");
    assert.equal(singleSkuChangedPreviewDecision({
      sku: "OTHER-SKU",
      productId: TARGET.productId,
      giniProductId: "1",
      classification: "CHANGED",
      identityMatched: true,
      updateEligible: true,
      updateChanges: [{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }],
      changes: [],
    }, { quantity: TARGET.quantity }, { confirmFullHash: true }).reason, "completed_pilot_replay_refused");
    assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
    assert.equal(TARGET.sku, "NJ---138");
    assert.equal(TARGET.confirmedPrice, 9500);
    assert.equal(TARGET.plannedPrice, 10000);
    assert.equal(TARGET.quantity, 10);
    assert.equal(GINI_PILOT_UPDATE_BODY, '{"price":10000}');
    assert.equal(giniPartialUpdateBody([{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }]), GINI_PILOT_UPDATE_BODY);
    assert.equal(assertSingleSkuChangedPreviewTarget({
      sku: GINI_HISTORICAL_PILOT_UPDATE.sku,
      productId: GINI_HISTORICAL_PILOT_UPDATE.productId,
      giniProductId: GINI_HISTORICAL_PILOT_UPDATE.giniProductId,
    }), "historical_pilot_replay_refused");
    assert.equal(assertSingleSkuChangedPreviewTarget({
      sku: GINI_BLOCKED_PILOT_UPDATE.sku,
      productId: GINI_BLOCKED_PILOT_UPDATE.productId,
      giniProductId: GINI_BLOCKED_PILOT_UPDATE.giniProductId,
    }), "blocked_pilot_replay_refused");
    assert.equal(singleSkuChangedPreviewDecision({
      sku: GINI_BLOCKED_PILOT_UPDATE.sku,
      productId: GINI_BLOCKED_PILOT_UPDATE.productId,
      giniProductId: GINI_BLOCKED_PILOT_UPDATE.giniProductId,
      classification: "CHANGED",
      identityMatched: true,
      updateEligible: true,
      updateChanges: [{ field: "price", old: 78500, new: 92250 }],
      changes: [],
    }, { quantity: 4 }, { confirmFullHash: true }).reason, "blocked_pilot_replay_refused");
    assert.equal(assertSingleSkuChangedPreviewTarget({ sku: "ST595SDE", productId: "other-product", giniProductId: "1" }), "sku_not_allowed");
    assert.equal(assertSingleSkuChangedPreviewTarget({ sku: "ZJP00.000BK", productId: "other-product", giniProductId: "1" }), "sku_not_allowed");
    const callsForDirect = [];
    const missing = await readDirectGiniProduct(TARGET.sku, async (request) => {
      callsForDirect.push(request);
      return { status: 404, json: {} };
    });
    const down = await readDirectGiniProduct(TARGET.sku, async (request) => {
      callsForDirect.push(request);
      return { status: 503, json: {} };
    });
    const limited = await readDirectGiniProduct(TARGET.sku, async (request) => {
      callsForDirect.push(request);
      return { status: 429, json: {}, retryAfter: 3 };
    });
    assert.equal(missing.exists, false);
    assert.equal(down.failure, "error");
    assert.equal(limited.failure, "rate_limited");
    assert.equal(callsForDirect.length, 3);
    assert.equal(callsForDirect.every((request) => request.method === "GET" && !request.query && request.path.includes(TARGET.sku)), true);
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
    previewMode = "";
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

  it("refuses a new signed snapshot for NJ---138 by SKU, product id, or GINI id", async () => {
    const other = await makeProduct("OTHER-SKU", new mongoose.Types.ObjectId(), { price: 9000, stock: 4 });
    await confirmSend(other, { giniProductId: "777", payloadHash: "other-hash", price: 9000, quantity: 4, imageCount: 1 });
    const existing = await GiniChangedPreviewJob.create({ partner: "gini", status: "preview", previewId: "existing-preview", previewSignature: "existing-signature" });
    const { hash } = await preparePilot();
    calls = [];
    const bodies = [
      targetBody(),
      targetBody({ sku: "nj---138", productId: "other-product", giniProductId: "1" }),
      targetBody({ sku: "OTHER-SKU", productId: TARGET.productId, giniProductId: "1" }),
      targetBody({ sku: "OTHER-SKU", productId: "other-product", giniProductId: TARGET.giniProductId }),
    ];
    for (const body of bodies) {
      const response = await call("POST", SINGLE_PATH, { body });
      assert.equal(response.status, 409);
      assert.equal(response.json.code, "completed_pilot_replay_refused");
      assert.equal(JSON.stringify(response.json).includes(SECRET), false);
    }
    assert.equal(calls.length, 0);
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments(), 0);
    const product = await Product.findById(TARGET.productId).lean();
    const send = await GiniSyncSendState.findOne({ productId: TARGET.productId }).lean();
    const otherSend = await GiniSyncSendState.findOne({ productId: String(other._id) }).lean();
    const job = await GiniChangedPreviewJob.findById(existing._id).lean();
    assert.equal(product.price, TARGET.plannedPrice);
    assert.equal(send.payloadHash, hash);
    assert.equal(otherSend.payloadHash, "other-hash");
    assert.equal(job.status, "preview");
    assert.equal(job.previewSignature, "existing-signature");
  });

  it("refuses another SKU, a duplicate send, a mismatched identity, a matching hash, and a quantity change without a snapshot", async () => {
    const otherSku = await call("POST", SINGLE_PATH, { body: targetBody({ sku: "OTHER-SKU", productId: "other-product", giniProductId: "1" }) });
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
    assert.equal(duplicate.json.code, "completed_pilot_replay_refused");
    assert.equal(calls.length, 0);
    await GiniSyncSendState.deleteOne({ productId: String(other._id) });

    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: "111" } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: "111" } });
    const mismatched = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(mismatched.status, 409);
    assert.equal(mismatched.json.code, "completed_pilot_replay_refused");

    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: TARGET.giniProductId } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, { $set: { giniProductId: TARGET.giniProductId } });
    const plan = await currentPlan(TARGET.productId);
    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: giniPayloadHash(plan.payloadPreview) } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: giniPayloadHash(plan.payloadPreview), giniPrice: TARGET.plannedPrice } });
    const unchanged = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(unchanged.status, 409);
    assert.equal(unchanged.json.code, "completed_pilot_replay_refused");

    await Product.updateOne({ _id: TARGET.productId }, { $set: { "variants.0.sizes.0.stockQuantity": 5 } });
    const changedQuantity = await currentPlan(TARGET.productId);
    const restored = { ...changedQuantity.payloadPreview, price: TARGET.confirmedPrice, quantity: 5 };
    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: giniPayloadHash(restored) } });
    await GiniSyncProductResult.updateOne({ productId: TARGET.productId }, {
      $set: { payloadHash: giniPayloadHash(restored), giniPrice: TARGET.confirmedPrice, quantity: 5, imageCount: changedQuantity.imageCount },
    });
    const quantity = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(quantity.status, 409);
    assert.equal(quantity.json.code, "completed_pilot_replay_refused");

    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: "" } });
    const missingHash = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(missingHash.status, 409);
    assert.equal(missingHash.json.code, "completed_pilot_replay_refused");
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
    const product = await Product.findById(TARGET.productId).lean();
    assert.equal(product.price, TARGET.plannedPrice);
  });

  it("does not save a snapshot when the live GINI id does not match", async () => {
    await preparePilot({ liveId: "999" });
    const response = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(response.status, 409);
    assert.equal(response.json.code, "completed_pilot_replay_refused");
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
    assert.equal(calls.every((item) => item.method === "GET"), true);
  });

  it("refuses to start while a Changed Preview job is already running", async () => {
    const job = await GiniChangedPreviewJob.create({ partner: "gini", status: "running" });
    await preparePilot();
    const response = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(response.status, 409);
    assert.equal(response.json.code, "completed_pilot_replay_refused");
    const fresh = await GiniChangedPreviewJob.findById(job._id).lean();
    assert.equal(fresh.status, "running");
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
  });

  it("refuses a missing product, a bad mapping, a live price drift, and an unconfirmed full hash without searching", async () => {
    const historical = await call("POST", SINGLE_PATH, {
      body: {
        sku: GINI_HISTORICAL_PILOT_UPDATE.sku,
        productId: GINI_HISTORICAL_PILOT_UPDATE.productId,
        giniProductId: GINI_HISTORICAL_PILOT_UPDATE.giniProductId,
      },
    });
    assert.equal(historical.status, 409);
    assert.equal(historical.json.code, "historical_pilot_replay_refused");

    await preparePilot();
    remote.delete(giniSkuKey(TARGET.sku));
    calls = [];
    const missing = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(missing.status, 409);
    assert.equal(missing.json.code, "completed_pilot_replay_refused");
    assert.equal(calls.some((item) => item.url.includes("search=")), false);
    assert.equal(calls.filter((item) => item.url.includes("/products/")).length, 0);

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice + 250, quantity: TARGET.quantity });
    const price = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(price.status, 409);
    assert.equal(price.json.code, "completed_pilot_replay_refused");

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: 0 });
    const quantity = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(quantity.status, 409);
    assert.equal(quantity.json.code, "completed_pilot_replay_refused");

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity });
    await PlatformTaxonomyConfig.deleteMany({ partner: "gini" });
    const mapping = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(mapping.status, 409);
    assert.equal(mapping.json.code, "completed_pilot_replay_refused");

    await mapCollection();
    await GiniSyncSendState.updateOne({ productId: TARGET.productId }, { $set: { payloadHash: "not-the-full-hash" } });
    const hashed = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(hashed.status, 409);
    assert.equal(hashed.json.code, "completed_pilot_replay_refused");

    previewMode = "server";
    calls = [];
    const down = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(down.status, 409);
    assert.equal(down.json.code, "completed_pilot_replay_refused");
    assert.equal(calls.filter((item) => item.url.includes("/products/")).length, 0);
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
  });

  it("requires the live category and subcategory to match the saved mapping", async () => {
    await preparePilot();
    const matched = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(matched.status, 409);
    assert.equal(matched.json.code, "completed_pilot_replay_refused");
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
    await GiniChangedPreviewSnapshot.deleteMany({});

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity, categoryId: 9, subcategoryId: 10 });
    calls = [];
    const category = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(category.status, 409);
    assert.equal(category.json.code, "completed_pilot_replay_refused");
    assert.equal(calls.some((item) => item.url.includes("search=")), false);

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity, categoryId: 1, subcategoryId: 99 });
    const subcategory = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(subcategory.status, 409);
    assert.equal(subcategory.json.code, "completed_pilot_replay_refused");

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity, omitCategory: true });
    const missing = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(missing.status, 409);
    assert.equal(missing.json.code, "completed_pilot_replay_refused");

    previewMode = "auth";
    calls = [];
    const unauthorized = await call("POST", SINGLE_PATH, { body: targetBody() });
    assert.equal(unauthorized.status, 409);
    assert.equal(unauthorized.json.code, "completed_pilot_replay_refused");
    assert.equal(calls.filter((item) => item.url.includes("/products/")).length, 0);
    assert.equal(calls.some((item) => item.url.includes("search=")), false);
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments({}), 0);
  });
});
