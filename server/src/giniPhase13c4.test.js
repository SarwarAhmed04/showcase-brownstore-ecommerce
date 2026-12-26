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
import { GiniConnection } from "./models/GiniConnection.js";
import { GiniCollectionMapping } from "./models/GiniCollectionMapping.js";
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { GiniRemoteCatalogSnapshot } from "./models/GiniRemoteCatalogSnapshot.js";
import { GiniRemoteCatalogProduct } from "./models/GiniRemoteCatalogProduct.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncJob } from "./models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "./models/GiniFullSyncItem.js";
import { GiniFullSyncConfirmation } from "./models/GiniFullSyncConfirmation.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniBackupEvidence } from "./models/GiniBackupEvidence.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { setGiniChangedPreviewSleep, waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { setGiniCatalogSnapshotSleep } from "./services/giniRemoteCatalogSnapshot.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase13c4-secret";

const CLIENT_ID = "gini-phase13c4-client-id";
const CLIENT_SECRET = "gini-phase13c4-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
let backupFile = "";
let remoteProducts = [];
let writes = [];
let skuLookups = [];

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

async function call(method, urlPath, { body } = {}) {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json };
}

function mockResponse(status, body = {}, headers = {}) {
  const text = JSON.stringify(body);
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
    if (parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const page = Number(parsed.searchParams.get("page") || 1);
      const perPage = Number(parsed.searchParams.get("per_page") || 100);
      if (sku) {
        skuLookups.push(sku);
        const data = remoteProducts.filter((row) => row.sku === sku);
        return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
      }
      const start = (page - 1) * perPage;
      const data = remoteProducts.slice(start, start + perPage);
      const lastPage = Math.max(1, Math.ceil(remoteProducts.length / perPage) || 1);
      return mockResponse(200, {
        data,
        meta: { current_page: page, last_page: remoteProducts.length ? lastPage : 1, per_page: perPage, total: remoteProducts.length },
      });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: found.variants || [] } });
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
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function createSimple(sku, extras = {}) {
  return Product.create({
    ibsherId: sku,
    itemCode: sku,
    name: { en: sku },
    description: { en: "Local description" },
    price: extras.price ?? 100000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Power Banks" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: [
      {
        _id: `${sku}-var`,
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
        sizes: [{ _id: `${sku}-size`, size: "small", stockQuantity: extras.stock ?? 4 }],
      },
    ],
  });
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function runPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniChangedPreviewWorker();
  return call("GET", "/api/admin/platforms/gini/changed-sync");
}

before(async () => {
  memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri("brownstore"));
  server = await listen(app());
  const user = await User.create({
    email: "admin@brownstore.test",
    passwordHash: "unused",
    role: "admin",
    isPrimary: true,
  });
  token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
  backupFile = path.join(os.tmpdir(), `gini-phase13c4-backup-${Date.now()}.bin`);
  fs.writeFileSync(backupFile, "verified-brownstore-backup");
  setGiniChangedPreviewSleep(async () => {});
  setGiniCatalogSnapshotSleep(async () => {});
});

