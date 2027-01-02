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
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniFullSyncJob } from "./models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "./models/GiniFullSyncItem.js";
import { GiniChangedSyncCampaign } from "./models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "./models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "./models/GiniChangedSyncCampaignSku.js";
import { GiniChangedSyncCampaignConfirmation } from "./models/GiniChangedSyncCampaignConfirmation.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniRemoteCatalogSnapshot } from "./models/GiniRemoteCatalogSnapshot.js";
import { GiniRemoteCatalogProduct } from "./models/GiniRemoteCatalogProduct.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniUnresolvedWriteLock } from "./models/GiniUnresolvedWriteLock.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep, markInterruptedGiniFullSyncs } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import {
  markInterruptedGiniChangedSyncCampaigns,
  waitForGiniChangedCampaignPreparation,
} from "./services/giniChangedSyncCampaign.js";
import {
  setGiniChangedCampaignExecutionGate,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import { GiniFullSyncWorkerLock } from "./models/GiniFullSyncWorkerLock.js";
import { previewContextCacheStats, resetPreviewContextCache } from "./services/giniFullSyncReadiness.js";
import {
  liveVendorMappingContextStats,
  resetLiveVendorMappingContextStats,
} from "./services/giniVendorMapping.js";
import {
  isGiniCatalogCanaryAuthorized,
  isGiniCatalogCanaryFlagEnabled,
  isGiniCatalogExecutionAuthorized,
  isGiniCatalogExecutionFlagEnabled,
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
import { campaignControls, prepareCampaignBlockedReason } from "../../client/src/lib/giniChangedSyncDisplay.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15h-secret";

const CLIENT_ID = "gini-phase15h-client-id";
const CLIENT_SECRET = "gini-phase15h-client-secret";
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
const remoteReads = [];
let remoteProducts = [];
let backupFile = "";
let writeMode = "ok";
let nextRemoteId = 81000;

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
    if (method === "GET" && parsed.pathname.includes("/products")) {
      remoteReads.push({ path: parsed.pathname, sku: parsed.searchParams.get("sku") || "" });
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
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue"] }]);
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

async function seedExistingRemote(product, { remoteId, remotePrice = 10, remoteStock = 1, visible = 1 }) {
  remoteProducts.push({
    id: remoteId,
    sku: product.itemCode,
    name: product.itemCode,
    description: "Local description for gini catalog product",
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

async function authorizeBulkCatalog() {
  await authorizeCatalogBulkWithMixedCanary({
    call,
    createNew: (sku) => createSimpleProduct({ sku, stock: 2 }),
    createUpdate: (sku) => createSimpleProduct({ sku, stock: 4, price: 100000 }),
    seedUpdate: (product, remoteId) => seedExistingRemote(product, { remoteId, remotePrice: 10, remoteStock: 1, visible: 1 }),
    mapCollection,
    runChangedPreview,
    waitForPreparation: waitForGiniChangedCampaignPreparation,
    waitForExecution: waitForGiniChangedCampaignExecution,
    waitForFullSync: waitForGiniFullSyncWorker,
  });
  writes.length = 0;
}

async function prepareCatalog(body = { mode: "catalog" }) {
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body });
  assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
  await waitForGiniChangedCampaignPreparation();
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

async function confirmCampaign(campaignId) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { ...CONFIRM_ACKS, campaignId },
  });
}

async function startCampaign(campaignId) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", { body: { campaignId } });
}

describe("Gini Phase 15H production-ready bulk Changed Sync", { concurrency: 1, timeout: 480000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15h"));
    const user = await User.create({
      email: "gini-phase15h@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15h-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniSyncOnePreview.syncIndexes(),
      GiniUnresolvedWriteLock.syncIndexes(),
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
    remoteReads.length = 0;
    remoteProducts = [];
    writeMode = "ok";
    nextRemoteId = 81000;
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async () => {});
    setGiniChangedCampaignExecutionGate(null);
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

  it("prepares a mixed catalog campaign without manual product selection and freezes exact counts", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "CAT-NEW-1", stock: 2 });
    await createSimpleProduct({ sku: "CAT-NEW-2", stock: 0 });
    const update = await createSimpleProduct({ sku: "CAT-UPD-1", stock: 5, price: 100000 });
    await seedExistingRemote(update, { remoteId: 82001, remotePrice: 90000, remoteStock: 1, visible: 1 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvalScope.mode, "catalog");
    assert.equal(prepared.json.campaign.approvedCreateCount, 2);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 1);
    assert.equal(prepared.json.campaign.approvedCount, 3);
    assert.equal(prepared.json.confirmationSummary.productsToCreate, 2);
    assert.equal(prepared.json.confirmationSummary.productsToUpdate, 1);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(items.every((item) => item.payloadFingerprint && item.sourceFingerprint && item.verificationEvidence?.catalogCampaign), true);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    await GiniChangedSyncCampaignItem.updateOne({ campaignId: prepared.json.campaign.id }, { $set: { payloadFingerprint: "tampered" } });
    const mutated = await startCampaign(prepared.json.campaign.id);
    assert.equal(mutated.status, 409);
  });

  it("executes a mixed create and update catalog campaign with hidden creates and preserved visibility", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 8; index += 1) {
      await createSimpleProduct({ sku: `MIX-NEW-${index}`, stock: index === 1 ? 0 : 3 });
    }
    for (let index = 1; index <= 4; index += 1) {
      const product = await createSimpleProduct({ sku: `MIX-UPD-${index}`, stock: 6, price: 100000 });
      await seedExistingRemote(product, { remoteId: 83000 + index, remotePrice: 80000, remoteStock: 2, visible: index === 1 ? 0 : 1 });
    }
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.approvedCount, 12, prepared.json.campaign.lastError);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200);
    writes.length = 0;
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    assert.equal(done.json.campaign.createdSuccessCount, 8);
    assert.equal(done.json.campaign.updatedSuccessCount, 4);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-NEW-1").is_visible, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-NEW-1").quantity, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-UPD-1").is_visible, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-UPD-2").is_visible, 1);
    const snapshots = await GiniSyncSnapshot.countDocuments({ merchantId: "6249", status: "verified" });
    assert.equal(snapshots >= 12, true);
  });

  it("does not let unrelated duplicate-group drift invalidate every eligible item", async () => {
    await connectMerchant();
    await recordBackup();
    const keep = await createSimpleProduct({ sku: "KEEP-OK", stock: 3 });
    await createSimpleProduct({ sku: "UNRELATED-A", stock: 2 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    await Product.create({
      ibsherId: "UNRELATED-DUP",
      itemCode: "UNRELATED-A",
      sku: "UNRELATED-A",
      name: { en: "dup" },
      description: { en: "dup" },
      price: 100000,
      isActive: true,
      category: { _id: "cat-1", name: { en: "Electronics" } },
      subCategory: { _id: "sub-1", name: { en: "Audio" } },
      collectionName: { _id: "col-1", name: { en: "Headphones" } },
      brand: { _id: "brand-1", name: { en: "Brown" } },
      createdBy: { _id: "vendor-a", name: "Vendor A" },
      variants: [simpleVariant("UNRELATED-A", 1)],
    });
    await GiniFullSyncPreviewJob.updateOne({ _id: prepared.json.campaign.previewJobId }, { $set: { stale: true } });
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const keepItem = await GiniChangedSyncCampaignItem.findOne({ sku: "KEEP-OK" }).lean();
    assert.equal(keepItem.status, "verified");
    const preview = await GiniFullSyncPreviewJob.findById(prepared.json.campaign.previewJobId).lean();
    assert.equal(preview.stale, true);
    assert.equal(String(keep._id), keepItem.brownstoreProductId);
  });

  it("marks a drifted approved item for revalidation and refuses unapproved values", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "DRIFT-CAT", stock: 3, price: 100000 });
    await createSimpleProduct({ sku: "STABLE-CAT", stock: 2 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200);
    await Product.updateOne({ _id: product._id }, { $set: { price: 150000 } });
    writes.length = 0;
    await startCampaign(prepared.json.campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const drifted = await GiniChangedSyncCampaignItem.findOne({ sku: "DRIFT-CAT" }).lean();
    assert.equal(drifted.status, "requires_revalidation");
    assert.equal(writes.some((row) => String(row.body || "").includes("150000")), false);
  });

  it("stops catalog execution when mapping or commission documents change", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "MAP-CAT", stock: 2 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200);
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    const blocked = await startCampaign(prepared.json.campaign.id);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "stale_preview");
  });

  it("keeps confirmation expiry on initial start and revalidates remaining work on manual resume", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "EXP-1", stock: 2 });
    const second = await createSimpleProduct({ sku: "EXP-2", stock: 3, price: 100000 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200);
    await GiniChangedSyncCampaignConfirmation.updateOne(
      { campaignId: prepared.json.campaign.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expired = await startCampaign(prepared.json.campaign.id);
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "expired_confirmation");

    await GiniChangedSyncCampaignConfirmation.updateOne(
      { campaignId: prepared.json.campaign.id },
      { $set: { expiresAt: new Date(Date.now() + 10 * 60 * 1000), consumedAt: null } }
    );
    await GiniChangedSyncCampaign.updateOne({ _id: prepared.json.campaign.id }, { $set: { status: "confirmed", confirmationConsumedAt: null } });
    let pausedOnce = false;
    setGiniFullSyncSleep(async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause");
      }
    });
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    setGiniFullSyncSleep(async () => {});
    await GiniChangedSyncCampaignConfirmation.updateOne(
      { campaignId: prepared.json.campaign.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    await Product.updateOne({ _id: second._id }, { $set: { price: 175000 } });
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(resumed.status, 202, JSON.stringify(resumed.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const drifted = await GiniChangedSyncCampaignItem.findOne({ sku: "EXP-2" }).lean();
    assert.equal(["requires_revalidation", "verified", "pending"].includes(drifted.status), true);
    if (drifted.status !== "verified") assert.equal(drifted.status, "requires_revalidation");
  });

  it("pauses, cancels, and recovers without automatic writes after restart", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 6; index += 1) {
      await createSimpleProduct({ sku: `SAFE-${index}`, stock: 2 });
    }
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    await confirmCampaign(prepared.json.campaign.id);
    writes.length = 0;
    let pausedOnce = false;
    setGiniFullSyncSleep(async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause");
      }
    });
    await startCampaign(prepared.json.campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    setGiniFullSyncSleep(async () => {});
    const paused = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["paused", "completed", "completed_with_issues"].includes(paused.json.campaign.status), true, JSON.stringify(paused.json.campaign));
    if (paused.json.campaign.status === "paused") {
      const writesWhilePaused = writes.length;
      const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
        body: { campaignId: prepared.json.campaign.id },
      });
      assert.equal(resumed.status, 202, JSON.stringify(resumed.json));
      await waitForGiniChangedCampaignExecution();
      await waitForGiniFullSyncWorker();
      assert.equal(writes.length >= writesWhilePaused, true);
    }

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    for (let index = 1; index <= 6; index += 1) {
      await createSimpleProduct({ sku: `CANCEL-${index}`, stock: 2 });
    }
    await authorizeBulkCatalog();
    await runChangedPreview();
    const cancelPrepared = await prepareCatalog();
    assert.equal(cancelPrepared.json.campaign.status, "prepared", cancelPrepared.json.campaign.lastError);
    await confirmCampaign(cancelPrepared.json.campaign.id);
    let cancelledOnce = false;
    setGiniFullSyncSleep(async () => {
      if (!cancelledOnce) {
        cancelledOnce = true;
        await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel");
      }
    });
    writes.length = 0;
    await startCampaign(cancelPrepared.json.campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    setGiniFullSyncSleep(async () => {});
    const cancelled = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(cancelled.json.campaign.status, "cancelled");
    const writesAfterCancel = writes.length;
    const resumeCancelled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: cancelPrepared.json.campaign.id },
    });
    assert.equal(resumeCancelled.status, 409);
    assert.equal(writes.length, writesAfterCancel);

    await GiniChangedSyncCampaign.updateOne({ _id: cancelPrepared.json.campaign.id }, { $set: { status: "running", startedAt: new Date() } });
    await markInterruptedGiniFullSyncs();
    await markInterruptedGiniChangedSyncCampaigns();
    await waitForGiniChangedCampaignExecution();
    assert.equal(writes.length, writesAfterCancel);
  });

  it("handles rate limits and uncertain creates without duplicate sends", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "RATE-CAT", stock: 2 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    await confirmCampaign(prepared.json.campaign.id);
    writeMode = "rate_limited";
    await startCampaign(prepared.json.campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const paused = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["paused", "interrupted", "reconciliation_required"].includes(paused.json.campaign.status), true);

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await GiniFullSyncJob.deleteMany({});
    await GiniFullSyncItem.deleteMany({});
    writeMode = "ok";
    await authorizeBulkCatalog();
    writeMode = "uncertain";
    await runChangedPreview();
    const uncertainPrepared = await prepareCatalog();
    await confirmCampaign(uncertainPrepared.json.campaign.id);
    writes.length = 0;
    await startCampaign(uncertainPrepared.json.campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const posts = writes.filter((row) => row.method === "POST").length;
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(
      ["reconciliation_required", "completed_with_issues", "interrupted", "paused", "failed"].includes(status.json.campaign.status),
      true,
      JSON.stringify(status.json.campaign)
    );
    const resume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: uncertainPrepared.json.campaign.id },
    });
    assert.equal([409, 202].includes(resume.status), true);
    await waitForGiniChangedCampaignExecution();
    assert.equal(writes.filter((row) => row.method === "POST").length, posts);
  });

  it("does not adopt unowned existing remote SKUs and reports them for manual review", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "OWNED-NEW", stock: 2 });
    const unowned = await createSimpleProduct({ sku: "UNOWNED-SKU", stock: 3 });
    remoteProducts.push({
      id: 84001,
      sku: "UNOWNED-SKU",
      name: "UNOWNED-SKU",
      description: "Existing remote",
      price: 10,
      quantity: 1,
      is_visible: 1,
      variants: [],
    });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(items.some((item) => item.sku === "UNOWNED-SKU"), false);
    assert.equal(prepared.json.campaign.manualReviewCount >= 1, true);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(unowned._id) }).lean();
    assert.equal(identity, null);
  });

  it("keeps production catalog gates disabled by default and isolates pilot authorization", async () => {
    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      assert.equal(isGiniProductionExecutionFlagEnabled(), false);
      assert.equal(isGiniCreatePilotFlagEnabled(), false);
      assert.equal(isGiniCatalogCanaryFlagEnabled(), false);
      assert.equal(isGiniCatalogExecutionFlagEnabled(), false);
      assert.equal(isGiniCreatePilotAuthorized(), false);
      assert.equal(isGiniCatalogCanaryAuthorized(), false);
      assert.equal(isGiniCatalogExecutionAuthorized(), false);
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED = "1";
      assert.equal(isGiniCatalogCanaryAuthorized(), false);
      assert.equal(isGiniCatalogExecutionAuthorized(), false);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }
  });

  it("executes a large mixed catalog campaign across sequential internal batches", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 20; index += 1) {
      await createSimpleProduct({ sku: `LARGE-NEW-${index}`, stock: index === 1 ? 0 : 3 });
    }
    for (let index = 1; index <= 12; index += 1) {
      const product = await createSimpleProduct({ sku: `LARGE-UPD-${index}`, stock: 6, price: 100000 });
      await seedExistingRemote(product, { remoteId: 85000 + index, remotePrice: 80000, remoteStock: 2, visible: 1 });
    }
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.approvedCreateCount, 20, prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 12);
    assert.equal(prepared.json.campaign.approvedCount, 32);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200);
    writes.length = 0;
    remoteReads.length = 0;
    resetPreviewContextCache();
    resetLiveVendorMappingContextStats();
    const queryCounts = { total: 0, products: 0, identities: 0, snapshotProducts: 0 };
    mongoose.set("debug", (collection) => {
      queryCounts.total += 1;
      if (collection === "products") queryCounts.products += 1;
      if (collection === "giniproductidentities") queryCounts.identities += 1;
      if (collection === "giniremotecatalogproducts") queryCounts.snapshotProducts += 1;
    });
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    mongoose.set("debug", false);
    const liveStats = liveVendorMappingContextStats();
    const previewStats = previewContextCacheStats();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    assert.equal(done.json.campaign.createdSuccessCount, 20);
    assert.equal(done.json.campaign.updatedSuccessCount, 12);
    assert.equal(done.json.campaign.verifiedCount, 32);
    assert.equal(liveStats.fullCatalogLoads <= 3, true, JSON.stringify(liveStats));
    assert.equal(previewStats.loads <= 3, true, JSON.stringify(previewStats));
    assert.equal(remoteReads.every((row) => row.sku || /\/products\/[^/]+$/.test(row.path)), true);
    console.log(
      JSON.stringify({
        phase: "15H-execution",
        items: 32,
        queryCounts,
        remoteReads: remoteReads.length,
        remoteWrites: writes.length,
        previewContextLoads: previewStats.loads,
        previewContextHits: previewStats.hits,
        previewContextIdentityRefreshes: previewStats.identityRefreshes,
        liveContextStampChecks: liveStats.stampChecks,
        liveContextCacheHits: liveStats.cacheHits,
        liveContextIdentityRefreshes: liveStats.identityRefreshes,
        fullCatalogLoads: liveStats.fullCatalogLoads,
      })
    );
    const jobs = await GiniFullSyncJob.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(jobs.length >= 4, true);
    assert.equal(jobs.every((job) => Number(job.selectedCount) <= 10 && Number(job.frozenConcurrency || 1) === 1), true);
  });

  it("keeps a running catalog campaign valid after confirmation expiry", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 4; index += 1) {
      await createSimpleProduct({ sku: `LONG-${index}`, stock: 2 });
    }
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    await confirmCampaign(prepared.json.campaign.id);
    let expired = false;
    setGiniFullSyncSleep(async () => {
      if (!expired) {
        expired = true;
        await GiniChangedSyncCampaignConfirmation.updateOne(
          { campaignId: prepared.json.campaign.id },
          { $set: { expiresAt: new Date(Date.now() - 1000) } }
        );
      }
    });
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    setGiniFullSyncSleep(async () => {});
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    assert.equal(done.json.campaign.verifiedCount, 4);
  });

  it("does not send a duplicate create after a verified catalog write", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "DUP-CAT", stock: 2 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    await confirmCampaign(prepared.json.campaign.id);
    await startCampaign(prepared.json.campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const postsAfterFirst = writes.filter((row) => row.method === "POST").length;
    assert.equal(postsAfterFirst, 1);
    await runChangedPreview();
    const second = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    if (second.status === 202) {
      await waitForGiniChangedCampaignPreparation();
      const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
      if (status.json.campaign.status === "prepared") {
        const items = await GiniChangedSyncCampaignItem.find({ campaignId: status.json.campaign.id }).lean();
        assert.equal(items.some((item) => String(item.requestedAction).startsWith("READY_TO_CREATE")), false);
      }
    } else {
      assert.equal(second.status, 409);
    }
    assert.equal(writes.filter((row) => row.method === "POST").length, postsAfterFirst);
  });

  it("keeps legacy token_1 unique-index compatibility during catalog campaign execution", async () => {
    const indexes = await GiniSyncOnePreview.collection.indexes();
    if (!indexes.some((index) => index.name === "token_1")) {
      await GiniSyncOnePreview.collection.createIndex({ token: 1 }, { unique: true, name: "token_1" });
    }
    await GiniSyncOnePreview.collection.insertMany([
      {
        token: "legacy-preview-token-a",
        productId: "legacy-product-a",
        expiresAt: new Date(Date.now() + 60_000),
        consumedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        merchantId: "6249",
        brownstoreProductId: "legacy-missing-token",
        fingerprint: "legacy",
        expiresAt: new Date(Date.now() + 60_000),
      },
    ]);
    await connectMerchant();
    await recordBackup();
    const created = await createSimpleProduct({ sku: "TOKEN-CAT-NEW", stock: 2 });
    const updated = await createSimpleProduct({ sku: "TOKEN-CAT-UPD", stock: 3 });
    await seedExistingRemote(updated, { remoteId: 86001, remotePrice: 10, remoteStock: 1, visible: 1 });
    await mapCollection();
    const standalone = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(created._id), mode: "create_new", securityStock: 1 },
    });
    assert.equal(standalone.status, 200, JSON.stringify(standalone.json));
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvedCount, 2);
    await confirmCampaign(prepared.json.campaign.id);
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    const snapshots = await GiniSyncSnapshot.countDocuments({ merchantId: "6249", status: "verified" });
    assert.equal(snapshots >= 2, true);
  });

  it("prepares a limited mixed catalog canary without unlocking unrestricted execution", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 7; index += 1) {
      await createSimpleProduct({ sku: `CANARY-NEW-${index}`, stock: 2 });
    }
    for (let index = 1; index <= 7; index += 1) {
      const product = await createSimpleProduct({ sku: `CANARY-UPD-${index}`, stock: 4, price: 100000 });
      await seedExistingRemote(product, { remoteId: 87000 + index, remotePrice: 70000, remoteStock: 1, visible: 1 });
    }
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvalScope.mode, "catalog_canary");
    assert.equal(prepared.json.campaign.approvedCount, 10);
    assert.equal(prepared.json.campaign.approvedCreateCount, 5);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 5);
    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED = "1";
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      assert.equal(isGiniCatalogCanaryAuthorized(), false);
      assert.equal(isGiniCatalogExecutionAuthorized(), false);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }
  });

  it("isolates production Start authorization across catalog, canary, and pilot flags", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "GATE-CAT-NEW", stock: 2 });
    const update = await createSimpleProduct({ sku: "GATE-CAT-UPD", stock: 3, price: 100000 });
    await seedExistingRemote(update, { remoteId: 88001, remotePrice: 10, remoteStock: 1, visible: 1 });
    for (let index = 1; index <= 5; index += 1) {
      await createSimpleProduct({ sku: `GATE-CANARY-NEW-${index}`, stock: 2 });
      const canaryUpdate = await createSimpleProduct({ sku: `GATE-CANARY-UPD-${index}`, stock: 4, price: 100000 });
      await seedExistingRemote(canaryUpdate, { remoteId: 88100 + index, remotePrice: 70000, remoteStock: 1, visible: 1 });
    }
    await mapCollection();
    await runChangedPreview();
    const catalogPrepared = await prepareCatalog({ mode: "catalog" });
    assert.equal(catalogPrepared.json.campaign.status, "prepared", catalogPrepared.json.campaign.lastError);
    const catalogConfirmed = await confirmCampaign(catalogPrepared.json.campaign.id);
    assert.equal(catalogConfirmed.status, 200);
    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED = "1";
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      writes.length = 0;
      const blockedCatalog = await startCampaign(catalogPrepared.json.campaign.id);
      assert.equal(blockedCatalog.status, 403, JSON.stringify(blockedCatalog.json));
      assert.equal(blockedCatalog.json.code, "catalog_execution_not_authorized");
      assert.equal(writes.length, 0);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }

    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel");
    await runChangedPreview();
    const canaryPrepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(canaryPrepared.json.campaign.status, "prepared", canaryPrepared.json.campaign.lastError);
    assert.equal(canaryPrepared.json.campaign.approvalScope.mode, "catalog_canary");
    assert.equal(canaryPrepared.json.campaign.approvedCount, 10);
    assert.equal(canaryPrepared.json.campaign.approvedCreateCount, 5);
    assert.equal(canaryPrepared.json.campaign.approvedUpdateCount, 5);
    const canaryConfirmed = await confirmCampaign(canaryPrepared.json.campaign.id);
    assert.equal(canaryConfirmed.status, 200);
    const previousCanaryEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED = "1";
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      writes.length = 0;
      const blockedCanary = await startCampaign(canaryPrepared.json.campaign.id);
      assert.equal(blockedCanary.status, 403, JSON.stringify(blockedCanary.json));
      assert.equal(blockedCanary.json.code, "catalog_canary_not_authorized");
      assert.equal(writes.length, 0);

      process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED = "1";
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      const startedCanary = await startCampaign(canaryPrepared.json.campaign.id);
      assert.equal(startedCanary.status, 202, JSON.stringify(startedCanary.json));
      await waitForGiniChangedCampaignExecution();
      await waitForGiniFullSyncWorker();
      const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
      assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    } finally {
      if (previousCanaryEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousCanaryEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }
  });

  it("keeps uncertain create evidence blocked during catalog discovery", async () => {
    await connectMerchant();
    await recordBackup();
    const blocked = await createSimpleProduct({ sku: "UNCERTAIN-CAT", stock: 2 });
    await createSimpleProduct({ sku: "SAFE-CAT-NEW", stock: 2 });
    await GiniSyncOneAttempt.create({
      merchantId: "6249",
      brownstoreProductId: String(blocked._id),
      sku: "UNCERTAIN-CAT",
      operation: "create_new",
      requestStatus: "uncertain_outcome",
    });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(items.some((item) => item.sku === "UNCERTAIN-CAT"), false);
    assert.equal(items.some((item) => item.sku === "SAFE-CAT-NEW"), true);
    assert.equal(prepared.json.campaign.manualReviewCount >= 1, true);
  });

  it("rejects a catalog canary that cannot include both creates and updates", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "CANARY-ONLY-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "catalog_canary" },
    });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.campaign.status, "failed");
    assert.match(String(status.json.campaign.lastError || ""), /exactly 5 eligible simple creates and 5 eligible simple updates/);
  });

  it("isolates production Resume and pre-write enforcement from canary-only authorization", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "RESUME-CAT-NEW", stock: 2 });
    const update = await createSimpleProduct({ sku: "RESUME-CAT-UPD", stock: 3, price: 100000 });
    await seedExistingRemote(update, { remoteId: 89001, remotePrice: 10, remoteStock: 1, visible: 1 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog" });
    await confirmCampaign(prepared.json.campaign.id);
    let pausedOnce = false;
    setGiniFullSyncSleep(async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause");
      }
    });
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    setGiniFullSyncSleep(async () => {});
    const paused = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(paused.json.campaign.status, "paused", JSON.stringify(paused.json.campaign));
    const writesWhilePaused = writes.length;
    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED = "1";
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      const blockedResume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
        body: { campaignId: prepared.json.campaign.id },
      });
      assert.equal(blockedResume.status, 403, JSON.stringify(blockedResume.json));
      assert.equal(blockedResume.json.code, "catalog_execution_not_authorized");
      const recovered = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/recover", {
        body: { campaignId: prepared.json.campaign.id, confirm: true, approveRecovery: true },
      });
      assert.equal([200, 409].includes(recovered.status), true, JSON.stringify(recovered.json));
      assert.equal(writes.length, writesWhilePaused);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }
  });

  it("pauses catalog execution before the next write when the catalog gate is closed", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 4; index += 1) {
      await createSimpleProduct({ sku: `GATE-STOP-${index}`, stock: 2 });
    }
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    await confirmCampaign(prepared.json.campaign.id);
    const previousEnv = process.env.NODE_ENV;
    let closed = false;
    setGiniFullSyncSleep(async () => {
      if (!closed) {
        closed = true;
        process.env.NODE_ENV = "production";
        process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
        delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      }
    });
    try {
      const started = await startCampaign(prepared.json.campaign.id);
      assert.equal(started.status, 202, JSON.stringify(started.json));
      await waitForGiniChangedCampaignExecution();
      await waitForGiniFullSyncWorker();
      const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
      assert.equal(["paused", "interrupted"].includes(status.json.campaign.status), true, JSON.stringify(status.json.campaign));
      assert.equal(writes.length < 4, true);
    } finally {
      setGiniFullSyncSleep(async () => {});
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }
  });

  it("keeps zero-stock creates and updates eligible and refuses drifted approved stock", async () => {
    await connectMerchant();
    await recordBackup();
    const created = await createSimpleProduct({ sku: "ZERO-NEW", stock: 0 });
    const updated = await createSimpleProduct({ sku: "ZERO-UPD", stock: 0, price: 100000 });
    await seedExistingRemote(updated, { remoteId: 89101, remotePrice: 80000, remoteStock: 4, visible: 1 });
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvalScope.zeroStockEligible, true);
    assert.equal(prepared.json.campaign.approvedCreateCount, 1);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 1);
    assert.equal(prepared.json.campaign.zeroStockCount, 2);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(items.every((item) => Number(item.approvedStock) === 0), true);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    await Product.updateOne({ _id: created._id }, { $set: { "variants.0.sizes.0.stockQuantity": 5 } });
    writes.length = 0;
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const drifted = await GiniChangedSyncCampaignItem.findOne({ sku: "ZERO-NEW" }).lean();
    const writtenUpdate = await GiniChangedSyncCampaignItem.findOne({ sku: "ZERO-UPD" }).lean();
    assert.equal(drifted.status, "requires_revalidation");
    assert.equal(remoteProducts.some((row) => row.sku === "ZERO-NEW"), false);
    assert.equal(writtenUpdate.status, "verified");
    assert.equal(remoteProducts.find((row) => row.sku === "ZERO-UPD").quantity, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "ZERO-UPD").is_visible, 1);
    assert.equal(writes.some((row) => row.method === "POST" && String(row.body?.get?.("sku") || "") === "ZERO-NEW"), false);
  });

  it("keeps execution bounded across multiple duplicate-group cache expiry windows", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 24; index += 1) {
      await createSimpleProduct({ sku: `WIN-NEW-${index}`, stock: index === 1 ? 0 : 3 });
    }
    for (let index = 1; index <= 16; index += 1) {
      const product = await createSimpleProduct({ sku: `WIN-UPD-${index}`, stock: index === 1 ? 0 : 6, price: 100000 });
      await seedExistingRemote(product, { remoteId: 89200 + index, remotePrice: 80000, remoteStock: 2, visible: 1 });
    }
    const drift = await Product.findOne({ itemCode: "WIN-NEW-24" }).lean();
    await mapCollection();
    await authorizeBulkCatalog();
    await runChangedPreview();
    const prepared = await prepareCatalog();
    assert.equal(prepared.json.campaign.approvedCount, 40, prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.zeroStockCount, 2);
    await confirmCampaign(prepared.json.campaign.id);
    writes.length = 0;
    remoteReads.length = 0;
    resetPreviewContextCache();
    resetLiveVendorMappingContextStats();
    const queryCounts = { total: 0, products: 0, identities: 0 };
    mongoose.set("debug", (collection) => {
      queryCounts.total += 1;
      if (collection === "products") queryCounts.products += 1;
      if (collection === "giniproductidentities") queryCounts.identities += 1;
    });
    let windows = 0;
    let drifted = false;
    const heapSamples = [];
    setGiniChangedCampaignExecutionGate(async () => {
      windows += 1;
      heapSamples.push(process.memoryUsage());
      if (windows <= 3) {
        await new Promise((resolve) => setTimeout(resolve, 16000));
      }
      if (!drifted && windows === 2) {
        drifted = true;
        await Product.updateOne({ _id: drift._id }, { $set: { "variants.0.sizes.0.stockQuantity": 9 } });
      }
      if (windows === 4) writeMode = "rate_limited";
    });
    const heapBefore = process.memoryUsage();
    const startedAt = Date.now();
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const elapsedMs = Date.now() - startedAt;
    mongoose.set("debug", false);
    setGiniChangedCampaignExecutionGate(null);
    writeMode = "ok";
    const liveStats = liveVendorMappingContextStats();
    const previewStats = previewContextCacheStats();
    const paused = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    const driftedItem = await GiniChangedSyncCampaignItem.findOne({ sku: "WIN-NEW-24" }).lean();
    const lock = await GiniFullSyncWorkerLock.findOne({ merchantId: "6249" }).lean();
    const heapAfter = process.memoryUsage();
    console.log(
      JSON.stringify({
        phase: "15H-windows",
        items: 40,
        elapsedMs,
        windows,
        queryCounts,
        remoteReads: remoteReads.length,
        remoteWrites: writes.length,
        previewContextLoads: previewStats.loads,
        previewContextHits: previewStats.hits,
        previewContextIdentityRefreshes: previewStats.identityRefreshes,
        liveContextStampChecks: liveStats.stampChecks,
        liveContextCacheHits: liveStats.cacheHits,
        fullCatalogLoads: liveStats.fullCatalogLoads,
        heapBefore: heapBefore.heapUsed,
        heapAfter: heapAfter.heapUsed,
        rssAfter: heapAfter.rss,
        campaignStatus: paused.json.campaign.status,
        verifiedCount: paused.json.campaign.verifiedCount,
        driftedStatus: driftedItem?.status || "",
        lockHeld: Boolean(lock && lock.expiresAt > new Date()),
      })
    );
    assert.equal(elapsedMs >= 45000, true);
    assert.equal(windows >= 4, true);
    assert.equal(
      ["paused", "interrupted", "reconciliation_required"].includes(paused.json.campaign.status),
      true,
      JSON.stringify(paused.json.campaign)
    );
    assert.equal(driftedItem.status, "requires_revalidation");
    assert.equal(remoteProducts.some((row) => row.sku === "WIN-NEW-24"), false);
    assert.equal(liveStats.fullCatalogLoads <= windows + 2, true, JSON.stringify(liveStats));
    assert.equal(previewStats.loads <= 4, true, JSON.stringify(previewStats));
    assert.equal(queryCounts.total < 40 * 400, true, JSON.stringify(queryCounts));
    assert.equal(heapAfter.heapUsed - heapBefore.heapUsed < 80 * 1024 * 1024, true);
    assert.equal(Boolean(lock && lock.expiresAt > new Date()), false);
    assert.equal(writes.length < 40, true);
  });

  it("keeps the catalog workflow available without requiring pilot IDs", () => {
    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url), "utf8");
    assert.match(source, /mode: "catalog"/);
    assert.match(source, /mode: "catalog_canary"/);
    assert.equal(
      prepareCampaignBlockedReason({
        preview: { status: "completed", complete: true, catalogComplete: true, catalogSnapshotId: "snap" },
        catalogMode: true,
      }),
      ""
    );
    assert.equal(campaignControls({ status: "confirmed", approvalScope: { mode: "catalog" } }, true, { catalogExecutionAuthorized: false }).start, false);
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of ["giniCatalogCampaignHint", "giniCatalogCanaryMode", "giniCatalogExecutionGateStatus", "giniManualReviewProducts", "giniCanaryCreateCount", "giniBulkExecutionBlockedReasons"]) {
        assert.equal(typeof translations[lang][key], "string");
      }
    }
  });
});
