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
import { GiniBaselineAdoption } from "./models/GiniBaselineAdoption.js";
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
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep, markInterruptedGiniFullSyncs } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import {
  markInterruptedGiniChangedSyncCampaigns,
  waitForGiniChangedCampaignPreparation,
} from "./services/giniChangedSyncCampaign.js";
import {
  isGiniChangedCampaignExecutionEnabled,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import {
  isGiniBulkExecutionEnabled,
  isGiniProductionExecutionFlagEnabled,
} from "./services/giniBulkExecutionGate.js";
import { evaluateGiniSafetyIndexPreflight } from "./services/giniSafetyIndexes.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";
import { campaignControls } from "../../client/src/lib/giniChangedSyncDisplay.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15b-secret";

const CLIENT_ID = "gini-phase15b-client-id";
const CLIENT_SECRET = "gini-phase15b-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const CONFIRM_ACKS = {
  confirm: true,
  acknowledgeVisibility: true,
  acknowledgeUnsupported: true,
  acknowledgeZeroCommission: true,
};
const CREATE_ACKS = {
  confirm: true,
  acknowledgeCreateOne: true,
  acknowledgeSkuPriceStockImages: true,
  acknowledgeHidden: true,
  acknowledgeNoUpdateOrDelete: true,
  acknowledgeNoCommissionRule: true,
  acknowledgeBrandOmitted: true,
  acknowledgeSecurityStock: true,
};

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let writeMode = "ok";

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
  return { status: response.status, json };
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
    if (method !== "GET" && writeMode === "rate_limited") {
      return mockResponse(429, { message: "rate limited" }, { "retry-after": "12" });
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
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      return mockResponse(500, { message: "creates are not part of the first pilot" });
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

async function preparePilot(product, extra = {}) {
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: { mode: "pilot", productIds: [String(product._id)], skus: [product.itemCode], ...extra },
  });
  assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
  await waitForGiniChangedCampaignPreparation();
  const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  return status.json;
}

async function confirmCampaign(campaignId) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { ...CONFIRM_ACKS, campaignId },
  });
}

