import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { User } from "./models/User.js";
import { Product } from "./models/Product.js";
import { Partner } from "./models/Partner.js";
import { GiniConnection } from "./models/GiniConnection.js";
import { GiniCollectionMapping } from "./models/GiniCollectionMapping.js";
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { GiniRemoteCatalogSnapshot } from "./models/GiniRemoteCatalogSnapshot.js";
import { GiniRemoteCatalogProduct } from "./models/GiniRemoteCatalogProduct.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { setGiniChangedPreviewSleep, waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { inspectSnapshotConsistency, setGiniCatalogSnapshotSleep } from "./services/giniRemoteCatalogSnapshot.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase13c3-secret";

const CLIENT_ID = "gini-phase13c3-client-id";
const CLIENT_SECRET = "gini-phase13c3-client-secret";

let memory;
let server;
let token;
let remoteProducts = [];
let listCalls = [];
let skuLookups = [];
let catalogMode = "ok";
let failPage = 0;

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

async function call(method, urlPath, { body } = {}) {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json };
}

function mockResponse(status, body = {}, headers = {}) {
  const text = JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return "application/json";
        return headers[key] || null;
      },
    },
    async text() {
      return text;
    },
  };
}

function installFetch() {
  setGiniFetch(async (url) => {
    const parsed = new URL(url);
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
    if (parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const page = Number(parsed.searchParams.get("page") || 1);
      const perPage = Number(parsed.searchParams.get("per_page") || 100);
      listCalls.push({ sku, page, perPage });
      if (sku) {
        skuLookups.push(sku);
        const data = remoteProducts.filter((row) => row.sku === sku);
        return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
      }
      if (catalogMode === "network" && page === failPage) {
        const err = new Error("network down");
        err.name = "TypeError";
        throw err;
      }
      if (catalogMode === "http_fail" && page === failPage) {
        return mockResponse(503, { message: "unavailable" }, { "x-ratelimit-remaining": "0", "retry-after": "1" });
      }
      if (catalogMode === "drift" && page === failPage) {
        return mockResponse(200, {
          data: remoteProducts.slice((page - 1) * perPage, page * perPage),
          meta: { current_page: page, last_page: 999, total: remoteProducts.length + 10 },
        });
      }
      if (catalogMode === "duplicate_page_2" && page === 2) {
        const data = remoteProducts.slice(100, 120).map((row, index) => (index === 0 ? { ...row, id: 1 } : row));
        return mockResponse(200, {
          data,
          meta: { current_page: 2, last_page: 2, per_page: perPage, total: remoteProducts.length },
        });
      }
      const start = (page - 1) * perPage;
      const data = remoteProducts.slice(start, start + perPage);
      const lastPage = Math.max(1, Math.ceil(remoteProducts.length / perPage) || 1);
      return mockResponse(200, {
        data,
        meta: { current_page: page, last_page: remoteProducts.length ? lastPage : 1, per_page: perPage, total: remoteProducts.length },
      });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: found.variants || [] } });
    }
    return mockResponse(404, { error: "not found" });
  });
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function createSimple(sku, extras = {}) {
  return Product.create({
    ibsherId: sku,
    itemCode: sku,
    name: { en: sku },
    description: { en: "Local description" },
    price: extras.price ?? 100000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Power Banks" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: [
      {
        _id: `${sku}-var`,
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
        sizes: [{ _id: `${sku}-size`, size: "small", stockQuantity: extras.stock ?? 4 }],
      },
    ],
  });
}

function catalogRows(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    sku: `CAT-${index + 1}`,
    price: 100000,
    quantity: 1,
    is_visible: 0,
  }));
}

before(async () => {
  memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri("brownstore"));
  server = await listen(app());
  const user = await User.create({
    email: "admin@brownstore.test",
    passwordHash: "unused",
    role: "admin",
    isPrimary: true,
  });
  token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
  setGiniChangedPreviewSleep(async () => {});
});

after(async () => {
  await mongoose.disconnect();
  if (memory) await memory.stop();
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  remoteProducts = [];
  listCalls = [];
  skuLookups = [];
  catalogMode = "ok";
  failPage = 0;
  await Promise.all([
    Product.deleteMany({}),
    Partner.deleteMany({}),
    GiniConnection.deleteMany({}),
    GiniCollectionMapping.deleteMany({}),
    GiniCategorySnapshot.deleteMany({}),
    GiniRemoteCatalogSnapshot.deleteMany({}),
    GiniRemoteCatalogProduct.deleteMany({}),
    GiniFullSyncPreviewJob.deleteMany({}),
    GiniFullSyncPreviewResult.deleteMany({}),
  ]);
  await Partner.create({ slug: "gini", name: "Gini", isActive: true });
});

