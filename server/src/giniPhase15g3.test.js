import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { User } from "./models/User.js";
import { Product } from "./models/Product.js";
import { Partner } from "./models/Partner.js";
import { Commission } from "./models/Commission.js";
import { GiniConnection } from "./models/GiniConnection.js";
import { GiniCollectionMapping } from "./models/GiniCollectionMapping.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniFullSyncJob } from "./models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "./models/GiniFullSyncItem.js";
import { GiniFullSyncWorkerLock } from "./models/GiniFullSyncWorkerLock.js";
import { GiniProductWriteLock } from "./models/GiniProductWriteLock.js";
import { GiniChangedSyncCampaign } from "./models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "./models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "./models/GiniChangedSyncCampaignSku.js";
import { GiniChangedSyncCampaignConfirmation } from "./models/GiniChangedSyncCampaignConfirmation.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniSyncOneCreateLock } from "./models/GiniSyncOneCreateLock.js";
import { GiniUnresolvedWriteLock } from "./models/GiniUnresolvedWriteLock.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation } from "./services/giniChangedSyncCampaign.js";
import { waitForGiniChangedCampaignExecution } from "./services/giniChangedSyncCampaignExecution.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { markGiniSnapshotAttemptPendingIfWriteAttempted, recordVerifiedGiniSnapshot } from "./services/giniSyncSnapshot.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15g3-secret";

const CLIENT_ID = "gini-phase15g3-client-id";
const CLIENT_SECRET = "gini-phase15g3-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const CONFIRM_ACKS = {
  confirm: true,
  acknowledgeVisibility: true,
  acknowledgeUnsupported: true,
  acknowledgeZeroCommission: true,
};

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let writeMode = "ok";
let nextRemoteId = 63000;

function app() {
  const instance = express();
  instance.use(express.json({ limit: "1mb" }));
  instance.use("/api/admin", adminRouter);
  return instance;
}

function listen(instance) {
  return new Promise((resolve) => {
    const running = instance.listen(0, "127.0.0.1", () => resolve(running));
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
  return { status: response.status, json, raw: JSON.stringify(json) };
}

function mockResponse(status, body = {}, headers = {}) {
  const text = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return headers["content-type"] || "application/json";
        if (key === "retry-after") return headers["retry-after"] || null;
        return headers[key] || null;
      },
    },
    async text() {
      return text;
    },
    async arrayBuffer() {
      return PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
    },
  };
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    const parsed = new URL(url);
    if (method !== "GET") writes.push({ method, path: parsed.pathname, body: options?.body || null });
    if (parsed.pathname.endsWith("/ping")) {
      return mockResponse(200, {
        data: { ok: true, merchant: { id: 6249, business_name: "Brown Store" }, signature: { version: 2 } },
      });
    }
    if (parsed.pathname.endsWith("/profile")) return mockResponse(200, { data: { id: 6249, business_name: "Brown Store" } });
    if (parsed.pathname.endsWith("/categories")) {
      return mockResponse(200, {
        data: [{ id: 3, name: "Electronics", slug: "electronics", is_active: 1, subcategories: [{ id: 12, name: "Audio", slug: "audio", is_active: 1 }] }],
      });
    }
    if (parsed.pathname.endsWith("/attributes")) {
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue"] }]);
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: [] } });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (writeMode === "fail") return mockResponse(500, { message: "create failed" });
      const form = options.body;
      const created = {
        id: nextRemoteId++,
        name: form?.get?.("name") || "Created",
        sku: form?.get?.("sku") || "NEW",
        description: form?.get?.("description") || "Local description for gini pilot product",
        price: Number(form?.get?.("price") || 100000),
        quantity: Number(form?.get?.("quantity") || 0),
        security_stock: Number(form?.get?.("security_stock") || 1),
        category_id: Number(form?.get?.("category_id") || 3),
        subcategory_id: Number(form?.get?.("subcategory_id") || 12),
        is_visible: Number(form?.get?.("is_visible") || 0),
        image: "https://cdn.example/cover.jpg",
        images: ["https://cdn.example/cover.jpg"],
        variants: [],
      };
      remoteProducts = [...remoteProducts.filter((row) => row.sku !== created.sku), created];
      return mockResponse(201, { data: created });
    }
    const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
    if (method === "PATCH" && stock) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(stock[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      const body = options?.body ? JSON.parse(options.body) : {};
      if (body.price != null) found.price = body.price;
      if (body.quantity != null) found.quantity = body.quantity;
      return mockResponse(200, { data: { ...found } });
    }
    if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
    return mockResponse(404, { error: "not found" });
  });
  setGiniImageFetch(async () => mockResponse(200, {}, { "content-type": "image/png" }));
  setGiniImageIntegrityFetch(async () => mockResponse(200, {}, { "content-type": "image/png" }));
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
  await GiniFullSyncConfig.findOneAndUpdate(
    { merchantId: "6249" },
    { merchantId: "6249", maxParentProducts: 10, concurrency: 1, revision: 1 },
    { upsert: true }
  );
}

