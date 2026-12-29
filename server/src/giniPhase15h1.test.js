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
import { GiniBackupEvidence } from "./models/GiniBackupEvidence.js";
import { GiniBulkBaselineAdoption } from "./models/GiniBulkBaselineAdoption.js";
import { GiniBulkBaselineAdoptionItem } from "./models/GiniBulkBaselineAdoptionItem.js";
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
import { GiniCatalogAuditJob } from "./models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation } from "./services/giniChangedSyncCampaign.js";
import {
  markInterruptedGiniBulkBaselineAdoptions,
  setGiniBulkBaselineAdoptionSleep,
  waitForGiniBulkBaselineAdoption,
} from "./services/giniBulkBaselineAdoption.js";
import { previewContextCacheStats, resetPreviewContextCache } from "./services/giniFullSyncReadiness.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { translations } from "../../client/src/i18n.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15h1-secret";

const CLIENT_ID = "gini-phase15h1-client-id";
const CLIENT_SECRET = "gini-phase15h1-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const ADOPT_ACKS = {
  confirm: true,
  acknowledgeNoRemoteWrite: true,
  acknowledgeLocalPersistenceOnly: true,
  acknowledgeApprovedScope: true,
};

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let backupFile = "";
let lookupMode = "ok";
const remoteReads = [];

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
      remoteReads.push({ path: parsed.pathname, sku: parsed.searchParams.get("sku") || "" });
      if (lookupMode === "rate_limited") return mockResponse(429, { message: "Too many requests" }, { "retry-after": "1" });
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
      remoteReads.push({ path: parsed.pathname, id: decodeURIComponent(detail[1]) });
      if (lookupMode === "rate_limited") return mockResponse(429, { message: "Too many requests" }, { "retry-after": "1" });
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

