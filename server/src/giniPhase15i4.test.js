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
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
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
import {
  catalogIdentityOnlyAdoptionEvidence,
  copiedAdoptedRemoteEvidenceComplete,
} from "./services/giniBaselineAdoption.js";
import { findValidSuccessfulMixedCanary } from "./services/giniCatalogCanaryAuthorization.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i4-secret";

const CLIENT_ID = "gini-phase15i4-client-id";
const CLIENT_SECRET = "gini-phase15i4-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const CONFIRM_ACKS = {
  confirm: true,
  acknowledgeVisibility: true,
  acknowledgeUnsupported: true,
  acknowledgeZeroCommission: true,
};
const ADOPT_ACKS = {
  confirm: true,
  acknowledgeNoRemoteWrite: true,
  acknowledgeLocalPersistenceOnly: true,
};

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let nextRemoteId = 98100;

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

function pushRemote(product, { remoteId, price, stock, visible = 1 } = {}) {
  remoteProducts.push({
    id: remoteId,
    sku: product.itemCode,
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

async function seedSnapshotVerifiedRemote(product, { remoteId, remotePrice = 70000, remoteStock = 1, visible = 1 }) {
  pushRemote(product, { remoteId, price: remotePrice, stock: remoteStock, visible });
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

async function adoptProduct(product) {
  const preview = await call("POST", "/api/admin/platforms/gini/sync-one/baseline-adoption/preview", {
    body: { productId: String(product._id) },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.blocked, false, JSON.stringify(preview.json));
  const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/baseline-adoption/confirm", {
    body: { ...ADOPT_ACKS, previewId: preview.json.previewId },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  return confirmed.json;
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

async function prepareCatalog(body = { mode: "catalog_canary" }) {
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

async function seedIdentityOnlyCatalog({ prefix = "P15I4", zeroStockUpdate = true } = {}) {
  const creates = [];
  const updates = [];
  for (let index = 1; index <= 5; index += 1) {
    creates.push(await createSimpleProduct({ sku: `${prefix}-NEW-${index}`, stock: index === 1 ? 0 : 2 }));
  }
  for (let index = 1; index <= 5; index += 1) {
    const localStock = zeroStockUpdate && index === 1 ? 0 : 4;
    const product = await createSimpleProduct({ sku: `${prefix}-UPD-${index}`, stock: localStock, price: 100000 });
    const remoteStock = zeroStockUpdate && index === 1 ? 0 : 1;
    pushRemote(product, {
      remoteId: 92000 + index,
      price: 70000,
      stock: remoteStock,
      visible: index === 1 ? 0 : 1,
    });
    updates.push(product);
  }
  return { creates, updates };
}

async function adoptIdentityOnlyUpdates(updates) {
  for (const product of updates) {
    const adopted = await adoptProduct(product);
    assert.equal(adopted.result, "identity_only", JSON.stringify(adopted));
    assert.equal(await GiniSyncSnapshot.countDocuments({ brownstoreProductId: String(product._id), status: "verified" }), 0);
  }
}

async function seedSnapshotVerifiedCatalog({ prefix = "SNAP" } = {}) {
  for (let index = 1; index <= 5; index += 1) {
    await createSimpleProduct({ sku: `${prefix}-NEW-${index}`, stock: index === 1 ? 0 : 2 });
  }
  for (let index = 1; index <= 5; index += 1) {
    const product = await createSimpleProduct({ sku: `${prefix}-UPD-${index}`, stock: 4, price: 100000 });
    await seedSnapshotVerifiedRemote(product, {
      remoteId: 93000 + index,
      remotePrice: 70000,
      remoteStock: 1,
      visible: index === 1 ? 0 : 1,
    });
  }
}

async function runPreparedCanary() {
  const prepared = await prepareCatalog({ mode: "catalog_canary" });
  assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
  const confirmed = await confirmCampaign(prepared.json.campaign.id);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  const started = await startCampaign(prepared.json.campaign.id);
  assert.equal(started.status, 202, JSON.stringify(started.json));
  await waitForGiniChangedCampaignExecution();
  await waitForGiniFullSyncWorker();
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

async function adoptionFingerprints(products) {
  const rows = await GiniBaselineAdoption.find({
    brownstoreProductId: { $in: products.map((product) => String(product._id)) },
    status: "adopted",
  })
    .select("brownstoreProductId sku fingerprint remotePrice remoteStock remoteVisibility giniProductId")
    .lean();
  return rows
    .map((row) => ({
      productId: String(row.brownstoreProductId),
      sku: row.sku,
      fingerprint: row.fingerprint,
      giniProductId: row.giniProductId,
      remotePrice: row.remotePrice,
      remoteStock: row.remoteStock,
      remoteVisibility: row.remoteVisibility,
    }))
    .sort((left, right) => left.sku.localeCompare(right.sku));
}

describe("Gini Phase 15I.4 catalog identity-only adoption evidence", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i4"));
    const user = await User.create({
      email: "gini-phase15i4@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i4-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniSyncOnePreview.syncIndexes(),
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
    nextRemoteId = 98100;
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
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("treats zero stock as complete copied adoption evidence", () => {
    const evidence = catalogIdentityOnlyAdoptionEvidence(
      {
        _id: "adopt-zero",
        giniProductId: "701505",
        remotePrice: 87500,
        remoteStock: 0,
        remoteVisibility: 0,
        verifiedAt: new Date(),
      },
      null
    );
    assert.equal(evidence.adoptedRemoteStock, 0);
    assert.equal(evidence.adoptedRemoteVisibility, 0);
    assert.equal(copiedAdoptedRemoteEvidenceComplete(evidence), true);
    assert.equal(
      copiedAdoptedRemoteEvidenceComplete({
        ...evidence,
        adoptedRemoteStock: null,
      }),
      false
    );
  });

  it("executes a mixed catalog canary of identity-only adopted updates when remote evidence is unchanged", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "OKID" });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    await runChangedPreview();
    const done = await runPreparedCanary();
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    assert.equal(done.json.catalogReadiness.canary.verifiedCreates, 5);
    assert.equal(done.json.catalogReadiness.canary.verifiedUpdates, 5);
    assert.equal(done.json.catalogReadiness.canary.failedCount, 0);
    assert.equal(done.json.catalogReadiness.canary.unresolvedCount, 0);
    assert.equal(done.json.catalogReadiness.canary.verificationStatus, "verified_success");
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: done.json.campaign.id }).lean();
    const updateItems = items.filter((item) => String(item.requestedAction).startsWith("READY_TO_UPDATE"));
    assert.equal(updateItems.length, 5);
    assert.equal(updateItems.every((item) => item.status === "verified"), true);
    assert.equal(updateItems.every((item) => item.reason !== "adopted_remote_evidence_changed"), true);
    const zeroStockAdoption = await GiniBaselineAdoption.findOne({ sku: "OKID-UPD-1", status: "adopted" }).lean();
    assert.equal(zeroStockAdoption.remoteStock, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "OKID-UPD-1").quantity, 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({ sku: { $regex: "^OKID-UPD-" }, status: "verified" }) >= 5, true);
  });

  it("persists adopted Gini ID, price, stock, and visibility on identity-only catalog update items", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "COPY" });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const items = await GiniChangedSyncCampaignItem.find({
      campaignId: prepared.json.campaign.id,
      requestedAction: "READY_TO_UPDATE_SIMPLE",
    }).lean();
    assert.equal(items.length, 5);
    for (const item of items) {
      const adoption = await GiniBaselineAdoption.findOne({
        brownstoreProductId: item.brownstoreProductId,
        status: "adopted",
      }).lean();
      assert.equal(item.verificationEvidence.identityOnlyBaseline, true);
      assert.equal(item.verificationEvidence.baselineAdoptionId, String(adoption._id));
      assert.equal(item.verificationEvidence.adoptedGiniProductId, String(adoption.giniProductId));
      assert.equal(item.verificationEvidence.adoptedRemotePrice, adoption.remotePrice);
      assert.equal(item.verificationEvidence.adoptedRemoteStock, adoption.remoteStock);
      assert.equal(item.verificationEvidence.adoptedRemoteVisibility, adoption.remoteVisibility);
      assert.equal(copiedAdoptedRemoteEvidenceComplete(item.verificationEvidence), true);
    }
    const zero = items.find((item) => item.sku === "COPY-UPD-1");
    assert.equal(zero.verificationEvidence.adoptedRemoteStock, 0);
    assert.equal(updates.length, 5);
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare/cancel");
  });

  it("does not report adopted_remote_evidence_changed for unchanged identity-only catalog updates", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "UNCH" });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    await runChangedPreview();
    const done = await runPreparedCanary();
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: done.json.campaign.id }).lean();
    const updateItems = items.filter((item) => String(item.requestedAction).startsWith("READY_TO_UPDATE"));
    assert.equal(
      updateItems.every((item) => item.status === "verified" && item.reason !== "adopted_remote_evidence_changed"),
      true,
      JSON.stringify(updateItems.map((item) => ({ sku: item.sku, status: item.status, reason: item.reason })))
    );
  });

  it("blocks identity-only catalog updates and writes no update when live remote evidence drifts", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "DRIFT" });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    for (const remote of remoteProducts.filter((row) => String(row.sku).startsWith("DRIFT-UPD-"))) {
      remote.price = Number(remote.price) + 5;
    }
    writes.length = 0;
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 0);
    const driftedItems = await GiniFullSyncItem.find({ sku: { $regex: "^DRIFT-UPD-" } }).lean();
    assert.equal(driftedItems.length, 5);
    assert.equal(driftedItems.every((item) => item.status === "requires_revalidation"), true);
    assert.equal(driftedItems.every((item) => item.reason === "adopted_remote_evidence_changed"), true);
    const campaignItems = await GiniChangedSyncCampaignItem.find({
      campaignId: prepared.json.campaign.id,
      sku: { $regex: "^DRIFT-UPD-" },
    }).lean();
    assert.equal(campaignItems.every((item) => item.status === "requires_revalidation"), true);
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.catalogReadiness.bulkExecutionEligible, false);
  });

  it("fails closed before any update write when copied adopted evidence is missing", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "MISS" });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    await GiniChangedSyncCampaignItem.updateMany(
      { campaignId: prepared.json.campaign.id, requestedAction: "READY_TO_UPDATE_SIMPLE" },
      {
        $unset: {
          "verificationEvidence.adoptedGiniProductId": "",
          "verificationEvidence.adoptedRemotePrice": "",
          "verificationEvidence.adoptedRemoteStock": "",
          "verificationEvidence.adoptedRemoteVisibility": "",
        },
      }
    );
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    writes.length = 0;
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 0);
    const updateItems = await GiniChangedSyncCampaignItem.find({
      campaignId: prepared.json.campaign.id,
      requestedAction: "READY_TO_UPDATE_SIMPLE",
    }).lean();
    assert.equal(updateItems.every((item) => item.status !== "verified"), true);
    assert.equal(
      updateItems.every((item) => ["requires_revalidation", "blocked"].includes(item.status)),
      true,
      JSON.stringify(updateItems.map((item) => ({ sku: item.sku, status: item.status, reason: item.reason })))
    );
    assert.equal(updateItems.every((item) => item.reason === "incomplete_adoption_evidence"), true);
  });

  it("still verifies snapshot-backed catalog updates on the mixed canary path", async () => {
    await connectMerchant();
    await recordBackup();
    await seedSnapshotVerifiedCatalog({ prefix: "SNAP" });
    await mapCollection();
    await runChangedPreview();
    const done = await runPreparedCanary();
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    assert.equal(done.json.catalogReadiness.canary.verifiedCreates, 5);
    assert.equal(done.json.catalogReadiness.canary.verifiedUpdates, 5);
    const updates = await GiniChangedSyncCampaignItem.find({
      campaignId: done.json.campaign.id,
      requestedAction: "READY_TO_UPDATE_SIMPLE",
    }).lean();
    assert.equal(updates.every((item) => item.verificationEvidence?.identityOnlyBaseline !== true), true);
    assert.equal(updates.every((item) => item.status === "verified"), true);
  });

  it("keeps scoped-pilot identity-only updates copying adopted evidence and blocking genuine drift", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "PILOT-IDONLY", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 94012, price: 10, stock: 1, visible: 1 });
    await adoptProduct(product);
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "pilot", productIds: [String(product._id)], skus: [product.itemCode] },
    });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.campaign.status, "prepared", JSON.stringify(status.json));
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: status.json.campaign.id }).lean();
    assert.equal(items.length, 1);
    assert.equal(items[0].verificationEvidence.identityOnlyBaseline, true);
    assert.equal(items[0].verificationEvidence.adoptedGiniProductId, "94012");
    assert.equal(items[0].verificationEvidence.adoptedRemotePrice, 10);
    assert.equal(items[0].verificationEvidence.adoptedRemoteStock, 1);
    const confirmed = await confirmCampaign(status.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    remoteProducts[0].price = 15;
    writes.length = 0;
    const started = await startCampaign(status.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 0);
    const item = await GiniFullSyncItem.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(item.status, "requires_revalidation");
    assert.equal(item.reason, "adopted_remote_evidence_changed");
  });

  it("does not recreate verified canary products in a later preview or campaign", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "KEEP" });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    await runChangedPreview();
    const done = await runPreparedCanary();
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    const created = await GiniChangedSyncCampaignItem.find({
      campaignId: done.json.campaign.id,
      requestedAction: "READY_TO_CREATE_SIMPLE",
    }).lean();
    assert.equal(created.length, 5);
    const createdIds = created.map((item) => String(item.verifiedRemoteId));
    assert.equal(createdIds.every(Boolean), true);
    assert.equal(new Set(createdIds).size, 5);
    const identities = await GiniProductIdentity.find({ sku: { $regex: "^KEEP-NEW-" } }).lean();
    assert.equal(identities.length, 5);
    assert.equal(new Set(identities.map((row) => String(row.giniProductId))).size, 5);

    await createSimpleProduct({ sku: "KEEP-BULK-NEW", stock: 3 });
    await runChangedPreview();
    const latestPreview = await GiniFullSyncPreviewJob.findOne({ merchantId: "6249", strategy: "changed" }).sort({ createdAt: -1 }).lean();
    const previewRows = await GiniFullSyncPreviewResult.find({
      jobId: String(latestPreview._id),
      sku: { $regex: "^KEEP-NEW-" },
    }).lean();
    assert.equal(previewRows.length, 5);
    assert.equal(
      previewRows.every((row) => String(row.proposedAction || "").startsWith("READY_TO_CREATE")),
      false,
      JSON.stringify(previewRows.map((row) => ({ sku: row.sku, action: row.proposedAction })))
    );

    const bulk = await prepareCatalog({ mode: "catalog" });
    assert.equal(bulk.json.campaign.status, "prepared", bulk.json.campaign.lastError);
    const bulkItems = await GiniChangedSyncCampaignItem.find({ campaignId: bulk.json.campaign.id }).lean();
    const canarySkus = new Set(created.map((item) => String(item.sku)));
    assert.equal(
      bulkItems.some((item) => canarySkus.has(String(item.sku)) && String(item.requestedAction).startsWith("READY_TO_CREATE")),
      false
    );
    await confirmCampaign(bulk.json.campaign.id);
    writes.length = 0;
    const bulkStarted = await startCampaign(bulk.json.campaign.id);
    assert.equal(bulkStarted.status, 202, JSON.stringify(bulkStarted.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    assert.equal(writes.filter((row) => row.method === "POST" && String(row.body || "").includes("KEEP-NEW-")).length, 0);
    assert.equal(remoteProducts.filter((row) => String(row.sku).startsWith("KEEP-NEW-")).length, 5);
  });

  it("does not authorize bulk catalog execution after 5 verified creates and 0 verified updates", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "HALF" });
    await createSimpleProduct({ sku: "HALF-BULK-NEW", stock: 2 });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    await runChangedPreview();
    const prepared = await prepareCatalog({ mode: "catalog_canary" });
    assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
    const confirmed = await confirmCampaign(prepared.json.campaign.id);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    for (const remote of remoteProducts.filter((row) => String(row.sku).startsWith("HALF-UPD-"))) {
      remote.price = Number(remote.price) + 9;
    }
    writes.length = 0;
    const started = await startCampaign(prepared.json.campaign.id);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(done.json.catalogReadiness.latestCanaryAttempt.verifiedCreates, 5);
    assert.equal(done.json.catalogReadiness.latestCanaryAttempt.verifiedUpdates, 0);
    assert.equal(done.json.catalogReadiness.latestCanaryAttempt.verificationStatus, "not_verified");
    assert.equal(done.json.catalogReadiness.bulkExecutionEligible, false);
    assert.equal(await findValidSuccessfulMixedCanary("6249"), null);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 0);

    await runChangedPreview();
    const bulk = await prepareCatalog({ mode: "catalog" });
    assert.equal(bulk.json.campaign.status, "prepared", bulk.json.campaign.lastError);
    await confirmCampaign(bulk.json.campaign.id);
    writes.length = 0;
    const blocked = await startCampaign(bulk.json.campaign.id);
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(["catalog_canary_required", "newer_canary_requires_review"].includes(blocked.json.code), true);
    assert.equal(writes.length, 0);
  });

  it("preserves adoption fingerprints across canary execution and a later preview", async () => {
    await connectMerchant();
    await recordBackup();
    const { updates } = await seedIdentityOnlyCatalog({ prefix: "HASH" });
    await mapCollection();
    await adoptIdentityOnlyUpdates(updates);
    const before = await adoptionFingerprints(updates);
    assert.equal(before.length, 5);
    assert.equal(before.every((row) => row.fingerprint), true);
    await runChangedPreview();
    const done = await runPreparedCanary();
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    const afterCanary = await adoptionFingerprints(updates);
    assert.deepEqual(afterCanary, before);
    await runChangedPreview();
    const afterPreview = await adoptionFingerprints(updates);
    assert.deepEqual(afterPreview, before);
    assert.equal(await GiniBaselineAdoption.countDocuments({ status: "adopted" }), 5);
  });
});
