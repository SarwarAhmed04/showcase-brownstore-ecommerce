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
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniSyncOneCreateLock } from "./models/GiniSyncOneCreateLock.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { canonicalMultipartBody, normalizeMultipartText, setGiniFetch, sha256Hex } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-sync-create-test-secret";

const CLIENT_ID = "gini-create-client-id-9f3c";
const CLIENT_SECRET = "gini-create-client-secret-not-for-browser-aa11";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const methods = [];
let remoteProducts = [];
let createMode = "success";
let brands = [];
let seenIdempotency = "";
let lastSkuQuery = "";
let imageBytes = PNG;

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
    async arrayBuffer() {
      return imageBytes.buffer.slice(imageBytes.byteOffset, imageBytes.byteOffset + imageBytes.byteLength);
    },
  };
}

function createdProduct(payload) {
  return {
    id: 9001,
    name: payload.name,
    sku: payload.sku,
    description: payload.description,
    price: Number(payload.price),
    quantity: Number(payload.quantity),
    security_stock: Number(payload.security_stock),
    category_id: Number(payload.category_id),
    subcategory_id: Number(payload.subcategory_id),
    is_visible: 0,
    image: "https://cdn.example/cover.jpg",
    images: ["https://cdn.example/cover.jpg"],
    variants: [],
  };
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    methods.push(method);
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/ping")) {
      return mockResponse(200, { data: { ok: true, merchant: { id: 6249, business_name: "Brown Store" }, signature: { version: 2 } } });
    }
    if (parsed.pathname.endsWith("/profile")) return mockResponse(200, { data: { id: 6249, business_name: "Brown Store" } });
    if (parsed.pathname.endsWith("/categories")) {
      return mockResponse(200, {
        data: [{ id: 3, name: "Electronics", slug: "electronics", is_active: 1, subcategories: [{ id: 12, name: "Audio", slug: "audio", is_active: 1 }] }],
      });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: brands, meta: { current_page: 1, last_page: 1, total: brands.length } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (createMode === "lookup_failed") return mockResponse(500, { message: "upstream failed" });
      const sku = parsed.searchParams.get("sku") || "";
      lastSkuQuery = parsed.search;
      const data = remoteProducts.filter((row) => row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: found });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      seenIdempotency = options.headers?.["Idempotency-Key"] || options.headers?.get?.("Idempotency-Key") || "";
      if (createMode === "duplicate") return mockResponse(422, { message: "SKU already exists." });
      if (createMode === "timeout") {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      const form = options.body;
      const created = createdProduct({
        name: form?.get?.("name") || "Slash Product",
        description: form?.get?.("description") || "Local description",
        sku: form?.get?.("sku") || "XV1433/00",
        price: form?.get?.("price") || 100000,
        quantity: form?.get?.("quantity") || 4,
        security_stock: form?.get?.("security_stock") || 1,
        category_id: form?.get?.("category_id") || 3,
        subcategory_id: form?.get?.("subcategory_id") || 12,
      });
      remoteProducts = [created];
      return mockResponse(201, { data: created });
    }
    if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
    return mockResponse(404, { error: "not found" });
  });
  setGiniImageFetch(async () => mockResponse(200, {}, { "content-type": "image/png" }));
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
}

