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
import { GiniVendorMapping } from "./models/GiniVendorMapping.js";
import { GiniDuplicateSkuGroup } from "./models/GiniDuplicateSkuGroup.js";
import { GiniSkuGroupIndex } from "./models/GiniSkuGroupIndex.js";
import { GiniColorMapping } from "./models/GiniColorMapping.js";
import { GiniSizeMapping } from "./models/GiniSizeMapping.js";
import { planProductVariants } from "./utils/giniVariantPlan.js";
import { GiniVariantSku } from "./models/GiniVariantSku.js";
import { GiniAttributeSnapshot } from "./models/GiniAttributeSnapshot.js";
import { GiniCatalogAuditJob } from "./models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { GiniFullSyncJob } from "./models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "./models/GiniFullSyncItem.js";
import { GiniFullSyncConfirmation } from "./models/GiniFullSyncConfirmation.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniFullSyncWorkerLock } from "./models/GiniFullSyncWorkerLock.js";
import { GiniProductWriteLock } from "./models/GiniProductWriteLock.js";
import { GiniBackupEvidence } from "./models/GiniBackupEvidence.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniSyncOneCreateLock } from "./models/GiniSyncOneCreateLock.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { setGiniFullSyncSleep, waitForGiniFullSyncWorker } from "./services/giniFullSync.js";
import { waitForGiniFullSyncPreviewWorker } from "./services/giniFullSyncPreview.js";
import { setGiniChangedPreviewSleep, waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { saveGiniVendorMapping } from "./services/giniVendorMapping.js";
import { resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { colorKeyFromColor } from "./utils/giniVariantPlan.js";
import {
  classifyLocalChange,
  isStructuralChange,
  outboundFingerprint,
} from "./utils/giniChangeDetection.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-changed-sync-secret";

const CLIENT_ID = "gini-changed-sync-client-id-9f3c";
const CLIENT_SECRET = "gini-changed-sync-client-secret-not-for-browser-aa11";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];
let nextRemoteId = 9000;
let lookupMode = "ok";
let createMode = "ok";
let createCount = 0;
let backupFile = "";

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
    if (method !== "GET") writes.push({ method, path: parsed.pathname });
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
      return mockResponse(200, [
        { id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] },
        { id: 4401, name: "Size", type: "select", values: ["S", "M", "L"] },
      ]);
    }
    if (/\/attributes\/[^/]+$/.test(parsed.pathname)) {
      const size = parsed.pathname.endsWith("/4401");
      return mockResponse(200, {
        data: size
          ? { id: 4401, name: "Size", type: "select", values: ["S", "M", "L"] }
          : { id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] },
      });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (lookupMode === "failed" && method === "GET" && parsed.pathname.includes("/products")) {
      return mockResponse(500, { message: "upstream failed" });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variantList = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variantList) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(variantList[1]));
      const data = found?.variants || [];
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: found.variants || [] } });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      createCount += 1;
      if (createMode === "fail_second" && createCount === 2) {
        return mockResponse(500, { message: "create failed" });
      }
      const form = options.body;
      const created = {
        id: nextRemoteId++,
        name: form?.get?.("name") || "Created",
        sku: form?.get?.("sku") || "NEW",
        description: form?.get?.("description") || "Local description",
        price: Number(form?.get?.("price") || 100000),
        quantity: Number(form?.get?.("quantity") || 0),
        security_stock: Number(form?.get?.("security_stock") || 1),
        category_id: Number(form?.get?.("category_id") || 3),
        subcategory_id: Number(form?.get?.("subcategory_id") || 12),
        is_visible: 0,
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
}

function variant({ id, color, stock = 4 }) {
  return {
    _id: id,
    color,
    images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
    sizes: [{ _id: `${id}-size`, size: "small", stockQuantity: stock }],
  };
}

async function createProduct({ ibsherId, extras = {} }) {
  return Product.create({
    ibsherId,
    itemCode: extras.itemCode || ibsherId,
    name: { en: extras.name || ibsherId },
    description: { en: extras.description || "Local description" },
    price: extras.price ?? 100000,
    isActive: extras.isActive !== false,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: extras.collectionId || "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: extras.variants || [variant({ id: `${ibsherId}-var`, color: { en: "Black" }, stock: extras.stock ?? 4 })],
  });
}

