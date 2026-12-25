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
import { GiniColorMapping } from "./models/GiniColorMapping.js";
import { GiniAttributeSnapshot } from "./models/GiniAttributeSnapshot.js";
import { GiniVariantSku } from "./models/GiniVariantSku.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniSyncOneCreateLock } from "./models/GiniSyncOneCreateLock.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { canonicalMultipartBody, setGiniFetch, sha256Hex } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { colorKeyFromColor } from "./utils/giniVariantPlan.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-sync-variants-test-secret";

const CLIENT_ID = "gini-variant-create-client-id-9f3c";
const CLIENT_SECRET = "gini-variant-create-client-secret-not-for-browser-aa11";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const BLUE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02]);
const BLACK_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x03]);

let memory;
let server;
let token;
const methods = [];
const writes = [];
let remoteProducts = [];
let remoteVariants = [];
let createMode = "success";
let variantMode = "success";
let lookupMode = "success";
let lastVariantForm = null;
let parentCreates = 0;
let unrelatedWrites = 0;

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
      return PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
    },
  };
}

function createdParent(payload) {
  return {
    id: 9101,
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
    if (method !== "GET") writes.push({ method, path: parsed.pathname });
    if (parsed.pathname.endsWith("/ping")) {
      return mockResponse(200, { data: { ok: true, merchant: { id: 6249, business_name: "Brown Store" }, signature: { version: 2 } } });
    }
    if (parsed.pathname.endsWith("/profile")) return mockResponse(200, { data: { id: 6249, business_name: "Brown Store" } });
    if (parsed.pathname.endsWith("/categories")) {
      return mockResponse(200, {
        data: [{ id: 3, name: "Electronics", slug: "electronics", is_active: 1, subcategories: [{ id: 12, name: "Audio", slug: "audio", is_active: 1 }] }],
      });
    }
    if (parsed.pathname.endsWith("/attributes")) {
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] }]);
    }
    if (/\/attributes\/[^/]+$/.test(parsed.pathname)) {
      return mockResponse(200, { data: { id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] } });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (lookupMode === "failed") return mockResponse(500, { message: "upstream failed" });
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variantList = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variantList) {
      return mockResponse(200, { data: remoteVariants, meta: { current_page: 1, last_page: 1, total: remoteVariants.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: remoteVariants } });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      parentCreates += 1;
      if (createMode === "timeout") {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      if (createMode === "timeout_created") {
        const form = options.body;
        const created = createdParent({
          name: form?.get?.("name") || "Power Bank",
          description: form?.get?.("description") || "Local description",
          sku: form?.get?.("sku") || "JR-PBF27",
          price: form?.get?.("price") || 30000,
          quantity: form?.get?.("quantity") || 0,
          security_stock: form?.get?.("security_stock") || 1,
          category_id: form?.get?.("category_id") || 3,
          subcategory_id: form?.get?.("subcategory_id") || 12,
        });
        remoteProducts = [created];
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      const form = options.body;
      const created = createdParent({
        name: form?.get?.("name") || "Power Bank",
        description: form?.get?.("description") || "Local description",
        sku: form?.get?.("sku") || "JR-PBF27",
        price: form?.get?.("price") || 30000,
        quantity: form?.get?.("quantity") || 0,
        security_stock: form?.get?.("security_stock") || 1,
        category_id: form?.get?.("category_id") || 3,
        subcategory_id: form?.get?.("subcategory_id") || 12,
      });
      remoteProducts = [created];
      return mockResponse(201, { data: created });
    }
    if (method === "POST" && variantList) {
      lastVariantForm = options.body;
      if (String(variantList[1]) !== "9101") unrelatedWrites += 1;
      if (variantMode === "timeout") {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      if (variantMode === "fail") return mockResponse(422, { message: "Variant image is required." });
      const variants = [0, 1].map((index) => ({
        id: 501 + index,
        product_id: 9101,
        image: `https://cdn.example/variant-${index}.jpg`,
        sku: options.body?.get?.(`variants[${index}][sku]`),
        price: Number(options.body?.get?.(`variants[${index}][price]`)),
        quantity: Number(options.body?.get?.(`variants[${index}][quantity]`)),
        attributes: [
          {
            product_attribute_id: Number(options.body?.get?.(`variants[${index}][attributes][0][attribute_id]`)),
            value: options.body?.get?.(`variants[${index}][attributes][0][value]`),
            name: "Color",
          },
        ],
      }));
      remoteVariants = variantMode === "bad_readback" ? variants.map((row) => ({ ...row, price: 1 })) : variants;
      if (remoteProducts[0]) {
        remoteProducts[0] = {
          ...remoteProducts[0],
          price: Math.min(...remoteVariants.map((row) => Number(row.price))),
          quantity: remoteVariants.reduce((sum, row) => sum + Number(row.quantity), 0),
          is_visible: variantMode === "published" ? 1 : 0,
          variants: remoteVariants,
        };
      }
      return mockResponse(200, { data: { created: 2, updated: 0, variants: remoteVariants } });
    }
    if (method !== "GET") {
      unrelatedWrites += 1;
      return mockResponse(500, { error: "unexpected write" });
    }
    return mockResponse(404, { error: "not found" });
  });
  setGiniImageFetch(async (url) => {
    const bytes = String(url).includes("black") ? BLACK_PNG : String(url).includes("blue") ? BLUE_PNG : PNG;
    return {
      status: 200,
      headers: {
        get(name) {
          return String(name || "").toLowerCase() === "content-type" ? "image/png" : null;
        },
      },
      async text() {
        return "";
      },
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    };
  });
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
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
        images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
        sizes: [{ _id: "size-blue", size: "small", stockQuantity: extras.blueStock ?? 10 }],
      },
      {
        _id: "var-black",
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
        sizes: [{ _id: "size-black", size: "small", stockQuantity: extras.blackStock ?? 10 }],
      },
    ],
  });
}

