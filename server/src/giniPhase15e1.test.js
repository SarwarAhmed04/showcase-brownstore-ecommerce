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
import { GiniCatalogAuditJob } from "./models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniFullSyncWorker, setGiniFullSyncSleep } from "./services/giniFullSync.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation } from "./services/giniChangedSyncCampaign.js";
import { waitForGiniChangedCampaignExecution } from "./services/giniChangedSyncCampaignExecution.js";
import { isGiniProductionExecutionFlagEnabled } from "./services/giniBulkExecutionGate.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15e1-secret";

const CLIENT_ID = "gini-phase15e1-client-id";
const CLIENT_SECRET = "gini-phase15e1-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const ADOPT_ACKS = {
  confirm: true,
  acknowledgeNoRemoteWrite: true,
  acknowledgeLocalPersistenceOnly: true,
};
const CAMPAIGN_ACKS = {
  confirm: true,
  acknowledgeVisibility: true,
  acknowledgeUnsupported: true,
  acknowledgeZeroCommission: true,
};
const UPDATE_ACKS = {
  confirm: true,
  acknowledgeNoCreate: true,
  acknowledgeVisibilityUnchanged: true,
  acknowledgeNoCommissionRule: true,
};

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let lookupMode = "ok";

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
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (lookupMode === "failed") return mockResponse(500, { message: "lookup failed" });
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      if (lookupMode === "failed") return mockResponse(500, { message: "lookup failed" });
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
    description: { en: "Local description for gini baseline product" },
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

function pushRemote(product, { remoteId, price, stock, visible = 1, sku } = {}) {
  remoteProducts.push({
    id: remoteId,
    sku: sku || product.itemCode,
    name: product.itemCode,
    description: "Local description for gini baseline product",
    price,
    quantity: stock,
    is_visible: visible,
    category_id: 3,
    subcategory_id: 12,
    variants: [],
  });
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function localApproved(product) {
  const validated = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
    body: { productId: String(product._id) },
  });
  assert.equal(validated.status, 200, JSON.stringify(validated.json));
  return {
    price: validated.json.pricing.finalPrice,
    stock: validated.json.stock,
  };
}

async function previewAdopt(product) {
  return call("POST", "/api/admin/platforms/gini/sync-one/baseline-adoption/preview", {
    body: { productId: String(product._id) },
  });
}

async function confirmAdopt(previewId, extra = {}) {
  return call("POST", "/api/admin/platforms/gini/sync-one/baseline-adoption/confirm", {
    body: { ...ADOPT_ACKS, previewId, ...extra },
  });
}

async function adoptProduct(product) {
  const preview = await previewAdopt(product);
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.blocked, false, JSON.stringify(preview.json));
  const confirmed = await confirmAdopt(preview.json.previewId);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  return confirmed.json;
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function runChangedPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniChangedPreviewWorker();
}

async function preparePilot(product) {
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: { mode: "pilot", productIds: [String(product._id)], skus: [product.itemCode] },
  });
  return prepared;
}