describe("Phase 13C.3 resumable catalog snapshot", () => {
  it("pauses after exhausted network retries and does not fall back to SKU lookups", async () => {
    await connectMerchant();
    await createSimple("NET-1", { stock: 1 });
    await mapCollection();
    remoteProducts = catalogRows(120);
    catalogMode = "network";
    failPage = 2;
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    assert.equal(started.status, 202);
    await waitForGiniChangedPreviewWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(status.json.preview.status, "paused");
    assert.equal(status.json.preview.catalogFailedPage, 2);
    assert.equal(status.json.preview.catalogErrorClassification, "network_error");
    assert.equal(status.json.preview.catalogRetryCount >= 4, true);
    assert.equal(status.json.preview.failedRequests >= 1, true);
    assert.equal(skuLookups.length, 0);
    const snapshot = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    assert.equal(snapshot.page, 1);
    assert.equal(snapshot.uniqueCount, 100);
    assert.equal(snapshot.failedPages.includes(2), true);
    assert.equal(await GiniRemoteCatalogProduct.countDocuments({}), 100);
    catalogMode = "ok";
    failPage = 0;
    listCalls = [];
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    assert.equal(resumed.status, 202);
    await waitForGiniChangedPreviewWorker();
    const catalogPages = listCalls.filter((row) => !row.sku).map((row) => row.page);
    assert.equal(catalogPages[0], 2);
    assert.equal(catalogPages.includes(1), false);
    const cleared = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    assert.equal(cleared.complete, true);
    assert.equal((cleared.failedPages || []).length, 0);
    const finished = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(finished.json.preview.status, "completed");
    assert.equal(finished.json.preview.catalogFailedPage || 0, 0);
  });

  it("resumes from failed page 172, clears that failed page, and does not refetch page 1", async () => {
    await connectMerchant();
    await createSimple("RESUME-172", { stock: 1 });
    await mapCollection();
    remoteProducts = catalogRows(21204);
    const job = await GiniFullSyncPreviewJob.create({
      merchantId: "6249",
      strategy: "changed",
      status: "paused",
      stage: "paused",
      complete: false,
      incomplete: true,
      localComplete: false,
      catalogPage: 171,
      catalogLastPage: 213,
      catalogRemoteTotal: 21204,
      catalogUniqueCount: 17100,
      catalogComplete: false,
      catalogFailedPages: [172],
      startedAt: new Date(),
    });
    const snapshot = await GiniRemoteCatalogSnapshot.create({
      merchantId: "6249",
      previewJobId: String(job._id),
      status: "failed",
      complete: false,
      page: 171,
      lastPage: 213,
      perPage: 100,
      expectedTotal: 21204,
      uniqueCount: 17100,
      fetchedCount: 17100,
      failedPages: [172],
      failedPage: 172,
      lastError: "Could not reach the Gini API.",
      fetchedAt: new Date(),
      catalogScope: "entire_merchant_catalog",
      includesHidden: true,
      includesZeroStock: true,
    });
    await GiniFullSyncPreviewJob.updateOne({ _id: job._id }, { $set: { catalogSnapshotId: String(snapshot._id) } });
    const docs = Array.from({ length: 17100 }, (_, index) => ({
      merchantId: "6249",
      snapshotId: String(snapshot._id),
      previewJobId: String(job._id),
      giniProductId: String(index + 1),
      sku: `CAT-${index + 1}`,
      skuNormalized: `cat-${index + 1}`,
      price: 100000,
      quantity: 1,
      visibility: 0,
      hasPrice: true,
      hasStock: true,
      hasVisibility: true,
      listPage: 0,
      fetchedAt: new Date(),
    }));
    await GiniRemoteCatalogProduct.insertMany(docs, { ordered: false });
    const consistency = await inspectSnapshotConsistency(snapshot.toObject(), { merchantId: "6249" });
    assert.equal(consistency.ok, true);
    listCalls = [];
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    assert.equal(resumed.status, 202);
    await waitForGiniChangedPreviewWorker();
    const catalogPages = listCalls.filter((row) => !row.sku).map((row) => row.page);
    assert.equal(catalogPages[0], 172);
    assert.equal(catalogPages.includes(1), false);
    const finished = await GiniRemoteCatalogSnapshot.findById(snapshot._id).lean();
    assert.equal(finished.complete, true);
    assert.equal(finished.failedPages.length, 0);
    assert.equal(finished.uniqueCount, 21204);
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(status.json.preview.status, "completed");
    assert.equal(status.json.preview.catalogComplete, true);
  });

  it("keeps the snapshot incomplete when resumed pagination drifts", async () => {
    await connectMerchant();
    await createSimple("DRIFT-1", { stock: 1 });
    await mapCollection();
    remoteProducts = catalogRows(250);
    catalogMode = "http_fail";
    failPage = 2;
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    await waitForGiniChangedPreviewWorker();
    catalogMode = "drift";
    failPage = 2;
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
    const snapshot = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    assert.equal(status.json.preview.status, "paused");
    assert.equal(snapshot.complete, false);
    assert.match(snapshot.lastError, /changed during pagination|fresh fetch|drift/i);
    assert.equal(skuLookups.length, 0);
  });

  it("detects duplicate IDs and refuses incomplete snapshot reuse as absence proof", async () => {
    const snapshot = await GiniRemoteCatalogSnapshot.create({
      merchantId: "6249",
      previewJobId: "dup-job",
      status: "incomplete",
      complete: false,
      page: 1,
      lastPage: 2,
      perPage: 100,
      expectedTotal: 150,
      uniqueCount: 1,
      duplicateRemoteIds: 1,
      fetchedAt: new Date(),
    });
    await GiniRemoteCatalogProduct.create({
      merchantId: "6249",
      snapshotId: String(snapshot._id),
      previewJobId: "dup-job",
      giniProductId: "1",
      sku: "DUP",
      duplicateRemoteId: true,
      listPage: 1,
    });
    const consistency = await inspectSnapshotConsistency(snapshot.toObject(), { merchantId: "6249" });
    assert.equal(consistency.ok, false);
    assert.equal(consistency.reasons.includes("duplicate_remote_ids"), true);

    await connectMerchant();
    await createSimple("DUP-FETCH", { stock: 1 });
    await mapCollection();
    remoteProducts = catalogRows(120);
    catalogMode = "duplicate_page_2";
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
    const fetched = await GiniRemoteCatalogSnapshot.findOne({ previewJobId: status.json.preview.id }).lean();
    assert.equal(status.json.preview.status, "paused");
    assert.equal(fetched.complete, false);
    assert.equal(fetched.duplicateRemoteIds > 0, true);
    assert.equal(skuLookups.length, 0);
  });

  it("preserves partial local progress across pause and resume and classifies previously evaluated rows", async () => {
    await connectMerchant();
    for (let index = 0; index < 80; index += 1) {
      await createSimple(`LOCAL-${index}`, { stock: 1, price: 100000 });
    }
    await mapCollection();
    remoteProducts = Array.from({ length: 80 }, (_, index) => ({
      id: index + 1,
      sku: `LOCAL-${index}`,
      price: index === 0 ? 90000 : 100000,
      quantity: 1,
      is_visible: 0,
    }));
    setGiniChangedPreviewSleep(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    assert.equal(started.status, 202);
    let preserved = 0;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      preserved = await GiniFullSyncPreviewResult.countDocuments({});
      const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
      if (preserved >= 1 && ["preparing", "running"].includes(status.json.preview?.status) && status.json.preview?.catalogComplete) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(preserved >= 1, true);
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview/pause", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const paused = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(paused.json.preview.status, "paused");
    const pausedCount = await GiniFullSyncPreviewResult.countDocuments({});
    const pausedIds = (await GiniFullSyncPreviewResult.find({}).select("_id brownstoreProductId").lean()).map((row) => String(row._id));
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(status.json.preview.status, "completed");
    const after = await GiniFullSyncPreviewResult.find({}).select("_id").lean();
    for (const id of pausedIds) {
      assert.equal(after.some((row) => String(row._id) === id), true);
    }
    assert.equal(after.length >= pausedCount, true);
    const listed = await call("GET", "/api/admin/platforms/gini/changed-sync/products?limit=50");
    const rowA = (listed.json.products || []).find((row) => row.sku === "LOCAL-0");
    assert.equal(rowA.proposedAction, "READY_TO_UPDATE_SIMPLE");
    setGiniChangedPreviewSleep(async () => {});
  });

  it("reclassifies rows that were evaluated while the snapshot was incomplete", async () => {
    await connectMerchant();
    const product = await createSimple("INCOMPLETE-ROW", { stock: 1, price: 100000 });
    await mapCollection();
    remoteProducts = [{ id: 9, sku: "INCOMPLETE-ROW", price: 80000, quantity: 1, is_visible: 0 }];
    const job = await GiniFullSyncPreviewJob.create({
      merchantId: "6249",
      strategy: "changed",
      status: "paused",
      stage: "paused",
      complete: false,
      incomplete: true,
      localComplete: true,
      catalogComplete: true,
      catalogPage: 1,
      catalogLastPage: 1,
      catalogRemoteTotal: 1,
      catalogUniqueCount: 1,
      startedAt: new Date(),
    });
    const snapshot = await GiniRemoteCatalogSnapshot.create({
      merchantId: "6249",
      previewJobId: String(job._id),
      status: "complete",
      complete: true,
      page: 1,
      lastPage: 1,
      perPage: 100,
      expectedTotal: 1,
      uniqueCount: 1,
      fetchedCount: 1,
      fetchedAt: new Date(),
      catalogScope: "entire_merchant_catalog",
      includesHidden: true,
      includesZeroStock: true,
    });
    await GiniRemoteCatalogProduct.create({
      merchantId: "6249",
      snapshotId: String(snapshot._id),
      previewJobId: String(job._id),
      giniProductId: "9",
      sku: "INCOMPLETE-ROW",
      skuNormalized: "incomplete-row",
      price: 80000,
      quantity: 1,
      visibility: 0,
      hasPrice: true,
      hasStock: true,
      hasVisibility: true,
      listPage: 1,
      fetchedAt: new Date(),
    });
    await GiniFullSyncPreviewJob.updateOne({ _id: job._id }, { $set: { catalogSnapshotId: String(snapshot._id) } });
    await GiniFullSyncPreviewResult.create({
      merchantId: "6249",
      jobId: String(job._id),
      brownstoreProductId: String(product._id),
      sku: "INCOMPLETE-ROW",
      name: "INCOMPLETE-ROW",
      productType: "simple",
      proposedPrice: 100000,
      proposedStock: 1,
      localEligible: true,
      localComplete: true,
      remoteComplete: false,
      proposedAction: "REMOTE_VERIFICATION_REQUIRED",
      verificationBasis: "incomplete_snapshot",
      remoteVerificationState: "remote_verification_pending",
    });
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    assert.equal(resumed.status, 202);
    await waitForGiniChangedPreviewWorker();
    const stored = await GiniFullSyncPreviewResult.findOne({ sku: "INCOMPLETE-ROW" }).lean();
    assert.equal(stored.proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(stored.verificationBasis, "catalog_snapshot");
    assert.notEqual(stored.verificationBasis, "incomplete_snapshot");
  });

  it("uses current stage duration for estimated remaining time", async () => {
    await connectMerchant();
    await createSimple("ETA-1", { stock: 1 });
    await mapCollection();
    remoteProducts = catalogRows(250);
    setGiniChangedPreviewSleep(async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, Math.min(40, Number(ms) || 0) || 40));
    });
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    let sawCatalogEta = false;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
      if (
        status.json.preview?.stage === "fetching_catalog" &&
        (status.json.preview.catalogPage || 0) >= 1 &&
        (status.json.preview.catalogLastPage || 0) > (status.json.preview.catalogPage || 0)
      ) {
        assert.equal(status.json.preview.estimatedRemainingMs > 0, true);
        assert.equal(status.json.preview.estimatedRemainingMs < (status.json.preview.elapsedMs || 0) + 60000, true);
        sawCatalogEta = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await waitForGiniChangedPreviewWorker();
    assert.equal(sawCatalogEta, true);
    setGiniChangedPreviewSleep(async () => {});
  });

  it("pauses catalog fetch and resumes the same snapshot from the next missing page", async () => {
    await connectMerchant();
    await createSimple("PAUSE-CAT", { stock: 1 });
    await mapCollection();
    remoteProducts = catalogRows(250);
    setGiniCatalogSnapshotSleep(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    assert.equal(started.status, 202);
    let pageSeen = 0;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
      pageSeen = status.json.preview?.catalogPage || 0;
      if (pageSeen >= 1 && ["preparing", "running"].includes(status.json.preview?.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(pageSeen >= 1, true);
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview/pause", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const paused = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(paused.json.preview.status, "paused");
    const pausedPage = paused.json.preview.catalogPage;
    const pausedCount = await GiniRemoteCatalogProduct.countDocuments({});
    listCalls = [];
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const catalogPages = listCalls.filter((row) => !row.sku).map((row) => row.page);
    if (pausedPage < 3) assert.equal(catalogPages.includes(1), false);
    const resumed = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(resumed.json.preview.status, "completed");
    assert.equal(resumed.json.preview.catalogPage >= pausedPage, true);
    assert.equal(await GiniRemoteCatalogProduct.countDocuments({}) >= pausedCount, true);
    setGiniCatalogSnapshotSleep(null);
  });
});
