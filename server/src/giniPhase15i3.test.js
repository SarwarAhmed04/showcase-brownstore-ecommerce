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
import { GiniAdoptionRejectedRepair } from "./models/GiniAdoptionRejectedRepair.js";
import { GiniProductWriteLock } from "./models/GiniProductWriteLock.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation } from "./services/giniChangedSyncCampaign.js";
import { waitForGiniChangedCampaignExecution } from "./services/giniChangedSyncCampaignExecution.js";
import { acquireGiniProductWriteLock, resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";
import { catalogReadinessStatus } from "./services/giniCatalogCanaryAuthorization.js";
import {
  adoptionQueryMetrics,
  getAdoptionCompletionReviewStatus,
  loadRejectedAdoptionExclusionContext,
  matchRejectedAdoptionExclusion,
  resetAdoptionQueryMetrics,
  setRejectedAdoptionRecoveryAuditFail,
  setRejectedAdoptionRecoveryCrashAt,
  validateAdoptionJobOutcomes,
} from "./services/giniAdoptionCompletionReview.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i3-secret";

const CLIENT_ID = "gini-phase15i3-client-id";
const CLIENT_SECRET = "gini-phase15i3-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let nextRemoteId = 97000;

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

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function seedAdoptionJob({ status = "completed_with_issues", adopted = [], rejected = [], remainingCount = 0 } = {}) {
  const pairs = [
    ...adopted.map((row) => ({ productId: String(row.productId), sku: row.sku })),
    ...rejected.map((row) => ({ productId: String(row.productId), sku: row.sku })),
  ];
  const job = await GiniBulkBaselineAdoption.create({
    merchantId: "6249",
    phase: "adoption_bulk",
    status,
    finishedAt: new Date(Date.now() - 5_000),
    remoteWrites: 0,
    noRemoteWrite: true,
    remainingCount,
    adoptedCount: adopted.length,
    rejectedCount: rejected.length,
    evidenceVersion: 1,
    scopeFingerprint: "phase15i3-scope",
    approvalScope: { scopeFingerprint: "phase15i3-scope", pairs },
    audit: [{ action: "adoption_finished" }],
  });
  for (const row of adopted) {
    await GiniProductIdentity.findOneAndUpdate(
      { merchantId: "6249", brownstoreProductId: String(row.productId) },
      { merchantId: "6249", brownstoreProductId: String(row.productId), giniProductId: String(row.giniProductId || `gini-${row.productId}`), sku: row.sku },
      { upsert: true }
    );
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
    await GiniBulkBaselineAdoptionItem.create({
      jobId: String(job._id),
      merchantId: "6249",
      brownstoreProductId: String(row.productId),
      sku: row.sku,
      skuNormalized: String(row.sku || "").toLowerCase(),
      giniProductId: String(row.giniProductId || `gini-${row.productId}`),
      status: "adopted",
      identityPersisted: true,
      snapshotPersisted: true,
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
  return GiniBulkBaselineAdoption.findById(job._id).lean();
}

async function reviewJob(job, reason = "Keep rejected products excluded") {
  return call("POST", "/api/admin/platforms/gini/baseline-adoption/review", {
    body: { confirm: true, jobId: String(job._id), reason },
  });
}

function remoteRow(product, remoteId, { price = 10, quantity = 1 } = {}) {
  return {
    id: remoteId,
    sku: product.itemCode,
    name: product.itemCode,
    description: "Local description for gini catalog product",
    price,
    quantity,
    is_visible: 1,
    category_id: 3,
    subcategory_id: 12,
    image: "https://cdn.example/cover.jpg",
    images: ["https://cdn.example/cover.jpg"],
    variants: [],
  };
}

describe("Gini Phase 15I.3 safety corrections and scalable readiness", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i3"));
    const user = await User.create({
      email: "gini-phase15i3@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i3-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniBulkBaselineAdoption.syncIndexes(),
      GiniBulkBaselineAdoptionItem.syncIndexes(),
      GiniAdoptionCompletionReview.syncIndexes(),
      GiniAdoptionRejectedRecovery.syncIndexes(),
      GiniAdoptionRejectedRepair.syncIndexes(),
      GiniProductIdentity.syncIndexes(),
      GiniSyncSnapshot.syncIndexes(),
      GiniProductWriteLock.syncIndexes(),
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
    nextRemoteId = 97000;
    setRejectedAdoptionRecoveryCrashAt("");
    setRejectedAdoptionRecoveryAuditFail(false);
    resetAdoptionQueryMetrics();
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED;
    delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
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
      GiniAdoptionRejectedRepair.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("blocks Sync One create and update for rejected products and replacement SKUs before review", async () => {
    await connectMerchant();
    await recordBackup();
    const rejectedCreate = await createSimpleProduct({ sku: "SYNC-REJ-CREATE", stock: 2 });
    const rejectedUpdate = await createSimpleProduct({ sku: "SYNC-REJ-UPDATE", stock: 4 });
    remoteProducts.push(remoteRow(rejectedUpdate, 97101));
    await mapCollection();
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-sync-1", sku: "ADOPTED-SYNC-1" }],
      rejected: [
        { productId: String(rejectedCreate._id), sku: rejectedCreate.itemCode },
        { productId: String(rejectedUpdate._id), sku: rejectedUpdate.itemCode, giniProductId: "97101" },
      ],
    });
    writes.length = 0;
    const createPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(rejectedCreate._id), mode: "create_new" },
    });
    assert.equal(createPreview.status, 409, JSON.stringify(createPreview.json));
    assert.equal(createPreview.json.code, "adoption_rejected_excluded");
    const updatePreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(rejectedUpdate._id), mode: "update_existing" },
    });
    assert.equal(updatePreview.status, 409, JSON.stringify(updatePreview.json));
    assert.equal(updatePreview.json.code, "adoption_rejected_excluded");
    await Product.deleteOne({ _id: rejectedCreate._id });
    const replacement = await createSimpleProduct({ sku: "sync-rej-create", stock: 3 });
    const replacementPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(replacement._id), mode: "create_new" },
    });
    assert.equal(replacementPreview.status, 409, JSON.stringify(replacementPreview.json));
    assert.equal(replacementPreview.json.code, "adoption_rejected_excluded");
    assert.equal(writes.length, 0);
    assert.equal((await GiniBulkBaselineAdoption.findById(job._id).lean()).status, "completed_with_issues");
  });

  it("enforces Full Sync exclusion for unresolved rejected products", async () => {
    await connectMerchant();
    await recordBackup();
    const rejected = await createSimpleProduct({ sku: "FULL-REJ", stock: 2 });
    await mapCollection();
    await seedAdoptionJob({
      adopted: [{ productId: "adopted-full-1", sku: "ADOPTED-FULL-1" }],
      rejected: [{ productId: String(rejected._id), sku: rejected.itemCode }],
    });
    const { rejectedAdoptionExclusionMatch } = await import("./services/giniAdoptionCompletionReview.js");
    const match = await rejectedAdoptionExclusionMatch("6249", { productId: String(rejected._id), sku: rejected.itemCode });
    assert.equal(match.excluded, true);
    const source = fs.readFileSync(new URL("./services/giniFullSync.js", import.meta.url), "utf8");
    assert.match(source, /adoption_rejected_excluded/);
  });

  it("repairs partial persistence without a prior review and then requires a fresh review", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "REPAIR-REJ", stock: 4 });
    await mapCollection();
    remoteProducts.push(remoteRow(product, 97201));
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-repair-1", sku: "ADOPTED-REPAIR-1" }],
      rejected: [{ productId: String(product._id), sku: product.itemCode, giniProductId: "97201", identityPersisted: true }],
    });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "97201",
      sku: product.itemCode,
    });
    const blockedReview = await reviewJob(job);
    assert.equal(blockedReview.status, 409);
    assert.equal(blockedReview.json.code, "adoption_partial_persistence");
    const status = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(status.json.review.countersVerified, false);
    assert.equal(status.json.review.repairRequired, true);
    writes.length = 0;
    const repaired = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-repair", {
      body: { confirm: true, reason: "Reconcile leftover identity", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(repaired.status, 200, JSON.stringify(repaired.json));
    assert.equal(repaired.json.remoteWrites, 0);
    assert.equal(writes.length, 0);
    const item = await GiniBulkBaselineAdoptionItem.findOne({ jobId: String(job._id), brownstoreProductId: String(product._id) }).lean();
    assert.equal(item.status, "rejected");
    assert.equal(item.identityPersisted, true);
    const afterRepair = await getAdoptionCompletionReviewStatus("6249");
    assert.equal(afterRepair.adoptionReadinessState, "adoption_review_required");
    const reviewed = await reviewJob(job);
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.json));
    const original = await GiniBulkBaselineAdoption.findById(job._id).lean();
    assert.equal(original.scopeFingerprint, "phase15i3-scope");
  });

  it("blocks repair when live ownership conflicts", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "REPAIR-CONFLICT", stock: 4 });
    await mapCollection();
    remoteProducts.push(remoteRow(product, 97211));
    await seedAdoptionJob({
      adopted: [{ productId: "adopted-repair-2", sku: "ADOPTED-REPAIR-2" }],
      rejected: [{ productId: String(product._id), sku: product.itemCode, giniProductId: "97211", identityPersisted: true }],
    });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "99999",
      sku: product.itemCode,
    });
    const repaired = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-repair", {
      body: { confirm: true, reason: "Conflict", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(repaired.status, 409, JSON.stringify(repaired.json));
    assert.equal(["repair_ownership_unverified", "recovery_ownership_unverified"].includes(repaired.json.code) || repaired.json.code === "repair_ownership_unverified", true);
  });

  it("prevents concurrent recovery and conflicts with another worker lock", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "LOCK-REJ", stock: 4 });
    await mapCollection();
    remoteProducts.push(remoteRow(product, 97301));
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-lock-1", sku: "ADOPTED-LOCK-1" }],
      rejected: [{ productId: String(product._id), sku: product.itemCode, giniProductId: "97301" }],
    });
    assert.equal((await reviewJob(job)).status, 200);
    await acquireGiniProductWriteLock({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      sku: product.itemCode,
      owner: "sync_one:other",
    });
    const blocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "Locked", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "concurrent_write");
    await resetGiniProductWriteLocks();
    const body = { confirm: true, reason: "Concurrent recovery", productIds: [String(product._id)], skus: [product.itemCode] };
    const first = call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", { body });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", { body });
    const results = await Promise.all([first, second]);
    const statuses = results.map((row) => row.status).sort();
    assert.equal(statuses.includes(200), true, JSON.stringify(results));
    assert.equal(statuses.includes(409), true, JSON.stringify(results));
    assert.equal(await GiniAdoptionRejectedRecovery.countDocuments({ brownstoreProductId: String(product._id), status: "verified" }), 1);
  });

  it("reconciles crashes after identity persistence, snapshot persistence, and audit failure", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "CRASH-REJ", stock: 4 });
    await mapCollection();
    remoteProducts.push(remoteRow(product, 97401));
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-crash-1", sku: "ADOPTED-CRASH-1" }],
      rejected: [{ productId: String(product._id), sku: product.itemCode, giniProductId: "97401" }],
    });
    assert.equal((await reviewJob(job)).status, 200);
    setRejectedAdoptionRecoveryCrashAt("identity");
    const crashed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "Crash after identity", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(crashed.status, 500, JSON.stringify(crashed.json));
    const interrupted = await GiniAdoptionRejectedRecovery.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(["intent", "interrupted"].includes(interrupted.status), true);
    const unresolved = await getAdoptionCompletionReviewStatus("6249");
    assert.equal(unresolved.validation.reason, "adoption_recovery_unresolved");
    writes.length = 0;
    const resumed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "Reconcile identity crash", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    assert.equal(writes.length, 0);
    assert.equal((await GiniBulkBaselineAdoptionItem.findOne({ jobId: String(job._id), brownstoreProductId: String(product._id) }).lean()).status, "rejected");

    const product2 = await createSimpleProduct({ sku: "CRASH-SNAP", stock: 4 });
    remoteProducts.push(remoteRow(product2, 97402, { price: 100000, quantity: 4 }));
    await GiniAdoptionRejectedRecovery.deleteMany({});
    await GiniAdoptionCompletionReview.deleteMany({});
    await GiniBulkBaselineAdoption.deleteMany({});
    await GiniBulkBaselineAdoptionItem.deleteMany({});
    const job2 = await seedAdoptionJob({
      adopted: [{ productId: "adopted-crash-2", sku: "ADOPTED-CRASH-2" }],
      rejected: [{ productId: String(product2._id), sku: product2.itemCode, giniProductId: "97402" }],
    });
    assert.equal((await reviewJob(job2)).status, 200);
    setRejectedAdoptionRecoveryCrashAt("snapshot");
    const snapCrash = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "Crash after snapshot", productIds: [String(product2._id)], skus: [product2.itemCode] },
    });
    assert.equal(snapCrash.status, 500, JSON.stringify(snapCrash.json));
    const snapResume = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "Reconcile snapshot crash", productIds: [String(product2._id)], skus: [product2.itemCode] },
    });
    assert.equal(snapResume.status, 200, JSON.stringify(snapResume.json));

    const product3 = await createSimpleProduct({ sku: "CRASH-AUDIT", stock: 4 });
    remoteProducts.push(remoteRow(product3, 97403));
    await GiniAdoptionRejectedRecovery.deleteMany({});
    await GiniAdoptionCompletionReview.deleteMany({});
    await GiniBulkBaselineAdoption.deleteMany({});
    await GiniBulkBaselineAdoptionItem.deleteMany({});
    const job3 = await seedAdoptionJob({
      adopted: [{ productId: "adopted-crash-3", sku: "ADOPTED-CRASH-3" }],
      rejected: [{ productId: String(product3._id), sku: product3.itemCode, giniProductId: "97403" }],
    });
    assert.equal((await reviewJob(job3)).status, 200);
    setRejectedAdoptionRecoveryAuditFail(true);
    const auditFail = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "Audit fail", productIds: [String(product3._id)], skus: [product3.itemCode] },
    });
    assert.equal(auditFail.status, 500, JSON.stringify(auditFail.json));
    const auditResume = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "Reconcile audit", productIds: [String(product3._id)], skus: [product3.itemCode] },
    });
    assert.equal(auditResume.status, 200, JSON.stringify(auditResume.json));
    assert.equal(writes.length, 0);
  });

  it("does not let a failed read-only recovery preview invalidate a verified bulk review", async () => {
    await connectMerchant();
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-preview-1", sku: "ADOPTED-PREVIEW-1" }],
      rejected: [{ productId: "rejected-preview-1", sku: "REJECTED-PREVIEW-1" }],
    });
    assert.equal((await reviewJob(job)).status, 200);
    await GiniBulkBaselineAdoption.create({
      merchantId: "6249",
      phase: "recovery_preview",
      status: "failed",
      lastError: "read-only preview failed",
    });
    const status = await getAdoptionCompletionReviewStatus("6249");
    assert.equal(status.adoptionReadinessState, "adoption_review_verified");
    const failedPreview = await GiniBulkBaselineAdoption.findOne({ phase: "recovery_preview" }).lean();
    assert.equal(failedPreview.status, "failed");
  });

  it("reuses one exclusion context and does not reload the full adoption scope per product", async () => {
    await connectMerchant();
    const rejected = [];
    for (let index = 1; index <= 8; index += 1) {
      rejected.push({ productId: `rej-${index}`, sku: `REJ-${index}` });
    }
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-perf-1", sku: "ADOPTED-PERF-1" }],
      rejected,
    });
    resetAdoptionQueryMetrics();
    await validateAdoptionJobOutcomes(job);
    assert.equal(adoptionQueryMetrics.fullItemLoads, 1);
    assert.equal(adoptionQueryMetrics.identityBatchQueries <= 2, true);
    resetAdoptionQueryMetrics();
    const context = await loadRejectedAdoptionExclusionContext("6249");
    for (let index = 1; index <= 8; index += 1) {
      const match = matchRejectedAdoptionExclusion(context, { productId: `rej-${index}`, sku: `REJ-${index}` });
      assert.equal(match.excluded, true);
    }
    assert.equal(adoptionQueryMetrics.exclusionContextLoads, 1);
    assert.equal(adoptionQueryMetrics.fullItemLoads, 0);
    await GiniBulkBaselineAdoptionItem.updateOne({ jobId: String(job._id), brownstoreProductId: "rej-1" }, { $set: { rejectionReason: "changed" } });
    const invalidated = await getAdoptionCompletionReviewStatus("6249");
    assert.equal(["adoption_review_required", "adoption_review_invalid"].includes(invalidated.adoptionReadinessState), true);
  });

  it("marks UI counters unverified and exposes repair translations", async () => {
    await connectMerchant();
    await seedAdoptionJob({
      status: "completed",
      adopted: [{ productId: "adopted-ui-1", sku: "ADOPTED-UI-1" }],
      rejected: [],
    });
    await GiniBulkBaselineAdoption.updateMany({}, { $set: { adoptedCount: 9 } });
    const status = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(status.json.review.countersVerified, false);
    assert.equal(status.json.review.approvedCount, null);
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of [
        "giniAdoptionReviewCountersUnverified",
        "giniAdoptionRepairSubmit",
        "giniBlockAdoptionPartialPersistence",
        "giniBlockAdoptionRecoveryUnresolved",
        "giniBlockAdoptionRejectedExcluded",
      ]) {
        assert.equal(Boolean(translations[lang][key]), true, `${lang}.${key}`);
      }
    }
    const panel = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniBulkBaselineAdoption.jsx", import.meta.url), "utf8");
    assert.match(panel, /countersVerified === false/);
    assert.match(panel, /repairGiniRejectedAdoptionPersistence/);
  });

  it("preserves original adoption records, independent gates, and zero remote writes during repair", async () => {
    await connectMerchant();
    await recordBackup();
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-gate-1", sku: "ADOPTED-GATE-1" }],
      rejected: [{ productId: "rejected-gate-1", sku: "REJECTED-GATE-1", identityPersisted: true }],
    });
    const before = await GiniBulkBaselineAdoption.findById(job._id).lean();
    const previousEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
      const blocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-repair", {
        body: { confirm: true, reason: "gated", productIds: ["rejected-gate-1"], skus: ["REJECTED-GATE-1"] },
      });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.json.code, "baseline_adoption_not_authorized");
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
    }
    const after = await GiniBulkBaselineAdoption.findById(job._id).lean();
    assert.equal(after.scopeFingerprint, before.scopeFingerprint);
    assert.equal(after.status, "completed_with_issues");
    const readiness = await catalogReadinessStatus("6249");
    assert.equal(readiness.adoptionReady, false);
  });

  it("uses the production adoption item collection name and coalesces overlapping readiness loads", async () => {
    assert.equal(GiniBulkBaselineAdoptionItem.collection.collectionName, "ginibulkbaselineadoptionitems");
    assert.equal(GiniAdoptionCompletionReview.collection.collectionName, "giniadoptioncompletionreviews");
    assert.equal(GiniAdoptionRejectedRecovery.collection.collectionName, "giniadoptionrejectedrecoveries");
    assert.equal(GiniAdoptionRejectedRepair.collection.collectionName, "giniadoptionrejectedrepairs");
    assert.equal(GiniProductWriteLock.collection.collectionName, "giniproductwritelocks");
    await connectMerchant();
    const adopted = [];
    for (let index = 1; index <= 21; index += 1) {
      adopted.push({ productId: `adopted-coal-${index}`, sku: `ADOPTED-COAL-${index}` });
    }
    await seedAdoptionJob({
      adopted,
      rejected: [{ productId: "rejected-coal-1", sku: "REJECTED-COAL-1" }],
    });
    resetAdoptionQueryMetrics();
    const results = await Promise.all([
      getAdoptionCompletionReviewStatus("6249"),
      getAdoptionCompletionReviewStatus("6249"),
      getAdoptionCompletionReviewStatus("6249"),
      getAdoptionCompletionReviewStatus("6249"),
    ]);
    assert.equal(results.every((row) => row.adoptionReadinessState === "adoption_review_required"), true);
    assert.equal(adoptionQueryMetrics.validationRuns, 1);
    assert.equal(adoptionQueryMetrics.coalescedReadinessWaits >= 1, true);
    const status = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(status.status, 200, JSON.stringify(status.json));
    assert.equal((status.json.job.approvalScope?.pairs || []).length, 0);
  });

  it("atomically blocks recovery when another product holds the same normalized SKU lock", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "Sku-Lock", stock: 4 });
    await mapCollection();
    remoteProducts.push(remoteRow(product, 97501));
    const job = await seedAdoptionJob({
      adopted: [{ productId: "adopted-sku-1", sku: "ADOPTED-SKU-1" }],
      rejected: [{ productId: String(product._id), sku: product.itemCode, giniProductId: "97501" }],
    });
    assert.equal((await reviewJob(job)).status, 200);
    await acquireGiniProductWriteLock({
      merchantId: "6249",
      brownstoreProductId: "other-product",
      sku: "sku-lock",
      owner: "sync_one:other-product",
    });
    const blocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      body: { confirm: true, reason: "SKU locked", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "concurrent_write");
    assert.equal(writes.length, 0);
  });
});
