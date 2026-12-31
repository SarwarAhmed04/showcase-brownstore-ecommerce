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
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { GiniChangedSyncCampaign } from "./models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "./models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "./models/GiniChangedSyncCampaignSku.js";
import { GiniChangedSyncCampaignConfirmation } from "./models/GiniChangedSyncCampaignConfirmation.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { setGiniFullSyncSleep, waitForGiniFullSyncWorker, markInterruptedGiniFullSyncs } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation, markInterruptedGiniChangedSyncCampaigns } from "./services/giniChangedSyncCampaign.js";
import {
  getGiniChangedCampaignExecutionStats,
  setGiniChangedCampaignExecutionGate,
  startGiniChangedSyncCampaignExecution,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase14c-secret";

const CLIENT_ID = "gini-phase14c-client-id";
const CLIENT_SECRET = "gini-phase14c-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let nextRemoteId = 9000;
let createCount = 0;
let writeMode = "ok";
let backupFile = "";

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
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] }]);
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variantList = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variantList) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(variantList[1]));
      return mockResponse(200, { data: found?.variants || [], meta: { current_page: 1, last_page: 1, total: (found?.variants || []).length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: found.variants || [] } });
    }
    if (method !== "GET" && writeMode === "rate_limited") {
      return mockResponse(429, { message: "rate limited" }, { "retry-after": "1" });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      createCount += 1;
      if (writeMode === "uncertain" && createCount === 1) {
        return mockResponse(500, { message: "uncertain create" });
      }
      const form = options.body;
      const created = {
        id: nextRemoteId++,
        name: form?.get?.("name") || "Created",
        sku: form?.get?.("sku") || "NEW",
        description: form?.get?.("description") || "Local description",
        price: Number(form?.get?.("price") || 100000),
        quantity: Number(form?.get?.("quantity") || 0),
        security_stock: Number(form?.get?.("security_stock") || 1),
        category_id: Number(form?.get?.("category_id") || 3),
        subcategory_id: Number(form?.get?.("subcategory_id") || 12),
        is_visible: 0,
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

function variant({ id, color, stock = 4 }) {
  return {
    _id: id,
    color,
    images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
    sizes: [{ _id: `${id}-size`, size: "small", stockQuantity: stock }],
  };
}

async function createProduct({ ibsherId, extras = {} }) {
  return Product.create({
    ibsherId,
    itemCode: extras.itemCode || ibsherId,
    name: { en: extras.name || ibsherId },
    description: { en: extras.description || "Local description" },
    price: extras.price ?? 100000,
    isActive: extras.isActive !== false,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: extras.variants || [variant({ id: `${ibsherId}-var`, color: { en: "Black" }, stock: extras.stock ?? 4 })],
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

async function seedOwnedRemote(product, remote) {
  await GiniProductIdentity.create({
    merchantId: "6249",
    brownstoreProductId: String(product._id),
    giniProductId: String(remote.id),
    sku: product.itemCode,
  });
  await GiniSyncSnapshot.create({
    merchantId: "6249",
    brownstoreProductId: String(product._id),
    sku: product.itemCode,
    giniProductId: String(remote.id),
    productType: "simple",
    outboundFingerprint: "old",
    status: "verified",
    verifiedAt: new Date(),
  });
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function authorizeBulkCatalog() {
  await authorizeCatalogBulkWithMixedCanary({
    call,
    createNew: (sku) => createProduct({ ibsherId: sku, extras: { stock: 2 } }),
    createUpdate: (sku) => createProduct({ ibsherId: sku, extras: { stock: 4, price: 100000 } }),
    seedUpdate: async (product, remoteId) => {
      const remote = {
        id: remoteId,
        sku: product.itemCode,
        name: product.itemCode,
        description: "Local description",
        price: 10,
        quantity: 1,
        is_visible: 1,
        variants: [],
      };
      remoteProducts.push(remote);
      await seedOwnedRemote(product, remote);
    },
    mapCollection,
    runChangedPreview,
    waitForPreparation: waitForGiniChangedCampaignPreparation,
    waitForExecution: waitForGiniChangedCampaignExecution,
    waitForFullSync: waitForGiniFullSyncWorker,
  });
  createCount = 0;
  writes.length = 0;
}

async function prepareAndConfirmCampaign() {
  await authorizeBulkCatalog();
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
  assert.equal(prepared.status, 202);
  await waitForGiniChangedCampaignPreparation();
  const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  assert.equal(status.json.campaign.status, "prepared");
  const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: status.json.campaign.id },
  });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.executionStarted, false);
  return confirmed.json.campaign;
}

async function startAndWait(campaignId) {
  const started = await startGiniChangedSyncCampaignExecution({ campaignId }, { id: "admin", email: "admin@test" });
  await waitForGiniChangedCampaignExecution();
  await waitForGiniFullSyncWorker();
  const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  return { started, status };
}

describe("Gini Phase 14C controlled campaign execution", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase14c"));
    const user = await User.create({
      email: "gini-phase14c@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase14c-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
  });

  after(async () => {
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniImageIntegrityFetch(null);
    setGiniFullSyncSleep(null);
    setGiniRetrySleep(null);
    setGiniChangedCampaignExecutionGate(null);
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
    nextRemoteId = 9000;
    createCount = 0;
    writeMode = "ok";
    setGiniChangedCampaignExecutionGate(null);
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    setGiniFetch(null);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    await waitForGiniChangedPreviewWorker();
    await waitForGiniChangedCampaignPreparation();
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
      GiniSyncSnapshot.deleteMany({}),
      GiniChangedSyncCampaign.deleteMany({}),
      GiniChangedSyncCampaignItem.deleteMany({}),
      GiniChangedSyncCampaignSku.deleteMany({}),
      GiniChangedSyncCampaignConfirmation.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("executes more than 10 mixed items in consecutive batches after one confirmation", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 8; index += 1) {
      await createProduct({ ibsherId: `NEW-${index}`, extras: { stock: index === 1 ? 0 : 4 } });
    }
    for (let index = 1; index <= 4; index += 1) {
      const product = await createProduct({ ibsherId: `UPD-${index}`, extras: { stock: 5, price: 100000 } });
      const remote = {
        id: 7000 + index,
        sku: `UPD-${index}`,
        name: `UPD-${index}`,
        description: "Local description",
        price: 90000,
        quantity: 2,
        is_visible: 1,
        variants: [],
      };
      remoteProducts.push(remote);
      await seedOwnedRemote(product, remote);
    }
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    assert.equal(campaign.approvedCount, 12);
    writes.length = 0;
    const { status } = await startAndWait(campaign.id);
    const stats = getGiniChangedCampaignExecutionStats();
    assert.equal(status.json.campaign.status === "completed" || status.json.campaign.status === "completed_with_issues", true);
    assert.equal(stats.batchesStarted, 2);
    assert.equal(stats.maxBatchSize <= 10, true);
    assert.equal(stats.maxItemsLoaded <= 10, true);
    assert.equal(stats.concurrency, 1);
    assert.equal(status.json.campaign.frozenConcurrency, 1);
    assert.equal(status.json.campaign.verifiedCount + status.json.campaign.skippedCount, 12);
    const jobs = await GiniFullSyncJob.find({ campaignId: campaign.id }).lean();
    assert.equal(jobs.length, 2);
    assert.equal(jobs.every((job) => job.selectedCount <= 10 && job.frozenConcurrency === 1 && job.source === "changed_campaign"), true);
    const created = remoteProducts.find((row) => row.sku === "NEW-1");
    assert.equal(created.is_visible, 0);
    assert.equal(created.quantity, 0);
    const updated = remoteProducts.find((row) => row.sku === "UPD-1");
    assert.equal(updated.is_visible, 1);
    assert.equal(updated.id, 7001);
    const identities = await GiniProductIdentity.countDocuments({ merchantId: "6249" });
    const snapshots = await GiniSyncSnapshot.countDocuments({ merchantId: "6249", status: "verified" });
    assert.equal(identities >= 8, true);
    assert.equal(snapshots >= 8, true);
    const unauthStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      auth: false,
      body: { campaignId: campaign.id },
    });
    assert.equal(unauthStart.status, 401);
  });

  it("rejects duplicate confirmation, duplicate start, and a second worker", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "ONCE-1", extras: { stock: 3 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    const duplicateConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: campaign.id },
    });
    assert.equal(duplicateConfirm.status, 409);
    await startAndWait(campaign.id);
    await assert.rejects(
      () => startGiniChangedSyncCampaignExecution({ campaignId: campaign.id }, { id: "admin" }),
      (err) => err.code === "not_confirmed" || err.code === "consumed_confirmation"
    );
  });

  it("excludes previously verified items and skips already matching remote products", async () => {
    await connectMerchant();
    await recordBackup();
    const skipMatch = await createProduct({ ibsherId: "SKIP-MATCH", extras: { stock: 4, price: 100000 } });
    await createProduct({ ibsherId: "KEEP-NEW", extras: { stock: 3 } });
    remoteProducts = [
      { id: 8101, sku: "SKIP-MATCH", name: "SKIP-MATCH", description: "Local description", price: 80000, quantity: 1, is_visible: 0, variants: [] },
    ];
    await seedOwnedRemote(skipMatch, remoteProducts[0]);
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    remoteProducts[0].price = 100000;
    remoteProducts[0].quantity = 4;
    writes.length = 0;
    const { status } = await startAndWait(campaign.id);
    const skipped = await GiniChangedSyncCampaignItem.findOne({ campaignId: campaign.id, sku: "SKIP-MATCH" }).lean();
    assert.equal(skipped.status, "skipped");
    assert.equal(writes.some((row) => row.method === "PATCH"), false);
    assert.equal(status.json.campaign.skippedCount >= 1, true);
  });

  it("does not write unapproved price, stock, mapping, commission, SKU or identity changes", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "DRIFT-1", extras: { stock: 4, price: 100000 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    await Product.updateOne({ _id: product._id }, { $set: { price: 125000 } });
    writes.length = 0;
    const priceRun = await startAndWait(campaign.id);
    assert.equal(writes.length, 0);
    assert.equal(priceRun.status.json.campaign.requiresRevalidationCount >= 1, true);

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await Product.updateOne({ _id: product._id }, { $set: { price: 100000 } });
    await runChangedPreview();
    const mapped = await prepareAndConfirmCampaign();
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    await assert.rejects(
      () => startGiniChangedSyncCampaignExecution({ campaignId: mapped.id }, { id: "admin" }),
      (err) => err.code === "stale_preview"
    );

    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: -1 } });
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 7, isActive: true });
    await assert.rejects(
      () => startGiniChangedSyncCampaignExecution({ campaignId: mapped.id }, { id: "admin" }),
      (err) => err.code === "stale_preview"
    );
  });

  it("pauses on rate limits and stops uncertain writes without continuing the campaign", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "RATE-1", extras: { stock: 2 } });
    await createProduct({ ibsherId: "RATE-2", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    writeMode = "rate_limited";
    writes.length = 0;
    const paused = await startAndWait(campaign.id);
    assert.equal(["paused", "interrupted", "reconciliation_required"].includes(paused.status.json.campaign.status), true);
    const unfinished = await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: campaign.id,
      status: { $in: ["pending", "processing", "failed", "reconciliation_required"] },
    });
    assert.equal(unfinished >= 1, true);
    assert.equal(paused.status.json.campaign.verifiedCount < 2, true);

    writeMode = "ok";
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await runChangedPreview();
    const uncertainCampaign = await prepareAndConfirmCampaign();
    writeMode = "uncertain";
    const stopped = await startAndWait(uncertainCampaign.id);
    assert.equal(["interrupted", "reconciliation_required", "completed_with_issues", "failed"].includes(stopped.status.json.campaign.status), true);
    const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: uncertainCampaign.id,
      status: { $in: ["reconciliation_required", "failed"] },
    });
    assert.equal(uncertain >= 1, true);
  });

  it("does not auto-execute after restart and keeps merchant isolation plus accurate counters", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "ISO-1", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    await GiniChangedSyncCampaign.updateOne({ _id: campaign.id }, { $set: { status: "running", startedAt: new Date() } });
    await GiniChangedSyncCampaignItem.updateMany({ campaignId: campaign.id }, { $set: { status: "processing" } });
    writes.length = 0;
    await markInterruptedGiniFullSyncs();
    await markInterruptedGiniChangedSyncCampaigns();
    const interrupted = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["interrupted", "reconciliation_required"].includes(interrupted.json.campaign.status), true);
    assert.equal(writes.length, 0);
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId: campaign.id }).lean();
    assert.equal(item.status, "reconciliation_required");

    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: "9999" } });
    await assert.rejects(
      () => startGiniChangedSyncCampaignExecution({ campaignId: campaign.id }, { id: "admin" }),
      (err) => err.code === "missing_campaign" || err.status === 404
    );
  });
});
