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
import {
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_COMPLETED_PILOT_UPDATE,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  GINI_PILOT_UPDATE_BODY,
  giniCompletedPilotReplay,
  giniPartialUpdateBody,
  giniPilotReplayRefusal,
  giniPilotLiveCategoryViolation,
  giniPilotUpdateViolation,
} from "./utils/giniProductUpdateContract.js";
import { runGiniChangedPreview } from "./services/giniSyncAll.js";
import {
  giniPilotLockEnabled,
  resetGiniUpdateForTests,
  setGiniPilotLockForTests,
  setGiniUpdateBeforeSend,
  resumeGiniChangedSync,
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
      if (putMode === "auth") return mockResponse(401, { message: "unauthorized" });
      if (putMode === "get-500") return mockResponse(500, { message: "unavailable" });
      if (!found) return mockResponse(404, { message: "Product not found." });
      const data = { id: found.id, sku: found.sku, price: found.price, quantity: found.quantity };
      if (found.omitCategory !== true) {
        data.category_id = found.categoryId === undefined ? 1 : found.categoryId;
        data.subcategory_id = found.subcategoryId === undefined ? 10 : found.subcategoryId;
      }
      return mockResponse(200, { data });
    }
    const sent = JSON.parse(String(options.body || "{}"));
    if (putMode === "lose-hash-cas") {
      await GiniSyncSendState.updateOne({ skuKey: key }, { $set: { jobId: "changed-during-put" } });
    }
    if (putMode === "readback-stale") {
      return mockResponse(200, { data: { id: found.id, sku: found.sku, price: sent.price ?? found.price, quantity: found.quantity } });
    }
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

  it("stays on without an environment bypass and accepts only the one price-only allowlist entry", () => {
    const source = fs.readFileSync(new URL("./services/giniProductUpdate.js", import.meta.url), "utf8");
    const live = {
      state: "found",
      giniProductId: TARGET.giniProductId,
      sku: TARGET.sku,
      price: TARGET.confirmedPrice,
      quantity: TARGET.quantity,
      priceKnown: true,
      quantityKnown: true,
      categoryId: "1",
      subcategoryId: "10",
      categoryKnown: true,
      subcategoryKnown: true,
    };
    const priceChange = [{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }];
    assert.equal(giniPilotLockEnabled(), true);
    assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
    assert.equal(TARGET.sku, "NJ---138");
    assert.equal(TARGET.productId, "6ac1f5e7d59261fbdd381673");
    assert.equal(TARGET.giniProductId, "577951");
    assert.equal(TARGET.confirmedPrice, 9500);
    assert.equal(TARGET.plannedPrice, 10000);
    assert.equal(TARGET.quantity, 10);
    assert.equal(GINI_PILOT_UPDATE_BODY, '{"price":10000}');
    assert.equal(GINI_PILOT_ALLOWLIST.some((entry) => entry.sku === GINI_HISTORICAL_PILOT_UPDATE.sku), false);
    assert.equal(GINI_PILOT_ALLOWLIST.some((entry) => entry.sku === GINI_BLOCKED_PILOT_UPDATE.sku), false);
    assert.equal(GINI_PILOT_ALLOWLIST[0], GINI_PILOT_UPDATE);
    assert.equal(GINI_COMPLETED_PILOT_UPDATE === GINI_PILOT_UPDATE, false);
    assert.equal(GINI_COMPLETED_PILOT_UPDATE.sku, "NJ---138");
    assert.equal(GINI_COMPLETED_PILOT_UPDATE.productId, TARGET.productId);
    assert.equal(GINI_COMPLETED_PILOT_UPDATE.giniProductId, TARGET.giniProductId);
    assert.equal(GINI_COMPLETED_PILOT_UPDATE.confirmedPrice, 9500);
    assert.equal(GINI_COMPLETED_PILOT_UPDATE.plannedPrice, 10000);
    assert.equal(GINI_COMPLETED_PILOT_UPDATE.quantity, 10);
    assert.equal(GINI_COMPLETED_PILOT_UPDATE.body, '{"price":10000}');
    assert.equal(giniCompletedPilotReplay(TARGET.sku), true);
    assert.equal(giniCompletedPilotReplay("nj---138"), true);
    assert.equal(giniCompletedPilotReplay({ productId: TARGET.productId }), true);
    assert.equal(giniCompletedPilotReplay({ giniProductId: TARGET.giniProductId }), true);
    assert.equal(giniCompletedPilotReplay({ sku: "OTHER-SKU", productId: "other-product", giniProductId: "1" }), false);
    assert.equal(giniCompletedPilotReplay(""), false);
    assert.equal(source.includes("completed_pilot_replay_refused"), true);
    assert.equal(source.includes("pilotLock && giniCompletedPilotReplay"), false);
    assert.equal(source.includes("pilotLock && giniHistoricalPilotReplay"), false);
    assert.equal(source.includes("pilotLock && giniBlockedPilotReplay"), false);
    assert.equal(source.includes("pilotLock && giniPilotReplayRefusal"), false);
    const start = source.slice(source.indexOf("export async function startGiniChangedSync"), source.indexOf("export async function pauseGiniChangedSync"));
    const execute = source.slice(source.indexOf("async function executeUpdate"), source.indexOf("async function runJob"));
    assert.equal(start.indexOf("giniPilotReplayRefusal") < start.indexOf("GiniProductUpdateJob.create"), true);
    assert.equal(execute.indexOf("giniPilotReplayRefusal") < execute.indexOf("loadPrepared"), true);
    assert.equal(execute.lastIndexOf("giniPilotReplayRefusal") < execute.indexOf("pilotUpdateClaimedAt"), true);
    assert.equal(execute.lastIndexOf("giniPilotReplayRefusal") < execute.indexOf("performGiniJsonRequest"), true);
    const syncAll = fs.readFileSync(new URL("./services/giniSyncAll.js", import.meta.url), "utf8");
    const catalogPut = syncAll.slice(syncAll.indexOf("async function postCatalogUpdate"), syncAll.indexOf("async function rememberSend"));
    assert.equal(catalogPut.indexOf("giniPilotReplayRefusal") < catalogPut.indexOf("performGiniJsonRequest"), true);
    assert.equal(giniPilotReplayRefusal({ productId: GINI_HISTORICAL_PILOT_UPDATE.productId }), "historical_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ giniProductId: GINI_HISTORICAL_PILOT_UPDATE.giniProductId }), "historical_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ productId: GINI_BLOCKED_PILOT_UPDATE.productId }), "blocked_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ giniProductId: GINI_BLOCKED_PILOT_UPDATE.giniProductId }), "blocked_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ sku: TARGET.sku }), "completed_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ productId: TARGET.productId }), "completed_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ giniProductId: TARGET.giniProductId }), "completed_pilot_replay_refused");
    assert.equal(giniPilotReplayRefusal({ sku: "OTHER-SKU", productId: "other-product", giniProductId: "1" }), "");
    assert.equal(giniPartialUpdateBody(priceChange), GINI_PILOT_UPDATE_BODY);
    assert.equal(source.includes("process.env.GINI_PILOT"), false);
    assert.equal(source.includes("confirmHash"), true);
    assert.equal(giniPilotUpdateViolation({
      sku: GINI_HISTORICAL_PILOT_UPDATE.sku,
      productId: GINI_HISTORICAL_PILOT_UPDATE.productId,
      giniProductId: GINI_HISTORICAL_PILOT_UPDATE.giniProductId,
      changes: [{ field: "price", old: 2250, new: 2500 }],
      rawBody: GINI_HISTORICAL_PILOT_UPDATE.body,
      live,
    }), "historical_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: GINI_BLOCKED_PILOT_UPDATE.sku,
      productId: GINI_BLOCKED_PILOT_UPDATE.productId,
      giniProductId: GINI_BLOCKED_PILOT_UPDATE.giniProductId,
      changes: [{ field: "price", old: GINI_BLOCKED_PILOT_UPDATE.confirmedPrice, new: GINI_BLOCKED_PILOT_UPDATE.plannedPrice }],
      rawBody: GINI_BLOCKED_PILOT_UPDATE.body,
      live,
    }), "blocked_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: GINI_BLOCKED_PILOT_UPDATE.productId,
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live,
    }), "blocked_pilot_replay_refused");
    for (const sku of ["ST595SDE", "ZJP00.000BK", "OTHER-SKU", "1035-blue"]) {
      assert.equal(giniPilotUpdateViolation({
        sku,
        productId: "other-product",
        giniProductId: "1",
        changes: priceChange,
        rawBody: GINI_PILOT_UPDATE_BODY,
        live,
      }), "pilot_sku_not_allowed");
      assert.equal(giniPilotUpdateViolation({
        sku,
        productId: TARGET.productId,
        giniProductId: "1",
        changes: priceChange,
        rawBody: GINI_PILOT_UPDATE_BODY,
        live,
      }), "completed_pilot_replay_refused");
    }
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: "6aae476f023c0be610d48099",
      giniProductId: "1",
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live,
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: "OTHER-SKU",
      productId: TARGET.productId,
      giniProductId: "1",
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live,
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: "OTHER-SKU",
      productId: "other-product",
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live,
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: [...priceChange, { field: "quantity", old: TARGET.quantity, new: 0 }],
      rawBody: `{"price":${TARGET.plannedPrice},"quantity":0}`,
      live,
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: `{"price":${TARGET.plannedPrice},"quantity":${TARGET.quantity}}`,
      live,
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live: { ...live, price: TARGET.confirmedPrice + 1 },
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live: { ...live, quantity: 0 },
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live,
      categoryId: "1",
      subcategoryId: "10",
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotLiveCategoryViolation(live, { categoryId: 1, subcategoryId: 10 }), "");
    assert.equal(giniPilotLiveCategoryViolation({ ...live, categoryId: "9" }, { categoryId: "1", subcategoryId: "10" }), "pilot_live_category_mismatch");
    assert.equal(giniPilotLiveCategoryViolation({ ...live, subcategoryId: "99" }, { categoryId: "1", subcategoryId: "10" }), "pilot_live_subcategory_mismatch");
    assert.equal(giniPilotLiveCategoryViolation({ ...live, categoryKnown: false, categoryId: "" }, { categoryId: "1", subcategoryId: "10" }), "pilot_live_category_missing");
    const verifiedLive = { ...live, categoryId: "9", subcategoryId: "21" };
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live: verifiedLive,
      categoryId: "9",
      subcategoryId: "21",
    }), "completed_pilot_replay_refused");
    assert.equal(giniPilotLiveCategoryViolation(verifiedLive, { categoryId: "9", subcategoryId: "21" }), "");
    assert.equal(giniPilotUpdateViolation({
      sku: TARGET.sku,
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      changes: priceChange,
      rawBody: GINI_PILOT_UPDATE_BODY,
      live: verifiedLive,
      categoryId: "1",
      subcategoryId: "10",
    }), "completed_pilot_replay_refused");
  });

  it("refuses NJ---138 before any PUT when both update gates are enabled", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    const ready = await previewRow();
    calls = [];
    const snapshots = await GiniChangedPreviewSnapshot.countDocuments();
    await assert.rejects(() => startRow(ready.preview, ready.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.method === "PUT"), false);
    assert.equal(await GiniProductUpdateJob.countDocuments(), 0);
    assert.equal(await GiniProductUpdateAudit.countDocuments({ requestSent: true }), 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);
    assert.equal((await GiniChangedPreviewSnapshot.findById(ready.preview.previewId).lean()).pilotUpdateClaimedAt, null);
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments(), snapshots);
  });

  it("rejects the pilot SKU when the BrownStore product id is different", async () => {
    enableUpdateWrites();
    await stagePilot(new mongoose.Types.ObjectId());
    const ready = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(ready.preview, ready.row), (err) => err.code === "completed_pilot_replay_refused");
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
        expectedChanges: [{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }],
      }),
      (err) => err.code === "pilot_sku_not_allowed"
    );
    assert.equal(puts().length, 0);

    await stagePilot();
    const price = await previewRow();
    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: 2260, quantity: TARGET.quantity });
    calls = [];
    await assert.rejects(() => startRow(price.preview, price.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(price.preview.previewId).lean()).pilotUpdateClaimedAt, null);

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: 19 });
    calls = [];
    await assert.rejects(() => startRow(price.preview, price.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(price.preview.previewId).lean()).pilotUpdateClaimedAt, null);
  });

  it("refuses NJ---138, 1035-BLUE, and WK101 when pilotLock is off, including a claimed snapshot and a resumed job", async () => {
    enableUpdateWrites();
    setGiniPilotLockForTests(false);
    assert.equal(giniPilotLockEnabled(), false);
    const { planned } = await stagePilot();
    const ready = await previewRow();
    const claimedAt = new Date("2026-02-01T00:00:00.000Z");
    await GiniChangedPreviewSnapshot.updateOne({ _id: ready.preview.previewId }, { $set: { pilotUpdateClaimedAt: claimedAt } });
    await GiniProductUpdateAudit.create({
      partner: "gini",
      sku: TARGET.sku,
      skuKey: giniSkuKey(TARGET.sku),
      giniProductId: TARGET.giniProductId,
      status: "uncertain",
      requestSent: true,
      confirmsPayloadHash: false,
      changes: [{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }],
      previousPayloadHash: planned.hash,
      nextPayloadHash: "",
      method: "PUT",
      path: `/api/v2.0/third-party/products/${TARGET.sku}`,
    });
    calls = [];
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        previewId: ready.preview.previewId,
        previewSignature: ready.preview.previewSignature,
        sku: TARGET.sku,
        expectedChanges: ready.row.updateChanges,
      }),
      (err) => err.code === "completed_pilot_replay_refused"
    );
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: "nj---138",
        expectedChanges: ready.row.updateChanges,
      }),
      (err) => err.code === "completed_pilot_replay_refused"
    );
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: GINI_HISTORICAL_PILOT_UPDATE.sku,
        expectedChanges: [{ field: "price", old: 2250, new: 2500 }],
      }),
      (err) => err.code === "historical_pilot_replay_refused"
    );
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: GINI_BLOCKED_PILOT_UPDATE.sku,
        expectedChanges: [{ field: "price", old: GINI_BLOCKED_PILOT_UPDATE.confirmedPrice, new: GINI_BLOCKED_PILOT_UPDATE.plannedPrice }],
      }),
      (err) => err.code === "blocked_pilot_replay_refused"
    );
    const resumes = [
      { sku: TARGET.sku, productId: "", giniProductId: "" },
      { sku: "OTHER-SKU", productId: TARGET.productId, giniProductId: "" },
      { sku: "OTHER-SKU", productId: "", giniProductId: TARGET.giniProductId },
    ];
    for (const identity of resumes) {
      await GiniProductUpdateJob.deleteMany({});
      await GiniProductUpdateJob.create({
        partner: "gini",
        status: "paused",
        requestSent: false,
        sku: identity.sku,
        skuKey: giniSkuKey(identity.sku),
        productId: identity.productId,
        giniProductId: identity.giniProductId,
        previewId: ready.preview.previewId,
        previewSignature: ready.preview.previewSignature,
        expectedChanges: ready.row.updateChanges,
      });
      await assert.rejects(() => resumeGiniChangedSync(), (err) => err.code === "completed_pilot_replay_refused");
    }
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.method === "PUT" || item.method === "POST" || item.method === "DELETE"), false);
    assert.equal(await GiniProductUpdateJob.countDocuments({ requestSent: true }), 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);
    assert.equal(
      (await GiniChangedPreviewSnapshot.findById(ready.preview.previewId).lean()).pilotUpdateClaimedAt.toISOString(),
      claimedAt.toISOString()
    );
    const audit = await GiniProductUpdateAudit.findOne({ sku: TARGET.sku, requestSent: true }).lean();
    assert.equal(audit.status, "uncertain");
    assert.equal(audit.confirmsPayloadHash, false);
    assert.equal(await GiniChangedPreviewSnapshot.countDocuments(), 1);
  });

  it("does not send a second PUT from a previously claimed snapshot when both gates are enabled", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    const first = await previewRow();
    const claimedAt = new Date("2026-01-01T00:00:00.000Z");
    await GiniChangedPreviewSnapshot.updateOne({ _id: first.preview.previewId }, { $set: { pilotUpdateClaimedAt: claimedAt } });
    await GiniProductUpdateJob.create({
      partner: "gini",
      status: "paused",
      requestSent: false,
      sku: TARGET.sku,
      skuKey: giniSkuKey(TARGET.sku),
      productId: TARGET.productId,
      giniProductId: TARGET.giniProductId,
      previewId: first.preview.previewId,
      previewSignature: first.preview.previewSignature,
      expectedChanges: first.row.updateChanges,
    });
    calls = [];
    await assert.rejects(() => resumeGiniChangedSync(), (err) => err.code === "completed_pilot_replay_refused");
    await assert.rejects(() => startRow(first.preview, first.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.method === "PUT" || item.method === "POST" || item.method === "DELETE"), false);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);
    assert.equal(
      (await GiniChangedPreviewSnapshot.findById(first.preview.previewId).lean()).pilotUpdateClaimedAt.toISOString(),
      claimedAt.toISOString()
    );
    assert.equal(await GiniProductUpdateAudit.countDocuments({ requestSent: true }), 0);
  });

  it("does not store a confirmed hash or send a PUT when the completed pilot is requested again", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    const ready = await previewRow();
    putMode = "wrong-id";
    calls = [];
    await assert.rejects(() => startRow(ready.preview, ready.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);
  });

  it("refuses a quantity change, a different GINI id, an expired preview, and a failed direct GET before any PUT", async () => {
    enableUpdateWrites();
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: GINI_HISTORICAL_PILOT_UPDATE.sku,
        expectedChanges: [{ field: "price", old: 2250, new: 2500 }],
      }),
      (err) => err.code === "historical_pilot_replay_refused"
    );
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: GINI_BLOCKED_PILOT_UPDATE.sku,
        expectedChanges: [{ field: "price", old: GINI_BLOCKED_PILOT_UPDATE.confirmedPrice, new: GINI_BLOCKED_PILOT_UPDATE.plannedPrice }],
      }),
      (err) => err.code === "blocked_pilot_replay_refused"
    );
    await assert.rejects(
      () => startGiniChangedSync({
        confirm: true,
        sku: "ST595SDE",
        expectedChanges: [{ field: "quantity", old: 1, new: 0 }],
      }),
      (err) => err.code === "pilot_sku_not_allowed"
    );
    assert.equal(puts().length, 0);

    await stagePilot();
    await Product.updateOne({ _id: TARGET.productId }, { $set: { "variants.0.sizes.0.stockQuantity": 0 } });
    const quantity = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(quantity.preview, quantity.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    await Product.updateOne({ _id: TARGET.productId }, { $set: { "variants.0.sizes.0.stockQuantity": TARGET.quantity } });
    await GiniChangedPreviewSnapshot.deleteMany({});

    await GiniSyncSendState.updateOne({ sku: TARGET.sku }, { $set: { giniProductId: "575999" } });
    await GiniSyncProductResult.updateOne({ sku: TARGET.sku }, { $set: { giniProductId: "575999" } });
    remote.set(giniSkuKey(TARGET.sku), { id: "575999", sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity });
    const otherId = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(otherId.preview, otherId.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    await GiniSyncSendState.updateOne({ sku: TARGET.sku }, { $set: { giniProductId: TARGET.giniProductId } });
    await GiniSyncProductResult.updateOne({ sku: TARGET.sku }, { $set: { giniProductId: TARGET.giniProductId } });
    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity });
    await GiniChangedPreviewSnapshot.deleteMany({});

    const expired = await previewRow();
    await GiniChangedPreviewSnapshot.updateOne({ _id: expired.preview.previewId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    calls = [];
    await assert.rejects(() => startRow(expired.preview, expired.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);

    await GiniChangedPreviewSnapshot.deleteMany({});
    const unread = await previewRow();
    putMode = "get-500";
    calls = [];
    await assert.rejects(() => startRow(unread.preview, unread.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(unread.preview.previewId).lean()).pilotUpdateClaimedAt, null);
  });

  it("refuses a live category mismatch or a 401 before any PUT", async () => {
    enableUpdateWrites();
    await stagePilot();
    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity, categoryId: 9, subcategoryId: 10 });
    const category = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(category.preview, category.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(category.preview.previewId).lean()).pilotUpdateClaimedAt, null);

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity, categoryId: 1, subcategoryId: 40 });
    await GiniChangedPreviewSnapshot.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    const subcategory = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(subcategory.preview, subcategory.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity, omitCategory: true });
    await GiniChangedPreviewSnapshot.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    const missing = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(missing.preview, missing.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);

    remote.set(giniSkuKey(TARGET.sku), { id: TARGET.giniProductId, sku: TARGET.sku, price: TARGET.confirmedPrice, quantity: TARGET.quantity, categoryId: 1, subcategoryId: 10 });
    await GiniChangedPreviewSnapshot.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    const unauthorized = await previewRow();
    putMode = "auth";
    calls = [];
    await assert.rejects(() => startRow(unauthorized.preview, unauthorized.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal(calls.some((item) => item.url.includes("search=")), false);
    assert.equal((await GiniChangedPreviewSnapshot.findById(unauthorized.preview.previewId).lean()).pilotUpdateClaimedAt, null);
  });

  it("refuses to send when the full payload hash cannot be confirmed", async () => {
    enableUpdateWrites();
    await stagePilot();
    await GiniSyncSendState.updateOne({ sku: TARGET.sku }, { $set: { payloadHash: "not-the-full-hash" } });
    const ready = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(ready.preview, ready.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniChangedPreviewSnapshot.findById(ready.preview.previewId).lean()).pilotUpdateClaimedAt, null);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, "not-the-full-hash");
  });

  it("does not store a new hash or send another PUT for the completed pilot", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    const ready = await previewRow();
    putMode = "readback-stale";
    calls = [];
    await assert.rejects(() => startRow(ready.preview, ready.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);

    putMode = "ok";
    await GiniChangedPreviewSnapshot.deleteMany({});
    await GiniProductUpdateJob.deleteMany({});
    await GiniProductUpdateLock.deleteMany({});
    const again = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(again.preview, again.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);
  });

  it("leaves an existing uncertain audit in place and does not send another PUT", async () => {
    enableUpdateWrites();
    const { planned } = await stagePilot();
    await GiniProductUpdateAudit.create({
      partner: "gini",
      sku: TARGET.sku,
      skuKey: giniSkuKey(TARGET.sku),
      giniProductId: TARGET.giniProductId,
      status: "uncertain",
      requestSent: true,
      confirmsPayloadHash: false,
      changes: [{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }],
      previousPayloadHash: planned.hash,
      nextPayloadHash: "",
      method: "PUT",
      path: `/api/v2.0/third-party/products/${TARGET.sku}`,
    });
    const ready = await previewRow();
    calls = [];
    await assert.rejects(() => startRow(ready.preview, ready.row), (err) => err.code === "completed_pilot_replay_refused");
    assert.equal(puts().length, 0);
    assert.equal((await GiniSyncSendState.findOne({ sku: TARGET.sku }).lean()).payloadHash, planned.hash);
    const audit = await GiniProductUpdateAudit.findOne({ sku: TARGET.sku, requestSent: true }).lean();
    assert.equal(audit.status, "uncertain");
    assert.equal(audit.confirmsPayloadHash, false);
  });
});
