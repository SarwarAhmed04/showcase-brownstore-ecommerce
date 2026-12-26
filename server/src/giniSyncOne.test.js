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
import { GiniVendorMapping } from "./models/GiniVendorMapping.js";
import { GiniDuplicateSkuGroup } from "./models/GiniDuplicateSkuGroup.js";
import { GiniSkuGroupIndex } from "./models/GiniSkuGroupIndex.js";
import { refreshGiniDuplicateGroups } from "./services/giniVendorMapping.js";
import { GiniCollectionMapping } from "./models/GiniCollectionMapping.js";
import { GiniCatalogAuditJob } from "./models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-sync-one-test-secret";

const CLIENT_ID = "gini-sync-client-id-9f3c";
const CLIENT_SECRET = "gini-sync-client-secret-not-for-browser-aa11";

let memory;
let server;
let token;
const methods = [];
let remoteProducts;
let patchImpl;
let timeoutOnce;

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
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json, raw: JSON.stringify(json) };
}

function mockResponse(status, body = {}, extraHeaders = {}) {
  const text = JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return "application/json";
        return extraHeaders[key] || extraHeaders[name] || null;
      },
    },
    async text() {
      return text;
    },
  };
}

function remoteProduct(overrides = {}) {
  return {
    id: 142,
    name: "Wireless Headphones",
    sku: "SYNC-1",
    description: "Remote description",
    price: 45000,
    quantity: 8,
    security_stock: 2,
    is_visible: 1,
    category_id: 3,
    subcategory_id: 12,
    product_brand_id: 57,
    category: { id: 3, name: "Electronics" },
    subcategory: { id: 12, name: "Audio" },
    product_brand: { id: 57, name: "Acme Audio" },
    variants: [],
    ...overrides,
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
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku || row.sku.toLowerCase() === sku.toLowerCase());
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const key = decodeURIComponent(detail[1]);
      const found = remoteProducts.find((row) => String(row.id) === key || row.sku === key);
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: found });
    }
    const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
    if (method === "PATCH" && stock) {
      if (timeoutOnce) {
        timeoutOnce = false;
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      const key = decodeURIComponent(stock[1]);
      const found = remoteProducts.find((row) => String(row.id) === key || row.sku === key);
      if (!found) return mockResponse(404, { message: "Product not found." });
      const body = options?.body ? JSON.parse(options.body) : {};
      if (typeof patchImpl === "function") return patchImpl(found, body);
      if (body.price != null) found.price = body.price;
      if (body.quantity != null) found.quantity = body.quantity;
      return mockResponse(200, { data: { ...found, variants: undefined } });
    }
    if (method !== "GET") {
      return mockResponse(500, { error: "unexpected write" });
    }
    return mockResponse(404, { error: "not found" });
  });
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
}

function variant({ id, color, sizes }) {
  return {
    _id: id,
    color,
    images: [{ url: "/uploads/products/sample.webp", isMain: true }],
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
    collectionName: extras.collectionId === null ? undefined : { _id: extras.collectionId || "col-1", name: { en: "Headphones" } },
    brand: { _id: extras.brandId || "brand-1", name: { en: "Brown" } },
    createdBy: { _id: extras.vendorId || "vendor-a", name: extras.vendorName || "Vendor A" },
    variants: extras.variants || [variant({ id: `${ibsherId}-var`, color: { en: "Black" } })],
    overrides: extras.sku ? { ...(extras.overrides || {}), sku: extras.sku } : extras.overrides,
  });
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({
    collectionId: "col-1",
    giniCategoryId: "3",
    giniSubcategoryId: "12",
  });
}

async function readyProduct(extras = {}) {
  const product = await createProduct({ ibsherId: extras.ibsherId || "SYNC-1", extras });
  remoteProducts = [remoteProduct({ sku: extras.sku || extras.ibsherId || "SYNC-1", id: extras.remoteId || 142 })];
  await mapCollection();
  return product;
}

