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
import { GiniBulkBaselineAdoption } from "./models/GiniBulkBaselineAdoption.js";
import { GiniBulkBaselineAdoptionItem } from "./models/GiniBulkBaselineAdoptionItem.js";
import { GiniAdoptionCompletionReview } from "./models/GiniAdoptionCompletionReview.js";
import { GiniAdoptionRejectedRecovery } from "./models/GiniAdoptionRejectedRecovery.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation } from "./services/giniChangedSyncCampaign.js";
import {
  setGiniChangedCampaignExecutionGate,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";
import { selectCanaryItems } from "./services/giniCatalogCampaignScope.js";
import {
  catalogReadinessStatus,
  evaluateMixedCanarySuccess,
  findValidSuccessfulMixedCanary,
} from "./services/giniCatalogCanaryAuthorization.js";
import { campaignControls } from "../../client/src/lib/giniChangedSyncDisplay.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i-secret";

const CLIENT_ID = "gini-phase15i-client-id";
const CLIENT_SECRET = "gini-phase15i-client-secret";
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
let remoteProducts = [];
let backupFile = "";
let writeMode = "ok";
let nextRemoteId = 91000;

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

async function seedMixedCatalog({ creates = 5, updates = 5, prefix = "P15I" } = {}) {
  for (let index = 1; index <= creates; index += 1) {
    await createSimpleProduct({ sku: `${prefix}-NEW-${index}`, stock: index === 1 ? 0 : 2 });
  }
  for (let index = 1; index <= updates; index += 1) {
    const product = await createSimpleProduct({ sku: `${prefix}-UPD-${index}`, stock: 4, price: 100000 });
    await seedExistingRemote(product, {
      remoteId: 92000 + index,
      remotePrice: 70000,
      remoteStock: 1,
      visible: index === 1 ? 0 : 1,
    });
  }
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

async function seedVerifiedAdoptionJob({
  status = "completed",
  finishedAt = new Date(),
  adoptedCount = 1,
  rejectedCount = 0,
} = {}) {
  const pairs = [];
  const job = await GiniBulkBaselineAdoption.create({
    merchantId: "6249",
    phase: "adoption_bulk",
    status,
    finishedAt,
    remoteWrites: 0,
    noRemoteWrite: true,
    remainingCount: 0,
    adoptedCount,
    rejectedCount,
    evidenceVersion: 1,
    scopeFingerprint: "phase15i-scope",
    approvalScope: { scopeFingerprint: "phase15i-scope", pairs: [] },
  });
  for (let index = 0; index < adoptedCount; index += 1) {
    const productId = `adopted-${job._id}-${index}`;
    const sku = `ADOPTED-${index}`;
    pairs.push({ productId, sku });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: productId,
      giniProductId: `gini-adopted-${job._id}-${index}`,
      sku,
    });
    await GiniSyncSnapshot.create({
      merchantId: "6249",
      brownstoreProductId: productId,
      sku,
      giniProductId: `gini-adopted-${job._id}-${index}`,
      status: "verified",
      verifiedAt: new Date(),
    });
    await GiniBulkBaselineAdoptionItem.create({
      jobId: String(job._id),
      merchantId: "6249",
      brownstoreProductId: productId,
      sku,
      skuNormalized: sku.toLowerCase(),
      giniProductId: `gini-adopted-${job._id}-${index}`,
      status: "adopted",
      identityPersisted: true,
      snapshotPersisted: true,
      result: "identity_and_snapshot",
      remoteWrites: 0,
    });
  }
  for (let index = 0; index < rejectedCount; index += 1) {
    const productId = `rejected-${job._id}-${index}`;
    const sku = `REJECTED-${index}`;
    pairs.push({ productId, sku });
    await GiniBulkBaselineAdoptionItem.create({
      jobId: String(job._id),
      merchantId: "6249",
      brownstoreProductId: productId,
      sku,
      skuNormalized: sku.toLowerCase(),
      giniProductId: `gini-rejected-${job._id}-${index}`,
      status: "rejected",
      rejectionReason: "adoption_evidence_changed",
      identityPersisted: false,
      snapshotPersisted: false,
      remoteWrites: 0,
    });
  }
  await GiniBulkBaselineAdoption.updateOne(
    { _id: job._id },
    { $set: { approvalScope: { scopeFingerprint: "phase15i-scope", pairs } } }
  );
  return GiniBulkBaselineAdoption.findById(job._id).lean();
}