function simpleVariant(sku, stock) {
  return {
    _id: `${sku}-var`,
    color: { en: "Black" },
    images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
    sizes: [{ _id: `${sku}-size`, size: "small", stockQuantity: stock }],
  };
}

async function createSimpleProduct({ sku, price = 100000, stock = 4 }) {
  return Product.create({
    ibsherId: sku,
    itemCode: sku,
    sku,
    name: { en: sku },
    description: { en: "Local description for gini pilot product" },
    price,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: [simpleVariant(sku, stock)],
  });
}

async function seedExistingRemote(product, { remoteId, remotePrice = 10, remoteStock = 1, visible = 1 }) {
  remoteProducts.push({
    id: remoteId,
    sku: product.itemCode,
    name: product.itemCode,
    description: "Local description for gini pilot product",
    price: remotePrice,
    quantity: remoteStock,
    is_visible: visible,
    category_id: 3,
    subcategory_id: 12,
    image: "https://cdn.example/cover.jpg",
    images: ["https://cdn.example/cover.jpg"],
    variants: [],
  });
  await GiniProductIdentity.create({
    merchantId: "6249",
    brownstoreProductId: String(product._id),
    giniProductId: String(remoteId),
    sku: product.itemCode,
  });
  await GiniSyncSnapshot.create({
    merchantId: "6249",
    brownstoreProductId: String(product._id),
    sku: product.itemCode,
    giniProductId: String(remoteId),
    productType: "simple",
    outboundFingerprint: "old",
    status: "verified",
    verifiedAt: new Date(),
  });
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function runChangedPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniChangedPreviewWorker();
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function prepareCreatePilot(product) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: {
      mode: "create_pilot",
      productIds: [String(product._id)],
      skus: [product.itemCode],
      acknowledgeCreatePilot: true,
    },
  });
}

async function prepareAndWaitCreate(product) {
  const prepared = await prepareCreatePilot(product);
  assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
  await waitForGiniChangedCampaignPreparation();
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

async function confirmCampaign(campaignId) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { ...CONFIRM_ACKS, campaignId },
  });
}

async function ensureProductionPreviewTokenIndex() {
  const indexes = await GiniSyncOnePreview.collection.indexes();
  if (!indexes.some((index) => index.name === "token_1")) {
    await GiniSyncOnePreview.collection.createIndex({ token: 1 }, { unique: true, name: "token_1" });
  }
}

