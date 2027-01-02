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
  waitForGiniChangedCampaignPreparation,
} from "./services/giniChangedSyncCampaign.js";
import {
  setGiniChangedCampaignExecutionGate,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import {
  setGiniCatalogSnapshotRefreshGate,
  setGiniCatalogSnapshotRefreshSleep,
  waitForGiniCatalogSnapshotRefresh,
} from "./services/giniCatalogSnapshotRefresh.js";
import { setGiniCatalogSnapshotSleep } from "./services/giniRemoteCatalogSnapshot.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { findValidSuccessfulMixedCanary } from "./services/giniCatalogCanaryAuthorization.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";
import { campaignControls } from "../../client/src/lib/giniChangedSyncDisplay.js";
import { translations } from "../../client/src/i18n.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i7-secret";

const CLIENT_ID = "gini-phase15i7-client-id";
const CLIENT_SECRET = "gini-phase15i7-client-secret";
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
let nextRemoteId = 99700;
let nextSeedRemoteId = 94000;
let rateLimitEnabled = false;
let remaining = 60;
const refreshWaits = [];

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
    sku: product.itemCode || product.sku,
    name: product.itemCode || product.sku,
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

async function seedBulkCatalog({ prefix, creates = 4, updates = 3 } = {}) {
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

async function expireBoundSnapshot(campaignId) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
  await GiniRemoteCatalogSnapshot.updateOne(
    { _id: campaign.catalogSnapshotId },
    { $set: { fetchedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) } }
  );
}

async function refreshSnapshot(campaignId) {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/snapshot/refresh", {
    body: { campaignId },
  });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  await waitForGiniCatalogSnapshotRefresh();
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

async function waitUntil(predicate, label) {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(label);
}

async function frozenPayloads(campaignId) {
  const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(campaignId) })
    .sort({ skuNormalized: 1, brownstoreProductId: 1 })
    .lean();
  return items.map((item) => ({
    id: String(item._id),
    sku: item.sku,
    requestedAction: item.requestedAction,
    approvedPrice: item.approvedPrice,
    approvedStock: item.approvedStock,
    remoteGiniId: item.remoteGiniId,
    payloadFingerprint: item.payloadFingerprint,
  }));
}