describe("Gini Phase 15E.1 safe verified baseline adoption", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15e1"));
    const user = await User.create({
      email: "gini-phase15e1@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15e1-backup-${Date.now()}.bin`);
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
    lookupMode = "ok";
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
      GiniFullSyncJob.deleteMany({}),
      GiniFullSyncItem.deleteMany({}),
      GiniChangedSyncCampaign.deleteMany({}),
      GiniChangedSyncCampaignItem.deleteMany({}),
      GiniChangedSyncCampaignSku.deleteMany({}),
      GiniChangedSyncCampaignConfirmation.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneCreateLock.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("adopts identity and a verified snapshot when price and stock match, with zero remote writes", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-MATCH", stock: 4 });
    await mapCollection();
    const approved = await localApproved(product);
    pushRemote(product, { remoteId: 61001, price: approved.price, stock: approved.stock, visible: 1 });
    writes.length = 0;
    const preview = await previewAdopt(product);
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    assert.equal(preview.json.result, "identity_and_snapshot");
    assert.equal(preview.json.comparison.brownstoreSku, "ADOPT-MATCH");
    assert.equal(preview.json.remoteWrites, 0);
    const confirmed = await confirmAdopt(preview.json.previewId);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.identityPersisted, true);
    assert.equal(confirmed.json.snapshotPersisted, true);
    assert.equal(writes.length, 0);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    const snapshot = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.giniProductId, "61001");
    assert.equal(snapshot.status, "verified");
    assert.equal(await GiniSyncOneAttempt.countDocuments({ requestStatus: "verified_success" }), 0);
  });

  it("adopts identity only when price or stock differs and does not fabricate a snapshot or verified-success attempt", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-DIFF", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61002, price: 10, stock: 1, visible: 0 });
    writes.length = 0;
    const preview = await previewAdopt(product);
    assert.equal(preview.json.result, "identity_only");
    const confirmed = await confirmAdopt(preview.json.previewId);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.snapshotPersisted, false);
    assert.equal(writes.length, 0);
    const adoption = await GiniBaselineAdoption.findOne({ brownstoreProductId: String(product._id), status: "adopted" }).lean();
    assert.equal(adoption.remotePrice, 10);
    assert.equal(adoption.remoteStock, 1);
    assert.equal(adoption.remoteVisibility, 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({ brownstoreProductId: String(product._id) }), 0);
    assert.equal(await GiniSyncOneAttempt.countDocuments({ requestStatus: "verified_success" }), 0);
  });

  it("rejects repeated confirmation and concurrent confirmation safely", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-ONCE", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61003, price: 10, stock: 1 });
    const preview = await previewAdopt(product);
    const [first, second] = await Promise.all([
      confirmAdopt(preview.json.previewId),
      confirmAdopt(preview.json.previewId),
    ]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const repeated = await confirmAdopt(preview.json.previewId);
    assert.equal(repeated.status, 409);
    assert.equal(await GiniProductIdentity.countDocuments({ brownstoreProductId: String(product._id) }), 1);
    assert.equal(writes.length, 0);
  });

  it("never treats failed lookup as absence and never adopts ambiguous SKU matches", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-FAIL", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61004, price: 10, stock: 1 });
    lookupMode = "failed";
    const failed = await previewAdopt(product);
    assert.equal(failed.status, 200, JSON.stringify(failed.json));
    assert.equal(failed.json.result, "blocked");
    assert.equal(failed.json.remoteIdentity.lookupFailed, true);
    assert.equal(failed.json.remoteIdentity.confirmedAbsent, false);
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);

    lookupMode = "ok";
    remoteProducts = [];
    pushRemote(product, { remoteId: 61005, price: 10, stock: 1 });
    pushRemote(product, { remoteId: 61006, price: 11, stock: 2 });
    const ambiguous = await previewAdopt(product);
    assert.equal(ambiguous.json.result, "blocked");
    assert.equal(ambiguous.json.blockers.includes("ambiguous_remote_match"), true);
    const blockedConfirm = await confirmAdopt(ambiguous.json.previewId);
    assert.equal(blockedConfirm.status, 409);
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
  });

  it("blocks merchant, ownership, and excluded SKU adoption", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-OWN", stock: 4 });
    const other = await createSimpleProduct({ sku: "ADOPT-OTHER", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61007, price: 10, stock: 1 });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(other._id),
      giniProductId: "61007",
      sku: "ADOPT-OTHER",
    });
    const owned = await previewAdopt(product);
    assert.equal(owned.json.result, "blocked");
    assert.equal(owned.json.blockers.includes("identity_owned_by_remote"), true);

    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { lastStatus: "error", lastAuthOk: false } });
    const disconnected = await previewAdopt(product);
    assert.equal(disconnected.json.result, "blocked");
    assert.equal(disconnected.json.blockers.includes("not_connected"), true);

    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { lastStatus: "connected", lastAuthOk: true } });
    const excluded = await createSimpleProduct({ sku: "11819", stock: 2 });
    pushRemote(excluded, { remoteId: 61008, price: 10, stock: 1 });
    const excludedPreview = await previewAdopt(excluded);
    assert.equal(excludedPreview.json.result, "blocked");
    assert.equal(excludedPreview.json.blockers.includes("operational_sku_excluded"), true);
    const excludedOther = await createSimpleProduct({ sku: "02071459890", stock: 2 });
    const excludedOtherPreview = await previewAdopt(excludedOther);
    assert.equal(excludedOtherPreview.json.blockers.includes("operational_sku_excluded"), true);
  });

  it("aborts confirmation when price, stock, or verification freshness changes", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-DRIFT", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61009, price: 10, stock: 1 });
    const preview = await previewAdopt(product);
    remoteProducts[0].price = 12;
    const drifted = await confirmAdopt(preview.json.previewId);
    assert.equal(drifted.status, 409);
    assert.equal(drifted.json.code, "adoption_evidence_changed");
    assert.equal(await GiniProductIdentity.countDocuments({ brownstoreProductId: String(product._id) }), 0);

    remoteProducts[0].price = 10;
    const fresh = await previewAdopt(product);
    await GiniBaselineAdoption.updateOne({ _id: fresh.json.previewId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const stale = await confirmAdopt(fresh.json.previewId);
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, "expired_preview");
  });

  it("does not authorize adoption from catalog audit evidence alone", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-AUDIT", stock: 4 });
    await mapCollection();
    const job = await GiniCatalogAuditJob.create({ merchantId: "6249", status: "complete", uniqueCount: 1, catalogReady: true });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: String(job._id),
      giniProductId: "61999",
      sku: "ADOPT-AUDIT",
      skuNormalized: "adopt-audit",
      matchStatus: "matched",
      protectionStatus: "unknown",
    });
    const preview = await previewAdopt(product);
    assert.equal(preview.json.result, "blocked");
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({}), 0);
  });

  it("allows identity-only controlled pilot eligibility and blocks missing adoption evidence", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "ADOPT-PILOT", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61010, price: 10, stock: 1, visible: 1 });
    await adoptProduct(product);
    await runChangedPreview();
    const prepared = await preparePilot(product);
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.campaign.status, "prepared", JSON.stringify(status.json));
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: status.json.campaign.id }).lean();
    assert.equal(items.length, 1);
    assert.equal(items[0].verificationEvidence.identityOnlyBaseline, true);
    const cancelled = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare/cancel", { body: {} });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));

    const missing = await createSimpleProduct({ sku: "ADOPT-MISSING", stock: 4 });
    pushRemote(missing, { remoteId: 61011, price: 10, stock: 1 });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(missing._id),
      giniProductId: "61011",
      sku: "ADOPT-MISSING",
    });
    await runChangedPreview();
    const blocked = await preparePilot(missing);
    assert.equal(blocked.status, 409);
    assert.equal(["missing_adoption_evidence", "missing_verified_snapshot"].includes(blocked.json.code), true);
  });

  it("blocks pilot execution when adopted remote evidence drifts", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createSimpleProduct({ sku: "ADOPT-EXEC", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61012, price: 10, stock: 1, visible: 1 });
    await adoptProduct(product);
    await runChangedPreview();
    const prepared = await preparePilot(product);
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { ...CAMPAIGN_ACKS, campaignId: status.json.campaign.id },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    remoteProducts[0].price = 15;
    writes.length = 0;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
      body: { campaignId: status.json.campaign.id },
    });
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForGiniChangedCampaignExecution();
    await waitForGiniFullSyncWorker();
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 0);
    const item = await GiniFullSyncItem.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(item.status, "requires_revalidation");
    assert.equal(item.reason, "adopted_remote_evidence_changed");
  });

  it("keeps standalone update working and leaves the production gate disabled", async () => {
    await connectMerchant();
    const product = await createSimpleProduct({ sku: "ADOPT-UPDATE", stock: 4 });
    await mapCollection();
    pushRemote(product, { remoteId: 61013, price: 10, stock: 1, visible: 1 });
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    writes.length = 0;
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: { ...UPDATE_ACKS, previewId: preview.json.previewId },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(writes.some((row) => row.method === "PATCH"), true);

    const previousFlag = process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    try {
      delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      assert.equal(isGiniProductionExecutionFlagEnabled(), false);
    } finally {
      if (previousFlag == null) delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
      else process.env.GINI_CAMPAIGN_EXECUTION_ENABLED = previousFlag;
    }
  });

  it("exposes the manual adoption action in EN, KU, and AR", () => {
    assert.equal(translations.en.giniBaselineAdopt, "Verify and adopt existing product");
    assert.equal(Boolean(translations.ku.giniBaselineAdopt), true);
    assert.equal(Boolean(translations.ar.giniBaselineAdopt), true);
    const source = fs.readFileSync(
      new URL("../../client/src/components/admin/platform/GiniSyncOneProduct.jsx", import.meta.url),
      "utf8"
    );
    assert.match(source, /giniBaselineAdopt/);
    assert.match(source, /giniBaselineAdoptNoRemoteWrite/);
    assert.match(source, /previewGiniBaselineAdoption/);
  });
});
