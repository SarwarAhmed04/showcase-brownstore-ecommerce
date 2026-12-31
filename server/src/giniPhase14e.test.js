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
  isGiniChangedCampaignExecutionEnabled,
  setGiniChangedCampaignExecutionGate,
  waitForGiniChangedCampaignExecution,
} from "./services/giniChangedSyncCampaignExecution.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetPreviewContextCache } from "./services/giniFullSyncReadiness.js";
import { invalidateLiveVendorMappingContext } from "./services/giniVendorMapping.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { authorizeCatalogBulkWithMixedCanary } from "./testHelpers/giniMixedCanaryAuthorization.js";
import { translations } from "../../client/src/i18n.js";
import {
  campaignConfirmVisible,
  campaignControls,
  campaignEtaLabel,
  campaignProgressPercentage,
  campaignStatusLabel,
  resumeBlockedMessage,
} from "../../client/src/lib/giniChangedSyncDisplay.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase14e-secret";

const CLIENT_ID = "gini-phase14e-client-id";
const CLIENT_SECRET = "gini-phase14e-client-secret";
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
let nextRemoteId = 9000;
let createCount = 0;
let writeMode = "ok";
let holdWrite = null;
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
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/csv")) {
    return { status: response.status, text: await response.text(), json: {} };
  }
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json, text: "" };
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
    if (method !== "GET" && holdWrite) await holdWrite;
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

async function prepareCampaign() {
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
  assert.equal(prepared.status, 202);
  await waitForGiniChangedCampaignPreparation();
  const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  assert.equal(status.json.campaign.status, "prepared", status.json.campaign.lastError || JSON.stringify(status.json.campaign));
  return status.json;
}

async function confirmCampaign(campaignId, extra = {}) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { ...CONFIRM_ACKS, campaignId, ...extra },
  });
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
  const prepared = await prepareCampaign();
  const confirmed = await confirmCampaign(prepared.campaign.id);
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.executionStarted, false);
  return confirmed.json.campaign;
}

async function startCampaign(campaignId) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", { body: { campaignId } });
}

async function waitUntil(predicate, timeout = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for campaign state");
}

