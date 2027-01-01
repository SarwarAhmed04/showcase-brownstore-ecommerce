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
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniFullSyncJob } from "./models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "./models/GiniFullSyncItem.js";
import { GiniChangedSyncCampaign } from "./models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "./models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "./models/GiniChangedSyncCampaignSku.js";
import { GiniChangedSyncCampaignConfirmation } from "./models/GiniChangedSyncCampaignConfirmation.js";
import { GiniRemoteCatalogSnapshot } from "./models/GiniRemoteCatalogSnapshot.js";
import { GiniRemoteCatalogProduct } from "./models/GiniRemoteCatalogProduct.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import {
  markInterruptedGiniChangedSyncCampaigns,
  setGiniChangedCampaignPreparationGate,
  setGiniChangedCampaignPreparationSleep,
  waitForGiniChangedCampaignPreparation,
} from "./services/giniChangedSyncCampaign.js";
import {
  setGiniChangedCampaignExecutionGate,
  setGiniChangedCampaignExecutionSleep,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { findValidSuccessfulMixedCanary } from "./services/giniCatalogCanaryAuthorization.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i6-secret";

const CLIENT_ID = "gini-phase15i6-client-id";
const CLIENT_SECRET = "gini-phase15i6-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const CONFIRM_ACKS = {
  confirm: true,
  acknowledgeVisibility: true,
  acknowledgeUnsupported: true,
  acknowledgeZeroCommission: true,
};
const ADOPT_ACKS = {
  confirm: true,
  acknowledgeNoRemoteWrite: true,
  acknowledgeLocalPersistenceOnly: true,
};

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let nextRemoteId = 99600;
let nextSeedRemoteId = 93000;
let rateLimitEnabled = false;
let remaining = 60;
let forceGet429 = false;
let forceWrite429 = false;
let lookupFailSku = "";
const preparationWaits = [];
const executionWaits = [];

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

function rateHeaders(headers = {}) {
  if (!rateLimitEnabled) return headers;
  return { ...headers, "x-ratelimit-remaining": String(Math.max(0, remaining)) };
}

