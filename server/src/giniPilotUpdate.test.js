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
import { GINI_CATEGORIES_PATH, GINI_PING_PATH } from "./utils/giniSigner.js";
import { normalizeGiniCategories } from "./utils/giniCategoryTree.js";
import { GINI_DEFAULT_BASE_URL, getGiniConnectionPublic, saveGiniConnection, setGiniFetch, testGiniConnection } from "./services/giniConnection.js";
import { partnerPricePreview } from "./utils/partnerCatalog.js";
import { toResolvedProduct } from "./utils/productView.js";
import { loadEligibilityContext, taxonomyValuesForProduct } from "./utils/platformTaxonomy.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { buildGiniPlanFromParts, giniPayloadHash, mappingFromTree } from "./utils/giniSyncEvaluate.js";
import { GINI_PILOT_UPDATE, GINI_PILOT_UPDATE_BODY, giniPilotUpdateViolation } from "./utils/giniProductUpdateContract.js";
import { runGiniChangedPreview } from "./services/giniSyncAll.js";
import {
  giniPilotLockEnabled,
  resetGiniUpdateForTests,
  setGiniUpdateBeforeSend,
  startGiniChangedSync,
} from "./services/giniProductUpdate.js";

const TARGET = GINI_PILOT_UPDATE;
const CLIENT_ID = "gini-pilot-update-client";
const SECRET = "gini-pilot-update-secret-not-for-the-browser";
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

function mockResponse(status, body) {
  const headers = { "content-type": "application/json" };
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
  return decodeURIComponent(path.slice(index + marker.length));
}

function installFetch() {
  calls = [];
  setGiniFetch(async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    const target = String(url);
    calls.push({ method, url: target, body: options.body });
    if (method !== "GET" && method !== "PUT") throw new Error(`Unexpected GINI method ${method}`);
    if (target.endsWith(GINI_PING_PATH)) return mockResponse(200, { data: { ok: true } });
    if (target.split("?")[0].endsWith(GINI_CATEGORIES_PATH)) return mockResponse(200, LIVE_TREE);
    if (!target.includes("/products/")) throw new Error(`unexpected ${method} ${target}`);
    const sku = skuFromProductUrl(target);
    const key = giniSkuKey(sku);
    const found = remote.get(key);
    if (method === "GET") {
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { id: found.id, sku: found.sku, price: found.price, quantity: found.quantity } });
    }
    const sent = JSON.parse(String(options.body || "{}"));
    if (putMode === "timeout") {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    }
    if (putMode === "wrong-id") {
      return mockResponse(200, { data: { id: "999999", sku: found.sku, price: sent.price, quantity: found.quantity } });
    }
    const next = { ...found, price: sent.price ?? found.price, quantity: sent.quantity ?? found.quantity };
    remote.set(key, next);
    return mockResponse(200, { data: { id: found.id, sku: found.sku, price: next.price, quantity: next.quantity } });
  });
}

function puts() {
  return calls.filter((item) => item.method === "PUT");
}

function enableUpdateWrites() {
  process.env.GINI_UPDATE_WRITES_ENABLED = "true";
  process.env.GINI_ALLOW_LIVE_UPDATE_WRITES = "true";
}

