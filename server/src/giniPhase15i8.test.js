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
import { GiniUnresolvedWriteLock } from "./models/GiniUnresolvedWriteLock.js";
import { GiniProductWriteLock } from "./models/GiniProductWriteLock.js";
import { GiniSyncOneCreateLock } from "./models/GiniSyncOneCreateLock.js";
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
  setGiniQuarantineFault,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import { waitForGiniCatalogSnapshotRefresh } from "./services/giniCatalogSnapshotRefresh.js";
import { setGiniCatalogSnapshotSleep } from "./services/giniRemoteCatalogSnapshot.js";
import { acquireGiniProductWriteLock, resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { assertGiniSkuWriteAllowed } from "./services/giniUnresolvedWriteLock.js";
import { evaluateGiniUnresolvedWriteLockIndex } from "./services/giniSafetyIndexes.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { findValidSuccessfulMixedCanary } from "./services/giniCatalogCanaryAuthorization.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";
import { campaignControls, resumeBlockedMessage } from "../../client/src/lib/giniChangedSyncDisplay.js";
import { translations } from "../../client/src/i18n.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i8-secret";

const CLIENT_ID = "gini-phase15i8-client-id";
const CLIENT_SECRET = "gini-phase15i8-client-secret";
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
let edgeMode = "";
let edgeHits = 0;
let lookupMode = "";
const retryWaits = [];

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

function edgeBlocked(retryAfter = "1") {
  edgeHits += 1;
  return mockResponse(403, "<html>blocked</html>", { "content-type": "text/html", "retry-after": retryAfter });
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    const parsed = new URL(url);
    if (method !== "GET") writes.push({ method, path: parsed.pathname, body: options?.body || null, idempotency: options?.headers?.["Idempotency-Key"] || options?.headers?.["idempotency-key"] || "" });
    if (edgeMode === "read" && method === "GET" && parsed.pathname.includes("/products")) return edgeBlocked();
    if (edgeMode === "write" && method !== "GET") return edgeBlocked();
    if (edgeMode === "persist" && (parsed.pathname.includes("/products") || method !== "GET")) return edgeBlocked();
    if (edgeMode === "once-read" && method === "GET" && parsed.pathname.includes("/products")) {
      edgeMode = "";
      return edgeBlocked("1");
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
      if (lookupMode === "incomplete" && sku) {
        return mockResponse(200, { data: Array.from({ length: 20 }, (_, index) => ({ id: 7000 + index, sku: `${sku}-PARTIAL-${index}` })) });
      }
      if (lookupMode === "partial" && sku) {
        return mockResponse(200, {
          data: [
            { id: 8001, sku: `8011${sku}1224` },
            { id: 8002, sku: `PL-ID${sku}` },
          ],
          meta: { current_page: 1, last_page: 1, total: 2 },
        });
      }
      if (lookupMode === "duplicate" && sku) {
        return mockResponse(200, {
          data: [
            { id: 8101, sku, price: 100000, quantity: 2, is_visible: 0 },
            { id: 8102, sku, price: 100000, quantity: 2, is_visible: 0 },
          ],
          meta: { current_page: 1, last_page: 1, total: 2 },
        });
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

async function seedBulkCatalog({ prefix, creates = 2, updates = 1 } = {}) {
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

async function prepareAndConfirm(prefix) {
  await seedBulkCatalog({ prefix });
  await runChangedPreview();
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: { mode: "catalog" },
  });
  assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
  const ready = await waitForPreparation();
  const campaignId = ready.json.campaign.id;
  const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { ...CONFIRM_ACKS, campaignId },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  return { campaignId, prepared: ready.json.campaign, confirmed: confirmed.json.campaign };
}

async function startCampaign(campaignId) {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
    body: { campaignId },
  });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  return waitForExecution();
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
    payloadFingerprint: item.payloadFingerprint,
  }));
}

