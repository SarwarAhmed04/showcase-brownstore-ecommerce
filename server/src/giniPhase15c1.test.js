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
import {
  markInterruptedGiniFullSyncs,
  resumeGiniFullSync,
  setGiniFullSyncSleep,
  waitForGiniFullSyncWorker,
} from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import {
  markInterruptedGiniChangedSyncCampaigns,
  waitForGiniChangedCampaignPreparation,
} from "./services/giniChangedSyncCampaign.js";
import { waitForGiniChangedCampaignExecution } from "./services/giniChangedSyncCampaignExecution.js";
import { waitForGiniFullSyncPreviewWorker } from "./services/giniFullSyncPreview.js";
import {
  isGiniBulkExecutionEnabled,
  isGiniProductionExecutionFlagEnabled,
  isIsolatedGiniTestExecutionEnabled,
  isLegacyGiniBulkWriteAllowed,
} from "./services/giniBulkExecutionGate.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15c1-secret";

const CLIENT_ID = "gini-phase15c1-client-id";
const CLIENT_SECRET = "gini-phase15c1-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const CONFIRM_ACKS = {
  confirm: true,
  acknowledgeVisibility: true,
  acknowledgeUnsupported: true,
  acknowledgeZeroCommission: true,
};
const CREATE_ACKS = {
  confirm: true,
  acknowledgeCreateOne: true,
  acknowledgeSkuPriceStockImages: true,
  acknowledgeHidden: true,
  acknowledgeNoUpdateOrDelete: true,
  acknowledgeNoCommissionRule: true,
  acknowledgeBrandOmitted: true,
  acknowledgeSecurityStock: true,
};
const VARIANT_CREATE_ACKS = {
  confirm: true,
  acknowledgeCreateOneParent: true,
  acknowledgeReviewedVariants: true,
  acknowledgeHidden: true,
  acknowledgeVariantPayload: true,
  acknowledgeNoUpdateOrDelete: true,
  acknowledgeNoCommissionRule: true,
  acknowledgeBrandOmitted: true,
  acknowledgeSecurityStock: true,
};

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
    const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
    if (method === "PATCH" && stock) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(stock[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      const body = options?.body ? JSON.parse(options.body) : {};
      if (body.price != null) found.price = body.price;
      if (body.quantity != null) found.quantity = body.quantity;
      return mockResponse(200, { data: { ...found } });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      return mockResponse(500, { message: "creates are not part of the first pilot" });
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
    description: { en: "Local description for gini pilot product" },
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

async function createVariantProduct({ sku, variantSku }) {
  return Product.create({
    ibsherId: sku,
    itemCode: sku,
    sku,
    name: { en: sku },
    description: { en: "Local description for gini variant product" },
    price: 100000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: [
      {
        _id: "var-blue",
        color: { en: "Blue" },
        sku: variantSku,
        images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
        sizes: [{ _id: "size-blue", size: "small", stockQuantity: 3, sku: variantSku }],
      },
      {
        _id: "var-black",
        color: { en: "Black" },
        sku: `${sku}-BLACK`,
        images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
        sizes: [{ _id: "size-black", size: "small", stockQuantity: 3, sku: `${sku}-BLACK` }],
      },
    ],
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

async function preparePilot(products) {
  const list = Array.isArray(products) ? products : [products];
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: {
      mode: "pilot",
      productIds: list.map((product) => String(product._id)),
      skus: list.map((product) => product.itemCode),
    },
  });
  return prepared;
}

async function confirmCampaign(campaignId) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { ...CONFIRM_ACKS, campaignId },
  });
}