async function createColorProduct(extras = {}) {
  return Product.create({
    ibsherId: extras.ibsherId || "color-1",
    itemCode: extras.itemCode || "COLOR-1",
    name: { en: extras.name || "Power Bank" },
    description: { en: "Local description" },
    price: extras.price ?? 30000,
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

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function createSizeOnlyProduct() {
  return Product.create({
    ibsherId: "watch-size",
    itemCode: "WATCH-SIZE",
    name: { en: "Size Watch" },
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
        _id: "size-var-black",
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
        sizes: [
          { _id: "size-only-s", size: "S", stockQuantity: 2 },
          { _id: "size-only-m", size: "M", stockQuantity: 0 },
        ],
      },
    ],
  });
}

async function createColorSizeProduct() {
  return Product.create({
    ibsherId: "watch-combo",
    itemCode: "WATCH-COMBO",
    name: { en: "Combo Watch" },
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
        _id: "combo-var-blue",
        color: { en: "Blue" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
        sizes: [
          { _id: "combo-blue-s", size: "S", stockQuantity: 2 },
          { _id: "combo-blue-m", size: "M", stockQuantity: 3 },
        ],
      },
      {
        _id: "combo-var-black",
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
        sizes: [{ _id: "combo-black-m", size: "M", stockQuantity: 4 }],
      },
    ],
  });
}

async function mapSizeReady(product, { colors = false } = {}) {
  await GiniAttributeSnapshot.findOneAndUpdate(
    { merchantId: "6249" },
    {
      merchantId: "6249",
      attributes: [
        { id: "3696", name: "Color", type: "color", values: ["Blue", "Black", "Purple"] },
        { id: "4401", name: "Size", type: "select", values: ["S", "M", "L"] },
      ],
      colorAttributeId: "3696",
    },
    { upsert: true }
  );
  if (colors) {
    await GiniColorMapping.deleteMany({ merchantId: "6249" });
    await GiniColorMapping.create([
      { merchantId: "6249", platform: "gini", colorKey: colorKeyFromColor({ en: "Blue" }), giniAttributeId: "3696", giniColorValue: "Blue", status: "active" },
      { merchantId: "6249", platform: "gini", colorKey: colorKeyFromColor({ en: "Black" }), giniAttributeId: "3696", giniColorValue: "Black", status: "active" },
    ]);
  }
  await GiniSizeMapping.deleteMany({ merchantId: "6249" });
  await GiniSizeMapping.create([
    { merchantId: "6249", platform: "gini", sizeKey: "s", sourceSize: "S", giniAttributeId: "4401", giniSizeValue: "S", status: "active" },
    { merchantId: "6249", platform: "gini", sizeKey: "m", sourceSize: "M", giniAttributeId: "4401", giniSizeValue: "M", status: "active" },
  ]);
  const plan = planProductVariants(product.toObject());
  await GiniVariantSku.create(
    plan.rows.map((row) => ({
      merchantId: "6249",
      platform: "gini",
      productId: String(product._id),
      variantId: row.variantId,
      sizeId: row.sizeId,
      candidateSku: `${product.itemCode}-${row.variantId}-${row.sizeId}`,
      approvedSku: `${product.itemCode}-${row.variantId}-${row.sizeId}`,
      status: "approved",
    }))
  );
}

async function mapColorReady(product) {
  await GiniAttributeSnapshot.findOneAndUpdate(
    { merchantId: "6249" },
    {
      merchantId: "6249",
      attributes: [{ id: "3696", name: "Color", type: "color", values: ["Blue", "Black", "Purple"] }],
      colorAttributeId: "3696",
    },
    { upsert: true }
  );
  await GiniColorMapping.deleteMany({ merchantId: "6249" });
  await GiniColorMapping.create([
    { merchantId: "6249", platform: "gini", colorKey: colorKeyFromColor({ en: "Blue" }), giniAttributeId: "3696", giniColorValue: "Blue", status: "active" },
    { merchantId: "6249", platform: "gini", colorKey: colorKeyFromColor({ en: "Black" }), giniAttributeId: "3696", giniColorValue: "Black", status: "active" },
  ]);
  await GiniVariantSku.create([
    { merchantId: "6249", platform: "gini", productId: String(product._id), variantId: "var-blue", sizeId: "size-blue", candidateSku: `${product.itemCode}-BLUE`, approvedSku: `${product.itemCode}-BLUE`, status: "approved" },
    { merchantId: "6249", platform: "gini", productId: String(product._id), variantId: "var-black", sizeId: "size-black", candidateSku: `${product.itemCode}-BLACK`, approvedSku: `${product.itemCode}-BLACK`, status: "approved" },
  ]);
}