after(async () => {
  await mongoose.disconnect();
  if (memory) await memory.stop();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (backupFile && fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
});

beforeEach(async () => {
  remoteProducts = [];
  writes = [];
  skuLookups = [];
  await Promise.all([
    Product.deleteMany({}),
    Partner.deleteMany({}),
    GiniConnection.deleteMany({}),
    GiniCollectionMapping.deleteMany({}),
    GiniCategorySnapshot.deleteMany({}),
    GiniRemoteCatalogSnapshot.deleteMany({}),
    GiniRemoteCatalogProduct.deleteMany({}),
    GiniFullSyncPreviewJob.deleteMany({}),
    GiniFullSyncPreviewResult.deleteMany({}),
    GiniFullSyncJob.deleteMany({}),
    GiniFullSyncItem.deleteMany({}),
    GiniFullSyncConfirmation.deleteMany({}),
    GiniFullSyncConfig.deleteMany({}),
    GiniBackupEvidence.deleteMany({}),
    GiniProductIdentity.deleteMany({}),
    GiniSyncSnapshot.deleteMany({}),
  ]);
  await Partner.create({ slug: "gini", name: "Gini", isActive: true });
});

describe("Phase 13C.4 completed preview campaign scoping", () => {
  it("starts a new execution campaign for a newly completed preview and ignores old counters", async () => {
    await connectMerchant();
    await recordBackup();
    const products = [];
    for (let index = 1; index <= 6; index += 1) {
      products.push(await createSimple(`NEW-${index}`, { stock: index }));
    }
    await mapCollection();
    remoteProducts = [];
    const firstPreview = await runPreview();
    assert.equal(firstPreview.json.preview.status, "completed");
    const oldPreviewId = firstPreview.json.preview.id;

    const oldJobA = await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: oldPreviewId,
      source: "changed",
      status: "completed",
      selectedCount: 5,
      verifiedSuccessCount: 5,
      batchLimit: 5,
      frozenConcurrency: 1,
    });
    const oldJobB = await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: oldPreviewId,
      source: "changed",
      status: "completed",
      selectedCount: 5,
      verifiedSuccessCount: 5,
      batchLimit: 5,
      frozenConcurrency: 1,
    });
    await GiniFullSyncItem.insertMany(
      products.slice(0, 5).map((product, index) => ({
        merchantId: "6249",
        jobId: String(index < 3 ? oldJobA._id : oldJobB._id),
        previewJobId: oldPreviewId,
        brownstoreProductId: String(product._id),
        sku: product.itemCode,
        requestedAction: "READY_TO_CREATE_SIMPLE",
        status: "verified_success",
      }))
    );
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: "historical-product",
      giniProductId: "9001",
      sku: "HIST-1",
    });
    await GiniSyncSnapshot.create({
      merchantId: "6249",
      brownstoreProductId: String(products[0]._id),
      sku: "NEW-1",
      productType: "simple",
      outboundFingerprint: "keep-history",
      status: "verified",
      verifiedAt: new Date(),
    });

    const secondPreview = await runPreview();
    assert.equal(secondPreview.json.preview.status, "completed");
    assert.notEqual(secondPreview.json.preview.id, oldPreviewId);
    assert.equal(secondPreview.json.job.status, "idle");
    assert.equal(secondPreview.json.batchProgress.verifiedCount, 0);
    assert.equal(secondPreview.json.batchProgress.completedBatches, 0);
    assert.equal(secondPreview.json.batchProgress.remainingEligible > 0, true);
    assert.equal(secondPreview.json.batchProgress.canStartNextBatch, false);
    assert.equal(secondPreview.json.summary, null);

    const next = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare-next", { body: {} });
    assert.equal(next.status, 409);
    assert.equal(next.json.code, "next_batch_unavailable");
    assert.equal(writes.length, 0);

    skuLookups = [];
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.json.job.previewJobId, secondPreview.json.preview.id);
    assert.equal(skuLookups.length > 0, true);
    assert.equal(writes.length, 0);

    const storedJob = await GiniFullSyncJob.findById(prepared.json.job.id).lean();
    assert.equal(String(storedJob.previewJobId), secondPreview.json.preview.id);
    assert.equal(await GiniFullSyncJob.countDocuments({ previewJobId: oldPreviewId }), 2);
    assert.equal(await GiniProductIdentity.countDocuments({ sku: "HIST-1" }), 1);
    assert.equal(await GiniSyncSnapshot.countDocuments({ outboundFingerprint: "keep-history" }), 1);
    const ready = await GiniFullSyncPreviewResult.findOne({
      jobId: secondPreview.json.preview.id,
      proposedAction: { $regex: "^READY_TO_" },
    }).lean();
    assert.equal(ready.provisional, true);
    assert.equal(["catalog_snapshot", "complete_snapshot_absence"].includes(ready.verificationBasis), true);
  });

  it("does not restore or confirm a confirmation that belongs to a previous preview", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimple("SCOPE-1", { stock: 2 });
    await mapCollection();
    const firstPreview = await runPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    const secondPreview = await runPreview();
    assert.notEqual(secondPreview.json.preview.id, firstPreview.json.preview.id);
    const restored = await call("POST", "/api/admin/platforms/gini/changed-sync/restore", { body: {} });
    assert.equal(restored.status, 409);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: prepared.json.job.id,
        confirmationToken: prepared.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 409);
    assert.equal(writes.length, 0);
    const oldJob = await GiniFullSyncJob.findById(prepared.json.job.id).lean();
    assert.equal(oldJob.status, "awaiting_confirmation");
  });
});
