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
  estimatedGiniCallsForItem,
  rateLimitCooldownMs,
  remainingQuotaInsufficient,
} from "./services/giniRateLimit.js";
import { findValidSuccessfulMixedCanary } from "./services/giniCatalogCanaryAuthorization.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15i5-secret";

const CLIENT_ID = "gini-phase15i5-client-id";
const CLIENT_SECRET = "gini-phase15i5-client-secret";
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
let nextRemoteId = 99100;
let rateLimitEnabled = false;
let remaining = 60;
let forceGet429 = false;
let forceWrite429 = false;
let lookupFailSku = "";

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

function rateHeaders(headers = {}) {
  if (!rateLimitEnabled) return headers;
  return { ...headers, "x-ratelimit-remaining": String(Math.max(0, remaining)) };
}

function mockResponse(status, body = {}, headers = {}) {
  const text = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const merged = rateHeaders(headers);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return merged["content-type"] || "application/json";
        if (key === "retry-after") return merged["retry-after"] || null;
        return merged[key] || null;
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

function consumeQuota() {
  if (!rateLimitEnabled) return null;
  if (remaining <= 0) {
    remaining = 0;
    return mockResponse(429, { message: "rate limited" }, { "retry-after": "1", "x-ratelimit-remaining": "0" });
  }
  remaining -= 1;
  return null;
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    const parsed = new URL(url);
    const limited = consumeQuota();
    if (limited) return limited;
    if (method !== "GET") writes.push({ method, path: parsed.pathname, body: options?.body || null });
    if (forceGet429 && method === "GET" && parsed.pathname.includes("/products")) {
      return mockResponse(429, { message: "rate limited" }, { "retry-after": "1", "x-ratelimit-remaining": "0" });
    }
    if (forceWrite429 && method !== "GET") {
      return mockResponse(429, { message: "rate limited" }, { "retry-after": "1", "x-ratelimit-remaining": "0" });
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
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      if (lookupFailSku && sku === lookupFailSku) {
        return mockResponse(500, { message: "lookup failed" });
      }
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

async function resumeCampaign(campaignId) {
  return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/resume", { body: { campaignId } });
}

async function seedIdentityOnlyCatalog({ prefix = "P15I5" } = {}) {
  const creates = [];
  const updates = [];
  for (let index = 1; index <= 5; index += 1) {
    creates.push(await createSimpleProduct({ sku: `${prefix}-NEW-${index}`, stock: index === 1 ? 0 : 2 }));
  }
  for (let index = 1; index <= 5; index += 1) {
    const product = await createSimpleProduct({ sku: `${prefix}-UPD-${index}`, stock: index === 1 ? 0 : 4, price: 100000 });
    pushRemote(product, {
      remoteId: 92000 + index,
      price: 70000,
      stock: index === 1 ? 0 : 1,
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
  }
}

async function prepareConfirmedCanary(prefix) {
  await connectMerchant();
  await recordBackup();
  const { updates } = await seedIdentityOnlyCatalog({ prefix });
  await mapCollection();
  await adoptIdentityOnlyUpdates(updates);
  await runChangedPreview();
  const prepared = await prepareCatalog({ mode: "catalog_canary" });
  assert.equal(prepared.json.campaign.status, "prepared", prepared.json.campaign.lastError);
  const confirmed = await confirmCampaign(prepared.json.campaign.id);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  return prepared.json.campaign.id;
}

async function waitForCampaignIdle() {
  await waitForGiniChangedCampaignExecution();
  await waitForGiniFullSyncWorker();
  return call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
}

async function clearCooldown(campaignId) {
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    { $set: { rateLimitCooldownUntil: new Date(Date.now() - 1000) } }
  );
}

async function resumeUntilComplete(campaignId, { maxResumes = 12 } = {}) {
  let status = await waitForCampaignIdle();
  let resumes = 0;
  while (status.json.campaign.status === "paused" && resumes < maxResumes) {
    resumes += 1;
    remaining = 60;
    rateLimitEnabled = true;
    forceGet429 = false;
    await clearCooldown(campaignId);
    const resumed = await resumeCampaign(campaignId);
    assert.equal(resumed.status, 202, JSON.stringify(resumed.json));
    status = await waitForCampaignIdle();
  }
  return { status, resumes };
}

function createdSkus(prefix) {
  return writes
    .filter((row) => row.method === "POST")
    .map((row) => row.body?.get?.("sku") || "")
    .filter((sku) => String(sku).startsWith(`${prefix}-NEW-`));
}

describe("Gini Phase 15I.5 rate limit safety", { concurrency: 1, timeout: 300000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15i5"));
    const user = await User.create({
      email: "gini-phase15i5@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-phase15i5-backup-${Date.now()}.bin`);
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
    nextRemoteId = 99100;
    rateLimitEnabled = false;
    remaining = 60;
    forceGet429 = false;
    forceWrite429 = false;
    lookupFailSku = "";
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

  it("estimates item cost, respects Retry-After, and treats unknown remaining as non-blocking", () => {
    assert.equal(estimatedGiniCallsForItem({ requestedAction: "READY_TO_CREATE_SIMPLE" }), 10);
    assert.equal(estimatedGiniCallsForItem({ requestedAction: "READY_TO_UPDATE_SIMPLE" }), 8);
    assert.equal(rateLimitCooldownMs("12"), 12000);
    assert.equal(rateLimitCooldownMs(""), 60000);
    assert.equal(remainingQuotaInsufficient("", 8), false);
    assert.equal(remainingQuotaInsufficient("7", 8), true);
    assert.equal(remainingQuotaInsufficient("8", 8), false);
    assert.equal(remainingQuotaInsufficient("0", 7), true);
  });

  it("completes a 10-item mixed canary across multiple rate-limit windows with 10/10 verified successes", async () => {
    const campaignId = await prepareConfirmedCanary("WIN");
    rateLimitEnabled = true;
    remaining = 18;
    writes.length = 0;
    const started = await startCampaign(campaignId);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const first = await waitForCampaignIdle();
    assert.equal(first.json.campaign.status, "paused", JSON.stringify(first.json.campaign));
    const blocked = await resumeCampaign(campaignId);
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(blocked.json.code, "rate_limit_cooldown");
    const { status, resumes } = await resumeUntilComplete(campaignId);
    assert.equal(resumes >= 1, true);
    assert.equal(status.json.campaign.status, "completed", JSON.stringify(status.json.campaign));
    assert.equal(status.json.catalogReadiness.canary.verifiedCreates, 5);
    assert.equal(status.json.catalogReadiness.canary.verifiedUpdates, 5);
    assert.equal(status.json.catalogReadiness.canary.failedCount, 0);
    assert.equal(status.json.catalogReadiness.canary.unresolvedCount, 0);
    assert.equal(status.json.catalogReadiness.canary.verificationStatus, "verified_success");
    const items = await GiniChangedSyncCampaignItem.find({ campaignId }).lean();
    assert.equal(items.length, 10);
    assert.equal(items.every((item) => item.status === "verified"), true);
    assert.equal(items.some((item) => item.status === "requires_revalidation"), false);
    const posts = createdSkus("WIN");
    assert.equal(posts.length, 5);
    assert.equal(new Set(posts).size, 5);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 5);
    assert.equal(await findValidSuccessfulMixedCanary("6249") != null, true);
  });

  it("keeps a pre-write HTTP 429 item pending and retries it after the window without a write", async () => {
    const campaignId = await prepareConfirmedCanary("PRE");
    rateLimitEnabled = true;
    remaining = 60;
    forceGet429 = true;
    writes.length = 0;
    const started = await startCampaign(campaignId);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const paused = await waitForCampaignIdle();
    assert.equal(paused.json.campaign.status, "paused", JSON.stringify(paused.json.campaign));
    assert.equal(writes.length, 0);
    const jobItems = await GiniFullSyncItem.find({ campaignId }).lean();
    assert.equal(jobItems.length, 10);
    assert.equal(jobItems.every((item) => item.status === "pending"), true, JSON.stringify(jobItems.map((item) => ({ sku: item.sku, status: item.status, reason: item.reason }))));
    assert.equal(jobItems.some((item) => item.status === "requires_revalidation"), false);
    const campaignItems = await GiniChangedSyncCampaignItem.find({ campaignId }).lean();
    assert.equal(campaignItems.every((item) => item.status === "pending"), true);
    forceGet429 = false;
    remaining = 60;
    const { status: done } = await resumeUntilComplete(campaignId);
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    assert.equal(done.json.catalogReadiness.canary.verifiedCreates, 5);
    assert.equal(done.json.catalogReadiness.canary.verifiedUpdates, 5);
    assert.equal(createdSkus("PRE").length, 5);
  });

  it("does not retry POST or PATCH after a write HTTP 429 and preserves reconciliation", async () => {
    const campaignId = await prepareConfirmedCanary("WRT");
    forceWrite429 = true;
    writes.length = 0;
    const started = await startCampaign(campaignId);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const stopped = await waitForCampaignIdle();
    assert.equal(
      ["paused", "interrupted", "reconciliation_required"].includes(stopped.json.campaign.status),
      true,
      JSON.stringify(stopped.json.campaign)
    );
    const writeCount = writes.length;
    assert.equal(writeCount >= 1, true);
    const resume = await resumeCampaign(campaignId);
    assert.equal([409, 202].includes(resume.status), true);
    await waitForCampaignIdle();
    assert.equal(writes.length, writeCount);
    const uncertain = await GiniFullSyncItem.find({ campaignId, status: "reconciliation_required" }).lean();
    assert.equal(uncertain.length >= 1, true);
  });

  it("still marks a genuine remote lookup failure as requires_revalidation", async () => {
    const campaignId = await prepareConfirmedCanary("LOOK");
    lookupFailSku = "LOOK-UPD-1";
    writes.length = 0;
    const started = await startCampaign(campaignId);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    await waitForCampaignIdle();
    const failed = await GiniFullSyncItem.findOne({ sku: "LOOK-UPD-1" }).lean();
    assert.equal(failed.status, "requires_revalidation");
    assert.equal(failed.reason, "failed_remote_lookup");
    const campaignItem = await GiniChangedSyncCampaignItem.findOne({ campaignId, sku: "LOOK-UPD-1" }).lean();
    assert.equal(campaignItem.status, "requires_revalidation");
    assert.equal(writes.filter((row) => row.method === "PATCH" && String(row.path).includes("/stock")).length < 5, true);
  });

  it("preserves mixed-canary 10/10 verification when remaining headers are absent", async () => {
    const campaignId = await prepareConfirmedCanary("SAFE");
    writes.length = 0;
    const started = await startCampaign(campaignId);
    assert.equal(started.status, 202, JSON.stringify(started.json));
    const done = await waitForCampaignIdle();
    assert.equal(done.json.campaign.status, "completed", JSON.stringify(done.json.campaign));
    assert.equal(done.json.catalogReadiness.canary.verifiedCreates, 5);
    assert.equal(done.json.catalogReadiness.canary.verifiedUpdates, 5);
    assert.equal(done.json.catalogReadiness.canary.unresolvedCount, 0);
    const updateItems = await GiniChangedSyncCampaignItem.find({
      campaignId,
      requestedAction: "READY_TO_UPDATE_SIMPLE",
    }).lean();
    assert.equal(updateItems.every((item) => item.status === "verified"), true);
    assert.equal(remoteProducts.find((row) => row.sku === "SAFE-UPD-1").quantity, 0);
  });
});
