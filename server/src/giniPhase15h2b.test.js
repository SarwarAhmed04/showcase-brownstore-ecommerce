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
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import {
  setGiniBulkBaselineAdoptionSleep,
  waitForGiniBulkBaselineAdoption,
} from "./services/giniBulkBaselineAdoption.js";
import { inspectGiniBaselineAdoption } from "./services/giniBaselineAdoption.js";
import { resetPreviewContextCache } from "./services/giniFullSyncReadiness.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15h2b-secret";

const CLIENT_ID = "gini-phase15h2b-client-id";
const CLIENT_SECRET = "gini-phase15h2b-client-secret";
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
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (lookupMode === "failed") return mockResponse(500, { message: "lookup failed" });
      const sku = parsed.searchParams.get("sku") || "";
      const filtered = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, {
        data: filtered,
        meta: { current_page: 1, last_page: 1, total: filtered.length },
      });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      if (lookupMode === "failed") return mockResponse(500, { message: "lookup failed" });
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: [] } });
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

async function seedPilotProducts(prefix, count = 5) {
  const products = [];
  for (let index = 1; index <= count; index += 1) {
    const product = await createSimpleProduct({ sku: `${prefix}-${index}`, stock: 4 });
    pushRemote(product, { remoteId: 93000 + index, price: 10, stock: 1 });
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
  assert.equal(failed.json.job.adoptedCount, 0);
  assert.equal(failed.json.job.rejectedCount, products.length);
  products.forEach((product, index) => {
    remoteProducts.find((row) => row.sku === product.itemCode).price = originalPrices[index];
  });
  return failed.json.job;
}

describe("Gini Phase 15H.2B scoped adoption evidence and recovery", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15h2b"));
    const user = await User.create({
      email: "gini-phase15h2b@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15h2b-backup-${Date.now()}.bin`);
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
    lookupMode = "ok";
    setGiniBulkBaselineAdoptionSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    resetPreviewContextCache();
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

  it("keeps scoped evidence stable when an unrelated SKU group changes", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "SCOPE-KEEP", stock: 4 });
    pushRemote(product, { remoteId: 94001, price: 10, stock: 1 });
    await mapCollection();
    const first = await inspectGiniBaselineAdoption(String(product._id));
    assert.equal(first.evidenceVersion, 2);
    const unrelatedA = await createSimpleProduct({ sku: "SCOPE-UNRELATED", stock: 2, vendor: "vendor-b", ibsherId: "SCOPE-UNRELATED-A" });
    const unrelatedB = await createSimpleProduct({ sku: "SCOPE-UNRELATED", stock: 3, vendor: "vendor-c", ibsherId: "SCOPE-UNRELATED-B" });
    void unrelatedA;
    void unrelatedB;
    resetPreviewContextCache();
    const second = await inspectGiniBaselineAdoption(String(product._id));
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(second.scopedMappingStamp, first.scopedMappingStamp);
    assert.notEqual(second.mappingRevisionStamp, first.mappingRevisionStamp);
    assert.equal(writes.length, 0);
  });

  it("rejects relevant vendor, duplicate, collection, commission, remote, sku, and source drift", async () => {
    await connectMerchant();
    const target = await createSimpleProduct({ sku: "SCOPE-DUP", stock: 4, vendor: "vendor-a", ibsherId: "SCOPE-DUP-A" });
    const sibling = await createSimpleProduct({ sku: "SCOPE-DUP", stock: 4, vendor: "vendor-b", ibsherId: "SCOPE-DUP-B" });
    pushRemote(target, { remoteId: 94011, price: 10, stock: 1 });
    await mapCollection();
    await saveGiniVendorMapping({ groupKey: "scope-dup", productId: String(target._id) });
    resetPreviewContextCache();
    const baseline = await inspectGiniBaselineAdoption(String(target._id));

    await saveGiniVendorMapping({ groupKey: "scope-dup", productId: String(sibling._id) });
    resetPreviewContextCache();
    const vendorChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(vendorChanged.scopedMappingStamp, baseline.scopedMappingStamp);
    assert.notEqual(vendorChanged.fingerprint, baseline.fingerprint);

    await saveGiniVendorMapping({ groupKey: "scope-dup", productId: String(target._id) });
    const extra = await createSimpleProduct({ sku: "SCOPE-DUP", stock: 1, vendor: "vendor-d", ibsherId: "SCOPE-DUP-D" });
    void extra;
    resetPreviewContextCache();
    const ownershipChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(ownershipChanged.scopedMappingStamp, baseline.scopedMappingStamp);

    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $inc: { revision: 1 }, $set: { status: "stale" } });
    resetPreviewContextCache();
    const collectionChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(collectionChanged.fingerprint, baseline.fingerprint);

    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "active" } });
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 5, isActive: true });
    resetPreviewContextCache();
    const commissioned = await inspectGiniBaselineAdoption(String(target._id));
    await Commission.updateOne({ partner: "gini", scope: "all" }, { $set: { percentage: 9 } });
    resetPreviewContextCache();
    const commissionChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(commissionChanged.scopedCommissionStamp, commissioned.scopedCommissionStamp);
    assert.notEqual(commissionChanged.fingerprint, commissioned.fingerprint);

    const remote = remoteProducts.find((row) => row.sku === "SCOPE-DUP");
    remote.price = 44;
    resetPreviewContextCache();
    const priceChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(priceChanged.fingerprint, commissioned.fingerprint);
    remote.price = 10;
    remote.quantity = 8;
    const stockChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(stockChanged.remoteStock, commissioned.remoteStock);
    remote.quantity = 1;
    remote.is_visible = 0;
    const visibilityChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(visibilityChanged.fingerprint, commissioned.fingerprint);
    remote.is_visible = 1;

    await Product.updateOne({ _id: target._id }, { $set: { sku: "SCOPE-DUP-NEW", itemCode: "SCOPE-DUP-NEW" } });
    resetPreviewContextCache();
    const skuChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(skuChanged.sku, baseline.sku);
    await Product.updateOne({ _id: target._id }, { $set: { sku: "SCOPE-DUP", itemCode: "SCOPE-DUP", price: 120000 } });
    resetPreviewContextCache();
    const sourceChanged = await inspectGiniBaselineAdoption(String(target._id));
    assert.notEqual(sourceChanged.sourceFingerprint, baseline.sourceFingerprint);
    assert.equal(writes.length, 0);
  });

  it("rejects new blockers and lookup failures safely", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "SCOPE-BLOCK", stock: 4 });
    pushRemote(product, { remoteId: 94021, price: 10, stock: 1 });
    await mapCollection();
    await runChangedPreview();
    await startAdoptionPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "cleared" } });
    resetPreviewContextCache();
    const blocked = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(blocked.json.job.rejectedCount >= 1, true, JSON.stringify(blocked.json.job));
    const item = await GiniBulkBaselineAdoptionItem.findOne({ brownstoreProductId: String(product._id), status: "rejected" }).lean();
    assert.equal(Boolean(item.evidenceDrift?.changedFields?.length), true, JSON.stringify(item.evidenceDrift));
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);

    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "active" } });
    resetPreviewContextCache();
    await startAdoptionPreview();
    const again = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [String(product._id)], skus: [product.itemCode] },
    });
    lookupMode = "failed";
    const failedLookup = await confirmAndStart(again.json.job.scopeFingerprint);
    assert.equal(failedLookup.json.job.rejectedCount >= 1, true, JSON.stringify(failedLookup.json.job));
    assert.equal(writes.length, 0);
  });

  it("keeps unchanged scoped evidence deterministic", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "SCOPE-STABLE", stock: 4 });
    pushRemote(product, { remoteId: 94031, price: 10, stock: 1 });
    await mapCollection();
    const first = await inspectGiniBaselineAdoption(String(product._id));
    const second = await inspectGiniBaselineAdoption(String(product._id));
    assert.equal(first.fingerprint, second.fingerprint);
    assert.equal(first.scopedMappingStamp, second.scopedMappingStamp);
    assert.equal(first.scopedCommissionStamp, second.scopedCommissionStamp);
    assert.equal(writes.length, 0);
  });

  it("recovers a failed five-product pilot without changing the original job or unlocking bulk early", async () => {
    await connectMerchant();
    const products = await seedPilotProducts("RECOVER", 5);
    const extra = await createSimpleProduct({ sku: "RECOVER-BULK", stock: 4 });
    pushRemote(extra, { remoteId: 94099, price: 10, stock: 1 });
    await connectMerchant();
    const validated = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(products[0]._id) },
    });
    const matched = remoteProducts.find((row) => row.sku === products[0].itemCode);
    matched.price = validated.json.pricing.finalPrice;
    matched.quantity = validated.json.stock;
    const failed = await failOriginalPilot(products);
    const original = await GiniBulkBaselineAdoption.findById(failed.id).lean();
    const originalItems = await GiniBulkBaselineAdoptionItem.find({ jobId: String(original._id) }).lean();
    const originalFingerprint = original.scopeFingerprint;
    const originalAudit = (original.audit || []).length;
    const originalRejected = originalItems.filter((row) => row.status === "rejected").map((row) => row.fingerprint);

    const missingConfirm = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        sourceJobId: failed.id,
        productIds: products.map((row) => String(row._id)),
        skus: products.map((row) => row.itemCode),
      },
    });
    assert.equal(missingConfirm.status, 400);

    const recovery = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        confirm: true,
        sourceJobId: failed.id,
        productIds: products.map((row) => String(row._id)),
        skus: products.map((row) => row.itemCode),
      },
    });
    assert.equal(recovery.status, 200, JSON.stringify(recovery.json));
    await waitForGiniBulkBaselineAdoption();
    const recovered = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(recovered.json.job.status, "previewed", JSON.stringify(recovered.json.job));
    assert.equal(recovered.json.job.sourceAdoptionJobId, failed.id);
    assert.equal(recovered.json.job.evidenceVersion, 2);
    assert.notEqual(recovered.json.job.id, failed.id);

    const preserved = await GiniBulkBaselineAdoption.findById(failed.id).lean();
    assert.equal(preserved.status, "completed_with_issues");
    assert.equal(preserved.rejectedCount, 5);
    assert.equal(preserved.scopeFingerprint, originalFingerprint);
    assert.equal((preserved.audit || []).length, originalAudit);
    const preservedItems = await GiniBulkBaselineAdoptionItem.find({ jobId: String(original._id), status: "rejected" }).lean();
    assert.deepEqual(
      preservedItems.map((row) => row.fingerprint).sort(),
      originalRejected.sort()
    );

    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: {
        productIds: products.map((row) => String(row._id)),
        skus: products.map((row) => row.itemCode),
      },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    assert.notEqual(prepared.json.job.scopeFingerprint, originalFingerprint);
    const oldApproval = await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { ...ADOPT_ACKS, scopeFingerprint: originalFingerprint },
    });
    assert.equal(oldApproval.status, 409);
    assert.equal(oldApproval.json.code, "adoption_scope_changed");

    const earlyBulk = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(earlyBulk.status, 409);

    const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(done.json.job.status, "completed", JSON.stringify(done.json.job));
    assert.equal(done.json.job.adoptedCount, 5);
    assert.equal(done.json.job.rejectedCount, 0);
    assert.equal(done.json.job.remoteWrites, 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({ brownstoreProductId: String(products[0]._id) }), 1);
    assert.equal(await GiniSyncSnapshot.countDocuments({}), 1);
    assert.equal(writes.length, 0);

    const stillOriginal = await GiniBulkBaselineAdoption.findById(failed.id).lean();
    assert.equal(stillOriginal.status, "completed_with_issues");
    assert.equal(stillOriginal.adoptedCount, 0);

    const bulkBeforeInventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(bulkBeforeInventory.status, 409);
    assert.equal(bulkBeforeInventory.json.code, "recovery_inventory_required");

    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await waitForGiniBulkBaselineAdoption();
    const inventoried = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(inventoried.json.job.status, "previewed", JSON.stringify(inventoried.json.job));
    assert.equal(inventoried.json.job.phase, "recovery_inventory");
    const bulkPrepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(bulkPrepared.status, 200, JSON.stringify(bulkPrepared.json));
    assert.equal(bulkPrepared.json.job.approvalScope.pairs.some((pair) => pair.sku === "RECOVER-BULK"), true);
    for (const product of products) {
      assert.equal(bulkPrepared.json.job.approvalScope.pairs.some((pair) => pair.sku === product.itemCode), false);
    }
    const preservedAfter = await GiniBulkBaselineAdoptionItem.find({ jobId: String(original._id) }).lean();
    assert.equal(preservedAfter.length, originalItems.length);
    assert.deepEqual(
      preservedAfter.map((row) => `${row.brownstoreProductId}:${row.status}:${row.fingerprint}`).sort(),
      originalItems.map((row) => `${row.brownstoreProductId}:${row.status}:${row.fingerprint}`).sort()
    );
    assert.equal(writes.length, 0);
  });

  it("rejects recovery requests for eligible items and items outside the failed pilot scope", async () => {
    await connectMerchant();
    const products = await seedPilotProducts("RECOVER-SCOPE", 5);
    const extra = await createSimpleProduct({ sku: "RECOVER-SCOPE-EXTRA", stock: 4 });
    pushRemote(extra, { remoteId: 94110, price: 10, stock: 1 });
    const failed = await failOriginalPilot(products);
    const eligibleRejected = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        confirm: true,
        sourceJobId: failed.id,
        productIds: [String(extra._id)],
        skus: [extra.itemCode],
      },
    });
    assert.equal(eligibleRejected.status, 409);
    assert.equal(eligibleRejected.json.code, "recovery_candidate_outside_scope");
    await GiniBulkBaselineAdoptionItem.updateOne(
      { jobId: failed.id, brownstoreProductId: String(products[0]._id) },
      { $set: { status: "eligible" } }
    );
    const eligibleInScope = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        confirm: true,
        sourceJobId: failed.id,
        productIds: [String(products[0]._id)],
        skus: [products[0].itemCode],
      },
    });
    assert.equal(eligibleInScope.status, 409);
    assert.equal(eligibleInScope.json.code, "recovery_candidate_not_rejected");
    await GiniBulkBaselineAdoptionItem.updateOne(
      { jobId: failed.id, brownstoreProductId: String(extra._id) },
      { $set: { status: "rejected" } }
    );
    const outsideRejected = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        confirm: true,
        sourceJobId: failed.id,
        productIds: [String(extra._id)],
        skus: [extra.itemCode],
      },
    });
    assert.equal(outsideRejected.status, 409);
    assert.equal(outsideRejected.json.code, "recovery_candidate_outside_scope");
    const original = await GiniBulkBaselineAdoption.findById(failed.id).lean();
    assert.equal(original.status, "completed_with_issues");
    assert.equal(writes.length, 0);
  });

  it("excludes already adopted identity-only and snapshot products and does not skip identity conflicts", async () => {
    await connectMerchant();
    const products = await seedPilotProducts("RECOVER-DEDUP", 5);
    const extra = await createSimpleProduct({ sku: "RECOVER-DEDUP-BULK", stock: 4 });
    pushRemote(extra, { remoteId: 94120, price: 10, stock: 1 });
    const validated = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(products[0]._id) },
    });
    const matched = remoteProducts.find((row) => row.sku === products[0].itemCode);
    matched.price = validated.json.pricing.finalPrice;
    matched.quantity = validated.json.stock;
    const failed = await failOriginalPilot(products);
    const recovery = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        confirm: true,
        sourceJobId: failed.id,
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
    const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(done.json.job.adoptedCount, 5, JSON.stringify(done.json.job));
    assert.equal(await GiniBaselineAdoption.countDocuments({ brownstoreProductId: String(products[0]._id), result: "identity_and_snapshot", status: "adopted" }), 1);
    assert.equal(await GiniBaselineAdoption.countDocuments({ brownstoreProductId: String(products[1]._id), result: "identity_only", status: "adopted" }), 1);

    await GiniBaselineAdoption.create({
      merchantId: "6249",
      brownstoreProductId: String(extra._id),
      sku: extra.itemCode,
      giniProductId: "94120",
      remoteSku: extra.itemCode,
      remotePrice: 10,
      remoteStock: 1,
      remoteVisibility: 1,
      result: "identity_only",
      status: "adopted",
      fingerprint: "other-job-adoption",
      verifiedAt: new Date(),
      adoptedAt: new Date(),
    });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(extra._id),
      giniProductId: "94120",
      sku: extra.itemCode,
    });

    await GiniBulkBaselineAdoptionItem.updateMany(
      { jobId: failed.id, brownstoreProductId: { $in: products.map((row) => String(row._id)) } },
      { $set: { status: "eligible" } }
    );
    const inventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(inventory.status, 200, JSON.stringify(inventory.json));
    await waitForGiniBulkBaselineAdoption();
    const inventoried = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    const inventoryItems = await GiniBulkBaselineAdoptionItem.find({ jobId: inventoried.json.job.id }).lean();
    for (const product of products) {
      const row = inventoryItems.find((item) => item.sku === product.itemCode);
      assert.equal(row?.status, "already_owned", JSON.stringify(row));
    }
    const extraRow = inventoryItems.find((item) => item.sku === extra.itemCode);
    assert.equal(extraRow?.status, "already_owned", JSON.stringify(extraRow));
    const sourceAfter = await GiniBulkBaselineAdoptionItem.find({ jobId: failed.id, brownstoreProductId: String(products[0]._id) }).lean();
    assert.equal(sourceAfter[0].status, "eligible");

    await GiniProductIdentity.updateOne(
      { merchantId: "6249", brownstoreProductId: String(extra._id) },
      { $set: { giniProductId: "99991" } }
    );
    const conflictInventory = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      body: { confirm: true },
    });
    assert.equal(conflictInventory.status, 200, JSON.stringify(conflictInventory.json));
    await waitForGiniBulkBaselineAdoption();
    const conflictJob = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    const conflictItem = await GiniBulkBaselineAdoptionItem.findOne({
      jobId: conflictJob.json.job.id,
      brownstoreProductId: String(extra._id),
    }).lean();
    assert.equal(conflictItem.status, "manual_review", JSON.stringify(conflictItem));
    assert.equal(conflictItem.rejectionReason, "adopted_identity_mismatch");
    await GiniBulkBaselineAdoptionItem.updateOne(
      { _id: conflictItem._id },
      { $set: { status: "eligible" } }
    );
    const conflictBulk = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(conflictBulk.status, 409);
    assert.equal(conflictBulk.json.code, "recovery_identity_conflict");
    const original = await GiniBulkBaselineAdoption.findById(failed.id).lean();
    assert.equal(original.status, "completed_with_issues");
    assert.equal(writes.length, 0);
  });

  it("does not unlock bulk after a failed recovery pilot and does not adopt while the gate is disabled", async () => {
    await connectMerchant();
    const products = await seedPilotProducts("RECOVER-FAIL", 5);
    const failed = await failOriginalPilot(products);
    const recovery = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        confirm: true,
        sourceJobId: failed.id,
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
    for (const product of products) {
      remoteProducts.find((row) => row.sku === product.itemCode).price = 55;
    }
    const recoveryFailed = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(recoveryFailed.json.job.status, "completed_with_issues", JSON.stringify(recoveryFailed.json.job));
    const bulkBlocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(bulkBlocked.status, 409);
    assert.equal(bulkBlocked.json.code, "adoption_pilot_required");

    for (const product of products) {
      remoteProducts.find((row) => row.sku === product.itemCode).price = 10;
    }
    const second = await call("POST", "/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      body: {
        confirm: true,
        sourceJobId: failed.id,
        productIds: products.map((row) => String(row._id)),
        skus: products.map((row) => row.itemCode),
      },
    });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    await waitForGiniBulkBaselineAdoption();
    const preparedAgain = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: {
        productIds: products.map((row) => String(row._id)),
        skus: products.map((row) => row.itemCode),
      },
    });
    await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { ...ADOPT_ACKS, scopeFingerprint: preparedAgain.json.job.scopeFingerprint },
    });
    await recordBackup();
    const previousEnv = process.env.NODE_ENV;
    const previousFlag = process.env.GINI_BASELINE_ADOPTION_ENABLED;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
      const blocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.json.code, "baseline_adoption_not_authorized");
    } finally {
      process.env.NODE_ENV = previousEnv;
      if (previousFlag == null) delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
      else process.env.GINI_BASELINE_ADOPTION_ENABLED = previousFlag;
    }
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    assert.equal(writes.length, 0);
  });

  it("exposes the manual recovery workflow in the adoption panel", () => {
    const panel = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniBulkBaselineAdoption.jsx", import.meta.url), "utf8");
    assert.match(panel, /startGiniBulkBaselineAdoptionRecoveryPreview/);
    assert.match(panel, /startGiniBulkBaselineAdoptionRecoveryInventory/);
    assert.match(panel, /giniBulkAdoptionRecoverySelectionHint/);
    assert.match(panel, /failedPilotScope/);
    assert.match(panel, /confirm: true/);
    assert.doesNotMatch(panel, /startGiniBulkBaselineAdoption\(\{ jobId: live.id \}\)/);
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of ["giniBulkAdoptionRecoveryPreview", "giniBulkAdoptionRecoveryInventory", "giniBulkAdoptionRecoveryHint", "giniBulkAdoptionRecoverySelectionHint"]) {
        assert.equal(typeof translations[lang][key], "string");
      }
    }
  });
});