describe("Gini Phase 15B production gate and controlled pilot", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15b"));
    const user = await User.create({
      email: "gini-phase15b@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15b-backup-${Date.now()}.bin`);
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
      GiniBaselineAdoption.syncIndexes(),
    ]);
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
  });

  it("keeps the production gate default off and ignores test flags in production", () => {
    const previousEnv = process.env.NODE_ENV;
    const previousFlag = process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    const previousTest = process.env.GINI_CAMPAIGN_EXECUTION_TEST;
    const previousContext = process.env.NODE_TEST_CONTEXT;
    try {
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_TEST = "1";
      process.env.NODE_TEST_CONTEXT = "1";
      assert.equal(isGiniProductionExecutionFlagEnabled(), false);
      assert.equal(isGiniBulkExecutionEnabled(), false);
      assert.equal(isGiniChangedCampaignExecutionEnabled(), false);
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      assert.equal(isGiniBulkExecutionEnabled(), true);
      process.env.NODE_ENV = "development";
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      process.env.GINI_CAMPAIGN_EXECUTION_TEST = "1";
      setGiniFetch(null);
      assert.equal(isGiniBulkExecutionEnabled(), false);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      if (previousFlag == null) delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      else process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = previousFlag;
      if (previousTest == null) delete process.env.GINI_CAMPAIGN_EXECUTION_TEST;
      else process.env.GINI_CAMPAIGN_EXECUTION_TEST = previousTest;
      if (previousContext == null) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = previousContext;
      installFetch();
    }
  });

  it("separates confirmation from start and writes nothing until a manual start", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "PILOT-1", stock: 4 });
    await mapCollection();
    await seedExistingRemote(product, { remoteId: 51001, remotePrice: 10, remoteStock: 1, visible: 1 });
    await runChangedPreview();
    const prepared = await preparePilot(product);
    assert.equal(prepared.campaign.status, "prepared", JSON.stringify(prepared));
    assert.equal(prepared.campaign.approvalScope.mode, "pilot");
    assert.equal(prepared.campaign.approvedCount, 1);
    writes.length = 0;
    const confirmed = await confirmCampaign(prepared.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.executionStarted, false);
    assert.equal(confirmed.json.campaign.status, "confirmed");
    assert.equal(writes.length, 0);
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(status.json.campaign.status), true, JSON.stringify(status.json.campaign));
    assert.equal(writes.some((row) => row.method === "PATCH"), true);
    assert.equal(remoteProducts[0].is_visible, 1);
    assert.equal(status.json.campaign.frozenConcurrency, 1);
    assert.equal(status.json.campaign.batchLimit <= 10, true);
  });

  it("rejects production writes, legacy bypass, out-of-scope products, and excluded SKUs", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "PILOT-2", stock: 3 });
    const extra = await createSimpleProduct({ sku: "PILOT-OUT", stock: 3 });
    await mapCollection();
    await seedExistingRemote(product, { remoteId: 51002 });
    await seedExistingRemote(extra, { remoteId: 51003 });
    await runChangedPreview();
    const tooMany = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: {
        mode: "pilot",
        productIds: ["1", "2", "3", "4", "5", "6"],
        skus: ["a", "b", "c", "d", "e", "f"],
      },
    });
    assert.equal(tooMany.status, 409);
    const excluded = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(product._id)], skus: ["11819"] },
    });
    assert.equal(excluded.status, 409);
    const excludedOther = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(product._id)], skus: ["02071459890"] },
    });
    assert.equal(excludedOther.status, 409);
    const prepared = await preparePilot(product);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.campaign.id }).lean();
    assert.equal(items.length, 1);
    assert.equal(items[0].sku, "PILOT-2");
    const confirmed = await confirmCampaign(prepared.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    await GiniChangedSyncCampaign.updateOne(
      { _id: prepared.campaign.id },
      { $set: { "approvalScope.productIds": [String(product._id), String(extra._id)] } }
    );
    const expanded = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.campaign.id },
    });
    assert.equal(expanded.status, 409);
    await GiniChangedSyncCampaign.updateOne(
      { _id: prepared.campaign.id },
      { $set: { "approvalScope.productIds": [String(product._id)], "approvalScope.skus": ["PILOT-2"] } }
    );
    const previousEnv = process.env.NODE_ENV;
    const previousContext = process.env.NODE_TEST_CONTEXT;
    const previousTest = process.env.GINI_CAMPAIGN_EXECUTION_TEST;
    try {
      process.env.NODE_ENV = "production";
      process.env.NODE_TEST_CONTEXT = "1";
      process.env.GINI_CAMPAIGN_EXECUTION_TEST = "1";
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      writes.length = 0;
      const blockedStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
        body: { campaignId: prepared.campaign.id },
      });
      assert.equal(blockedStart.status, 403);
      const blockedFull = await call("POST", "/api/admin/platforms/gini/full-sync/confirm", {
        body: { jobId: "missing", confirm: true, acknowledgeVisibility: true, acknowledgeNoUnsupported: true },
      });
      assert.equal(blockedFull.status, 403);
      const blockedChanged = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
        body: { jobId: "missing", confirm: true },
      });
      assert.equal(blockedChanged.status, 403);
      const blockedResume = await call("POST", "/api/admin/platforms/gini/full-sync/resume");
      assert.equal(blockedResume.status, 403);
      const blockedChangedResume = await call("POST", "/api/admin/platforms/gini/changed-sync/resume");
      assert.equal(blockedChangedResume.status, 403);
      assert.equal(writes.length, 0);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      if (previousContext == null) delete process.env.NODE_TEST_CONTEXT;
      else process.env.NODE_TEST_CONTEXT = previousContext;
      if (previousTest == null) delete process.env.GINI_CAMPAIGN_EXECUTION_TEST;
      else process.env.GINI_CAMPAIGN_EXECUTION_TEST = previousTest;
    }
  });

  it("blocks prior uncertain creates, missing indexes, stale payloads, cooldown, pause, cancel, and restart", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "PILOT-3", stock: 5 });
    const fresh = await createSimpleProduct({ sku: "NEW-UNCERTAIN", stock: 2 });
    await mapCollection();
    await seedExistingRemote(product, { remoteId: 51004, visible: 0 });
    await runChangedPreview();
    await GiniSyncOneAttempt.create({
      merchantId: "6249",
      brownstoreProductId: String(fresh._id),
      sku: "NEW-UNCERTAIN",
      operation: "create_new",
      requestStatus: "uncertain_outcome",
    });
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(fresh._id), securityStock: 1 },
    });
    assert.equal(preview.json.blocked, true, JSON.stringify(preview.json));
    assert.equal(JSON.stringify(preview.json).includes("uncertain_create_requires_reconciliation"), true);
    writes.length = 0;
    if (preview.json.previewId) {
      const blockedCreate = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
        body: { ...CREATE_ACKS, previewId: preview.json.previewId },
      });
      assert.equal(blockedCreate.status, 409);
    }
    assert.equal(writes.filter((row) => row.method === "POST").length, 0);

    const prepared = await preparePilot(product);
    const confirmed = await confirmCampaign(prepared.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));

    try {
      await GiniChangedSyncCampaignItem.collection.dropIndex("campaignId_1_brownstoreProductId_1");
      const missingIndex = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
        body: { campaignId: prepared.campaign.id },
      });
      assert.equal(missingIndex.status, 409);
      assert.equal(["required_index_missing", "required_index_incompatible"].includes(missingIndex.json.code), true);
    } finally {
      await GiniChangedSyncCampaignItem.syncIndexes();
    }
    const indexes = await evaluateGiniSafetyIndexPreflight();
    assert.equal(indexes.ok, true, JSON.stringify(indexes));

    await Product.updateOne({ _id: product._id }, { $set: { price: 123000 } });
    writes.length = 0;
    const staleStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.campaign.id },
    });
    if (staleStart.status === 202) {
      await waitForGiniChangedCampaignExecution();
      await waitForGiniFullSyncWorker();
    } else {
      assert.equal(staleStart.status, 409, JSON.stringify(staleStart.json));
    }
    const staleStatus = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(writes.some((row) => row.method === "PATCH"), false);
    assert.equal(["confirmed", "completed_with_issues", "interrupted", "paused"].includes(staleStatus.json.campaign.status), true);

    await Product.updateOne({ _id: product._id }, { $set: { price: 100000 } });
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    await runChangedPreview();
    const freshPrepared = await preparePilot(product);
    const freshConfirmed = await confirmCampaign(freshPrepared.campaign.id);
    assert.equal(freshConfirmed.status, 200, JSON.stringify(freshConfirmed.json));

    await GiniFullSyncPreviewJob.updateMany({}, { $set: { finishedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } });
    await Product.updateOne({ _id: product._id }, { $set: { price: 123000 } });
    const stale = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: freshPrepared.campaign.id },
    });
    assert.equal(stale.status, 409);
    await Product.updateOne({ _id: product._id }, { $set: { price: 100000 } });
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await runChangedPreview();
    const ratePrepared = await preparePilot(product);
    const rateConfirmed = await confirmCampaign(ratePrepared.campaign.id);
    assert.equal(rateConfirmed.status, 200, JSON.stringify(rateConfirmed.json));

    writeMode = "rate_limited";
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: ratePrepared.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const paused = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["paused", "interrupted", "reconciliation_required"].includes(paused.json.campaign.status), true, JSON.stringify(paused.json.campaign));
    assert.equal(Boolean(paused.json.campaign.rateLimitCooldownUntil), true, JSON.stringify(paused.json.campaign));
    assert.equal(String(paused.json.campaign.rateLimitRetryAfter), "12");
    assert.equal(new Date(paused.json.campaign.rateLimitCooldownUntil).getTime() > Date.now() + 1000, true);
    writeMode = "ok";
    await GiniChangedSyncCampaign.updateOne(
      { _id: ratePrepared.campaign.id },
      { $set: { status: "paused", rateLimitCooldownUntil: new Date(Date.now() + 20000) } }
    );
    const cooldownResume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: ratePrepared.campaign.id },
    });
    assert.equal(cooldownResume.status, 409);
    const writesBeforeRestart = writes.length;
    await GiniChangedSyncCampaign.updateOne({ _id: ratePrepared.campaign.id }, { $set: { status: "running" } });
    await markInterruptedGiniFullSyncs();
    await markInterruptedGiniChangedSyncCampaigns();
    const interrupted = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["interrupted", "reconciliation_required", "paused"].includes(interrupted.json.campaign.status), true);
    assert.equal(writes.length, writesBeforeRestart);

    const cancelled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel", {
      body: { campaignId: ratePrepared.campaign.id },
    });
    assert.equal([200, 202].includes(cancelled.status), true, JSON.stringify(cancelled.json));
    const restartAfterCancel = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: ratePrepared.campaign.id },
    });
    assert.equal(restartAfterCancel.status, 409);

    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url), "utf8");
    assert.match(source, /t\.giniPrepareCampaign/);
    assert.match(source, /t\.giniConfirmCampaign/);
    assert.match(source, /t\.giniStartExecution/);
    assert.doesNotMatch(source, /if \(executionEnabled\) \{\s*await api\.startGiniChangedSyncCampaign/);
    assert.match(source, /giniRecoverCampaignConfirm/);
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of ["giniPrepareCampaign", "giniConfirmCampaign", "giniStartExecution", "giniProductionGateStatus", "giniOperationalExclusions"]) {
        assert.equal(typeof translations[lang][key], "string");
      }
    }
    assert.equal(campaignControls({ status: "confirmed" }, false).start, false);
    assert.equal(remoteProducts[0].is_visible, 0);
  });
});
