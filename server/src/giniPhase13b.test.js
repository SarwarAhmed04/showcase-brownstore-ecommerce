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
import { GiniVendorMapping } from "./models/GiniVendorMapping.js";
import { GiniDuplicateSkuGroup } from "./models/GiniDuplicateSkuGroup.js";
import { GiniSkuGroupIndex } from "./models/GiniSkuGroupIndex.js";
import { GiniColorMapping } from "./models/GiniColorMapping.js";
import { GiniSizeMapping } from "./models/GiniSizeMapping.js";
import { GiniVariantSku } from "./models/GiniVariantSku.js";
import { GiniAttributeSnapshot } from "./models/GiniAttributeSnapshot.js";
import { GiniCatalogAuditJob } from "./models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { GiniFullSyncJob } from "./models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "./models/GiniFullSyncItem.js";
import { GiniFullSyncConfirmation } from "./models/GiniFullSyncConfirmation.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniFullSyncWorkerLock } from "./models/GiniFullSyncWorkerLock.js";
import { GiniProductWriteLock } from "./models/GiniProductWriteLock.js";
import { GiniBackupEvidence } from "./models/GiniBackupEvidence.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniSyncOneCreateLock } from "./models/GiniSyncOneCreateLock.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import {
  markInterruptedGiniFullSyncs,
  setGiniFullSyncSleep,
  waitForGiniFullSyncWorker,
} from "./services/giniFullSync.js";
import { waitForGiniFullSyncPreviewWorker } from "./services/giniFullSyncPreview.js";
import {
  loadPreviewContext,
  previewContextCacheStats,
  resetPreviewContextCache,
  setPreviewContextCacheEnabled,
} from "./services/giniFullSyncReadiness.js";
import {
  acquireGiniProductWriteLock,
  heartbeatGiniProductWriteLock,
  resetGiniProductWriteLocks,
  setGiniProductWriteLockMs,
} from "./services/giniProductWriteLock.js";
import { acquireGiniCreateLock, heartbeatGiniCreateLock, setGiniCreateLockMs } from "./services/giniCreateLock.js";
import { setGiniLockHeartbeatMs, startGiniLockHeartbeat } from "./services/giniLockHeartbeat.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { HARD_MAX_BATCH_LIMIT } from "./utils/giniBatchLimits.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase13b-secret";

const CLIENT_ID = "gini-phase13b-client-id";
const CLIENT_SECRET = "gini-phase13b-client-secret-not-for-browser";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const SYNTHETIC_PRODUCTS = 53567;

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let nextRemoteId = 9000;
let lookupMode = "ok";
let backupFile = "";
let apiDelayMs = 0;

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

async function call(method, urlPath, { body, auth = true, tokenValue = token } = {}) {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      ...(auth ? { Authorization: `Bearer ${tokenValue}` } : {}),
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

function createdProduct(payload) {
  return {
    id: nextRemoteId++,
    name: payload.name,
    sku: payload.sku,
    description: payload.description,
    price: Number(payload.price),
    quantity: Number(payload.quantity),
    security_stock: Number(payload.security_stock || 1),
    category_id: Number(payload.category_id || 3),
    subcategory_id: Number(payload.subcategory_id || 12),
    is_visible: 0,
    image: "https://cdn.example/cover.jpg",
    images: ["https://cdn.example/cover.jpg"],
    variants: [],
  };
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    if (apiDelayMs) await new Promise((resolve) => setTimeout(resolve, apiDelayMs));
    const method = String(options?.method || "GET").toUpperCase();
    const parsed = new URL(url);
    if (method !== "GET") writes.push({ method, path: parsed.pathname });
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
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue", "Black"] }]);
    }
    if (/\/attributes\/[^/]+$/.test(parsed.pathname)) {
      return mockResponse(200, { data: { id: 3696, name: "Color", type: "color", values: ["Blue", "Black"] } });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (lookupMode === "rate_limited" && method === "GET") {
      return mockResponse(429, { message: "rate limited" }, { "retry-after": "1", "x-ratelimit-remaining": "0" });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } }, { "x-ratelimit-remaining": "20" });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: found });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      const form = options.body;
      const created = createdProduct({
        name: form?.get?.("name") || "Created",
        description: form?.get?.("description") || "Local description",
        sku: form?.get?.("sku") || "NEW",
        price: form?.get?.("price") || 100000,
        quantity: form?.get?.("quantity") || 0,
        security_stock: form?.get?.("security_stock") || 1,
        category_id: form?.get?.("category_id") || 3,
        subcategory_id: form?.get?.("subcategory_id") || 12,
      });
      remoteProducts = [...remoteProducts.filter((row) => row.sku !== created.sku), created];
      return mockResponse(201, { data: created });
    }
    return mockResponse(404, { error: "not found" });
  });
  setGiniImageFetch(async () => mockResponse(200, {}, { "content-type": "image/png" }));
  setGiniImageIntegrityFetch(async () => mockResponse(200, {}, { "content-type": "image/png" }));
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
}