describe("Gini sync one product", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-sync-one"));
    const user = await User.create({
      email: "gini-sync-one@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniRetrySleep(null);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    methods.length = 0;
    remoteProducts = [];
    patchImpl = null;
    timeoutOnce = false;
    resetGiniSyncOneLocks();
    setGiniRetrySleep(async () => {});
    setGiniFetch(null);
    setGiniImageFetch(async () => ({
      status: 404,
      headers: { get() { return null; } },
      async arrayBuffer() { return new ArrayBuffer(0); },
    }));
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      User.deleteMany({ email: "gini-sync-one-regular@brownstore.test" }),
      GiniConnection.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniDuplicateSkuGroup.deleteMany({}),
      GiniSkuGroupIndex.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
    await Commission.create([
      { partner: "miswag", scope: "all", targetId: "*", percentage: 12, isActive: true },
      { partner: "elryan", scope: "all", targetId: "*", percentage: 8, isActive: true },
    ]);
  });

  it("requires administrator authorization", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/sync-one/products?q=SYNC", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-sync-one-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/sync-one/products?q=SYNC", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
    const blockedConfirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      tokenValue: regularToken,
      body: { confirm: true },
    });
    assert.equal(blockedConfirm.status, 403);
  });

  it("selects a unique product and does not auto-select a shared SKU vendor", async () => {
    await connectMerchant();
    const unique = await createProduct({ ibsherId: "SYNC-1", extras: { name: "Unique Sync Product" } });
    await createProduct({ ibsherId: "DUP-A", extras: { sku: "SHARED-1", vendorId: "vendor-a", vendorName: "Vendor A" } });
    await createProduct({
      ibsherId: "DUP-B",
      extras: { sku: "SHARED-1", vendorId: "vendor-b", vendorName: "Vendor B" },
    });
    const uniqueSearch = await call("GET", "/api/admin/platforms/gini/sync-one/products?q=SYNC-1");
    assert.equal(uniqueSearch.status, 200, uniqueSearch.raw);
    assert.equal(uniqueSearch.json.autoSelected, false);
    assert.equal(uniqueSearch.json.products.length, 1);
    assert.equal(uniqueSearch.json.products[0].productId, String(unique._id));
    const shared = await call("GET", "/api/admin/platforms/gini/sync-one/products?q=SHARED-1");
    assert.equal(shared.json.products.length, 2);
    assert.equal(shared.json.autoSelected, false);
    assert.equal(shared.json.products.every((row) => row.sharedOutboundSku), true);
  });

  it("blocks duplicate SKU, missing collection, vendor exclusion, invalid price and stock, and genuine variants", async () => {
    await connectMerchant();
    installFetch();
    const duplicate = await createProduct({ ibsherId: "DUP-A", extras: { sku: "SHARED-1" } });
    await createProduct({ ibsherId: "DUP-B", extras: { sku: "SHARED-1", vendorId: "vendor-b" } });
    const duplicateCheck = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(duplicate._id) },
    });
    assert.equal(duplicateCheck.status, 200, duplicateCheck.raw);
    assert.equal(duplicateCheck.json.blocked, true);
    assert.equal(duplicateCheck.json.checks.find((row) => row.id === "vendor_mapping").ok, false);

    const missingCollection = await createProduct({
      ibsherId: "NOCOL",
      extras: { collectionId: null },
    });
    const missing = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(missingCollection._id) },
    });
    assert.equal(missing.json.checks.find((row) => row.id === "collection_mapping").reason, "missing_collection");

    await mapCollection();
    const unmapped = await createProduct({ ibsherId: "UNMAP", extras: { collectionId: "col-other" } });
    const unmappedCheck = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(unmapped._id) },
    });
    assert.equal(unmappedCheck.json.checks.find((row) => row.id === "collection_mapping").ok, false);

    const invalidPrice = await createProduct({ ibsherId: "BADPRICE", extras: { price: 0 } });
    const priceCheck = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(invalidPrice._id) },
    });
    assert.equal(priceCheck.json.checks.find((row) => row.id === "price").ok, false);

    const invalidStock = await createProduct({
      ibsherId: "BADSTOCK",
      extras: { overrides: { stock: -3 } },
    });
    const stockCheck = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(invalidStock._id) },
    });
    assert.equal(stockCheck.json.checks.find((row) => row.id === "stock").ok, false);

    const genuine = await createProduct({
      ibsherId: "COLOR-2",
      extras: {
        variants: [
          variant({ id: "c1", color: { en: "Black" } }),
          variant({ id: "c2", color: { en: "White" } }),
        ],
      },
    });
    const variantCheck = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(genuine._id), mode: "simple" },
    });
    assert.equal(variantCheck.json.checks.find((row) => row.id === "simple_product").ok, false);
    assert.equal(variantCheck.json.colorMappingRequired, false);
  });

  it("blocks a non-selected vendor product", async () => {
    await connectMerchant();
    const selected = await createProduct({ ibsherId: "DUP-A", extras: { sku: "SHARED-1" } });
    const blockedProduct = await createProduct({
      ibsherId: "DUP-B",
      extras: { sku: "SHARED-1", vendorId: "vendor-b" },
    });
    await refreshGiniDuplicateGroups();
    const saved = await call("PUT", "/api/admin/platforms/gini/vendor-mapping/groups/shared-1", {
      body: { productId: String(selected._id) },
    });
    assert.equal(saved.status, 200, saved.raw);
    await mapCollection();
    const check = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(blockedProduct._id) },
    });
    assert.equal(check.json.checks.find((row) => row.id === "vendor_mapping").reason, "blocked_for_gini");
  });

  it("warns about shared outbound SKUs across search pages and blocks live duplicates without a stored refresh", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "PAGE-A", extras: { sku: "PAGE-SKU", name: "Paged Duplicate A" } });
    await createProduct({ ibsherId: "PAGE-B", extras: { sku: "PAGE-SKU", name: "Paged Duplicate B", vendorId: "vendor-b" } });
    const pageOne = await call("GET", "/api/admin/platforms/gini/sync-one/products?q=PAGE-SKU&limit=1&page=1");
    const pageTwo = await call("GET", "/api/admin/platforms/gini/sync-one/products?q=PAGE-SKU&limit=1&page=2");
    assert.equal(pageOne.json.products.length, 1);
    assert.equal(pageTwo.json.products.length, 1);
    assert.equal(pageOne.json.products[0].sharedOutboundSku, true);
    assert.equal(pageTwo.json.products[0].sharedOutboundSku, true);
    const unique = await createProduct({ ibsherId: "LIVE-U", extras: { sku: "LIVE-UNIQUE" } });
    const first = await createProduct({ ibsherId: "LIVE-A", extras: { sku: "LIVE-DUP" } });
    const uniqueCheck = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(unique._id) },
    });
    assert.equal(uniqueCheck.json.checks.find((row) => row.id === "vendor_mapping").ok, true);
    await createProduct({ ibsherId: "LIVE-B", extras: { sku: "LIVE-DUP", vendorId: "vendor-b" } });
    const duplicateCheck = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(first._id) },
    });
    assert.equal(duplicateCheck.json.checks.find((row) => row.id === "vendor_mapping").reason, "unresolved_duplicate");
  });

  it("keeps preview read-only, rejects missing or mismatched remote products, and never creates a product", async () => {
    await connectMerchant();
    const product = await readyProduct();
    methods.length = 0;
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    assert.equal(preview.status, 200, preview.raw);
    assert.equal(preview.json.createsProduct, false);
    assert.equal(preview.json.visibilityUnchanged, true);
    assert.deepEqual(preview.json.payload, { price: preview.json.pricing.finalPrice, quantity: 4 });
    assert.equal(methods.includes("PATCH"), false);
    assert.equal(methods.includes("POST"), false);
    assert.equal(methods.includes("PUT"), false);
    assert.equal(preview.json.pricing.noRuleApplies, true);
    assert.equal(preview.json.pricing.commissionPercentage, 0);
    assert.equal(preview.json.requiresNoRuleAcknowledgment, true);
    assert.equal(preview.json.remoteIdentity.orderHistory, "Unknown");
    assert.equal(JSON.stringify(preview.json).includes(CLIENT_SECRET), false);

    remoteProducts = [];
    const missing = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    assert.equal(missing.json.blocked, true);
    assert.equal(missing.json.remoteIdentity.status, "missing");
    assert.equal(missing.json.remoteIdentity.confirmedAbsent, true);
    assert.equal(missing.json.operation, "create_new");
    assert.equal(missing.json.createsProduct, true);
    assert.equal(methods.includes("PATCH"), false);

    remoteProducts = [remoteProduct({ sku: "OTHER-SKU", id: 999 })];
    const mismatchProduct = await createProduct({ ibsherId: "SYNC-2" });
    const job = await GiniCatalogAuditJob.create({
      merchantId: "6249",
      status: "incomplete",
      uniqueCount: 1,
    });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: String(job._id),
      giniProductId: "999",
      sku: "SYNC-2",
      skuNormalized: "sync-2",
      matchStatus: "matched",
      protectionStatus: "unknown",
    });
    remoteProducts = [remoteProduct({ sku: "SYNC-2", id: 142 }), remoteProduct({ sku: "OTHER", id: 999 })];
    const mismatch = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(mismatchProduct._id) },
    });
    assert.equal(mismatch.json.remoteIdentity.verified, false);
    assert.equal(["mismatch", "missing"].includes(mismatch.json.remoteIdentity.status), true);
  });

  it("reports remote category mismatches by ID without blocking price and stock updates", async () => {
    await connectMerchant();
    const product = await readyProduct();
    remoteProducts = [remoteProduct({ sku: "SYNC-1", category_id: 3, subcategory_id: 13, subcategory: { id: 13, name: "Phones" } })];
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    assert.equal(preview.status, 200, preview.raw);
    assert.equal(preview.json.blocked, false);
    assert.equal(preview.json.status, "ready_for_confirmation");
    assert.equal(preview.json.remoteCategoryCheck.state, "mismatch");
    const subcategory = preview.json.comparison.find((row) => row.field === "subcategory");
    assert.equal(subcategory.changed, true);
    assert.equal(subcategory.preserved, true);
    assert.equal(subcategory.writable, false);
    const mapping = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(mapping.giniSubcategoryId, "12");
  });

  it("blocks remote products with genuine variants and preserves visibility", async () => {
    await connectMerchant();
    const product = await readyProduct();
    remoteProducts = [
      remoteProduct({
        sku: "SYNC-1",
        variants: [{ id: 501, sku: "SYNC-1-BLK", attributes: [{ name: "Color", value: "Black" }] }],
      }),
    ];
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    assert.equal(preview.json.blocked, true);
    assert.equal(preview.json.remoteIdentity.status, "remote_variants");
    const visibility = preview.json.comparison.find((row) => row.field === "visibility");
    assert.equal(visibility.proposed, visibility.current);
    assert.equal(visibility.writable, false);
  });

  it("requires explicit confirmation, rejects expired previews and duplicate submissions, and verifies read-back", async () => {
    await connectMerchant();
    const product = await readyProduct();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    assert.equal(preview.json.status, "ready_for_confirmation", preview.raw);
    methods.length = 0;
    const noConfirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: { previewId: preview.json.previewId },
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(methods.includes("PATCH"), false);

    const noAck = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: preview.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
      },
    });
    assert.equal(noAck.status, 400);
    assert.equal(noAck.json.code, "no_rule_acknowledgment_required");

    await GiniSyncOnePreview.updateOne({ _id: preview.json.previewId }, { expiresAt: new Date(Date.now() - 1000) });
    const expired = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: preview.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "expired_preview");

    const fresh = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: fresh.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.json.status, "verified_success");
    assert.equal(confirmed.json.verified, true);
    assert.equal(remoteProducts[0].price, fresh.json.payload.price);
    assert.equal(remoteProducts[0].quantity, 4);
    assert.equal(remoteProducts[0].is_visible, 1);
    const duplicate = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: fresh.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.code, "duplicate_submission");
    assert.equal(confirmed.json.remoteProductId, String(remoteProducts[0].id));
    const consumed = await GiniSyncOnePreview.findById(fresh.json.previewId).lean();
    assert.ok(consumed.consumedAt);
    assert.equal(consumed.status, "verified_success");
    const patches = methods.filter((method) => method === "PATCH").length;
    const duplicateAgain = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: fresh.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(duplicateAgain.status, 409);
    assert.equal(methods.filter((method) => method === "PATCH").length, patches);
  });

  it("treats a timeout as uncertain unless read-back confirms the approved values", async () => {
    await connectMerchant();
    const product = await readyProduct();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    timeoutOnce = true;
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: preview.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.json.status, "uncertain_outcome");
    assert.equal(confirmed.json.retried, false);
    assert.equal(remoteProducts[0].price, 45000);
  });

  it("isolates merchants and redacts credentials from attempt history", async () => {
    await connectMerchant();
    const product = await readyProduct();
    await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    await GiniConnection.updateOne({ singletonKey: "default" }, { merchantId: "9999" });
    const isolated = await call("GET", "/api/admin/platforms/gini/sync-one/attempts");
    assert.equal(isolated.status, 200, isolated.raw);
    assert.equal(isolated.json.attempts.length, 0);
    await GiniConnection.updateOne({ singletonKey: "default" }, { merchantId: "6249" });
    const history = await call("GET", "/api/admin/platforms/gini/sync-one/attempts");
    assert.equal(history.json.attempts.length > 0, true);
    assert.equal(history.raw.includes(CLIENT_SECRET), false);
    assert.equal(history.raw.includes("X-SIGNATURE"), false);
    const miswag = await Commission.find({ partner: "miswag" }).lean();
    assert.equal(miswag.length, 1);
    assert.equal(miswag[0].percentage, 12);
  });

  it("retries a rate-limited lookup after Retry-After and then verifies the remote product", async () => {
    await connectMerchant();
    const product = await readyProduct();
    let hits = 0;
    const waits = [];
    setGiniRetrySleep(async (ms) => {
      waits.push(ms);
    });
    setGiniFetch(async (url, options) => {
      const method = String(options?.method || "GET").toUpperCase();
      methods.push(method);
      const parsed = new URL(url);
      if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
        hits += 1;
        if (hits === 1) return mockResponse(429, { error: "slow down" }, { "retry-after": "0" });
        const sku = parsed.searchParams.get("sku") || "";
        const data = remoteProducts.filter((row) => !sku || row.sku === sku);
        return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
      }
      const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
      if (method === "GET" && detail) {
        const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
        return found ? mockResponse(200, { data: found }) : mockResponse(404, { message: "Product not found." });
      }
      if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
      return mockResponse(404, { error: "not found" });
    });
    const verified = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(verified.status, 200, verified.raw);
    assert.equal(verified.json.remoteIdentity.verified, true);
    assert.equal(verified.json.remoteIdentity.lookupFailed, false);
    assert.equal(hits >= 2, true);
    assert.deepEqual(waits, [0]);
    assert.equal(methods.includes("PATCH"), false);
  });

  it("honors an HTTP-date Retry-After and exhausts bounded read retries without treating lookup failure as absence", async () => {
    await connectMerchant();
    const product = await readyProduct();
    const waits = [];
    setGiniRetrySleep(async (ms) => {
      waits.push(ms);
    });
    const retryAt = new Date(Date.now() + 1500).toUTCString();
    setGiniFetch(async (url, options) => {
      const method = String(options?.method || "GET").toUpperCase();
      methods.push(method);
      const parsed = new URL(url);
      if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
        return mockResponse(429, { error: "slow down" }, { "retry-after": retryAt });
      }
      if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
      return mockResponse(404, { error: "not found" });
    });
    const verified = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(verified.status, 200, verified.raw);
    assert.equal(verified.json.remoteIdentity.lookupFailed, true);
    assert.equal(verified.json.remoteIdentity.confirmedAbsent, false);
    assert.equal(verified.json.remoteIdentity.reason, "rate_limited");
    assert.equal(Boolean(verified.json.remoteIdentity.retryAfter), true);
    assert.equal(waits.length, 3);
    assert.equal(waits.every((ms) => ms >= 0 && ms <= 1500), true);
    assert.equal(methods.includes("PATCH"), false);
    assert.equal(methods.includes("POST"), false);
  });

  it("blocks confirmation after a failed lookup and requires a fresh preview", async () => {
    await connectMerchant();
    const product = await readyProduct();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    assert.equal(preview.json.status, "ready_for_confirmation", preview.raw);
    setGiniFetch(async (url, options) => {
      const method = String(options?.method || "GET").toUpperCase();
      methods.push(method);
      if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
      return mockResponse(429, { error: "slow down" }, { "retry-after": "0" });
    });
    const blocked = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: preview.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(blocked.status, 409);
    assert.equal(["lookup_failed", "rate_limited"].includes(blocked.json.code), true);
    assert.equal(methods.includes("PATCH"), false);
    const stale = await GiniSyncOnePreview.findById(preview.json.previewId).lean();
    assert.notEqual(stale.status, "ready_for_confirmation");
    installFetch();
    const reused = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: preview.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(reused.status, 409);
    assert.equal(methods.filter((method) => method === "PATCH").length, 0);
  });

  it("does not automatically retry a rate-limited mutation and reconciles with a read-only lookup", async () => {
    await connectMerchant();
    const product = await readyProduct();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    let patches = 0;
    setGiniFetch(async (url, options) => {
      const method = String(options?.method || "GET").toUpperCase();
      methods.push(method);
      const parsed = new URL(url);
      if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
        const sku = parsed.searchParams.get("sku") || "";
        const data = remoteProducts.filter((row) => !sku || row.sku === sku);
        return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
      }
      const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
      if (method === "GET" && detail) {
        const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
        return found ? mockResponse(200, { data: found }) : mockResponse(404, { message: "Product not found." });
      }
      const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
      if (method === "PATCH" && stock) {
        patches += 1;
        return mockResponse(429, { error: "slow down" }, { "retry-after": "0" });
      }
      if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
      return mockResponse(404, { error: "not found" });
    });
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
      body: {
        previewId: preview.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(patches, 1);
    assert.equal(confirmed.json.retried, false);
    assert.notEqual(confirmed.json.status, "verified_success");
    assert.equal(remoteProducts[0].price, 45000);
  });

  it("rejects concurrent confirmation of the same preview", async () => {
    await connectMerchant();
    const product = await readyProduct();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const body = {
      previewId: preview.json.previewId,
      confirm: true,
      acknowledgeNoCreate: true,
      acknowledgeVisibilityUnchanged: true,
      acknowledgeNoCommissionRule: true,
    };
    const [first, second] = await Promise.all([
      call("POST", "/api/admin/platforms/gini/sync-one/confirm", { body }),
      call("POST", "/api/admin/platforms/gini/sync-one/confirm", { body }),
    ]);
    const statuses = [first.status, second.status].sort();
    assert.equal(statuses[0], 200);
    assert.equal(statuses[1], 409);
    assert.equal(methods.filter((method) => method === "PATCH").length, 1);
  });
});