async function stampCampaignTimes(campaignId, createdAt, finishedAt) {
  await GiniChangedSyncCampaign.collection.updateOne(
    { _id: campaignId },
    { $set: { createdAt, finishedAt, updatedAt: finishedAt || createdAt } }
  );
}

async function insertCanaryItems(campaign, options = {}) {
  const {
    createVisibility = 0,
    updateBefore = 1,
    updateAfter = 1,
    omitCreateVisibility = false,
    omitUpdateVisibility = false,
    failed = false,
    unresolved = false,
  } = options;
  const items = [];
  for (let index = 1; index <= 5; index += 1) {
    const createStatus = unresolved && index === 1 ? "reconciliation_required" : failed && index === 1 ? "failed" : "verified";
    items.push({
      merchantId: campaign.merchantId,
      campaignId: String(campaign._id),
      previewJobId: campaign.previewJobId,
      brownstoreProductId: `create-${campaign._id}-${index}`,
      sku: `CANARY-NEW-${index}`,
      requestedAction: "READY_TO_CREATE",
      approvedPrice: 10,
      approvedStock: 1,
      proposedVisibility: 0,
      status: createStatus,
      verifiedRemoteId: createStatus === "verified" ? `remote-create-${campaign._id}-${index}` : "",
      verificationEvidence:
        createStatus === "verified"
          ? {
              after: {
                price: 10,
                quantity: 1,
                ...(omitCreateVisibility ? {} : { visibility: createVisibility }),
              },
            }
          : {},
    });
    const updateEvidence = omitUpdateVisibility
      ? { after: { price: 10, quantity: 1 } }
      : { before: { visibility: updateBefore }, after: { price: 10, quantity: 1, visibility: updateAfter } };
    items.push({
      merchantId: campaign.merchantId,
      campaignId: String(campaign._id),
      previewJobId: campaign.previewJobId,
      brownstoreProductId: `update-${campaign._id}-${index}`,
      sku: `CANARY-UPD-${index}`,
      requestedAction: "READY_TO_UPDATE",
      approvedPrice: 10,
      approvedStock: 1,
      remoteVisibility: updateBefore,
      status: "verified",
      verifiedRemoteId: `remote-update-${campaign._id}-${index}`,
      verificationEvidence: updateEvidence,
    });
  }
  await GiniChangedSyncCampaignItem.insertMany(items);
}

async function insertVerifiedCanary(options = {}) {
  const createdAt = options.createdAt || new Date();
  const finishedAt = options.finishedAt || createdAt;
  const campaign = await GiniChangedSyncCampaign.create({
    merchantId: "6249",
    previewJobId: String(new mongoose.Types.ObjectId()),
    status: "completed",
    approvalScope: { mode: "catalog_canary" },
    approvedCount: 10,
    approvedCreateCount: 5,
    approvedUpdateCount: 5,
    failedCount: 0,
    reconciliationRequiredCount: 0,
    finishedAt,
    canaryProvenance: {
      verified: true,
      merchantId: "6249",
      connectionMerchantId: "6249",
      workflow: "changed_sync_catalog",
      completedAt: finishedAt,
    },
  });
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaign._id },
    { $set: { "canaryProvenance.campaignId": String(campaign._id) } }
  );
  await stampCampaignTimes(campaign._id, createdAt, finishedAt);
  await insertCanaryItems(campaign, options);
  return GiniChangedSyncCampaign.findById(campaign._id).lean();
}

