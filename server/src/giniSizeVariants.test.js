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
import { GiniSizeMapping } from "./models/GiniSizeMapping.js";
import { GiniAttributeSnapshot } from "./models/GiniAttributeSnapshot.js";
import { GiniVariantSku } from "./models/GiniVariantSku.js";
import { GiniSyncOnePreview } from "./models/GiniSyncOnePreview.js";
import { GiniSyncOneAttempt } from "./models/GiniSyncOneAttempt.js";
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { saveGiniSizeMapping } from "./services/giniVariantMapping.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { resetGiniSyncOneVariantUpdateLocks } from "./services/giniSyncOneUpdateVariants.js";
import { waitForGiniFullSyncPreviewWorker } from "./services/giniFullSyncPreview.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { compareVariantImageIntegrity, setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { colorKeyFromColor, planProductVariants, sizeKeyFromSize } from "./utils/giniVariantPlan.js";
import { resolveExistingVariantIdentities } from "./services/giniVariantIdentity.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-size-variants-secret";

const CLIENT_ID = "gini-size-client-id-9f3c";
const CLIENT_SECRET = "gini-size-client-secret-not-for-browser-aa11";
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
let remoteParent = null;
let includeSizeAttribute = true;
let imageIntegrityMode = "match";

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
    async arrayBuffer() {
      return PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
    },
  };
}

function attributesPayload() {
  const rows = [{ id: 3696, name: "Color", type: "color", values: ["Blue", "Black", "Purple"] }];
  if (includeSizeAttribute) rows.push({ id: 4401, name: "Size", type: "select", values: ["S", "M", "L"] });
  return rows;
}

function parentState() {
  if (!remoteParent) return null;
  return {
    ...remoteParent,
    price: remoteVariants.length ? Math.min(...remoteVariants.map((row) => Number(row.price))) : remoteParent.price,
    quantity: remoteVariants.reduce((sum, row) => sum + Number(row.quantity), 0),
    variants: remoteVariants,
  };
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    methods.push(method);
    const parsed = new URL(url);
    if (method !== "GET") writes.push({ method, path: parsed.pathname, body: options?.body || "" });
    if (parsed.pathname.endsWith("/ping")) {
      return mockResponse(200, { data: { ok: true, merchant: { id: 6249, business_name: "Brown Store" }, signature: { version: 2 } } });
    }
    if (parsed.pathname.endsWith("/profile")) return mockResponse(200, { data: { id: 6249, business_name: "Brown Store" } });
    if (parsed.pathname.endsWith("/categories")) {
      return mockResponse(200, {
        data: [{ id: 3, name: "Electronics", slug: "electronics", is_active: 1, subcategories: [{ id: 12, name: "Audio", slug: "audio", is_active: 1 }] }],
      });
    }
    if (parsed.pathname.endsWith("/attributes")) return mockResponse(200, attributesPayload());
    const attributeDetail = parsed.pathname.match(/\/attributes\/([^/]+)$/);
    if (attributeDetail) {
      const found = attributesPayload().find((row) => String(row.id) === decodeURIComponent(attributeDetail[1]));
      return mockResponse(200, { data: found || attributesPayload()[0] });
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteParent && (!sku || remoteParent.sku === sku) ? [parentState()] : remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variantList = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variantList) {
      return mockResponse(200, { data: remoteVariants, meta: { current_page: 1, last_page: 1, total: remoteVariants.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteParent && String(remoteParent.id) === decodeURIComponent(detail[1]) ? parentState() : remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: found });
    }
    if (method === "POST" && parsed.pathname === "/api/v2.0/third-party/products") {
      const form = options.body;
      remoteParent = {
        id: 9101,
        name: form?.get?.("name") || "Watch",
        sku: form?.get?.("sku") || "WATCH-1",
        description: form?.get?.("description") || "Local description",
        price: Number(form?.get?.("price") || 0),
        quantity: Number(form?.get?.("quantity") || 0),
        security_stock: Number(form?.get?.("security_stock") || 1),
        category_id: Number(form?.get?.("category_id") || 3),
        subcategory_id: Number(form?.get?.("subcategory_id") || 12),
        is_visible: 0,
        image: "https://cdn.example/cover.jpg",
        images: ["https://cdn.example/cover.jpg"],
        variants: [],
      };
      remoteProducts = [remoteParent];
      return mockResponse(201, { data: remoteParent });
    }
    if (method === "POST" && variantList) {
      const form = options.body;
      const created = [];
      for (let index = 0; form?.get?.(`variants[${index}][sku]`); index += 1) {
        const attributes = [];
        for (let attr = 0; form.get(`variants[${index}][attributes][${attr}][attribute_id]`); attr += 1) {
          const attributeId = Number(form.get(`variants[${index}][attributes][${attr}][attribute_id]`));
          attributes.push({
            product_attribute_id: attributeId,
            value: form.get(`variants[${index}][attributes][${attr}][value]`),
            name: attributeId === 4401 ? "Size" : "Color",
          });
        }
        created.push({
          id: 501 + index,
          product_id: 9101,
          image: `https://cdn.example/variant-${index}.jpg`,
          sku: form.get(`variants[${index}][sku]`),
          price: Number(form.get(`variants[${index}][price]`)),
          quantity: Number(form.get(`variants[${index}][quantity]`)),
          attributes,
        });
      }
      remoteVariants = created;
      if (remoteParent) remoteParent = { ...remoteParent, ...parentState() };
      return mockResponse(200, { data: { created: created.length, updated: 0, variants: remoteVariants } });
    }
    const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
    if (method === "PATCH" && stock) {
      const body = options?.body ? JSON.parse(options.body) : {};
      const variant = remoteVariants.find((row) => String(row.id) === String(body.variant_id));
      if (!variant) return mockResponse(404, { message: "Variant not found." });
      if (body.price != null) variant.price = body.price;
      if (body.quantity != null) variant.quantity = body.quantity;
      return mockResponse(200, { data: parentState() });
    }
    if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
    return mockResponse(404, { error: "not found" });
  });
  setGiniImageFetch(async (url) => {
    const bytes = String(url).includes("black") ? BLACK_PNG : String(url).includes("blue") ? BLUE_PNG : PNG;
    return {
      status: 200,
      headers: { get(name) { return String(name || "").toLowerCase() === "content-type" ? "image/png" : null; } },
      async text() { return ""; },
      async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
    };
  });
  setGiniImageIntegrityFetch(async (url) => {
    if (imageIntegrityMode === "fail") {
      return { status: 500, async arrayBuffer() { return new ArrayBuffer(0); } };
    }
    const bytes = imageIntegrityMode === "mismatch" && String(url).includes("variant") ? BLACK_PNG : PNG;
    return {
      status: 200,
      headers: { get() { return "image/png"; } },
      async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
    };
  });
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
}

