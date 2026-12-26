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
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { refreshGiniDuplicateGroups, saveGiniVendorMapping } from "./services/giniVendorMapping.js";
import {
  markInterruptedGiniFullSyncPreviews,
  setGiniFullSyncPreviewSleep,
  waitForGiniFullSyncPreviewWorker,
} from "./services/giniFullSyncPreview.js";
import { colorKeyFromColor } from "./utils/giniVariantPlan.js";
import { applyCommissionRate } from "./utils/commission.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-full-sync-preview-secret";

const CLIENT_ID = "gini-preview-client-id-9f3c";
const CLIENT_SECRET = "gini-preview-client-secret-not-for-browser-aa11";

let memory;
let server;
let token;
const methods = [];
let remoteProducts = [];
let lookupMode = "ok";
let holdRemote = false;
let releaseRemote = null;
const heldRemoteWaiters = [];

function releaseHeldRemote() {
  holdRemote = false;
  while (heldRemoteWaiters.length) heldRemoteWaiters.shift()();
  if (releaseRemote) {
    releaseRemote();
    releaseRemote = null;
  }
}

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

async function call(method, urlPath, { body, auth = true, tokenValue = token } = {}) {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      ...(auth ? { Authorization: `Bearer ${tokenValue}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/csv")) {
    const text = await response.text();
    return { status: response.status, text, json: {}, raw: text };
  }
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json, raw: JSON.stringify(json) };
}

function mockResponse(status, body = {}, headers = {}) {
  const text = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return headers["content-type"] || "application/json";
        return headers[key] || null;
      },
    },
    async text() {
      return text;
    },
  };
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    methods.push(method);
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/ping")) {
      return mockResponse(200, {
        data: { ok: true, merchant: { id: 6249, business_name: "Brown Store" }, signature: { version: 2 } },
      });
    }
    if (parsed.pathname.endsWith("/profile")) {
      return mockResponse(200, { data: { id: 6249, business_name: "Brown Store" } });
    }
    if (parsed.pathname.endsWith("/categories")) {
      return mockResponse(200, {
        data: [
          {
            id: 3,
            name: "Electronics",
            slug: "electronics",
            is_active: 1,
            subcategories: [{ id: 12, name: "Audio", slug: "audio", is_active: 1 }],
          },
        ],
      });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (holdRemote) {
        await new Promise((resolve) => {
          heldRemoteWaiters.push(resolve);
          releaseRemote = resolve;
        });
      }
      if (lookupMode === "failed") return mockResponse(500, { message: "upstream failed" });
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variants = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variants) {
      if (lookupMode === "failed") return mockResponse(500, { message: "upstream failed" });
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(variants[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: found.variants || [] });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      if (lookupMode === "failed") return mockResponse(500, { message: "upstream failed" });
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: found });
    }
    if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
    return mockResponse(404, { error: "not found" });
  });
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
}

function variant({ id, color, sizes, image }) {
  return {
    _id: id,
    color,
    images: [{ url: image || "/uploads/products/sample.webp", isMain: true }],
    sizes: sizes || [{ _id: `${id}-size`, size: "small", stockQuantity: 4 }],
  };
}

async function createProduct({ ibsherId, itemCode, extras = {} }) {
  return Product.create({
    ibsherId,
    itemCode: itemCode || ibsherId,
    name: { en: extras.name || ibsherId },
    description: { en: extras.description || "Local description" },
    price: extras.price ?? 100000,
    discountPrice: extras.discountPrice ?? 0,
    ibsherDiscountPrice: extras.ibsherDiscountPrice ?? 0,
    isActive: extras.isActive !== false,
    category: { _id: extras.categoryId || "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: extras.subCategoryId || "sub-1", name: { en: "Audio" } },
    collectionName:
      extras.collectionId === null ? undefined : { _id: extras.collectionId || "col-1", name: { en: "Headphones" } },
    brand: { _id: extras.brandId || "brand-1", name: { en: "Brown" } },
    createdBy: { _id: extras.vendorId || "vendor-a", name: extras.vendorName || "Vendor A" },
    variants: extras.variants || [variant({ id: `${ibsherId}-var`, color: { en: "Black" } })],
    overrides: extras.overrides || (extras.sku ? { sku: extras.sku } : undefined),
  });
}

async function mapCollection(collectionId = "col-1") {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId, giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function generateLocalAndWait(scope = {}) {
  const started = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: scope });
  assert.equal(started.status, 202);
  await waitForGiniFullSyncPreviewWorker();
  const status = await call("GET", "/api/admin/platforms/gini/full-sync-preview");
  const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
  return { status, listed };
}

async function verifyRemoteAndWait(body = { confirm: true }) {
  const started = await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body });
  assert.equal(started.status, 202);
  await waitForGiniFullSyncPreviewWorker();
  const status = await call("GET", "/api/admin/platforms/gini/full-sync-preview");
  const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
  return { status, listed };
}

async function generateAndWait(scope = {}) {
  await generateLocalAndWait(scope);
  return verifyRemoteAndWait();
}

async function createColorProduct(extras = {}) {
  return Product.create({
    ibsherId: extras.ibsherId || "jr-pbf27",
    itemCode: extras.itemCode || "JR-PBF27",
    name: { en: extras.name || "Power Bank" },
    description: { en: extras.description || "Local description" },
    price: extras.price ?? 30000,
    isActive: extras.isActive !== false,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: extras.collectionId || "col-1", name: { en: "Power Banks" } },
    brand: { _id: "brand-1", name: { en: "Joyroom" } },
    createdBy: { _id: "vendor-a", name: "Brown Store" },
    variants: extras.variants || [
      {
        _id: "var-blue",
        color: { en: "Blue" },
        images: [{ url: "/uploads/products/blue.webp", isMain: true }],
        sizes: [{ _id: "size-blue", size: "small", stockQuantity: 10 }],
      },
      {
        _id: "var-black",
        color: { en: "Black" },
        images: [{ url: "/uploads/products/black.webp", isMain: true }],
        sizes: [{ _id: "size-black", size: "small", stockQuantity: 10 }],
      },
    ],
  });
}

async function mapColorReady(product, { colors = true, skus = true } = {}) {
  await GiniAttributeSnapshot.findOneAndUpdate(
    { merchantId: "6249" },
    {
      merchantId: "6249",
      attributes: [{ id: "3696", name: "Color", type: "color", values: ["Blue", "Black", "Purple"] }],
      colorAttributeId: "3696",
    },
    { upsert: true }
  );
  if (colors) {
    await GiniColorMapping.create([
      {
        merchantId: "6249",
        platform: "gini",
        colorKey: colorKeyFromColor({ en: "Blue" }),
        giniAttributeId: "3696",
        giniColorValue: "Blue",
        status: "active",
      },
      {
        merchantId: "6249",
        platform: "gini",
        colorKey: colorKeyFromColor({ en: "Black" }),
        giniAttributeId: "3696",
        giniColorValue: "Black",
        status: "active",
      },
    ]);
  }
  if (skus) {
    await GiniVariantSku.create([
      {
        merchantId: "6249",
        platform: "gini",
        productId: String(product._id),
        variantId: "var-blue",
        sizeId: "size-blue",
        candidateSku: "JR-PBF27-var-blue-size-blue",
        approvedSku: "JR-PBF27-BLUE",
        status: "approved",
      },
      {
        merchantId: "6249",
        platform: "gini",
        productId: String(product._id),
        variantId: "var-black",
        sizeId: "size-black",
        candidateSku: "JR-PBF27-var-black-size-black",
        approvedSku: "JR-PBF27-BLACK",
        status: "approved",
      },
    ]);
  }
}

describe("Gini full sync preview", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-full-sync-preview"));
    const user = await User.create({
      email: "gini-full-sync-preview@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    setGiniFetch(null);
    setGiniFullSyncPreviewSleep(null);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    methods.length = 0;
    remoteProducts = [];
    lookupMode = "ok";
    holdRemote = false;
    releaseRemote = null;
    heldRemoteWaiters.length = 0;
    setGiniFullSyncPreviewSleep(async () => {});
    setGiniFetch(null);
    await waitForGiniFullSyncPreviewWorker();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      User.deleteMany({ email: "gini-full-sync-preview-regular@brownstore.test" }),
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
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("requires primary administrator access", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/full-sync-preview", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-full-sync-preview-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/full-sync-preview", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
    const blockedGenerate = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", {
      tokenValue: regularToken,
      body: {},
    });
    assert.equal(blockedGenerate.status, 403);
  });

  it("marks a unique simple product ready to create after verified SKU absence", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    const { status, listed } = await generateAndWait();
    assert.equal(status.json.status, "completed");
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(listed.json.products[0].remoteVerificationState, "verified_parent_sku_absence");
    assert.equal(status.json.actionCounts.READY_TO_CREATE_SIMPLE, 1);
    assert.equal(
      Object.values(status.json.actionCounts).reduce((sum, value) => sum + value, 0),
      status.json.processedCount
    );
    assert.equal(methods.includes("POST"), false);
    assert.equal(methods.includes("PUT"), false);
    assert.equal(methods.includes("PATCH"), false);
    assert.equal(methods.includes("DELETE"), false);
  });

  it("marks an existing simple product ready to update when price or stock differs", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    remoteProducts = [{ id: 142, sku: "SYNC-1", name: "Wireless", price: 1, quantity: 1, is_visible: 0, variants: [] }];
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(listed.json.products[0].remoteVerificationState, "verified_remote_identity");
    assert.equal(listed.json.products[0].remoteGiniId, "142");
    assert.equal(listed.json.products[0].remoteVisibility, 0);
  });

  it("marks an unchanged simple product up to date", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "SYNC-1", extras: { price: 100000 } });
    await mapCollection();
    const proposed = applyCommissionRate(100000, 0);
    remoteProducts = [
      { id: 142, sku: "SYNC-1", name: "Wireless", price: proposed, quantity: 4, is_visible: 1, variants: [] },
    ];
    const { listed } = await generateAndWait();
    assert.equal(String(product._id), listed.json.products[0].brownstoreProductId);
    assert.equal(listed.json.products[0].proposedAction, "UP_TO_DATE");
  });

  it("marks an eligible color-only product ready to create variants", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapCollection();
    await mapColorReady(product);
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].productType, "color_only");
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
    assert.equal(listed.json.products[0].variantPreview.approvedSkus.includes("JR-PBF27-BLUE"), true);
  });

  it("blocks incomplete existing remote variant identities instead of recreating them", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapCollection();
    await mapColorReady(product);
    remoteProducts = [
      {
        id: 9101,
        sku: "JR-PBF27",
        name: "Power Bank",
        price: 30000,
        quantity: 20,
        is_visible: 1,
        variants: [{ id: 1, sku: "JR-PBF27-BLUE" }],
      },
    ];
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].proposedAction, "BLOCKED");
    assert.notEqual(listed.json.products[0].proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
  });

  it("classifies genuine color and size products and blocks them until Size mapping is available", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "SIZE-1",
      extras: {
        variants: [
          variant({
            id: "v1",
            color: { en: "Black" },
            sizes: [
              { _id: "s1", size: "S", stockQuantity: 1 },
              { _id: "s2", size: "M", stockQuantity: 1 },
            ],
          }),
          variant({
            id: "v2",
            color: { en: "Blue" },
            sizes: [
              { _id: "s3", size: "S", stockQuantity: 1 },
              { _id: "s4", size: "M", stockQuantity: 1 },
            ],
          }),
        ],
      },
    });
    await mapCollection();
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].productType, "color_size");
    assert.equal(listed.json.products[0].proposedAction, "BLOCKED");
    assert.equal(listed.json.products[0].blockers.includes("size_attribute_missing"), true);
  });

  it("blocks mixed hierarchy collections until manual review and reports remote category mismatches", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await createProduct({
      ibsherId: "SYNC-2",
      extras: { categoryId: "cat-2", subCategoryId: "sub-2" },
    });
    await refreshGiniCategories();
    const denied = await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    }).catch((err) => err);
    assert.equal(denied.code, "mixed_hierarchy_review_required");
    let result = await generateAndWait();
    assert.equal(result.listed.json.products[0].blockers.includes("unmapped_collection"), true);

    await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
      acknowledgeMixedHierarchy: true,
    });
    result = await generateAndWait();
    const ready = result.listed.json.products.find((row) => row.sku === "SYNC-1" || row.name === "SYNC-1") || result.listed.json.products[0];
    assert.equal(ready.blockers.includes("mixed_hierarchy_review_required"), false);
  });

  it("reports remote category mismatches without blocking otherwise valid updates", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    remoteProducts = [
      {
        id: 501,
        sku: "SYNC-1",
        name: "SYNC-1",
        price: 100000,
        quantity: 4,
        is_visible: 0,
        category_id: 3,
        subcategory_id: 99,
        variants: [],
      },
    ];
    const { listed } = await generateAndWait();
    const row = listed.json.products[0];
    assert.equal(row.remoteCategoryCheck?.state, "mismatch");
    assert.notEqual(row.proposedAction, "BLOCKED");
    assert.equal((row.blockers || []).includes("stale_collection_mapping"), false);
  });

  it("blocks missing and stale collection mappings", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    let result = await generateAndWait();
    assert.equal(result.listed.json.products[0].proposedAction, "BLOCKED");
    assert.equal(result.listed.json.products[0].blockers.includes("unmapped_collection"), true);

    await mapCollection();
    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "stale" } });
    result = await generateAndWait();
    assert.equal(result.listed.json.products[0].blockers.includes("stale_collection_mapping"), true);
  });

  it("blocks unresolved duplicate groups and non-selected candidates", async () => {
    await connectMerchant();
    const selected = await createProduct({
      ibsherId: "DUP-A",
      extras: { sku: "SHARED-1", vendorId: "vendor-a", vendorName: "Vendor A" },
    });
    await createProduct({
      ibsherId: "DUP-B",
      extras: { sku: "SHARED-1", vendorId: "vendor-b", vendorName: "Vendor B" },
    });
    await mapCollection();
    await GiniDuplicateSkuGroup.deleteMany({});
    let result = await generateAndWait();
    assert.equal(result.listed.json.products.every((row) => row.proposedAction === "BLOCKED"), true);
    assert.equal(result.status.json.blockerCounts.unresolved_duplicate_sku > 0, true);
    assert.equal(await GiniDuplicateSkuGroup.countDocuments({}), 0);

    await refreshGiniDuplicateGroups();
    await saveGiniVendorMapping({ groupKey: "shared-1", productId: String(selected._id) });
    result = await generateAndWait();
    const selectedRow = result.listed.json.products.find((row) => row.brownstoreProductId === String(selected._id));
    const otherRow = result.listed.json.products.find((row) => row.brownstoreProductId !== String(selected._id));
    assert.equal(selectedRow.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(otherRow.proposedAction, "BLOCKED");
    assert.equal(otherRow.blockers.includes("blocked_for_gini"), true);

    await createProduct({
      ibsherId: "DUP-C",
      extras: { sku: "SHARED-1", vendorId: "vendor-c", vendorName: "Vendor C" },
    });
    result = await generateAndWait();
    assert.equal(result.listed.json.products.every((row) => row.proposedAction === "BLOCKED"), true);
    assert.equal(
      result.listed.json.products.some((row) => row.blockers.includes("stale_mapping")),
      true
    );
  });

  it("blocks a selected duplicate when another product owns the Gini identity", async () => {
    await connectMerchant();
    const owner = await createProduct({
      ibsherId: "ID-A",
      extras: { sku: "ID-SHARED", vendorId: "vendor-a", vendorName: "Vendor A" },
    });
    const selected = await createProduct({
      ibsherId: "ID-B",
      extras: { sku: "ID-SHARED", vendorId: "vendor-b", vendorName: "Vendor B" },
    });
    await mapCollection();
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(owner._id),
      giniProductId: "77001",
      sku: "ID-SHARED",
    });
    await saveGiniVendorMapping({ groupKey: "id-shared", productId: String(selected._id) });
    const result = await generateAndWait();
    const selectedRow = result.listed.json.products.find((row) => row.brownstoreProductId === String(selected._id));
    assert.equal(selectedRow.proposedAction, "BLOCKED");
    assert.equal(selectedRow.blockers.includes("local_identity_sku"), true);
    const identity = await GiniProductIdentity.findOne({ giniProductId: "77001" }).lean();
    assert.equal(identity.brownstoreProductId, String(owner._id));
  });

  it("blocks missing color mappings and unapproved variant SKUs", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapCollection();
    let result = await generateAndWait();
    assert.equal(result.listed.json.products[0].proposedAction, "BLOCKED");
    assert.equal(result.listed.json.products[0].blockers.includes("unmapped_color"), true);

    await mapColorReady(product, { colors: true, skus: false });
    result = await generateAndWait();
    assert.equal(result.listed.json.products[0].blockers.includes("variant_sku_not_approved"), true);
  });

  it("blocks invalid prices and stock", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "BAD-PRICE",
      extras: { price: 0, variants: [variant({ id: "bad-price", color: { en: "Black" } })] },
    });
    await createProduct({
      ibsherId: "BAD-STOCK",
      extras: {
        variants: [variant({ id: "bad-stock", color: { en: "Black" }, sizes: [{ _id: "s", size: "small", stockQuantity: -3 }] })],
      },
    });
    await mapCollection();
    const { listed, status } = await generateAndWait();
    const priceRow = listed.json.products.find((row) => row.sku === "BAD-PRICE");
    const stockRow = listed.json.products.find((row) => row.sku === "BAD-STOCK");
    assert.equal(priceRow.proposedAction, "BLOCKED");
    assert.equal(stockRow.proposedAction, "BLOCKED");
    assert.equal(status.json.blockerCounts.invalid_price > 0, true);
    assert.equal(status.json.blockerCounts.invalid_stock > 0, true);
  });

  it("uses commission precedence and 250 IQD rounding", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1", extras: { price: 100000 } });
    await mapCollection();
    await Commission.create([
      { partner: "gini", scope: "all", targetId: "*", percentage: 5, isActive: true },
      { partner: "gini", scope: "vendor", targetId: "vendor-a", targetName: { en: "Vendor A" }, percentage: 10, isActive: true },
    ]);
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].commissionPercentage, 10);
    assert.equal(listed.json.products[0].proposedPrice, applyCommissionRate(100000, 10));
    assert.equal(listed.json.products[0].proposedPrice % 250, 0);
  });

  it("matches exact SKUs including special characters", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SPEC-1", extras: { sku: "AB C/12+#" } });
    await mapCollection();
    remoteProducts = [{ id: 77, sku: "AB C/12+#", name: "Special", price: 1, quantity: 1, variants: [] }];
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].sku, "AB C/12+#");
    assert.equal(listed.json.products[0].remoteGiniId, "77");
    assert.equal(listed.json.products[0].remoteVerificationState, "verified_remote_identity");
  });

  it("keeps provisional audit matches distinct from verified identity", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "SYNC-1", extras: { isActive: false } });
    await mapCollection();
    const audit = await GiniCatalogAuditJob.create({
      merchantId: "6249",
      status: "incomplete",
      catalogReady: true,
      uniqueCount: 1,
    });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: String(audit._id),
      giniProductId: "555",
      sku: "SYNC-1",
      skuNormalized: "sync-1",
      brownstoreProductId: String(product._id),
      matchStatus: "matched",
      protectionStatus: "unknown",
    });
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].proposedAction, "BLOCKED");
    assert.notEqual(listed.json.products[0].remoteVerificationState, "verified_remote_identity");
    assert.equal(listed.json.products[0].protectionStatus, "unknown");
  });

  it("never treats a failed GET as product absence", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    lookupMode = "failed";
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].remoteVerificationState, "remote_lookup_failed");
    assert.notEqual(listed.json.products[0].proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(listed.json.products[0].blockers.includes("failed_remote_lookup"), true);
  });

  it("does not treat parent SKU absence as nested variant SKU absence", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapCollection();
    await mapColorReady(product);
    remoteProducts = [{ id: 88, sku: "JR-PBF27-BLUE", name: "Taken variant", price: 1, quantity: 1, variants: [] }];
    const { listed } = await generateAndWait();
    assert.notEqual(listed.json.products[0].proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
    assert.equal(listed.json.products[0].blockers.includes("known_remote_sku_conflict"), true);
  });

  it("paginates and filters preview results on the server", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1", extras: { name: "Alpha Phone" } });
    await createProduct({ ibsherId: "SYNC-2", extras: { name: "Beta Phone" } });
    await mapCollection();
    await generateAndWait();
    const page = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?page=1&limit=1");
    assert.equal(page.json.products.length, 1);
    assert.equal(page.json.pagination.total, 2);
    const filtered = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?q=Alpha");
    assert.equal(filtered.json.products.length, 1);
    assert.equal(filtered.json.products[0].sku, "SYNC-1");
    const action = await call(
      "GET",
      "/api/admin/platforms/gini/full-sync-preview/products?proposedAction=READY_TO_CREATE_SIMPLE"
    );
    assert.equal(action.json.products.length, 2);
  });

  it("reports overlapping blocker counts and non-overlapping primary actions", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "BAD-BOTH",
      extras: {
        price: 0,
        variants: [variant({ id: "bad-both", color: { en: "Black" }, sizes: [{ _id: "s", size: "small", stockQuantity: -1 }] })],
      },
    });
    const { status } = await generateAndWait();
    assert.equal(status.json.actionCounts.BLOCKED, 1);
    assert.equal(status.json.blockerCounts.invalid_price > 0, true);
    assert.equal(status.json.blockerCounts.invalid_stock > 0, true);
    assert.equal(status.json.blockerCounts.missing_collection_mapping > 0, true);
    const actionSum = Object.values(status.json.actionCounts).reduce((sum, value) => sum + value, 0);
    assert.equal(actionSum, status.json.processedCount);
  });

  it("supports pause, cancel, resume, and concurrent worker protection", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await createProduct({ ibsherId: "SYNC-2" });
    await mapCollection();
    const first = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: {} });
    assert.equal(first.status, 202);
    const second = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: {} });
    assert.equal(second.status, 409);
    await waitForGiniFullSyncPreviewWorker();
    holdRemote = true;
    const remote = await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: { confirm: true } });
    assert.equal(remote.status, 202);
    const paused = await call("POST", "/api/admin/platforms/gini/full-sync-preview/pause");
    assert.equal(paused.status, 200);
    releaseHeldRemote();
    await waitForGiniFullSyncPreviewWorker();
    const afterPause = await call("GET", "/api/admin/platforms/gini/full-sync-preview");
    assert.equal(["paused", "completed"].includes(afterPause.json.status), true);
    if (afterPause.json.status === "paused") {
      const resumed = await call("POST", "/api/admin/platforms/gini/full-sync-preview/resume");
      assert.equal(resumed.status, 202);
      await waitForGiniFullSyncPreviewWorker();
    }
    const done = await call("GET", "/api/admin/platforms/gini/full-sync-preview");
    assert.equal(done.json.status, "completed");
    const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
    assert.equal(listed.json.products.length, 2);

    await generateLocalAndWait();
    holdRemote = true;
    await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: { confirm: true } });
    await call("POST", "/api/admin/platforms/gini/full-sync-preview/cancel");
    releaseHeldRemote();
    await waitForGiniFullSyncPreviewWorker();
    const cancelled = await call("GET", "/api/admin/platforms/gini/full-sync-preview");
    assert.equal(["cancelled", "completed"].includes(cancelled.json.status), true);
    if (cancelled.json.status === "cancelled") assert.equal(cancelled.json.complete, false);
  });

  it("recovers interrupted jobs without marking them completed", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    const job = await GiniFullSyncPreviewJob.create({
      merchantId: "6249",
      status: "running",
      stage: "local_evaluation",
      totalCount: 1,
      processedCount: 0,
      complete: false,
      incomplete: true,
      startedAt: new Date(),
      heartbeatAt: new Date(),
    });
    await markInterruptedGiniFullSyncPreviews();
    const interrupted = await GiniFullSyncPreviewJob.findById(job._id).lean();
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.complete, false);
    const resumed = await call("POST", "/api/admin/platforms/gini/full-sync-preview/resume");
    assert.equal(resumed.status, 202);
    await waitForGiniFullSyncPreviewWorker();
    const local = await call("GET", "/api/admin/platforms/gini/full-sync-preview");
    assert.equal(local.json.status, "local_completed");
    assert.equal(local.json.complete, false);
    const { status, listed } = await verifyRemoteAndWait();
    assert.equal(status.json.status, "completed");
    assert.equal(listed.json.products.length, 1);
  });

  it("marks previously ready results stale after source or mapping changes", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generateAndWait();
    await Product.updateOne({ _id: product._id }, { $set: { price: 123000 } });
    const refreshed = await call("POST", "/api/admin/platforms/gini/full-sync-preview/refresh");
    assert.equal(refreshed.json.stale, true);
    const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products");
    assert.equal(listed.json.products[0].stale, true);
    assert.notEqual(listed.json.products[0].proposedAction, "READY_TO_CREATE_SIMPLE");
  });

  it("exports CSV without credentials and never writes to Gini", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    const mappingBefore = await GiniCollectionMapping.find({ brownCollectionId: "col-1" }).lean();
    const groupsBefore = await GiniDuplicateSkuGroup.countDocuments({});
    await generateAndWait();
    const mappingAfter = await GiniCollectionMapping.find({ brownCollectionId: "col-1" }).lean();
    assert.equal(mappingAfter.length, mappingBefore.length);
    assert.equal(String(mappingAfter[0]?.updatedAt || ""), String(mappingBefore[0]?.updatedAt || ""));
    assert.equal(await GiniDuplicateSkuGroup.countDocuments({}), groupsBefore);
    methods.length = 0;
    const csv = await call("GET", "/api/admin/platforms/gini/full-sync-preview/export");
    assert.equal(csv.status, 200);
    assert.equal(csv.text.includes("SYNC-1"), true);
    assert.equal(csv.text.includes(CLIENT_SECRET), false);
    assert.equal(csv.text.includes("clientSecret"), false);
    assert.equal(methods.every((method) => method === "GET"), true);
  });

  it("keeps valid zero-stock products eligible and blocks negative stock", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "ZERO-1",
      extras: { variants: [variant({ id: "zero-1", color: { en: "Black" }, sizes: [{ _id: "zero-size", size: "small", stockQuantity: 0 }] })] },
    });
    await createProduct({
      ibsherId: "NEG-1",
      extras: { variants: [variant({ id: "neg-1", color: { en: "Black" }, sizes: [{ _id: "neg-size", size: "small", stockQuantity: -2 }] })] },
    });
    await mapCollection();
    const { listed } = await generateAndWait();
    const zero = listed.json.products.find((row) => row.sku === "ZERO-1");
    const negative = listed.json.products.find((row) => row.sku === "NEG-1");
    assert.equal(zero.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(zero.proposedStock, 0);
    assert.equal(negative.proposedAction, "BLOCKED");
    assert.equal(negative.blockers.includes("invalid_stock"), true);
  });

  it("preserves existing visibility and keeps the Hidden default for new products", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "NEW-1" });
    const existing = await createProduct({ ibsherId: "OLD-1" });
    await mapCollection();
    remoteProducts = [{ id: 501, sku: "OLD-1", name: "Old", price: 1, quantity: 4, is_visible: 1, variants: [] }];
    const { listed } = await generateAndWait();
    const created = listed.json.products.find((row) => row.sku === "NEW-1");
    const updated = listed.json.products.find((row) => row.brownstoreProductId === String(existing._id));
    assert.equal(created.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(created.proposedVisibility, 0);
    assert.equal(created.visibilityChangeProposed, false);
    assert.equal(updated.proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(updated.remoteVisibility, 1);
    assert.equal(updated.proposedVisibility, 1);
    assert.equal(updated.visibilityChangeProposed, false);
  });

  it("does not recreate JR-PBF27 and classifies a verified existing color-only product as up to date", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapCollection();
    await mapColorReady(product);
    await Commission.create({
      partner: "gini",
      scope: "collection",
      targetId: "col-1",
      percentage: 25,
      isActive: true,
    });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "698813",
      sku: "JR-PBF27",
      variants: [
        { brownstoreVariantId: "var-blue", brownstoreSizeId: "size-blue", giniVariantId: "180795", sku: "JR-PBF27-BLUE", colorKey: colorKeyFromColor({ en: "Blue" }), mappedColor: "Blue" },
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-black", giniVariantId: "180796", sku: "JR-PBF27-BLACK", colorKey: colorKeyFromColor({ en: "Black" }), mappedColor: "Black" },
      ],
    });
    remoteProducts = [
      {
        id: 698813,
        sku: "JR-PBF27",
        name: "Power Bank",
        price: 37500,
        quantity: 20,
        is_visible: 0,
        security_stock: 1,
        category_id: 3,
        subcategory_id: 101,
        variants: [
          {
            id: 180795,
            sku: "JR-PBF27-BLUE",
            price: 37500,
            quantity: 10,
            image: "https://cdn.example/blue.webp",
            attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
          },
          {
            id: 180796,
            sku: "JR-PBF27-BLACK",
            price: 37500,
            quantity: 10,
            image: "https://cdn.example/black.webp",
            attributes: [{ name: "Color", value: "Black", product_attribute_id: 3696 }],
          },
        ],
      },
    ];
    const { listed } = await generateAndWait();
    const row = listed.json.products[0];
    assert.equal(row.proposedAction, "UP_TO_DATE");
    assert.notEqual(row.proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
    assert.equal(row.remoteGiniId, "698813");
    assert.equal((row.variantPreview.remoteVariants || []).map((item) => item.id).sort().join(","), "180795,180796");
    assert.equal(row.visibilityChangeProposed, false);
  });

  it("treats empty vendor selection as all vendors", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "VEND-A", extras: { vendorId: "vendor-a", vendorName: "Vendor A" } });
    await createProduct({ ibsherId: "VEND-B", extras: { vendorId: "vendor-b", vendorName: "Vendor B" } });
    await mapCollection();
    const { listed } = await generateAndWait({ vendorIds: [] });
    assert.equal(listed.json.products.length, 2);
  });

  it("keeps local preview free of live Gini requests and requires remote confirmation", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    methods.length = 0;
    const local = await generateLocalAndWait();
    assert.equal(local.status.json.status, "local_completed");
    assert.equal(local.listed.json.products[0].proposedAction, "REMOTE_VERIFICATION_REQUIRED");
    assert.equal(methods.length, 0);
    const denied = await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: {} });
    assert.equal(denied.status, 409);
    const verified = await verifyRemoteAndWait();
    assert.equal(verified.listed.json.products[0].proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(methods.every((method) => method === "GET"), true);
  });

  it("blocks final readiness when an active mapping is stale against current taxonomy", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await GiniCategorySnapshot.updateOne(
      { merchantId: "6249" },
      { $set: { "categories.0.subcategories.0.id": "99" } }
    );
    const mapping = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(mapping.status, "active");
    const { listed } = await generateAndWait();
    assert.equal(listed.json.products[0].proposedAction, "BLOCKED");
    assert.equal(listed.json.products[0].blockers.includes("stale_collection_mapping"), true);
    const unchanged = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(unchanged.status, "active");
  });

  it("preserves an earlier completed preview when a new local preview starts", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    const first = await generateAndWait();
    const firstJobId = first.status.json.id;
    await generateLocalAndWait();
    const preserved = await GiniFullSyncPreviewResult.countDocuments({ jobId: firstJobId });
    assert.equal(preserved, 1);
    assert.equal(await GiniFullSyncPreviewJob.countDocuments({}), 2);
  });
});