async function createProduct({ ibsherId, extras = {} }) {
  const imageUrl = extras.imageUrl || "https://cdn.ibsher.com/uploads/products/sample.png";
  const variants = extras.variants || [
    {
      _id: `${ibsherId}-var`,
      color: { en: "Black" },
      images: [{ url: imageUrl, isMain: true }],
      sizes: [{ _id: `${ibsherId}-size`, size: "small", stockQuantity: extras.stock ?? 4 }],
    },
  ];
  return Product.create({
    ibsherId,
    itemCode: extras.itemCode || ibsherId,
    name: { en: extras.name || ibsherId },
    description: { en: extras.description || "Local description" },
    price: extras.price ?? 100000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: extras.collectionId === null ? undefined : { _id: extras.collectionId || "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: extras.brand || "Philips" } },
    createdBy: { _id: extras.vendorId || "vendor-a", name: extras.vendorName || "Vendor A" },
    variants,
    overrides: extras.sku ? { sku: extras.sku } : undefined,
  });
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

function approvals(previewId, extra = {}) {
  return {
    previewId,
    confirm: true,
    acknowledgeCreateOne: true,
    acknowledgeSkuPriceStockImages: true,
    acknowledgeHidden: true,
    acknowledgeNoUpdateOrDelete: true,
    acknowledgeNoCommissionRule: true,
    acknowledgeBrandOmitted: true,
    acknowledgeSecurityStock: true,
    ...extra,
  };
}

describe("Gini create one simple product", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-create"));
    const user = await User.create({
      email: "gini-create@brownstore.test",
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
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    methods.length = 0;
    remoteProducts = [];
    brands = [];
    createMode = "success";
    seenIdempotency = "";
    lastSkuQuery = "";
    imageBytes = PNG;
    resetGiniSyncOneLocks();
    setGiniFetch(null);
    setGiniImageFetch(null);
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      User.deleteMany({ email: "gini-create-regular@brownstore.test" }),
      GiniConnection.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniSyncOneCreateLock.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
    ]);
    await Partner.create([{ slug: "gini", name: "Gini", isActive: true }]);
    await Commission.create([{ partner: "miswag", scope: "all", targetId: "*", percentage: 12, isActive: true }]);
  });

  it("signs multipart fields and indexed image hashes without changing JSON signing inputs", () => {
    const hash = sha256Hex(PNG);
    const body = canonicalMultipartBody(
      [
        ["name", "My Product"],
        ["price", "15000"],
        ["quantity", "10"],
      ],
      [{ field: "images[0]", bytes: PNG }]
    );
    assert.equal(
      body,
      `images%5B0%5D=${hash}&name=My%20Product&price=15000&quantity=10`
    );
  });

  it("normalizes multipart line endings to the transmitted CRLF form before signing", () => {
    assert.equal(normalizeMultipartText("Line one\nLine two"), "Line one\r\nLine two");
    assert.equal(normalizeMultipartText("Line one\r\nLine two"), "Line one\r\nLine two");
    const lf = canonicalMultipartBody([["description", "Line one\nLine two"]], []);
    const crlf = canonicalMultipartBody([["description", "Line one\r\nLine two"]], []);
    assert.equal(lf, crlf);
    assert.match(lf, /Line%20one%0D%0ALine%20two/);
  });

  it("requires administrator authorization", async () => {
    const unauth = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", { auth: false, body: { confirm: true } });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-create-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      tokenValue: regularToken,
      body: { confirm: true },
    });
    assert.equal(blocked.status, 403);
  });

  it("previews a slash SKU as hidden create and does not treat a failed lookup as absence", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "XV1433/00", extras: { name: "Slash Product", brand: "Philips" } });
    await mapCollection();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "create_new", securityStock: 1 },
    });
    assert.equal(preview.status, 200, preview.raw);
    assert.equal(preview.json.operation, "create_new");
    assert.equal(preview.json.remoteIdentity.confirmedAbsent, true);
    assert.equal(preview.json.payload.sku, "XV1433/00");
    assert.equal(lastSkuQuery.includes("sku=XV1433%2F00") || lastSkuQuery.includes("sku=XV1433/00"), true);
    assert.equal(preview.json.taxonomy.giniCategoryName, "Electronics");
    assert.equal(preview.json.payload.is_visible, 0);
    assert.equal(preview.json.payload.is_gini_partner, 0);
    assert.equal(preview.json.payload.is_used, 0);
    assert.equal(preview.json.requiresBrandReview, true);
    assert.equal(preview.json.pricing.commissionPercentage, 0);
    assert.equal(methods.includes("POST"), false);
    assert.equal(preview.raw.includes(CLIENT_SECRET), false);

    createMode = "lookup_failed";
    const failed = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(failed.json.remoteIdentity.status, "lookup_failed");
    assert.equal(failed.json.remoteIdentity.confirmedAbsent, false);
    assert.equal(failed.json.remoteIdentity.operatingMode, "blocked");
  });

  it("blocks missing collection mapping and creates only after explicit approval", async () => {
    await connectMerchant();
    const unmapped = await createProduct({ ibsherId: "NOMAP", extras: { collectionId: null, sku: "NOMAP" } });
    const blocked = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(unmapped._id) },
    });
    assert.equal(blocked.json.blocked, true);
    assert.equal(blocked.json.checks.some((row) => row.id === "collection_mapping" && !row.ok), true);

    const product = await createProduct({ ibsherId: "READY", extras: { sku: "READY-1", name: "Slash Product" } });
    await mapCollection();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), securityStock: 1 },
    });
    assert.equal(preview.json.status, "ready_for_confirmation", preview.raw);
    const noConfirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: { previewId: preview.json.previewId },
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(methods.includes("POST"), false);

    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(confirmed.json.remoteProductId, "9001");
    assert.equal(remoteProducts[0].is_visible, 0);
    assert.equal(remoteProducts[0].sku, "READY-1");
    assert.ok(seenIdempotency.length >= 8);
    const identity = await GiniProductIdentity.findOne({ sku: "READY-1" }).lean();
    assert.equal(identity.giniProductId, "9001");
    assert.equal(identity.merchantId, "6249");
    const postsAfterCreate = methods.filter((method) => method === "POST").length;
    const duplicate = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.code, "duplicate_submission");
    assert.equal(methods.filter((method) => method === "POST").length, postsAfterCreate);
    const consumed = await GiniSyncOnePreview.findById(preview.json.previewId).lean();
    assert.ok(consumed.consumedAt);
    assert.equal(consumed.status, "verified_success");
    const verifiedAgain = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(verifiedAgain.json.remoteIdentity.operatingMode, "update_existing");
    assert.equal(verifiedAgain.json.remoteIdentity.remoteProductId, "9001");
    assert.equal(verifiedAgain.json.remoteIdentity.createBlocked, true);
    remoteProducts = [];
    const again = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "create_new", securityStock: 1 },
    });
    assert.equal(again.json.blocked, true);
    assert.equal(again.json.checks.some((row) => row.id === "local_sku_conflicts" && !row.ok), true);

    await GiniSyncOnePreview.updateOne({ _id: preview.json.previewId }, { expiresAt: new Date(Date.now() - 1000), consumedAt: null, status: "ready_for_confirmation" });
    const expired = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "expired_preview");
  });

  it("stops on a duplicate SKU and does not retry an uncertain timeout", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "DUP", extras: { sku: "DUP-1", name: "Slash Product" } });
    await mapCollection();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), securityStock: 1 },
    });
    createMode = "duplicate";
    const duplicate = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(duplicate.status, 200, duplicate.raw);
    assert.equal(duplicate.json.status, "duplicate_sku_conflict");
    assert.equal(remoteProducts.length, 0);

    const second = await createProduct({ ibsherId: "TIME", extras: { sku: "TIME-1", name: "Slash Product" } });
    const timePreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(second._id), securityStock: 1 },
    });
    createMode = "timeout";
    const uncertain = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: approvals(timePreview.json.previewId),
    });
    assert.equal(uncertain.status, 200, uncertain.raw);
    assert.equal(uncertain.json.status, "uncertain_outcome");
    assert.equal(uncertain.json.retried, false);
    assert.equal(methods.filter((method) => method === "POST").length, 2);
  });

  it("rejects a concurrent create lock and isolates merchants", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "LOCK", extras: { sku: "LOCK-1", name: "Slash Product" } });
    await mapCollection();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), securityStock: 1 },
    });
    await GiniSyncOneCreateLock.create({
      merchantId: "6249",
      sku: "LOCK-1",
      previewId: preview.json.previewId,
      status: "creating",
      expiresAt: new Date(Date.now() + 60000),
    });
    const locked = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(locked.status, 409);
    assert.equal(locked.json.code, "concurrent_create");
    await GiniConnection.updateOne({ singletonKey: "default" }, { merchantId: "9999" });
    const isolated = await call("GET", "/api/admin/platforms/gini/sync-one/attempts");
    assert.equal(isolated.json.attempts.length, 0);
  });

  it("blocks genuine variants, invalid images, and applies a matching commission and brand", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "MAPSEED", extras: { sku: "MAPSEED-1" } });
    await mapCollection();
    const variantProduct = await createProduct({
      ibsherId: "VAR",
      extras: {
        sku: "VAR-1",
        variants: [
          {
            _id: "var-black",
            color: { en: "Black" },
            images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
            sizes: [{ _id: "size-black", size: "small", stockQuantity: 4 }],
          },
          {
            _id: "var-white",
            color: { en: "White" },
            images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
            sizes: [{ _id: "size-white", size: "small", stockQuantity: 2 }],
          },
        ],
      },
    });
    const variantPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(variantProduct._id), securityStock: 1 },
    });
    assert.equal(variantPreview.json.blocked, true);
    assert.equal(variantPreview.json.checks.some((row) => row.id === "simple_product" && !row.ok), true);

    imageBytes = Buffer.from("not-an-image");
    const badImage = await createProduct({ ibsherId: "BADIMG", extras: { sku: "BADIMG-1" } });
    const imagePreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(badImage._id), securityStock: 1 },
    });
    assert.equal(imagePreview.json.blocked, true);
    assert.equal(imagePreview.json.checks.some((row) => row.id === "images" && !row.ok), true);
    imageBytes = PNG;

    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 10, isActive: true });
    brands = [{ id: 77, name: "Philips", is_active: 1 }];
    const priced = await createProduct({ ibsherId: "PRICE", extras: { sku: "PRICE-1", name: "Priced Product", brand: "Philips" } });
    const pricedPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(priced._id), securityStock: 1 },
    });
    assert.equal(pricedPreview.json.status, "ready_for_confirmation", pricedPreview.raw);
    assert.equal(pricedPreview.json.pricing.commissionPercentage, 10);
    assert.equal(pricedPreview.json.pricing.noRuleApplies, false);
    assert.equal(pricedPreview.json.payload.price % 250, 0);
    assert.equal(pricedPreview.json.payload.product_brand_id, "77");
    assert.equal(pricedPreview.json.requiresBrandReview, false);
    assert.equal(methods.includes("POST"), false);
  });
});
