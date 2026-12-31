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
import { catalogReadinessStatus } from "./services/giniCatalogCanaryAuthorization.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i2-secret";

const CLIENT_ID = "gini-phase15i2-client-id";
const CLIENT_SECRET = "gini-phase15i2-client-secret";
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
let nextRemoteId = 93000;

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

async function seedMixedCatalog({ creates = 5, updates = 5, prefix = "P15I2" } = {}) {
  const created = [];
  for (let index = 1; index <= creates; index += 1) {
    created.push(await createSimpleProduct({ sku: `${prefix}-NEW-${index}`, stock: index === 1 ? 0 : 2 }));
  }
  for (let index = 1; index <= updates; index += 1) {
    const product = await createSimpleProduct({ sku: `${prefix}-UPD-${index}`, stock: 4, price: 100000 });
    await seedExistingRemote(product, {
      remoteId: 94000 + index,
      remotePrice: 70000,
      remoteStock: 1,
      visible: index === 1 ? 0 : 1,
    });
    created.push(product);
  }
  return created;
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

async function seedAdoptionJob({
  status = "completed",
  finishedAt = new Date(),
  adopted = [],
  rejected = [],
  remainingCount = 0,
  adoptedCount,
  rejectedCount,
  remoteWrites = 0,
  extraItems = [],
} = {}) {
  const pairs = [
    ...adopted.map((row) => ({ productId: String(row.productId), sku: row.sku })),
    ...rejected.map((row) => ({ productId: String(row.productId), sku: row.sku })),
  ];
  const job = await GiniBulkBaselineAdoption.create({
    merchantId: "6249",
    phase: "adoption_bulk",
    status,
    finishedAt,
    remoteWrites,
    noRemoteWrite: remoteWrites === 0,
    remainingCount,
    adoptedCount: adoptedCount ?? adopted.length,
    rejectedCount: rejectedCount ?? rejected.length,
    evidenceVersion: 1,
    scopeFingerprint: "phase15i2-scope",
    approvalScope: { scopeFingerprint: "phase15i2-scope", pairs },
    audit: [{ action: "adoption_finished", at: finishedAt }],
  });
  for (const row of adopted) {
    await GiniProductIdentity.findOneAndUpdate(
      { merchantId: "6249", brownstoreProductId: String(row.productId) },
      {
        merchantId: "6249",
        brownstoreProductId: String(row.productId),
        giniProductId: String(row.giniProductId || `gini-${row.productId}`),
        sku: row.sku,
      },
      { upsert: true }
    );
    if (row.snapshot !== false) {
      await GiniSyncSnapshot.findOneAndUpdate(
        { merchantId: "6249", brownstoreProductId: String(row.productId) },
        {
          merchantId: "6249",
          brownstoreProductId: String(row.productId),
          sku: row.sku,
          giniProductId: String(row.giniProductId || `gini-${row.productId}`),
          status: "verified",
          verifiedAt: new Date(),
        },
        { upsert: true }
      );
    }
    await GiniBulkBaselineAdoptionItem.create({
      jobId: String(job._id),
      merchantId: "6249",
      brownstoreProductId: String(row.productId),
      sku: row.sku,
      skuNormalized: String(row.sku || "").toLowerCase(),
      giniProductId: String(row.giniProductId || `gini-${row.productId}`),
      status: "adopted",
      identityPersisted: row.identityPersisted !== false,
      snapshotPersisted: row.snapshotPersisted !== false,
      result: "identity_and_snapshot",
      remoteWrites: 0,
    });
  }
  for (const row of rejected) {
    await GiniBulkBaselineAdoptionItem.create({
      jobId: String(job._id),
      merchantId: "6249",
      brownstoreProductId: String(row.productId),
      sku: row.sku,
      skuNormalized: String(row.skuNormalized || row.sku || "").toLowerCase(),
      giniProductId: String(row.giniProductId || ""),
      status: "rejected",
      rejectionReason: row.rejectionReason || "adoption_evidence_changed",
      evidenceDrift: row.evidenceDrift || { changedFields: ["remotePrice"] },
      identityPersisted: row.identityPersisted === true,
      snapshotPersisted: row.snapshotPersisted === true,
      remoteWrites: 0,
    });
  }
  for (const row of extraItems) {
    await GiniBulkBaselineAdoptionItem.create({
      jobId: String(job._id),
      merchantId: "6249",
      ...row,
    });
  }
  return GiniBulkBaselineAdoption.findById(job._id).lean();
}

async function seedCleanCompleted(finishedAt = new Date(Date.now() - 5_000)) {
  return seedAdoptionJob({
    status: "completed",
    finishedAt,
    adopted: [{ productId: "adopted-clean-1", sku: "ADOPTED-CLEAN-1" }],
  });
}

async function seedIssuesJob({ finishedAt = new Date(Date.now() - 5_000), rejected = [] } = {}) {
  return seedAdoptionJob({
    status: "completed_with_issues",
    finishedAt,
    adopted: [{ productId: "adopted-issues-1", sku: "ADOPTED-ISSUES-1" }],
    rejected: rejected.length
      ? rejected
      : [{ productId: "rejected-issues-1", sku: "REJECTED-ISSUES-1", giniProductId: "99101" }],
  });
}

async function reviewJob(job, reason = "Keep rejected products excluded") {
  return call("POST", "/api/admin/platforms/gini/baseline-adoption/review", {
    body: { confirm: true, jobId: String(job._id), reason },
  });
}

describe("Gini Phase 15I.2 safe adoption completion review and rejected product exclusion", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i2"));
    const user = await User.create({
      email: "gini-phase15i2@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i2-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniBulkBaselineAdoption.syncIndexes(),
      GiniBulkBaselineAdoptionItem.syncIndexes(),
      GiniAdoptionCompletionReview.syncIndexes(),
      GiniAdoptionRejectedRecovery.syncIndexes(),
      GiniProductIdentity.syncIndexes(),
      GiniSyncSnapshot.syncIndexes(),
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
    nextRemoteId = 93000;
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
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

  it("allows catalog preparation after a clean completed adoption with verified persisted outcomes", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "CLEAN" });
    await mapCollection();
    await seedCleanCompleted();
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const readiness = await catalogReadinessStatus("6249");
    assert.equal(readiness.adoptionReady, true);
    assert.equal(["adoption_review_verified", "catalog_canary_required"].includes(readiness.adoptionReadinessState), true);
  });

  it("blocks completed_with_issues before review and keeps rejected products excluded", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "ISSUES" });
    await mapCollection();
    await runChangedPreview();
    const job = await seedIssuesJob({ finishedAt: new Date() });
    const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "adoption_review_required");
    const status = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(status.json.review.reviewRequired, true);
    assert.equal(status.json.review.adoptionReadinessState, "adoption_review_required");
    assert.equal(status.json.job.status, "completed_with_issues");
    assert.equal(String(job.status), "completed_with_issues");
  });

  it("requires a fresh preview after a verified completed_with_issues review and then allows canary preparation", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "REVIEW" });
    await mapCollection();
    await runChangedPreview();
    const job = await seedIssuesJob({ finishedAt: new Date(Date.now() - 10_000) });
    writes.length = 0;
    const reviewed = await reviewJob(job);
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.json));
    assert.equal(reviewed.json.remoteWrites, 0);
    assert.equal(writes.length, 0);
    const stale = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog_canary" } });
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    assert.equal(["stale_pre_adoption_preview", "stale_pre_adoption_catalog"].includes(stale.json.code), true);
    const staleReady = await catalogReadinessStatus("6249");
    assert.equal(staleReady.adoptionReadinessState, "ready_for_fresh_preview");
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    assert.equal(prepared.json.campaign.approvedCreateCount, 5);
    assert.equal(prepared.json.campaign.approvedUpdateCount, 5);
    const live = await GiniBulkBaselineAdoption.findById(job._id).lean();
    assert.equal(live.status, "completed_with_issues");
    const rejected = await GiniBulkBaselineAdoptionItem.find({ jobId: String(job._id), status: "rejected" }).lean();
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].status, "rejected");
  });

  it("keeps running, paused, and interrupted adoption jobs blocked", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "OPEN" });
    await mapCollection();
    await runChangedPreview();
    for (const status of ["running", "paused", "interrupted"]) {
      await GiniBulkBaselineAdoption.deleteMany({});
      await GiniBulkBaselineAdoption.create({ merchantId: "6249", phase: "adoption_bulk", status });
      const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
      assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
      assert.equal(blocked.json.code, "adoption_incomplete");
    }
  });

  it("rejects incorrect counters and missing persisted outcomes", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "COUNT" });
    await mapCollection();
    await runChangedPreview();
    await seedAdoptionJob({
      status: "completed",
      adopted: [{ productId: "adopted-count-1", sku: "ADOPTED-COUNT-1" }],
      adoptedCount: 9,
    });
    const counters = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(counters.status, 409, JSON.stringify(counters.json));
    assert.equal(counters.json.code, "adoption_incomplete");

    await GiniBulkBaselineAdoption.deleteMany({});
    await GiniBulkBaselineAdoptionItem.deleteMany({});
    const missing = await seedCleanCompleted();
    await GiniBulkBaselineAdoptionItem.deleteMany({ jobId: String(missing._id) });
    const outcomes = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(outcomes.status, 409, JSON.stringify(outcomes.json));
    assert.equal(outcomes.json.code, "adoption_incomplete");
  });

  it("rejects partial identity or snapshot persistence", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "PART" });
    await mapCollection();
    await runChangedPreview();
    await seedAdoptionJob({
      status: "completed",
      adopted: [{ productId: "adopted-part-1", sku: "ADOPTED-PART-1", identityPersisted: false }],
    });
    const missingIdentity = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(missingIdentity.status, 409);
    assert.equal(missingIdentity.json.code, "adoption_incomplete");

    await GiniBulkBaselineAdoption.deleteMany({});
    await GiniBulkBaselineAdoptionItem.deleteMany({});
    await GiniProductIdentity.deleteMany({});
    await GiniSyncSnapshot.deleteMany({});
    await seedAdoptionJob({
      status: "completed_with_issues",
      adopted: [{ productId: "adopted-part-2", sku: "ADOPTED-PART-2" }],
      rejected: [{ productId: "rejected-part-2", sku: "REJECTED-PART-2", identityPersisted: true }],
    });
    const partialReject = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(partialReject.status, 409);
    assert.equal(["adoption_incomplete", "adoption_partial_persistence"].includes(partialReject.json.code), true);
  });

  it("rejects missing or invalid review evidence and invalidates approval when rejection scope changes", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "EVID" });
    await mapCollection();
    await runChangedPreview();
    const job = await seedIssuesJob();
    const reviewed = await reviewJob(job);
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.json));
    await GiniAdoptionCompletionReview.deleteMany({});
    await runChangedPreview();
    const missing = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(missing.status, 409);
    assert.equal(missing.json.code, "adoption_review_required");

    const again = await reviewJob(job);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    await GiniAdoptionCompletionReview.updateMany({}, { $set: { status: "invalid" } });
    const invalid = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(invalid.status, 409);
    assert.equal(invalid.json.code, "adoption_review_invalid");

    await GiniAdoptionCompletionReview.updateMany({}, { $set: { status: "verified" } });
    await GiniBulkBaselineAdoptionItem.updateOne(
      { jobId: String(job._id), status: "rejected" },
      { $set: { rejectionReason: "ownership_conflict" } }
    );
    const changed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(changed.status, 409);
    assert.equal(changed.json.code, "adoption_review_invalid");
  });

  it("protects review authorization across merchant and connection changes", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "XMERCH" });
    await mapCollection();
    const job = await seedIssuesJob();
    const reviewed = await reviewJob(job);
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.json));
    await GiniAdoptionCompletionReview.updateMany({}, { $set: { connectionMerchantId: "7777" } });
    await runChangedPreview();
    const blocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "adoption_review_invalid");

    await GiniAdoptionCompletionReview.updateMany({}, { $set: { connectionMerchantId: "6249", merchantId: "8888" } });
    const cross = await catalogReadinessStatus("6249");
    assert.equal(cross.adoptionReady, false);
    assert.equal(cross.bulkBlockedReasons.includes("adoption_review_required") || cross.bulkBlockedReasons.includes("adoption_review_invalid"), true);
  });

  it("prevents rejected SKU create and update, including a replacement product with the same normalized SKU", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "EXCL" });
    const rejectedCreate = await createSimpleProduct({ sku: "REJECT-CREATE", stock: 2 });
    const rejectedUpdate = await createSimpleProduct({ sku: "REJECT-UPDATE", stock: 4 });
    remoteProducts.push({
      id: 95001,
      sku: rejectedUpdate.itemCode,
      name: rejectedUpdate.itemCode,
      description: "Local description for gini catalog product",
      price: 70000,
      quantity: 1,
      is_visible: 1,
      category_id: 3,
      subcategory_id: 12,
      image: "https://cdn.example/cover.jpg",
      images: ["https://cdn.example/cover.jpg"],
      variants: [],
    });
    remoteProducts.push({
      id: 95002,
      sku: "REJECT-CREATE",
      name: "REJECT-CREATE",
      description: "Local description for gini catalog product",
      price: 10,
      quantity: 1,
      is_visible: 1,
      category_id: 3,
      subcategory_id: 12,
      image: "https://cdn.example/cover.jpg",
      images: ["https://cdn.example/cover.jpg"],
      variants: [],
    });
    await mapCollection();
    const job = await seedIssuesJob({
      rejected: [
        { productId: String(rejectedCreate._id), sku: "REJECT-CREATE", giniProductId: "95002" },
        { productId: String(rejectedUpdate._id), sku: "REJECT-UPDATE", giniProductId: "95001" },
      ],
    });
    const reviewed = await reviewJob(job);
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.json));
    await Product.deleteOne({ _id: rejectedCreate._id });
    const replacement = await createSimpleProduct({ sku: "reject-create", stock: 3 });
    await runChangedPreview();
    const preview = await GiniFullSyncPreviewJob.findOne({ merchantId: "6249", strategy: "changed" }).sort({ createdAt: -1 }).lean();
    const blockedCreate = await GiniFullSyncPreviewResult.findOne({
      jobId: String(preview._id),
      brownstoreProductId: String(replacement._id),
    }).lean();
    const blockedUpdate = await GiniFullSyncPreviewResult.findOne({
      jobId: String(preview._id),
      brownstoreProductId: String(rejectedUpdate._id),
    }).lean();
    assert.equal(blockedCreate.proposedAction, "BLOCKED");
    assert.equal(blockedCreate.primaryBlocker, "adoption_rejected_excluded");
    assert.equal(blockedUpdate.proposedAction, "BLOCKED");
    assert.equal(blockedUpdate.primaryBlocker, "adoption_rejected_excluded");
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: prepared.json.campaign.id }).lean();
    assert.equal(items.some((row) => ["REJECT-CREATE", "reject-create", "REJECT-UPDATE"].includes(row.sku)), false);
    assert.equal(items.filter((row) => String(row.requestedAction || "").startsWith("READY_TO_CREATE")).length, 5);
    assert.equal(items.filter((row) => String(row.requestedAction || "").startsWith("READY_TO_UPDATE")).length, 5);
  });

  it("excludes rejected products from canary and bulk preparation", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ creates: 6, updates: 6, prefix: "BULKEX" });
    const rejected = await createSimpleProduct({ sku: "BULKEX-REJECT", stock: 2 });
    await mapCollection();
    const job = await seedIssuesJob({
      rejected: [{ productId: String(rejected._id), sku: rejected.itemCode }],
    });
    assert.equal((await reviewJob(job)).status, 200);
    await runChangedPreview();
    const canary = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(canary.json.campaign.status, "prepared", canary.json.campaign.lastError);
    const canaryItems = await GiniChangedSyncCampaignItem.find({ campaignId: canary.json.campaign.id }).lean();
    assert.equal(canaryItems.some((row) => row.sku === "BULKEX-REJECT"), false);
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare/cancel");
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
    await runChangedPreview();
    const bulk = await prepareCatalog({ mode: "catalog" });
    assert.equal(bulk.json.campaign.status, "prepared", bulk.json.campaign.lastError);
    const bulkItems = await GiniChangedSyncCampaignItem.find({ campaignId: bulk.json.campaign.id }).lean();
    assert.equal(bulkItems.some((row) => row.sku === "BULKEX-REJECT"), false);
  });

  it("enforces rejected-product exclusion during confirmation, start, resume, and live pre-write revalidation", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "LIVE" });
    await mapCollection();
    const job = await seedIssuesJob();
    assert.equal((await reviewJob(job)).status, 200);
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const item = await GiniChangedSyncCampaignItem.findOne({ campaignId: prepared.json.campaign.id }).lean();
    await GiniChangedSyncCampaignItem.updateOne({ _id: item._id }, { $set: { sku: "REJECTED-ISSUES-1", skuNormalized: "rejected-issues-1" } });
    const confirmBlocked = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmBlocked.status, 409, JSON.stringify(confirmBlocked.json));
    assert.equal(confirmBlocked.json.code, "adoption_rejected_excluded");

    await GiniChangedSyncCampaignItem.updateOne({ _id: item._id }, { $set: { sku: item.sku, skuNormalized: String(item.skuNormalized || item.sku).toLowerCase() } });
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    await GiniChangedSyncCampaignItem.updateOne({ _id: item._id }, { $set: { sku: "REJECTED-ISSUES-1", skuNormalized: "rejected-issues-1" } });
    writes.length = 0;
    const startBlocked = await startCampaign(prepared.json.campaign.id);
    assert.equal(startBlocked.status, 409, JSON.stringify(startBlocked.json));
    assert.equal(startBlocked.json.code, "adoption_rejected_excluded");
    assert.equal(writes.length, 0);

    await GiniChangedSyncCampaign.updateOne({ _id: prepared.json.campaign.id }, { $set: { status: "paused" } });
    const resumeBlocked = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: prepared.json.campaign.id },
    });
    assert.equal(resumeBlocked.status, 409, JSON.stringify(resumeBlocked.json));
    assert.equal(resumeBlocked.json.code, "adoption_rejected_excluded");

    await GiniChangedSyncCampaignItem.updateOne({ _id: item._id }, { $set: { sku: item.sku, skuNormalized: String(item.skuNormalized || item.sku).toLowerCase() } });
    await GiniChangedSyncCampaign.updateOne({ _id: prepared.json.campaign.id }, { $set: { status: "confirmed" } });
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    setGiniChangedCampaignExecutionGate(async () => {
      await held;
      return "";
    });
    writes.length = 0;
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const liveCampaign = await GiniChangedSyncCampaign.findById(prepared.json.campaign.id).lean();
      if (liveCampaign?.status === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await GiniChangedSyncCampaignItem.updateOne(
      { _id: item._id },
      { $set: { sku: "REJECTED-ISSUES-1", skuNormalized: "rejected-issues-1" } }
    );
    release();
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const liveItem = await GiniChangedSyncCampaignItem.findById(item._id).lean();
    const liveCampaign = await GiniChangedSyncCampaign.findById(prepared.json.campaign.id).lean();
    const fullSyncItem = await GiniFullSyncItem.findOne({ brownstoreProductId: String(item.brownstoreProductId) }).sort({ createdAt: -1 }).lean();
    assert.equal(writes.length, 0);
    assert.equal(
      ["blocked", "failed", "requires_revalidation"].includes(liveItem.status) ||
        liveItem.reason === "adoption_rejected_excluded" ||
        fullSyncItem?.reason === "adoption_rejected_excluded" ||
        String(liveCampaign?.lastError || "").includes("adoption_rejected_excluded") ||
        String(liveCampaign?.lastError || "").includes("remains excluded after baseline adoption rejection"),
      true,
      JSON.stringify({ liveItem, liveCampaign, fullSyncItem })
    );
  });

  it("recovers a rejected product only through the separate verified recovery workflow", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "RECOVER-REJ", stock: 4 });
    await mapCollection();
    remoteProducts.push({
      id: 96001,
      sku: product.itemCode,
      name: product.itemCode,
      description: "Local description for gini catalog product",
      price: 10,
      quantity: 1,
      is_visible: 1,
      category_id: 3,
      subcategory_id: 12,
      image: "https://cdn.example/cover.jpg",
      images: ["https://cdn.example/cover.jpg"],
      variants: [],
    });
    const failedPilot = await GiniBulkBaselineAdoption.create({
      merchantId: "6249",
      phase: "adoption_pilot",
      status: "completed_with_issues",
      rejectedCount: 5,
      adoptedCount: 0,
      scopeFingerprint: "pilot-scope",
      approvalScope: { scopeFingerprint: "pilot-scope", pairs: [{ productId: "pilot-1", sku: "PILOT-1" }] },
      audit: [{ action: "pilot_finished" }],
    });
    const job = await seedIssuesJob({
      rejected: [{ productId: String(product._id), sku: product.itemCode, giniProductId: "96001" }],
    });
    const original = await GiniBulkBaselineAdoption.findById(job._id).lean();
    const reviewed = await reviewJob(job);
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.json));
    writes.length = 0;
    const recovered = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: {
        confirm: true,
        reason: "Fresh live ownership verified",
        productIds: [String(product._id)],
        skus: [product.itemCode],
      },
    });
    assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
    assert.equal(recovered.json.remoteWrites, 0);
    assert.equal(writes.length, 0);
    const identity = await GiniProductIdentity.findOne({ merchantId: "6249", brownstoreProductId: String(product._id) }).lean();
    assert.equal(Boolean(identity?.giniProductId), true);
    const originalAfter = await GiniBulkBaselineAdoption.findById(job._id).lean();
    assert.equal(originalAfter.status, "completed_with_issues");
    assert.equal(originalAfter.scopeFingerprint, original.scopeFingerprint);
    const rejectedItem = await GiniBulkBaselineAdoptionItem.findOne({ jobId: String(job._id), brownstoreProductId: String(product._id) }).lean();
    assert.equal(rejectedItem.status, "rejected");
    const duplicate = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: {
        confirm: true,
        reason: "Retry recovery",
        productIds: [String(product._id)],
        skus: [product.itemCode],
      },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.code, "recovery_already_verified");
    assert.equal(await GiniBaselineAdoption.countDocuments({ brownstoreProductId: String(product._id), status: "adopted" }) <= 1, true);
    const pilotAfter = await GiniBulkBaselineAdoption.findById(failedPilot._id).lean();
    assert.equal(pilotAfter.status, "completed_with_issues");
    assert.equal(pilotAfter.scopeFingerprint, "pilot-scope");
    assert.equal((pilotAfter.audit || []).length, 1);
  });

  it("preserves original job records, 15I.1 canary protections, and execution-gate isolation", async () => {
    await connectMerchant();
    await recordBackup();
    await seedMixedCatalog({ prefix: "GATE" });
    await mapCollection();
    await runChangedPreview();
    const job = await seedIssuesJob();
    const before = await GiniBulkBaselineAdoption.findById(job._id).lean();
    const unauth = await call("POST", "/api/admin/platforms/gini/baseline-adoption/review", {
      auth: false,
      body: { confirm: true, jobId: String(job._id), reason: "nope" },
    });
    assert.equal(unauth.status, 401);
    const first = await reviewJob(job);
    const second = await reviewJob(job, "Repeat the same review");
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(String(second.json.review._id), String(first.json.review._id));
    assert.equal(second.json.idempotent, true);
    const after = await GiniBulkBaselineAdoption.findById(job._id).lean();
    assert.equal(after.status, "completed_with_issues");
    assert.equal(after.scopeFingerprint, before.scopeFingerprint);
    assert.equal((after.audit || []).length, (before.audit || []).length);

    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
      delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
      const isolated = await reviewJob(job, "Review stays independent of execution gates");
      assert.equal(isolated.status, 200, JSON.stringify(isolated.json));
      const recoveryBlocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
        body: {
          confirm: true,
          reason: "Should stay gated",
          productIds: ["rejected-issues-1"],
          skus: ["REJECTED-ISSUES-1"],
        },
      });
      assert.equal(recoveryBlocked.status, 403);
      assert.equal(recoveryBlocked.json.code, "baseline_adoption_not_authorized");
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
    }

    await runChangedPreview();
    const canary = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(canary.json.campaign.approvedCreateCount, 5);
    assert.equal(canary.json.campaign.approvedUpdateCount, 5);
    await confirmCampaign(canary.json.campaign.id);
    const bulk = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: { mode: "catalog" } });
    if (bulk.status === 202) await waitForGiniChangedCampaignPreparation();
    const bulkStatus = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    if (bulkStatus.json.campaign?.status === "prepared" && bulkStatus.json.campaign?.approvalScope?.mode === "catalog") {
      await confirmCampaign(bulkStatus.json.campaign.id);
      writes.length = 0;
      const blocked = await startCampaign(bulkStatus.json.campaign.id);
      assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
      assert.equal(blocked.json.code, "catalog_canary_required");
      assert.equal(writes.length, 0);
    } else {
      const readiness = await catalogReadinessStatus("6249");
      assert.equal(readiness.bulkExecutionEligible, false);
      assert.equal(readiness.bulkBlockedReasons.includes("catalog_canary_required"), true);
    }
  });

  it("exposes English, Kurdish, and Arabic review translations", () => {
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of [
        "giniAdoptionReviewTitle",
        "giniAdoptionReviewSubmit",
        "giniAdoptionRecoverySubmit",
        "giniBlockAdoptionReviewInvalid",
        "giniBlockAdoptionRejectedExcluded",
        "giniChangedSyncReadiness",
      ]) {
        assert.equal(Boolean(translations[lang][key]), true, `${lang}.${key}`);
      }
    }
    const panel = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniBulkBaselineAdoption.jsx", import.meta.url), "utf8");
    assert.match(panel, /reviewGiniBulkBaselineAdoption/);
    assert.match(panel, /recoverGiniRejectedAdoptionProducts/);
    assert.doesNotMatch(panel, /startGiniChangedSyncCampaign/);
  });
});
