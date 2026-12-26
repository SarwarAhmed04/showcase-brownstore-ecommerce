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
import { GiniVendorMapping } from "./models/GiniVendorMapping.js";
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { GiniRemoteCatalogSnapshot } from "./models/GiniRemoteCatalogSnapshot.js";
import { GiniRemoteCatalogProduct } from "./models/GiniRemoteCatalogProduct.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { Commission } from "./models/Commission.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import {
  setGiniChangedPreviewSleep,
  waitForGiniChangedPreviewWorker,
} from "./services/giniChangedSync.js";
import {
  buildCatalogIndexFromRows,
  classifyAgainstCatalogSnapshot,
  snapshotProductFromListRow,
} from "./services/giniRemoteCatalogSnapshot.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase13c2-secret";

const CLIENT_ID = "gini-phase13c2-client-id";
const CLIENT_SECRET = "gini-phase13c2-client-secret";

let memory;
let server;
let token;
let remoteProducts = [];
let listCalls = [];
let detailCalls = [];
let skuLookups = [];
let catalogMode = "ok";
let pageSize = 100;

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

function mockResponse(status, body = {}) {
  const text = JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        return String(name || "").toLowerCase() === "content-type" ? "application/json" : null;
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
      const perPage = Number(parsed.searchParams.get("per_page") || pageSize);
      listCalls.push({ sku, page, perPage });
      if (sku) {
        skuLookups.push(sku);
        const data = remoteProducts.filter((row) => row.sku === sku);
        return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
      }
      if (catalogMode === "fail_page_2" && page === 2) return mockResponse(500, { message: "page failed" });
      if (catalogMode === "changing_total" && page === 2) {
        return mockResponse(200, {
          data: remoteProducts.slice((page - 1) * perPage, page * perPage),
          meta: { current_page: page, last_page: Math.ceil(remoteProducts.length / perPage), total: remoteProducts.length + 1 },
        });
      }
      if (catalogMode === "missing_page" && page === 2) {
        return mockResponse(200, {
          data: [],
          meta: { current_page: 2, last_page: 3, total: remoteProducts.length },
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
      detailCalls.push(decodeURIComponent(detail[1]));
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: found.variants || [] } });
    }
    const variants = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (variants) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(variants[1]));
      const data = found?.variants || [];
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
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
    createdBy: extras.createdBy || { _id: "vendor-a", name: "Vendor A" },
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

async function runPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniChangedPreviewWorker();
  const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
  const listed = await call("GET", "/api/admin/platforms/gini/changed-sync/products?limit=50");
  return { status, listed };
}

function rowBySku(listed, sku) {
  return (listed.json.products || []).find((row) => row.sku === sku);
}

