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
import { waitForGiniChangedCampaignExecution } from "./services/giniChangedSyncCampaignExecution.js";
import {
  isGiniBulkExecutionEnabled,
  isGiniCreatePilotAuthorized,
  isGiniCreatePilotFlagEnabled,
  isGiniProductionExecutionFlagEnabled,
} from "./services/giniBulkExecutionGate.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15g-secret";

const CLIENT_ID = "gini-phase15g-client-id";
const CLIENT_SECRET = "gini-phase15g-client-secret";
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
let nextRemoteId = 61000;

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
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (writeMode === "uncertain") return mockResponse(500, { message: "uncertain create" });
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

async function prepareCreatePilot(product, extra = {}) {
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: {
      mode: "create_pilot",
      productIds: [String(product._id)],
      skus: [product.itemCode],
      acknowledgeCreatePilot: true,
      ...extra,
    },
  });
  return prepared;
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

describe("Gini Phase 15G controlled live create pilot", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15g"));
    const user = await User.create({
      email: "gini-phase15g@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15g-backup-${Date.now()}.bin`);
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
    nextRemoteId = 61000;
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
  });

  it("creates exactly one Hidden product and persists identity only after verified read-back", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "CREATE-1", stock: 4 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareAndWaitCreate(product);
    assert.equal(prepared.json.campaign.status, "prepared", JSON.stringify(prepared.json));
    assert.equal(prepared.json.campaign.approvalScope.mode, "create_pilot");
    assert.equal(prepared.json.campaign.approvedCount, 1);
    assert.deepEqual(prepared.json.campaign.approvalScope.productIds, [String(product._id)]);
    assert.deepEqual(prepared.json.campaign.approvalScope.skus, ["CREATE-1"]);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(items.length, 1);
    assert.equal(items[0].brownstoreProductId, String(product._id));
    assert.equal(items[0].sku, "CREATE-1");
    assert.equal(items[0].requestedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(items[0].proposedVisibility, 0);
    writes.length = 0;
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.executionStarted, false);
    assert.equal(writes.length, 0);
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(status.json.campaign.status), true, JSON.stringify(status.json.campaign));
    assert.equal(writes.filter((row) => row.method === "POST").length, 1);
    assert.equal(writes.some((row) => row.method === "PATCH"), false);
    assert.equal(remoteProducts.length, 1);
    assert.equal(remoteProducts[0].sku, "CREATE-1");
    assert.equal(remoteProducts[0].is_visible, 0);
    const identity = await GiniProductIdentity.findOne({ merchantId: "6249", brownstoreProductId: String(product._id) }).lean();
    const snapshot = await GiniSyncSnapshot.findOne({ merchantId: "6249", brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity?.giniProductId, String(remoteProducts[0].id));
    assert.equal(snapshot?.status, "verified");
    assert.equal(status.json.campaign.frozenConcurrency, 1);
  });

  it("rejects a duplicate remote SKU, excluded SKUs, and more than one create product", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "CREATE-DUP", stock: 3 });
    const extra = await createSimpleProduct({ sku: "CREATE-EXTRA", stock: 3 });
    await mapCollection();
    remoteProducts.push({
      id: 61999,
      sku: "CREATE-DUP",
      name: "CREATE-DUP",
      description: "Local description for gini pilot product",
      price: 100000,
      quantity: 3,
      is_visible: 0,
      variants: [],
    });
    await runChangedPreview();
    const duplicate = await prepareCreatePilot(product);
    assert.equal(duplicate.status, 409, JSON.stringify(duplicate.json));
    const tooMany = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: {
        mode: "create_pilot",
        productIds: [String(product._id), String(extra._id)],
        skus: ["CREATE-DUP", "CREATE-EXTRA"],
        acknowledgeCreatePilot: true,
      },
    });
    assert.equal(tooMany.status, 400);
    const excluded = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "create_pilot", productIds: [String(product._id)], skus: ["11819"], acknowledgeCreatePilot: true },
    });
    assert.equal(excluded.status, 409);
    const excludedOther = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "create_pilot", productIds: [String(product._id)], skus: ["02071459890"], acknowledgeCreatePilot: true },
    });
    assert.equal(excludedOther.status, 409);
    assert.equal(writes.filter((row) => row.method === "POST").length, 0);
  });

  it("rejects stale preview, mapping drift, and unauthorized products", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "CREATE-STALE", stock: 2 });
    const other = await createSimpleProduct({ sku: "CREATE-OTHER", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const unauthorized = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: {
        mode: "create_pilot",
        productIds: [String(product._id)],
        skus: [other.itemCode],
        acknowledgeCreatePilot: true,
      },
    });
    assert.equal(unauthorized.status, 409);
    const missingAck = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "create_pilot", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(missingAck.status, 400);
    const prepared = await prepareAndWaitCreate(product);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    await Product.updateOne({ _id: product._id }, { $set: { price: 123000 } });
    writes.length = 0;
    const staleStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    if (staleStart.status === 202) {
      await waitForGiniChangedCampaignExecution();
      await waitForGiniFullSyncWorker();
    } else {
      assert.equal(staleStart.status, 409, JSON.stringify(staleStart.json));
    }
    const staleStatus = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(writes.filter((row) => row.method === "POST").length, 0);
    assert.equal(["confirmed", "completed_with_issues", "interrupted", "paused"].includes(staleStatus.json.campaign.status), true);

    await Product.updateOne({ _id: product._id }, { $set: { price: 100000 } });
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    await runChangedPreview();
    const fresh = await prepareAndWaitCreate(product);
    const freshConfirmed = await confirmCampaign(fresh.json.campaign.id);
    assert.equal(freshConfirmed.status, 200, JSON.stringify(freshConfirmed.json));
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    const mappingStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: fresh.json.campaign.id },
    });
    assert.equal(mappingStart.status, 409, JSON.stringify(mappingStart.json));
    assert.equal(writes.filter((row) => row.method === "POST").length, 0);
  });

  it("reconciles an uncertain create without retrying the POST", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "CREATE-UNCERTAIN", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareAndWaitCreate(product);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writeMode = "uncertain";
    writes.length = 0;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(
      ["interrupted", "reconciliation_required", "completed_with_issues", "failed"].includes(status.json.campaign.status),
      true,
      JSON.stringify(status.json.campaign)
    );
    assert.equal(writes.filter((row) => row.method === "POST").length, 1);
    const identity = await GiniProductIdentity.findOne({ merchantId: "6249", brownstoreProductId: String(product._id) }).lean();
    const snapshot = await GiniSyncSnapshot.findOne({ merchantId: "6249", brownstoreProductId: String(product._id), status: "verified" }).lean();
    assert.equal(identity, null);
    assert.equal(snapshot, null);
    const resume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal([409, 403].includes(resume.status), true, JSON.stringify(resume.json));
    assert.equal(writes.filter((row) => row.method === "POST").length, 1);
  });

  it("does not auto-resume a create pilot after restart", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "CREATE-RESTART", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareAndWaitCreate(product);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    await GiniChangedSyncCampaign.updateOne({ _id: prepared.json.campaign.id }, { $set: { status: "running" } });
    const writesBefore = writes.length;
    await markInterruptedGiniFullSyncs();
    await markInterruptedGiniChangedSyncCampaigns();
    const interrupted = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["interrupted", "reconciliation_required", "paused", "confirmed"].includes(interrupted.json.campaign.status), true);
    assert.equal(writes.length, writesBefore);
    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url), "utf8");
    assert.match(source, /mode: "create_pilot"/);
    assert.match(source, /t\.giniPrepareCampaign/);
    assert.match(source, /t\.giniConfirmCampaign/);
    assert.match(source, /t\.giniStartExecution/);
    assert.doesNotMatch(source, /if \(executionEnabled\) \{\s*await api\.startGiniChangedSyncCampaign/);
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of ["giniCreatePilotMode", "giniAcknowledgeCreatePilot", "giniCreatePilotGateStatus"]) {
        assert.equal(typeof translations[lang][key], "string");
      }
    }
  });

  it("keeps the existing update pilot working and production create gates disabled by default", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "UPDATE-KEEP", stock: 3 });
    await mapCollection();
    await seedExistingRemote(product, { remoteId: 62001, remotePrice: 10, remoteStock: 1, visible: 1 });
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.campaign.approvalScope.mode, "pilot");
    const confirmed = await confirmCampaign(status.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: status.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    assert.equal(writes.some((row) => row.method === "PATCH"), true);
    assert.equal(remoteProducts[0].is_visible, 1);

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    const createProduct = await createSimpleProduct({ sku: "CREATE-GATE", stock: 2 });
    await runChangedPreview();
    const createPrepared = await prepareAndWaitCreate(createProduct);
    const createConfirmed = await confirmCampaign(createPrepared.json.campaign.id);
    assert.equal(createConfirmed.status, 200, JSON.stringify(createConfirmed.json));

    const previousEnv = process.env.NODE_ENV;
    const previousFlag = process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    const previousCreate = process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
      assert.equal(isGiniProductionExecutionFlagEnabled(), false);
      assert.equal(isGiniCreatePilotFlagEnabled(), false);
      assert.equal(isGiniBulkExecutionEnabled(), false);
      assert.equal(isGiniCreatePilotAuthorized(), false);
      writes.length = 0;
      const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
        body: { campaignId: createPrepared.json.campaign.id },
      });
      assert.equal(blocked.status, 403);
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      const stillBlocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
        body: { campaignId: createPrepared.json.campaign.id },
      });
      assert.equal(stillBlocked.status, 403);
      assert.equal(stillBlocked.json.code, "create_pilot_not_authorized");
      assert.equal(writes.length, 0);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      if (previousFlag == null) delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      else process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = previousFlag;
      if (previousCreate == null) delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
      else process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED = previousCreate;
    }
  });
});