describe("Gini Phase 15C.1 confirmed safety gap fixes", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15c1"));
    const user = await User.create({
      email: "gini-phase15c1@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15c1-backup-${Date.now()}.bin`);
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
    setGiniFullSyncSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    await waitForGiniChangedPreviewWorker();
    await waitForGiniChangedCampaignPreparation();
    await waitForGiniFullSyncPreviewWorker();
    installFetch();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
      GiniFullSyncPreviewJob.deleteMany({}),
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

  it("keeps the production flag default off and isolates test-only authorization", async () => {
    assert.equal(process.env.GINI_CAMPAIGN_EXECUTION_ENABLED === "1", false);
    assert.equal(isGiniProductionExecutionFlagEnabled(), false);
    await connectMerchant();
    assert.equal(isIsolatedGiniTestExecutionEnabled(), true);
    assert.equal(isGiniBulkExecutionEnabled(), true);
    assert.equal(isLegacyGiniBulkWriteAllowed(), true);

    const previousEnv = process.env.NODE_ENV;
    const previousTest = process.env.GINI_CAMPAIGN_EXECUTION_TEST;
    try {
      process.env.NODE_ENV = "development";
      process.env.GINI_CAMPAIGN_EXECUTION_TEST = "1";
      setGiniFetch(null);
      assert.equal(isIsolatedGiniTestExecutionEnabled(), false);
      assert.equal(isGiniBulkExecutionEnabled(), false);
      writes.length = 0;
      const blockedStart = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
        body: { campaignId: "missing" },
      });
      assert.equal(blockedStart.status, 403);
      const blockedFull = await call("POST", "/api/admin/platforms/gini/full-sync/confirm", {
        body: { jobId: "missing", confirm: true, acknowledgeVisibility: true, acknowledgeNoUnsupported: true },
      });
      assert.equal(blockedFull.status, 403);
      assert.equal(writes.length, 0);

      process.env.NODE_ENV = "production";
      process.env.GINI_CAMPAIGN_EXECUTION_TEST = "1";
      process.env.NODE_TEST_CONTEXT = process.env.NODE_TEST_CONTEXT || "1";
      installFetch();
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      assert.equal(isGiniBulkExecutionEnabled(), false);
    } finally {
      if (previousEnv == null) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnv;
      if (previousTest == null) delete process.env.GINI_CAMPAIGN_EXECUTION_TEST;
      else process.env.GINI_CAMPAIGN_EXECUTION_TEST = previousTest;
      installFetch();
    }
  });

  it("rejects swapped, duplicate, and incorrect pilot pairs and accepts frozen valid pairs", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createSimpleProduct({ sku: "PAIR-A", stock: 3 });
    const second = await createSimpleProduct({ sku: "PAIR-B", stock: 3 });
    await mapCollection();
    await seedExistingRemote(first, { remoteId: 61001 });
    await seedExistingRemote(second, { remoteId: 61002 });
    await runChangedPreview();

    const swapped = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(first._id), String(second._id)], skus: ["PAIR-B", "PAIR-A"] },
    });
    assert.equal(swapped.status, 409);
    assert.equal(swapped.json.code, "pilot_pair_mismatch");

    const duplicateIds = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(first._id), String(first._id)], skus: ["PAIR-A", "PAIR-A"] },
    });
    assert.equal(duplicateIds.status, 409);

    const incorrect = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(first._id)], skus: ["PAIR-B"] },
    });
    assert.equal(incorrect.status, 409);
    assert.equal(incorrect.json.code, "pilot_pair_mismatch");

    const missing = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: ["64b64b64b64b64b64b64b64b"], skus: ["PAIR-A"] },
    });
    assert.equal(missing.status, 409);

    const prepared = await preparePilot([first, second]);
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.campaign.status, "prepared", JSON.stringify(status.json.campaign));
    assert.equal(status.json.campaign.approvalScope.pairs.length, 2);
    assert.equal(status.json.campaign.approvedCount, 2);
    writes.length = 0;
    const confirmed = await confirmCampaign(status.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.executionStarted, false);
    assert.equal(writes.length, 0);
  });

  it("blocks excluded SKUs on standalone simple and variant create paths", async () => {
    await connectMerchant();
    const excludedSimple = [];
    for (const sku of ["11819", "02071459890"]) {
      excludedSimple.push(await createSimpleProduct({ sku, stock: 2 }));
    }
    await mapCollection();
    for (const product of excludedSimple) {
      const sku = product.itemCode;
      const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
        body: { productId: String(product._id), mode: "create_new", securityStock: 1 },
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.json));
      assert.equal(preview.json.blocked, true, JSON.stringify(preview.json));
      assert.equal(JSON.stringify(preview.json).includes("operational_sku_excluded"), true);
      writes.length = 0;
      if (preview.json.previewId) {
        const blocked = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
          body: { ...CREATE_ACKS, previewId: preview.json.previewId },
        });
        assert.equal([400, 409].includes(blocked.status), true, JSON.stringify(blocked.json));
      }
      assert.equal(writes.filter((row) => row.method === "POST").length, 0);
    }

    const variantParent = await createVariantProduct({ sku: "VAR-PARENT", variantSku: "11819" });
    const variantPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(variantParent._id), mode: "create_variants", securityStock: 1 },
    });
    assert.equal(variantPreview.status, 200, JSON.stringify(variantPreview.json));
    assert.equal(variantPreview.json.blocked, true, JSON.stringify(variantPreview.json));
    assert.equal(JSON.stringify(variantPreview.json).includes("operational_sku_excluded"), true);
    writes.length = 0;
    if (variantPreview.json.previewId) {
      const blockedVariant = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
        body: { ...VARIANT_CREATE_ACKS, previewId: variantPreview.json.previewId },
      });
      assert.equal([400, 409].includes(blockedVariant.status), true, JSON.stringify(blockedVariant.json));
    }
    const excludedParent = await createVariantProduct({ sku: "SAFE-PARENT-2", variantSku: "02071459890" });
    const parentPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(excludedParent._id), mode: "create_variants", securityStock: 1 },
    });
    assert.equal(parentPreview.json.blocked, true, JSON.stringify(parentPreview.json));
    assert.equal(JSON.stringify(parentPreview.json).includes("operational_sku_excluded"), true);
    assert.equal(writes.filter((row) => row.method !== "GET").length, 0);
  });

  it("blocks legacy bulk writes and direct worker resume when the production flag is enabled", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "LEGACY-1", stock: 2 });
    await mapCollection();
    const previewStarted = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: {} });
    assert.equal(previewStarted.status, 202);
    await waitForGiniFullSyncPreviewWorker();
    const verified = await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: { confirm: true } });
    assert.equal(verified.status, 202);
    await waitForGiniFullSyncPreviewWorker();
    const prepared = await call("POST", "/api/admin/platforms/gini/full-sync/prepare", {
      body: { selectionMode: "selected", productIds: [String(product._id)] },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));

    const previousFlag = process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    try {
      process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = "1";
      assert.equal(isGiniBulkExecutionEnabled(), true);
      assert.equal(isLegacyGiniBulkWriteAllowed(), false);
      writes.length = 0;
      const blockedConfirm = await call("POST", "/api/admin/platforms/gini/full-sync/confirm", {
        body: {
          jobId: prepared.json.job.id,
          confirmationToken: prepared.json.confirmationToken,
          confirm: true,
          acknowledgeVisibility: true,
          acknowledgeNoUnsupported: true,
        },
      });
      assert.equal(blockedConfirm.status, 409);
      assert.equal(blockedConfirm.json.code, "legacy_bulk_blocked");
      const blockedChanged = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
        body: { jobId: prepared.json.job.id, confirm: true },
      });
      assert.equal(blockedChanged.status, 409);
      await GiniFullSyncJob.updateOne({ _id: prepared.json.job.id }, { $set: { status: "paused" } });
      const blockedResume = await call("POST", "/api/admin/platforms/gini/full-sync/resume");
      assert.equal(blockedResume.status, 409);
      const blockedRetry = await call("POST", "/api/admin/platforms/gini/full-sync/retry-failed", {
        body: { jobId: prepared.json.job.id, confirm: true },
      });
      assert.equal(blockedRetry.status, 409);
      const blockedRecover = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
        body: { jobId: prepared.json.job.id, confirm: true, approveRecovery: true },
      });
      assert.equal(blockedRecover.status, 409);
      await assert.rejects(() => resumeGiniFullSync({ id: "admin", email: "admin@test" }), (err) => err.code === "legacy_bulk_blocked" || err.status === 409);
      assert.equal(writes.length, 0);

      const catalog = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
      assert.equal([400, 409].includes(catalog.status), true);
    } finally {
      if (previousFlag == null) delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      else process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = previousFlag;
    }
  });

  it("starts a confirmed pilot only after a manual start and never auto-resumes after restart", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "PILOT-C1", stock: 4 });
    await mapCollection();
    await seedExistingRemote(product, { remoteId: 61011, remotePrice: 10, remoteStock: 1, visible: 1 });
    await runChangedPreview();
    const prepared = await preparePilot(product);
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    writes.length = 0;
    const confirmed = await confirmCampaign(status.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.executionStarted, false);
    assert.equal(writes.length, 0);
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: status.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["completed", "completed_with_issues"].includes(done.json.campaign.status), true, JSON.stringify(done.json.campaign));
    assert.equal(writes.some((row) => row.method === "PATCH"), true);
    assert.equal(done.json.campaign.batchLimit <= 10, true);
    assert.equal(done.json.campaign.frozenConcurrency, 1);

    await GiniChangedSyncCampaign.updateOne({ _id: status.json.campaign.id }, { $set: { status: "running" } });
    const writesBeforeRestart = writes.length;
    await markInterruptedGiniFullSyncs();
    await markInterruptedGiniChangedSyncCampaigns();
    const interrupted = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["interrupted", "reconciliation_required", "paused"].includes(interrupted.json.campaign.status), true);
    assert.equal(writes.length, writesBeforeRestart);

    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url), "utf8");
    const fullSync = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniFullSync.jsx", import.meta.url), "utf8");
    assert.match(source, /whitespace-nowrap font-medium/);
    assert.match(fullSync, /legacyBulkWritesAllowed/);
    for (const lang of ["en", "ku", "ar"]) {
      assert.equal(typeof translations[lang].giniLegacyBulkWritesDisabled, "string");
    }
  });
});