before(async () => {
  memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri("brownstore"));
  server = await listen(app());
  const passwordHash = "unused";
  const user = await User.create({
    email: "admin@brownstore.test",
    passwordHash,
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
  detailCalls = [];
  skuLookups = [];
  catalogMode = "ok";
  pageSize = 100;
  await Promise.all([
    Product.deleteMany({}),
    Partner.deleteMany({}),
    GiniConnection.deleteMany({}),
    GiniCollectionMapping.deleteMany({}),
    GiniVendorMapping.deleteMany({}),
    GiniCategorySnapshot.deleteMany({}),
    GiniRemoteCatalogSnapshot.deleteMany({}),
    GiniRemoteCatalogProduct.deleteMany({}),
    GiniFullSyncPreviewJob.deleteMany({}),
    GiniFullSyncPreviewResult.deleteMany({}),
    GiniProductIdentity.deleteMany({}),
    GiniSyncSnapshot.deleteMany({}),
    Commission.deleteMany({}),
  ]);
  await Partner.create({ slug: "gini", name: "Gini", isActive: true });
});

describe("Phase 13C.2 snapshot classification", () => {
  it("classifies simple create, update, up-to-date, hidden, and zero-stock rows from a complete snapshot", () => {
    const snapshot = { complete: true, status: "complete", fetchedAt: new Date(), uniqueCount: 2, expectedTotal: 2 };
    const index = buildCatalogIndexFromRows([
      snapshotProductFromListRow({ id: 1, sku: "UPD-1", price: 90000, quantity: 4, is_visible: 0 }),
      snapshotProductFromListRow({ id: 2, sku: "SAME-1", price: 100000, quantity: 0, is_visible: 1 }),
    ]);
    const update = classifyAgainstCatalogSnapshot({
      result: { sku: "UPD-1", productType: "simple", localEligible: true, proposedPrice: 100000, proposedStock: 4, blockers: [] },
      snapshot,
      index,
    });
    const same = classifyAgainstCatalogSnapshot({
      result: { sku: "SAME-1", productType: "simple", localEligible: true, proposedPrice: 100000, proposedStock: 0, blockers: [] },
      snapshot,
      index,
    });
    const created = classifyAgainstCatalogSnapshot({
      result: { sku: "NEW-1", productType: "simple", localEligible: true, proposedPrice: 100000, proposedStock: 0, blockers: [] },
      snapshot,
      index,
    });
    assert.equal(update.proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(update.provisional, true);
    assert.equal(same.proposedAction, "UP_TO_DATE");
    assert.equal(created.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(created.verificationBasis, "complete_snapshot_absence");
    assert.equal(created.remoteCategoryCheck.state, "unavailable");
  });

  it("never treats an incomplete or stale snapshot as proof of absence", () => {
    const index = buildCatalogIndexFromRows([]);
    const incomplete = classifyAgainstCatalogSnapshot({
      result: { sku: "NEW-1", productType: "simple", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot: { complete: false, status: "incomplete", fetchedAt: new Date() },
      index,
    });
    const stale = classifyAgainstCatalogSnapshot({
      result: { sku: "NEW-1", productType: "simple", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot: { complete: true, status: "complete", fetchedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) },
      index,
    });
    assert.equal(incomplete.proposedAction, "REMOTE_VERIFICATION_REQUIRED");
    assert.equal(incomplete.needsLiveVerification, true);
    assert.equal(stale.needsLiveVerification, true);
    assert.notEqual(incomplete.proposedAction, "READY_TO_CREATE_SIMPLE");
  });

  it("blocks duplicate and normalized SKU conflicts and requires live checks for missing fields and variants", () => {
    const snapshot = { complete: true, status: "complete", fetchedAt: new Date(), uniqueCount: 4, expectedTotal: 4 };
    const index = buildCatalogIndexFromRows([
      snapshotProductFromListRow({ id: 1, sku: "DUP", price: 1, quantity: 1, is_visible: 1 }),
      snapshotProductFromListRow({ id: 2, sku: "DUP", price: 1, quantity: 1, is_visible: 1 }),
      snapshotProductFromListRow({ id: 3, sku: "sku one", price: 1, quantity: 1, is_visible: 1 }),
      snapshotProductFromListRow({ id: 4, sku: "MISS-PRICE", quantity: 1, is_visible: 1 }),
    ]);
    const duplicate = classifyAgainstCatalogSnapshot({
      result: { sku: "DUP", productType: "simple", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot,
      index,
    });
    const collision = classifyAgainstCatalogSnapshot({
      result: { sku: "SKU-ONE", productType: "simple", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot,
      index,
    });
    const missing = classifyAgainstCatalogSnapshot({
      result: { sku: "MISS-PRICE", productType: "simple", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot,
      index,
    });
    const variant = classifyAgainstCatalogSnapshot({
      result: { sku: "VAR-1", productType: "color_only", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot,
      index,
    });
    const identity = classifyAgainstCatalogSnapshot({
      result: { sku: "NEW-1", productType: "simple", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot,
      index,
      identity: { giniProductId: "99" },
    });
    const missingIdentity = classifyAgainstCatalogSnapshot({
      result: { sku: "ABSENT-1", productType: "simple", localEligible: true, proposedPrice: 1, proposedStock: 1, blockers: [] },
      snapshot: { complete: true, status: "complete", fetchedAt: new Date(), uniqueCount: 2, expectedTotal: 2, missingIdentityCount: 1 },
      index: buildCatalogIndexFromRows([snapshotProductFromListRow({ id: 9, sku: "", price: 1, quantity: 1, is_visible: 1 })]),
    });
    assert.equal(duplicate.primaryBlocker, "ambiguous_remote_identity");
    assert.equal(collision.primaryBlocker, "normalization_collision");
    assert.equal(missing.needsLiveVerification, true);
    assert.equal(variant.needsLiveVerification, true);
    assert.equal(identity.needsLiveVerification, true);
    assert.equal(missingIdentity.needsLiveVerification, true);
    assert.notEqual(missingIdentity.proposedAction, "READY_TO_CREATE_SIMPLE");
  });

  it("benchmarks local comparison for 53567 BrownStore products against 21190 Gini products", () => {
    const remoteRows = Array.from({ length: 21190 }, (_, index) =>
      snapshotProductFromListRow({
        id: index + 1,
        sku: `GINI-${index + 1}`,
        price: 1000 + (index % 7),
        quantity: index % 5,
        is_visible: index % 2,
      })
    );
    const index = buildCatalogIndexFromRows(remoteRows);
    const snapshot = { complete: true, status: "complete", fetchedAt: new Date(), uniqueCount: 21190, expectedTotal: 21190 };
    const started = Date.now();
    let creates = 0;
    let updates = 0;
    for (let i = 0; i < 53567; i += 1) {
      const sku = i < 21190 ? `GINI-${i + 1}` : `LOCAL-${i + 1}`;
      const classified = classifyAgainstCatalogSnapshot({
        result: {
          sku,
          productType: "simple",
          localEligible: true,
          proposedPrice: 1000 + (i % 7),
          proposedStock: i % 5,
          blockers: [],
        },
        snapshot,
        index,
      });
      if (classified.proposedAction === "READY_TO_CREATE_SIMPLE") creates += 1;
      if (classified.proposedAction === "READY_TO_UPDATE_SIMPLE" || classified.proposedAction === "UP_TO_DATE") updates += 1;
    }
    const durationMs = Date.now() - started;
    const catalogPages = Math.ceil(21190 / 100);
    const previousRequests = 53567;
    console.log(
      JSON.stringify({
        benchmark: "phase13c2-local-comparison",
        brownstoreProducts: 53567,
        giniProducts: 21190,
        localComparisonMs: durationMs,
        creates,
        matched: updates,
        proposedCatalogPages: catalogPages,
        previousPerProductSkuLookups: previousRequests,
        requestReduction: previousRequests - catalogPages,
      })
    );
    assert.equal(creates, 53567 - 21190);
    assert.equal(updates, 21190);
    assert.equal(catalogPages, 212);
    assert.ok(durationMs < 15000);
  });
});

describe("Phase 13C.2 Changed Preview integration", () => {
  it("fetches a paginated catalog once and compares simple products without per-product SKU lookups", async () => {
    await connectMerchant();
    await createSimple("SNAP-UPDATE", { stock: 4, price: 100000 });
    await createSimple("SNAP-NEW", { stock: 0, price: 100000 });
    await mapCollection();
    remoteProducts = [
      { id: 11, sku: "SNAP-UPDATE", price: 80000, quantity: 4, is_visible: 0, category_id: 3, subcategory_id: 12 },
      { id: 12, sku: "HIDDEN-ZERO", price: 1, quantity: 0, is_visible: 0 },
    ];
    const { status, listed } = await runPreview();
    assert.equal(status.json.preview.status, "completed");
    assert.equal(status.json.preview.catalogComplete, true);
    assert.equal(status.json.preview.catalogUniqueCount, 2);
    assert.equal(rowBySku(listed, "SNAP-UPDATE").proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(rowBySku(listed, "SNAP-NEW").proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(rowBySku(listed, "SNAP-NEW").provisional, true);
    assert.equal(skuLookups.length, 0);
    assert.equal(listCalls.filter((row) => !row.sku).length, 1);
    const snapshot = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.hiddenCount >= 1, true);
    assert.equal(snapshot.zeroStockCount >= 1, true);
  });

  it("keeps incomplete pagination from proving remote absence and pauses instead of falling back to SKU lookups", async () => {
    await connectMerchant();
    await createSimple("PAGE-FAIL", { stock: 2, price: 100000 });
    await createSimple("PAGE-ABSENT", { stock: 1, price: 100000 });
    await mapCollection();
    remoteProducts = Array.from({ length: 120 }, (_, index) => ({
      id: index + 1,
      sku: index === 0 ? "PAGE-FAIL" : `OTHER-${index}`,
      price: 80000,
      quantity: 2,
      is_visible: 1,
    }));
    catalogMode = "fail_page_2";
    const { status, listed } = await runPreview();
    assert.equal(status.json.preview.status, "paused");
    assert.equal(rowBySku(listed, "PAGE-ABSENT")?.proposedAction === "READY_TO_CREATE_SIMPLE", false);
    assert.equal(skuLookups.length, 0);
    const snapshot = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.failedPages.includes(2), true);
  });

  it("rejects changing catalog totals and missing pages", async () => {
    await connectMerchant();
    await createSimple("TOTAL-CHANGE", { stock: 1 });
    await mapCollection();
    remoteProducts = Array.from({ length: 120 }, (_, index) => ({
      id: index + 1,
      sku: `TOTAL-${index}`,
      price: 1,
      quantity: 1,
      is_visible: 1,
    }));
    catalogMode = "changing_total";
    let preview = await runPreview();
    assert.equal(preview.status.json.preview.status, "paused");
    let snapshot = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    assert.equal(snapshot.complete, false);
    await GiniRemoteCatalogSnapshot.deleteMany({});
    await GiniRemoteCatalogProduct.deleteMany({});
    await GiniFullSyncPreviewJob.deleteMany({});
    await GiniFullSyncPreviewResult.deleteMany({});
    catalogMode = "missing_page";
    preview = await runPreview();
    assert.equal(preview.status.json.preview.status, "paused");
    snapshot = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    assert.equal(snapshot.complete, false);
  });

  it("revalidates snapshot create candidates live before Changed Sync preparation", async () => {
    await connectMerchant();
    await createSimple("LIVE-CREATE", { stock: 3 });
    await mapCollection();
    remoteProducts = [];
    const preview = await runPreview();
    assert.equal(rowBySku(preview.listed, "LIVE-CREATE").proposedAction, "READY_TO_CREATE_SIMPLE");
    remoteProducts = [{ id: 44, sku: "LIVE-CREATE", price: 100000, quantity: 3, is_visible: 0 }];
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 409);
    assert.equal(skuLookups.includes("LIVE-CREATE"), true);
  });

  it("preserves vendor mapping and does not auto-select a vendor", async () => {
    await connectMerchant();
    const product = await createSimple("VENDOR-1", { createdBy: { _id: "vendor-keep", name: "Keep Vendor" } });
    await mapCollection();
    await GiniVendorMapping.create({
      merchantId: "6249",
      platform: "gini",
      groupKey: "vendor-1",
      normalizedSku: "vendor-1",
      selectedProductId: String(product._id),
      selectedVendorId: "vendor-keep",
      selectedVendorName: "Keep Vendor",
      status: "active",
    });
    remoteProducts = [];
    const { listed } = await runPreview();
    const row = rowBySku(listed, "VENDOR-1");
    assert.ok(row);
    const mapping = await GiniVendorMapping.findOne({ groupKey: "vendor-1" }).lean();
    assert.equal(mapping.selectedVendorId, "vendor-keep");
    assert.equal(await GiniVendorMapping.countDocuments({}), 1);
    void product;
  });

  it("does not record a verified baseline from a provisional snapshot UP_TO_DATE row", async () => {
    await connectMerchant();
    await createSimple("SAME-LIVE", { stock: 4, price: 100000 });
    await mapCollection();
    remoteProducts = [{ id: 21, sku: "SAME-LIVE", price: 100000, quantity: 4, is_visible: 0, category_id: 3, subcategory_id: 12 }];
    const { listed } = await runPreview();
    const row = rowBySku(listed, "SAME-LIVE");
    assert.equal(row.proposedAction, "UP_TO_DATE");
    assert.equal(row.provisional, true);
    assert.equal(row.verificationBasis, "catalog_snapshot");
    assert.equal(await GiniSyncSnapshot.countDocuments({ status: "verified" }), 0);
  });

  it("requires live verification for variant products and missing snapshot price fields", async () => {
    await connectMerchant();
    await createSimple("MISS-PRICE", { stock: 2, price: 100000 });
    await Product.create({
      ibsherId: "color-live",
      itemCode: "COLOR-LIVE",
      name: { en: "Power Bank" },
      description: { en: "Local description" },
      price: 30000,
      isActive: true,
      category: { _id: "cat-1", name: { en: "Electronics" } },
      subCategory: { _id: "sub-1", name: { en: "Audio" } },
      collectionName: { _id: "col-1", name: { en: "Power Banks" } },
      brand: { _id: "brand-1", name: { en: "Joyroom" } },
      createdBy: { _id: "vendor-a", name: "Brown Store" },
      variants: [
        {
          _id: "var-blue",
          color: { en: "Blue" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
          sizes: [{ _id: "size-blue", size: "small", stockQuantity: 2 }],
        },
        {
          _id: "var-black",
          color: { en: "Black" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
          sizes: [{ _id: "size-black", size: "small", stockQuantity: 1 }],
        },
      ],
    });
    await mapCollection();
    remoteProducts = [
      { id: 31, sku: "MISS-PRICE", quantity: 2, is_visible: 1 },
      { id: 32, sku: "COLOR-LIVE", price: 30000, quantity: 3, is_visible: 0, variants: [] },
    ];
    const { listed } = await runPreview();
    assert.equal(rowBySku(listed, "MISS-PRICE").verificationBasis, "live_remote");
    assert.equal(skuLookups.includes("MISS-PRICE"), true);
    const color = rowBySku(listed, "COLOR-LIVE");
    assert.ok(color);
    assert.notEqual(color.verificationBasis, "catalog_snapshot");
    assert.notEqual(color.verificationBasis, "complete_snapshot_absence");
    assert.notEqual(color.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.notEqual(color.proposedAction, "READY_TO_UPDATE_SIMPLE");
  });

  it("refetches a stale snapshot and does not reuse it as fresh remote evidence", async () => {
    await connectMerchant();
    await createSimple("STALE-1", { stock: 2, price: 100000 });
    await mapCollection();
    remoteProducts = [{ id: 41, sku: "STALE-1", price: 70000, quantity: 2, is_visible: 1 }];
    await runPreview();
    const first = await GiniRemoteCatalogSnapshot.findOne({}).lean();
    await GiniRemoteCatalogSnapshot.updateOne({ _id: first._id }, { $set: { fetchedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) } });
    remoteProducts = [{ id: 41, sku: "STALE-1", price: 100000, quantity: 2, is_visible: 1 }];
    const second = await runPreview();
    const snapshots = await GiniRemoteCatalogSnapshot.find({}).sort({ createdAt: 1 }).lean();
    assert.equal(snapshots.length, 2);
    assert.equal(String(snapshots[0]._id), String(first._id));
    assert.equal(snapshots[1].complete, true);
    assert.equal(rowBySku(second.listed, "STALE-1").proposedAction, "UP_TO_DATE");
    assert.equal(rowBySku(second.listed, "STALE-1").verificationBasis, "catalog_snapshot");
  });

  it("pauses, resumes, and cancels a Changed Preview without mixing catalog counters", async () => {
    await connectMerchant();
    await createSimple("PAUSE-1", { stock: 1, price: 100000 });
    await mapCollection();
    remoteProducts = Array.from({ length: 250 }, (_, index) => ({
      id: index + 1,
      sku: index === 0 ? "PAUSE-1" : `PAUSE-R-${index}`,
      price: 100000,
      quantity: 1,
      is_visible: index % 2,
    }));
    setGiniChangedPreviewSleep(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    assert.equal(started.status, 202);
    const firstJobId = started.json.id;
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
    assert.equal(paused.json.preview.id, firstJobId);
    const pausedPage = paused.json.preview.catalogPage;
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const resumed = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(resumed.json.preview.status, "completed");
    assert.equal(resumed.json.preview.id, firstJobId);
    assert.equal(resumed.json.preview.catalogPage >= pausedPage, true);
    assert.equal(resumed.json.preview.catalogComplete, true);

    remoteProducts = Array.from({ length: 250 }, (_, index) => ({
      id: index + 1,
      sku: `CANCEL-R-${index}`,
      price: 1,
      quantity: 1,
      is_visible: 1,
    }));
    const cancelStarted = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    assert.equal(cancelStarted.status, 202);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
      if ((status.json.preview?.catalogPage || 0) >= 1 && ["preparing", "running"].includes(status.json.preview?.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview/cancel", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const cancelled = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(cancelled.json.preview.status, "cancelled");
    assert.notEqual(cancelled.json.preview.id, firstJobId);
    setGiniChangedPreviewSleep(async () => {});
  });

  it("does not resume, cancel, or copy results from an older paused preview job", async () => {
    await connectMerchant();
    await createSimple("KEEP-OLD", { stock: 1, price: 100000 });
    await mapCollection();
    const oldJob = await GiniFullSyncPreviewJob.create({
      merchantId: "6249",
      strategy: "changed",
      status: "paused",
      stage: "paused",
      complete: false,
      incomplete: true,
      localComplete: true,
      processedCount: 7845,
      totalCount: 53567,
      catalogPage: 79,
      catalogLastPage: 212,
      startedAt: new Date(Date.now() - 60000),
    });
    await GiniFullSyncPreviewResult.create({
      merchantId: "6249",
      jobId: String(oldJob._id),
      brownstoreProductId: "old-product",
      sku: "OLD-SKU",
      proposedAction: "READY_TO_CREATE_SIMPLE",
      remoteComplete: true,
      localComplete: true,
    });
    remoteProducts = [];
    const { status, listed } = await runPreview();
    assert.equal(status.json.preview.status, "completed");
    assert.notEqual(status.json.preview.id, String(oldJob._id));
    assert.equal(rowBySku(listed, "OLD-SKU"), undefined);
    const preserved = await GiniFullSyncPreviewJob.findById(oldJob._id).lean();
    assert.equal(preserved.status, "paused");
    assert.equal(preserved.processedCount, 7845);
    const resume = await call("POST", "/api/admin/platforms/gini/changed-sync/preview/resume", { body: {} });
    assert.equal(resume.status, 409);
    const cancel = await call("POST", "/api/admin/platforms/gini/changed-sync/preview/cancel", { body: {} });
    assert.equal(cancel.status, 200);
    const stillPaused = await GiniFullSyncPreviewJob.findById(oldJob._id).lean();
    assert.equal(stillPaused.status, "paused");
    assert.equal(await GiniFullSyncPreviewResult.countDocuments({ jobId: String(oldJob._id) }), 1);
  });

  it("preserves commission rules during snapshot comparison", async () => {
    await connectMerchant();
    await createSimple("COMM-1", { stock: 2, price: 100000 });
    await mapCollection();
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 10, isActive: true });
    remoteProducts = [{ id: 51, sku: "COMM-1", price: 100000, quantity: 2, is_visible: 0 }];
    const { listed } = await runPreview();
    const row = rowBySku(listed, "COMM-1");
    assert.equal(row.proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.notEqual(Number(row.proposedPrice), 100000);
    const commission = await Commission.findOne({ partner: "gini", scope: "all" }).lean();
    assert.equal(commission.percentage, 10);
    assert.equal(await Commission.countDocuments({ partner: "gini" }), 1);
  });
});