async function seedLegacyPreviewDocuments() {
  await GiniSyncOnePreview.collection.insertMany([
    {
      token: "legacy-preview-token-a",
      productId: "legacy-product-a",
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      token: "legacy-preview-token-b",
      merchantId: "6249",
      brownstoreProductId: "legacy-product-b",
      fingerprint: "legacy-fingerprint-b",
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    {
      merchantId: "6249",
      brownstoreProductId: "legacy-product-missing-token",
      fingerprint: "legacy-fingerprint-missing",
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]);
}

async function previewTokenStates() {
  const rows = await GiniSyncOnePreview.collection
    .aggregate([
      {
        $project: {
          tokenState: {
            $switch: {
              branches: [
                { case: { $eq: [{ $type: "$token" }, "missing"] }, then: "missing" },
                { case: { $eq: [{ $type: "$token" }, "null"] }, then: "null" },
                { case: { $eq: ["$token", ""] }, then: "empty" },
              ],
              default: "present",
            },
          },
        },
      },
    ])
    .toArray();
  return rows.map((row) => row.tokenState);
}

function createApprovals(previewId) {
  return {
    previewId,
    confirm: true,
    acknowledgeCreateOne: true,
    acknowledgeSkuPriceStockImages: true,
    acknowledgeHidden: true,
    acknowledgeNoUpdateOrDelete: true,
    acknowledgeNoCommissionRule: true,
    acknowledgeBrandOmitted: true,
    acknowledgeSecurityStock: true,
  };
}

describe("Gini Phase 15G.3 create-pilot preview token uniqueness", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15g3"));
    const user = await User.create({
      email: "gini-phase15g3@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15g3-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniFullSyncJob.syncIndexes(),
      GiniFullSyncItem.syncIndexes(),
      GiniFullSyncWorkerLock.syncIndexes(),
      GiniProductWriteLock.syncIndexes(),
      GiniSyncOneCreateLock.syncIndexes(),
      GiniProductIdentity.syncIndexes(),
      GiniSyncSnapshot.syncIndexes(),
      GiniSyncOnePreview.syncIndexes(),
      GiniUnresolvedWriteLock.syncIndexes(),
    ]);
    await ensureProductionPreviewTokenIndex();
  });

  after(async () => {
    setGiniFetch(null);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
    if (backupFile && fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
  });

  beforeEach(async () => {
    writes.length = 0;
    remoteProducts = [];
    writeMode = "ok";
    nextRemoteId = 63000;
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    await waitForGiniChangedPreviewWorker();
    await waitForGiniChangedCampaignPreparation();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
      GiniFullSyncPreviewJob.deleteMany({}),
      GiniFullSyncJob.deleteMany({}),
      GiniFullSyncItem.deleteMany({}),
      GiniChangedSyncCampaign.deleteMany({}),
      GiniChangedSyncCampaignItem.deleteMany({}),
      GiniChangedSyncCampaignSku.deleteMany({}),
      GiniChangedSyncCampaignConfirmation.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneCreateLock.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
    await ensureProductionPreviewTokenIndex();
  });

  it("reproduces the production token_1 unique index rejecting a second missing token", async () => {
    const indexes = await GiniSyncOnePreview.collection.indexes();
    const tokenIndex = indexes.find((index) => index.name === "token_1");
    assert.equal(Boolean(tokenIndex?.unique), true);
    assert.deepEqual(tokenIndex.key, { token: 1 });
    await GiniSyncOnePreview.collection.insertOne({
      merchantId: "6249",
      brownstoreProductId: "missing-token-1",
      fingerprint: "one",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await assert.rejects(
      () =>
        GiniSyncOnePreview.collection.insertOne({
          merchantId: "6249",
          brownstoreProductId: "missing-token-2",
          fingerprint: "two",
          expiresAt: new Date(Date.now() + 60_000),
        }),
      (err) => err?.code === 11000 && String(err.message).includes("token_1")
    );
  });

  it("creates unique preview tokens for standalone create and update while legacy documents already exist", async () => {
    await connectMerchant();
    await seedLegacyPreviewDocuments();
    const createProduct = await createSimpleProduct({ sku: "TOKEN-CREATE", stock: 2 });
    const updateProduct = await createSimpleProduct({ sku: "TOKEN-UPDATE", stock: 3 });
    await mapCollection();
    await seedExistingRemote(updateProduct, { remoteId: 63111, remotePrice: 10, remoteStock: 1, visible: 1 });

    const firstCreate = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(createProduct._id), mode: "create_new", securityStock: 1 },
    });
    const secondCreate = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(createProduct._id), mode: "create_new", securityStock: 1 },
    });
    const updatePreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(updateProduct._id) },
    });
    assert.equal(firstCreate.status, 200, firstCreate.raw);
    assert.equal(secondCreate.status, 200, secondCreate.raw);
    assert.equal(updatePreview.status, 200, updatePreview.raw);
    assert.equal(firstCreate.raw.includes("legacy-preview-token"), false);
    assert.equal(Object.hasOwn(firstCreate.json, "token"), false);
    assert.equal(Object.hasOwn(firstCreate.json, "previewToken"), false);

    const created = await GiniSyncOnePreview.find({
      _id: { $in: [firstCreate.json.previewId, secondCreate.json.previewId, updatePreview.json.previewId] },
    }).lean();
    assert.equal(created.length, 3);
    const tokens = created.map((row) => row.token);
    assert.equal(tokens.every((value) => String(value || "").length >= 16), true);
    assert.equal(new Set(tokens).size, 3);
    const states = await previewTokenStates();
    assert.equal(states.filter((state) => state === "missing" || state === "null").length, 1);
    assert.equal(writes.length, 0);
  });

  it("lets the create pilot prepare, confirm, and execute after existing preview documents", async () => {
    await connectMerchant();
    await recordBackup();
    await seedLegacyPreviewDocuments();
    const product = await createSimpleProduct({ sku: "TOKEN-PILOT", stock: 1 });
    await mapCollection();
    await runChangedPreview();
    const firstPrepare = await prepareAndWaitCreate(product);
    assert.equal(firstPrepare.json.campaign.status, "prepared", JSON.stringify(firstPrepare.json));
    const repeated = await prepareCreatePilot(product);
    assert.equal([202, 409].includes(repeated.status), true, JSON.stringify(repeated.json));
    if (repeated.status === 202) await waitForGiniChangedCampaignPreparation();
    const prepared = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(status.json.campaign.status), true, JSON.stringify(status.json.campaign));
    assert.equal(writes.filter((row) => row.method === "POST").length, 1);
    assert.equal(remoteProducts.length, 1);
    assert.equal(remoteProducts[0].is_visible, 0);
    const identity = await GiniProductIdentity.findOne({ merchantId: "6249", brownstoreProductId: String(product._id) }).lean();
    const snapshot = await GiniSyncSnapshot.findOne({ merchantId: "6249", brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity?.giniProductId, String(remoteProducts[0].id));
    assert.equal(snapshot?.status, "verified");
    assert.equal(snapshot?.giniProductId, String(remoteProducts[0].id));
    const preview = await GiniSyncOnePreview.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(String(preview?.token || "").length >= 16, true);
  });

  it("does not treat a failed pre-write create as a verified baseline and allows a safe retry", async () => {
    await connectMerchant();
    await recordBackup();
    await seedLegacyPreviewDocuments();
    const product = await createSimpleProduct({ sku: "TOKEN-RETRY", stock: 1 });
    await mapCollection();
    await GiniSyncSnapshot.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      sku: product.itemCode,
      giniProductId: "",
      status: "pending",
    });
    await runChangedPreview();
    const listed = await call("GET", "/api/admin/platforms/gini/changed-sync/products?limit=50&q=TOKEN-RETRY");
    const row = (listed.json.products || []).find((item) => item.sku === "TOKEN-RETRY");
    assert.equal(row?.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(row?.remoteGiniId || "", "");

    const verifiedWithoutRemote = await recordVerifiedGiniSnapshot({
      merchantId: "6249",
      local: { brownstoreProductId: String(product._id), sku: product.itemCode, productType: "simple" },
      remoteGiniId: "",
      action: "READY_TO_CREATE_SIMPLE",
    });
    assert.equal(verifiedWithoutRemote, null);
    const skippedPending = await markGiniSnapshotAttemptPendingIfWriteAttempted({
      merchantId: "6249",
      productId: "prewrite-product",
      sku: "PREWRITE",
      jobId: "job-prewrite",
    });
    assert.equal(skippedPending, null);
    assert.equal(await GiniSyncSnapshot.countDocuments({ brownstoreProductId: "prewrite-product" }), 0);
    const stillPending = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(stillPending.status, "pending");
    assert.equal(stillPending.giniProductId, "");

    writeMode = "fail";
    const prepared = await prepareAndWaitCreate(product);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const failed = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(
      ["completed_with_issues", "failed", "interrupted", "reconciliation_required"].includes(failed.json.campaign.status),
      true,
      JSON.stringify(failed.json.campaign)
    );
    assert.equal(writes.filter((row) => row.method === "POST").length, 1);
    const identityAfterFail = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    const snapshotAfterFail = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identityAfterFail, null);
    assert.notEqual(snapshotAfterFail?.status, "verified");
    assert.equal(snapshotAfterFail?.giniProductId || "", "");
    assert.equal(remoteProducts.length, 0);

    writeMode = "ok";
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    await runChangedPreview();
    const retryPrepared = await prepareAndWaitCreate(product);
    const retryConfirmed = await confirmCampaign(retryPrepared.json.campaign.id);
    assert.equal(retryConfirmed.status, 200, JSON.stringify(retryConfirmed.json));
    writes.length = 0;
    const retryStarted = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: retryPrepared.json.campaign.id },
    });
    assert.equal(retryStarted.status, 202, JSON.stringify(retryStarted.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const retried = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(retried.json.campaign.status), true, JSON.stringify(retried.json.campaign));
    assert.equal(writes.filter((row) => row.method === "POST").length, 1);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    const snapshot = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(Boolean(identity?.giniProductId), true);
    assert.equal(snapshot?.status, "verified");
    assert.equal(snapshot?.giniProductId, identity.giniProductId);
  });

  it("keeps standalone create confirmation, expiry, and replay protection with the production token index", async () => {
    await connectMerchant();
    await seedLegacyPreviewDocuments();
    const product = await createSimpleProduct({ sku: "TOKEN-STANDALONE", stock: 2 });
    await mapCollection();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), securityStock: 1 },
    });
    assert.equal(preview.json.status, "ready_for_confirmation", preview.raw);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: createApprovals(preview.json.previewId),
    });
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    const replay = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: createApprovals(preview.json.previewId),
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.json.code, "duplicate_submission");

    const expiryProduct = await createSimpleProduct({ sku: "TOKEN-EXPIRE", stock: 2 });
    const fresh = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(expiryProduct._id), mode: "create_new", securityStock: 1 },
    });
    assert.equal(fresh.json.status, "ready_for_confirmation", fresh.raw);
    await GiniSyncOnePreview.updateOne(
      { _id: fresh.json.previewId },
      { $set: { expiresAt: new Date(Date.now() - 1000), consumedAt: null, status: "ready_for_confirmation" } }
    );
    const expired = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: createApprovals(fresh.json.previewId),
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "expired_preview");
  });
});