async function insertCanaryAttempt(options = {}) {
  const createdAt = options.createdAt || new Date();
  const campaign = await GiniChangedSyncCampaign.create({
    merchantId: "6249",
    previewJobId: String(new mongoose.Types.ObjectId()),
    status: options.status || "failed",
    approvalScope: { mode: "catalog_canary" },
    approvedCount: 10,
    approvedCreateCount: 5,
    approvedUpdateCount: 5,
    failedCount: options.failed ? 1 : 0,
    reconciliationRequiredCount: options.unresolved ? 1 : 0,
    finishedAt: createdAt,
    canaryProvenance: { verified: false },
  });
  await stampCampaignTimes(campaign._id, createdAt, createdAt);
  await insertCanaryItems(campaign, options);
  return GiniChangedSyncCampaign.findById(campaign._id).lean();
}

describe("Gini Phase 15I strict mixed canary and safe bulk Changed Sync", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i"));
    const user = await User.create({
      email: "gini-phase15i@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniSyncOnePreview.syncIndexes(),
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
    writeMode = "ok";
    nextRemoteId = 91000;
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
      GiniBulkBaselineAdoption.deleteMany({}),
      GiniBulkBaselineAdoptionItem.deleteMany({}),
      GiniAdoptionCompletionReview.deleteMany({}),
      GiniAdoptionRejectedRecovery.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("selects exactly 5 creates and 5 updates and rejects a short mix", () => {
    const creates = Array.from({ length: 7 }, (_, index) => ({ brownstoreProductId: `c${index}` }));
    const updates = Array.from({ length: 7 }, (_, index) => ({ brownstoreProductId: `u${index}` }));
    const selected = selectCanaryItems(creates, updates);
    assert.equal(selected.length, 10);
    assert.equal(selected.filter((row) => String(row.brownstoreProductId).startsWith("c")).length, 5);
    assert.equal(selected.filter((row) => String(row.brownstoreProductId).startsWith("u")).length, 5);
    assert.throws(() => selectCanaryItems(creates.slice(0, 4), updates), /exactly 5 eligible simple creates and 5 eligible simple updates/);
  });

  it("prepares exactly 5 creates and 5 updates and blocks insufficient eligible products", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ creates: 7, updates: 7, prefix: "EXACT" });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvedCount, 10);
    assert.equal(prepared.json.campaign.approvedCreateCount, 5);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 5);
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare/cancel");

    await Product.deleteMany({ itemCode: { $regex: "^EXACT-NEW-" } });
    await createSimpleProduct({ sku: "SHORT-NEW-1", stock: 2 });
    await runChangedPreview();
    const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "catalog_canary" },
    });
    assert.equal(blocked.status, 202, JSON.stringify(blocked.json));
    await waitForGiniChangedCampaignPreparation();
    const failed = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(failed.json.campaign.status, "failed");
    assert.match(String(failed.json.campaign.lastError || ""), /exactly 5 eligible simple creates and 5 eligible simple updates/);
    assert.match(String(failed.json.campaign.lastError || ""), /Eligible creates: 1/);
  });

  it("rejects a modified canary scope at confirmation", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "MOD" });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId: prepared.json.campaign.id }).lean();
    await GiniChangedSyncCampaignItem.deleteOne({ _id: item._id });
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.code, "catalog_canary_exact_mix_required");
  });

  it("does not treat a failed or unresolved canary as bulk authorization", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "FAIL" });
    await createSimpleProduct({ sku: "BULK-AFTER-FAIL", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    await confirmCampaign(prepared.json.campaign.id);
    writeMode = "uncertain";
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.notEqual(done.json.campaign.status, "completed");
    assert.equal(done.json.catalogReadiness.bulkExecutionEligible, false);
    assert.notEqual(done.json.catalogReadiness.canary.verificationStatus, "verified_success");
    assert.equal(
      (done.json.catalogReadiness.latestCanaryAttempt.unresolvedCount || 0) +
        (done.json.catalogReadiness.latestCanaryAttempt.failedCount || 0) >=
        1,
      true
    );
    writeMode = "ok";
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel");
    await runChangedPreview();
    const bulk = await prepareCatalog({ mode: "catalog" });
    assert.equal(bulk.json.campaign.status, "prepared", bulk.json.campaign.lastError);
    await confirmCampaign(bulk.json.campaign.id);
    writes.length = 0;
    const blocked = await startCampaign(bulk.json.campaign.id);
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "catalog_canary_required");
    assert.equal(writes.length, 0);
  });

  it("blocks bulk execution without a successful canary even when execution flags are enabled", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "NO-CANARY-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog" });
    await confirmCampaign(prepared.json.campaign.id);
    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED = "1";
      process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED = "1";
      writes.length = 0;
      const blocked = await startCampaign(prepared.json.campaign.id);
      assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
      assert.equal(blocked.json.code, "catalog_canary_required");
      assert.equal(writes.length, 0);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    }
  });

  it("rejects a successful canary from another merchant or connection", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "OWN" });
    await createSimpleProduct({ sku: "OWN-BULK", stock: 2 });
    await mapCollection();
    await authorizeBulkCatalog();
    await GiniChangedSyncCampaign.updateMany(
      { "approvalScope.mode": "catalog_canary" },
      { $set: { merchantId: "9999", "canaryProvenance.merchantId": "9999" } }
    );
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog" });
    await confirmCampaign(prepared.json.campaign.id);
    writes.length = 0;
    const blockedMerchant = await startCampaign(prepared.json.campaign.id);
    assert.equal(blockedMerchant.status, 409, JSON.stringify(blockedMerchant.json));
    assert.equal(blockedMerchant.json.code, "catalog_canary_required");
    assert.equal(writes.length, 0);

    await GiniChangedSyncCampaign.updateMany(
      { "approvalScope.mode": "catalog_canary" },
      { $set: { merchantId: "6249", "canaryProvenance.merchantId": "6249", "canaryProvenance.connectionMerchantId": "1111" } }
    );
    const blockedConnection = await startCampaign(prepared.json.campaign.id);
    assert.equal(blockedConnection.status, 409, JSON.stringify(blockedConnection.json));
    assert.equal(blockedConnection.json.code, "catalog_canary_connection_mismatch");
  });

  it("verifies Hidden creates, preserved visibility, and read-back before authorizing bulk", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "OK" });
    await createSimpleProduct({ sku: "OK-BULK-NEW", stock: 3 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    await confirmCampaign(prepared.json.campaign.id);
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    assert.equal(done.json.catalogReadiness.canary.verifiedCreates, 5);
    assert.equal(done.json.catalogReadiness.canary.verifiedUpdates, 5);
    assert.equal(done.json.catalogReadiness.canary.failedCount, 0);
    assert.equal(done.json.catalogReadiness.canary.unresolvedCount, 0);
    assert.equal(done.json.catalogReadiness.canary.verificationStatus, "verified_success");
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: done.json.campaign.id }).lean();
    assert.equal(items.every((item) => item.status === "verified" && item.verifiedRemoteId), true);
    assert.equal(
      items
        .filter((item) => String(item.requestedAction).startsWith("READY_TO_CREATE"))
        .every((item) => Number(item.verificationEvidence?.after?.visibility) === 0),
      true
    );
    assert.equal(
      items
        .filter((item) => String(item.requestedAction).startsWith("READY_TO_UPDATE"))
        .every((item) => {
          const original = item.verificationEvidence?.before?.visibility;
          const resulting = item.verificationEvidence?.after?.visibility;
          return original != null && resulting != null && Number(original) === Number(resulting);
        }),
      true
    );
    assert.equal(remoteProducts.filter((row) => String(row.sku).startsWith("OK-NEW-")).every((row) => Number(row.is_visible) === 0), true);
    assert.equal(remoteProducts.find((row) => row.sku === "OK-UPD-1").is_visible, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "OK-UPD-2").is_visible, 1);

    const staleBulk = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(staleBulk.status, 409, JSON.stringify(staleBulk.json));
    assert.equal(staleBulk.json.code, "stale_post_canary_preview");

    await runChangedPreview();
    const bulk = await prepareCatalog({ mode: "catalog" });
    assert.equal(bulk.json.campaign.status, "prepared", bulk.json.campaign.lastError);
    const bulkItems = await GiniChangedSyncCampaignItem.find({ campaignId: bulk.json.campaign.id }).lean();
    const canarySkus = new Set((done.json.catalogReadiness?.canary?.provenance?.skus || []).map(String));
    assert.equal(canarySkus.size, 10);
    assert.equal(
      bulkItems.some((item) => canarySkus.has(String(item.sku)) && String(item.requestedAction).startsWith("READY_TO_CREATE")),
      false,
      JSON.stringify(bulkItems.map((item) => ({ sku: item.sku, action: item.requestedAction })))
    );
    assert.equal(bulk.json.catalogReadiness.bulkExecutionEligible, true);
    await confirmCampaign(bulk.json.campaign.id);
    writes.length = 0;
    const bulkStarted = await startCampaign(bulk.json.campaign.id);
    assert.equal(bulkStarted.status, 202, JSON.stringify(bulkStarted.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const bulkDone = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(bulkDone.json.campaign.status), true, JSON.stringify(bulkDone.json.campaign));
    assert.equal(writes.filter((row) => row.method === "POST" && String(row.body || "").includes("OK-NEW-")).length, 0);
  });

  it("blocks catalog preparation while baseline adoption is running and rejects pre-adoption preview evidence", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "ADOPT-BLOCK-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await GiniBulkBaselineAdoption.create({
      merchantId: "6249",
      phase: "adoption_bulk",
      status: "running",
    });
    const running = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(running.status, 409, JSON.stringify(running.json));
    assert.equal(running.json.code, "adoption_incomplete");

    await GiniBulkBaselineAdoption.deleteMany({});
    await GiniBulkBaselineAdoptionItem.deleteMany({});
    await seedVerifiedAdoptionJob({
      status: "completed",
      finishedAt: new Date(Date.now() + 60_000),
    });
    const stale = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog_canary" } });
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    assert.equal(["stale_pre_adoption_preview", "stale_pre_adoption_catalog"].includes(stale.json.code), true);
  });

  it("keeps catalog preparation available when no baseline adoption job exists", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "NO-ADOPT-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(await GiniBulkBaselineAdoption.countDocuments({}), 0);
  });

  it("exposes canary and bulk eligibility translations in English, Kurdish, and Arabic", () => {
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of [
        "giniCanaryCreateCount",
        "giniCanaryUpdateCount",
        "giniCanaryVerifiedSuccesses",
        "giniCanaryFailures",
        "giniCanaryUnresolved",
        "giniCanaryVerificationStatus",
        "giniBulkExecutionEligibility",
        "giniBulkExecutionBlockedReasons",
        "giniAuthorizingCanaryId",
        "giniLatestCanaryAttempt",
        "giniBlockNewerCanaryRequiresReview",
        "giniBlockAdoptionReviewRequired",
      ]) {
        assert.equal(typeof translations[lang][key], "string");
        assert.equal(translations[lang][key].length > 0, true);
      }
    }
  });

  it("does not display verified_success in the UI when the canary connection does not match", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "UIMISMATCH" });
    await mapCollection();
    await authorizeBulkCatalog();
    await GiniChangedSyncCampaign.updateMany(
      { "approvalScope.mode": "catalog_canary" },
      { $set: { "canaryProvenance.connectionMerchantId": "1111" } }
    );
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.catalogReadiness.canary.verificationStatus, "not_verified");
    assert.equal(status.json.catalogReadiness.authorizingCanary.campaignId, "");
    assert.equal(status.json.catalogReadiness.bulkExecutionEligible, false);
    assert.equal(status.json.catalogReadiness.bulkBlockedReasons.includes("catalog_canary_connection_mismatch"), true);
    assert.equal(
      campaignControls(
        { status: "confirmed", approvalScope: { mode: "catalog" } },
        true,
        { catalogExecutionAuthorized: true },
        status.json.catalogReadiness
      ).start,
      false
    );
  });

  it("shows the authorizing canary separately from a newer failed attempt", async () => {
    await connectMerchant();
    const older = await insertVerifiedCanary({ createdAt: new Date(Date.now() - 60_000) });
    const newer = await insertCanaryAttempt({
      status: "failed",
      createdAt: new Date(),
      failed: true,
    });
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.catalogReadiness.authorizingCanary.campaignId, "");
    assert.equal(status.json.catalogReadiness.canary.verificationStatus, "not_verified");
    assert.equal(status.json.catalogReadiness.latestCanaryAttempt.campaignId, String(newer._id));
    assert.equal(status.json.catalogReadiness.latestCanaryAttempt.status, "failed");
    assert.equal(status.json.catalogReadiness.latestCanaryDiffers, true);
    assert.equal(status.json.catalogReadiness.bulkBlockedReasons.includes("newer_canary_requires_review"), true);
    assert.notEqual(String(older._id), String(newer._id));
  });

  it("uses the latest Changed Sync preview rather than an unrelated preview strategy", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "PREVIEW-STRATEGY-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const changed = await GiniFullSyncPreviewJob.findOne({ merchantId: "6249", strategy: "changed" }).sort({ createdAt: -1 }).lean();
    await seedVerifiedAdoptionJob({
      status: "completed",
      finishedAt: new Date(changed.finishedAt || changed.createdAt),
    });
    await runChangedPreview();
    const freshChanged = await GiniFullSyncPreviewJob.findOne({ merchantId: "6249", strategy: "changed" }).sort({ createdAt: -1 }).lean();
    await GiniFullSyncPreviewJob.create({
      merchantId: "6249",
      strategy: "full",
      status: "completed",
      complete: true,
      catalogComplete: true,
      catalogSnapshotId: "unrelated-full-snapshot",
      finishedAt: new Date(Date.now() - 120_000),
      createdAt: new Date(Date.now() + 5_000),
    });
    const readiness = await catalogReadinessStatus("6249");
    assert.equal(readiness.previewStrategy, "changed");
    assert.equal(readiness.previewJobId, String(freshChanged._id));
    assert.equal(readiness.adoptionReady, true);
    assert.equal(readiness.bulkBlockedReasons.includes("stale_pre_adoption_preview"), false);
  });

  it("rejects missing visibility evidence even when price and stock match", async () => {
    await connectMerchant();
    const missingCreate = await insertVerifiedCanary({ omitCreateVisibility: true });
    const createEval = await evaluateMixedCanarySuccess(missingCreate);
    assert.equal(createEval.ok, false);
    assert.equal(createEval.verifiedCreates, 0);
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    const missingUpdate = await insertVerifiedCanary({ omitUpdateVisibility: true });
    const updateEval = await evaluateMixedCanarySuccess(missingUpdate);
    assert.equal(updateEval.ok, false);
    assert.equal(updateEval.verifiedUpdates, 0);
    assert.equal(await findValidSuccessfulMixedCanary("6249"), null);
  });

  it("rejects creates that are unexpectedly visible", async () => {
    await connectMerchant();
    const campaign = await insertVerifiedCanary({ createVisibility: 1 });
    const evaluation = await evaluateMixedCanarySuccess(campaign);
    assert.equal(evaluation.ok, false);
    assert.equal(evaluation.verifiedCreates, 0);
    assert.equal(await findValidSuccessfulMixedCanary("6249"), null);
  });

  it("rejects updates whose existing visibility changed", async () => {
    await connectMerchant();
    const campaign = await insertVerifiedCanary({ updateBefore: 1, updateAfter: 0 });
    const evaluation = await evaluateMixedCanarySuccess(campaign);
    assert.equal(evaluation.ok, false);
    assert.equal(evaluation.verifiedUpdates, 0);
    assert.equal(await findValidSuccessfulMixedCanary("6249"), null);
  });

  it("does not authorize bulk from an older successful canary after a newer failure", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "OLDER-SUCCESS-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await insertVerifiedCanary({ createdAt: new Date(Date.now() - 60_000) });
    await insertCanaryAttempt({ status: "failed", createdAt: new Date(), failed: true });
    const prepared = await prepareCatalog({ mode: "catalog" });
    await confirmCampaign(prepared.json.campaign.id);
    writes.length = 0;
    const blocked = await startCampaign(prepared.json.campaign.id);
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "newer_canary_requires_review");
    assert.equal(writes.length, 0);
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.catalogReadiness.bulkExecutionEligible, false);
    assert.equal(status.json.catalogReadiness.canary.verificationStatus, "not_verified");
  });

  it("blocks bulk authorization while a newer canary still has unresolved remote writes", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "UNRESOLVED-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await insertVerifiedCanary({ createdAt: new Date(Date.now() - 60_000) });
    await insertCanaryAttempt({
      status: "completed_with_issues",
      createdAt: new Date(),
      unresolved: true,
    });
    const prepared = await prepareCatalog({ mode: "catalog" });
    await confirmCampaign(prepared.json.campaign.id);
    writes.length = 0;
    const blocked = await startCampaign(prepared.json.campaign.id);
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "newer_canary_requires_review");
    assert.equal(writes.length, 0);
  });

  it("keeps UI authorization consistent with the backend bulk decision", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "CONSIST" });
    await createSimpleProduct({ sku: "CONSIST-BULK", stock: 2 });
    await mapCollection();
    await authorizeBulkCatalog();
    const eligible = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(eligible.json.catalogReadiness.bulkExecutionEligible, true);
    assert.equal(eligible.json.catalogReadiness.canary.verificationStatus, "verified_success");
    assert.equal(Boolean(eligible.json.catalogReadiness.authorizingCanary.campaignId), true);
    assert.equal(eligible.json.catalogReadiness.authorizingCanary.verifiedCreates, 5);
    assert.equal(eligible.json.catalogReadiness.authorizingCanary.verifiedUpdates, 5);
    const prepared = await prepareCatalog({ mode: "catalog" });
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    const eligibleConfirmed = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(eligibleConfirmed.json.catalogReadiness.bulkExecutionEligible, true);
    assert.equal(
      campaignControls(
        { status: "confirmed", approvalScope: { mode: "catalog" } },
        true,
        { catalogExecutionAuthorized: true },
        eligibleConfirmed.json.catalogReadiness
      ).start,
      true
    );

    await GiniChangedSyncCampaign.updateMany(
      { "approvalScope.mode": "catalog_canary" },
      { $set: { "canaryProvenance.connectionMerchantId": "1111" } }
    );
    const blockedStatus = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(blockedStatus.json.catalogReadiness.bulkExecutionEligible, false);
    assert.notEqual(blockedStatus.json.catalogReadiness.canary.verificationStatus, "verified_success");
    writes.length = 0;
    const blockedStart = await startCampaign(prepared.json.campaign.id);
    assert.equal(blockedStart.status, 409, JSON.stringify(blockedStart.json));
    assert.equal(blockedStart.json.code, "catalog_canary_connection_mismatch");
    assert.equal(writes.length, 0);
    assert.equal(
      campaignControls(
        { status: "confirmed", approvalScope: { mode: "catalog" } },
        true,
        { catalogExecutionAuthorized: true },
        blockedStatus.json.catalogReadiness
      ).start,
      false
    );
  });

  it("blocks catalog preparation when baseline adoption completed with rejected products", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "ADOPT-ISSUES-NEW", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await seedVerifiedAdoptionJob({
      status: "completed_with_issues",
      finishedAt: new Date(),
      adoptedCount: 1,
      rejectedCount: 3,
    });
    const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "adoption_review_required");
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.catalogReadiness.adoptionReady, false);
    assert.equal(status.json.catalogReadiness.bulkBlockedReasons.includes("adoption_review_required"), true);
  });
});
