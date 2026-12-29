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
import { GiniBackupEvidence } from "./models/GiniBackupEvidence.js";
import { GiniBulkBaselineAdoption } from "./models/GiniBulkBaselineAdoption.js";
import { GiniBulkBaselineAdoptionItem } from "./models/GiniBulkBaselineAdoptionItem.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniVendorMapping } from "./models/GiniVendorMapping.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { saveGiniVendorMapping } from "./services/giniVendorMapping.js";
import {
  liveVendorMappingContextStats,
  resetLiveVendorMappingContextStats,
} from "./services/giniVendorMapping.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import {
  RECOVERY_INVENTORY_CONCURRENCY,
  markInterruptedGiniBulkBaselineAdoptions,
  setGiniBulkBaselineAdoptionSleep,
  waitForGiniBulkBaselineAdoption,
} from "./services/giniBulkBaselineAdoption.js";
import {
  inspectGiniBaselineAdoption,
  resetAdoptionInspectionPerformanceStats,
  adoptionInspectionPerformanceStats,
} from "./services/giniBaselineAdoption.js";
import { loadPreviewContext, PRODUCT_SELECT, resetPreviewContextCache, sourceFingerprint } from "./services/giniFullSyncReadiness.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks, validateGiniSyncOneProduct, verifyGiniSyncOneRemote } from "./services/giniSyncOne.js";
import { buildScopedAdoptionEvidence } from "./services/giniScopedAdoptionEvidence.js";
import { isOperationallyExcludedSku } from "./services/giniOperationalExclusions.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15h3-secret";