async function runChangedPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniChangedPreviewWorker();
  return call("GET", "/api/admin/platforms/gini/changed-sync/products?limit=50");
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

function productBySku(listed, sku) {
  return (listed.json.products || []).find((row) => row.sku === sku);
}

describe("Gini change detection helpers", () => {
  it("detects structural variant SKU changes and pricing-rule fingerprint changes", () => {
    const simple = {
      sku: "SKU-1",
      productType: "simple",
      proposedPrice: 100000,
      proposedStock: 4,
      commissionPercentage: 0,
      freshness: { commissionRuleState: "c1", vendorMappingRevision: "m1" },
    };
    const first = outboundFingerprint(simple);
    const priced = outboundFingerprint({ ...simple, proposedPrice: 102500, commissionPercentage: 10, freshness: { commissionRuleState: "c2", vendorMappingRevision: "m1" } });
    assert.notEqual(first, priced);
    const snapshot = { status: "verified", outboundFingerprint: first, productType: "color_only", sku: "COLOR-1", variantSkus: ["COLOR-1-BLUE", "COLOR-1-BLACK"] };
    assert.equal(
      isStructuralChange(snapshot, {
        productType: "color_only",
        sku: "COLOR-1",
        variantPreview: { rows: [{ approvedSku: "COLOR-1-BLUE" }, { approvedSku: "COLOR-1-RED" }] },
      }),
      true
    );
    const unchanged = classifyLocalChange({
      result: { ...simple, localEligible: true, proposedAction: "REMOTE_VERIFICATION_REQUIRED" },
      snapshot: { status: "verified", outboundFingerprint: first, productType: "simple", sku: "SKU-1", variantSkus: [] },
      fingerprint: first,
    });
    assert.equal(unchanged.locallyUnchanged, true);
    assert.equal(unchanged.skipRemote, true);
  });
});