async function campaignStatus() {
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

describe("Gini Phase 14E bulk Changed Sync UI and integration", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase14e"));
    const user = await User.create({
      email: "gini-phase14e@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase14e-backup-${Date.now()}.bin`);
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
    holdWrite = null;
    setGiniChangedCampaignExecutionGate(null);
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetPreviewContextCache();
    invalidateLiveVendorMappingContext();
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

  it("keeps the Changed Sync page on the campaign workflow with localized operator copy", () => {
    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url), "utf8");
    assert.match(source, /t\.giniRunChangedPreview/);
    assert.match(source, /t\.giniPrepareCampaign/);
    assert.match(source, /t\.giniConfirmCampaign/);
    assert.match(source, /t\.giniStartExecution/);
    assert.doesNotMatch(source, /t\.giniStartNextBatch/);
    assert.doesNotMatch(source, /api\.prepareNextGiniChangedSync/);
    assert.match(source, /api\.prepareGiniChangedSyncCampaign/);
    assert.match(source, /api\.confirmGiniChangedSyncCampaign/);
    assert.match(source, /api\.startGiniChangedSyncCampaign/);
    assert.match(source, /api\.pauseGiniChangedSyncCampaign/);
    assert.match(source, /api\.resumeGiniChangedSyncCampaign/);
    assert.match(source, /api\.cancelGiniChangedSyncCampaign/);
    assert.match(source, /api\.recoverGiniChangedSyncCampaign/);
    assert.match(source, /api\.reconcileGiniChangedSyncCampaign/);
    assert.match(source, /api\.downloadGiniChangedSyncCampaignCsv/);
    assert.match(source, /actionLock/);
    assert.match(source, /executionEnabled/);
    assert.match(source, /t\.giniAcknowledgeVisibility/);
    assert.match(source, /t\.giniAcknowledgeUnsupported/);
    assert.match(source, /t\.giniAcknowledgeZeroCommission/);
    assert.match(source, /t\.giniCancelCampaignConfirm/);
    assert.match(source, /sm:grid-cols-2/);
    assert.match(source, /text-start/);
    const keys = [
      "giniTotalApproved",
      "giniBlockedUnsupported",
      "giniPreviouslyVerifiedExclusions",
      "giniAlreadyMatching",
      "giniCancelledProducts",
      "giniCurrentInternalBatch",
      "giniPauseReason",
      "giniCampaignExecutionDisabled",
      "giniCampaignConfirmedAwaitingApproval",
      "giniPrepareCampaign",
      "giniConfirmCampaign",
      "giniStartExecution",
      "giniProductionGateStatus",
      "giniOperationalExclusions",
      "giniRecoverCampaignConfirm",
      "giniResumeBlockedUncertain",
      "giniResumeBlockedCooldown",
      "giniResumeBlockedMapping",
      "giniResumeBlockedCommission",
      "giniRecoverCampaign",
      "giniExportCampaign",
    ];
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of keys) {
        assert.equal(typeof translations[lang][key], "string");
        assert.equal(translations[lang][key].length > 0, true);
      }
    }
    assert.equal(campaignConfirmVisible({ status: "prepared", manifestFrozen: true }), true);
    assert.equal(campaignConfirmVisible({ status: "preparing", manifestFrozen: false }), false);
    assert.equal(campaignEtaLabel({ estimatedRemainingMs: null }, () => "1s"), "—");
    assert.equal(campaignProgressPercentage({ approvedCount: 10, verifiedCount: 4, skippedCount: 1 }), 50);
    assert.equal(campaignControls({ status: "running" }, true).pause, true);
    assert.equal(campaignControls({ status: "paused" }, false).resume, false);
    assert.equal(campaignControls({ status: "paused", resumeBlockedReason: "mapping_changed" }, true).resume, false);
    assert.equal(campaignControls({ status: "reconciliation_required" }, true).reconcile, true);
    assert.equal(campaignControls({ status: "interrupted" }, true).recover, true);
    assert.equal(campaignControls({ status: "confirmed" }, true).start, true);
    assert.equal(campaignControls({ status: "confirmed" }, false).start, false);
    assert.equal(campaignStatusLabel({ giniCampaignConfirmed: "Campaign confirmed" }, "confirmed"), "Campaign confirmed");
    assert.equal(
      resumeBlockedMessage({ giniResumeBlockedCooldown: "cooldown" }, "rate_limit_cooldown"),
      "cooldown"
    );
  });

  it("runs a manual preview, shows a frozen confirmation summary, and rejects incomplete or unacknowledged confirmation", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "UI-1", extras: { stock: 0 } });
    const ui2 = await createProduct({ ibsherId: "UI-2", extras: { stock: 3 } });
    const ui2Remote = {
      id: 7101,
      sku: "UI-2",
      name: "UI-2",
      description: "Local description",
      price: 90000,
      quantity: 1,
      is_visible: 1,
      variants: [],
    };
    remoteProducts.push(ui2Remote);
    await seedOwnedRemote(ui2, ui2Remote);
    await mapCollection();
    writes.length = 0;
    await runChangedPreview();
    assert.equal(writes.length, 0);
    const prepared = await prepareCampaign();
    assert.equal(prepared.confirmationSummary.totalApproved >= 1, true);
    assert.equal(prepared.confirmationSummary.writeConcurrency, 1);
    assert.equal(prepared.confirmationSummary.batchLimit <= 10, true);
    assert.equal(prepared.campaign.manifestFrozen, true);
    const missingAck = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, campaignId: prepared.campaign.id },
    });
    assert.equal(missingAck.status, 400);
    await GiniChangedSyncCampaign.updateOne({ _id: prepared.campaign.id }, { $set: { zeroCommissionCount: 1 } });
    const missingZero = await confirmCampaign(prepared.campaign.id, { acknowledgeZeroCommission: false });
    assert.equal(missingZero.status, 400);
    await GiniChangedSyncCampaign.updateOne({ _id: prepared.campaign.id }, { $set: { status: "preparing", manifestFrozen: false } });
    const incomplete = await confirmCampaign(prepared.campaign.id);
    assert.equal(incomplete.status, 409);
    await GiniChangedSyncCampaign.updateOne({ _id: prepared.campaign.id }, { $set: { status: "prepared", manifestFrozen: true } });
    await GiniFullSyncPreviewJob.updateOne({ _id: prepared.campaign.previewJobId }, { $set: { stale: true } });
    const stale = await confirmCampaign(prepared.campaign.id);
    assert.equal(stale.status, 200);
    const stillStale = await GiniFullSyncPreviewJob.findById(prepared.campaign.previewJobId).lean();
    assert.equal(stillStale.stale, true);
    const confirmed = stale;
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.campaign.status, "confirmed");
    assert.equal(confirmed.json.executionStarted, false);
    const confirmation = await GiniChangedSyncCampaignConfirmation.findOne({ campaignId: prepared.campaign.id }).lean();
    assert.equal(Boolean(confirmation.expiresAt), true);
    assert.equal(writes.length, 0);
  });

  it("starts consecutive internal batches after one confirmation and restores persisted campaign status", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 12; index += 1) {
      await createProduct({ ibsherId: `BULK-${index}`, extras: { stock: index === 1 ? 0 : 3 } });
    }
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    writes.length = 0;
    const started = await startCampaign(campaign.id);
    assert.equal(started.status, 202);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const status = await campaignStatus();
    const stats = getGiniChangedCampaignExecutionStats();
    assert.equal(["completed", "completed_with_issues"].includes(status.json.campaign.status), true);
    assert.equal(stats.batchesStarted, 2);
    assert.equal(stats.maxBatchSize <= 10, true);
    assert.equal(status.json.campaign.frozenConcurrency, 1);
    assert.equal(status.json.campaign.verifiedCount, 12);
    assert.equal(status.json.campaign.createdSuccessCount, 12);
    assert.equal(typeof status.json.campaign.progressPercentage, "number");
    assert.equal(status.json.campaign.estimatedRemainingMs, 0);
    const restored = await campaignStatus();
    assert.equal(restored.json.campaign.id, campaign.id);
    assert.equal(restored.json.campaign.status, status.json.campaign.status);
    const before = await GiniChangedSyncCampaign.findById(campaign.id).lean();
    await campaignStatus();
    await call("GET", `/api/admin/platforms/gini/changed-sync/campaign/items?page=1&limit=5`);
    const afterPoll = await GiniChangedSyncCampaign.findById(campaign.id).lean();
    assert.equal(String(before.updatedAt), String(afterPoll.updatedAt));
    const page1 = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign/items?page=1&limit=5");
    const page2 = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign/items?page=2&limit=5");
    assert.equal(page1.json.items.length, 5);
    assert.equal(page1.json.pagination.total, 12);
    assert.equal(page2.json.items.length, 5);
    assert.equal(page1.json.items[0].id === page2.json.items[0].id, false);
    const csv = await call("GET", `/api/admin/platforms/gini/changed-sync/campaign/export?campaignId=${campaign.id}`);
    assert.equal(csv.status, 200);
    assert.match(csv.text, /sku,brownstoreProductId,requestedAction,status/);
    assert.equal(csv.text.trim().split("\n").length, 13);
    const created = remoteProducts.find((row) => row.sku === "BULK-1");
    assert.equal(created.is_visible, 0);
    assert.equal(created.quantity, 0);
  });

  it("pauses and resumes a campaign through the operator APIs", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "CTRL-1", extras: { stock: 2 } });
    await createProduct({ ibsherId: "CTRL-2", extras: { stock: 2 } });
    await createProduct({ ibsherId: "CTRL-3", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    let release;
    holdWrite = new Promise((resolve) => {
      release = resolve;
    });
    writes.length = 0;
    const started = await startCampaign(campaign.id);
    assert.equal(started.status, 202);
    await waitUntil(() => writes.length >= 1);
    const paused = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause", { body: {} });
    assert.equal(["pausing", "paused"].includes(paused.json.campaign.status), true);
    release();
    holdWrite = null;
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const pausedStatus = await campaignStatus();
    assert.equal(pausedStatus.json.campaign.status, "paused");
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: campaign.id },
    });
    assert.equal(resumed.status, 202);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const afterResume = await campaignStatus();
    assert.equal(["completed", "completed_with_issues"].includes(afterResume.json.campaign.status), true);
  });

  it("cancels a running campaign without rolling back verified products", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "CANCEL-UI-1", extras: { stock: 2 } });
    await createProduct({ ibsherId: "CANCEL-UI-2", extras: { stock: 2 } });
    await createProduct({ ibsherId: "CANCEL-UI-3", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    let release;
    holdWrite = new Promise((resolve) => {
      release = resolve;
    });
    writes.length = 0;
    const started = await startCampaign(campaign.id);
    assert.equal(started.status, 202);
    await waitUntil(() => writes.length >= 1);
    const cancelled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/cancel", {
      body: { campaignId: campaign.id },
    });
    release();
    holdWrite = null;
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const cancelledStatus = await campaignStatus();
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
    assert.equal(cancelledStatus.json.campaign.status, "cancelled");
    assert.equal(cancelledStatus.json.campaign.verifiedCount >= 1, true);
    assert.equal(remoteProducts.length >= 1, true);
    const resumeCancelled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: campaign.id },
    });
    assert.equal(resumeCancelled.status, 409);
  });

  it("reconciles uncertain writes and recovers interrupted campaigns without automatic resume", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "RECON-UI-1", extras: { stock: 2 } });
    await createProduct({ ibsherId: "RECON-UI-2", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    writeMode = "uncertain";
    writes.length = 0;
    await startCampaign(campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const uncertainStatus = await campaignStatus();
    assert.equal(
      ["reconciliation_required", "completed_with_issues", "paused", "interrupted"].includes(uncertainStatus.json.campaign.status),
      true,
      uncertainStatus.json.campaign.status
    );
    const blockedResume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
      body: { campaignId: campaign.id },
    });
    assert.equal(blockedResume.status, 409);
    if (uncertainStatus.json.campaign.status === "reconciliation_required") {
      assert.equal(uncertainStatus.json.campaign.resumeBlockedReason, "reconciliation_required");
    }
    writeMode = "ok";
    const reconciled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      body: { campaignId: campaign.id, confirm: true },
    });
    assert.equal(reconciled.status, 200);
    const writesAfter = writes.length;
    await GiniChangedSyncCampaign.updateOne({ _id: campaign.id }, { $set: { status: "interrupted" } });
    const recovered = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/recover", {
      body: { campaignId: campaign.id, confirm: true, approveRecovery: true },
    });
    assert.equal([200, 409].includes(recovered.status), true);
    assert.equal(writes.length, writesAfter);
  });

  it("rejects duplicate starts, overlapping actions, mapping drift and commission drift", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "DUP-1", extras: { stock: 2 } });
    await createProduct({ ibsherId: "DUP-2", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    let release;
    holdWrite = new Promise((resolve) => {
      release = resolve;
    });
    const first = startCampaign(campaign.id);
    await waitUntil(async () => {
      const status = await campaignStatus();
      return ["queued", "running"].includes(status.json.campaign.status);
    });
    const duplicate = await startCampaign(campaign.id);
    assert.equal(duplicate.status, 409);
    const overlap = await Promise.all([
      call("POST", "/api/admin/platforms/gini/changed-sync/campaign/pause", { body: {} }),
      call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", { body: { campaignId: campaign.id } }),
    ]);
    assert.equal(overlap.some((row) => row.status >= 400), true);
    release();
    holdWrite = null;
    await first;
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniChangedSyncCampaignConfirmation.deleteMany({});
    await runChangedPreview();
    const mapped = await prepareAndConfirmCampaign();
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    const mappingStart = await startCampaign(mapped.id);
    assert.equal(mappingStart.status, 409);
    await GiniChangedSyncCampaign.updateOne(
      { _id: mapped.id },
      { $set: { status: "paused", lastError: "Mapping changed during campaign preparation." } }
    );
    const mappingStatus = await campaignStatus();
    assert.equal(mappingStatus.json.campaign.resumeBlockedReason, "mapping_changed");
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: -1 } });
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 7, isActive: true });
    const commissionStart = await startCampaign(mapped.id);
    assert.equal(commissionStart.status, 409);
    await GiniChangedSyncCampaign.updateOne(
      { _id: mapped.id },
      { $set: { lastError: "Commission changed during campaign preparation." } }
    );
    const commissionStatus = await campaignStatus();
    assert.equal(commissionStatus.json.campaign.resumeBlockedReason, "commission_changed");
  });

  it("keeps restart recovery read-only, preserves legacy jobs, and blocks overlapping execution", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "SAFE-UI-1", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const legacy = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(legacy.status, 200);
    const blockedCampaign = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(blockedCampaign.status, 409);
    const stillLegacy = await GiniFullSyncJob.findOne({ source: "changed" }).lean();
    assert.equal(stillLegacy.status, "awaiting_confirmation");
    await GiniFullSyncJob.deleteMany({ source: "changed" });
    await GiniFullSyncItem.deleteMany({});
    await GiniFullSyncConfirmation.deleteMany({});

    const campaign = await prepareAndConfirmCampaign();
    const blockedLegacy = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(blockedLegacy.status, 409);
    writes.length = 0;
    await startCampaign(campaign.id);
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const writesAfterRun = writes.length;
    await GiniChangedSyncCampaign.updateOne({ _id: campaign.id }, { $set: { status: "running", startedAt: new Date() } });
    await markInterruptedGiniFullSyncs();
    await markInterruptedGiniChangedSyncCampaigns();
    await waitForGiniChangedCampaignExecution();
    const interrupted = await campaignStatus();
    assert.equal(["interrupted", "reconciliation_required", "completed", "completed_with_issues"].includes(interrupted.json.campaign.status), true);
    assert.equal(writes.length, writesAfterRun);

    await GiniChangedSyncCampaignConfirmation.updateOne(
      { campaignId: campaign.id },
      { $set: { expiresAt: new Date(Date.now() - 1000), consumedAt: null } }
    );
    await GiniChangedSyncCampaign.updateOne({ _id: campaign.id }, { $set: { status: "confirmed", confirmationConsumedAt: null } });
    const expired = await startCampaign(campaign.id);
    assert.equal(expired.status, 409);
  });

  it("rejects unauthorized and disabled production campaign start", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "GATE-1", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const campaign = await prepareAndConfirmCampaign();
    const unauth = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      auth: false,
      body: { campaignId: campaign.id },
    });
    assert.equal(unauth.status, 401);
    const previous = process.env.NODE_TEST_CONTEXT;
    const previousFlag = process.env.GINI_CAMPAIGN_EXECUTION_TEST;
    delete process.env.NODE_TEST_CONTEXT;
    delete process.env.GINI_CAMPAIGN_EXECUTION_TEST;
    try {
      assert.equal(isGiniChangedCampaignExecutionEnabled(), false);
      const disabledStatus = await campaignStatus();
      assert.equal(disabledStatus.json.executionEnabled, false);
      writes.length = 0;
      const disabled = await startCampaign(campaign.id);
      assert.equal(disabled.status, 403);
      assert.equal(disabled.json.code, "execution_not_exposed");
      const disabledResume = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", {
        body: { campaignId: campaign.id },
      });
      assert.equal(disabledResume.status, 403);
      assert.equal(writes.length, 0);
    } finally {
      if (previous != null) process.env.NODE_TEST_CONTEXT = previous;
      if (previousFlag != null) process.env.GINI_CAMPAIGN_EXECUTION_TEST = previousFlag;
    }
  });
});