describe("Gini Phase 15I.7 catalog snapshot refresh and frozen revalidation", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i7"));
    const user = await User.create({
      email: "gini-phase15i7@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i7-backup-${Date.now()}.bin`);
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
    setGiniCatalogSnapshotRefreshSleep(null);
    setGiniCatalogSnapshotRefreshGate(null);
    setGiniChangedCampaignExecutionGate(null);
    setGiniCatalogSnapshotSleep(null);
    await waitForGiniCatalogSnapshotRefresh();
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
    nextRemoteId = 99700;
    nextSeedRemoteId = 94000;
    rateLimitEnabled = false;
    remaining = 60;
    refreshWaits.length = 0;
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async () => {});
    setGiniCatalogSnapshotSleep(async () => {});
    setGiniChangedCampaignExecutionGate(null);
    setGiniCatalogSnapshotRefreshGate(null);
    setGiniCatalogSnapshotRefreshSleep(async (ms) => {
      refreshWaits.push(ms);
      remaining = 60;
    });
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    await waitForGiniCatalogSnapshotRefresh();
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    await waitForGiniChangedPreviewWorker();
    await waitForGiniChangedCampaignPreparation();
    await Promise.all([
      User.deleteMany({ email: { $ne: "gini-phase15i7@brownstore.test" } }),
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

  it("recovers a prepared campaign after the six-hour snapshot expires without rebuilding the frozen manifest", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "EXP", creates: 4, updates: 3 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const campaignId = prepared.json.campaign.id;
    const before = await frozenPayloads(campaignId);
    const previewCount = await GiniFullSyncPreviewJob.countDocuments({});
    await expireBoundSnapshot(campaignId);
    const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "catalog_snapshot_incomplete");
    writes.length = 0;
    const refreshed = await refreshSnapshot(campaignId);
    assert.equal(refreshed.json.campaign.id, campaignId);
    assert.equal(refreshed.json.campaign.status, "prepared");
    assert.equal(refreshed.json.campaign.manifestFrozen, true);
    assert.equal(refreshed.json.campaign.approvedCount, 7);
    assert.equal(refreshed.json.campaign.approvedCreateCount, 4);
    assert.equal(refreshed.json.campaign.approvedUpdateCount, 3);
    assert.equal(refreshed.json.campaign.catalogSnapshotFresh, true);
    assert.notEqual(refreshed.json.campaign.catalogSnapshotId, prepared.json.campaign.catalogSnapshotId);
    assert.equal(refreshed.json.campaign.manifestFingerprint, prepared.json.campaign.manifestFingerprint);
    assert.equal(await GiniFullSyncPreviewJob.countDocuments({}), previewCount);
    assert.deepEqual(await frozenPayloads(campaignId), before);
    assert.equal(writes.length, 0);
    assert.equal(await findValidSuccessfulMixedCanary("6249") != null, true);
    assert.equal(refreshed.json.catalogReadiness.bulkExecutionEligible, true);
    assert.equal(Boolean(refreshed.json.catalogReadiness.authorizingCanary?.campaignId), true);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.campaign.status, "confirmed");
  });

  it("marks drifted creates, missing identities, and duplicate SKUs for review without changing approved payloads", async () => {
    await authorizeBulk();
    const seeded = await seedBulkCatalog({ prefix: "DRIFT", creates: 3, updates: 2 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const campaignId = prepared.json.campaign.id;
    const before = await frozenPayloads(campaignId);
    pushRemote(seeded.created[0], { remoteId: 88001, price: 100000, stock: 2, visible: 0 });
    remoteProducts = remoteProducts.filter((row) => row.sku !== seeded.updated[0].itemCode);
    remoteProducts.push({
      id: 88002,
      sku: seeded.updated[1].itemCode,
      name: seeded.updated[1].itemCode,
      price: 70000,
      quantity: 1,
      is_visible: 1,
      category_id: 3,
      subcategory_id: 12,
      variants: [],
    });
    remoteProducts.push({
      id: 88003,
      sku: seeded.updated[1].itemCode,
      name: seeded.updated[1].itemCode,
      price: 70000,
      quantity: 1,
      is_visible: 1,
      category_id: 3,
      subcategory_id: 12,
      variants: [],
    });
    await expireBoundSnapshot(campaignId);
    writes.length = 0;
    const refreshed = await refreshSnapshot(campaignId);
    assert.equal(refreshed.json.campaign.status, "prepared", refreshed.json.campaign.snapshotRefreshError);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId }).lean();
    const driftedCreate = items.find((item) => item.sku === seeded.created[0].itemCode);
    const missingUpdate = items.find((item) => item.sku === seeded.updated[0].itemCode);
    const duplicateUpdate = items.find((item) => item.sku === seeded.updated[1].itemCode);
    assert.equal(driftedCreate.status, "requires_revalidation");
    assert.equal(driftedCreate.reason, "create_target_already_exists");
    assert.equal(missingUpdate.status, "requires_revalidation");
    assert.equal(missingUpdate.reason, "update_target_missing");
    assert.equal(duplicateUpdate.status, "requires_revalidation");
    assert.equal(duplicateUpdate.reason, "ambiguous_remote_identity");
    const after = await frozenPayloads(campaignId);
    assert.deepEqual(
      after.map(({ id, sku, requestedAction, approvedPrice, approvedStock, remoteGiniId, payloadFingerprint }) => ({
        id,
        sku,
        requestedAction,
        approvedPrice,
        approvedStock,
        remoteGiniId,
        payloadFingerprint,
      })),
      before
    );
    assert.equal(writes.length, 0);
    assert.equal(refreshed.json.campaign.approvedCount, 5);
  });

  it("waits for Retry-After during snapshot refresh and performs no writes", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "RATE", creates: 3, updates: 2 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    await expireBoundSnapshot(prepared.json.campaign.id);
    writes.length = 0;
    rateLimitEnabled = true;
    remaining = 0;
    const refreshed = await refreshSnapshot(prepared.json.campaign.id);
    assert.equal(refreshed.json.campaign.catalogSnapshotFresh, true, refreshed.json.campaign.snapshotRefreshError);
    assert.equal(refreshWaits.length >= 1, true);
    assert.equal(writes.length, 0);
  });

  it("does not bind a fresh snapshot after cancellation or restart", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "STOP", creates: 3, updates: 2 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const campaignId = prepared.json.campaign.id;
    const originalSnapshotId = prepared.json.campaign.catalogSnapshotId;
    await expireBoundSnapshot(campaignId);
    setGiniCatalogSnapshotRefreshGate(async () => "cancel");
    const cancelledRefresh = await refreshSnapshot(campaignId);
    assert.equal(cancelledRefresh.json.campaign.catalogSnapshotId, originalSnapshotId);
    assert.equal(cancelledRefresh.json.campaign.status, "prepared");
    setGiniCatalogSnapshotRefreshGate(null);
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      { $set: { snapshotRefreshStatus: "fetching", snapshotRefreshSnapshotId: "pending:interrupted-refresh" } }
    );
    await markInterruptedGiniChangedSyncCampaigns();
    const restarted = await GiniChangedSyncCampaign.findById(campaignId).lean();
    assert.equal(restarted.status, "prepared");
    assert.equal(restarted.catalogSnapshotId, originalSnapshotId);
    assert.equal(restarted.snapshotRefreshStatus, "interrupted");
    const recovered = await refreshSnapshot(campaignId);
    assert.equal(recovered.json.campaign.catalogSnapshotFresh, true, recovered.json.campaign.snapshotRefreshError);
    assert.notEqual(recovered.json.campaign.catalogSnapshotId, originalSnapshotId);
  });

  it("auto-refreshes an expired snapshot during bulk execution and still honors pause, reconciliation, and disabled gates", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "EXEC", creates: 4, updates: 3 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const campaignId = prepared.json.campaign.id;
    await expireBoundSnapshot(campaignId);
    const refreshed = await refreshSnapshot(campaignId);
    assert.equal(refreshed.json.campaign.catalogSnapshotFresh, true);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    await expireBoundSnapshot(campaignId);
    writes.length = 0;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const done = await waitForExecution();
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    assert.equal(done.json.campaign.verifiedCount, 7);
    assert.equal(done.json.campaign.id, campaignId);

    await seedBulkCatalog({ prefix: "HOLD", creates: 4, updates: 3 });
    await runChangedPreview();
    const second = await prepareBulk();
    const secondId = second.json.campaign.id;
    const secondConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: secondId },
    });
    assert.equal(secondConfirm.status, 200, JSON.stringify(secondConfirm.json));
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    setGiniChangedCampaignExecutionGate(async () => {
      await held;
      return "";
    });
    const secondStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: secondId },
    });
    assert.equal(secondStart.status, 202, JSON.stringify(secondStart.json));
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause", { body: {} });
    release();
    const paused = await waitForExecution();
    assert.equal(paused.json.campaign.status, "paused");
    setGiniChangedCampaignExecutionGate(null);

    const previousEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
    delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    try {
      await expireBoundSnapshot(secondId);
      writes.length = 0;
      const gatedRefresh = await refreshSnapshot(secondId);
      assert.equal(gatedRefresh.json.campaign.catalogSnapshotFresh, true, gatedRefresh.json.campaign.snapshotRefreshError);
      assert.equal(writes.length, 0);
      const blockedStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
        body: { campaignId: secondId },
      });
      assert.equal([403, 409].includes(blockedStart.status), true, JSON.stringify(blockedStart.json));
      assert.equal(writes.length, 0);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }

    await GiniChangedSyncCampaignItem.updateOne(
      { campaignId: secondId, status: "pending" },
      { $set: { status: "reconciliation_required", reason: "interrupted_before_verification" } }
    );
    await GiniChangedSyncCampaign.updateOne(
      { _id: secondId },
      { $set: { status: "reconciliation_required", reconciliationRequiredCount: 1 } }
    );
    const blockedReconcile = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: secondId },
    });
    assert.equal(blockedReconcile.status, 409);
    assert.equal(blockedReconcile.json.code, "reconciliation_required");
  });

  it("marks identity mismatches for review and rebinds confirmation after a post-confirm refresh", async () => {
    await authorizeBulk();
    const seeded = await seedBulkCatalog({ prefix: "IDENT", creates: 2, updates: 2 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const campaignId = prepared.json.campaign.id;
    const before = await frozenPayloads(campaignId);
    const remote = remoteProducts.find((row) => row.sku === seeded.updated[0].itemCode);
    remote.id = 88991;
    await expireBoundSnapshot(campaignId);
    writes.length = 0;
    const refreshed = await refreshSnapshot(campaignId);
    const mismatched = await GiniChangedSyncCampaignItem.findOne({ campaignId, sku: seeded.updated[0].itemCode }).lean();
    assert.equal(mismatched.status, "requires_revalidation");
    assert.equal(mismatched.reason, "identity_mismatch");
    assert.deepEqual(await frozenPayloads(campaignId), before);
    assert.equal(writes.length, 0);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    const confirmedCampaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
    await expireBoundSnapshot(campaignId);
    const rebound = await refreshSnapshot(campaignId);
    const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
    const confirmation = await GiniChangedSyncCampaignConfirmation.findById(live.confirmationId).lean();
    assert.equal(rebound.json.campaign.status, "confirmed");
    assert.equal(live.manifestFingerprint, confirmedCampaign.manifestFingerprint);
    assert.equal(confirmation.manifestFingerprint, live.manifestFingerprint);
    assert.equal(confirmation.scopeFingerprint, live.scopeFingerprint);
    assert.notEqual(live.catalogSnapshotId, confirmedCampaign.catalogSnapshotId);
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const done = await waitForExecution();
    assert.equal(done.json.campaign.status, "completed_with_issues", JSON.stringify(done.json.campaign));
    assert.equal(done.json.campaign.verifiedCount, 3);
    assert.equal(done.json.campaign.requiresRevalidationCount, 1);
    const blockedItem = await GiniChangedSyncCampaignItem.findOne({ campaignId, sku: seeded.updated[0].itemCode }).lean();
    assert.equal(blockedItem.status, "requires_revalidation");
    assert.equal(blockedItem.reason, "identity_mismatch");
  });

  it("does not bind a fresh snapshot when cancel or pause interrupts refresh", async () => {
    await authorizeBulk();
    await seedBulkCatalog({ prefix: "HOLDSTOP", creates: 3, updates: 2 });
    await runChangedPreview();
    const prepared = await prepareBulk();
    const campaignId = prepared.json.campaign.id;
    const originalSnapshotId = prepared.json.campaign.catalogSnapshotId;
    await expireBoundSnapshot(campaignId);
    writes.length = 0;
    let releaseRefresh;
    const heldRefresh = new Promise((resolve) => {
      releaseRefresh = resolve;
    });
    setGiniCatalogSnapshotRefreshGate(async () => {
      await heldRefresh;
      return "";
    });
    try {
      const startedRefresh = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/snapshot/refresh", {
        body: { campaignId },
      });
      assert.equal(startedRefresh.status, 202, JSON.stringify(startedRefresh.json));
      await waitUntil(async () => {
        const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
        return live?.snapshotRefreshStatus === "fetching" ? live : null;
      }, "refresh did not enter fetching");
      const cancelled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare/cancel", {
        body: {},
      });
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
      releaseRefresh();
      await waitForGiniCatalogSnapshotRefresh();
      const afterCancel = await GiniChangedSyncCampaign.findById(campaignId).lean();
      assert.equal(afterCancel.status, "cancelled");
      assert.equal(afterCancel.catalogSnapshotId, originalSnapshotId);
      assert.equal(writes.length, 0);
    } finally {
      releaseRefresh();
      setGiniCatalogSnapshotRefreshGate(null);
    }

    await seedBulkCatalog({ prefix: "PAUSEHOLD", creates: 3, updates: 2 });
    await runChangedPreview();
    const second = await prepareBulk();
    const secondId = second.json.campaign.id;
    const secondSnapshotId = second.json.campaign.catalogSnapshotId;
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId: secondId },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    let releaseExec;
    const heldExec = new Promise((resolve) => {
      releaseExec = resolve;
    });
    let releasePausedRefresh;
    const heldPausedRefresh = new Promise((resolve) => {
      releasePausedRefresh = resolve;
    });
    try {
      setGiniChangedCampaignExecutionGate(async () => {
        await heldExec;
        return "";
      });
      const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
        body: { campaignId: secondId },
      });
      assert.equal(started.status, 202, JSON.stringify(started.json));
      await waitUntil(async () => {
        const live = await GiniChangedSyncCampaign.findById(secondId).lean();
        return live?.status === "running" ? live : null;
      }, "execution did not start");
      await expireBoundSnapshot(secondId);
      setGiniCatalogSnapshotRefreshGate(async () => {
        await heldPausedRefresh;
        return "";
      });
      releaseExec();
      await waitUntil(async () => {
        const live = await GiniChangedSyncCampaign.findById(secondId).lean();
        return live?.snapshotRefreshStatus === "fetching" ? live : null;
      }, "automatic refresh did not start");
      const paused = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause", { body: {} });
      assert.equal(paused.status, 200, JSON.stringify(paused.json));
      releasePausedRefresh();
      const afterPause = await waitForExecution();
      assert.equal(afterPause.json.campaign.status, "paused", JSON.stringify(afterPause.json.campaign));
      assert.equal(afterPause.json.campaign.catalogSnapshotId, secondSnapshotId);
      assert.equal(writes.length, 0);
    } finally {
      releaseExec();
      releasePausedRefresh();
      setGiniChangedCampaignExecutionGate(null);
      setGiniCatalogSnapshotRefreshGate(null);
    }
  });

  it("keeps Refresh catalog snapshot controls and confirmation guards in the admin UI", () => {
    assert.equal(
      campaignControls({
        status: "prepared",
        manifestFrozen: true,
        approvalScope: { mode: "catalog" },
      }).refreshSnapshot,
      true
    );
    assert.equal(
      campaignControls({
        status: "confirmed",
        manifestFrozen: true,
        approvalScope: { mode: "catalog_canary" },
      }).refreshSnapshot,
      true
    );
    assert.equal(
      campaignControls({
        status: "prepared",
        manifestFrozen: true,
        approvalScope: { mode: "catalog" },
        snapshotRefreshStatus: "fetching",
      }).refreshSnapshot,
      false
    );
    assert.equal(
      campaignControls({
        status: "running",
        manifestFrozen: true,
        approvalScope: { mode: "catalog" },
      }).refreshSnapshot,
      false
    );
    assert.equal(
      campaignControls({
        status: "prepared",
        manifestFrozen: true,
        approvalScope: { mode: "create_pilot" },
      }).refreshSnapshot,
      false
    );
    const ui = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url), "utf8");
    assert.match(ui, /snapshotRefreshing/);
    assert.match(ui, /refreshGiniChangedSyncCampaignSnapshot/);
    assert.match(ui, /catalogSnapshotRefreshRequired === true/);
    assert.match(ui, /snapshotRefreshing \|\|/);
    assert.match(ui, /!snapshotRefreshing\) return undefined/);
    for (const language of ["en", "ku", "ar"]) {
      assert.equal(Boolean(translations[language].giniRefreshCatalogSnapshot), true);
      assert.equal(Boolean(translations[language].giniCatalogSnapshotRefreshRequired), true);
      assert.equal(Boolean(translations[language].giniCatalogSnapshotReviewRequired), true);
    }
  });
});