describe("Gini changed preview and changed sync", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-changed-sync"));
    const user = await User.create({
      email: "gini-changed-sync@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-changed-sync-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
  });

  after(async () => {
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniImageIntegrityFetch(null);
    setGiniFullSyncSleep(null);
    setGiniChangedPreviewSleep(null);
    await waitForGiniFullSyncWorker();
    await waitForGiniChangedPreviewWorker();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
    if (backupFile && fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
  });

  beforeEach(async () => {
    writes.length = 0;
    remoteProducts = [];
    nextRemoteId = 9000;
    lookupMode = "ok";
    createMode = "ok";
    createCount = 0;
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    setGiniFullSyncSleep(async () => {});
    setGiniChangedPreviewSleep(async () => {});
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniImageIntegrityFetch(null);
    await waitForGiniFullSyncWorker();
    await waitForGiniFullSyncPreviewWorker();
    await waitForGiniChangedPreviewWorker();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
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
      GiniFullSyncJob.deleteMany({}),
      GiniFullSyncItem.deleteMany({}),
      GiniFullSyncConfirmation.deleteMany({}),
      GiniFullSyncConfig.deleteMany({}),
      GiniFullSyncWorkerLock.deleteMany({}),
      GiniProductWriteLock.deleteMany({}),
      GiniBackupEvidence.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniSyncOneCreateLock.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("establishes a baseline without local identities and never treats missing identity as remote absence", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "BASE-EXISTING", extras: { stock: 4 } });
    await mapCollection();
    remoteProducts = [
      { id: 501, sku: "BASE-EXISTING", name: "BASE-EXISTING", description: "Local description", price: 1, quantity: 1, is_visible: 0, variants: [] },
    ];
    const listed = await runChangedPreview();
    assert.equal(writes.length, 0);
    const row = productBySku(listed, "BASE-EXISTING");
    assert.equal(row.proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.notEqual(row.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(row.baselineState, "missing_local_identity");
  });

  it("detects new simple and color products, zero-stock creates, and excludes UP_TO_DATE rows from Changed Sync", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "NEW-SIMPLE", extras: { stock: 0 } });
    const color = await createColorProduct({ ibsherId: "new-color", itemCode: "NEW-COLOR" });
    const current = await createProduct({ ibsherId: "CURRENT-SIMPLE", extras: { stock: 3, price: 100000 } });
    await mapCollection();
    await mapColorReady(color);
    remoteProducts = [
      { id: 777, sku: "CURRENT-SIMPLE", name: "CURRENT-SIMPLE", description: "Local description", price: 100000, quantity: 3, is_visible: 0, variants: [] },
    ];
    const listed = await runChangedPreview();
    assert.equal(productBySku(listed, "NEW-SIMPLE").proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(productBySku(listed, "NEW-COLOR").proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
    assert.equal(productBySku(listed, "CURRENT-SIMPLE").proposedAction, "UP_TO_DATE");
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.json.summary.productsToCreate >= 2, true);
    assert.equal(prepared.json.preview.products.some((row) => row.sku === "CURRENT-SIMPLE"), false);
    assert.equal(writes.length, 0);
    void current;
  });

  it("detects simple price, stock-only, and pricing-rule changes without relying on source timestamps", async () => {
    await connectMerchant();
    const priced = await createProduct({ ibsherId: "PRICE-CHANGE", extras: { stock: 4, price: 100000 } });
    const stocked = await createProduct({ ibsherId: "STOCK-CHANGE", extras: { stock: 8, price: 100000 } });
    const ruled = await createProduct({ ibsherId: "RULE-CHANGE", extras: { stock: 2, price: 100000 } });
    await mapCollection();
    remoteProducts = [
      { id: 11, sku: "PRICE-CHANGE", name: "PRICE-CHANGE", description: "Local description", price: 90000, quantity: 4, is_visible: 0, variants: [] },
      { id: 12, sku: "STOCK-CHANGE", name: "STOCK-CHANGE", description: "Local description", price: 100000, quantity: 1, is_visible: 0, variants: [] },
      { id: 13, sku: "RULE-CHANGE", name: "RULE-CHANGE", description: "Local description", price: 100000, quantity: 2, is_visible: 0, variants: [] },
    ];
    const first = await runChangedPreview();
    assert.equal(productBySku(first, "PRICE-CHANGE").proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(productBySku(first, "STOCK-CHANGE").proposedAction, "READY_TO_UPDATE_SIMPLE");
    await Commission.create({ partner: "gini", scope: "all", targetId: "*", percentage: 10, isActive: true });
    const before = await Product.findById(ruled._id).lean();
    const second = await runChangedPreview();
    const ruledRow = productBySku(second, "RULE-CHANGE");
    assert.equal(ruledRow.proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.notEqual(Number(ruledRow.proposedPrice), 100000);
    const after = await Product.findById(ruled._id).lean();
    assert.equal(String(before.updatedAt), String(after.updatedAt));
    void priced;
    void stocked;
  });

  it("detects new size-only and color-size products as ready to create", async () => {
    await connectMerchant();
    const sizeOnly = await createSizeOnlyProduct();
    const combo = await createColorSizeProduct();
    await mapCollection();
    await mapSizeReady(sizeOnly);
    await mapSizeReady(combo, { colors: true });
    const listed = await runChangedPreview();
    assert.equal(writes.length, 0);
    assert.equal(productBySku(listed, "WATCH-SIZE").proposedAction, "READY_TO_CREATE_SIZE_VARIANTS");
    assert.equal(productBySku(listed, "WATCH-COMBO").proposedAction, "READY_TO_CREATE_COLOR_SIZE_VARIANTS");
  });

  it("detects color variant price and stock changes", async () => {
    await connectMerchant();
    const color = await createColorProduct({ ibsherId: "color-update", itemCode: "COLOR-UPDATE", blueStock: 10, blackStock: 4 });
    await mapCollection();
    await mapColorReady(color);
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(color._id),
      giniProductId: "88001",
      sku: "COLOR-UPDATE",
      ibsherProductId: "",
      variants: [
        { brownstoreVariantId: "var-blue", brownstoreSizeId: "size-blue", giniVariantId: "1", sku: "COLOR-UPDATE-BLUE", mappedColor: "Blue" },
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-black", giniVariantId: "2", sku: "COLOR-UPDATE-BLACK", mappedColor: "Black" },
      ],
    });
    remoteProducts = [
      {
        id: 88001,
        sku: "COLOR-UPDATE",
        name: "Power Bank",
        description: "Local description",
        price: 30000,
        quantity: 14,
        is_visible: 0,
        variants: [
          { id: 1, sku: "COLOR-UPDATE-BLUE", price: 30000, quantity: 10, attributes: [{ name: "Color", value: "Blue" }] },
          { id: 2, sku: "COLOR-UPDATE-BLACK", price: 25000, quantity: 1, attributes: [{ name: "Color", value: "Black" }] },
        ],
      },
    ];
    const listed = await runChangedPreview();
    assert.equal(productBySku(listed, "COLOR-UPDATE").proposedAction, "READY_TO_UPDATE_COLOR_VARIANTS");
  });

  it("does not mark unverified products UP_TO_DATE and keeps failed lookups pending", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "LOOKUP-FAIL", extras: { stock: 2 } });
    await mapCollection();
    lookupMode = "failed";
    await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
    await waitForGiniChangedPreviewWorker();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
    const listed = await call("GET", "/api/admin/platforms/gini/changed-sync/products?limit=50");
    const row = productBySku(listed, "LOOKUP-FAIL");
    assert.equal(status.json.preview.status, "paused");
    assert.notEqual(row?.proposedAction, "UP_TO_DATE");
    assert.notEqual(row?.proposedAction, "READY_TO_CREATE_SIMPLE");
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 409);
  });

  it("blocks structural changes instead of converting them into destructive updates", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "STRUCT-1", extras: { stock: 4 } });
    await mapCollection();
    const listedFirst = await runChangedPreview();
    const created = productBySku(listedFirst, "STRUCT-1");
    assert.equal(created.proposedAction, "READY_TO_CREATE_SIMPLE");
    await GiniSyncSnapshot.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      sku: "STRUCT-1",
      productType: "color_only",
      outboundFingerprint: "old",
      variantSkus: ["STRUCT-1-BLUE", "STRUCT-1-BLACK"],
      status: "verified",
      verifiedAt: new Date(),
    });
    const listed = await runChangedPreview();
    const row = productBySku(listed, "STRUCT-1");
    assert.equal(row.proposedAction, "BLOCKED");
    assert.equal(row.primaryBlocker, "structural_change_requires_review");
  });

  it("handles empty simple ibsherProductId identities without creating duplicates", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "EMPTY-ID", extras: { stock: 5 } });
    await mapCollection();
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "66001",
      sku: "EMPTY-ID",
      ibsherProductId: "",
    });
    remoteProducts = [
      { id: 66001, sku: "EMPTY-ID", name: "EMPTY-ID", description: "Local description", price: 100000, quantity: 5, is_visible: 0, variants: [] },
    ];
    const listed = await runChangedPreview();
    assert.equal(productBySku(listed, "EMPTY-ID").proposedAction, "UP_TO_DATE");
  });

  it("auto-selects eligible changed products, enforces the live batch limit, and writes only after confirmation", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 6; index += 1) {
      await createProduct({ ibsherId: `BATCH-${index}`, extras: { stock: index } });
    }
    await mapCollection();
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.json.summary.selectedCount, 5);
    assert.equal(prepared.json.summary.deferredByBatchLimit, 1);
    assert.equal(prepared.json.summary.batchLimit, 5);
    assert.equal(prepared.json.summary.eligibleChangedCount, 6);
    assert.equal(writes.length, 0);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: prepared.json.job.id,
        confirmationToken: prepared.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    assert.equal(writes.some((row) => row.method === "POST"), true);
    const snapshots = await GiniSyncSnapshot.find({ merchantId: "6249", status: "verified" }).lean();
    assert.equal(snapshots.length, 5);
    const second = await runChangedPreview();
    const unchanged = (second.json.products || []).filter((row) => row.proposedAction === "LOCALLY_UNCHANGED");
    assert.equal(unchanged.length, 5);
    const leftover = productBySku(second, "BATCH-6") || (second.json.products || []).find((row) => String(row.sku || "").startsWith("BATCH-"));
    assert.ok(leftover);
  });

  it("rejects expired and consumed confirmations, stale source data, and concurrent Changed Sync", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "SAFE-1", extras: { stock: 4 } });
    await mapCollection();
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    await GiniFullSyncConfirmation.updateOne({ jobId: prepared.json.job.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const expired = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: prepared.json.job.id,
        confirmationToken: prepared.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "expired_confirmation");
    await call("POST", "/api/admin/platforms/gini/changed-sync/cancel", { body: {} });

    await runChangedPreview();
    const fresh = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    const concurrent = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(concurrent.status, 409);
    await Product.updateOne({ _id: product._id }, { $set: { price: 125000 } });
    writes.length = 0;
    const stale = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: fresh.json.job.id,
        confirmationToken: fresh.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    if (stale.status === 202) await waitForGiniFullSyncWorker();
    assert.equal(writes.length, 0);
    await call("POST", "/api/admin/platforms/gini/changed-sync/cancel", { body: {} });

    await runChangedPreview();
    const again = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: again.json.job.id,
        confirmationToken: again.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const consumed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: again.json.job.id,
        confirmationToken: again.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(consumed.status, 409);
  });

  it("keeps Changed Preview isolated from Full Sync preview status and persists interrupted jobs", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "ISO-1", extras: { stock: 2 } });
    await mapCollection();
    await runChangedPreview();
    const full = await call("GET", "/api/admin/platforms/gini/full-sync-preview");
    assert.notEqual(full.json.strategy, "changed");
    assert.equal(full.json.status, "idle");
    const changed = await GiniFullSyncPreviewJob.findOne({ strategy: "changed" }).lean();
    assert.equal(changed.complete, true);
    await GiniFullSyncPreviewJob.updateOne(
      { _id: changed._id },
      { $set: { status: "running", complete: false, heartbeatAt: new Date(Date.now() - 180000) } }
    );
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(status.json.preview.status, "interrupted");
  });

  it("keeps a failed Changed Sync attempt pending and does not rewrite the verified product", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "FAIL-A", extras: { stock: 3 } });
    await createProduct({ ibsherId: "FAIL-B", extras: { stock: 4 } });
    await mapCollection();
    await runChangedPreview();
    createMode = "fail_second";
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: prepared.json.job.id,
        confirmationToken: prepared.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const snapshots = await GiniSyncSnapshot.find({ merchantId: "6249" }).lean();
    const verified = snapshots.filter((row) => row.status === "verified");
    const pending = snapshots.filter((row) => row.status !== "verified");
    assert.equal(verified.length, 1);
    assert.equal(pending.length >= 1, true);
    assert.equal(writes.some((row) => row.method === "DELETE"), false);
    const postsAfterFailure = writes.filter((row) => row.method === "POST").length;
    createMode = "ok";
    writes.length = 0;
    const listed = await runChangedPreview();
    const first = productBySku(listed, verified[0].sku);
    const secondSku = verified[0].sku === "FAIL-A" ? "FAIL-B" : "FAIL-A";
    const second = productBySku(listed, secondSku);
    assert.equal(first.proposedAction, "LOCALLY_UNCHANGED");
    assert.notEqual(second.proposedAction, "UP_TO_DATE");
    assert.notEqual(second.proposedAction, "LOCALLY_UNCHANGED");
    assert.equal(writes.filter((row) => row.method === "POST").length, 0);
    assert.equal(postsAfterFailure >= 1, true);
  });

  it("restores a pending Changed Sync confirmation and completed results after reload", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "RESTORE-1", extras: { stock: 4 } });
    await mapCollection();
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    const pending = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(pending.json.job.status, "awaiting_confirmation");
    assert.equal(pending.json.pendingConfirmation.active, true);
    assert.equal((pending.json.job.manifest || []).length, 1);
    assert.equal((pending.json.items || []).length, 1);
    const restored = await call("POST", "/api/admin/platforms/gini/changed-sync/restore", { body: {} });
    assert.equal(restored.status, 200);
    assert.equal(Boolean(restored.json.confirmationToken), true);
    assert.notEqual(restored.json.confirmationToken, prepared.json.confirmationToken);
    const staleConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: prepared.json.job.id,
        confirmationToken: prepared.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(staleConfirm.status, 409);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: restored.json.job.id,
        confirmationToken: restored.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const completed = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(completed.json.job.status, "completed");
    assert.equal(completed.json.job.createdSuccessCount, 1);
    assert.equal(completed.json.job.confirmationConsumed, true);
    assert.equal(completed.json.items[0].status, "verified_success");
    const listed = await call("GET", "/api/admin/platforms/gini/changed-sync/items");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.items[0].sku, "RESTORE-1");
    const restoreAfter = await call("POST", "/api/admin/platforms/gini/changed-sync/restore", { body: {} });
    assert.equal(restoreAfter.status, 409);
  });

  it("prepares the next deferred batch from the same preview and excludes verified products", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 6; index += 1) {
      await createProduct({ ibsherId: `NEXT-${index}`, extras: { stock: index } });
    }
    await mapCollection();
    await runChangedPreview();
    const first = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(first.status, 200);
    assert.equal(first.json.summary.selectedCount, 5);
    const firstConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: first.json.job.id,
        confirmationToken: first.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(firstConfirm.status, 202);
    await waitForGiniFullSyncWorker();
    const afterFirst = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(afterFirst.json.job.status, "completed");
    assert.equal(afterFirst.json.batchProgress.verifiedCount, 5);
    assert.equal(afterFirst.json.batchProgress.remainingEligible, 1);
    assert.equal(afterFirst.json.batchProgress.canStartNextBatch, true);
    const reused = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: first.json.job.id,
        confirmationToken: first.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(reused.status, 409);
    writes.length = 0;
    const next = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare-next", { body: {} });
    assert.equal(next.status, 200);
    assert.equal(next.json.summary.selectedCount, 1);
    assert.equal(next.json.job.id === first.json.job.id, false);
    assert.equal(Boolean(next.json.confirmationToken), true);
    assert.notEqual(next.json.confirmationToken, first.json.confirmationToken);
    const nextSkus = (next.json.preview.products || next.json.job.manifest || []).map((row) => row.sku);
    assert.equal(nextSkus.length, 1);
    assert.equal(nextSkus[0], "NEXT-6");
    assert.equal(writes.length, 0);
    const nextConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: next.json.job.id,
        confirmationToken: next.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(nextConfirm.status, 202);
    await waitForGiniFullSyncWorker();
    const done = await call("GET", "/api/admin/platforms/gini/changed-sync");
    assert.equal(done.json.batchProgress.verifiedCount, 6);
    assert.equal(done.json.batchProgress.remainingEligible, 0);
    assert.equal(done.json.batchProgress.canStartNextBatch, false);
  });

  it("blocks a stale deferred product instead of syncing outdated approved values", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 6; index += 1) {
      await createProduct({ ibsherId: `STALE-${index}`, extras: { stock: index } });
    }
    await mapCollection();
    await runChangedPreview();
    const first = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: first.json.job.id,
        confirmationToken: first.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    await Product.updateOne({ ibsherId: "STALE-6" }, { $set: { price: 123000 } });
    writes.length = 0;
    const next = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare-next", { body: {} });
    assert.equal(next.status, 409);
    assert.equal(next.json.code, "no_eligible_products");
    assert.equal(writes.length, 0);
    const staleRow = await GiniFullSyncPreviewResult.findOne({ sku: "STALE-6" }).lean();
    assert.equal(staleRow.stale, true);
  });

  it("does not rewrite unchanged products on a later Changed Sync", async () => {
    await connectMerchant();
    await recordBackup();
    await createProduct({ ibsherId: "ONCE-1", extras: { stock: 4 } });
    await mapCollection();
    await runChangedPreview();
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: prepared.json.job.id,
        confirmationToken: prepared.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const verified = await GiniSyncSnapshot.countDocuments({ merchantId: "6249", status: "verified" });
    assert.equal(verified, 1);
    writes.length = 0;
    const listed = await runChangedPreview();
    assert.equal(productBySku(listed, "ONCE-1").proposedAction, "LOCALLY_UNCHANGED");
    const second = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(second.status, 409);
    assert.equal(writes.length, 0);
  });

  it("blocks duplicate SKUs in Changed Preview, Changed Sync and Next Batch", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 6; index += 1) {
      await createProduct({ ibsherId: `UNIQ-${index}`, extras: { stock: index } });
    }
    const dupA = await createProduct({ ibsherId: "CHG-DUP-A", extras: { itemCode: "CHG-DUP" } });
    const dupB = await createProduct({ ibsherId: "CHG-DUP-B", extras: { itemCode: "CHG-DUP" } });
    await mapCollection();
    let listed = await runChangedPreview();
    assert.equal(productBySku(listed, "CHG-DUP").proposedAction, "BLOCKED");
    assert.equal(
      (listed.json.products || []).filter((row) => row.sku === "CHG-DUP").every((row) => row.proposedAction === "BLOCKED"),
      true
    );
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status, 200);
    assert.equal(prepared.json.summary.selectedCount, 5);
    const firstItems = await call("GET", "/api/admin/platforms/gini/changed-sync/items");
    assert.equal((firstItems.json.items || []).some((row) => row.sku === "CHG-DUP"), false);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: prepared.json.job.id,
        confirmationToken: prepared.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const next = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare-next", { body: {} });
    assert.equal(next.status, 200);
    const nextItems = await call("GET", "/api/admin/platforms/gini/changed-sync/items");
    assert.equal((nextItems.json.items || []).some((row) => row.sku === "CHG-DUP"), false);

    await saveGiniVendorMapping({ groupKey: "chg-dup", productId: String(dupA._id) });
    listed = await runChangedPreview();
    const selected = (listed.json.products || []).find((row) => row.brownstoreProductId === String(dupA._id));
    const blocked = (listed.json.products || []).find((row) => row.brownstoreProductId === String(dupB._id));
    assert.equal(selected.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(blocked.proposedAction, "BLOCKED");
    await createProduct({ ibsherId: "CHG-DUP-C", extras: { itemCode: "CHG-DUP" } });
    listed = await runChangedPreview();
    assert.equal(
      (listed.json.products || []).filter((row) => row.sku === "CHG-DUP").every((row) => row.proposedAction === "BLOCKED"),
      true
    );
    assert.equal(writes.every((row) => row.method === "POST" || row.method === "PATCH"), true);
  });

  it("blocks changed preview and next batch when collection mapping is missing or stale", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "CHG-MAP", extras: { stock: 2 } });
    let listed = await runChangedPreview();
    assert.equal(productBySku(listed, "CHG-MAP").proposedAction, "BLOCKED");
    assert.equal(productBySku(listed, "CHG-MAP").blockers.includes("unmapped_collection"), true);

    await mapCollection();
    listed = await runChangedPreview();
    assert.notEqual(productBySku(listed, "CHG-MAP").blockers.includes("unmapped_collection"), true);

    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "stale" } });
    listed = await runChangedPreview();
    assert.equal(productBySku(listed, "CHG-MAP").proposedAction, "BLOCKED");
    assert.equal(productBySku(listed, "CHG-MAP").blockers.includes("stale_collection_mapping"), true);

    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(prepared.status >= 400, true);
  });

  it("reports changed-preview remote category mismatches without blocking updates", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "CHG-REMOTE", extras: { stock: 2 } });
    await mapCollection();
    remoteProducts = [
      {
        id: 901,
        sku: "CHG-REMOTE",
        name: "CHG-REMOTE",
        description: "Local description",
        price: 1,
        quantity: 1,
        is_visible: 0,
        category_id: 3,
        subcategory_id: 99,
        variants: [],
      },
    ];
    const listed = await runChangedPreview();
    const row = productBySku(listed, "CHG-REMOTE");
    assert.equal(row.remoteCategoryCheck?.state, "mismatch");
    assert.equal(row.proposedAction, "READY_TO_UPDATE_SIMPLE");
  });

  it("blocks start next batch when the remaining collection mapping becomes stale", async () => {
    await connectMerchant();
    await recordBackup();
    for (let index = 1; index <= 6; index += 1) {
      await createProduct({ ibsherId: `NEXT-STALE-${index}`, extras: { stock: index } });
    }
    await mapCollection();
    await runChangedPreview();
    const first = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare", { body: {} });
    assert.equal(first.status, 200);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/confirm", {
      body: {
        jobId: first.json.job.id,
        confirmationToken: first.json.confirmationToken,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeNoUnsupported: true,
      },
    });
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "stale" } });
    const writesBeforeNext = writes.length;
    const next = await call("POST", "/api/admin/platforms/gini/changed-sync/prepare-next", { body: {} });
    assert.equal(next.status >= 400, true);
    assert.equal(writes.length, writesBeforeNext);
  });
});