async function mapReady(product, { colors = true, skus = true, collection = true } = {}) {
  await refreshGiniCategories();
  if (collection) await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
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
        approvedSku: "JR-PBF27-var-blue-size-blue",
        status: "approved",
      },
      {
        merchantId: "6249",
        platform: "gini",
        productId: String(product._id),
        variantId: "var-black",
        sizeId: "size-black",
        candidateSku: "JR-PBF27-var-black-size-black",
        approvedSku: "JR-PBF27-var-black-size-black",
        status: "approved",
      },
    ]);
  }
}

function approvals(previewId, extra = {}) {
  return {
    previewId,
    confirm: true,
    acknowledgeCreateOneParent: true,
    acknowledgeReviewedVariants: true,
    acknowledgeVariantPayload: true,
    acknowledgeHidden: true,
    acknowledgeNoUpdateOrDelete: true,
    acknowledgeNoCommissionRule: true,
    acknowledgeBrandOmitted: true,
    acknowledgeSecurityStock: true,
    ...extra,
  };
}

async function previewReady(product) {
  return call("POST", "/api/admin/platforms/gini/sync-one/preview", {
    body: { productId: String(product._id), mode: "create_variants", securityStock: 1 },
  });
}

describe("Gini create one color-only variant product", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-create-variants"));
    const user = await User.create({
      email: "gini-variant-create@brownstore.test",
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
    writes.length = 0;
    remoteProducts = [];
    remoteVariants = [];
    createMode = "success";
    variantMode = "success";
    lookupMode = "success";
    lastVariantForm = null;
    parentCreates = 0;
    unrelatedWrites = 0;
    resetGiniSyncOneLocks();
    setGiniFetch(null);
    setGiniImageFetch(null);
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniColorMapping.deleteMany({}),
      GiniAttributeSnapshot.deleteMany({}),
      GiniVariantSku.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniSyncOneCreateLock.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
    ]);
    await Partner.create([{ slug: "gini", name: "Gini", isActive: true }]);
  });

  it("signs multipart variant fields with method override and per-file hashes", () => {
    const body = canonicalMultipartBody(
      [
        ["_method", "PUT"],
        ["variants[0][sku]", "JR-PBF27-var-blue-size-blue"],
        ["variants[0][price]", "30000"],
        ["variants[0][quantity]", "10"],
        ["variants[0][attributes][0][attribute_id]", "3696"],
        ["variants[0][attributes][0][value]", "Blue"],
      ],
      [{ field: "variants[0][image]", bytes: BLUE_PNG }]
    );
    assert.match(body, /_method=PUT/);
    assert.match(body, new RegExp(`variants%5B0%5D%5Bimage%5D=${sha256Hex(BLUE_PNG)}`));
  });

  it("creates one Hidden parent and two color variants with individual images, prices, and stock", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const preview = await previewReady(product);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.operation, "create_variants");
    assert.equal(preview.json.blocked, false);
    assert.equal(preview.json.sizeMappingRequired, false);
    assert.equal(preview.json.payload.parent.quantity, 0);
    assert.equal(preview.json.totalStock, 20);
    assert.equal(preview.json.variants[0].stock, 10);
    assert.equal(preview.json.variants[1].stock, 10);
    assert.notEqual(preview.json.variants[0].image, preview.json.variants[1].image);
    assert.equal(preview.json.payload.variants.methodOverride, "PUT");
    assert.equal(preview.json.confirmation.merchantName, "Brown Store");
    assert.equal(preview.json.confirmation.merchantId, "6249");
    assert.equal(preview.json.confirmation.sku, "JR-PBF27");
    assert.equal(preview.json.confirmation.variantCount, 2);
    assert.equal(preview.json.confirmation.totalStock, 20);
    assert.equal(preview.json.confirmation.variantMinPrice, 30000);
    assert.equal(preview.json.confirmation.variantMaxPrice, 30000);
    assert.equal(preview.json.confirmation.hidden, true);
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirm.status, 200);
    assert.equal(confirm.json.status, "verified_success");
    assert.equal(confirm.json.verified, true);
    assert.equal(confirm.json.operation, "create_variants");
    assert.equal(confirm.json.remoteProductId, "9101");
    assert.equal(confirm.json.variantCount, 2);
    assert.equal(confirm.json.verificationStatus, "verified");
    assert.equal(parentCreates, 1);
    assert.equal(unrelatedWrites, 0);
    assert.equal(remoteProducts[0].is_visible, 0);
    assert.equal(remoteProducts[0].quantity, 20);
    assert.equal(remoteVariants.length, 2);
    assert.equal(lastVariantForm.get("_method"), "PUT");
    assert.equal(lastVariantForm.get("variants[0][quantity]"), "10");
    assert.equal(lastVariantForm.get("variants[1][quantity]"), "10");
    assert.ok(lastVariantForm.get("variants[0][image]"));
    assert.ok(lastVariantForm.get("variants[1][image]"));
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.giniProductId, "9101");
    assert.equal(identity.variants.length, 2);
    assert.equal(identity.variants[0].brownstoreVariantId, "var-blue");
    assert.equal(identity.variants[0].giniVariantId, "501");
    assert.equal(identity.variants[1].brownstoreVariantId, "var-black");
    assert.equal(identity.variants[1].giniVariantId, "502");
    const consumed = await GiniSyncOnePreview.findById(preview.json.previewId).lean();
    assert.ok(consumed.consumedAt);
    assert.equal(consumed.status, "verified_success");
    const locks = await GiniSyncOneCreateLock.find({ merchantId: "6249", sku: "JR-PBF27" }).lean();
    assert.equal(locks.length, 0);
    const remote = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(remote.json.remoteIdentity.operatingMode, "update_variants");
    assert.equal(remote.json.remoteIdentity.verified, true);
    assert.equal(remote.json.remoteIdentity.remoteProductId, "9101");
    const again = await previewReady(product);
    assert.equal(again.json.blocked, true);
    assert.ok(again.json.checks.some((check) => check.reason === "already_created" || check.id === "parent_sku_absent"));
    assert.equal(parentCreates, 1);
    const previewAttempt = await GiniSyncOneAttempt.findOne({
      previewId: preview.json.previewId,
      requestStatus: "ready_for_confirmation",
    }).lean();
    assert.ok(previewAttempt);
    const history = await call("GET", "/api/admin/platforms/gini/sync-one/attempts");
    const displayed = history.json.attempts.find((row) => row.id === String(previewAttempt._id));
    assert.equal(displayed.persistedStatus, "ready_for_confirmation");
    assert.equal(displayed.displayStatus, "completed");
    assert.equal(displayed.consumed, true);
    assert.equal(displayed.confirmable, false);
    assert.equal(displayed.remoteProductId, "9101");
  });

  it("blocks missing collection, color, and SKU approval without writing", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product, { colors: false, skus: false, collection: false });
    const preview = await previewReady(product);
    assert.equal(preview.json.blocked, true);
    assert.ok(preview.json.checks.some((check) => check.reason === "unmapped_collection"));
    assert.ok(preview.json.checks.some((check) => check.reason === "unmapped_color" || check.id === "color_mapping"));
    assert.ok(preview.json.checks.some((check) => check.reason === "variant_sku_not_approved"));
    assert.equal(writes.length, 0);
  });

  it("blocks stale color mapping and duplicate approved SKUs", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await GiniColorMapping.updateOne({ colorKey: colorKeyFromColor({ en: "Blue" }) }, { $set: { status: "stale" } });
    const stale = await previewReady(product);
    assert.equal(stale.json.blocked, true);
    assert.ok(stale.json.checks.some((check) => check.reason === "stale_color_mapping" || check.id === "color_mapping"));
    await GiniColorMapping.updateOne({ colorKey: colorKeyFromColor({ en: "Blue" }) }, { $set: { status: "active" } });
    await Product.create({
      ibsherId: "other-parent",
      itemCode: "JR-PBF27-var-blue-size-blue",
      name: { en: "Other" },
      description: { en: "Other" },
      price: 1000,
      isActive: true,
      variants: [
        {
          _id: "other-var",
          color: { en: "Black" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
          sizes: [{ _id: "other-size", size: "small", stockQuantity: 1 }],
        },
      ],
    });
    const duplicate = await previewReady(product);
    assert.equal(duplicate.json.blocked, true);
    assert.ok(duplicate.json.checks.some((check) => check.id === "local_sku_conflicts" && !check.ok));
  });

  it("treats a failed SKU lookup as a blocker rather than absence", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    lookupMode = "failed";
    const preview = await previewReady(product);
    assert.equal(preview.json.blocked, true);
    assert.ok(preview.json.remoteIdentity.lookupFailed);
    assert.equal(writes.length, 0);
  });

  it("rejects a second confirmation of the same preview", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const preview = await previewReady(product);
    const first = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(first.json.status, "verified_success");
    const second = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(second.status, 409);
    assert.equal(parentCreates, 1);
  });

  it("rejects a concurrent create for the same SKU", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const preview = await previewReady(product);
    await GiniSyncOneCreateLock.create({
      merchantId: "6249",
      sku: "JR-PBF27",
      previewId: preview.json.previewId,
      status: "creating",
      expiresAt: new Date(Date.now() + 60000),
    });
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirm.status, 409);
    assert.equal(parentCreates, 0);
  });

  it("reconciles a parent create timeout without creating a second parent", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const preview = await previewReady(product);
    createMode = "timeout_created";
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirm.json.status, "parent_verified");
    assert.equal(confirm.json.resumeRequired, true);
    assert.equal(parentCreates, 1);
    assert.equal(remoteVariants.length, 0);
    createMode = "success";
    const resume = await call("POST", "/api/admin/platforms/gini/sync-one/resume-create-variants", {
      body: { attemptId: confirm.json.attempt.id, confirm: true, acknowledgeResumeSameParent: true },
    });
    assert.equal(resume.json.status, "verified_success");
    assert.equal(parentCreates, 1);
    assert.equal(remoteVariants.length, 2);
  });

  it("reconciles a variant create timeout and preserves the Hidden parent", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const preview = await previewReady(product);
    variantMode = "timeout";
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirm.json.status, "reconciliation_required");
    assert.equal(confirm.json.verified, false);
    assert.equal(confirm.json.operation, "create_variants");
    assert.equal(remoteProducts[0].is_visible, 0);
    assert.equal(parentCreates, 1);
    variantMode = "success";
    const resume = await call("POST", "/api/admin/platforms/gini/sync-one/resume-create-variants", {
      body: { attemptId: confirm.json.attempt.id, confirm: true, acknowledgeResumeSameParent: true },
    });
    assert.equal(resume.json.status, "verified_success");
    assert.equal(parentCreates, 1);
  });

  it("preserves the Hidden parent when variant creation fails", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const preview = await previewReady(product);
    variantMode = "fail";
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirm.json.status, "partial_failure");
    assert.equal(confirm.json.verified, false);
    assert.equal(confirm.json.operation, "create_variants");
    assert.notEqual(confirm.json.status, "verified_success");
    assert.equal(remoteProducts[0].sku, "JR-PBF27");
    assert.equal(remoteProducts[0].is_visible, 0);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.giniProductId, "9101");
  });

  it("does not mark success when read-back variant prices are wrong", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const preview = await previewReady(product);
    variantMode = "bad_readback";
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.notEqual(confirm.json.status, "verified_success");
    assert.equal(confirm.json.verified, false);
  });

  it("keeps simple product create validation blocked for genuine variants", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    const simple = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(product._id), mode: "simple" },
    });
    assert.equal(simple.json.blocked, true);
    assert.ok(simple.json.checks.some((check) => check.reason === "genuine_variants"));
  });
});