async function snapshotAttributes() {
  await GiniAttributeSnapshot.findOneAndUpdate(
    { merchantId: "6249" },
    { merchantId: "6249", attributes: attributesPayload().map((row) => ({ ...row, id: String(row.id) })), colorAttributeId: "3696" },
    { upsert: true }
  );
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function createSizeOnlyProduct(extras = {}) {
  return Product.create({
    ibsherId: extras.ibsherId || "watch-size",
    itemCode: extras.itemCode || "WATCH-SIZE",
    name: { en: extras.name || "Size Watch" },
    description: { en: "Local description" },
    price: extras.price ?? 30000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Power Banks" } },
    brand: { _id: "brand-1", name: { en: "Joyroom" } },
    createdBy: { _id: "vendor-a", name: "Brown Store" },
    variants: extras.variants || [
      {
        _id: "var-black",
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
        sizes: [
          { _id: "size-s", size: "S", stockQuantity: extras.smallStock ?? 2, price: extras.smallPrice },
          { _id: "size-m", size: "M", stockQuantity: extras.mediumStock ?? 0, price: extras.mediumPrice },
        ],
      },
    ],
  });
}

async function createColorSizeProduct(extras = {}) {
  return Product.create({
    ibsherId: extras.ibsherId || "watch-combo",
    itemCode: extras.itemCode || "WATCH-COMBO",
    name: { en: extras.name || "Combo Watch" },
    description: { en: "Local description" },
    price: extras.price ?? 30000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Power Banks" } },
    brand: { _id: "brand-1", name: { en: "Joyroom" } },
    createdBy: { _id: "vendor-a", name: "Brown Store" },
    variants: extras.variants || [
      {
        _id: "var-blue",
        color: { en: "Blue" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
        sizes: [
          { _id: "blue-s", size: "S", stockQuantity: 2 },
          { _id: "blue-m", size: "M", stockQuantity: 3 },
        ],
      },
      {
        _id: "var-black",
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
        sizes: [{ _id: "black-m", size: "M", stockQuantity: 4 }],
      },
    ],
  });
}

async function approveSkus(product, rows) {
  await GiniVariantSku.create(
    rows.map((row) => ({
      merchantId: "6249",
      platform: "gini",
      productId: String(product._id),
      variantId: row.variantId,
      sizeId: row.sizeId,
      candidateSku: row.sku,
      approvedSku: row.sku,
      status: "approved",
    }))
  );
}

async function mapSizeReady(product, { sizes = true, colors = false } = {}) {
  await mapCollection();
  await snapshotAttributes();
  if (colors) {
    await GiniColorMapping.create([
      { merchantId: "6249", platform: "gini", colorKey: colorKeyFromColor({ en: "Blue" }), giniAttributeId: "3696", giniColorValue: "Blue", status: "active" },
      { merchantId: "6249", platform: "gini", colorKey: colorKeyFromColor({ en: "Black" }), giniAttributeId: "3696", giniColorValue: "Black", status: "active" },
    ]);
  }
  if (sizes && includeSizeAttribute) {
    await GiniSizeMapping.create([
      { merchantId: "6249", platform: "gini", sizeKey: "s", sourceSize: "S", giniAttributeId: "4401", giniSizeValue: "S", status: "active" },
      { merchantId: "6249", platform: "gini", sizeKey: "m", sourceSize: "M", giniAttributeId: "4401", giniSizeValue: "M", status: "active" },
    ]);
  }
  const plan = planProductVariants(product.toObject());
  await approveSkus(
    product,
    plan.rows.map((row) => ({
      variantId: row.variantId,
      sizeId: row.sizeId,
      sku: `${product.itemCode}-${row.variantId}-${row.sizeId}`,
    }))
  );
}

function createApprovals(previewId) {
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
  };
}

function updateApprovals(previewId) {
  return {
    previewId,
    confirm: true,
    acknowledgeNoCreate: true,
    acknowledgeVisibilityUnchanged: true,
    acknowledgePreserveVariants: true,
    acknowledgeNoCommissionRule: true,
  };
}

describe("Gini size-only and color-size variants", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-size-variants"));
    const user = await User.create({
      email: "gini-size-variants@brownstore.test",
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
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    methods.length = 0;
    writes.length = 0;
    remoteProducts = [];
    remoteVariants = [];
    remoteParent = null;
    includeSizeAttribute = true;
    imageIntegrityMode = "match";
    resetGiniSyncOneLocks();
    resetGiniSyncOneVariantUpdateLocks();
    setGiniFetch(null);
    setGiniImageFetch(null);
    setGiniImageIntegrityFetch(null);
    await waitForGiniFullSyncPreviewWorker();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniColorMapping.deleteMany({}),
      GiniSizeMapping.deleteMany({}),
      GiniAttributeSnapshot.deleteMany({}),
      GiniVariantSku.deleteMany({}),
      GiniSyncOnePreview.deleteMany({}),
      GiniSyncOneAttempt.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
      GiniFullSyncPreviewJob.deleteMany({}),
      GiniFullSyncPreviewResult.deleteMany({}),
      GiniCategorySnapshot.deleteMany({}),
    ]);
    await Partner.create([{ slug: "gini", name: "Gini", isActive: true }]);
  });

  it("lists four color groups and six sellable variants for the sparse watch shape", async () => {
    await connectMerchant();
    const product = await Product.create({
      ibsherId: "watch-ecb",
      itemCode: "ECB-40BK-1ADF",
      name: { en: "Watch" },
      description: { en: "Local description" },
      price: 332000,
      isActive: true,
      category: { _id: "cat-1", name: { en: "Electronics" } },
      subCategory: { _id: "sub-1", name: { en: "Audio" } },
      collectionName: { _id: "col-1", name: { en: "Power Banks" } },
      brand: { _id: "brand-1", name: { en: "Joyroom" } },
      createdBy: { _id: "vendor-a", name: "Brown Store" },
      variants: [
        {
          _id: "black",
          color: { en: "Black" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
          sizes: [
            { _id: "black-medium", size: "medium", stockQuantity: 1 },
            { _id: "black-small", size: "small", stockQuantity: 10 },
          ],
        },
        {
          _id: "silver",
          color: { en: "Silver" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/silver.png", isMain: true }],
          sizes: [
            { _id: "silver-medium", size: "medium", stockQuantity: 10 },
            { _id: "silver-small", size: "small", stockQuantity: 10 },
          ],
        },
        {
          _id: "blue",
          color: { en: "Blue" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
          sizes: [{ _id: "blue-large", size: "large", stockQuantity: 10 }],
        },
        {
          _id: "white",
          color: { en: "White" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/white.png", isMain: true }],
          sizes: [{ _id: "white-standard", size: "standard", stockQuantity: 10 }],
        },
      ],
    });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&q=ECB-40BK-1ADF");
    const row = (listed.json.products || []).find((item) => item.parentSku === "ECB-40BK-1ADF");
    assert.equal(Boolean(row), true, listed.raw);
    assert.equal(row.variantCount, 4);
    assert.equal(row.childCount, 6);
    assert.equal(row.stock, 51);
    assert.deepEqual(row.colors, ["Black", "Silver", "Blue", "White"]);
    assert.deepEqual(row.sizes, ["medium", "small", "large", "standard"]);
    assert.equal(String(product.itemCode), "ECB-40BK-1ADF");
  });

  it("plans sparse Color + Size combinations without Cartesian expansion", async () => {
    const product = await createColorSizeProduct();
    const plan = planProductVariants(product.toObject());
    assert.equal(plan.shape, "color_size");
    assert.equal(plan.rows.length, 3);
    assert.equal(plan.rows.some((row) => row.colorLabels.en === "Black" && row.sizeLabel === "S"), false);
  });

  it("blocks Size mapping save when the merchant has no Size attribute", async () => {
    includeSizeAttribute = false;
    await connectMerchant();
    await snapshotAttributes();
    await createSizeOnlyProduct();
    await assert.rejects(
      () => saveGiniSizeMapping({ sizeKey: "s", giniSizeValue: "S" }),
      (err) => err.code === "size_attribute_required"
    );
    assert.equal(await GiniSizeMapping.countDocuments({}), 0);
  });

  it("does not combine distinct sizes that only look similar after normalization", async () => {
    await connectMerchant();
    await snapshotAttributes();
    await createSizeOnlyProduct({
      variants: [
        {
          _id: "var-black",
          color: { en: "Black" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
          sizes: [
            { _id: "size-s", size: "S", stockQuantity: 1 },
            { _id: "size-small", size: "Small", stockQuantity: 1 },
          ],
        },
      ],
    });
    const listed = await call("GET", "/api/admin/platforms/gini/size-mapping/sizes");
    assert.deepEqual((listed.json.sizes || []).map((row) => row.sizeKey).sort(), ["s", "small"]);
    assert.equal(sizeKeyFromSize("S"), "s");
    assert.equal(sizeKeyFromSize("Small"), "small");
  });

  it("blocks duplicate size combinations and duplicate approved SKUs", async () => {
    await connectMerchant();
    const duplicateCombo = await createSizeOnlyProduct({
      ibsherId: "watch-dup-combo",
      itemCode: "WATCH-DUP-COMBO",
      variants: [
        {
          _id: "var-black",
          color: { en: "Black" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
          sizes: [
            { _id: "size-s-1", size: "S", stockQuantity: 2 },
            { _id: "size-s-2", size: "s", stockQuantity: 3 },
          ],
        },
      ],
    });
    await mapSizeReady(duplicateCombo);
    const comboPreview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(duplicateCombo._id), mode: "create_variants", securityStock: 1 },
    });
    assert.equal(comboPreview.json.blocked, true, comboPreview.raw);
    assert.equal(
      (comboPreview.json.checks || []).some((check) => check.reason === "duplicate_combination" || check.id === "duplicate_combinations"),
      true,
      comboPreview.raw
    );

    await Promise.all([GiniSizeMapping.deleteMany({}), GiniVariantSku.deleteMany({}), GiniCollectionMapping.deleteMany({})]);
    const product = await createSizeOnlyProduct({ ibsherId: "watch-dup-sku", itemCode: "WATCH-DUP-SKU" });
    await mapSizeReady(product);
    const plan = planProductVariants(product.toObject());
    assert.equal(plan.rows.length, 2);
    const firstSku = `${product.itemCode}-${plan.rows[0].variantId}-${plan.rows[0].sizeId}`;
    const duplicateApproval = await call(
      "PUT",
      `/api/admin/platforms/gini/variants/products/${encodeURIComponent(String(product._id))}/sku`,
      {
        body: {
          variantId: plan.rows[1].variantId,
          sizeId: plan.rows[1].sizeId,
          sku: firstSku,
        },
      }
    );
    assert.equal(duplicateApproval.status >= 400, true, duplicateApproval.raw);
    const approved = await GiniVariantSku.find({ productId: String(product._id), status: "approved" }).lean();
    assert.equal(new Set(approved.map((row) => row.approvedSku)).size, approved.length);
    assert.equal(writes.length, 0);
  });

  it("blocks Size-only preview when Size mappings are missing or stale", async () => {
    await connectMerchant();
    const product = await createSizeOnlyProduct();
    await mapSizeReady(product, { sizes: false });
    const missing = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "create_variants", securityStock: 1 },
    });
    assert.equal(missing.status, 200, missing.raw);
    assert.equal(missing.json.blocked, true, missing.raw);
    assert.equal((missing.json.checks || []).some((check) => check.ok === false), true, missing.raw);
    await GiniSizeMapping.create({
      merchantId: "6249",
      platform: "gini",
      sizeKey: "s",
      giniAttributeId: "4401",
      giniSizeValue: "S",
      status: "stale",
    });
    const stale = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "create_variants", securityStock: 1 },
    });
    assert.equal(stale.json.blocked, true);
  });

  it("creates a Hidden Size-only parent with shared images, zero stock, and distinct prices", async () => {
    await connectMerchant();
    const product = await createSizeOnlyProduct({ smallPrice: 30000, mediumPrice: 32000, mediumStock: 0 });
    await mapSizeReady(product);
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "create_variants", securityStock: 1 },
    });
    assert.equal(preview.status, 200, preview.raw);
    assert.equal(preview.json.blocked, false, preview.raw);
    assert.equal(preview.json.variants.length, 2);
    assert.equal(preview.json.variants[0].image, preview.json.variants[1].image);
    assert.equal(preview.json.sizeMappingRequired, true);
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: createApprovals(preview.json.previewId),
    });
    assert.equal(confirm.status, 200, confirm.raw);
    assert.equal(confirm.json.status, "verified_success");
    assert.equal(remoteParent.is_visible, 0);
    assert.equal(remoteVariants.length, 2);
    assert.equal(remoteVariants.some((row) => row.quantity === 0), true);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.ibsherProductId, "watch-size");
    assert.equal(identity.variants.every((row) => row.brownstoreSizeId && row.mappedSize), true);
    assert.equal(writes.every((row) => row.method === "POST"), true);
  });

  it("creates Color + Size variants only for actual source combinations and keeps color-specific images", async () => {
    await connectMerchant();
    const product = await createColorSizeProduct();
    await mapSizeReady(product, { colors: true });
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "create_variants", securityStock: 1 },
    });
    assert.equal(preview.json.blocked, false, preview.raw);
    assert.equal(preview.json.variants.length, 3);
    assert.equal(preview.json.variants.some((row) => row.mappedColor === "Black" && row.mappedSize === "S"), false);
    const blueImages = preview.json.variants.filter((row) => row.mappedColor === "Blue").map((row) => row.image);
    const blackImages = preview.json.variants.filter((row) => row.mappedColor === "Black").map((row) => row.image);
    assert.equal(new Set(blueImages).size, 1);
    assert.notEqual(blueImages[0], blackImages[0]);
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: createApprovals(preview.json.previewId),
    });
    assert.equal(confirm.json.status, "verified_success", confirm.raw);
    assert.equal(remoteVariants.length, 3);
    assert.equal(remoteVariants.every((row) => row.attributes.length === 2), true);
  });

  it("updates existing Size-only variants, skips unchanged writes, and returns UP_TO_DATE", async () => {
    await connectMerchant();
    const product = await createSizeOnlyProduct({ mediumStock: 3 });
    await mapSizeReady(product);
    remoteParent = {
      id: 698813,
      sku: product.itemCode,
      name: "Size Watch",
      price: 30000,
      quantity: 5,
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
        sku: `${product.itemCode}-var-black-size-s`,
        price: 25000,
        quantity: 2,
        image: "https://cdn.example/black.webp",
        attributes: [{ name: "Size", value: "S", product_attribute_id: 4401 }],
      },
      {
        id: 180796,
        sku: `${product.itemCode}-var-black-size-m`,
        price: 30000,
        quantity: 3,
        image: "https://cdn.example/black.webp",
        attributes: [{ name: "Size", value: "M", product_attribute_id: 4401 }],
      },
    ];
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "698813",
      sku: product.itemCode,
      ibsherProductId: product.ibsherId,
      variants: [
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-s", giniVariantId: "180795", sku: `${product.itemCode}-var-black-size-s`, sizeKey: "s", mappedSize: "S" },
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-m", giniVariantId: "180796", sku: `${product.itemCode}-var-black-size-m`, sizeKey: "m", mappedSize: "M" },
      ],
    });
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "update_variants" },
    });
    assert.equal(preview.json.status, "ready_for_confirmation", preview.raw);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: updateApprovals(preview.json.previewId),
    });
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(writes.filter((row) => row.method === "PATCH").length, 1);
    const again = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "update_variants" },
    });
    assert.equal(again.json.upToDate, true);
    assert.equal(again.json.blocked, false);
  });

  it("blocks structural combination changes during a price or stock update", async () => {
    await connectMerchant();
    const product = await createSizeOnlyProduct();
    await mapSizeReady(product);
    remoteParent = {
      id: 698813,
      sku: product.itemCode,
      name: "Size Watch",
      price: 30000,
      quantity: 2,
      security_stock: 1,
      category_id: 3,
      subcategory_id: 12,
      is_visible: 0,
      image: "https://cdn.example/cover.webp",
      images: ["https://cdn.example/cover.webp"],
    };
    remoteVariants = [
      {
        id: 180795,
        sku: `${product.itemCode}-var-black-size-s`,
        price: 30000,
        quantity: 2,
        image: "https://cdn.example/black.webp",
        attributes: [{ name: "Size", value: "S", product_attribute_id: 4401 }],
      },
    ];
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "698813",
      sku: product.itemCode,
      variants: [
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-s", giniVariantId: "180795", sku: `${product.itemCode}-var-black-size-s`, sizeKey: "s", mappedSize: "S" },
      ],
    });
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "update_variants" },
    });
    assert.equal(preview.json.blocked, true);
    assert.equal(writes.some((row) => row.method === "PATCH"), false);
  });

  it("resolves identities by source variant and size IDs rather than color or array position", () => {
    const resolved = resolveExistingVariantIdentities({
      identity: {
        giniProductId: "1",
        brownstoreProductId: "p1",
        sku: "WATCH",
        variants: [
          { brownstoreVariantId: "v1", brownstoreSizeId: "s2", giniVariantId: "22", sku: "WATCH-M", sizeKey: "m", mappedSize: "M" },
          { brownstoreVariantId: "v1", brownstoreSizeId: "s1", giniVariantId: "21", sku: "WATCH-S", sizeKey: "s", mappedSize: "S" },
        ],
      },
      parentSku: "WATCH",
      remoteParent: { id: "1", sku: "WATCH" },
      shape: "size_only",
      sourceRows: [
        { variantId: "v1", sizeId: "s1", sizeKey: "s", mappedSize: "S", sizeMappingStatus: "active", approvedSku: "WATCH-S", stock: 1, finalPrice: 1000 },
        { variantId: "v1", sizeId: "s2", sizeKey: "m", mappedSize: "M", sizeMappingStatus: "active", approvedSku: "WATCH-M", stock: 2, finalPrice: 1000 },
      ],
      remoteVariants: [
        { id: "21", sku: "WATCH-S", price: 1000, quantity: 1, attributes: [{ name: "Size", value: "S" }] },
        { id: "22", sku: "WATCH-M", price: 1000, quantity: 2, attributes: [{ name: "Size", value: "M" }] },
      ],
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.rows.find((row) => row.sizeId === "s1").giniVariantId, "21");
  });

  it("marks unused expired previews as expired and not confirmable", async () => {
    await connectMerchant();
    const product = await createSizeOnlyProduct();
    await mapSizeReady(product);
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "create_variants", securityStock: 1 },
    });
    await GiniSyncOnePreview.updateOne({ _id: preview.json.previewId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const history = await call("GET", "/api/admin/platforms/gini/sync-one/attempts");
    const row = history.json.attempts.find((item) => item.previewId === preview.json.previewId || item.sku === product.itemCode);
    assert.equal(row.displayStatus, "expired");
    assert.equal(row.confirmable, false);
    const confirm = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      body: createApprovals(preview.json.previewId),
    });
    assert.equal(confirm.status, 409);
    assert.equal(confirm.json.code, "expired_preview");
    assert.equal(writes.length, 0);
  });

  it("never reports incomplete image evidence as verified integrity", async () => {
    const incomplete = compareVariantImageIntegrity(
      { complete: false, images: [{ role: "parent", url: "https://cdn.ibsher.com/a.png" }] },
      { complete: true, images: [{ role: "parent", url: "https://cdn.ibsher.com/a.png", sha256: "abc", bytes: 1 }] }
    );
    assert.equal(incomplete.complete, false);
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.reason, "image_hash_unavailable");
    const mismatch = compareVariantImageIntegrity(
      { complete: true, images: [{ role: "parent", url: "https://cdn.ibsher.com/a.png", sha256: "aaa", bytes: 1 }] },
      { complete: true, images: [{ role: "parent", url: "https://cdn.ibsher.com/a.png", sha256: "bbb", bytes: 1 }] }
    );
    assert.equal(mismatch.complete, true);
    assert.equal(mismatch.ok, false);
  });

  it("does not treat incomplete image downloads as a reason to retry a mutation", async () => {
    await connectMerchant();
    const product = await createSizeOnlyProduct({ mediumStock: 3 });
    await mapSizeReady(product);
    remoteParent = {
      id: 698813,
      sku: product.itemCode,
      name: "Size Watch",
      price: 30000,
      quantity: 5,
      security_stock: 1,
      category_id: 3,
      subcategory_id: 12,
      is_visible: 0,
      image: "https://cdn.ibsher.com/cover.webp",
      images: ["https://cdn.ibsher.com/cover.webp"],
    };
    remoteVariants = [
      {
        id: 180795,
        sku: `${product.itemCode}-var-black-size-s`,
        price: 25000,
        quantity: 2,
        image: "https://cdn.ibsher.com/black.webp",
        attributes: [{ name: "Size", value: "S", product_attribute_id: 4401 }],
      },
      {
        id: 180796,
        sku: `${product.itemCode}-var-black-size-m`,
        price: 30000,
        quantity: 3,
        image: "https://cdn.ibsher.com/black.webp",
        attributes: [{ name: "Size", value: "M", product_attribute_id: 4401 }],
      },
    ];
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      giniProductId: "698813",
      sku: product.itemCode,
      variants: [
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-s", giniVariantId: "180795", sku: `${product.itemCode}-var-black-size-s`, sizeKey: "s", mappedSize: "S" },
        { brownstoreVariantId: "var-black", brownstoreSizeId: "size-m", giniVariantId: "180796", sku: `${product.itemCode}-var-black-size-m`, sizeKey: "m", mappedSize: "M" },
      ],
    });
    imageIntegrityMode = "fail";
    const preview = await call("POST", "/api/admin/platforms/gini/sync-one/preview", {
      body: { productId: String(product._id), mode: "update_variants" },
    });
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: updateApprovals(preview.json.previewId),
    });
    assert.notEqual(confirmed.json.status, "verified_success");
    assert.equal(confirmed.json.evidence?.imageIntegrityStatus, "incomplete");
    const patchCount = writes.filter((row) => row.method === "PATCH").length;
    assert.equal(patchCount <= 1, true);
  });

  it("marks eligible Size-only products ready to create in Full Sync Preview", async () => {
    await connectMerchant();
    const product = await createSizeOnlyProduct({ mediumStock: 3 });
    await mapSizeReady(product);
    const started = await call("POST", "/api/admin/platforms/gini/full-sync-preview/generate", { body: {} });
    assert.equal(started.status, 202);
    await waitForGiniFullSyncPreviewWorker();
    await call("POST", "/api/admin/platforms/gini/full-sync-preview/verify-remote", { body: { confirm: true } });
    await waitForGiniFullSyncPreviewWorker();
    const listed = await call("GET", "/api/admin/platforms/gini/full-sync-preview/products?limit=50");
    const row = listed.json.products.find((item) => item.brownstoreProductId === String(product._id) || item.sku === product.itemCode);
    assert.equal(row.productType, "size_only");
    assert.equal(row.proposedAction, "READY_TO_CREATE_SIZE_VARIANTS");
    assert.equal(writes.length, 0);
  });
});