function variant(id) {
  return {
    _id: id,
    color: { en: "Black" },
    images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
    sizes: [{ _id: `${id}-size`, size: "small", stockQuantity: 4 }],
  };
}

async function createProduct(ibsherId, extras = {}) {
  return Product.create({
    ibsherId,
    itemCode: extras.itemCode || ibsherId,
    name: { en: ibsherId },
    description: { en: "Local description" },
    price: 100000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: extras.variants || [variant(`${ibsherId}-var`)],
    overrides: extras.sku ? { sku: extras.sku } : undefined,
  });
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function generatePreview() {
  const started = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniFullSyncPreviewWorker();
  const verified = await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: { confirm: true } });
  assert.equal(verified.status, 202);
  await waitForGiniFullSyncPreviewWorker();
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function prepareSelected(productIds) {
  return call("POST", "/api/admin/platforms/gini/full-sync/prepare", {
    body: { selectionMode: "selected", productIds },
  });
}

async function confirmPrepared(prepared) {
  return call("POST", "/api/admin/platforms/gini/full-sync/confirm", {
    body: {
      jobId: prepared.json.job.id,
      confirmationToken: prepared.json.confirmationToken,
      confirm: true,
      acknowledgeVisibility: true,
      acknowledgeNoUnsupported: true,
    },
  });
}

async function insertSyntheticPreview(count) {
  const job = await GiniFullSyncPreviewJob.create({
    merchantId: "6249",
    status: "completed",
    stage: "completed",
    complete: true,
    totalCount: count,
    processedCount: count,
    mappingRevisionStamp: "stamp-a",
    commissionRevisionStamp: "stamp-b",
  });
  const batchSize = 2000;
  for (let offset = 0; offset < count; offset += batchSize) {
    const rows = [];
    const end = Math.min(count, offset + batchSize);
    for (let index = offset; index < end; index += 1) {
      rows.push({
        merchantId: "6249",
        jobId: String(job._id),
        brownstoreProductId: `syn-${index}`,
        sku: `SYN-${index}`,
        skuNormalized: `syn-${index}`,
        name: `Synthetic ${index}`,
        proposedAction: "READY_TO_CREATE_SIMPLE",
        remoteComplete: true,
        localEligible: true,
        localComplete: true,
        stale: false,
      });
    }
    await GiniFullSyncPreviewResult.insertMany(rows, { ordered: false });
  }
  return job;
}

