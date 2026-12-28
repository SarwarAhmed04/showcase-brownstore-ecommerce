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
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { GiniBaselineAdoption } from "./models/GiniBaselineAdoption.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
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
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation } from "./services/giniChangedSyncCampaign.js";
import { waitForGiniChangedCampaignExecution } from "./services/giniChangedSyncCampaignExecution.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";
import {
  prepareCampaignBlockedMessage,
  prepareCampaignBlockedReason,
} from "../../client/src/lib/giniChangedSyncDisplay.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15g1-secret";

const CLIENT_ID = "gini-phase15g1-client-id";
const CLIENT_SECRET = "gini-phase15g1-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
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

async function createSimpleProduct({ sku, price = 100000, stock = 4, collectionId = "col-1", collectionName = "Headphones" }) {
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
    collectionName: { _id: collectionId, name: { en: collectionName } },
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

async function previewStatus() {
  return call("GET", "/api/admin/platforms/gini/changed-sync/preview");
}

async function listProducts(query = "") {
  return call("GET", `/api/admin/platforms/gini/changed-sync/products?limit=50${query}`);
}

function productBySku(listed, sku) {
  return (listed.json.products || []).find((row) => row.sku === sku);
}

async function prepareCreatePilot(product) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: {
      mode: "create_pilot",
      productIds: [String(product._id)],
      skus: [product.itemCode],
      acknowledgeCreatePilot: true,
    },
  });
}

