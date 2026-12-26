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
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { GiniRemoteCatalogProduct } from "./models/GiniRemoteCatalogProduct.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { resetGiniSyncOneVariantUpdateLocks } from "./services/giniSyncOneUpdateVariants.js";
import { persistVerifiedSyncOneUpdate } from "./services/giniVerifiedPersistence.js";
import { loadPreviewContext, evaluateLocalReadiness, verifyRemoteIdentity } from "./services/giniFullSyncReadiness.js";
import { resolveGiniCredentials } from "./services/giniConnection.js";
import { classifyLocalChange, outboundFingerprint } from "./utils/giniChangeDetection.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";
import { colorKeyFromColor } from "./utils/giniVariantPlan.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase13e1-secret";

const CLIENT_ID = "gini-phase13e1-client-id";
const CLIENT_SECRET = "gini-phase13e1-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const methods = [];
let remoteProducts = [];
let remoteParent = null;
let remoteVariants = [];
let patchImpl = null;
let timeoutOnce = false;
let applyTimeoutWrite = false;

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
  return { status: response.status, json, raw: JSON.stringify(json) };
}

function mockResponse(status, body = {}, extraHeaders = {}) {
  const text = JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return extraHeaders["content-type"] || "application/json";
        return extraHeaders[key] || extraHeaders[name] || null;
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

function parentState() {
  if (!remoteParent) return null;
  return {
    ...remoteParent,
    price: remoteVariants.length ? Math.min(...remoteVariants.map((row) => Number(row.price))) : remoteParent.price,
    quantity: remoteVariants.length
      ? remoteVariants.reduce((sum, row) => sum + Number(row.quantity), 0)
      : remoteParent.quantity,
    variants: remoteVariants,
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
      const simple = remoteProducts.filter((row) => !sku || row.sku === sku);
      const variantParent = parentState();
      const data = variantParent && (!sku || variantParent.sku === sku) ? [variantParent] : simple;
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variantList = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variantList) {
      return mockResponse(200, { data: remoteVariants, meta: { current_page: 1, last_page: 1, total: remoteVariants.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const key = decodeURIComponent(detail[1]);
      const simple = remoteProducts.find((row) => String(row.id) === key || row.sku === key);
      if (simple) return mockResponse(200, { data: simple });
      if (remoteParent && String(remoteParent.id) === key) return mockResponse(200, { data: parentState() });
      return mockResponse(404, { message: "Product not found." });
    }
    const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
    if (method === "PATCH" && stock) {
      const key = decodeURIComponent(stock[1]);
      const body = options?.body ? JSON.parse(options.body) : {};
      if (timeoutOnce) {
        timeoutOnce = false;
        if (applyTimeoutWrite) {
          const simple = remoteProducts.find((row) => String(row.id) === key || row.sku === key);
          if (simple) {
            if (body.price != null) simple.price = body.price;
            if (body.quantity != null) simple.quantity = body.quantity;
          }
        }
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      const simple = remoteProducts.find((row) => String(row.id) === key || row.sku === key);
      if (simple) {
        if (typeof patchImpl === "function") return patchImpl(simple, body);
        if (body.price != null) simple.price = body.price;
        if (body.quantity != null) simple.quantity = body.quantity;
        return mockResponse(200, { data: { ...simple, variants: undefined } });
      }
      const variant = remoteVariants.find((row) => String(row.id) === String(body.variant_id));
      if (!variant) return mockResponse(404, { message: "Variant not found." });
      if (body.price != null) variant.price = body.price;
      if (body.quantity != null) variant.quantity = body.quantity;
      return mockResponse(200, { data: parentState() });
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

function variant({ id, color, sizes }) {
  return {
    _id: id,
    color,
    images: [{ url: "/uploads/products/sample.webp", isMain: true }],
    sizes: sizes || [{ _id: `${id}-size`, size: "small", stockQuantity: 4 }],
  };
}

async function createSimpleProduct(sku = "SYNC-1") {
  return Product.create({
    ibsherId: sku,
    itemCode: sku,
    name: { en: sku },
    description: { en: "Local description" },
    price: 100000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: [variant({ id: `${sku}-var`, color: { en: "Black" } })],
  });
}

async function readySimple(sku = "SYNC-1", remoteId = 142) {
  const product = await createSimpleProduct(sku);
  remoteProducts = [
    {
      id: remoteId,
      name: "Wireless Headphones",
      sku,
      description: "Remote description",
      price: 45000,
      quantity: 8,
      security_stock: 2,
      is_visible: 1,
      category_id: 3,
      subcategory_id: 12,
      variants: [],
    },
  ];
  await refreshGiniCategories();
  await saveGiniCollectionMapping({
    collectionId: "col-1",
    giniCategoryId: "3",
    giniSubcategoryId: "12",
  });
  return product;
}

async function confirmSimple(previewId) {
  return call("POST", "/api/admin/platforms/gini/sync-one/confirm", {
    body: {
      previewId,
      confirm: true,
      acknowledgeNoCreate: true,
      acknowledgeVisibilityUnchanged: true,
      acknowledgeNoCommissionRule: true,
    },
  });
}

async function createColorProduct() {
  return Product.create({
    ibsherId: "jr-pbf27",
    itemCode: "JR-PBF27",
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
        sizes: [{ _id: "size-blue", size: "small", stockQuantity: 10 }],
      },
      {
        _id: "var-black",
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
        sizes: [{ _id: "size-black", size: "small", stockQuantity: 10 }],
      },
    ],
  });
}

async function mapVariantReady(product) {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
  await GiniAttributeSnapshot.findOneAndUpdate(
    { merchantId: "6249" },
    {
      merchantId: "6249",
      attributes: [{ id: "3696", name: "Color", type: "color", values: ["Blue", "Black"] }],
      colorAttributeId: "3696",
    },
    { upsert: true }
  );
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
  await GiniVariantSku.create([
    {
      merchantId: "6249",
      platform: "gini",
      productId: String(product._id),
      variantId: "var-blue",
      sizeId: "size-blue",
      candidateSku: "JR-PBF27-BLUE",
      approvedSku: "JR-PBF27-BLUE",
      status: "approved",
    },
    {
      merchantId: "6249",
      platform: "gini",
      productId: String(product._id),
      variantId: "var-black",
      sizeId: "size-black",
      candidateSku: "JR-PBF27-BLACK",
      approvedSku: "JR-PBF27-BLACK",
      status: "approved",
    },
  ]);
  remoteParent = {
    id: 698813,
    sku: product.itemCode,
    name: "Power Bank",
    price: 25000,
    quantity: 8,
    security_stock: 1,
    category_id: 3,
    subcategory_id: 12,
    is_visible: 0,
    description: "Remote description",
    image: "https://cdn.example/cover.webp",
    images: ["https://cdn.example/cover.webp"],
  };
  remoteVariants = [
    {
      id: 180795,
      product_id: 698813,
      sku: "JR-PBF27-BLUE",
      price: 25000,
      quantity: 3,
      image: "https://cdn.example/blue.webp",
      attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
    },
    {
      id: 180796,
      product_id: 698813,
      sku: "JR-PBF27-BLACK",
      price: 25000,
      quantity: 5,
      image: "https://cdn.example/black.webp",
      attributes: [{ name: "Color", value: "Black", product_attribute_id: 3696 }],
    },
  ];
  await GiniProductIdentity.create({
    merchantId: "6249",
    brownstoreProductId: String(product._id),
    giniProductId: "698813",
    sku: product.itemCode,
    variants: [
      {
        brownstoreVariantId: "var-blue",
        brownstoreSizeId: "size-blue",
        giniVariantId: "180795",
        sku: "JR-PBF27-BLUE",
        colorKey: colorKeyFromColor({ en: "Blue" }),
        mappedColor: "Blue",
      },
      {
        brownstoreVariantId: "var-black",
        brownstoreSizeId: "size-black",
        giniVariantId: "180796",
        sku: "JR-PBF27-BLACK",
        colorKey: colorKeyFromColor({ en: "Black" }),
        mappedColor: "Black",
      },
    ],
  });
}

describe("Phase 13E.1 verified Sync One persistence", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase13e1"));
    const user = await User.create({
      email: "gini-phase13e1@brownstore.test",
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
    setGiniImageIntegrityFetch(null);
    setGiniRetrySleep(null);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    methods.length = 0;
    remoteProducts = [];
    remoteParent = null;
    remoteVariants = [];
    patchImpl = null;
    timeoutOnce = false;
    applyTimeoutWrite = false;
    resetGiniSyncOneLocks();
    resetGiniSyncOneVariantUpdateLocks();
    setGiniRetrySleep(async () => {});
    setGiniFetch(null);
    setGiniImageFetch(async () => mockResponse(404));
    setGiniImageIntegrityFetch(async () => mockResponse(200, {}, { "content-type": "image/png" }));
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
      GiniProductIdentity.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
      GiniRemoteCatalogProduct.deleteMany({}),
      GiniFullSyncPreviewResult.deleteMany({}),
      GiniFullSyncConfig.deleteMany({}),
    ]);
    await Partner.create([{ slug: "gini", name: "Gini", isActive: true }]);
  });

  it("persists identity and a verified snapshot after a successful simple update", async () => {
    await connectMerchant();
    const product = await readySimple();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const confirmed = await confirmSimple(preview.json.previewId);
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.json.status, "verified_success");
    assert.equal(confirmed.json.persisted, true);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    const snapshot = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.giniProductId, "142");
    assert.equal(identity.sku, "SYNC-1");
    assert.equal(snapshot.status, "verified");
    assert.equal(snapshot.giniProductId, "142");
    assert.equal(snapshot.lastAttemptId, confirmed.json.attempt.id);
    assert.equal(snapshot.proposedPrice, preview.json.payload.price);
    assert.equal(snapshot.proposedStock, 4);
  });

  it("persists identity and a verified snapshot after a successful variant update", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapVariantReady(product);
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "update_variants" },
    });
    assert.equal(preview.json.status, "ready_for_confirmation", preview.raw);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: {
        previewId: preview.json.previewId,
        confirm: true,
        acknowledgeNoCreate: true,
        acknowledgeVisibilityUnchanged: true,
        acknowledgePreserveVariants: true,
        acknowledgeNoCommissionRule: true,
      },
    });
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.json.status, "verified_success");
    assert.equal(confirmed.json.persisted, true);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    const snapshot = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.giniProductId, "698813");
    assert.equal(identity.variants.length, 2);
    assert.equal(snapshot.status, "verified");
    assert.equal(snapshot.lastAction, "update_variants");
    assert.equal(snapshot.lastAttemptId, confirmed.json.attempt.id);
  });

  it("does not persist a verified baseline for failed or uncertain updates", async () => {
    await connectMerchant();
    const product = await readySimple();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    patchImpl = async (found) => {
      found.price = 1;
      found.quantity = 1;
      return mockResponse(200, { data: { ...found } });
    };
    const failed = await confirmSimple(preview.json.previewId);
    assert.notEqual(failed.json.status, "verified_success");
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({ status: "verified" }), 0);

    patchImpl = null;
    remoteProducts[0].price = 45000;
    remoteProducts[0].quantity = 8;
    const retryPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    timeoutOnce = true;
    applyTimeoutWrite = false;
    const uncertain = await confirmSimple(retryPreview.json.previewId);
    assert.equal(uncertain.json.status, "uncertain_outcome");
    assert.equal(await GiniProductIdentity.countDocuments({}), 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({ status: "verified" }), 0);
  });

  it("persists after timeout only when live read-back confirms the approved values", async () => {
    await connectMerchant();
    const product = await readySimple();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    timeoutOnce = true;
    applyTimeoutWrite = true;
    const confirmed = await confirmSimple(preview.json.previewId);
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(confirmed.json.persisted, true);
    assert.equal(await GiniSyncSnapshot.countDocuments({ brownstoreProductId: String(product._id), status: "verified" }), 1);
  });

  it("never transfers an identity owned by another product or SKU", async () => {
    await connectMerchant();
    const product = await readySimple();
    const other = await createSimpleProduct("OTHER-1");
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(other._id),
      giniProductId: "142",
      sku: "OTHER-1",
    });
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const confirmed = await confirmSimple(preview.json.previewId);
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(confirmed.json.persisted, false);
    assert.equal(confirmed.json.persistence.reason, "identity_owned_by_remote");
    const owner = await GiniProductIdentity.findOne({ giniProductId: "142" }).lean();
    assert.equal(owner.brownstoreProductId, String(other._id));
    assert.equal(await GiniProductIdentity.countDocuments({ brownstoreProductId: String(product._id) }), 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({ brownstoreProductId: String(product._id), status: "verified" }), 0);

    await GiniProductIdentity.deleteMany({});
    await GiniSyncSnapshot.deleteMany({});
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(other._id),
      giniProductId: "999",
      sku: "SYNC-1",
    });
    const skuPersist = await persistVerifiedSyncOneUpdate({
      merchantId: "6249",
      productId: String(product._id),
      remoteGiniId: "142",
      sku: "SYNC-1",
      attemptId: confirmed.json.attempt.id,
      action: "update_existing",
    });
    assert.equal(skuPersist.persisted, false);
    assert.equal(skuPersist.reason, "duplicate_sku_identity");
    assert.equal((await GiniProductIdentity.findOne({ sku: "SYNC-1" }).lean()).brownstoreProductId, String(other._id));
    assert.equal(await GiniProductIdentity.countDocuments({ brownstoreProductId: String(product._id) }), 0);
    assert.equal(await GiniSyncSnapshot.countDocuments({ status: "verified" }), 0);
  });

  it("keeps snapshot persistence idempotent for the same verified attempt", async () => {
    await connectMerchant();
    const product = await readySimple();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const confirmed = await confirmSimple(preview.json.previewId);
    const first = await persistVerifiedSyncOneUpdate({
      merchantId: "6249",
      productId: String(product._id),
      remoteGiniId: "142",
      sku: "SYNC-1",
      attemptId: confirmed.json.attempt.id,
      action: "update_existing",
    });
    const second = await persistVerifiedSyncOneUpdate({
      merchantId: "6249",
      productId: String(product._id),
      remoteGiniId: "142",
      sku: "SYNC-1",
      attemptId: confirmed.json.attempt.id,
      action: "update_existing",
    });
    assert.equal(first.persisted, true);
    assert.equal(second.persisted, true);
    assert.equal(await GiniSyncSnapshot.countDocuments({ brownstoreProductId: String(product._id) }), 1);
    assert.equal(await GiniProductIdentity.countDocuments({ brownstoreProductId: String(product._id) }), 1);
  });

  it("reports persistence failure without repeating the remote write", async () => {
    await connectMerchant();
    const product = await readySimple();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const original = GiniSyncSnapshot.findOneAndUpdate.bind(GiniSyncSnapshot);
    GiniSyncSnapshot.findOneAndUpdate = async () => {
      throw new Error("snapshot write failed");
    };
    try {
      const confirmed = await confirmSimple(preview.json.previewId);
      assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
      assert.equal(confirmed.json.verified, true);
      assert.equal(confirmed.json.persisted, false);
      assert.equal(confirmed.json.persistence.reason, "persistence_failed");
      assert.equal(methods.filter((method) => method === "PATCH").length, 1);
      const duplicate = await confirmSimple(preview.json.previewId);
      assert.equal(duplicate.status, 409);
      assert.equal(methods.filter((method) => method === "PATCH").length, 1);
    } finally {
      GiniSyncSnapshot.findOneAndUpdate = original;
    }
  });

  it("preserves historical catalog, preview, and campaign evidence", async () => {
    await connectMerchant();
    const product = await readySimple();
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: "audit-hist",
      sku: "SYNC-1",
      giniProductId: "142",
      brownstoreProductId: String(product._id),
      matchStatus: "matched",
      price: 45000,
      quantity: 8,
    });
    await GiniRemoteCatalogProduct.create({
      merchantId: "6249",
      snapshotId: "snap-hist",
      previewJobId: "preview-hist",
      giniProductId: "142",
      sku: "SYNC-1",
      price: 45000,
      quantity: 8,
    });
    await GiniFullSyncPreviewResult.create({
      merchantId: "6249",
      jobId: "preview-hist",
      brownstoreProductId: String(product._id),
      sku: "SYNC-1",
      proposedAction: "READY_TO_UPDATE_SIMPLE",
      remotePrice: 45000,
      remoteStock: 8,
      proposedPrice: 100000,
      proposedStock: 4,
    });
    await GiniFullSyncConfig.create({
      merchantId: "6249",
      maxParentProducts: 10,
      concurrency: 1,
      revision: 3,
    });
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const confirmed = await confirmSimple(preview.json.previewId);
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    const audit = await GiniCatalogAuditProduct.findOne({ sku: "SYNC-1" }).lean();
    const catalog = await GiniRemoteCatalogProduct.findOne({ sku: "SYNC-1" }).lean();
    const row = await GiniFullSyncPreviewResult.findOne({ sku: "SYNC-1" }).lean();
    const config = await GiniFullSyncConfig.findOne({ merchantId: "6249" }).lean();
    assert.equal(audit.price, 45000);
    assert.equal(audit.quantity, 8);
    assert.equal(catalog.price, 45000);
    assert.equal(catalog.quantity, 8);
    assert.equal(row.proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(row.remotePrice, 45000);
    assert.equal(row.remoteStock, 8);
    assert.equal(config.maxParentProducts, 10);
    assert.equal(config.concurrency, 1);
    assert.equal(config.revision, 3);
  });

  it("lets later Changed Sync classification skip a write when remote values already match", async () => {
    await connectMerchant();
    const product = await readySimple();
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id) },
    });
    const confirmed = await confirmSimple(preview.json.previewId);
    assert.equal(confirmed.json.persisted, true);
    const stored = await Product.findById(product._id).lean();
    const context = await loadPreviewContext("6249", { liveDuplicateGroups: true });
    const local = evaluateLocalReadiness(stored, context);
    const snapshot = await GiniSyncSnapshot.findOne({ brownstoreProductId: String(product._id) }).lean();
    const classification = classifyLocalChange({
      result: local,
      snapshot,
      fingerprint: outboundFingerprint(local, context),
      identity: local.identity,
      audit: local.audit,
    });
    assert.equal(classification.changeType, "locally_unchanged");
    assert.equal(classification.skipRemote, true);
    const credentials = await resolveGiniCredentials();
    const remote = await verifyRemoteIdentity({ result: local, credentials, context });
    assert.equal(remote.proposedAction, "UP_TO_DATE");
    assert.equal(methods.filter((method) => method === "PATCH").length, 1);
  });
});