function mockResponse(status, body = {}, headers = {}) {
  const text = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const merged = rateHeaders(headers);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return merged["content-type"] || "application/json";
        if (key === "retry-after") return merged["retry-after"] || null;
        return merged[key] || null;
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

function consumeQuota() {
  if (!rateLimitEnabled) return null;
  if (remaining <= 0) {
    remaining = 0;
    return mockResponse(429, { message: "rate limited" }, { "retry-after": "1", "x-ratelimit-remaining": "0" });
  }
  remaining -= 1;
  return null;
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    const parsed = new URL(url);
    const limited = consumeQuota();
    if (limited) return limited;
    if (method !== "GET") writes.push({ method, path: parsed.pathname, body: options?.body || null });
    if (forceGet429 && method === "GET" && parsed.pathname.includes("/products")) {
      return mockResponse(429, { message: "rate limited" }, { "retry-after": "1", "x-ratelimit-remaining": "0" });
    }
    if (forceWrite429 && method !== "GET") {
      return mockResponse(429, { message: "rate limited" }, { "retry-after": "1", "x-ratelimit-remaining": "0" });
    }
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
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      if (lookupFailSku && sku === lookupFailSku) {
        return mockResponse(500, { message: "lookup failed" });
      }
      const page = Number(parsed.searchParams.get("page") || 1);
      const perPage = Number(parsed.searchParams.get("per_page") || 100);
      const filtered = remoteProducts.filter((row) => !sku || row.sku === sku);
      const start = (page - 1) * perPage;
      const data = sku ? filtered : filtered.slice(start, start + perPage);
      return mockResponse(200, {
        data,
        meta: { current_page: page, last_page: Math.max(1, Math.ceil(filtered.length / perPage) || 1), total: filtered.length },
      });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: [] } });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      const form = options.body;
      const created = {
        id: nextRemoteId++,
        name: form?.get?.("name") || "Created",
        sku: form?.get?.("sku") || "NEW",
        description: form?.get?.("description") || "Local description for gini catalog product",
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
    description: { en: "Local description for gini catalog product" },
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

function pushRemote(product, { remoteId, price, stock, visible = 1 } = {}) {
  remoteProducts.push({
    id: remoteId,
    sku: product.itemCode,
    name: product.itemCode,
    description: "Local description for gini catalog product",
    price,
    quantity: stock,
    is_visible: visible,
    category_id: 3,
    subcategory_id: 12,
    image: "https://cdn.example/cover.jpg",
    images: ["https://cdn.example/cover.jpg"],
    variants: [],
  });
}

async function adoptProduct(product) {
  const preview = await call("POST", "/api/admin/platforms/gini/sync-one/baseline-adoption/preview", {
    body: { productId: String(product._id) },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.blocked, false, JSON.stringify(preview.json));
  const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/baseline-adoption/confirm", {
    body: { ...ADOPT_ACKS, previewId: preview.json.previewId },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  return confirmed.json;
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

async function waitForPreparation() {
  await waitForGiniChangedCampaignPreparation();
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

async function waitForExecution() {
  await waitForGiniChangedCampaignExecution();
  await waitForGiniFullSyncWorker();
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

async function authorizeBulk() {
  await connectMerchant();
  await recordBackup();
  return authorizeCatalogBulkWithMixedCanary({
    call,
    createNew: (sku) => createSimpleProduct({ sku, stock: 2 }),
    createUpdate: (sku) => createSimpleProduct({ sku, stock: 4, price: 100000 }),
    seedUpdate: async (product, remoteId) => {
      pushRemote(product, { remoteId, price: 70000, stock: 1, visible: 1 });
      await mapCollection();
      return adoptProduct(product);
    },
    mapCollection,
    runChangedPreview,
    waitForPreparation: waitForGiniChangedCampaignPreparation,
    waitForExecution: waitForGiniChangedCampaignExecution,
    waitForFullSync: waitForGiniFullSyncWorker,
  });
}

async function seedBulkCatalog({ prefix, creates = 12, updates = 8 } = {}) {
  const created = [];
  const updated = [];
  for (let index = 1; index <= creates; index += 1) {
    created.push(await createSimpleProduct({ sku: `${prefix}-NEW-${String(index).padStart(3, "0")}`, stock: 2 }));
  }
  for (let index = 1; index <= updates; index += 1) {
    const product = await createSimpleProduct({
      sku: `${prefix}-UPD-${String(index).padStart(3, "0")}`,
      stock: 4,
      price: 100000,
    });
    nextSeedRemoteId += 1;
    pushRemote(product, { remoteId: nextSeedRemoteId, price: 70000, stock: 1, visible: 1 });
    const adopted = await adoptProduct(product);
    assert.equal(adopted.result, "identity_only", JSON.stringify(adopted));
    updated.push(product);
  }
  await GiniBaselineAdoption.updateMany(
    { sku: { $regex: `^${prefix}-UPD-` } },
    { $set: { verifiedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } }
  );
  return { created, updated };
}

async function prepareBulk() {
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: { mode: "catalog" },
  });
  assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
  return waitForPreparation();
}

describe("Gini Phase 15I.6 bulk preparation rate-limit recovery", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i6"));
    const user = await User.create({
      email: "gini-phase15i6@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i6-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniSyncOnePreview.syncIndexes(),
      GiniBaselineAdoption.syncIndexes(),
    ]);
  });

  after(async () => {
    setGiniFetch(null);
    setGiniChangedCampaignPreparationSleep(null);
    setGiniChangedCampaignExecutionSleep(null);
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
    nextRemoteId = 99600;
    nextSeedRemoteId = 93000;
    rateLimitEnabled = false;
    remaining = 60;
    forceGet429 = false;
    forceWrite429 = false;
    lookupFailSku = "";
    preparationWaits.length = 0;
    executionWaits.length = 0;
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async () => {});
    setGiniChangedCampaignPreparationGate(null);
    setGiniChangedCampaignExecutionGate(null);
    setGiniChangedCampaignPreparationSleep(async (ms) => {
      preparationWaits.push(ms);
      remaining = 60;
      const live = await GiniChangedSyncCampaign.findOne({}).sort({ createdAt: -1 }).lean();
      if (live) {
        assert.equal(live.manifestFrozen, false);
        assert.notEqual(live.status, "prepared");
      }
    });
    setGiniChangedCampaignExecutionSleep(async (ms) => {
      executionWaits.push(ms);
      remaining = 60;
    });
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
      GiniBaselineAdoption.deleteMany({}),
      GiniFullSyncPreviewJob.deleteMany({}),
      GiniFullSyncPreviewResult.deleteMany({}),
      GiniFullSyncJob.deleteMany({}),
      GiniFullSyncItem.deleteMany({}),
      GiniChangedSyncCampaign.deleteMany({}),
      GiniChangedSyncCampaignItem.deleteMany({}),
      GiniChangedSyncCampaignSku.deleteMany({}),
      GiniChangedSyncCampaignConfirmation.deleteMany({}),
      GiniRemoteCatalogSnapshot.deleteMany({}),
      GiniRemoteCatalogProduct.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("prepares a large catalog across multiple rate-limit windows without writes, duplicates, or premature completion", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "WIN", creates: 110, updates: 8 });
    await runChangedPreview();
    writes.length = 0;
    rateLimitEnabled = true;
    remaining = 6;
    const prepared = await prepareBulk();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.manifestFrozen, true);
    assert.equal(prepared.json.campaign.approvedCreateCount, 110);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 8);
    assert.equal(prepared.json.campaign.approvedCount, 118);
    assert.equal(preparationWaits.length >= 1, true);
    assert.equal(preparationWaits.every((ms) => ms >= 1000), true);
    assert.equal(writes.length, 0);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(items.length, 118);
    assert.equal(new Set(items.map((item) => item.brownstoreProductId)).size, 118);
    assert.equal(await findValidSuccessfulMixedCanary("6249") != null, true);
    assert.equal(prepared.json.catalogReadiness?.bulkExecutionEligible, true);
  });

  it("does not treat a rate-limited identity lookup as a failed remote lookup exclusion", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "LOOK", creates: 6, updates: 4 });
    await runChangedPreview();
    writes.length = 0;
    rateLimitEnabled = true;
    remaining = 3;
    const prepared = await prepareBulk();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 4);
    const excluded = prepared.json.campaign.exclusionReasons || {};
    assert.equal(excluded.failed_remote_lookup || 0, 0);
    assert.equal(writes.length, 0);
  });

  it("resumes a failed unfrozen preparation from its checkpoint without duplicate items or inflated counters", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "FAIL", creates: 110, updates: 8 });
    await runChangedPreview();
    setGiniChangedCampaignPreparationGate(async (campaign) => ((campaign.scannedEligibleCount || 0) >= 100 ? "interrupt" : ""));
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignPreparation();
    setGiniChangedCampaignPreparationGate(null);
    const interrupted = await GiniChangedSyncCampaign.findOne({}).sort({ createdAt: -1 });
    const partialCount = await GiniChangedSyncCampaignItem.countDocuments({ campaignId: String(interrupted._id) });
    assert.equal(partialCount > 0, true);
    assert.equal(partialCount < 118, true);
    interrupted.status = "failed";
    interrupted.manifestFrozen = false;
    interrupted.lastError = "Gini rate limit reached. Try again shortly.";
    interrupted.startedAt = null;
    await interrupted.save();
    const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "campaign_exists");
    const recovered = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/recover", {
      body: { campaignId: String(interrupted._id), confirm: true, approveRecovery: true },
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
    const prepared = await waitForPreparation();
    assert.equal(prepared.json.campaign.id, String(interrupted._id));
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvedCount, 118);
    assert.equal(prepared.json.campaign.approvedCreateCount, 110);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 8);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(interrupted._id) }).lean();
    assert.equal(items.length, 118);
    assert.equal(new Set(items.map((item) => item.brownstoreProductId)).size, 118);
    const confirmPartial = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: String(interrupted._id) },
    });
    assert.equal(confirmPartial.status, 200, JSON.stringify(confirmPartial.json));
  });

  it("auto-continues bulk execution after a rate-limit pause and still requires canary authorization", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "EXEC", creates: 6, updates: 4 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: prepared.json.campaign.id },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    rateLimitEnabled = true;
    remaining = 18;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const done = await waitForExecution();
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    assert.equal(executionWaits.length >= 1, true);
    assert.equal(done.json.campaign.verifiedCount, 10);
    assert.equal(await findValidSuccessfulMixedCanary("6249") != null, true);
  });

  it("does not auto-continue a manual pause or a reconciliation stop", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "HOLD", creates: 6, updates: 4 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: prepared.json.campaign.id },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    setGiniChangedCampaignExecutionGate(async () => {
      await held;
      return "";
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const paused = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause", { body: {} });
    assert.equal(paused.status, 200, JSON.stringify(paused.json));
    release();
    const afterPause = await waitForExecution();
    assert.equal(afterPause.json.campaign.status, "paused", JSON.stringify(afterPause.json.campaign));
    assert.match(afterPause.json.campaign.pauseReason || "", /Paused by administrator/);
    setGiniChangedCampaignExecutionGate(null);

    await GiniChangedSyncCampaign.updateOne(
      { _id: prepared.json.campaign.id },
      { $set: { status: "cancelled", cancelRequested: true, finishedAt: new Date() } }
    );
    await GiniChangedSyncCampaignItem.updateMany(
      { campaignId: prepared.json.campaign.id },
      { $set: { status: "cancelled" } }
    );

    await seedBulkCatalog({ prefix: "RECON", creates: 4, updates: 2 });
    await runChangedPreview();
    const reconPrepared = await prepareBulk();
    const reconConfirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: reconPrepared.json.campaign.id },
    });
    assert.equal(reconConfirmed.status, 200, JSON.stringify(reconConfirmed.json));
    forceWrite429 = true;
    writes.length = 0;
    const reconStarted = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: reconPrepared.json.campaign.id },
    });
    assert.equal(reconStarted.status, 202, JSON.stringify(reconStarted.json));
    const stopped = await waitForExecution();
    assert.equal(
      ["paused", "interrupted", "reconciliation_required"].includes(stopped.json.campaign.status),
      true,
      JSON.stringify(stopped.json.campaign)
    );
    const writeCount = writes.length;
    assert.equal(writeCount >= 1, true);
    await waitForExecution();
    assert.equal(writes.length, writeCount);
    if (stopped.json.campaign.status === "reconciliation_required") {
      const resume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
        body: { campaignId: reconPrepared.json.campaign.id },
      });
      assert.equal(resume.status, 409);
    }
  });

  it("still marks a genuine remote lookup failure as an exclusion and preserves mixed-canary 10/10 authorization", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "GEN", creates: 4, updates: 2 });
    lookupFailSku = "GEN-UPD-001";
    await runChangedPreview();
    const prepared = await prepareBulk();
    assert.equal(["prepared", "failed"].includes(prepared.json.campaign.status), true, prepared.json.campaign.lastError);
    if (prepared.json.campaign.status === "prepared") {
      const items = await GiniChangedSyncCampaignItem.find({
        campaignId: prepared.json.campaign.id,
        sku: "GEN-UPD-001",
      }).lean();
      assert.equal(items.length, 0);
    }
    assert.equal(await findValidSuccessfulMixedCanary("6249") != null, true);
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.catalogReadiness?.canary?.verifiedCreates, 5);
    assert.equal(status.json.catalogReadiness?.canary?.verifiedUpdates, 5);
    assert.equal(status.json.catalogReadiness?.bulkExecutionEligible, true);
  });

  it("does not auto-continue bulk execution after write gates are closed", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "GATE", creates: 6, updates: 4 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: prepared.json.campaign.id },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    rateLimitEnabled = true;
    remaining = 18;
    const previousEnv = process.env.NODE_ENV;
    setGiniChangedCampaignExecutionSleep(async (ms) => {
      executionWaits.push(ms);
      remaining = 60;
      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    });
    try {
      const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
        body: { campaignId: prepared.json.campaign.id },
      });
      assert.equal(started.status, 202, JSON.stringify(started.json));
      const stopped = await waitForExecution();
      assert.equal(executionWaits.length >= 1, true);
      assert.equal(["paused", "interrupted"].includes(stopped.json.campaign.status), true, JSON.stringify(stopped.json.campaign));
      const writeCount = writes.length;
      await waitForExecution();
      assert.equal(writes.length, writeCount);
      assert.equal(writes.length < 10, true);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }
  });

  it("honors cancellation during a rate-limit auto-continue wait", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "CANC", creates: 6, updates: 4 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: prepared.json.campaign.id },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    rateLimitEnabled = true;
    remaining = 18;
    setGiniChangedCampaignExecutionSleep(async (ms) => {
      executionWaits.push(ms);
      remaining = 60;
      await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel", {
        body: { campaignId: prepared.json.campaign.id },
      });
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const stopped = await waitForExecution();
    assert.equal(executionWaits.length >= 1, true);
    assert.equal(stopped.json.campaign.status, "cancelled", JSON.stringify(stopped.json.campaign));
    const writeCount = writes.length;
    await waitForExecution();
    assert.equal(writes.length, writeCount);
  });

  it("marks in-progress preparation interrupted on restart and keeps a failed unfrozen campaign recoverable", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "RST", creates: 110, updates: 8 });
    await runChangedPreview();
    setGiniChangedCampaignPreparationGate(async (campaign) => ((campaign.scannedEligibleCount || 0) >= 100 ? "interrupt" : ""));
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignPreparation();
    setGiniChangedCampaignPreparationGate(null);
    const interrupted = await GiniChangedSyncCampaign.findOne({}).sort({ createdAt: -1 });
    interrupted.status = "preparing";
    interrupted.manifestFrozen = false;
    interrupted.lastError = "";
    await interrupted.save();
    await markInterruptedGiniChangedSyncCampaigns();
    const afterRestart = await GiniChangedSyncCampaign.findById(interrupted._id).lean();
    assert.equal(afterRestart.status, "interrupted");
    assert.equal(afterRestart.manifestFrozen, false);
    afterRestart.status = "failed";
    afterRestart.lastError = "Gini rate limit reached. Try again shortly.";
    afterRestart.startedAt = null;
    await GiniChangedSyncCampaign.updateOne(
      { _id: interrupted._id },
      {
        $set: {
          status: "failed",
          lastError: "Gini rate limit reached. Try again shortly.",
          startedAt: null,
          manifestFrozen: false,
        },
      }
    );
    await markInterruptedGiniChangedSyncCampaigns();
    const failed = await GiniChangedSyncCampaign.findById(interrupted._id).lean();
    assert.equal(failed.status, "failed");
    assert.equal(failed.manifestFrozen, false);
    const recovered = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/recover", {
      body: { campaignId: String(interrupted._id), confirm: true, approveRecovery: true },
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
    const prepared = await waitForPreparation();
    assert.equal(prepared.json.campaign.id, String(interrupted._id));
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvedCount, 118);
    assert.equal(await GiniChangedSyncCampaignItem.countDocuments({ campaignId: String(interrupted._id) }), 118);
  });
});