describe("Gini Phase 15I.8 catalog edge block and safe reconciliation", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i8"));
    const user = await User.create({
      email: "gini-phase15i8@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i8-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniSyncOnePreview.syncIndexes(),
      GiniBaselineAdoption.syncIndexes(),
      GiniUnresolvedWriteLock.syncIndexes(),
      GiniProductWriteLock.syncIndexes(),
      GiniSyncOneCreateLock.syncIndexes(),
      GiniFullSyncItem.syncIndexes(),
      GiniFullSyncJob.syncIndexes(),
    ]);
  });

  after(async () => {
    setGiniFetch(null);
    setGiniRetrySleep(null);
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
    edgeMode = "";
    edgeHits = 0;
    lookupMode = "";
    retryWaits.length = 0;
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async (ms) => {
      retryWaits.push(ms);
    });
    setGiniCatalogSnapshotSleep(async () => {});
    setGiniChangedCampaignExecutionGate(null);
    setGiniQuarantineFault("");
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    await waitForGiniCatalogSnapshotRefresh();
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    await waitForGiniChangedPreviewWorker();
    await waitForGiniChangedCampaignPreparation();
    await Promise.all([
      User.deleteMany({ email: { $ne: "gini-phase15i8@brownstore.test" } }),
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
      GiniUnresolvedWriteLock.deleteMany({}),
      GiniProductWriteLock.deleteMany({}),
      GiniSyncOneCreateLock.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("pauses a read-only edge block without treating it as an uncertain write", async () => {
    await authorizeBulk();
    const { campaignId } = await prepareAndConfirm("READ");
    writes.length = 0;
    edgeMode = "read";
    const stopped = await startCampaign(campaignId);
    assert.equal(["paused", "interrupted"].includes(stopped.json.campaign.status), true, JSON.stringify(stopped.json.campaign));
    assert.equal(stopped.json.campaign.reconciliationRequiredCount, 0);
    assert.equal(writes.length, 0);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId }).lean();
    assert.equal(items.every((item) => item.status !== "reconciliation_required"), true);
  });

  it("treats a create edge block as an uncertain write and never retries the POST", async () => {
    await authorizeBulk();
    const { campaignId } = await prepareAndConfirm("WRITE");
    writes.length = 0;
    edgeMode = "write";
    const stopped = await startCampaign(campaignId);
    assert.equal(stopped.json.campaign.status, "reconciliation_required", JSON.stringify(stopped.json.campaign));
    assert.equal(stopped.json.campaign.reconciliationRequiredCount >= 1, true);
    const posts = writes.filter((row) => row.method === "POST").length;
    edgeMode = "";
    const reconciled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId, confirm: true },
    });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    assert.equal(writes.filter((row) => row.method === "POST").length, posts);
    const uncertain = await GiniChangedSyncCampaignItem.findOne({ campaignId, status: "reconciliation_required" }).lean();
    assert.equal(Boolean(uncertain), true);
    assert.equal(uncertain.reason, "verified_absent_insufficient_retry_evidence");
  });

  it("treats an update edge block as uncertain and does not repeat the PATCH", async () => {
    await authorizeBulk();
    const seeded = await seedBulkCatalog({ prefix: "UPDGE", creates: 0, updates: 1 });
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    const ready = await waitForPreparation();
    const campaignId = ready.json.campaign.id;
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CONFIRM_ACKS, campaignId },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    edgeMode = "write";
    const stopped = await startCampaign(campaignId);
    assert.equal(stopped.json.campaign.reconciliationRequiredCount >= 1, true, JSON.stringify(stopped.json.campaign));
    const patches = writes.filter((row) => row.method === "PATCH").length;
    edgeMode = "";
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId, confirm: true },
    });
    assert.equal(writes.filter((row) => row.method === "PATCH").length, patches);
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId, sku: seeded.updated[0].itemCode }).lean();
    assert.equal(["reconciliation_required", "verified"].includes(item.status), true);
  });

  it("reconciles an exact remote create and never issues another POST", async () => {
    await authorizeBulk();
    const seeded = await seedBulkCatalog({ prefix: "FOUND", creates: 1, updates: 0 });
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    const ready = await waitForPreparation();
    const campaignId = ready.json.campaign.id;
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", { body: { ...CONFIRM_ACKS, campaignId } });
    edgeMode = "write";
    await startCampaign(campaignId);
    edgeMode = "";
    pushRemote(seeded.created[0], { remoteId: 88011, price: 100000, stock: 2, visible: 0 });
    writes.length = 0;
    const reconciled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId, confirm: true },
    });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId, sku: seeded.created[0].itemCode }).lean();
    assert.equal(item.status, "verified");
    assert.equal(item.verifiedRemoteId, "88011");
    assert.equal(writes.length, 0);
  });

  it("requeues a create only when absence is proven and no write was attempted", async () => {
    await authorizeBulk();
    const { campaignId, prepared } = await prepareAndConfirm("SAFE");
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId, requestedAction: "READY_TO_CREATE_SIMPLE" });
    item.status = "reconciliation_required";
    item.reason = "edge_blocked";
    await item.save();
    await GiniFullSyncItem.create({
      merchantId: "6249",
      jobId: "job-safe",
      campaignId,
      brownstoreProductId: item.brownstoreProductId,
      sku: item.sku,
      requestedAction: item.requestedAction,
      approvedPrice: item.approvedPrice,
      approvedStock: item.approvedStock,
      status: "reconciliation_required",
      reason: "edge_blocked",
      telemetry: { writeRequestCount: 0 },
    });
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      { $set: { status: "failed", reconciliationRequiredCount: 1, currentBatchJobId: "job-safe" } }
    );
    item.jobId = "job-safe";
    await item.save();
    await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: prepared.previewJobId,
      source: "changed_campaign",
      campaignId,
      status: "failed",
      frozenConcurrency: 1,
    });
    const job = await GiniFullSyncJob.findOne({ campaignId }).lean();
    await GiniFullSyncItem.updateMany({ campaignId }, { $set: { jobId: String(job._id) } });
    await GiniChangedSyncCampaign.updateOne({ _id: campaignId }, { $set: { currentBatchJobId: String(job._id) } });
    await GiniChangedSyncCampaignItem.updateOne({ _id: item._id }, { $set: { jobId: String(job._id) } });
    writes.length = 0;
    const reconciled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId, confirm: true },
    });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    const live = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    assert.equal(live.status, "pending");
    assert.equal(live.reason, "verified_absent_retry_safe");
    assert.equal(writes.length, 0);
  });

  it("keeps insufficient absence evidence blocked and ignores partial SKU matches", async () => {
    await authorizeBulk();
    const { campaignId } = await prepareAndConfirm("PART");
    writes.length = 0;
    edgeMode = "write";
    await startCampaign(campaignId);
    edgeMode = "";
    lookupMode = "partial";
    const reconciled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId, confirm: true },
    });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId, status: "reconciliation_required" }).lean();
    assert.equal(item.reason, "verified_absent_insufficient_retry_evidence");
    const resume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", { body: { campaignId } });
    assert.equal(resume.status, 409);
  });

  it("fails closed on duplicate exact matches, incomplete lookups, and reconciliation edge blocks", async () => {
    await authorizeBulk();
    const { campaignId } = await prepareAndConfirm("FAILC");
    edgeMode = "write";
    await startCampaign(campaignId);
    edgeMode = "";
    lookupMode = "duplicate";
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", { body: { campaignId, confirm: true } });
    let item = await GiniChangedSyncCampaignItem.findOne({ campaignId, status: "reconciliation_required" }).lean();
    assert.equal(item.reason, "ambiguous_remote_match");
    lookupMode = "incomplete";
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", { body: { campaignId, confirm: true } });
    item = await GiniChangedSyncCampaignItem.findOne({ campaignId, status: "reconciliation_required" }).lean();
    assert.equal(["lookup_incomplete", "remote_lookup_failed"].includes(item.reason), true);
    lookupMode = "";
    edgeMode = "read";
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", { body: { campaignId, confirm: true } });
    item = await GiniChangedSyncCampaignItem.findOne({ campaignId, status: "reconciliation_required" }).lean();
    assert.equal(item.reason, "edge_blocked");
  });

  it("honors Retry-After on a transient read edge block and stops persistent edge blocks", async () => {
    await authorizeBulk();
    const { campaignId } = await prepareAndConfirm("RETRY");
    writes.length = 0;
    edgeMode = "once-read";
    const done = await startCampaign(campaignId);
    assert.equal(retryWaits.length >= 1, true);
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));

    const second = await prepareAndConfirm("PERSIST");
    edgeMode = "persist";
    const stopped = await startCampaign(second.campaignId);
    assert.equal(["paused", "interrupted", "reconciliation_required"].includes(stopped.json.campaign.status), true);
    assert.equal(edgeHits > 1, true);
  });

  it("preserves verified products, frozen manifests, canary authorization, and 15I.7 refresh", async () => {
    await authorizeBulk();
    const { campaignId, prepared } = await prepareAndConfirm("KEEP");
    const before = await frozenPayloads(campaignId);
    const first = await GiniChangedSyncCampaignItem.findOne({ campaignId, status: "pending" }).sort({ skuNormalized: 1 });
    edgeMode = "write";
    await startCampaign(campaignId);
    edgeMode = "";
    const verifiedBefore = await GiniChangedSyncCampaignItem.countDocuments({ campaignId, status: "verified" });
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", { body: { campaignId, confirm: true } });
    const verifiedAfter = await GiniChangedSyncCampaignItem.countDocuments({ campaignId, status: "verified" });
    assert.equal(verifiedAfter >= verifiedBefore, true);
    assert.deepEqual(await frozenPayloads(campaignId), before);
    const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
    assert.equal(live.manifestFingerprint, prepared.manifestFingerprint);
    assert.equal(await findValidSuccessfulMixedCanary("6249") != null, true);
    await GiniRemoteCatalogSnapshot.updateOne(
      { _id: live.catalogSnapshotId },
      { $set: { fetchedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) } }
    );
    const refreshed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/snapshot/refresh", {
      body: { campaignId },
    });
    assert.equal(refreshed.status, 202, JSON.stringify(refreshed.json));
    await waitForGiniCatalogSnapshotRefresh();
    const afterRefresh = await GiniChangedSyncCampaign.findById(campaignId).lean();
    assert.equal(afterRefresh.manifestFingerprint, prepared.manifestFingerprint);
    assert.equal(first.sku.length > 0, true);
  });

  it("recovers after restart, honors pause and cancel, and still blocks disabled write gates", async () => {
    await authorizeBulk();
    const { campaignId } = await prepareAndConfirm("CTRL");
    edgeMode = "write";
    await startCampaign(campaignId);
    edgeMode = "";
    await GiniChangedSyncCampaign.updateOne({ _id: campaignId }, { $set: { status: "failed" } });
    await markInterruptedGiniChangedSyncCampaigns();
    const restarted = await GiniChangedSyncCampaign.findById(campaignId).lean();
    assert.equal(restarted.reconciliationRequiredCount >= 1, true);
    const reconciled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId, confirm: true },
    });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    const cancelledFirst = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel", {
      body: { campaignId },
    });
    assert.equal([200, 202].includes(cancelledFirst.status), true, JSON.stringify(cancelledFirst.json));

    const pausedCampaign = await prepareAndConfirm("PAUSE");
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    setGiniChangedCampaignExecutionGate(async () => {
      await held;
      return "";
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: pausedCampaign.campaignId },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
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
      writes.length = 0;
      const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
        body: { campaignId: pausedCampaign.campaignId },
      });
      assert.equal([403, 409].includes(blocked.status), true, JSON.stringify(blocked.json));
      assert.equal(writes.length, 0);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    }
    const cancelled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel", {
      body: { campaignId: pausedCampaign.campaignId },
    });
    assert.equal([200, 202].includes(cancelled.status), true, JSON.stringify(cancelled.json));
  });

  it("resumes only after successful reconciliation and exposes admin reconciliation fields", async () => {
    await authorizeBulk();
    const seeded = await seedBulkCatalog({ prefix: "RESUME", creates: 1, updates: 0 });
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(prepared.status, 202);
    const ready = await waitForPreparation();
    const campaignId = ready.json.campaign.id;
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", { body: { ...CONFIRM_ACKS, campaignId } });
    edgeMode = "write";
    await startCampaign(campaignId);
    edgeMode = "";
    const blocked = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(blocked.json.campaign.reconciliation.unresolvedCount >= 1, true);
    assert.equal(blocked.json.campaign.reconciliation.resumePermitted, false);
    assert.equal(
      campaignControls(blocked.json.campaign, true, { catalogExecutionAuthorized: true }, blocked.json.catalogReadiness).resume,
      false
    );
    pushRemote(seeded.created[0], { remoteId: 88021, price: 100000, stock: 2, visible: 0 });
    const reconciled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId, confirm: true },
    });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    assert.equal(reconciled.json.campaign.status, "paused");
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", { body: { campaignId } });
    assert.equal(resumed.status, 202, JSON.stringify(resumed.json));
    const done = await waitForExecution();
    assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    for (const language of ["en", "ku", "ar"]) {
      assert.equal(Boolean(translations[language].giniReconciliationStatus), true);
      assert.equal(Boolean(translations[language].giniRetrySafe), true);
      assert.equal(Boolean(translations[language].giniQuarantinedProducts), true);
      assert.equal(Boolean(translations[language].giniQuarantineItem), true);
    }
  });

  async function stopOnCreateEdge(prefix) {
    const { campaignId, prepared } = await prepareAndConfirm(prefix);
    writes.length = 0;
    edgeMode = "write";
    const stopped = await startCampaign(campaignId);
    edgeMode = "";
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId, status: "reconciliation_required" }).lean();
    return { campaignId, prepared, stopped, item };
  }

  it("requires administrator authorization and separate approval before quarantine", async () => {
    await authorizeBulk();
    const { campaignId, item } = await stopOnCreateEdge("AUTHQ");
    const unauth = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      auth: false,
      body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
    });
    assert.equal(unauth.status, 401);
    const missingConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, approveQuarantine: true },
    });
    assert.equal(missingConfirm.status, 400);
    const missingApproval = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, confirm: true },
    });
    assert.equal(missingApproval.status, 409);
    const live = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    assert.equal(live.status, "reconciliation_required");
    assert.equal(await GiniUnresolvedWriteLock.countDocuments({ sku: item.sku }), 0);
  });

  it("quarantines an uncertain write, keeps the campaign paused, and preserves the frozen manifest", async () => {
    await authorizeBulk();
    const { campaignId, prepared, item } = await stopOnCreateEdge("QUAR");
    const before = await frozenPayloads(campaignId);
    const verifiedBefore = await GiniChangedSyncCampaignItem.find({ campaignId, status: "verified" }).lean();
    const attemptBefore = item.syncOneAttemptId ? await GiniSyncOneAttempt.findById(item.syncOneAttemptId).lean() : null;
    const quarantined = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
    });
    assert.equal(quarantined.status, 200, JSON.stringify(quarantined.json));
    assert.equal(quarantined.json.campaign.status, "paused");
    assert.equal(quarantined.json.campaign.quarantinedCount, 1);
    assert.equal(quarantined.json.campaign.reconciliationRequiredCount, 0);
    assert.equal(quarantined.json.campaign.manifestFingerprint, prepared.manifestFingerprint);
    assert.equal(quarantined.json.campaign.approvedCount, prepared.approvedCount);
    const live = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    assert.equal(live.status, "quarantined");
    assert.notEqual(live.status, "verified");
    assert.notEqual(live.status, "pending");
    const lock = await GiniUnresolvedWriteLock.findOne({ skuNormalized: item.skuNormalized || item.sku, status: "active" }).lean();
    assert.equal(Boolean(lock), true);
    if (attemptBefore) {
      const attemptAfter = await GiniSyncOneAttempt.findById(attemptBefore._id).lean();
      assert.equal(attemptAfter.requestStatus, attemptBefore.requestStatus);
      assert.equal(attemptAfter.verificationResult, attemptBefore.verificationResult);
    }
    assert.deepEqual(await frozenPayloads(campaignId), before);
    const verifiedAfter = await GiniChangedSyncCampaignItem.find({ campaignId, status: "verified" }).lean();
    assert.equal(verifiedAfter.length, verifiedBefore.length);
    assert.equal(
      campaignControls(quarantined.json.campaign, true, { catalogExecutionAuthorized: true }, quarantined.json.catalogReadiness).resume,
      true
    );
    const csv = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/platforms/gini/changed-sync/campaign/export?campaignId=${campaignId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const csvText = await csv.text();
    assert.match(csvText, /quarantined/);
    assert.match(csvText, /unresolvedWriteLock/);
    assert.match(csvText, new RegExp(item.sku));
  });

  it("isolates a quarantined SKU from resume, retry, Sync One, and later campaigns", async () => {
    await authorizeBulk();
    const { campaignId, item } = await stopOnCreateEdge("ISO");
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
    });
    writes.length = 0;
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", { body: { campaignId } });
    assert.equal(resumed.status, 202, JSON.stringify(resumed.json));
    const done = await waitForExecution();
    assert.equal(done.json.campaign.status, "completed_with_issues", JSON.stringify(done.json.campaign));
    assert.equal(done.json.campaign.quarantinedCount, 1);
    const after = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    assert.equal(after.status, "quarantined");
    const postsForSku = writes.filter((row) => row.method === "POST" && String(row.body?.get?.("sku") || "").includes(item.sku));
    assert.equal(postsForSku.length, 0);
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: item.brownstoreProductId, mode: "create" },
    });
    if (preview.status === 200 && preview.json.previewId) {
      const created = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
        body: {
          previewId: preview.json.previewId,
          confirm: true,
          acknowledgeCreateOne: true,
          acknowledgeSkuPriceStockImages: true,
          acknowledgeHidden: true,
          acknowledgeNoUpdateOrDelete: true,
          acknowledgeSecurityStock: true,
          acknowledgeNoCommissionRule: true,
        },
      });
      assert.equal([409, 400].includes(created.status), true, JSON.stringify(created.json));
    } else {
      assert.equal([409, 400].includes(preview.status), true, JSON.stringify(preview.json));
    }
    const still = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    assert.equal(still.status, "quarantined");
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    const ready = await waitForPreparation();
    const future = await GiniChangedSyncCampaignItem.findOne({
      campaignId: ready.json.campaign.id,
      sku: item.sku,
    }).lean();
    assert.equal(future, null);
    assert.equal(await GiniUnresolvedWriteLock.countDocuments({ sku: item.sku, status: { $in: ["registering", "active"] } }), 1);
  });

  it("fails closed after a partial quarantine and recovers the lock after restart", async () => {
    await authorizeBulk();
    const { campaignId, item } = await stopOnCreateEdge("PARTQ");
    setGiniQuarantineFault("after_lock");
    const partial = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
    });
    assert.equal(partial.status, 500, JSON.stringify(partial.json));
    const lock = await GiniUnresolvedWriteLock.findOne({ sku: item.sku }).lean();
    assert.equal(["registering", "active"].includes(lock.status), true);
    const blockedResume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", { body: { campaignId } });
    assert.equal([409, 400].includes(blockedResume.status), true);
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: item.brownstoreProductId, mode: "create" },
    });
    if (preview.status === 200 && preview.json.previewId) {
      const created = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
        body: {
          previewId: preview.json.previewId,
          confirm: true,
          acknowledgeCreateOne: true,
          acknowledgeSkuPriceStockImages: true,
          acknowledgeHidden: true,
          acknowledgeNoUpdateOrDelete: true,
          acknowledgeSecurityStock: true,
          acknowledgeNoCommissionRule: true,
        },
      });
      assert.equal(created.status, 409, JSON.stringify(created.json));
    }
    setGiniQuarantineFault("");
    await markInterruptedGiniChangedSyncCampaigns();
    const recoveredItem = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    assert.equal(recoveredItem.status, "quarantined");
    const active = await GiniUnresolvedWriteLock.findOne({ sku: item.sku, status: "active" }).lean();
    assert.equal(Boolean(active), true);
    const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
    assert.equal(["paused", "reconciliation_required", "interrupted", "failed"].includes(campaign.status), true);
  });

  it("blocks concurrent quarantine races and refuses resume while the edge is still blocked", async () => {
    await authorizeBulk();
    const { campaignId, item } = await stopOnCreateEdge("RACE");
    const [first, second] = await Promise.all([
      call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
        body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
      }),
      call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
        body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
      }),
    ]);
    const statuses = [first.status, second.status].sort();
    assert.equal(statuses.includes(200), true, JSON.stringify({ first, second }));
    assert.equal(await GiniUnresolvedWriteLock.countDocuments({ sku: item.sku, status: { $in: ["registering", "active"] } }), 1);
    const live = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    assert.equal(live.status, "quarantined");
    edgeMode = "persist";
    const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", { body: { campaignId } });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    edgeMode = "";
    const release = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/lock/release", {
      body: { campaignId, sku: item.sku, confirm: true, approveRelease: true },
    });
    assert.equal(release.status, 409, JSON.stringify(release.json));
    assert.equal(await GiniUnresolvedWriteLock.countDocuments({ sku: item.sku, status: "active" }), 1);
  });

  it("fails closed when the unique lock index is missing and recreates it during quarantine", async () => {
    await authorizeBulk();
    const { campaignId, item } = await stopOnCreateEdge("IDX");
    const indexes = await GiniUnresolvedWriteLock.collection.indexes();
    const match = indexes.find((index) => index.key?.merchantId === 1 && index.key?.skuNormalized === 1 && index.unique);
    assert.equal(Boolean(match), true);
    await GiniUnresolvedWriteLock.collection.dropIndex(match.name);
    try {
      const missing = await evaluateGiniUnresolvedWriteLockIndex();
      assert.equal(missing.ok, false);
      assert.equal(missing.blocker, "required_index_missing");
      const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
      await assert.rejects(
        () => assertGiniSkuWriteAllowed(campaign.merchantId, item.sku),
        (err) => err.code === "required_index_missing"
      );
      const quarantined = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
        body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
      });
      assert.equal(quarantined.status, 200, JSON.stringify(quarantined.json));
      const restored = (await GiniUnresolvedWriteLock.collection.indexes()).find(
        (index) => index.key?.merchantId === 1 && index.key?.skuNormalized === 1 && index.unique
      );
      assert.equal(Boolean(restored), true);
    } finally {
      await GiniUnresolvedWriteLock.syncIndexes();
    }
  });

  it("refuses quarantine while the campaign is running or the product write lock is held", async () => {
    await authorizeBulk();
    const { campaignId, item } = await stopOnCreateEdge("HOLD");
    await GiniChangedSyncCampaign.updateOne({ _id: campaignId }, { $set: { status: "running" } });
    const running = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
    });
    assert.equal(running.status, 409, JSON.stringify(running.json));
    await GiniChangedSyncCampaign.updateOne({ _id: campaignId }, { $set: { status: "reconciliation_required" } });
    const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
    await acquireGiniProductWriteLock({
      merchantId: campaign.merchantId,
      brownstoreProductId: item.brownstoreProductId,
      sku: item.sku,
      owner: "other-writer",
    });
    const held = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
    });
    assert.equal(held.status, 409, JSON.stringify(held.json));
    assert.equal(await GiniUnresolvedWriteLock.countDocuments({ sku: item.sku }), 0);
    await resetGiniProductWriteLocks();
    const quarantined = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      body: { campaignId, sku: item.sku, confirm: true, approveQuarantine: true },
    });
    assert.equal(quarantined.status, 200, JSON.stringify(quarantined.json));
  });

  it("exposes quarantine controls and translations from isolated mocked campaign data", async () => {
    const unresolved = {
      status: "reconciliation_required",
      reconciliationRequiredCount: 1,
      quarantinedCount: 0,
      resumeBlockedReason: "reconciliation_required",
    };
    const paused = {
      status: "paused",
      reconciliationRequiredCount: 0,
      quarantinedCount: 1,
    };
    assert.equal(campaignControls(unresolved, true, { catalogExecutionAuthorized: true }).quarantine, true);
    assert.equal(campaignControls(unresolved, true, { catalogExecutionAuthorized: true }).resume, false);
    assert.equal(campaignControls(paused, true, { catalogExecutionAuthorized: true }).quarantine, false);
    assert.equal(campaignControls(paused, true, { catalogExecutionAuthorized: true }).resume, true);
    for (const language of ["en", "ku", "ar"]) {
      const t = translations[language];
      assert.equal(Boolean(t.giniQuarantineItem), true);
      assert.equal(Boolean(t.giniQuarantineConfirm), true);
      assert.equal(Boolean(t.giniConfirmQuarantine), true);
      assert.equal(Boolean(t.giniQuarantineHint), true);
      assert.equal(Boolean(t.giniUnresolvedWriteLock), true);
      assert.equal(Boolean(t.giniResumeBlockedEdge), true);
      assert.equal(Boolean(t.giniResumeBlockedAuth), true);
      assert.equal(resumeBlockedMessage(t, "edge_blocked"), t.giniResumeBlockedEdge);
      assert.equal(resumeBlockedMessage(t, "auth_failed"), t.giniResumeBlockedAuth);
    }
  });
});