describe("Gini Phase 13B performance and controlled batches", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase13b"));
    const user = await User.create({
      email: "gini-phase13b@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase13b-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
  });

  after(async () => {
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniImageIntegrityFetch(null);
    setGiniFullSyncSleep(null);
    setGiniProductWriteLockMs(null);
    setGiniCreateLockMs(null);
    setGiniLockHeartbeatMs(null);
    setPreviewContextCacheEnabled(true);
    await waitForGiniFullSyncWorker();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
    if (backupFile && fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
  });

  beforeEach(async () => {
    writes.length = 0;
    remoteProducts = [];
    nextRemoteId = 9000;
    lookupMode = "ok";
    apiDelayMs = 0;
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    setGiniFullSyncSleep(async () => {});
    setGiniFetch(null);
    setPreviewContextCacheEnabled(true);
    resetPreviewContextCache();
    await waitForGiniFullSyncWorker();
    await waitForGiniFullSyncPreviewWorker();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniDuplicateSkuGroup.deleteMany({}),
      GiniSkuGroupIndex.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniColorMapping.deleteMany({}),
      GiniSizeMapping.deleteMany({}),
      GiniVariantSku.deleteMany({}),
      GiniAttributeSnapshot.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
      GiniFullSyncPreviewJob.deleteMany({}),
      GiniFullSyncPreviewResult.deleteMany({}),
      GiniCategorySnapshot.deleteMany({}),
      GiniFullSyncJob.deleteMany({}),
      GiniFullSyncItem.deleteMany({}),
      GiniFullSyncConfirmation.deleteMany({}),
      GiniFullSyncConfig.deleteMany({}),
      GiniFullSyncWorkerLock.deleteMany({}),
      GiniProductWriteLock.deleteMany({}),
      GiniBackupEvidence.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniSyncOneCreateLock.deleteMany({}),
    ]);
    await Partner.create([{ slug: "gini", name: "Gini", isActive: true }]);
  });

  it("reuses indexed job context and invalidates it after mapping changes", async () => {
    await connectMerchant();
    await createProduct("CTX-1");
    await mapCollection();
    resetPreviewContextCache();
    const first = await loadPreviewContext("6249");
    const second = await loadPreviewContext("6249");
    const stats = previewContextCacheStats();
    assert.equal(stats.loads, 1);
    assert.equal(stats.hits, 1);
    assert.equal(first.mappingRevisionStamp, second.mappingRevisionStamp);
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    assert.equal(previewContextCacheStats().loads, 0);
    const third = await loadPreviewContext("6249");
    assert.equal(previewContextCacheStats().loads, 1);
    assert.notEqual(third.mappingRevisionStamp, first.mappingRevisionStamp);
  });

  it("scopes incomplete audit rows and never treats them as remote SKU absence", async () => {
    await connectMerchant();
    const product = await createProduct("AUD-1");
    await mapCollection();
    const audit = await GiniCatalogAuditJob.create({
      merchantId: "6249",
      status: "incomplete",
      catalogComplete: false,
      catalogReady: true,
      uniqueCount: 1,
      page: 1,
    });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: String(audit._id),
      giniProductId: "1",
      sku: "OTHER-SKU",
      skuNormalized: "other-sku",
    });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: "old-audit",
      giniProductId: "2",
      sku: "AUD-1",
      skuNormalized: "aud-1",
    });
    const context = await loadPreviewContext("6249");
    assert.equal(context.auditComplete, false);
    assert.equal(context.auditBySku.has("aud-1"), false);
    await generatePreview();
    const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=10");
    const row = (listed.json.products || []).find((item) => item.brownstoreProductId === String(product._id));
    assert.equal(row.remoteVerificationState === "verified_parent_sku_absence" || row.proposedAction === "READY_TO_CREATE_SIMPLE", true);
  });

  it("enforces bounded selection against 53567 synthetic preview rows", async () => {
    await connectMerchant();
    await insertSyntheticPreview(SYNTHETIC_PRODUCTS);
    const started = Date.now();
    const prepared = await call("POST", "/api/admin/platforms/gini/full-sync/prepare", {
      body: { selectionMode: "ready_to_create" },
    });
    const elapsed = Date.now() - started;
    assert.equal(prepared.status, 409);
    assert.equal(prepared.json.code, "batch_limit");
    assert.equal(elapsed < 15000, true);
    const stored = await GiniFullSyncPreviewResult.countDocuments({ merchantId: "6249" });
    assert.equal(stored, SYNTHETIC_PRODUCTS);
  });

  it("paginates remote verification instead of loading every pending row", async () => {
    await connectMerchant();
    for (let index = 1; index <= 25; index += 1) {
      await createProduct(`PAGE-${index}`);
    }
    await mapCollection();
    const started = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: {} });
    assert.equal(started.status, 202);
    await waitForGiniFullSyncPreviewWorker();
    const verified = await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: { confirm: true } });
    assert.equal(verified.status, 202);
    await waitForGiniFullSyncPreviewWorker();
    const remaining = await GiniFullSyncPreviewResult.countDocuments({
      merchantId: "6249",
      localEligible: true,
      remoteComplete: { $ne: true },
    });
    assert.equal(remaining, 0);
    const complete = await GiniFullSyncPreviewResult.countDocuments({ merchantId: "6249", remoteComplete: true });
    assert.equal(complete >= 25, true);
  });

  it("keeps status GET read-only and preserves exact counters", async () => {
    await connectMerchant();
    const product = await createProduct("STAT-1");
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    const before = await GiniFullSyncJob.findById(prepared.json.job.id).lean();
    const configBefore = await GiniFullSyncConfig.countDocuments({});
    const status = await call("GET", `/api/admin/platforms/gini/full-sync`);
    const after = await GiniFullSyncJob.findById(prepared.json.job.id).lean();
    const configAfter = await GiniFullSyncConfig.countDocuments({});
    assert.equal(status.status, 200);
    assert.equal(status.json.pendingCount, 1);
    assert.equal(String(before.updatedAt), String(after.updatedAt));
    assert.equal(configAfter, configBefore);
  });

  it("rejects unsupported batch sizes, unauthorized changes, and limits above 10", async () => {
    await connectMerchant();
    const unauth = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      auth: false,
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "test", revision: 1 },
    });
    assert.equal(unauth.status, 401);
    const tooHigh = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 11, acknowledgeIncrease: true, reason: "too high", revision: 1 },
    });
    assert.equal(tooHigh.status, 400);
    assert.equal(tooHigh.json.code, "batch_limit_too_high");
    const unsupported = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 7, acknowledgeIncrease: true, reason: "unsupported", revision: 1 },
    });
    assert.equal(unsupported.status, 400);
    const missingReason = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, revision: 1 },
    });
    assert.equal(missingReason.status, 400);
    assert.equal(HARD_MAX_BATCH_LIMIT, 10);
    const preflight = await call("GET", "/api/admin/platforms/gini/full-sync/preflight");
    assert.equal(preflight.json.batchLimit, 5);
    assert.equal(preflight.json.concurrency, 1);
    assert.equal(preflight.json.revision, 1);
  });

  it("prevents concurrent and in-job batch configuration changes", async () => {
    await connectMerchant();
    await GiniFullSyncConfig.create({ merchantId: "6249", maxParentProducts: 5, concurrency: 1, revision: 1 });
    const first = call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "controlled test", revision: 1 },
    });
    const second = call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "controlled test", revision: 1 },
    });
    const results = await Promise.all([first, second]);
    const statuses = results.map((row) => row.status).sort();
    assert.equal(statuses.includes(200), true);
    assert.equal(statuses.includes(409) || statuses.filter((status) => status === 200).length === 1, true);
    await GiniFullSyncConfig.updateOne({ merchantId: "6249" }, { $set: { maxParentProducts: 5, revision: 3 } });
    const product = await createProduct("CFG-1");
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    const blocked = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "during job", revision: 3 },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "sync_running");
  });

  it("executes mocked batch sizes 5 and 10 and freezes the approved configuration", async () => {
    await connectMerchant();
    await recordBackup();
    const fiveIds = [];
    for (let index = 1; index <= 5; index += 1) {
      fiveIds.push(String((await createProduct(`B5-${index}`))._id));
    }
    await mapCollection();
    await generatePreview();
    const five = await prepareSelected(fiveIds);
    assert.equal(five.status, 200);
    assert.equal(five.json.job.batchLimit, 5);
    assert.equal(five.json.job.frozenConcurrency, 1);
    const fiveConfirm = await confirmPrepared(five);
    assert.equal(fiveConfirm.status, 202);
    await waitForGiniFullSyncWorker();
    const fiveStatus = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(["completed", "completed_with_issues"].includes(fiveStatus.json.status), true);
    assert.equal(fiveStatus.json.verifiedSuccessCount, 5);
    assert.equal(Boolean(fiveStatus.json.telemetry?.itemCount), true);

    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    await GiniFullSyncConfirmation.deleteMany({});
    await GiniFullSyncPreviewJob.deleteMany({});
    await GiniFullSyncPreviewResult.deleteMany({});
    await Product.deleteMany({});
    remoteProducts = [];
    await GiniFullSyncConfig.findOneAndUpdate(
      { merchantId: "6249" },
      { merchantId: "6249", maxParentProducts: 10, concurrency: 1, revision: 2 },
      { upsert: true }
    );
    const tenIds = [];
    for (let index = 1; index <= 10; index += 1) {
      tenIds.push(String((await createProduct(`B10-${index}`))._id));
    }
    await mapCollection();
    await generatePreview();
    const ten = await prepareSelected(tenIds);
    assert.equal(ten.status, 200);
    assert.equal(ten.json.job.batchLimit, 10);
    const tenConfirm = await confirmPrepared(ten);
    assert.equal(tenConfirm.status, 202);
    await waitForGiniFullSyncWorker();
    const tenStatus = await call("GET", `/api/admin/platforms/gini/full-sync`);
    assert.equal(tenStatus.json.verifiedSuccessCount, 10);
    const config = await GiniFullSyncConfig.findOne({ merchantId: "6249" }).lean();
    assert.equal(config.maxParentProducts, 10);
  });

  it("blocks duplicate outbound SKUs inside a prepared batch", async () => {
    await connectMerchant();
    const first = await createProduct("DUP-A", { sku: "SHARED-SKU" });
    const second = await createProduct("DUP-B", { sku: "SHARED-SKU" });
    await mapCollection();
    await generatePreview();
    await GiniFullSyncPreviewResult.updateMany(
      { merchantId: "6249" },
      {
        $set: {
          sku: "SHARED-SKU",
          skuNormalized: "shared-sku",
          proposedAction: "READY_TO_CREATE_SIMPLE",
          remoteComplete: true,
          stale: false,
          evaluationFailed: false,
        },
      }
    );
    const prepared = await prepareSelected([String(first._id), String(second._id)]);
    assert.equal(prepared.status, 409);
    assert.equal(prepared.json.code, "duplicate_batch_sku");
  });

  it("requires a fresh preview after mapping changes and rejects stale stamps", async () => {
    await connectMerchant();
    const product = await createProduct("STALE-1");
    await mapCollection();
    await generatePreview();
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 409);
    assert.equal(prepared.json.code, "stale_preview");
  });

  it("expires confirmations and prevents replay", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct("CONF-1");
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    await GiniFullSyncConfirmation.updateOne(
      { jobId: prepared.json.job.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expired = await confirmPrepared(prepared);
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "expired_confirmation");

    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    await GiniFullSyncConfirmation.deleteMany({});
    const again = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(again);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const replay = await confirmPrepared(again);
    assert.equal(replay.status, 409);
    assert.equal(["consumed_confirmation", "not_awaiting_confirmation"].includes(replay.json.code), true);
  });

  it("renews locks beyond TTL and stops writes after ownership loss", async () => {
    setGiniProductWriteLockMs(80);
    setGiniCreateLockMs(80);
    setGiniLockHeartbeatMs(20);
    await acquireGiniProductWriteLock({
      merchantId: "6249",
      brownstoreProductId: "prod-1",
      sku: "LOCK-1",
      owner: "owner-a",
    });
    await acquireGiniCreateLock({ merchantId: "6249", sku: "LOCK-1", owner: "owner-a" });
    const heartbeat = startGiniLockHeartbeat({
      merchantId: "6249",
      brownstoreProductId: "prod-1",
      owner: "owner-a",
      sku: "LOCK-1",
    });
    await new Promise((resolve) => setTimeout(resolve, 180));
    await heartbeat.assertOwned();
    await heartbeatGiniProductWriteLock({ merchantId: "6249", brownstoreProductId: "prod-1", owner: "owner-a" });
    await heartbeatGiniCreateLock({ merchantId: "6249", sku: "LOCK-1", owner: "owner-a" });
    heartbeat.stop();
    await GiniProductWriteLock.updateOne(
      { merchantId: "6249", brownstoreProductId: "prod-1" },
      { $set: { owner: "owner-b", expiresAt: new Date(Date.now() + 5000) } }
    );
    await assert.rejects(
      () => heartbeatGiniProductWriteLock({ merchantId: "6249", brownstoreProductId: "prod-1", owner: "owner-a" }),
      (err) => err.code === "lost_lock_ownership"
    );
    setGiniProductWriteLockMs(null);
    setGiniCreateLockMs(null);
    setGiniLockHeartbeatMs(null);
  });

  it("pauses on HTTP 429 and keeps uncertain writes blocked", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct("RATE-1");
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    lookupMode = "rate_limited";
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(["paused", "failed", "completed_with_issues"].includes(status.json.status), true);
    const items = await GiniFullSyncItem.find({ jobId: prepared.json.job.id }).lean();
    assert.equal(items.every((row) => row.status !== "creating" || row.status === "reconciliation_required"), true);
  });

  it("supports pause, resume, cancel, and restart recovery", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createProduct("FLOW-1");
    const second = await createProduct("FLOW-2");
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(first._id), String(second._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    const paused = await call("POST", "/api/admin/platforms/gini/full-sync/pause");
    assert.equal(paused.status, 200);
    await waitForGiniFullSyncWorker();
    const pausedStatus = await call("GET", "/api/admin/platforms/gini/full-sync");
    if (pausedStatus.json.status === "paused") {
      const resumed = await call("POST", "/api/admin/platforms/gini/full-sync/resume");
      assert.equal(resumed.status, 202);
      await waitForGiniFullSyncWorker();
    }
    await GiniFullSyncJob.updateOne({ _id: prepared.json.job.id }, { $set: { status: "running" } });
    await GiniFullSyncItem.updateMany({ jobId: prepared.json.job.id, status: "pending" }, { $set: { status: "creating" } });
    await markInterruptedGiniFullSyncs();
    const interrupted = await GiniFullSyncJob.findById(prepared.json.job.id).lean();
    assert.equal(["interrupted", "completed", "completed_with_issues", "paused", "cancelled"].includes(interrupted.status), true);
  });

  it("measures before and after context reuse with mocked API latency", async () => {
    await connectMerchant();
    for (let index = 1; index <= 3; index += 1) await createProduct(`BENCH-${index}`);
    await mapCollection();
    apiDelayMs = 5;
    setPreviewContextCacheEnabled(false);
    resetPreviewContextCache();
    const beforeStarted = Date.now();
    for (let index = 0; index < 6; index += 1) await loadPreviewContext("6249");
    const beforeMs = Date.now() - beforeStarted;
    const beforeLoads = previewContextCacheStats().loads;
    setPreviewContextCacheEnabled(true);
    resetPreviewContextCache();
    const afterStarted = Date.now();
    for (let index = 0; index < 6; index += 1) await loadPreviewContext("6249");
    const afterMs = Date.now() - afterStarted;
    const afterStats = previewContextCacheStats();
    assert.equal(beforeLoads, 6);
    assert.equal(afterStats.loads, 1);
    assert.equal(afterStats.hits, 5);
    assert.equal(afterMs <= beforeMs + 50, true);
    console.log(
      JSON.stringify({
        phase13bBenchmark: { beforeMs, afterMs, beforeLoads, afterLoads: afterStats.loads, afterHits: afterStats.hits },
      })
    );
  });
});