function pushRemote(product, { remoteId, price = 10, stock = 1, visible = 1, sku } = {}) {
  remoteProducts.push({
    id: remoteId,
    sku: sku || product.itemCode,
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

async function startAdoptionPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/baseline-adoption/preview", { body: {} });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  await waitForGiniBulkBaselineAdoption();
  return call("GET", "/api/admin/platforms/gini/baseline-adoption");
}

async function confirmAndStart(scopeFingerprint) {
  const confirmed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
    body: { ...ADOPT_ACKS, scopeFingerprint },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  await recordBackup();
  const started = await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  await waitForGiniBulkBaselineAdoption();
  return call("GET", "/api/admin/platforms/gini/baseline-adoption");
}

describe("Gini Phase 15H.1 controlled bulk baseline adoption", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15h1"));
    const user = await User.create({
      email: "gini-phase15h1@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15h1-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
    await Promise.all([
      GiniBulkBaselineAdoption.syncIndexes(),
      GiniBulkBaselineAdoptionItem.syncIndexes(),
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
      GiniProductIdentity.syncIndexes(),
      GiniSyncSnapshot.syncIndexes(),
      GiniBaselineAdoption.syncIndexes(),
    ]);
  });

  after(async () => {
    setGiniFetch(null);
    await waitForGiniBulkBaselineAdoption();
    await waitForGiniChangedCampaignPreparation();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
    if (backupFile && fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
  });

  beforeEach(async () => {
    writes.length = 0;
    remoteReads.length = 0;
    remoteProducts = [];
    lookupMode = "ok";
    setGiniBulkBaselineAdoptionSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    await waitForGiniBulkBaselineAdoption();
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
      GiniBackupEvidence.deleteMany({}),
      GiniBulkBaselineAdoption.deleteMany({}),
      GiniBulkBaselineAdoptionItem.deleteMany({}),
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
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("keeps mixed canary ownership rejection counts visible when legacy remotes lack identities", async () => {
    await connectMerchant();
    await recordBackup();
    await createSimpleProduct({ sku: "CANARY-NEW-LEGACY", stock: 2 });
    const update = await createSimpleProduct({ sku: "CANARY-UPD-LEGACY", stock: 4, price: 100000 });
    pushRemote(update, { remoteId: 91001, price: 10, stock: 1 });
    await mapCollection();
    await runChangedPreview();
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: { mode: "catalog_canary" },
    });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(status.json.campaign.status, "failed");
    assert.match(String(status.json.campaign.lastError || ""), /Ownership rejections: [1-9]/);
    assert.match(String(status.json.campaign.lastError || ""), /Updates without identity: [1-9]/);
    assert.equal(status.json.campaign.ownershipRejectionCount >= 1, true, JSON.stringify(status.json.campaign));
    assert.equal(status.json.campaign.ownershipDiagnostics.noIdentity >= 1, true);
    assert.equal(status.json.campaign.ownershipDiagnostics.withIdentity, 0);
    assert.equal(status.json.campaign.manualReviewCount >= 1, true);
    assert.equal(writes.length, 0);
  });

  it("previews legacy remotes without identities and does not adopt from catalog audit evidence", async () => {
    await connectMerchant();
    const match = await createSimpleProduct({ sku: "ADOPT-BULK-MATCH", stock: 4 });
    const diff = await createSimpleProduct({ sku: "ADOPT-BULK-DIFF", stock: 4 });
    const excluded = await createSimpleProduct({ sku: "11819", stock: 2 });
    pushRemote(match, { remoteId: 91011, price: 70000, stock: 4 });
    const approved = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(match._id) },
    });
    remoteProducts[0].price = approved.json.pricing.finalPrice;
    remoteProducts[0].quantity = approved.json.stock;
    pushRemote(diff, { remoteId: 91012, price: 10, stock: 1 });
    pushRemote(excluded, { remoteId: 91013, price: 10, stock: 1 });
    await GiniCatalogAuditJob.create({ merchantId: "6249", status: "complete", uniqueCount: 2, catalogReady: true });
    await mapCollection();
    await runChangedPreview();
    writes.length = 0;
    const preview = await startAdoptionPreview();
    assert.equal(preview.json.job.status, "previewed", JSON.stringify(preview.json));
    assert.equal(preview.json.job.remoteWrites, 0);
    assert.equal(preview.json.job.catalogAuditUsed, false);
    assert.equal(preview.json.job.eligibleCount >= 2, true, JSON.stringify(preview.json.job));
    const items = await call("GET", "/api/admin/platforms/gini/baseline-adoption/items?limit=25");
    const matchItem = items.json.items.find((row) => row.sku === "ADOPT-BULK-MATCH");
    const diffItem = items.json.items.find((row) => row.sku === "ADOPT-BULK-DIFF");
    const excludedItem = items.json.items.find((row) => row.sku === "11819");
    assert.equal(matchItem.result, "identity_and_snapshot");
    assert.equal(diffItem.result, "identity_only");
    assert.equal(excludedItem.status === "blocked" || excludedItem.blockers.includes("operational_sku_excluded"), true);
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    assert.equal(writes.length, 0);
  });

  it("requires a separately approved 5-product pilot before bulk adoption and never writes remotely", async () => {
    await connectMerchant();
    const products = [];
    for (let index = 1; index <= 7; index += 1) {
      const product = await createSimpleProduct({ sku: `ADOPT-PILOT-${index}`, stock: 4, price: 100000 });
      pushRemote(product, { remoteId: 91100 + index, price: 10, stock: 1, visible: 1 });
      products.push(product);
    }
    await mapCollection();
    await runChangedPreview();
    const preview = await startAdoptionPreview();
    assert.equal(preview.json.job.status, "previewed", JSON.stringify(preview.json));
    const blockedBulk = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(blockedBulk.status, 409);
    assert.equal(blockedBulk.json.code, "adoption_pilot_required");
    const tooMany = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: {
        productIds: products.slice(0, 6).map((row) => String(row._id)),
        skus: products.slice(0, 6).map((row) => row.itemCode),
      },
    });
    assert.equal(tooMany.status, 409);
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: {
        productIds: products.slice(0, 5).map((row) => String(row._id)),
        skus: products.slice(0, 5).map((row) => row.itemCode),
      },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    assert.equal(prepared.json.job.approvalScope.mode, "adoption_pilot");
    assert.equal(prepared.json.job.approvalScope.pairs.length, 5);
    const missingAck = await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { confirm: true },
    });
    assert.equal(missingAck.status, 400);
    writes.length = 0;
    const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(done.json.job.status, "completed", JSON.stringify(done.json.job));
    assert.equal(done.json.job.adoptedCount, 5);
    assert.equal(writes.length, 0);
    assert.equal(await GiniProductIdentity.countDocuments({}), 5);
    assert.equal(await GiniSyncSnapshot.countDocuments({}), 0);
    assert.equal(await GiniSyncOneAttempt.countDocuments({ requestStatus: "verified_success" }), 0);
    const bulkPrepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(bulkPrepared.status, 200, JSON.stringify(bulkPrepared.json));
    assert.equal(bulkPrepared.json.job.approvalScope.mode, "adoption_bulk");
    assert.equal(bulkPrepared.json.job.approvalScope.pairs.length, 2);
    const bulkDone = await confirmAndStart(bulkPrepared.json.job.scopeFingerprint);
    assert.equal(["completed", "completed_with_issues"].includes(bulkDone.json.job.status), true, JSON.stringify(bulkDone.json.job));
    assert.equal(await GiniProductIdentity.countDocuments({}), 7);
    assert.equal(writes.length, 0);
  });

  it("persists a verified snapshot only when live remote values match and keeps identity-only otherwise", async () => {
    await connectMerchant();
    const match = await createSimpleProduct({ sku: "ADOPT-SNAP-MATCH", stock: 4 });
    const diff = await createSimpleProduct({ sku: "ADOPT-SNAP-DIFF", stock: 4 });
    const validated = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(match._id) },
    });
    pushRemote(match, {
      remoteId: 91201,
      price: validated.json.pricing.finalPrice,
      stock: validated.json.stock,
    });
    pushRemote(diff, { remoteId: 91202, price: 11, stock: 2 });
    await mapCollection();
    await runChangedPreview();
    await startAdoptionPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [String(match._id), String(diff._id)], skus: [match.itemCode, diff.itemCode] },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(done.json.job.status, "completed", JSON.stringify(done.json.job));
    const matchSnapshot = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(match._id) }).lean();
    const diffSnapshot = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(diff._id) }).lean();
    assert.equal(matchSnapshot?.status, "verified");
    assert.equal(diffSnapshot, null);
    const identityOnly = await GiniBaselineAdoption.findOne({ brownstoreProductId: String(diff._id), status: "adopted" }).lean();
    assert.equal(identityOnly.result, "identity_only");
    assert.equal(writes.length, 0);
  });

  it("blocks duplicate, ambiguous, conflicting, and drifted adoption candidates", async () => {
    await connectMerchant();
    const owned = await createSimpleProduct({ sku: "ADOPT-OWNED", stock: 4 });
    const other = await createSimpleProduct({ sku: "ADOPT-OTHER", stock: 4 });
    const ambiguous = await createSimpleProduct({ sku: "ADOPT-AMBIG", stock: 4 });
    const drift = await createSimpleProduct({ sku: "ADOPT-DRIFT", stock: 4 });
    pushRemote(owned, { remoteId: 91301, price: 10, stock: 1 });
    pushRemote(ambiguous, { remoteId: 91302, price: 10, stock: 1 });
    pushRemote(ambiguous, { remoteId: 91303, price: 11, stock: 2 });
    pushRemote(drift, { remoteId: 91304, price: 10, stock: 1 });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(other._id),
      giniProductId: "91301",
      sku: "ADOPT-OTHER",
    });
    await mapCollection();
    await runChangedPreview();
    const preview = await startAdoptionPreview();
    const items = await call("GET", "/api/admin/platforms/gini/baseline-adoption/items?limit=25");
    const ownedItem = items.json.items.find((row) => row.sku === "ADOPT-OWNED");
    const ambigItem = items.json.items.find((row) => row.sku === "ADOPT-AMBIG");
    assert.equal(Boolean(ownedItem), true, JSON.stringify(items.json));
    assert.equal(Boolean(ambigItem), true, JSON.stringify(items.json));
    assert.equal(["blocked", "manual_review"].includes(ownedItem.status), true, JSON.stringify(ownedItem));
    assert.equal(ownedItem.blockers.includes("identity_owned_by_remote"), true);
    assert.equal(ambigItem.blockers.includes("ambiguous_remote_match"), true);
    const driftItem = items.json.items.find((row) => row.sku === "ADOPT-DRIFT");
    assert.equal(driftItem.status, "eligible");
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [driftItem.brownstoreProductId], skus: [driftItem.sku] },
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    remoteProducts.find((row) => row.sku === "ADOPT-DRIFT").price = 99;
    const done = await confirmAndStart(prepared.json.job.scopeFingerprint);
    assert.equal(done.json.job.rejectedCount >= 1, true, JSON.stringify(done.json.job));
    assert.equal(await GiniProductIdentity.countDocuments({ brownstoreProductId: driftItem.brownstoreProductId }), 0);
    assert.equal(writes.length, 0);
    assert.equal(preview.json.job.manualReviewCount >= 1, true);
  });

  it("pauses, resumes, and revalidates stale identity-only evidence without extending expiry blindly", async () => {
    await connectMerchant();
    const first = await createSimpleProduct({ sku: "ADOPT-PAUSE-1", stock: 4 });
    const second = await createSimpleProduct({ sku: "ADOPT-PAUSE-2", stock: 4 });
    pushRemote(first, { remoteId: 91401, price: 10, stock: 1 });
    pushRemote(second, { remoteId: 91402, price: 10, stock: 1 });
    await mapCollection();
    await runChangedPreview();
    await startAdoptionPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [String(first._id), String(second._id)], skus: [first.itemCode, second.itemCode] },
    });
    let pausedOnce = false;
    setGiniBulkBaselineAdoptionSleep(async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        await call("POST", "/api/admin/platforms/gini/baseline-adoption/pause");
      }
    });
    await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { ...ADOPT_ACKS, scopeFingerprint: prepared.json.job.scopeFingerprint },
    });
    await recordBackup();
    const missingStartConfirm = await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: {} });
    assert.equal(missingStartConfirm.status, 400);
    await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
    await waitForGiniBulkBaselineAdoption();
    const paused = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(paused.json.job.status, "paused", JSON.stringify(paused.json.job));
    setGiniBulkBaselineAdoptionSleep(async () => {});
    const resumed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/resume", { body: {} });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    await waitForGiniBulkBaselineAdoption();
    const done = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(done.json.job.status, "completed", JSON.stringify(done.json.job));
    await GiniBaselineAdoption.updateMany(
      { status: "adopted" },
      { $set: { verifiedAt: new Date(Date.now() - 3 * 60 * 60 * 1000), adoptedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) } }
    );
    const stale = await GiniBaselineAdoption.findOne({ brownstoreProductId: String(first._id), status: "adopted" }).lean();
    const { revalidateAdoptedBaselineFreshness } = await import("./services/giniBaselineAdoption.js");
    const live = await revalidateAdoptedBaselineFreshness(stale, {
      merchantId: "6249",
      productId: String(first._id),
      sku: first.itemCode,
      giniProductId: "91401",
    });
    assert.equal(live.ok, true);
    assert.equal(live.liveRevalidated, true);
    const unchanged = await GiniBaselineAdoption.findById(stale._id).lean();
    assert.equal(new Date(unchanged.verifiedAt).getTime(), new Date(stale.verifiedAt).getTime());
    remoteProducts.find((row) => row.sku === "ADOPT-PAUSE-1").price = 44;
    const drifted = await revalidateAdoptedBaselineFreshness(stale, {
      merchantId: "6249",
      productId: String(first._id),
      sku: first.itemCode,
      giniProductId: "91401",
    });
    assert.equal(drifted.ok, false);
    assert.equal(drifted.reason, "adopted_remote_evidence_changed");
    assert.equal(writes.length, 0);
  });

  it("exposes bulk adoption controls in Old Products Management", () => {
    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniOldProducts.jsx", import.meta.url), "utf8");
    const panel = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniBulkBaselineAdoption.jsx", import.meta.url), "utf8");
    assert.match(source, /GiniBulkBaselineAdoption/);
    assert.match(panel, /acknowledgeApprovedScope/);
    assert.match(panel, /prepareGiniBulkBaselineAdoptionPilot/);
    assert.match(panel, /giniBulkAdoptionConfirm/);
    assert.match(panel, /giniBulkAdoptionStart/);
    assert.doesNotMatch(panel, /startGiniBulkBaselineAdoption\(\{ jobId: live.id \}\)/);
    for (const lang of ["en", "ku", "ar"]) {
      for (const key of [
        "giniBulkBaselineAdoption",
        "giniOwnershipRejections",
        "giniBulkAdoptionAckScope",
        "giniBulkAdoptionConfirm",
        "giniBulkAdoptionStart",
      ]) {
        assert.equal(typeof translations[lang][key], "string");
      }
    }
  });

  it("cannot adopt an unrelated remote from an exact SKU or catalog-audit match alone", async () => {
    await connectMerchant();
    const local = await createSimpleProduct({ sku: "ADOPT-LOCAL-SKU", stock: 4 });
    const other = await createSimpleProduct({ sku: "ADOPT-OTHER-SKU", stock: 4 });
    pushRemote(other, { remoteId: 91991, price: 10, stock: 1, sku: "ADOPT-OTHER-SKU" });
    await GiniCatalogAuditJob.create({ merchantId: "6249", status: "complete", uniqueCount: 1, catalogReady: true });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: "audit-unrelated",
      giniProductId: "91991",
      sku: "ADOPT-LOCAL-SKU",
      matchStatus: "matched",
      brownstoreProductId: String(local._id),
    });
    await mapCollection();
    await runChangedPreview();
    await startAdoptionPreview();
    const items = await call("GET", "/api/admin/platforms/gini/baseline-adoption/items?limit=25");
    const localItem = items.json.items.find((row) => row.sku === "ADOPT-LOCAL-SKU");
    if (localItem) {
      assert.equal(localItem.status === "eligible", false, JSON.stringify(localItem));
      assert.notEqual(localItem.giniProductId, "91991");
    }
    const inspected = await call("POST", "/api/admin/platforms/gini/sync-one/baseline-adoption/preview", {
      body: { productId: String(local._id) },
    });
    assert.equal(inspected.status, 200, JSON.stringify(inspected.json));
    assert.equal(inspected.json.blocked, true, JSON.stringify(inspected.json));
    assert.notEqual(String(inspected.json.giniProductId || ""), "91991");
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [String(local._id)], skus: [local.itemCode] },
    });
    assert.equal(prepared.status, 409);
    assert.equal(await GiniProductIdentity.countDocuments({ brownstoreProductId: String(local._id) }), 0);
    assert.equal(writes.length, 0);
  });

  it("requires backup, fingerprint, production authorization, and a verified pilot before persistence", async () => {
    await connectMerchant();
    const products = [];
    for (let index = 1; index <= 6; index += 1) {
      const product = await createSimpleProduct({ sku: `ADOPT-GATE-${index}`, stock: 4 });
      pushRemote(product, { remoteId: 92000 + index, price: 10, stock: 1 });
      products.push(product);
    }
    await mapCollection();
    await runChangedPreview();
    await startAdoptionPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: {
        productIds: products.slice(0, 5).map((row) => String(row._id)),
        skus: products.slice(0, 5).map((row) => row.itemCode),
      },
    });
    const missingFingerprint = await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { ...ADOPT_ACKS },
    });
    assert.equal(missingFingerprint.status, 409);
    const confirmed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { ...ADOPT_ACKS, scopeFingerprint: prepared.json.job.scopeFingerprint },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    const missingBackup = await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
    assert.equal(missingBackup.status, 409);
    assert.equal(missingBackup.json.code, "database_backup_unverified");
    await recordBackup();
    const previousEnv = process.env.NODE_ENV;
    const previousFlag = process.env.GINI_BASELINE_ADOPTION_ENABLED;
    const previousCatalog = process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
      process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED = "1";
      const blocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
      assert.equal(blocked.status, 403);
      assert.equal(blocked.json.code, "baseline_adoption_not_authorized");
    } finally {
      process.env.NODE_ENV = previousEnv;
      if (previousFlag == null) delete process.env.GINI_BASELINE_ADOPTION_ENABLED;
      else process.env.GINI_BASELINE_ADOPTION_ENABLED = previousFlag;
      if (previousCatalog == null) delete process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED;
      else process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED = previousCatalog;
    }
    remoteProducts.find((row) => row.sku === "ADOPT-GATE-1").price = 77;
    const started = await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    await waitForGiniBulkBaselineAdoption();
    const drifted = await GiniBulkBaselineAdoption.findOne({}).lean();
    assert.equal(drifted.status, "completed_with_issues", JSON.stringify(drifted));
    const bulkBlocked = await call("POST", "/api/admin/platforms/gini/baseline-adoption/bulk/prepare", { body: {} });
    assert.equal(bulkBlocked.status, 409);
    assert.equal(bulkBlocked.json.code, "adoption_pilot_required");
    assert.equal(writes.length, 0);
  });

  it("recovers interrupted preview and partial persistence without automatic resume", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createSimpleProduct({ sku: "ADOPT-RECOVER-1", stock: 4 });
    const second = await createSimpleProduct({ sku: "ADOPT-RECOVER-2", stock: 4 });
    pushRemote(first, { remoteId: 92101, price: 10, stock: 1 });
    pushRemote(second, { remoteId: 92102, price: 10, stock: 1 });
    await mapCollection();
    await runChangedPreview();
    const previewedFirst = await startAdoptionPreview();
    assert.equal(previewedFirst.json.job.status, "previewed", JSON.stringify(previewedFirst.json.job));
    await GiniBulkBaselineAdoption.updateOne({}, { $set: { status: "interrupted", phase: "preview" } });
    const interruptedPreview = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(interruptedPreview.json.job.status, "interrupted");
    assert.equal(interruptedPreview.json.job.phase, "preview");
    const resumedPreview = await call("POST", "/api/admin/platforms/gini/baseline-adoption/resume", { body: {} });
    assert.equal(resumedPreview.status, 200, JSON.stringify(resumedPreview.json));
    await waitForGiniBulkBaselineAdoption();
    const previewed = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(previewed.json.job.status, "previewed", JSON.stringify(previewed.json.job));
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [String(first._id), String(second._id)], skus: [first.itemCode, second.itemCode] },
    });
    await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { ...ADOPT_ACKS, scopeFingerprint: prepared.json.job.scopeFingerprint },
    });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(first._id),
      giniProductId: "92101",
      sku: first.itemCode,
    });
    await GiniBulkBaselineAdoptionItem.updateOne(
      { brownstoreProductId: String(first._id) },
      { $set: { status: "processing" } }
    );
    await GiniBulkBaselineAdoption.updateOne({}, { $set: { status: "running", phase: "adoption_pilot" } });
    await markInterruptedGiniBulkBaselineAdoptions();
    const interrupted = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(interrupted.json.job.status, "interrupted");
    const recoveredItem = await GiniBulkBaselineAdoptionItem.findOne({ brownstoreProductId: String(first._id) }).lean();
    assert.equal(recoveredItem.status, "pending");
    const resumed = await call("POST", "/api/admin/platforms/gini/baseline-adoption/resume", { body: {} });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.json));
    await waitForGiniBulkBaselineAdoption();
    const done = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(done.json.job.status, "completed", JSON.stringify(done.json.job));
    assert.equal(await GiniProductIdentity.countDocuments({}), 2);
    assert.equal(await GiniBaselineAdoption.countDocuments({ status: "adopted" }), 2);
    assert.equal(writes.length, 0);
  });

  it("pauses on rate limits and measures a large paginated adoption preview", async () => {
    await connectMerchant();
    await GiniFullSyncConfig.findOneAndUpdate({ merchantId: "6249" }, { $set: { maxParentProducts: 50 } });
    for (let index = 1; index <= 30; index += 1) {
      const product = await createSimpleProduct({ sku: `ADOPT-PAGE-${String(index).padStart(2, "0")}`, stock: 4 });
      pushRemote(product, { remoteId: 92200 + index, price: 10, stock: 1 });
    }
    await mapCollection();
    await runChangedPreview();
    resetPreviewContextCache();
    remoteReads.length = 0;
    const queryCounts = { total: 0, identities: 0 };
    mongoose.set("debug", (collection) => {
      queryCounts.total += 1;
      if (collection === "giniproductidentities") queryCounts.identities += 1;
    });
    const heapBefore = process.memoryUsage();
    const preview = await startAdoptionPreview();
    const heapAfter = process.memoryUsage();
    mongoose.set("debug", false);
    const previewStats = previewContextCacheStats();
    console.log(
      JSON.stringify({
        phase: "15H.1-preview",
        items: 30,
        queryCounts,
        remoteReads: remoteReads.length,
        previewContextLoads: previewStats.loads,
        previewContextHits: previewStats.hits,
        heapBefore: heapBefore.heapUsed,
        heapAfter: heapAfter.heapUsed,
        scannedCount: preview.json.job.scannedCount,
        eligibleCount: preview.json.job.eligibleCount,
      })
    );
    assert.equal(preview.json.job.status, "previewed", JSON.stringify(preview.json.job));
    assert.equal(preview.json.job.scannedCount, 30);
    assert.equal(queryCounts.identities < 30 * 8, true, JSON.stringify(queryCounts));
    assert.equal(queryCounts.total < 30 * 80, true, JSON.stringify(queryCounts));
    assert.equal(previewStats.loads <= 2, true, JSON.stringify(previewStats));
    assert.equal(heapAfter.heapUsed - heapBefore.heapUsed < 80 * 1024 * 1024, true);
    assert.equal(remoteReads.length >= 30, true);
    const page1 = await call("GET", "/api/admin/platforms/gini/baseline-adoption/items?page=1&limit=25");
    const page2 = await call("GET", "/api/admin/platforms/gini/baseline-adoption/items?page=2&limit=25");
    assert.equal(page1.json.items.length, 25);
    assert.equal(page2.json.items.length >= 5, true);
    const first = page1.json.items[0];
    const prepared = await call("POST", "/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      body: { productIds: [first.brownstoreProductId], skus: [first.sku] },
    });
    await recordBackup();
    await call("POST", "/api/admin/platforms/gini/baseline-adoption/confirm", {
      body: { ...ADOPT_ACKS, scopeFingerprint: prepared.json.job.scopeFingerprint },
    });
    lookupMode = "rate_limited";
    await call("POST", "/api/admin/platforms/gini/baseline-adoption/start", { body: { confirm: true } });
    await waitForGiniBulkBaselineAdoption();
    lookupMode = "ok";
    const paused = await call("GET", "/api/admin/platforms/gini/baseline-adoption");
    assert.equal(paused.json.job.status, "paused", JSON.stringify(paused.json.job));
    const pending = await GiniBulkBaselineAdoptionItem.findOne({ brownstoreProductId: first.brownstoreProductId }).lean();
    assert.equal(pending.status, "pending");
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    assert.equal(writes.length, 0);
  });
});
