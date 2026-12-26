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
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { canonicalMultipartBody, canonicalPairs, setGiniFetch, sha256Hex, signGiniRequest } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import {
  markInterruptedGiniFullSyncs,
  setGiniFullSyncSleep,
  waitForGiniFullSyncWorker,
} from "./services/giniFullSync.js";
import { waitForGiniFullSyncPreviewWorker } from "./services/giniFullSyncPreview.js";
import { saveGiniVendorMapping } from "./services/giniVendorMapping.js";
import { acquireGiniProductWriteLock, resetGiniProductWriteLocks } from "./services/giniProductWriteLock.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { colorKeyFromColor } from "./utils/giniVariantPlan.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-full-sync-secret";

const CLIENT_ID = "gini-full-sync-client-id-9f3c";
const CLIENT_SECRET = "gini-full-sync-client-secret-not-for-browser-aa11";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const methods = [];
const writes = [];
let remoteProducts = [];
let remoteVariants = [];
let nextRemoteId = 8000;
let createMode = "success";
let patchMode = "success";
let lookupMode = "ok";
let backupFile = "";
let createCalls = 0;
let signedCreates = [];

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
    async arrayBuffer() {
      return PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
    },
  };
}

function createdProduct(payload, visible = 0) {
  return {
    id: nextRemoteId++,
    name: payload.name,
    sku: payload.sku,
    description: payload.description,
    price: Number(payload.price),
    quantity: Number(payload.quantity),
    security_stock: Number(payload.security_stock || 1),
    category_id: Number(payload.category_id || 3),
    subcategory_id: Number(payload.subcategory_id || 12),
    is_visible: visible,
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
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] }]);
    }
    if (/\/attributes\/[^/]+$/.test(parsed.pathname)) {
      return mockResponse(200, { data: { id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] } });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (lookupMode === "auth" && method === "GET") return mockResponse(401, { message: "unauthorized" });
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      if (lookupMode === "failed") return mockResponse(500, { message: "upstream failed" });
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variantList = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variantList) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(variantList[1]));
      const data = found?.variants || remoteVariants;
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: found.variants || remoteVariants } });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      createCalls += 1;
      if (createMode === "timeout") {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      if (createMode === "invalid_signature_second" && createCalls > 1) {
        return mockResponse(401, { error: "Invalid signature", diagnostics: { hints: ["multipart body mismatch"], body_signed: true } });
      }
      if (options.body && typeof options.body.entries === "function") {
        const fields = [];
        const files = [];
        for (const [key, value] of options.body.entries()) {
          if (value && typeof value === "object" && typeof value.arrayBuffer === "function") {
            files.push({ field: key, bytes: Buffer.from(await value.arrayBuffer()) });
          } else {
            fields.push([key, String(value)]);
          }
        }
        const timestamp = options.headers?.["X-TIMESTAMP"] || options.headers?.["x-timestamp"];
        const expected = signGiniRequest({
          method: "POST",
          path: "/api/v2.0/third-party/products",
          query: "",
          body: canonicalMultipartBody(fields, files),
          timestamp,
          clientSecret: CLIENT_SECRET,
        });
        signedCreates.push({
          sku: fields.find(([key]) => key === "sku")?.[1] || "",
          signature: options.headers?.["X-SIGNATURE"] || options.headers?.["x-signature"] || "",
          matches: expected.signature === (options.headers?.["X-SIGNATURE"] || options.headers?.["x-signature"]),
          description: fields.find(([key]) => key === "description")?.[1] || "",
          fileHashes: files.map((file) => sha256Hex(file.bytes)),
        });
        void canonicalPairs;
      }
      const form = options.body;
      const created = createdProduct({
        name: form?.get?.("name") || "Created",
        description: form?.get?.("description") || "Local description",
        sku: form?.get?.("sku") || "NEW",
        price: form?.get?.("price") || 100000,
        quantity: form?.get?.("quantity") || 0,
        security_stock: form?.get?.("security_stock") || 1,
        category_id: form?.get?.("category_id") || 3,
        subcategory_id: form?.get?.("subcategory_id") || 12,
      });
      remoteProducts = [...remoteProducts.filter((row) => row.sku !== created.sku), created];
      return mockResponse(201, { data: created });
    }
    if (method === "POST" && variantList) {
      if (createMode === "variant_fail") return mockResponse(422, { message: "Variant image is required." });
      remoteVariants = [0, 1].map((index) => ({
        id: 501 + index,
        product_id: Number(variantList[1]),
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
      const parent = remoteProducts.find((row) => String(row.id) === String(variantList[1]));
      if (parent) {
        parent.variants = remoteVariants;
        parent.is_visible = 0;
        parent.price = Math.min(...remoteVariants.map((row) => Number(row.price)));
        parent.quantity = remoteVariants.reduce((sum, row) => sum + Number(row.quantity), 0);
      }
      return mockResponse(200, { data: { created: 2, updated: 0, variants: remoteVariants } });
    }
    const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
    if (method === "PATCH" && stock) {
      if (patchMode === "timeout") {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      if (patchMode === "fail_second" && writes.filter((row) => row.method === "PATCH").length > 1) {
        return mockResponse(422, { message: "Variant update failed." });
      }
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(stock[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      const body = options?.body ? JSON.parse(options.body) : {};
      if (body.variant_id != null) {
        const variant = (found.variants || remoteVariants).find((row) => String(row.id) === String(body.variant_id));
        if (!variant) return mockResponse(404, { message: "Variant not found." });
        if (body.price != null) variant.price = body.price;
        if (body.quantity != null) variant.quantity = body.quantity;
        found.variants = found.variants || remoteVariants;
        found.price = Math.min(...found.variants.map((row) => Number(row.price)));
        found.quantity = found.variants.reduce((sum, row) => sum + Number(row.quantity), 0);
        return mockResponse(200, { data: { ...found } });
      }
      assert.equal(Object.keys(body).sort().join(","), "price,quantity");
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
    collectionName:
      extras.collectionId === null ? undefined : { _id: extras.collectionId || "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: extras.brand || "Brown" } },
    createdBy: { _id: extras.vendorId || "vendor-a", name: extras.vendorName || "Vendor A" },
    variants: extras.variants || [variant({ id: `${ibsherId}-var`, color: { en: "Black" }, stock: extras.stock ?? 4 })],
    overrides: extras.sku ? { sku: extras.sku } : undefined,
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

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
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
      candidateSku: "COLOR-1-BLUE",
      approvedSku: extrasSku(product, "BLUE"),
      status: "approved",
    },
    {
      merchantId: "6249",
      platform: "gini",
      productId: String(product._id),
      variantId: "var-black",
      sizeId: "size-black",
      candidateSku: "COLOR-1-BLACK",
      approvedSku: extrasSku(product, "BLACK"),
      status: "approved",
    },
  ]);
}

function extrasSku(product, color) {
  return `${product.itemCode}-${color}`;
}

async function generatePreview() {
  const started = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniFullSyncPreviewWorker();
  const verified = await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: { confirm: true } });
  assert.equal(verified.status, 202);
  await waitForGiniFullSyncPreviewWorker();
  return call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
}

async function recordBackup() {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(backupFile)).digest("hex");
  const recorded = await call("POST", "/api/admin/platforms/gini/full-sync/backup", {
    body: { confirm: true, backupPath: backupFile, sha256 },
  });
  assert.equal(recorded.status, 200);
}

async function prepareSelected(productIds) {
  return call("POST", "/api/admin/platforms/gini/full-sync/prepare", {
    body: { selectionMode: "selected", productIds },
  });
}

async function confirmPrepared(prepared) {
  return call("POST", "/api/admin/platforms/gini/full-sync/confirm", {
    body: {
      jobId: prepared.json.job.id,
      confirmationToken: prepared.json.confirmationToken,
      confirm: true,
      acknowledgeVisibility: true,
      acknowledgeNoUnsupported: true,
    },
  });
}

describe("Gini controlled full sync execution", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-full-sync"));
    const user = await User.create({
      email: "gini-full-sync@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    backupFile = path.join(os.tmpdir(), `gini-full-sync-backup-${Date.now()}.bin`);
    fs.writeFileSync(backupFile, "verified-brownstore-backup");
  });

  after(async () => {
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniImageIntegrityFetch(null);
    setGiniFullSyncSleep(null);
    await waitForGiniFullSyncWorker();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
    if (backupFile && fs.existsSync(backupFile)) fs.unlinkSync(backupFile);
  });

  beforeEach(async () => {
    methods.length = 0;
    writes.length = 0;
    remoteProducts = [];
    remoteVariants = [];
    nextRemoteId = 8000;
    createMode = "success";
    patchMode = "success";
    lookupMode = "ok";
    createCalls = 0;
    signedCreates = [];
    resetGiniSyncOneLocks();
    await resetGiniProductWriteLocks();
    setGiniFullSyncSleep(async () => {});
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniImageIntegrityFetch(null);
    await waitForGiniFullSyncWorker();
    await waitForGiniFullSyncPreviewWorker();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      User.deleteMany({ email: "gini-full-sync-regular@brownstore.test" }),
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
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("requires primary administrator access", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/full-sync", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-full-sync-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/full-sync", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
  });

  it("builds an immutable selected-product manifest and never writes before confirmation", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    const listed = await generatePreview();
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_CREATE_SIMPLE");
    methods.length = 0;
    writes.length = 0;
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    assert.equal(prepared.json.preview.selectedCount, 1);
    assert.equal(prepared.json.job.status, "awaiting_confirmation");
    assert.equal(writes.length, 0);
    const confirmDenied = await call("POST", "/api/admin/platforms/gini/full-sync/confirm", {
      body: { jobId: prepared.json.job.id, confirmationToken: prepared.json.confirmationToken },
    });
    assert.equal(confirmDenied.status, 400);
    assert.equal(writes.length, 0);
  });

  it("enforces the five-product initial live-test limit", async () => {
    await connectMerchant();
    const ids = [];
    for (let index = 1; index <= 6; index += 1) {
      const product = await createProduct({ ibsherId: `LIM-${index}` });
      ids.push(String(product._id));
    }
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected(ids);
    assert.equal(prepared.status, 409);
    assert.equal(prepared.json.code, "batch_limit");
    const smaller = await prepareSelected(ids.slice(0, 5));
    assert.equal(smaller.status, 200);
    assert.equal(smaller.json.preview.selectedCount, 5);
  });

  it("executes a mixed five-product batch and excludes UP_TO_DATE products", async () => {
    await connectMerchant();
    await recordBackup();
    const simpleCreate = await createProduct({ ibsherId: "MIX-CREATE", extras: { stock: 6 } });
    const zeroCreate = await createProduct({ ibsherId: "MIX-ZERO", extras: { stock: 0 } });
    const simpleUpdate = await createProduct({ ibsherId: "MIX-UPDATE", extras: { stock: 4 } });
    const colorCreate = await createColorProduct({ ibsherId: "mix-color-create", itemCode: "MIX-COLOR-CREATE" });
    const colorUpdate = await createColorProduct({ ibsherId: "mix-color-update", itemCode: "MIX-COLOR-UPDATE" });
    const upToDate = await createProduct({ ibsherId: "MIX-CURRENT", extras: { stock: 3 } });
    await Product.updateOne(
      { _id: colorCreate._id },
      {
        $set: {
          variants: [
            {
              _id: "mix-create-blue",
              color: { en: "Blue" },
              images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
              sizes: [{ _id: "mix-create-blue-size", size: "small", stockQuantity: 10 }],
            },
            {
              _id: "mix-create-black",
              color: { en: "Black" },
              images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
              sizes: [{ _id: "mix-create-black-size", size: "small", stockQuantity: 10 }],
            },
          ],
        },
      }
    );
    await Product.updateOne(
      { _id: colorUpdate._id },
      {
        $set: {
          variants: [
            {
              _id: "mix-update-blue",
              color: { en: "Blue" },
              images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
              sizes: [{ _id: "mix-update-blue-size", size: "small", stockQuantity: 10 }],
            },
            {
              _id: "mix-update-black",
              color: { en: "Black" },
              images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
              sizes: [{ _id: "mix-update-black-size", size: "small", stockQuantity: 10 }],
            },
          ],
        },
      }
    );
    await mapCollection();
    await mapColorReady(colorCreate);
    await mapColorReady(colorUpdate);
    await GiniVariantSku.deleteMany({ productId: { $in: [String(colorCreate._id), String(colorUpdate._id)] } });
    await GiniVariantSku.create([
      { merchantId: "6249", platform: "gini", productId: String(colorCreate._id), variantId: "mix-create-blue", sizeId: "mix-create-blue-size", candidateSku: "MIX-COLOR-CREATE-BLUE", approvedSku: "MIX-COLOR-CREATE-BLUE", status: "approved" },
      { merchantId: "6249", platform: "gini", productId: String(colorCreate._id), variantId: "mix-create-black", sizeId: "mix-create-black-size", candidateSku: "MIX-COLOR-CREATE-BLACK", approvedSku: "MIX-COLOR-CREATE-BLACK", status: "approved" },
      { merchantId: "6249", platform: "gini", productId: String(colorUpdate._id), variantId: "mix-update-blue", sizeId: "mix-update-blue-size", candidateSku: "MIX-COLOR-UPDATE-BLUE", approvedSku: "MIX-COLOR-UPDATE-BLUE", status: "approved" },
      { merchantId: "6249", platform: "gini", productId: String(colorUpdate._id), variantId: "mix-update-black", sizeId: "mix-update-black-size", candidateSku: "MIX-COLOR-UPDATE-BLACK", approvedSku: "MIX-COLOR-UPDATE-BLACK", status: "approved" },
    ]);
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(colorUpdate._id),
      giniProductId: "77021",
      sku: "MIX-COLOR-UPDATE",
      variants: [
        { brownstoreVariantId: "mix-update-blue", brownstoreSizeId: "mix-update-blue-size", giniVariantId: "88021", sku: "MIX-COLOR-UPDATE-BLUE", colorKey: colorKeyFromColor({ en: "Blue" }), mappedColor: "Blue" },
        { brownstoreVariantId: "mix-update-black", brownstoreSizeId: "mix-update-black-size", giniVariantId: "88022", sku: "MIX-COLOR-UPDATE-BLACK", colorKey: colorKeyFromColor({ en: "Black" }), mappedColor: "Black" },
      ],
    });
    remoteProducts = [
      {
        id: 601,
        sku: "MIX-UPDATE",
        name: "MIX-UPDATE",
        description: "Local description",
        price: 1,
        quantity: 1,
        is_visible: 0,
        category_id: 3,
        subcategory_id: 12,
        variants: [],
      },
      {
        id: 77021,
        sku: "MIX-COLOR-UPDATE",
        name: "Power Bank",
        price: 25000,
        quantity: 8,
        is_visible: 0,
        security_stock: 1,
        category_id: 3,
        subcategory_id: 12,
        variants: [
          {
            id: 88021,
            sku: "MIX-COLOR-UPDATE-BLUE",
            price: 25000,
            quantity: 3,
            image: "https://cdn.example/blue.webp",
            attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
          },
          {
            id: 88022,
            sku: "MIX-COLOR-UPDATE-BLACK",
            price: 25000,
            quantity: 5,
            image: "https://cdn.example/black.webp",
            attributes: [{ name: "Color", value: "Black", product_attribute_id: 3696 }],
          },
        ],
      },
      {
        id: 602,
        sku: "MIX-CURRENT",
        name: "MIX-CURRENT",
        description: "Local description",
        price: 100000,
        quantity: 3,
        is_visible: 1,
        category_id: 3,
        subcategory_id: 12,
        variants: [],
      },
    ];
    const listed = await generatePreview();
    const bySku = Object.fromEntries(listed.json.products.map((row) => [row.sku, row]));
    assert.equal(bySku["MIX-CREATE"].proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(bySku["MIX-ZERO"].proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(bySku["MIX-ZERO"].proposedStock, 0);
    assert.equal(bySku["MIX-UPDATE"].proposedAction, "READY_TO_UPDATE_SIMPLE");
    assert.equal(bySku["MIX-COLOR-CREATE"].proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
    assert.equal(bySku["MIX-COLOR-UPDATE"].proposedAction, "READY_TO_UPDATE_COLOR_VARIANTS");
    assert.equal(bySku["MIX-CURRENT"].proposedAction, "UP_TO_DATE");
    const excluded = await prepareSelected([String(upToDate._id)]);
    assert.equal(excluded.status, 409);
    const prepared = await prepareSelected([
      String(simpleCreate._id),
      String(zeroCreate._id),
      String(simpleUpdate._id),
      String(colorCreate._id),
      String(colorUpdate._id),
    ]);
    assert.equal(prepared.status, 200);
    assert.equal(prepared.json.preview.selectedCount, 5);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.createdSuccessCount, 2);
    assert.equal(status.json.updatedSuccessCount, 1);
    assert.equal(status.json.variantParentsCreatedCount, 1);
    assert.equal(status.json.variantParentsUpdatedCount, 1);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-CREATE").is_visible, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-ZERO").quantity, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-ZERO").is_visible, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-UPDATE").is_visible, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-COLOR-UPDATE").id, 77021);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-COLOR-UPDATE").variants[0].id, 88021);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-CURRENT").price, 100000);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-CURRENT").quantity, 3);
    assert.equal(remoteProducts.find((row) => row.sku === "MIX-CURRENT").is_visible, 1);
  });

  it("rejects expired and consumed confirmations and requires a verified backup", async () => {
    await connectMerchant();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    const blockedBackup = await confirmPrepared(prepared);
    assert.equal(blockedBackup.status, 409);
    await recordBackup();
    await GiniFullSyncConfirmation.updateOne(
      { jobId: prepared.json.job.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expired = await confirmPrepared(prepared);
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "expired_confirmation");

    const fresh = await prepareSelected([String(product._id)]);
    const first = await confirmPrepared(fresh);
    assert.equal(first.status, 202);
    await waitForGiniFullSyncWorker();
    const consumed = await confirmPrepared(fresh);
    assert.equal(consumed.status, 409);
  });

  it("creates a simple product as Hidden, including valid zero stock", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "ZERO-1", extras: { stock: 0 } });
    await mapCollection();
    const listed = await generatePreview();
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(listed.json.products[0].proposedStock, 0);
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.createdSuccessCount, 1);
    assert.equal(remoteProducts[0].is_visible, 0);
    assert.equal(remoteProducts[0].quantity, 0);
    assert.equal(remoteProducts[0].sku, "ZERO-1");
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(Boolean(identity?.giniProductId), true);
  });

  it("updates only price and quantity and preserves Hidden or Visible state", async () => {
    await connectMerchant();
    await recordBackup();
    const hidden = await createProduct({ ibsherId: "HID-1", extras: { stock: 0 } });
    const visible = await createProduct({ ibsherId: "VIS-1", extras: { stock: 7 } });
    await mapCollection();
    remoteProducts = [
      { id: 501, sku: "HID-1", name: "HID-1", description: "Local description", price: 1, quantity: 10, is_visible: 0, category_id: 3, subcategory_id: 12, variants: [] },
      { id: 502, sku: "VIS-1", name: "VIS-1", description: "Local description", price: 1, quantity: 0, is_visible: 1, category_id: 3, subcategory_id: 12, variants: [] },
    ];
    await generatePreview();
    const prepared = await prepareSelected([String(hidden._id), String(visible._id)]);
    assert.equal(prepared.status, 200);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.updatedSuccessCount, 2);
    assert.equal(remoteProducts.find((row) => row.sku === "HID-1").quantity, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "HID-1").is_visible, 0);
    assert.equal(remoteProducts.find((row) => row.sku === "VIS-1").quantity, 7);
    assert.equal(remoteProducts.find((row) => row.sku === "VIS-1").is_visible, 1);
    assert.equal(writes.every((row) => row.method === "PATCH"), true);
  });

  it("creates color-only variants and never recreates JR-PBF27", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createColorProduct({ itemCode: "COLOR-1" });
    await mapCollection();
    await mapColorReady(product);
    await generatePreview();
    const listedReady = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
    assert.equal(listedReady.json.products[0].proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "verified_success", items.json.items[0].reason || items.json.items[0].errorMessage);
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.variantParentsCreatedCount, 1);
    assert.equal(status.json.childVariantsCreatedCount, 2);
    assert.equal(remoteProducts[0].is_visible, 0);

    const jr = await createColorProduct({
      ibsherId: "jr-pbf27",
      itemCode: "JR-PBF27",
    });
    await Product.updateOne(
      { _id: jr._id },
      {
        $set: {
          variants: [
            {
              _id: "jr-var-blue",
              color: { en: "Blue" },
              images: [{ url: "https://cdn.ibsher.com/uploads/products/jr-blue.png", isMain: true }],
              sizes: [{ _id: "jr-size-blue", size: "small", stockQuantity: 10 }],
            },
            {
              _id: "jr-var-black",
              color: { en: "Black" },
              images: [{ url: "https://cdn.ibsher.com/uploads/products/jr-black.png", isMain: true }],
              sizes: [{ _id: "jr-size-black", size: "small", stockQuantity: 10 }],
            },
          ],
        },
      }
    );
    await mapColorReady({ ...jr.toObject(), itemCode: "JR-PBF27", _id: jr._id });
    await GiniVariantSku.deleteMany({ productId: String(jr._id) });
    await GiniVariantSku.create([
      {
        merchantId: "6249",
        platform: "gini",
        productId: String(jr._id),
        variantId: "jr-var-blue",
        sizeId: "jr-size-blue",
        candidateSku: "JR-PBF27-BLUE",
        approvedSku: "JR-PBF27-BLUE",
        status: "approved",
      },
      {
        merchantId: "6249",
        platform: "gini",
        productId: String(jr._id),
        variantId: "jr-var-black",
        sizeId: "jr-size-black",
        candidateSku: "JR-PBF27-BLACK",
        approvedSku: "JR-PBF27-BLACK",
        status: "approved",
      },
    ]);
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(jr._id),
      giniProductId: "698813",
      sku: "JR-PBF27",
      variants: [
        { brownstoreVariantId: "jr-var-blue", brownstoreSizeId: "jr-size-blue", giniVariantId: "180795", sku: "JR-PBF27-BLUE", colorKey: colorKeyFromColor({ en: "Blue" }), mappedColor: "Blue" },
        { brownstoreVariantId: "jr-var-black", brownstoreSizeId: "jr-size-black", giniVariantId: "180796", sku: "JR-PBF27-BLACK", colorKey: colorKeyFromColor({ en: "Black" }), mappedColor: "Black" },
      ],
    });
    remoteProducts.push({
      id: 698813,
      sku: "JR-PBF27",
      name: "Power Bank",
      price: 30000,
      quantity: 20,
      is_visible: 0,
      security_stock: 1,
      category_id: 3,
      subcategory_id: 12,
      variants: [
        {
          id: 180795,
          sku: "JR-PBF27-BLUE",
          price: 30000,
          quantity: 10,
          image: "https://cdn.example/blue.webp",
          attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
        },
        {
          id: 180796,
          sku: "JR-PBF27-BLACK",
          price: 30000,
          quantity: 10,
          image: "https://cdn.example/black.webp",
          attributes: [{ name: "Color", value: "Black", product_attribute_id: 3696 }],
        },
      ],
    });
    const listed = await generatePreview();
    const row = listed.json.products.find((item) => item.sku === "JR-PBF27");
    assert.equal(row.proposedAction, "UP_TO_DATE");
    assert.notEqual(row.proposedAction, "READY_TO_CREATE_COLOR_VARIANTS");
    const blocked = await prepareSelected([String(jr._id)]);
    assert.equal(blocked.status, 409);
  });

  it("updates existing color-only variants through Full Sync without recreating them", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createColorProduct({ itemCode: "COLOR-UPD" });
    await mapCollection();
    await mapColorReady(product);
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "77001",
      sku: "COLOR-UPD",
      variants: [
        { brownstoreVariantId: "var-blue", brownstoreSizeId: "size-blue", giniVariantId: "88001", sku: "COLOR-UPD-BLUE", colorKey: colorKeyFromColor({ en: "Blue" }), mappedColor: "Blue" },
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-black", giniVariantId: "88002", sku: "COLOR-UPD-BLACK", colorKey: colorKeyFromColor({ en: "Black" }), mappedColor: "Black" },
      ],
    });
    remoteProducts = [
      {
        id: 77001,
        sku: "COLOR-UPD",
        name: "Power Bank",
        price: 25000,
        quantity: 8,
        is_visible: 0,
        security_stock: 1,
        category_id: 3,
        subcategory_id: 12,
        variants: [
          {
            id: 88001,
            sku: "COLOR-UPD-BLUE",
            price: 25000,
            quantity: 3,
            image: "https://cdn.example/blue.webp",
            attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
          },
          {
            id: 88002,
            sku: "COLOR-UPD-BLACK",
            price: 25000,
            quantity: 5,
            image: "https://cdn.example/black.webp",
            attributes: [{ name: "Color", value: "Black", product_attribute_id: 3696 }],
          },
        ],
      },
    ];
    remoteVariants = remoteProducts[0].variants;
    await generatePreview();
    const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_UPDATE_COLOR_VARIANTS");
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "verified_success", items.json.items[0].reason || items.json.items[0].errorMessage);
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.variantParentsUpdatedCount, 1);
    assert.equal(status.json.childVariantsUpdatedCount, 2);
    assert.equal(status.json.childVariantsUnchangedCount, 0);
    assert.equal(status.json.variantParentsCreatedCount, 0);
    assert.equal(remoteProducts[0].id, 77001);
    assert.equal(remoteProducts[0].variants[0].id, 88001);
    assert.equal(remoteProducts[0].variants[1].id, 88002);
    assert.equal(remoteProducts[0].is_visible, 0);
    assert.equal(writes.every((row) => row.method === "PATCH"), true);
  });

  it("updates only the changed color variant through Full Sync", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createColorProduct({ itemCode: "COLOR-ONE" });
    await mapCollection();
    await mapColorReady(product);
    await Product.updateOne({ _id: product._id, "variants._id": "var-blue" }, { $set: { "variants.$.sizes.0.stockQuantity": 9 } });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "77011",
      sku: "COLOR-ONE",
      variants: [
        { brownstoreVariantId: "var-blue", brownstoreSizeId: "size-blue", giniVariantId: "88011", sku: "COLOR-ONE-BLUE", colorKey: colorKeyFromColor({ en: "Blue" }), mappedColor: "Blue" },
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-black", giniVariantId: "88012", sku: "COLOR-ONE-BLACK", colorKey: colorKeyFromColor({ en: "Black" }), mappedColor: "Black" },
      ],
    });
    remoteProducts = [
      {
        id: 77011,
        sku: "COLOR-ONE",
        name: "Power Bank",
        price: 30000,
        quantity: 20,
        is_visible: 0,
        security_stock: 1,
        category_id: 3,
        subcategory_id: 12,
        variants: [
          {
            id: 88011,
            sku: "COLOR-ONE-BLUE",
            price: 30000,
            quantity: 10,
            image: "https://cdn.example/blue.webp",
            attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
          },
          {
            id: 88012,
            sku: "COLOR-ONE-BLACK",
            price: 30000,
            quantity: 10,
            image: "https://cdn.example/black.webp",
            attributes: [{ name: "Color", value: "Black", product_attribute_id: 3696 }],
          },
        ],
      },
    ];
    remoteVariants = remoteProducts[0].variants;
    await generatePreview();
    const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_UPDATE_COLOR_VARIANTS");
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "verified_success", items.json.items[0].reason || items.json.items[0].errorMessage);
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.variantParentsUpdatedCount, 1);
    assert.equal(status.json.childVariantsUpdatedCount, 1);
    assert.equal(status.json.childVariantsUnchangedCount, 1);
    assert.equal(remoteProducts[0].variants.find((row) => row.id === 88011).quantity, 9);
    assert.equal(remoteProducts[0].variants.find((row) => row.id === 88012).quantity, 10);
    assert.equal(remoteProducts[0].variants.find((row) => row.id === 88012).price, 30000);
    assert.equal(remoteProducts[0].is_visible, 0);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 1);
    assert.match(String(writes.find((row) => row.method === "PATCH")?.path || ""), /77011/);
    const csv = await call("GET", `/api/admin/platforms/gini/full-sync/export?jobId=${prepared.json.job.id}`);
    assert.equal(csv.status, 200);
    assert.equal(csv.text.includes("updatedVariantIds"), true);
    assert.equal(csv.text.includes("88011"), true);
    assert.equal(csv.text.includes("88012"), true);
  });

  it("rejects stale approved price or stock and missing collection mapping", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    await Product.updateOne({ _id: product._id }, { $set: { price: 222000 } });
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "requires_revalidation");
    assert.equal(writes.length, 0);

    await GiniCollectionMapping.deleteMany({});
    const listed = await generatePreview();
    assert.equal(listed.json.products[0].proposedAction, "BLOCKED");
  });

  it("blocks execution when a previously approved collection mapping becomes stale", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "stale", staleReasons: ["gini_category_unavailable"] } });
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(["blocked", "requires_revalidation"].includes(items.json.items[0].status), true);
    assert.equal(writes.length, 0);
  });

  it("isolates one blocked product and continues with eligible products", async () => {
    await connectMerchant();
    await recordBackup();
    const good = await createProduct({ ibsherId: "GOOD-1" });
    const bad = await createProduct({ ibsherId: "BAD-1" });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(good._id), String(bad._id)]);
    await Product.updateOne({ _id: bad._id }, { $set: { price: 1 } });
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    const statuses = Object.fromEntries(items.json.items.map((row) => [row.sku, row.status]));
    assert.equal(statuses["GOOD-1"], "verified_success");
    assert.equal(["requires_revalidation", "blocked"].includes(statuses["BAD-1"]), true);
  });

  it("protects concurrent Sync One writes and persistent worker ownership", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generatePreview();
    await acquireGiniProductWriteLock({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      sku: "SYNC-1",
      owner: "sync_one:held",
    });
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202, confirmed.raw);
    await waitForGiniFullSyncWorker();
    const job = await call("GET", "/api/admin/platforms/gini/full-sync");
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "blocked", `${job.json.status} ${job.json.lastError} ${items.json.items[0].reason || items.json.items[0].status}`);
    assert.equal(["completed", "completed_with_issues", "failed"].includes(job.json.status), true);
    await resetGiniProductWriteLocks();
    await GiniFullSyncWorkerLock.create({
      merchantId: "6249",
      jobId: "other",
      workerId: "other-worker",
      heartbeatAt: new Date(),
      expiresAt: new Date(Date.now() + 60000),
    });
    await generatePreview();
    const again = await prepareSelected([String(product._id)]);
    assert.equal(again.status, 200);
    const blockedWorker = await confirmPrepared(again);
    assert.equal(blockedWorker.status, 202);
    await waitForGiniFullSyncWorker();
    const owned = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(owned.json.status, "failed");
    assert.match(String(owned.json.lastError || ""), /worker already owns/i);
  });

  it("reconciles timeouts without blindly repeating creates", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generatePreview();
    createMode = "timeout";
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202, confirmed.raw);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(["reconciliation_required", "failed"].includes(items.json.items[0].status), true);
    const posts = writes.filter((row) => row.method === "POST").length;
    const retry = await call("POST", "/api/admin/platforms/gini/full-sync/retry-failed", {
      body: { jobId: prepared.json.job.id, confirm: true },
    });
    if (items.json.items[0].status === "reconciliation_required") {
      assert.equal(retry.status, 409);
      const approvedRetry = await call("POST", "/api/admin/platforms/gini/full-sync/retry-failed", {
        body: { jobId: prepared.json.job.id, confirm: true, acknowledgeReconciliation: true },
      });
      assert.equal(approvedRetry.status, 409);
      assert.equal(writes.filter((row) => row.method === "POST").length, posts);
    }
  });

  it("supports pause, resume, cancel, interruption recovery, CSV export, and dashboard counts", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createProduct({ ibsherId: "SYNC-1" });
    const second = await createProduct({ ibsherId: "SYNC-2" });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(first._id), String(second._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.selectedCount, 2);
    assert.equal(status.json.verifiedSuccessCount + status.json.failedCount + status.json.skippedCount >= 2, true);
    const csv = await call("GET", `/api/admin/platforms/gini/full-sync/export?jobId=${prepared.json.job.id}`);
    assert.equal(csv.status, 200);
    assert.equal(csv.text.includes("SYNC-1"), true);
    assert.equal(csv.text.includes(CLIENT_SECRET), false);

    const job = await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: "preview",
      status: "running",
      selectedCount: 1,
      startedAt: new Date(),
    });
    await GiniFullSyncItem.create({
      merchantId: "6249",
      jobId: String(job._id),
      brownstoreProductId: String(first._id),
      sku: "SYNC-1",
      requestedAction: "READY_TO_CREATE_SIMPLE",
      status: "creating",
    });
    await markInterruptedGiniFullSyncs();
    const interrupted = await GiniFullSyncJob.findById(job._id).lean();
    assert.equal(interrupted.status, "interrupted");
    const item = await GiniFullSyncItem.findOne({ jobId: String(job._id) }).lean();
    assert.equal(item.status, "reconciliation_required");

    const pausedJob = await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: "preview",
      status: "running",
      selectedCount: 1,
    });
    await GiniFullSyncJob.updateOne({ _id: pausedJob._id }, { $set: { pauseRequested: true } });
    const cancelled = await call("POST", "/api/admin/platforms/gini/full-sync/cancel");
    assert.equal([200, 202].includes(cancelled.status) || cancelled.status === 200, true);
  });

  it("stops the job on systemic authentication failure and isolates merchant records", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generatePreview();
    lookupMode = "auth";
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(["failed", "completed_with_issues"].includes(status.json.status), true);
    await GiniFullSyncJob.create({
      merchantId: "9999",
      previewJobId: "other",
      status: "completed",
      selectedCount: 1,
    });
    const history = await call("GET", "/api/admin/platforms/gini/full-sync/history");
    assert.equal(history.json.jobs.every((row) => row.merchantId === "6249"), true);
  });

  it("blocks duplicate SKUs and skips an update that already matches approved values", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createProduct({ ibsherId: "DUP-A", extras: { itemCode: "DUP-SKU" } });
    const second = await createProduct({ ibsherId: "DUP-B", extras: { itemCode: "DUP-SKU" } });
    await mapCollection();
    const listed = await generatePreview();
    const duplicateRows = listed.json.products.filter((row) => row.sku === "DUP-SKU");
    assert.equal(duplicateRows.length, 2);
    assert.equal(duplicateRows.every((row) => row.proposedAction === "BLOCKED"), true);
    const blocked = await prepareSelected([String(first._id), String(second._id)]);
    assert.equal(blocked.status, 409);
    await saveGiniVendorMapping({ groupKey: "dup-sku", productId: String(first._id) });
    const remapped = await generatePreview();
    const selectedRow = remapped.json.products.find((row) => row.brownstoreProductId === String(first._id));
    const otherRow = remapped.json.products.find((row) => row.brownstoreProductId === String(second._id));
    assert.equal(selectedRow.proposedAction, "READY_TO_CREATE_SIMPLE");
    assert.equal(otherRow.proposedAction, "BLOCKED");
    const blockedOther = await prepareSelected([String(second._id)]);
    assert.equal(blockedOther.status, 409);
    await createProduct({ ibsherId: "DUP-C", extras: { itemCode: "DUP-SKU" } });
    const stalePreview = await generatePreview();
    assert.equal(
      stalePreview.json.products.filter((row) => row.sku === "DUP-SKU").every((row) => row.proposedAction === "BLOCKED"),
      true
    );

    await Product.deleteMany({});
    const product = await createProduct({ ibsherId: "MATCH-1", extras: { stock: 4 } });
    remoteProducts = [
      {
        id: 701,
        sku: "MATCH-1",
        name: "MATCH-1",
        description: "Local description",
        price: 1,
        quantity: 1,
        is_visible: 0,
        category_id: 3,
        subcategory_id: 12,
        variants: [],
      },
    ];
    const preview = await generatePreview();
    assert.equal(preview.json.products[0].proposedAction, "READY_TO_UPDATE_SIMPLE");
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    remoteProducts[0].price = prepared.json.preview.products[0].approvedPrice;
    remoteProducts[0].quantity = prepared.json.preview.products[0].approvedStock;
    writes.length = 0;
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "skipped");
    assert.equal(items.json.items[0].reason, "already_up_to_date");
    assert.equal(writes.length, 0);
  });

  it("rejects a changed merchant identity or modified execution manifest", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "SYNC-1" });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    await GiniFullSyncJob.updateOne({ _id: prepared.json.job.id }, { $set: { manifestFingerprint: "tampered" } });
    const tampered = await confirmPrepared(prepared);
    assert.equal(tampered.status, 409);
    assert.equal(writes.length, 0);

    const fresh = await prepareSelected([String(product._id)]);
    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: "9999" } });
    const mismatched = await confirmPrepared(fresh);
    assert.equal(mismatched.status, 409);
    assert.equal(writes.length, 0);
  });

  it("pauses, resumes, and cancels without duplicating writes", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createProduct({ ibsherId: "PAUSE-1" });
    const second = await createProduct({ ibsherId: "PAUSE-2" });
    await mapCollection();
    await generatePreview();
    setGiniFullSyncSleep(() => new Promise((resolve) => setTimeout(resolve, 250)));
    const prepared = await prepareSelected([String(first._id), String(second._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const paused = await call("POST", "/api/admin/platforms/gini/full-sync/pause");
    assert.equal(paused.status, 200);
    await waitForGiniFullSyncWorker();
    const pausedStatus = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(["paused", "completed", "completed_with_issues"].includes(pausedStatus.json.status), true);
    if (pausedStatus.json.status === "paused") {
      const resumed = await call("POST", "/api/admin/platforms/gini/full-sync/resume");
      assert.equal(resumed.status, 202);
      await waitForGiniFullSyncWorker();
    }
    const afterResume = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(["completed", "completed_with_issues"].includes(afterResume.json.status), true);
    const posts = writes.filter((row) => row.method === "POST").length;
    assert.equal(posts, 2);

    await Product.deleteMany({});
    remoteProducts = [];
    const cancelFirst = await createProduct({ ibsherId: "CAN-1" });
    const cancelSecond = await createProduct({ ibsherId: "CAN-2" });
    await generatePreview();
    const cancelPrepared = await prepareSelected([String(cancelFirst._id), String(cancelSecond._id)]);
    const cancelConfirmed = await confirmPrepared(cancelPrepared);
    assert.equal(cancelConfirmed.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 40));
    const cancelled = await call("POST", "/api/admin/platforms/gini/full-sync/cancel");
    assert.equal(cancelled.status, 200);
    await waitForGiniFullSyncWorker();
    const cancelStatus = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(["cancelled", "completed", "completed_with_issues"].includes(cancelStatus.json.status), true);
    const cancelItems = await call("GET", `/api/admin/platforms/gini/full-sync/items?jobId=${cancelPrepared.json.job.id}`);
    assert.equal(cancelItems.json.items.length, 2);
  });

  it("records partial variant failure without deleting the Hidden parent", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createColorProduct({ itemCode: "COLOR-1" });
    await mapCollection();
    await mapColorReady(product);
    await generatePreview();
    createMode = "variant_fail";
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(["partial_failure", "reconciliation_required", "failed"].includes(items.json.items[0].status), true);
    if (remoteProducts[0]) assert.equal(remoteProducts[0].is_visible, 0);
    assert.equal(writes.some((row) => row.method === "DELETE"), false);
  });

  it("signs sequential multipart creates independently, including different image payloads and LF descriptions", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createProduct({
      ibsherId: "SEQ-1",
      extras: { description: "First line\nSecond line", stock: 1 },
    });
    const second = await createProduct({
      ibsherId: "SEQ-2",
      extras: { description: "Other line\nMore text", stock: 0 },
    });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(first._id), String(second._id)]);
    assert.equal(prepared.status, 200);
    assert.equal(prepared.json.preview.products.every((row) => row.proposedVisibility === 0), true);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.createdSuccessCount, 2, status.json.lastError);
    assert.equal(signedCreates.length, 2);
    assert.equal(signedCreates.every((row) => row.matches), true);
    assert.notEqual(signedCreates[0].signature, signedCreates[1].signature);
    assert.notEqual(signedCreates[0].fileHashes.join(","), "");
    assert.equal(remoteProducts.every((row) => row.is_visible === 0), true);
  });

  it("stops the worker on a second-create invalid_signature and leaves later items pending", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createProduct({ ibsherId: "STOP-1" });
    const second = await createProduct({ ibsherId: "STOP-2" });
    const third = await createProduct({ ibsherId: "STOP-3" });
    await mapCollection();
    await generatePreview();
    createMode = "invalid_signature_second";
    const prepared = await prepareSelected([String(first._id), String(second._id), String(third._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(status.json.status, "failed");
    assert.equal(status.json.createdSuccessCount, 1);
    assert.equal(status.json.reconciliationRequiredCount, 1);
    assert.equal(status.json.pendingCount, 1);
    const success = items.json.items.find((row) => row.status === "verified_success");
    const uncertain = items.json.items.find((row) => row.status === "reconciliation_required");
    const pending = items.json.items.find((row) => row.status === "pending");
    assert.equal(Boolean(success), true);
    assert.equal(uncertain.reason, "invalid_signature");
    assert.equal(Boolean(pending), true);
    const posts = writes.filter((row) => row.method === "POST" && row.path === "/api/v2.0/third-party/products").length;
    const reused = await confirmPrepared(prepared);
    assert.equal(reused.status, 409);
    const retry = await call("POST", "/api/admin/platforms/gini/full-sync/retry-failed", {
      body: { jobId: prepared.json.job.id, confirm: true, acknowledgeReconciliation: true },
    });
    assert.equal(retry.status, 409);
    assert.equal(writes.filter((row) => row.method === "POST" && row.path === "/api/v2.0/third-party/products").length, posts);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: success.brownstoreProductId }).lean();
    assert.equal(Boolean(identity?.giniProductId), true);
  });

  it("reconciles uncertain creates from read-only lookups and never treats a failed lookup as absence", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "REC-1", extras: { stock: 1 } });
    await mapCollection();
    await generatePreview();
    createMode = "invalid_signature_second";
    createCalls = 1;
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    lookupMode = "failed";
    const failedLookup = await call("POST", "/api/admin/platforms/gini/full-sync/reconcile", {
      body: { jobId: prepared.json.job.id, confirm: true },
    });
    assert.equal(failedLookup.status, 200);
    let items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "reconciliation_required");
    assert.equal(items.json.items[0].reason, "remote_lookup_failed");
    lookupMode = "ok";
    const absent = await call("POST", "/api/admin/platforms/gini/full-sync/reconcile", {
      body: { jobId: prepared.json.job.id, confirm: true },
    });
    assert.equal(absent.status, 200);
    items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].reason, "verified_absent_awaiting_retry_approval");
    const ackOnly = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
      body: { jobId: prepared.json.job.id, confirm: true, acknowledgeReconciliation: true },
    });
    assert.equal(ackOnly.status, 409);
    const noAbsentApproval = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
      body: { jobId: prepared.json.job.id, confirm: true, approveRecovery: true },
    });
    assert.equal(noAbsentApproval.status, 409);
    createMode = "success";
    const recovered = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
      body: {
        jobId: prepared.json.job.id,
        confirm: true,
        approveRecovery: true,
        approveRetryAbsentCreates: true,
      },
    });
    assert.equal(recovered.status, 202, recovered.raw);
    await waitForGiniFullSyncWorker();
    items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "verified_success");
  });

  it("reconciles a matching remote create without posting again", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "MATCH-1", extras: { stock: 1 } });
    await mapCollection();
    await generatePreview();
    createMode = "invalid_signature_second";
    createCalls = 1;
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const itemsBefore = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    remoteProducts = [
      {
        id: 9100,
        sku: "MATCH-1",
        name: "MATCH-1",
        description: "Local description",
        price: itemsBefore.json.items[0].approvedPrice,
        quantity: 1,
        is_visible: 0,
        category_id: 3,
        subcategory_id: 12,
        image: "https://cdn.example/cover.jpg",
        images: ["https://cdn.example/cover.jpg"],
        variants: [],
      },
    ];
    const posts = writes.filter((row) => row.method === "POST").length;
    const reconciled = await call("POST", "/api/admin/platforms/gini/full-sync/reconcile", {
      body: { jobId: prepared.json.job.id, confirm: true },
    });
    assert.equal(reconciled.status, 200);
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "verified_success");
    assert.equal(items.json.items[0].verifiedRemoteId, "9100");
    assert.equal(writes.filter((row) => row.method === "POST").length, posts);
  });

  it("keeps a mismatched remote create blocked for administrator review", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "MISS-1", extras: { stock: 1 } });
    await mapCollection();
    await generatePreview();
    createMode = "invalid_signature_second";
    createCalls = 1;
    const prepared = await prepareSelected([String(product._id)]);
    await confirmPrepared(prepared);
    await waitForGiniFullSyncWorker();
    remoteProducts = [
      {
        id: 9200,
        sku: "MISS-1",
        name: "MISS-1",
        price: 1,
        quantity: 99,
        is_visible: 1,
        category_id: 3,
        subcategory_id: 12,
        variants: [],
      },
    ];
    await call("POST", "/api/admin/platforms/gini/full-sync/reconcile", {
      body: { jobId: prepared.json.job.id, confirm: true },
    });
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "reconciliation_required");
    assert.equal(items.json.items[0].reason, "remote_mismatch_requires_review");
    const recover = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
      body: { jobId: prepared.json.job.id, confirm: true, approveRecovery: true, approveRetryAbsentCreates: true },
    });
    assert.equal(recover.status, 409);
  });

  it("rejects terminal-job recovery, retry, resume, cancel, and consumed confirmation without remote writes", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "TERM-1", extras: { stock: 1 } });
    await mapCollection();
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.status, "completed");
    assert.equal(status.json.terminal, true);
    assert.equal(status.json.recoveryRequired, false);
    assert.equal(status.json.confirmationConsumed, true);
    assert.equal(typeof status.json.totalDurationMs, "number");
    assert.equal(typeof status.json.activeProcessingMs, "number");
    const writesBefore = writes.length;
    const recover = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
      body: { jobId: prepared.json.job.id, confirm: true, approveRecovery: true, approveRetryAbsentCreates: true },
    });
    assert.equal(recover.status, 409);
    assert.equal(recover.json.code, "terminal_job");
    const retry = await call("POST", "/api/admin/platforms/gini/full-sync/retry-failed", {
      body: { jobId: prepared.json.job.id, confirm: true },
    });
    assert.equal(retry.status, 409);
    assert.equal(["terminal_job", "nothing_to_retry"].includes(retry.json.code), true);
    const resume = await call("POST", "/api/admin/platforms/gini/full-sync/resume");
    assert.equal(resume.status, 409);
    const cancel = await call("POST", "/api/admin/platforms/gini/full-sync/cancel");
    assert.equal(cancel.status, 409);
    assert.equal(cancel.json.code, "terminal_job");
    const pause = await call("POST", "/api/admin/platforms/gini/full-sync/pause");
    assert.equal(pause.status, 409);
    const reconcile = await call("POST", "/api/admin/platforms/gini/full-sync/reconcile", {
      body: { jobId: prepared.json.job.id, confirm: true },
    });
    assert.equal(reconcile.status, 409);
    const reused = await confirmPrepared(prepared);
    assert.equal(reused.status, 409);
    const refreshed = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(refreshed.json.status, "completed");
    const csv = await call("GET", `/api/admin/platforms/gini/full-sync/export?jobId=${prepared.json.job.id}`);
    assert.equal(csv.status, 200);
    assert.equal(csv.text.includes("TERM-1"), true);
    const history = await call("GET", "/api/admin/platforms/gini/full-sync/history");
    assert.equal(history.status, 200);
    assert.equal(history.json.jobs[0].status, "completed");
    assert.equal(history.json.jobs[0].confirmationConsumed, true);
    assert.equal(writes.length, writesBefore);
    const confirmation = await GiniFullSyncConfirmation.findOne({ jobId: prepared.json.job.id }).lean();
    assert.equal(Boolean(confirmation?.consumedAt), true);
  });

  it("does not reuse a completed preview or convert a stale create into an update", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await createProduct({ ibsherId: "STALE-1", extras: { stock: 2 } });
    await mapCollection();
    const listed = await generatePreview();
    assert.equal(listed.json.products[0].proposedAction, "READY_TO_CREATE_SIMPLE");
    const prepared = await prepareSelected([String(product._id)]);
    await confirmPrepared(prepared);
    await waitForGiniFullSyncWorker();
    const posts = writes.filter((row) => row.method === "POST").length;
    const patches = writes.filter((row) => row.method === "PATCH").length;
    const staleList = await call("GET", "/api/admin/platforms/gini/full-sync/products?limit=25");
    assert.equal(staleList.json.previewJob.stale, true);
    assert.equal(staleList.json.counts.eligibleCount, 0);
    assert.equal(staleList.json.products[0].eligible, false);
    const stalePrepare = await prepareSelected([String(product._id)]);
    assert.equal(stalePrepare.status, 409);
    assert.equal(stalePrepare.json.code, "stale_preview");
    const fresh = await generatePreview();
    assert.equal(fresh.json.products[0].proposedAction, "UP_TO_DATE");
    const freshList = await call("GET", "/api/admin/platforms/gini/full-sync/products?limit=25");
    assert.equal(freshList.json.previewJob.stale, false);
    assert.equal(freshList.json.products[0].proposedAction, "UP_TO_DATE");
    assert.equal(freshList.json.products[0].eligible, false);
    const freshPrepare = await prepareSelected([String(product._id)]);
    assert.equal(freshPrepare.status, 409);
    assert.equal(writes.filter((row) => row.method === "POST").length, posts);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, patches);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(Boolean(identity?.giniProductId), true);
  });

  it("preserves original failure history and retries a verified-absent create only after approval", async () => {
    await connectMerchant();
    await recordBackup();
    const first = await createProduct({ ibsherId: "HIST-1", extras: { stock: 1 } });
    const second = await createProduct({ ibsherId: "HIST-2", extras: { stock: 1 } });
    await mapCollection();
    await generatePreview();
    createMode = "invalid_signature_second";
    const prepared = await prepareSelected([String(first._id), String(second._id)]);
    await confirmPrepared(prepared);
    await waitForGiniFullSyncWorker();
    const failedStatus = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(failedStatus.json.status, "failed");
    assert.equal(failedStatus.json.failedRequests >= 1, true);
    const firstIdentity = await GiniProductIdentity.findOne({ brownstoreProductId: String(first._id) }).lean();
    const firstRemoteId = firstIdentity?.giniProductId;
    assert.equal(Boolean(firstRemoteId), true);
    const attemptsBefore = await GiniSyncOneAttempt.find({}).lean();
    createMode = "success";
    const recovered = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
      body: {
        jobId: prepared.json.job.id,
        confirm: true,
        approveRecovery: true,
        approveRetryAbsentCreates: true,
      },
    });
    assert.equal(recovered.status, 202, recovered.raw);
    await waitForGiniFullSyncWorker();
    const completed = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(completed.json.status, "completed");
    assert.equal(completed.json.failedRequests >= 1, true);
    const firstAfter = await GiniProductIdentity.findOne({ brownstoreProductId: String(first._id) }).lean();
    assert.equal(firstAfter.giniProductId, firstRemoteId);
    const attemptsAfter = await GiniSyncOneAttempt.find({}).lean();
    assert.equal(attemptsAfter.length > attemptsBefore.length, true);
    assert.equal(
      attemptsAfter.some((row) => row.requestStatus === "failed" || String(row.errorMessage || "").toLowerCase().includes("signature")),
      true
    );
    const postsForFirst = writes.filter((row) => row.method === "POST" && row.path === "/api/v2.0/third-party/products").length;
    assert.equal(postsForFirst, 3);
    const locks = await GiniFullSyncWorkerLock.countDocuments({});
    const writeLocks = await GiniProductWriteLock.countDocuments({});
    assert.equal(locks, 0);
    assert.equal(writeLocks, 0);
  });

  async function seedExistingColorUpdate({ itemCode, giniProductId, blueId, blackId, blueQty = 10, blackQty = 10, remoteBlueQty = 10, remoteBlackQty = 10 }) {
    const product = await createColorProduct({ itemCode });
    await mapCollection();
    await mapColorReady(product);
    if (blueQty !== 10) {
      await Product.updateOne({ _id: product._id, "variants._id": "var-blue" }, { $set: { "variants.$.sizes.0.stockQuantity": blueQty } });
    }
    if (blackQty !== 10) {
      await Product.updateOne({ _id: product._id, "variants._id": "var-black" }, { $set: { "variants.$.sizes.0.stockQuantity": blackQty } });
    }
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId,
      sku: itemCode,
      variants: [
        { brownstoreVariantId: "var-blue", brownstoreSizeId: "size-blue", giniVariantId: blueId, sku: `${itemCode}-BLUE`, colorKey: colorKeyFromColor({ en: "Blue" }), mappedColor: "Blue" },
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-black", giniVariantId: blackId, sku: `${itemCode}-BLACK`, colorKey: colorKeyFromColor({ en: "Black" }), mappedColor: "Black" },
      ],
    });
    remoteProducts = [
      {
        id: Number(giniProductId),
        sku: itemCode,
        name: "Power Bank",
        price: 30000,
        quantity: remoteBlueQty + remoteBlackQty,
        is_visible: 0,
        security_stock: 1,
        category_id: 3,
        subcategory_id: 12,
        image: "https://cdn.example/blue.webp",
        images: ["https://cdn.example/blue.webp", "https://cdn.example/black.webp"],
        variants: [
          {
            id: Number(blueId),
            sku: `${itemCode}-BLUE`,
            price: 30000,
            quantity: remoteBlueQty,
            image: "https://cdn.example/blue.webp",
            attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
          },
          {
            id: Number(blackId),
            sku: `${itemCode}-BLACK`,
            price: 30000,
            quantity: remoteBlackQty,
            image: "https://cdn.example/black.webp",
            attributes: [{ name: "Color", value: "Black", product_attribute_id: 3696 }],
          },
        ],
      },
    ];
    remoteVariants = remoteProducts[0].variants;
    return product;
  }

  it("counts an entirely unchanged color-variant product as unchanged children", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await seedExistingColorUpdate({
      itemCode: "COLOR-SAME",
      giniProductId: "77021",
      blueId: "88021",
      blackId: "88022",
      remoteBlueQty: 9,
    });
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    remoteProducts[0].variants[0].quantity = 10;
    remoteProducts[0].quantity = 20;
    remoteVariants = remoteProducts[0].variants;
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(items.json.items[0].status, "skipped");
    assert.equal(items.json.items[0].reason, "already_up_to_date");
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.variantParentsUpdatedCount, 0);
    assert.equal(status.json.childVariantsUpdatedCount, 0);
    assert.equal(status.json.childVariantsUnchangedCount, 2);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 0);
  });

  it("counts a zero-stock variant mutation without counting the unchanged sibling", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await seedExistingColorUpdate({
      itemCode: "COLOR-ZERO",
      giniProductId: "77031",
      blueId: "88031",
      blackId: "88032",
      blackQty: 0,
      remoteBlackQty: 4,
    });
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.variantParentsUpdatedCount, 1);
    assert.equal(status.json.childVariantsUpdatedCount, 1);
    assert.equal(status.json.childVariantsUnchangedCount, 1);
    assert.equal(remoteProducts[0].variants.find((row) => row.id === 88032).quantity, 0);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 1);
  });

  it("counts only verified mutations after a partial variant failure", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await seedExistingColorUpdate({
      itemCode: "COLOR-PART",
      giniProductId: "77041",
      blueId: "88041",
      blackId: "88042",
      blueQty: 9,
      blackQty: 8,
    });
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    patchMode = "fail_second";
    const confirmed = await confirmPrepared(prepared);
    assert.equal(confirmed.status, 202);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", "/api/admin/platforms/gini/full-sync/items");
    assert.equal(["partial_failure", "reconciliation_required", "failed"].includes(items.json.items[0].status), true);
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.childVariantsUpdatedCount, 1);
    assert.equal(status.json.variantParentsUpdatedCount, 0);
    const csv = await call("GET", `/api/admin/platforms/gini/full-sync/export?jobId=${prepared.json.job.id}`);
    assert.equal(csv.text.includes("88041") || csv.text.includes("88042"), true);
  });

  it("reconciles a verified variant update from stored attempt evidence", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await seedExistingColorUpdate({
      itemCode: "COLOR-REC",
      giniProductId: "77051",
      blueId: "88051",
      blackId: "88052",
      blueQty: 9,
      remoteBlueQty: 9,
    });
    const job = await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: "preview-rec",
      status: "interrupted",
      selectedCount: 1,
      startedAt: new Date(),
    });
    const attempt = await GiniSyncOneAttempt.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      remoteProductId: "77051",
      sku: "COLOR-REC",
      operation: "update_variants",
      requestStatus: "verified_success",
      verificationEvidence: {
        applied: [{ variant_id: 88051, price: 30000, quantity: 9 }],
        checks: {
          variants: [
            { giniVariantId: "88051", found: true, priceOk: true, quantityOk: true },
            { giniVariantId: "88052", found: true, priceOk: true, quantityOk: true },
          ],
        },
      },
    });
    await GiniFullSyncItem.create({
      merchantId: "6249",
      jobId: String(job._id),
      brownstoreProductId: String(product._id),
      sku: "COLOR-REC",
      requestedAction: "READY_TO_UPDATE_COLOR_VARIANTS",
      status: "reconciliation_required",
      syncOneAttemptId: String(attempt._id),
    });
    const reconciled = await call("POST", "/api/admin/platforms/gini/full-sync/reconcile", {
      body: { jobId: String(job._id), confirm: true },
    });
    assert.equal(reconciled.status, 200, reconciled.raw);
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.childVariantsUpdatedCount, 1);
    assert.equal(status.json.childVariantsUnchangedCount, 1);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 0);
  });

  it("recovers a remaining variant mutation without double-counting the earlier success", async () => {
    await connectMerchant();
    await recordBackup();
    const product = await seedExistingColorUpdate({
      itemCode: "COLOR-RCV",
      giniProductId: "77061",
      blueId: "88061",
      blackId: "88062",
      blueQty: 9,
      blackQty: 8,
      remoteBlueQty: 9,
      remoteBlackQty: 10,
    });
    await generatePreview();
    const prepared = await prepareSelected([String(product._id)]);
    assert.equal(prepared.status, 200);
    const jobId = prepared.json.job.id;
    await GiniFullSyncJob.updateOne({ _id: jobId }, { $set: { status: "interrupted" } });
    await GiniFullSyncItem.updateOne(
      { jobId, brownstoreProductId: String(product._id) },
      { $set: { status: "pending", updatedVariantIds: ["88061"], unchangedVariantIds: ["88062"] } }
    );
    const recovered = await call("POST", "/api/admin/platforms/gini/full-sync/recover", {
      body: { jobId, confirm: true, approveRecovery: true },
    });
    assert.equal(recovered.status, 202, recovered.raw);
    await waitForGiniFullSyncWorker();
    const items = await call("GET", `/api/admin/platforms/gini/full-sync/items?jobId=${jobId}`);
    assert.equal(items.json.items[0].status, "verified_success", items.json.items[0].reason || items.json.items[0].errorMessage);
    assert.deepEqual([...(items.json.items[0].updatedVariantIds || [])].sort(), ["88061", "88062"]);
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.childVariantsUpdatedCount, 2);
    assert.equal(status.json.childVariantsUnchangedCount, 0);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 1);
  });

  it("preserves historical completed job counters when mutation evidence is missing", async () => {
    await connectMerchant();
    const job = await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: "preview-hist",
      status: "completed",
      selectedCount: 1,
      variantParentsUpdatedCount: 1,
      childVariantsUpdatedCount: 2,
      verifiedSuccessCount: 1,
      startedAt: new Date(),
      finishedAt: new Date(),
    });
    await GiniFullSyncItem.create({
      merchantId: "6249",
      jobId: String(job._id),
      brownstoreProductId: "hist-product",
      sku: "COLOR-HIST",
      requestedAction: "READY_TO_UPDATE_COLOR_VARIANTS",
      status: "verified_success",
      verifiedVariantIds: ["88071", "88072"],
    });
    const status = await call("GET", "/api/admin/platforms/gini/full-sync");
    assert.equal(status.json.childVariantsUpdatedCount, 2);
    const stored = await GiniFullSyncJob.findById(job._id).lean();
    assert.equal(stored.childVariantsUpdatedCount, 2);
    const history = await call("GET", "/api/admin/platforms/gini/full-sync/history");
    assert.equal(history.json.jobs.some((row) => row.id === String(job._id) && row.childVariantsUpdatedCount === 2), true);
  });
});