async function mapCollection() {
  await PlatformTaxonomyConfig.findOneAndUpdate(
    { partner: "gini", brownCollectionId: "col-acne" },
    { $set: { values: { categoryId: "1", categoryName: "Home", subcategoryId: "10", subcategoryName: "Blenders" } } },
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
  return { hash: giniPayloadHash(plan.payloadPreview), price: plan.giniPrice, quantity: plan.quantity };
}

async function makeProduct(itemCode, id, price) {
  return Product.create({
    _id: id,
    ibsherId: `ibs-${crypto.randomBytes(4).toString("hex")}`,
    itemCode,
    name: { en: `${itemCode} name`, ar: `${itemCode} اسم`, ku: itemCode },
    description: { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
    price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    isActive: true,
    variants: [
      {
        color: { en: "blue", ar: "", ku: "" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: TARGET.quantity }],
      },
    ],
  });
}

async function confirmSend(product, planned) {
  await GiniSyncSendState.create({
    partner: "gini",
    productId: String(product._id),
    sku: product.itemCode,
    skuKey: giniSkuKey(product.itemCode),
    giniProductId: TARGET.giniProductId,
    payloadHash: planned.hash,
    jobId: "confirmed-pilot",
    confirmedAt: new Date("2026-11-02T11:35:20.425Z"),
  });
  await GiniSyncProductResult.create({
    jobId: new mongoose.Types.ObjectId(),
    partner: "gini",
    productId: String(product._id),
    sku: product.itemCode,
    skuKey: giniSkuKey(product.itemCode),
    classification: "CREATED",
    giniProductId: TARGET.giniProductId,
    giniPrice: TARGET.confirmedPrice,
    quantity: TARGET.quantity,
    imageCount: 1,
    payloadHash: planned.hash,
  });
  remote.set(giniSkuKey(product.itemCode), {
    id: TARGET.giniProductId,
    sku: product.itemCode,
    price: TARGET.confirmedPrice,
    quantity: TARGET.quantity,
  });
}

async function stagePilot(id = TARGET.productId) {
  await mapCollection();
  const product = await makeProduct(TARGET.sku, id, TARGET.confirmedPrice);
  const planned = await payloadFor(product._id);
  await confirmSend(product, planned);
  await Product.updateOne({ _id: product._id }, { $set: { price: TARGET.plannedPrice } });
  return { product, planned };
}

async function previewRow() {
  const preview = await runGiniChangedPreview();
  const row = preview.changedProducts.find((item) => item.sku === TARGET.sku);
  return { preview, row };
}

function startRow(preview, row) {
  return startGiniChangedSync({
    confirm: true,
    previewId: preview.previewId,
    previewSignature: preview.previewSignature,
    sku: row.sku,
    expectedChanges: row.updateChanges,
  });
}

describe("GINI pilot update lock", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("gini-pilot-update"));
    await Partner.create({ slug: "gini", name: "Gini", isActive: true });
    installFetch();
    await saveGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
    const tested = await testGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
    assert.equal(tested.status, "connected");
  });

  after(async () => {
    resetGiniUpdateForTests();
    delete process.env.GINI_UPDATE_WRITES_ENABLED;
    delete process.env.GINI_ALLOW_LIVE_UPDATE_WRITES;
    setGiniFetch(null);
    await mongoose.disconnect();
    if (memory) await memory.stop();
  });

  beforeEach(async () => {
    resetGiniUpdateForTests();
    delete process.env.GINI_UPDATE_WRITES_ENABLED;
    delete process.env.GINI_ALLOW_LIVE_UPDATE_WRITES;
    remote = new Map();
    putMode = "ok";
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
    ]);
    if ((await getGiniConnectionPublic()).status !== "connected") {
      await saveGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
      await testGiniConnection({ baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET });
    }
    calls = [];
  });

  it("stays on without an environment bypass and rejects a drifted or unrelated update", () => {
    const source = fs.readFileSync(new URL("./services/giniProductUpdate.js", import.meta.url), "utf8");
    assert.equal(giniPilotLockEnabled(), true);
    assert.equal(source.includes("process.env.GINI_PILOT"), false);
    assert.equal(giniPilotUpdateViolation({
      sku: "OTHER-SKU",
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: [{ field: "price", old: 2250, new: 2500 }],
      rawBody: GINI_PILOT_UPDATE_BODY,
      live: { state: "found", giniProductId: TARGET.giniProductId, sku: TARGET.sku, price: 2250, quantity: 20, priceKnown: true, quantityKnown: true },
    }), "pilot_sku_not_allowed");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: [{ field: "price", old: 2250, new: 2500 }, { field: "quantity", old: 20, new: 21 }],
      rawBody: '{"price":2500,"quantity":21}',
      live: { state: "found", giniProductId: TARGET.giniProductId, sku: TARGET.sku, price: 2250, quantity: 20, priceKnown: true, quantityKnown: true },
    }), "pilot_change_rejected");
  });

  it("sends exactly {\"price\":2500} after the live price and quantity match, and stores the hash only from the read-back", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    const ready = await previewRow();
    assert.deepEqual(ready.row.updateChanges, [{ field: "price", old: 2250, new: 2500 }]);
    calls = [];
    const result = await startRow(ready.preview, ready.row);
    assert.equal(result.ok, true);
    assert.equal(result.sentToGini, 1);
    assert.equal(puts().length, 1);
    assert.equal(puts()[0].body, GINI_PILOT_UPDATE_BODY);
    const state = await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean();
    assert.notEqual(state.payloadHash, planned.hash);
    assert.equal((await GiniChangedPreviewSnapshot.findById(ready.preview.previewId).lean()).pilotUpdateClaimedAt instanceof Date, true);
  });

  it("rejects the pilot SKU when the BrownStore product id is different", async () => {
    enableUpdateWrites();
    await stagePilot(new mongoose.Types.ObjectId());
    const ready = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(ready.preview, ready.row), (err) => err.code === "pilot_product_not_allowed");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(ready.preview.previewId).lean()).pilotUpdateClaimedAt, null);
  });

  it("refuses another SKU, a drifted live price, and a drifted live quantity before any PUT", async () => {
    enableUpdateWrites();
    calls = [];
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: "OTHER-SKU",
        expectedChanges: [{ field: "price", old: 2250, new: 2500 }],
      }),
      (err) => err.code === "pilot_sku_not_allowed"
    );
    assert.equal(puts().length, 0);

    await stagePilot();
    const price = await previewRow();
    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: 2260, quantity: TARGET.quantity });
    calls = [];
    await assert.rejects(() => startRow(price.preview, price.row), (err) => err.code === "pilot_live_price_mismatch");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(price.preview.previewId).lean()).pilotUpdateClaimedAt, null);

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: 19 });
    calls = [];
    await assert.rejects(() => startRow(price.preview, price.row), (err) => err.code === "pilot_live_quantity_mismatch");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(price.preview.previewId).lean()).pilotUpdateClaimedAt, null);
  });

  it("does not send a second PUT after a lost response or from a concurrent request", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    const first = await previewRow();
    putMode = "timeout";
    calls = [];
    const lost = await startRow(first.preview, first.row);
    assert.equal(lost.ok, false);
    assert.equal(lost.reconciled, true);
    assert.equal(puts().length, 1);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);

    putMode = "ok";
    calls = [];
    await assert.rejects(() => startRow(first.preview, first.row), (err) => err.code === "pilot_preview_used");
    assert.equal(puts().length, 0);

    await GiniChangedPreviewSnapshot.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    const second = await previewRow();
    let release;
    let entered;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const seen = new Promise((resolve) => {
      entered = resolve;
    });
    setGiniUpdateBeforeSend(async () => {
      entered();
      await gate;
    });
    const running = startRow(second.preview, second.row);
    await seen;
    await assert.rejects(() => startRow(second.preview, second.row), (err) => err.code === "update_in_progress");
    release();
    const finished = await running;
    assert.equal(finished.ok, true);
    assert.equal(puts().filter((item) => item.body === GINI_PILOT_UPDATE_BODY).length, 1);
  });

  it("does not store a confirmed hash when the live read-back id does not match", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    const ready = await previewRow();
    putMode = "wrong-id";
    calls = [];
    const result = await startRow(ready.preview, ready.row);
    assert.equal(result.ok, false);
    assert.equal(puts().length, 1);
    assert.equal(puts()[0].body, GINI_PILOT_UPDATE_BODY);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);
  });
});