describe("Gini Phase 15G.1 stale preview classification", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15g1"));
    const user = await User.create({
      email: "gini-phase15g1@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15g1-backup-${Date.now()}.bin`);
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
      GiniFullSyncPreviewResult.deleteMany({}),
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

  it("keeps a completed preview fresh when an unmapped product is listed", async () => {
    await connectMerchant();
    await createSimpleProduct({ sku: "UNMAPPED-ONLY", collectionId: "col-unmapped", collectionName: "Unmapped" });
    await runChangedPreview();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const listed = await listProducts("&q=UNMAPPED-ONLY");
      const row = productBySku(listed, "UNMAPPED-ONLY");
      assert.equal(row.proposedAction, "BLOCKED");
      assert.equal(row.blockers.includes("unmapped_collection"), true);
      assert.equal(row.stale, false);
    }
    const listedAgain = await listProducts();
    assert.equal(productBySku(listedAgain, "UNMAPPED-ONLY").stale, false);
    const status = await previewStatus();
    assert.equal(status.json.status, "completed");
    assert.equal(status.json.complete, true);
    assert.equal(status.json.stale, false);
    assert.equal(status.json.lastError || "", "");
    const stored = await GiniFullSyncPreviewResult.findOne({ sku: "UNMAPPED-ONLY" }).lean();
    assert.equal(stored.stale, false);
    assert.equal(stored.primaryBlocker, "unmapped_collection");
    assert.equal(writes.length, 0);
  });

  it("does not stale a completed preview when one blocked product sits among valid products", async () => {
    await connectMerchant();
    await recordBackup();
    const createPilot = await createSimpleProduct({ sku: "CREATE-FRESH", stock: 1, price: 70000 });
    await createSimpleProduct({ sku: "VALID-B", stock: 2 });
    await createSimpleProduct({ sku: "VALID-C", stock: 3 });
    const blocked = await createSimpleProduct({
      sku: "050934CT3233",
      collectionId: "col-unmapped",
      collectionName: "Unmapped",
    });
    await mapCollection();
    await runChangedPreview();
    const listed = await listProducts();
    assert.equal(productBySku(listed, "CREATE-FRESH").proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(productBySku(listed, "CREATE-FRESH").stale, false);
    assert.equal(productBySku(listed, "VALID-B").stale, false);
    assert.equal(productBySku(listed, "VALID-C").stale, false);
    assert.equal(productBySku(listed, "050934CT3233").proposedAction, "BLOCKED");
    assert.equal(productBySku(listed, "050934CT3233").blockers.includes("unmapped_collection"), true);
    assert.equal(productBySku(listed, "050934CT3233").stale, false);
    const searched = await listProducts("&q=050934CT3233");
    assert.equal(productBySku(searched, "050934CT3233").stale, false);
    const status = await previewStatus();
    assert.equal(status.json.status, "completed");
    assert.equal(status.json.complete, true);
    assert.equal(status.json.stale, false);
    const prepared = await prepareCreatePilot(createPilot);
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const campaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(campaign.json.campaign.status, "prepared", JSON.stringify(campaign.json));
    assert.deepEqual(campaign.json.campaign.approvalScope.productIds, [String(createPilot._id)]);
    assert.equal(writes.length, 0);
  });

  it("rejects unmapped products from both create and update pilots", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "MAPPED-KEEP", stock: 2 });
    const blockedCreate = await createSimpleProduct({
      sku: "UNMAPPED-CREATE",
      collectionId: "col-unmapped",
      collectionName: "Unmapped",
    });
    await mapCollection();
    await runChangedPreview();
    await listProducts("&q=UNMAPPED-CREATE");
    const createPrepare = await prepareCreatePilot(blockedCreate);
    assert.equal(createPrepare.status, 409, JSON.stringify(createPrepare.json));

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    const blockedUpdate = await createSimpleProduct({
      sku: "UNMAPPED-UPDATE",
      collectionId: "col-unmapped-2",
      collectionName: "Unmapped Two",
    });
    await seedExistingRemote(blockedUpdate, { remoteId: 63011, remotePrice: 10, remoteStock: 1, visible: 1 });
    await runChangedPreview();
    await listProducts("&q=UNMAPPED-UPDATE");
    const updatePrepare = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(blockedUpdate._id)], skus: [blockedUpdate.itemCode] },
    });
    assert.equal(updatePrepare.status, 409, JSON.stringify(updatePrepare.json));
    assert.equal(writes.length, 0);
  });

  it("keeps genuine job-level stale status after recounting fresh rows", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "JOB-STALE", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await listProducts("&q=JOB-STALE");
    const job = await GiniFullSyncPreviewJob.findOne({ strategy: "changed" }).sort({ createdAt: -1 });
    await GiniFullSyncPreviewJob.updateOne({ _id: job._id }, { $set: { stale: true, lastError: "collection_mapping_changed" } });
    await GiniFullSyncPreviewResult.updateMany({ jobId: String(job._id) }, { $set: { stale: false } });
    const status = await previewStatus();
    assert.equal(status.json.stale, true);
    const stored = await GiniFullSyncPreviewJob.findById(job._id).lean();
    assert.equal(stored.stale, true);
    const prepare = await prepareCreatePilot(product);
    assert.equal(prepare.status, 202, JSON.stringify(prepare.json));
    await waitForGiniChangedCampaignPreparation();
    const campaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(campaign.json.campaign.status, "prepared", JSON.stringify(campaign.json));
    const stillStale = await GiniFullSyncPreviewJob.findById(job._id).lean();
    assert.equal(stillStale.stale, true);
    assert.equal(writes.length, 0);
  });

  it("detects collection unmapping, taxonomy, commission, SKU, and source drift", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "SAFE-DRIFT", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await listProducts("&q=SAFE-DRIFT");

    const cleared = await call("DELETE", "/api/admin/platforms/gini/collection-mapping/collections/col-1");
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    const unmappedStatus = await previewStatus();
    assert.equal(unmappedStatus.json.stale, true);
    const unmappedPrepare = await prepareCreatePilot(product);
    assert.equal(unmappedPrepare.status, 409, JSON.stringify(unmappedPrepare.json));

    await mapCollection();
    await runChangedPreview();
    await listProducts("&q=SAFE-DRIFT");
    await GiniCategorySnapshot.updateOne({ merchantId: "6249" }, { $set: { refreshedAt: new Date(Date.now() + 60000) } });
    const taxonomyListed = await listProducts("&q=SAFE-DRIFT");
    assert.equal(productBySku(taxonomyListed, "SAFE-DRIFT").stale, true);
    assert.equal((await previewStatus()).json.stale, true);

    await runChangedPreview();
    await listProducts("&q=SAFE-DRIFT");
    const commission = await call("POST", "/api/admin/platforms/gini/commissions", {
      body: { scope: "all", percentage: 7 },
    });
    assert.equal(commission.status, 200, JSON.stringify(commission.json));
    assert.equal((await previewStatus()).json.stale, true);
    const commissionPrepare = await prepareCreatePilot(product);
    assert.equal(commissionPrepare.status, 202, JSON.stringify(commissionPrepare.json));
    await waitForGiniChangedCampaignPreparation();
    const commissionCampaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(commissionCampaign.json.campaign.status, "prepared", JSON.stringify(commissionCampaign.json));
    await Commission.updateMany({}, { $set: { percentage: 9, updatedAt: new Date() } });
    const commissionConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: {
        campaignId: commissionCampaign.json.campaign.id,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeUnsupported: true,
        acknowledgeZeroCommission: true,
      },
    });
    assert.equal(commissionConfirm.status, 409, JSON.stringify(commissionConfirm.json));
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});

    await Commission.deleteMany({});
    await runChangedPreview();
    await listProducts("&q=SAFE-DRIFT");
    await Product.updateOne({ _id: product._id }, { $set: { itemCode: "SAFE-DRIFT-NEW", sku: "SAFE-DRIFT-NEW", updatedAt: new Date() } });
    const skuListed = await listProducts();
    const skuRow = (skuListed.json.products || []).find((row) => row.brownstoreProductId === String(product._id));
    assert.equal(skuRow.stale, true);

    await Product.updateOne({ _id: product._id }, { $set: { itemCode: "SAFE-DRIFT", sku: "SAFE-DRIFT", price: 100000 } });
    await runChangedPreview();
    await listProducts("&q=SAFE-DRIFT");
    await Product.updateOne({ _id: product._id }, { $set: { price: 88000, updatedAt: new Date() } });
    const sourceListed = await listProducts("&q=SAFE-DRIFT");
    assert.equal(productBySku(sourceListed, "SAFE-DRIFT").stale, true);
    assert.equal((await previewStatus()).json.stale, true);
    assert.equal(writes.length, 0);
  });

  it("still marks genuine product and mapping drift as stale", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "DRIFT-1", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await listProducts("&q=DRIFT-1");
    await Product.updateOne({ _id: product._id }, { $set: { price: 123000, updatedAt: new Date() } });
    const drifted = await listProducts("&q=DRIFT-1");
    assert.equal(productBySku(drifted, "DRIFT-1").stale, true);
    const productStatus = await previewStatus();
    assert.equal(productStatus.json.stale, true);
    const stalePrepare = await prepareCreatePilot(product);
    assert.equal(stalePrepare.status, 202, JSON.stringify(stalePrepare.json));
    await waitForGiniChangedCampaignPreparation();
    const driftedCampaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(driftedCampaign.json.campaign.status, "prepared", JSON.stringify(driftedCampaign.json));
    assert.equal(driftedCampaign.json.campaign.scopedRevalidation.pairs[0].approvedPrice !== 100000, true);
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});

    await runChangedPreview();
    await listProducts("&q=DRIFT-1");
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    const mappingDrift = await listProducts("&q=DRIFT-1");
    assert.equal(productBySku(mappingDrift, "DRIFT-1").stale, true);
    const mappingStatus = await previewStatus();
    assert.equal(mappingStatus.json.stale, true);
    const mappingPrepare = await prepareCreatePilot(product);
    assert.equal(mappingPrepare.status, 202, JSON.stringify(mappingPrepare.json));
    await waitForGiniChangedCampaignPreparation();
    const mappingCampaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(mappingCampaign.json.campaign.status, "prepared", JSON.stringify(mappingCampaign.json));
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    const mappingConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: {
        campaignId: mappingCampaign.json.campaign.id,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeUnsupported: true,
        acknowledgeZeroCommission: true,
      },
    });
    assert.equal(mappingConfirm.status, 409, JSON.stringify(mappingConfirm.json));
    assert.equal(writes.length, 0);
  });

  it("accepts a fresh selected create pilot and rejects unauthorized or stale pilots", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "CREATE-PILOT", stock: 1, price: 70000 });
    const other = await createSimpleProduct({ sku: "CREATE-OTHER", stock: 1 });
    await mapCollection();
    await runChangedPreview();
    const listed = await listProducts("&q=CREATE-PILOT");
    assert.equal(productBySku(listed, "CREATE-PILOT").proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(productBySku(listed, "CREATE-PILOT").stale, false);
    const status = await previewStatus();
    assert.equal(status.json.stale, false);

    const unauthorized = await call(
      "POST",
      "/api/admin/platforms/gini/changed-sync/campaign/prepare",
      {
        auth: false,
        body: {
          mode: "create_pilot",
          productIds: [String(product._id)],
          skus: [product.itemCode],
          acknowledgeCreatePilot: true,
        },
      }
    );
    assert.equal(unauthorized.status, 401);

    const mismatched = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: {
        mode: "create_pilot",
        productIds: [String(product._id)],
        skus: [other.itemCode],
        acknowledgeCreatePilot: true,
      },
    });
    assert.equal(mismatched.status, 409);

    const prepared = await prepareCreatePilot(product);
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const campaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(campaign.json.campaign.status, "prepared");
    assert.equal(campaign.json.campaign.approvalScope.mode, "create_pilot");

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await Product.updateOne({ _id: product._id }, { $set: { price: 71000, updatedAt: new Date() } });
    await listProducts("&q=CREATE-PILOT");
    const stalePilot = await prepareCreatePilot(product);
    assert.equal(stalePilot.status, 202, JSON.stringify(stalePilot.json));
    await waitForGiniChangedCampaignPreparation();
    const refreshed = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(refreshed.json.campaign.status, "prepared", JSON.stringify(refreshed.json));
    assert.equal(refreshed.json.campaign.scopedRevalidation.pairs[0].approvedPrice, 71000);
    const previewAfter = await previewStatus();
    assert.equal(previewAfter.json.stale, true);
    assert.equal(writes.length, 0);
  });

  it("keeps the existing update pilot compatible after listing a fresh preview", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "UPDATE-KEEP", stock: 3 });
    await mapCollection();
    await seedExistingRemote(product, { remoteId: 63001, remotePrice: 10, remoteStock: 1, visible: 1 });
    await runChangedPreview();
    const listed = await listProducts("&q=UPDATE-KEEP");
    assert.equal(productBySku(listed, "UPDATE-KEEP").proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(productBySku(listed, "UPDATE-KEEP").stale, false);
    const status = await previewStatus();
    assert.equal(status.json.stale, false);
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const campaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(campaign.json.campaign.status, "prepared", JSON.stringify(campaign.json));
    assert.equal(campaign.json.campaign.approvalScope.mode, "pilot");
    assert.equal(writes.length, 0);
  });

  it("shows the precise Prepare Campaign disabled reason", async () => {
    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url), "utf8");
    assert.match(source, /prepareCampaignBlockedReason/);
    assert.match(source, /prepareCampaignBlockedMessage/);
    assert.equal(
      prepareCampaignBlockedReason({
        preview: { status: "completed", complete: true, stale: true },
        parsedPilotProductIds: ["abc"],
        parsedPilotSkus: ["SKU-1"],
        createPilot: true,
        ackCreatePilot: true,
      }),
      ""
    );
    assert.equal(
      prepareCampaignBlockedMessage(translations.en, "stale_preview"),
      translations.en.giniPrepareBlockedStalePreview
    );
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of [
        "giniPrepareBlockedPreviewIncomplete",
        "giniPrepareBlockedStalePreview",
        "giniPrepareBlockedPreviewRunning",
        "giniPrepareBlockedCampaignPreparing",
        "giniPrepareBlockedCampaignActive",
        "giniPrepareBlockedCampaignOpen",
        "giniPrepareBlockedPilotScope",
        "giniPrepareBlockedPilotMismatch",
        "giniPrepareBlockedCreatePilotOne",
        "giniPrepareBlockedPilotLimit",
        "giniPrepareBlockedCreatePilotAck",
      ]) {
        assert.equal(typeof translations[lang][key], "string");
      }
    }
  });
});