const CLIENT_ID = "gini-phase15h3-client-id";
const CLIENT_SECRET = "gini-phase15h3-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const ADOPT_ACKS = {
  confirm: true,
  acknowledgeNoRemoteWrite: true,
  acknowledgeLocalPersistenceOnly: true,
  acknowledgeApprovedScope: true,
};

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let lookupMode = "ok";
let getDelayMs = 0;
let delayBySku = new Map();
let inFlightGets = 0;
let maxInFlightGets = 0;
let listGets = 0;
let detailGets = 0;
let rateLimitAfterGets = 0;
let successfulGets = 0;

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function installFetch() {
  setGiniFetch(async (url, options) => {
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
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue"] }]);
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    const isList = method === "GET" && parsed.pathname === "/api/v2.0/third-party/products";
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (isList || (method === "GET" && detail)) {
      inFlightGets += 1;
      maxInFlightGets = Math.max(maxInFlightGets, inFlightGets);
      try {
        const sku = isList
          ? parsed.searchParams.get("sku") || ""
          : remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]))?.sku || "";
        const delay = delayBySku.get(sku) ?? getDelayMs;
        if (delay) await sleep(delay);
        successfulGets += 1;
        if (lookupMode === "rate_limited" || (rateLimitAfterGets > 0 && successfulGets > rateLimitAfterGets)) {
          return mockResponse(429, { message: "rate limited" }, { "retry-after": "1" });
        }
        if (isList) {
          listGets += 1;
          const filtered = remoteProducts.filter((row) => !sku || row.sku === sku);
          return mockResponse(200, {
            data: filtered,
            meta: { current_page: 1, last_page: 1, total: filtered.length },
          });
        }
        detailGets += 1;
        const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
        if (!found) return mockResponse(404, { message: "Product not found." });
        return mockResponse(200, { data: { ...found, variants: [] } });
      } finally {
        inFlightGets -= 1;
      }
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
    { merchantId: "6249", maxParentProducts: 50, concurrency: 1, revision: 1 },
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

async function createSimpleProduct({ sku, price = 100000, stock = 4, vendor = "vendor-a", ibsherId } = {}) {
  return Product.create({
    ibsherId: ibsherId || sku,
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
    createdBy: { _id: vendor, name: vendor },
    variants: [simpleVariant(sku, stock)],
  });
}

function pushRemote(product, { remoteId, price = 10, stock = 1, visible = 1, sku } = {}) {
  remoteProducts.push({
    id: remoteId,
    sku: sku || product.itemCode,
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

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function runChangedPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  await waitForGiniChangedPreviewWorker();
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function startAdoptionPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/baseline-adoption/preview", { body: {} });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  await waitForGiniBulkBaselineAdoption();
  return call("GET", "/api/admin/platforms/gini/baseline-adoption");
}

async function confirmAndStart(scopeFingerprint) {
  const confirmed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
    body: { ...ADOPT_ACKS, scopeFingerprint },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  await recordBackup();
  const started = await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  await waitForGiniBulkBaselineAdoption();
  return call("GET", "/api/admin/platforms/gini/baseline-adoption");
}

let remoteSeq = 96000;

async function seedProducts(prefix, count) {
  const products = [];
  for (let index = 1; index <= count; index += 1) {
    const product = await createSimpleProduct({ sku: `${prefix}-${String(index).padStart(2, "0")}`, stock: 4 });
    remoteSeq += 1;
    pushRemote(product, { remoteId: remoteSeq, price: 10, stock: 1 });
    products.push(product);
  }
  return products;
}

async function failOriginalPilot(products) {
  await mapCollection();
  await runChangedPreview();
  const preview = await startAdoptionPreview();
  assert.equal(preview.json.job.status, "previewed", JSON.stringify(preview.json.job));
  const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
    body: {
      productIds: products.map((row) => String(row._id)),
      skus: products.map((row) => row.itemCode),
    },
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const originalPrices = products.map((product) => remoteProducts.find((row) => row.sku === product.itemCode).price);
  for (const product of products) {
    remoteProducts.find((row) => row.sku === product.itemCode).price = 99;
  }
  const failed = await confirmAndStart(prepared.json.job.scopeFingerprint);
  assert.equal(failed.json.job.status, "completed_with_issues", JSON.stringify(failed.json.job));
  products.forEach((product, index) => {
    remoteProducts.find((row) => row.sku === product.itemCode).price = originalPrices[index];
  });
  return { previewJob: preview.json.job, failedJob: failed.json.job };
}

async function completeRecoveryPilot(failedJob, products) {
  const recovery = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
    body: {
      confirm: true,
      sourceJobId: failedJob.id,
      productIds: products.map((row) => String(row._id)),
      skus: products.map((row) => row.itemCode),
    },
  });
  assert.equal(recovery.status, 200, JSON.stringify(recovery.json));
  await waitForGiniBulkBaselineAdoption();
  const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
    body: {
      productIds: products.map((row) => String(row._id)),
      skus: products.map((row) => row.itemCode),
    },
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
  assert.equal(done.json.job.status, "completed", JSON.stringify(done.json.job));
  assert.equal(done.json.job.adoptedCount, 5);
  return done.json.job;
}

async function prepareInventoryFixture(prefix, extraCount) {
  await connectMerchant();
  const pilotProducts = await seedProducts(prefix, 5);
  const extras = extraCount ? await seedProducts(`${prefix}-X`, extraCount) : [];
  const { previewJob, failedJob } = await failOriginalPilot(pilotProducts);
  const pilot = await completeRecoveryPilot(failedJob, pilotProducts);
  return { previewJob, failedJob, pilot, pilotProducts, extras };
}

describe("Gini Phase 15H.3 adoption inspection performance", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15h3"));
    const user = await User.create({
      email: "gini-phase15h3@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15h3-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniBulkBaselineAdoption.syncIndexes(),
      GiniBulkBaselineAdoptionItem.syncIndexes(),
      GiniProductIdentity.syncIndexes(),
      GiniSyncSnapshot.syncIndexes(),
      GiniBaselineAdoption.syncIndexes(),
    ]);
  });

  after(async () => {
    setGiniFetch(null);
    await waitForGiniBulkBaselineAdoption();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
    if (backupFile && fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
  });

  beforeEach(async () => {
    writes.length = 0;
    remoteProducts = [];
    remoteSeq = 96000;
    lookupMode = "ok";
    getDelayMs = 0;
    delayBySku = new Map();
    inFlightGets = 0;
    maxInFlightGets = 0;
    listGets = 0;
    detailGets = 0;
    rateLimitAfterGets = 0;
    successfulGets = 0;
    setGiniBulkBaselineAdoptionSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    resetPreviewContextCache();
    resetLiveVendorMappingContextStats();
    resetAdoptionInspectionPerformanceStats();
    await waitForGiniBulkBaselineAdoption();
    await waitForGiniChangedPreviewWorker();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
      GiniBaselineAdoption.deleteMany({}),
      GiniBackupEvidence.deleteMany({}),
      GiniBulkBaselineAdoption.deleteMany({}),
      GiniBulkBaselineAdoptionItem.deleteMany({}),
      GiniFullSyncPreviewJob.deleteMany({}),
      GiniFullSyncPreviewResult.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("validates locally once, keeps both Gini GETs, and reuses a fresh preview context", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "PERF-ONE", stock: 4 });
    pushRemote(product, { remoteId: 95101, price: 10, stock: 1 });
    await mapCollection();
    const context = await loadPreviewContext("6249", { liveDuplicateGroups: true });
    resetAdoptionInspectionPerformanceStats();
    resetLiveVendorMappingContextStats();
    listGets = 0;
    detailGets = 0;
    const first = await inspectGiniBaselineAdoption(String(product._id), { previewContext: context });
    const second = await inspectGiniBaselineAdoption(String(product._id), { previewContext: context });
    const stats = adoptionInspectionPerformanceStats();
    const liveStats = liveVendorMappingContextStats();
    assert.equal(first.evidenceVersion, 2);
    assert.equal(first.fingerprint, second.fingerprint);
    assert.equal(stats.localValidations, 2);
    assert.equal(listGets, 2);
    assert.equal(detailGets, 2);
    assert.equal(first.evidence.remoteGetCount, 2);
    assert.equal(liveStats.fullCatalogLoads, 0);
    assert.equal(writes.length, 0);
  });

  it("reloads context when a relevant vendor dependency changes", async () => {
    await connectMerchant();
    const target = await createSimpleProduct({ sku: "PERF-DUP", stock: 4, vendor: "vendor-a", ibsherId: "PERF-DUP-A" });
    const sibling = await createSimpleProduct({ sku: "PERF-DUP", stock: 4, vendor: "vendor-b", ibsherId: "PERF-DUP-B" });
    pushRemote(target, { remoteId: 95111, price: 10, stock: 1 });
    await mapCollection();
    await saveGiniVendorMapping({ groupKey: "perf-dup", productId: String(target._id) });
    resetPreviewContextCache();
    const context = await loadPreviewContext("6249", { liveDuplicateGroups: true });
    const baseline = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    await saveGiniVendorMapping({ groupKey: "perf-dup", productId: String(sibling._id) });
    const changed = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    assert.notEqual(changed.fingerprint, baseline.fingerprint);
    assert.notEqual(changed.scopedMappingStamp, baseline.scopedMappingStamp);
    assert.equal(changed.result, "blocked");
    assert.equal(writes.length, 0);
  });

  it("runs recovery inventory with concurrency 2, deterministic checkpoints, and performance metrics", async () => {
    const fixture = await prepareInventoryFixture("PERF-INV", 4);
    const originalItems = await GiniBulkBaselineAdoptionItem.find({ jobId: String(fixture.previewJob.id) }).lean();
    getDelayMs = 25;
    delayBySku.set("PERF-INV-X-01", 80);
    delayBySku.set("PERF-INV-X-02", 10);
    maxInFlightGets = 0;
    listGets = 0;
    detailGets = 0;
    const startedAt = Date.now();
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await waitForGiniBulkBaselineAdoption();
    const durationMs = Date.now() - startedAt;
    const inventoried = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(inventoried.json.job.status, "previewed", JSON.stringify(inventoried.json.job));
    assert.equal(inventoried.json.job.phase, "recovery_inventory");
    assert.equal(RECOVERY_INVENTORY_CONCURRENCY, 2);
    assert.equal(maxInFlightGets <= 4, true, `max in-flight GETs ${maxInFlightGets}`);
    assert.equal(maxInFlightGets >= 2, true, `expected overlapping GETs, saw ${maxInFlightGets}`);
    const items = await GiniBulkBaselineAdoptionItem.find({ jobId: inventoried.json.job.id }).lean();
    const ids = items.map((row) => row.brownstoreProductId);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(items.length, 4);
    const performance = inventoried.json.job.performance || {};
    assert.equal(performance.concurrency, 2);
    assert.equal(performance.processedCount >= 4, true);
    assert.equal(performance.getRequestsPerProduct > 0, true);
    assert.equal(performance.averageDurationMs > 0, true);
    assert.equal(performance.remainingCount, 0);
    assert.equal(typeof performance.productsPerMinute, "number");
    assert.equal(typeof performance.estimatedRemainingMs, "number");
    const preserved = await GiniBulkBaselineAdoptionItem.find({ jobId: String(fixture.previewJob.id) }).lean();
    assert.equal(preserved.length, originalItems.length);
    assert.deepEqual(
      preserved.map((row) => `${row.brownstoreProductId}:${row.status}:${row.fingerprint}`).sort(),
      originalItems.map((row) => `${row.brownstoreProductId}:${row.status}:${row.fingerprint}`).sort()
    );
    const serialLowerBoundMs = 4 * 2 * 25;
    console.log(
      JSON.stringify({
        phase: "15H.3-inventory-benchmark",
        products: 4,
        durationMs,
        serialGetLowerBoundMs: serialLowerBoundMs,
        maxInFlightGets,
        listGets,
        detailGets,
        performance,
      })
    );
    assert.equal(writes.length, 0);
    assert.equal(fixture.pilot.adoptedCount, 5);
  });

  it("pauses on HTTP 429 without advancing the cursor past unfinished work", async () => {
    await prepareInventoryFixture("PERF-429", 4);
    rateLimitAfterGets = 3;
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await waitForGiniBulkBaselineAdoption();
    const paused = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(paused.json.job.status, "preview_paused", JSON.stringify(paused.json.job));
    assert.equal(paused.json.job.performance.rateLimitCount >= 1, true);
    const live = await GiniBulkBaselineAdoption.findById(paused.json.job.id).lean();
    assert.equal(live.lastSkuNormalized || "", "");
    assert.equal(live.lastBrownstoreProductId || "", "");
    lookupMode = "ok";
    rateLimitAfterGets = 0;
    const resumed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/resume", { body: {} });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    await waitForGiniBulkBaselineAdoption();
    const done = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(done.json.job.status, "previewed", JSON.stringify(done.json.job));
    const items = await GiniBulkBaselineAdoptionItem.find({ jobId: done.json.job.id }).lean();
    assert.equal(items.length, 4);
    assert.equal(new Set(items.map((row) => row.brownstoreProductId)).size, 4);
    assert.equal(writes.length, 0);
  });

  it("settles in-flight inspections on pause and resumes without duplicate items", async () => {
    await prepareInventoryFixture("PERF-PAUSE", 4);
    getDelayMs = 40;
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await sleep(30);
    const paused = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pause", { body: {} });
    assert.equal(paused.status, 200, JSON.stringify(paused.json));
    await waitForGiniBulkBaselineAdoption();
    const afterPause = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(["preview_paused", "previewed"].includes(afterPause.json.job.status), true, JSON.stringify(afterPause.json.job));
    if (afterPause.json.job.status === "preview_paused") {
      const live = await GiniBulkBaselineAdoption.findById(afterPause.json.job.id).lean();
      const written = await GiniBulkBaselineAdoptionItem.countDocuments({ jobId: afterPause.json.job.id });
      if (written < 4) {
        assert.equal(live.lastSkuNormalized || "", "");
      }
      getDelayMs = 0;
      const resumed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/resume", { body: {} });
      assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
      await waitForGiniBulkBaselineAdoption();
    }
    const done = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(done.json.job.status, "previewed", JSON.stringify(done.json.job));
    const items = await GiniBulkBaselineAdoptionItem.find({ jobId: done.json.job.id }).lean();
    assert.equal(items.length, 4);
    assert.equal(new Set(items.map((row) => row.brownstoreProductId)).size, 4);
    assert.equal(writes.length, 0);
  });

  it("resumes an interrupted inventory job from the saved cursor without rewriting source items", async () => {
    const fixture = await prepareInventoryFixture("PERF-RESUME", 6);
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await waitForGiniBulkBaselineAdoption();
    const first = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(first.json.job.status, "previewed");
    const extras = [...fixture.extras].sort((left, right) => left.itemCode.localeCompare(right.itemCode));
    await GiniBulkBaselineAdoptionItem.deleteMany({
      jobId: first.json.job.id,
      brownstoreProductId: { $in: extras.slice(3).map((row) => String(row._id)) },
    });
    await GiniBulkBaselineAdoption.updateOne(
      { _id: first.json.job.id },
      {
        $set: {
          status: "previewing",
          lastSkuNormalized: extras[2].itemCode.toLowerCase(),
          lastBrownstoreProductId: String(extras[2]._id),
          scannedCount: 3,
          finishedAt: null,
        },
      }
    );
    await markInterruptedGiniBulkBaselineAdoptions();
    const interrupted = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(interrupted.json.job.status, "interrupted");
    const sourceBefore = await GiniBulkBaselineAdoptionItem.find({ jobId: String(fixture.previewJob.id) }).lean();
    const resumed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/resume", { body: {} });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    await waitForGiniBulkBaselineAdoption();
    const done = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(done.json.job.status, "previewed", JSON.stringify(done.json.job));
    const items = await GiniBulkBaselineAdoptionItem.find({ jobId: done.json.job.id }).lean();
    assert.equal(items.length, 6);
    assert.equal(new Set(items.map((row) => row.brownstoreProductId)).size, 6);
    const sourceAfter = await GiniBulkBaselineAdoptionItem.find({ jobId: String(fixture.previewJob.id) }).lean();
    assert.deepEqual(
      sourceAfter.map((row) => `${row.brownstoreProductId}:${row.status}:${row.fingerprint}`).sort(),
      sourceBefore.map((row) => `${row.brownstoreProductId}:${row.status}:${row.fingerprint}`).sort()
    );
    assert.equal(writes.length, 0);
  });

  it("revalidates live evidence during bulk adoption without remote writes", async () => {
    const fixture = await prepareInventoryFixture("PERF-BULK", 2);
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await waitForGiniBulkBaselineAdoption();
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    resetAdoptionInspectionPerformanceStats();
    listGets = 0;
    detailGets = 0;
    const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(done.json.job.status, "completed", JSON.stringify(done.json.job));
    assert.equal(done.json.job.adoptedCount, 2);
    assert.equal(done.json.job.remoteWrites, 0);
    const stats = adoptionInspectionPerformanceStats();
    assert.equal(stats.localValidations >= 2, true);
    assert.equal(listGets >= 2, true);
    assert.equal(detailGets >= 2, true);
    assert.equal(writes.length, 0);
    assert.equal(await GiniProductIdentity.countDocuments({}), 7);
    const original = await GiniBulkBaselineAdoption.findById(fixture.failedJob.id).lean();
    assert.equal(original.status, "completed_with_issues");
    assert.equal(original.adoptedCount, 0);
  });

  async function keepLatestClock(clock) {
    await Product.collection.updateOne(
      { _id: clock._id },
      { $set: { updatedAt: new Date(Date.now() + 60 * 60 * 1000) } }
    );
  }

  async function updateNonLatest(product, fields) {
    await Product.collection.updateOne(
      { _id: product._id },
      { $set: { ...fields, updatedAt: new Date(Date.now() - 60 * 1000) } }
    );
  }

  async function legacyPhase15h2bFingerprint(productId) {
    const local = await validateGiniSyncOneProduct(productId);
    const merchantId = String(local.merchant?.merchantId || "");
    const blockers = [];
    if (!merchantId) blockers.push("not_connected");
    if (local.merchant?.connected !== true) blockers.push("not_connected");
    if (isOperationallyExcludedSku(local.sku)) blockers.push("operational_sku_excluded");
    if (local.genuineVariants) blockers.push("genuine_variants");
    for (const check of local.checks || []) {
      if (!check.ok) blockers.push(check.reason || check.id);
    }
    const product = await Product.findById(local.product.productId).select(PRODUCT_SELECT).lean();
    const context = await loadPreviewContext(merchantId, { liveDuplicateGroups: true });
    const remote = local.sku && !isOperationallyExcludedSku(local.sku) ? await verifyGiniSyncOneRemote(productId) : null;
    const remoteIdentity = remote?.remoteIdentity || {};
    const remoteDetail = remote?.remoteDetail || null;
    if (remoteIdentity.lookupFailed) blockers.push("failed_remote_lookup");
    else if (remoteIdentity.status === "ambiguous") blockers.push("ambiguous_remote_match");
    else if (remoteIdentity.status === "normalization_collision") blockers.push("normalization_collision");
    else if (remoteIdentity.verified !== true) blockers.push(remoteIdentity.reason || "remote_not_verified");
    if (remoteIdentity.merchantId && merchantId && String(remoteIdentity.merchantId) !== merchantId) {
      blockers.push("merchant_mismatch");
    }
    if (remoteDetail && String(remoteDetail.sku || "") !== String(local.sku || "")) {
      blockers.push("remote_sku_mismatch");
    }
    const remoteId = String(remoteIdentity.remoteProductId || remoteDetail?.id || "");
    const identities = await GiniProductIdentity.find({ merchantId }).select("brownstoreProductId giniProductId sku").lean();
    const byProduct = identities.find((row) => String(row.brownstoreProductId) === String(productId)) || null;
    const byRemote = remoteId ? identities.find((row) => String(row.giniProductId) === remoteId) || null : null;
    if (byProduct && remoteId && String(byProduct.giniProductId) !== remoteId) blockers.push("identity_owned_by_product");
    if (byRemote && String(byRemote.brownstoreProductId) !== String(productId)) blockers.push("identity_owned_by_remote");
    const localApprovedPrice = Number(local.pricing?.finalPrice);
    const localApprovedStock = Number(local.stock);
    const remotePrice = Number(remoteDetail?.price);
    const remoteStock = Number(remoteDetail?.quantity);
    const remoteVisibility = remoteDetail?.is_visible ?? remoteIdentity.visibility;
    const uniqueBlockers = [...new Set(blockers.filter(Boolean))];
    let result = "blocked";
    if (!uniqueBlockers.length && remoteIdentity.verified === true && remoteId) {
      result =
        Number(localApprovedPrice) === Number(remotePrice) && Number(localApprovedStock) === Number(remoteStock)
          ? "identity_and_snapshot"
          : "identity_only";
    }
    return buildScopedAdoptionEvidence({
      product: product || { _id: local.product.productId },
      context,
      merchantId,
      brownstoreProductId: String(local.product.productId),
      sku: String(local.sku || ""),
      sourceFingerprint: product ? sourceFingerprint(product) : "",
      localApprovedPrice,
      localApprovedStock,
      giniProductId: remoteId,
      remoteSku: String(remoteDetail?.sku || remoteIdentity.remoteSku || ""),
      remotePrice,
      remoteStock,
      remoteVisibility,
      result,
      blockers: uniqueBlockers,
    });
  }

  it("matches Phase 15H.2B V2 fingerprints for identical evidence and still rejects relevant drift", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "COMPAT-ONE", stock: 4 });
    pushRemote(product, { remoteId: 97101, price: 10, stock: 1 });
    await mapCollection();
    const legacy = await legacyPhase15h2bFingerprint(String(product._id));
    const current = await inspectGiniBaselineAdoption(String(product._id));
    assert.equal(current.fingerprint, legacy.fingerprint);
    assert.equal(current.scopedMappingStamp, legacy.scopedMappingStamp);
    assert.equal(current.scopedCommissionStamp, legacy.scopedCommissionStamp);
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 7, isActive: true });
    const drifted = await inspectGiniBaselineAdoption(String(product._id));
    assert.notEqual(drifted.fingerprint, current.fingerprint);
    assert.equal(writes.length, 0);
  });

  it("invalidates cached context for non-latest SKU, vendor, availability, deletion, and replacement changes", async () => {
    await connectMerchant();
    const target = await createSimpleProduct({ sku: "STAMP-TARGET", stock: 4, vendor: "vendor-a" });
    const clock = await createSimpleProduct({ sku: "STAMP-CLOCK", stock: 4, vendor: "vendor-z" });
    pushRemote(target, { remoteId: 97111, price: 10, stock: 1 });
    await mapCollection();
    const context = await loadPreviewContext("6249", { liveDuplicateGroups: true });
    const baseline = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    await keepLatestClock(clock);

    await updateNonLatest(target, { sku: "STAMP-TARGET-NEW", itemCode: "STAMP-TARGET-NEW" });
    const skuChanged = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    assert.notEqual(skuChanged.sourceFingerprint, baseline.sourceFingerprint);
    remoteProducts.find((row) => row.id === 97111).sku = "STAMP-TARGET-NEW";

    await updateNonLatest(target, { createdBy: { _id: "vendor-b", name: "vendor-b" } });
    const vendorChanged = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    assert.notEqual(vendorChanged.sourceFingerprint, skuChanged.sourceFingerprint);

    await updateNonLatest(target, { isActive: false });
    const unavailable = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    assert.equal(unavailable.result, "blocked");
    assert.equal((unavailable.blockers || []).includes("unavailable"), true);

    const sibling = await createSimpleProduct({ sku: "STAMP-TARGET-NEW", stock: 2, vendor: "vendor-c", ibsherId: "STAMP-SIB" });
    await keepLatestClock(clock);
    const grouped = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    assert.notEqual(grouped.scopedMappingStamp, unavailable.scopedMappingStamp);
    await Product.deleteOne({ _id: sibling._id });
    const deleted = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    assert.notEqual(deleted.scopedMappingStamp, grouped.scopedMappingStamp);

    const replacement = await createSimpleProduct({ sku: "STAMP-TARGET-NEW", stock: 2, vendor: "vendor-d", ibsherId: "STAMP-REP" });
    void replacement;
    const replaced = await inspectGiniBaselineAdoption(String(target._id), { previewContext: context });
    assert.notEqual(replaced.scopedMappingStamp, deleted.scopedMappingStamp);
    assert.equal(writes.length, 0);
  });

  it("detects identity changes during recovery inventory and blocks conflicting ownership", async () => {
    const fixture = await prepareInventoryFixture("PERF-ID", 3);
    getDelayMs = 40;
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await sleep(50);
    const extra = fixture.extras[2];
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(extra._id),
      giniProductId: "999001",
      sku: extra.itemCode,
    });
    await waitForGiniBulkBaselineAdoption();
    const inventoried = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(inventoried.json.job.status, "previewed", JSON.stringify(inventoried.json.job));
    const item = await GiniBulkBaselineAdoptionItem.findOne({
      jobId: inventoried.json.job.id,
      brownstoreProductId: String(extra._id),
    }).lean();
    assert.equal(["blocked", "manual_review"].includes(item.status), true, JSON.stringify(item));
    assert.equal((item.blockers || []).some((reason) => String(reason).includes("identity")), true);
    assert.equal(writes.length, 0);
  });

  it("revalidates concurrent inspections when mapping or commission changes", async () => {
    await connectMerchant();
    const first = await createSimpleProduct({ sku: "CONCUR-A", stock: 4 });
    const second = await createSimpleProduct({ sku: "CONCUR-B", stock: 4 });
    pushRemote(first, { remoteId: 97121, price: 10, stock: 1 });
    pushRemote(second, { remoteId: 97122, price: 10, stock: 1 });
    await mapCollection();
    const context = await loadPreviewContext("6249", { liveDuplicateGroups: true });
    getDelayMs = 30;
    const pending = Promise.all([
      inspectGiniBaselineAdoption(String(first._id), { previewContext: context }),
      inspectGiniBaselineAdoption(String(second._id), { previewContext: context }),
    ]);
    await sleep(10);
    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $inc: { revision: 1 }, $set: { status: "stale" } });
    const [left, right] = await pending;
    assert.equal(left.result, "blocked");
    assert.equal(right.result, "blocked");
    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "active" } });
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 4, isActive: true });
    const commissioned = await inspectGiniBaselineAdoption(String(first._id), { previewContext: context });
    await Commission.updateOne({ partner: "gini", scope: "all" }, { $set: { percentage: 11 } });
    const commissionChanged = await inspectGiniBaselineAdoption(String(first._id), { previewContext: context });
    assert.notEqual(commissionChanged.scopedCommissionStamp, commissioned.scopedCommissionStamp);
    assert.equal(writes.length, 0);
  });

  it("rechecks live ownership before persistence and keeps remote writes at zero", async () => {
    const fixture = await prepareInventoryFixture("PERF-OWN", 1);
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await waitForGiniBulkBaselineAdoption();
    const extra = fixture.extras[0];
    const remote = remoteProducts.find((row) => row.sku === extra.itemCode);
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: "other-owner",
      giniProductId: String(remote.id),
      sku: extra.itemCode,
    });
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    if (prepared.status === 200) {
      const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
      assert.notEqual(done.json.job.adoptedCount, 1);
    } else {
      assert.equal(prepared.status, 409);
    }
    const adopted = await GiniProductIdentity.findOne({ brownstoreProductId: String(extra._id) }).lean();
    assert.equal(adopted, null);
    assert.equal(writes.length, 0);
  });
});
