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
import { GiniProductWriteLock } from "./models/GiniProductWriteLock.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { normalizeMultipartText, setGiniFetch, signGiniRequest } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { resetGiniSyncOneLocks } from "./services/giniSyncOne.js";
import { resetGiniSyncOneVariantUpdateLocks } from "./services/giniSyncOneUpdateVariants.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./services/giniProductWriteLock.js";
import { canonicalColorKey, colorKeyFromColor } from "./utils/giniVariantPlan.js";
import { resolveExistingColorVariantIdentities } from "./services/giniVariantIdentity.js";
import { applyCommissionRate } from "./utils/commission.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-sync-update-variants-secret";

const CLIENT_ID = "gini-variant-update-client-id-9f3c";
const CLIENT_SECRET = "gini-variant-update-client-secret-not-for-browser-aa11";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const methods = [];
const writes = [];
const signed = [];
let remoteParent;
let remoteVariants = [];
let patchMode = "success";
let timeoutApplied = false;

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

function parentState() {
  return {
    ...remoteParent,
    price: Math.min(...remoteVariants.map((row) => Number(row.price))),
    quantity: remoteVariants.reduce((sum, row) => sum + Number(row.quantity), 0),
    variants: remoteVariants,
  };
}

function installFetch() {
  setGiniFetch(async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    methods.push(method);
    signed.push({
      method,
      signatureVersion: options?.headers?.["X-SIGNATURE-VERSION"] || options?.headers?.["x-signature-version"],
      body: options?.body || "",
    });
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
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteParent && (!sku || remoteParent.sku === sku) ? [parentState()] : [];
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const variantList = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/variants$/);
    if (method === "GET" && variantList) {
      return mockResponse(200, { data: remoteVariants, meta: { current_page: 1, last_page: 1, total: remoteVariants.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      if (!remoteParent || String(remoteParent.id) !== decodeURIComponent(detail[1])) {
        return mockResponse(404, { message: "Product not found." });
      }
      return mockResponse(200, { data: parentState() });
    }
    const stock = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)\/stock$/);
    if (method === "PATCH" && stock) {
      const body = options?.body ? JSON.parse(options.body) : {};
      if (patchMode === "timeout") {
        if (timeoutApplied) {
          const variant = remoteVariants.find((row) => String(row.id) === String(body.variant_id));
          if (variant) {
            if (body.price != null) variant.price = body.price;
            if (body.quantity != null) variant.quantity = body.quantity;
          }
        }
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      if (patchMode === "fail_second" && writes.filter((row) => row.method === "PATCH").length > 1) {
        return mockResponse(422, { message: "Variant update failed." });
      }
      const variant = remoteVariants.find((row) => String(row.id) === String(body.variant_id));
      if (!variant) return mockResponse(404, { message: "Variant not found." });
      if (body.price != null) variant.price = body.price;
      if (body.quantity != null) variant.quantity = body.quantity;
      if (patchMode === "drop_image") variant.image = "";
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

async function createColorProduct(extras = {}) {
  return Product.create({
    ibsherId: extras.ibsherId || "jr-pbf27",
    itemCode: extras.itemCode || "JR-PBF27",
    name: { en: extras.name || "Power Bank" },
    description: { en: extras.description || "Local description" },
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
        price: extras.bluePrice,
        images: [{ url: "https://cdn.ibsher.com/uploads/products/blue.png", isMain: true }],
        sizes: [{ _id: "size-blue", size: "small", stockQuantity: extras.blueStock ?? 10 }],
      },
      {
        _id: "var-black",
        color: { en: "Black" },
        price: extras.blackPrice,
        images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
        sizes: [{ _id: "size-black", size: "small", stockQuantity: extras.blackStock ?? 10 }],
      },
    ],
  });
}

async function mapReady(product, { staleBlack = false } = {}) {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
  await GiniAttributeSnapshot.findOneAndUpdate(
    { merchantId: "6249" },
    {
      merchantId: "6249",
      attributes: [{ id: "3696", name: "Color", type: "color", values: ["Blue", "Black", "Purple"] }],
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
      status: staleBlack ? "stale" : "active",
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
      approvedSku: extrasSku(product, "BLUE"),
      status: "approved",
    },
    {
      merchantId: "6249",
      platform: "gini",
      productId: String(product._id),
      variantId: "var-black",
      sizeId: "size-black",
      candidateSku: "JR-PBF27-BLACK",
      approvedSku: extrasSku(product, "BLACK"),
      status: "approved",
    },
  ]);
}

function extrasSku(product, color) {
  return `${product.itemCode}-${color}`;
}

async function seedRemote(product, extras = {}) {
  remoteParent = {
    id: 698813,
    sku: product.itemCode,
    name: "Power Bank",
    price: extras.price ?? 25000,
    quantity: extras.quantity ?? 8,
    security_stock: 1,
    category_id: 3,
    subcategory_id: 12,
    is_visible: extras.visible ?? 0,
    description: "Remote description",
    image: "https://cdn.example/cover.webp",
    images: ["https://cdn.example/cover.webp"],
  };
  remoteVariants = extras.variants || [
    {
      id: 180795,
      product_id: 698813,
      sku: extrasSku(product, "BLUE"),
      price: extras.bluePrice ?? 25000,
      quantity: extras.blueQty ?? 3,
      image: "https://cdn.example/blue.webp",
      attributes: [{ name: "Color", value: "Blue", product_attribute_id: 3696 }],
    },
    {
      id: 180796,
      product_id: 698813,
      sku: extrasSku(product, "BLACK"),
      price: extras.blackPrice ?? 25000,
      quantity: extras.blackQty ?? 5,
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
        giniVariantId: extras.blueId || "180795",
        sku: extrasSku(product, "BLUE"),
        colorKey: colorKeyFromColor({ en: "Blue" }),
        mappedColor: "Blue",
      },
      {
        brownstoreVariantId: "var-black",
        brownstoreSizeId: "size-black",
        giniVariantId: extras.blackId || "180796",
        sku: extrasSku(product, "BLACK"),
        colorKey: colorKeyFromColor({ en: "Black" }),
        mappedColor: "Black",
      },
    ],
  });
}

function approvals(previewId) {
  return {
    previewId,
    confirm: true,
    acknowledgeNoCreate: true,
    acknowledgeVisibilityUnchanged: true,
    acknowledgePreserveVariants: true,
    acknowledgeNoCommissionRule: true,
  };
}

async function previewUpdate(product) {
  return call("POST", "/api/admin/platforms/gini/sync-one/preview", {
    body: { productId: String(product._id), mode: "update_variants" },
  });
}

describe("Gini existing color-only variant updates", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-update-variants"));
    const user = await User.create({
      email: "gini-variant-update@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    setGiniFetch(null);
    setGiniImageIntegrityFetch(null);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    methods.length = 0;
    writes.length = 0;
    signed.length = 0;
    remoteParent = null;
    remoteVariants = [];
    patchMode = "success";
    timeoutApplied = false;
    resetGiniSyncOneLocks();
    resetGiniSyncOneVariantUpdateLocks();
    setGiniFetch(null);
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
      GiniProductWriteLock.deleteMany({}),
    ]);
    await Partner.create([{ slug: "gini", name: "Gini", isActive: true }]);
  });

  it("signs JSON stock updates with Signature Version 2 and keeps multipart CRLF normalization", () => {
    const body = JSON.stringify({ variant_id: 180795, price: 30000, quantity: 10 });
    const signedRequest = signGiniRequest({
      method: "PATCH",
      path: "/api/v2.0/third-party/products/698813/stock",
      query: "",
      body,
      timestamp: "1755690000",
      clientSecret: CLIENT_SECRET,
    });
    assert.equal(signedRequest.signingString.startsWith("PATCH/api/v2.0/third-party/products/698813/stock?"), true);
    assert.equal(normalizeMultipartText("a\nb"), "a\r\nb");
  });

  it("matches variants by durable identity, approved SKU, and remote ID", () => {
    const resolved = resolveExistingColorVariantIdentities({
      identity: {
        brownstoreProductId: "p1",
        giniProductId: "698813",
        sku: "JR-PBF27",
        variants: [
          { brownstoreVariantId: "var-blue", brownstoreSizeId: "size-blue", giniVariantId: "180795", sku: "JR-PBF27-BLUE", colorKey: "blue||", mappedColor: "Blue" },
          { brownstoreVariantId: "var-black", brownstoreSizeId: "size-black", giniVariantId: "180796", sku: "JR-PBF27-BLACK", colorKey: "black||", mappedColor: "Black" },
        ],
      },
      parentSku: "JR-PBF27",
      remoteParent: { id: 698813, sku: "JR-PBF27" },
      sourceRows: [
        { variantId: "var-blue", sizeId: "size-blue", colorKey: "blue||", mappedColor: "Blue", mappingStatus: "active", approvedSku: "JR-PBF27-BLUE", finalPrice: 30000, stock: 10 },
        { variantId: "var-black", sizeId: "size-black", colorKey: "black||", mappedColor: "Black", mappingStatus: "active", approvedSku: "JR-PBF27-BLACK", finalPrice: 30000, stock: 10 },
      ],
      remoteVariants: [
        { id: 180796, sku: "JR-PBF27-BLACK", price: 30000, quantity: 10, attributes: [{ name: "Color", value: "Black" }] },
        { id: 180795, sku: "JR-PBF27-BLUE", price: 30000, quantity: 10, attributes: [{ name: "Color", value: "Blue" }] },
      ],
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.rows.find((row) => row.variantId === "var-blue").giniVariantId, "180795");
  });

  it("updates existing color-only variant prices and preserves IDs, SKUs, images, and visibility", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product);
    const preview = await previewUpdate(product);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.operation, "update_variants");
    assert.equal(preview.json.status, "ready_for_confirmation");
    assert.equal(preview.json.variants.length, 2);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.json.status, "verified_success");
    assert.equal(remoteParent.id, 698813);
    assert.equal(remoteVariants.map((row) => row.id).join(","), "180795,180796");
    assert.equal(remoteVariants.every((row) => row.price === 30000), true);
    assert.equal(remoteVariants[0].image, "https://cdn.example/blue.webp");
    assert.equal(parentState().is_visible, 0);
    assert.equal(writes.every((row) => row.method === "PATCH" && row.path.endsWith("/stock")), true);
    assert.equal(signed.filter((row) => row.method === "PATCH").every((row) => String(row.signatureVersion) === "2"), true);
    assert.equal(confirmed.json.evidence.imageIntegrity.representation, "raw_bytes");
    assert.equal(confirmed.json.evidence.imageIntegrity.complete, true);
    assert.equal(confirmed.json.evidence.imageIntegrity.ok, true);
  });

  it("updates existing variant stock, including a valid zero-stock variant", async () => {
    await connectMerchant();
    const product = await createColorProduct({ blackStock: 0 });
    await mapReady(product);
    await seedRemote(product, { bluePrice: 30000, blackPrice: 30000, blueQty: 10, blackQty: 4, price: 30000, quantity: 14 });
    const preview = await previewUpdate(product);
    assert.equal(preview.json.variants.find((row) => row.variantId === "var-black").proposedQuantity, 0);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(remoteVariants.find((row) => row.id === 180796).quantity, 0);
    assert.equal(parentState().quantity, 10);
  });

  it("updates only the changed variant price and keeps the other variant unchanged", async () => {
    await connectMerchant();
    const product = await createColorProduct({ bluePrice: 20000, blackPrice: 30000 });
    await mapReady(product);
    await seedRemote(product, { bluePrice: 30000, blackPrice: 30000, blueQty: 10, blackQty: 10, price: 30000, quantity: 20 });
    const preview = await previewUpdate(product);
    assert.equal(preview.json.variants.find((row) => row.variantId === "var-blue").changed, true);
    assert.equal(preview.json.variants.find((row) => row.variantId === "var-black").changed, false);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(writes.length, 1);
    assert.match(String(writes[0].body), /180795/);
    assert.equal(String(writes[0].body).includes("180796"), false);
    assert.equal(remoteVariants.find((row) => row.id === 180795).price, 20000);
    assert.equal(remoteVariants.find((row) => row.id === 180796).price, 30000);
    assert.equal(parentState().price, 20000);
  });

  it("applies 25% commission and 250 IQD rounding to existing variant updates", async () => {
    await connectMerchant();
    await Commission.create({
      partner: "gini",
      scope: "all",
      targetId: "*",
      percentage: 25,
      isActive: true,
    });
    const product = await createColorProduct({ price: 7001, bluePrice: 7001, blackPrice: 8001 });
    await mapReady(product);
    await seedRemote(product, { bluePrice: 30000, blackPrice: 30000, blueQty: 10, blackQty: 10, price: 30000, quantity: 20 });
    const preview = await previewUpdate(product);
    const blue = preview.json.variants.find((row) => row.variantId === "var-blue");
    const black = preview.json.variants.find((row) => row.variantId === "var-black");
    assert.equal(blue.proposedPrice, applyCommissionRate(7001, 25));
    assert.equal(black.proposedPrice, applyCommissionRate(8001, 25));
    assert.equal(blue.proposedPrice % 250, 0);
    assert.equal(black.proposedPrice % 250, 0);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(parentState().price, Math.min(blue.proposedPrice, black.proposedPrice));
  });

  it("applies different prices and quantities per color", async () => {
    await connectMerchant();
    const product = await createColorProduct({ bluePrice: 20000, blackPrice: 40000, blueStock: 2, blackStock: 7 });
    await mapReady(product);
    await seedRemote(product);
    const preview = await previewUpdate(product);
    const blue = preview.json.variants.find((row) => row.variantId === "var-blue");
    const black = preview.json.variants.find((row) => row.variantId === "var-black");
    assert.equal(blue.proposedPrice, 20000);
    assert.equal(black.proposedPrice, 40000);
    assert.equal(blue.proposedQuantity, 2);
    assert.equal(black.proposedQuantity, 7);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(parentState().price, 20000);
    assert.equal(parentState().quantity, 9);
  });

  it("classifies an unchanged product as up to date and refuses a no-op write", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product, { bluePrice: 30000, blackPrice: 30000, blueQty: 10, blackQty: 10, price: 30000, quantity: 20 });
    const preview = await previewUpdate(product);
    assert.equal(preview.json.upToDate, true);
    assert.equal(preview.json.status, "up_to_date");
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.status, 409);
    assert.equal(writes.length, 0);
  });

  it("rejects duplicate SKUs, missing variants, unexpected variants, and remote ID mismatches", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product, {
      variants: [
        {
          id: 180795,
          sku: "JR-PBF27-BLUE",
          price: 25000,
          quantity: 3,
          image: "https://cdn.example/blue.webp",
          attributes: [{ name: "Color", value: "Blue" }],
        },
        {
          id: 180795,
          sku: "JR-PBF27-BLUE",
          price: 25000,
          quantity: 5,
          image: "https://cdn.example/black.webp",
          attributes: [{ name: "Color", value: "Black" }],
        },
      ],
    });
    const duplicate = await previewUpdate(product);
    assert.equal(duplicate.json.blocked, true);

    remoteVariants = [
      {
        id: 180795,
        sku: "JR-PBF27-BLUE",
        price: 25000,
        quantity: 3,
        image: "https://cdn.example/blue.webp",
        attributes: [{ name: "Color", value: "Blue" }],
      },
    ];
    const missing = await previewUpdate(product);
    assert.equal(missing.json.blocked, true);

    remoteVariants = [
      {
        id: 180795,
        sku: "JR-PBF27-BLUE",
        price: 25000,
        quantity: 3,
        image: "https://cdn.example/blue.webp",
        attributes: [{ name: "Color", value: "Blue" }],
      },
      {
        id: 180796,
        sku: "JR-PBF27-BLACK",
        price: 25000,
        quantity: 5,
        image: "https://cdn.example/black.webp",
        attributes: [{ name: "Color", value: "Black" }],
      },
      {
        id: 180797,
        sku: "JR-PBF27-PURPLE",
        price: 25000,
        quantity: 1,
        image: "https://cdn.example/purple.webp",
        attributes: [{ name: "Color", value: "Purple" }],
      },
    ];
    const unexpected = await previewUpdate(product);
    assert.equal(unexpected.json.blocked, true);

    await GiniProductIdentity.updateOne(
      { brownstoreProductId: String(product._id) },
      { $set: { "variants.1.giniVariantId": "999999" } }
    );
    remoteVariants = remoteVariants.slice(0, 2);
    const mismatch = await previewUpdate(product);
    assert.equal(mismatch.json.blocked, true);
    assert.equal(writes.length, 0);
  });

  it("rejects stale color mappings and variant combination mismatches", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product, { staleBlack: true });
    await seedRemote(product);
    const stale = await previewUpdate(product);
    assert.equal(stale.json.blocked, true);

    await GiniColorMapping.updateOne({ colorKey: colorKeyFromColor({ en: "Black" }) }, { $set: { status: "active" } });
    remoteVariants[1].attributes = [{ name: "Color", value: "Purple" }];
    const combination = await previewUpdate(product);
    assert.equal(combination.json.blocked, true);
    assert.equal(writes.length, 0);
  });

  it("revalidates source stock before execution and rejects a consumed confirmation", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product);
    const preview = await previewUpdate(product);
    await Product.updateOne({ _id: product._id, "variants._id": "var-blue" }, { $set: { "variants.$.sizes.0.stockQuantity": 1 } });
    const stale = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(stale.status, 409);
    assert.equal(writes.length, 0);

    await Product.updateOne({ _id: product._id, "variants._id": "var-blue" }, { $set: { "variants.$.sizes.0.stockQuantity": 10 } });
    const fresh = await previewUpdate(product);
    const first = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(fresh.json.previewId),
    });
    assert.equal(first.json.status, "verified_success", first.raw);
    const second = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(fresh.json.previewId),
    });
    assert.equal(second.status, 409);
  });

  it("honors the shared product write lock", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product);
    const preview = await previewUpdate(product);
    await acquireGiniProductWriteLock({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      sku: "JR-PBF27",
      owner: "full_sync:other",
    });
    const blocked = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(blocked.status, 409);
    assert.equal(writes.length, 0);
    await releaseGiniProductWriteLock({
      merchantId: "6249",
      brownstoreProductId: String(product._id),
      owner: "full_sync:other",
    });
  });

  it("reconciles a timed-out write without repeating the mutation", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product);
    const preview = await previewUpdate(product);
    patchMode = "timeout";
    timeoutApplied = true;
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(["verified_success", "partial_failure", "reconciliation_required"].includes(confirmed.json.status), true);
    assert.equal(confirmed.json.retried, false);
    const patchCount = writes.filter((row) => row.method === "PATCH").length;
    assert.equal(patchCount >= 1, true);
  });

  it("records a partial failure when a later variant write fails", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product);
    const preview = await previewUpdate(product);
    patchMode = "fail_second";
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(["partial_failure", "reconciliation_required", "failed"].includes(confirmed.json.status || confirmed.json.code), true);
    assert.equal(remoteVariants[0].id, 180795);
    assert.equal(remoteParent.id, 698813);
  });

  it("keeps editor-copied color translations eligible for existing variant updates", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product, { bluePrice: 30000, blackPrice: 30000, blueQty: 10, blackQty: 10, price: 30000, quantity: 20 });
    const stored = await Product.findById(product._id).lean();
    await Product.updateOne(
      { _id: product._id },
      {
        $set: {
          "overrides.stock": 19,
          "overrides.variants": stored.variants.map((variant) => ({
            ...variant,
            color: { en: variant.color.en, ku: variant.color.en, ar: variant.color.en },
            sizes: variant.sizes.map((size) => ({
              ...size,
              stockQuantity: variant._id === "var-blue" ? 9 : size.stockQuantity,
            })),
          })),
        },
      }
    );
    assert.equal(colorKeyFromColor({ en: "Blue", ku: "Blue", ar: "Blue" }), "blue||");
    assert.equal(canonicalColorKey("blue|blue|blue"), "blue||");
    const local = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(product._id) },
    });
    assert.equal(local.json.blocked, false, local.raw);
    assert.equal(local.json.checks.some((check) => check.reason === "genuine_variants"), false);
    const simple = await call("POST", "/api/admin/platforms/gini/sync-one/validate", {
      body: { productId: String(product._id), mode: "simple" },
    });
    assert.equal(simple.json.checks.find((check) => check.id === "simple_product").reason, "genuine_variants");
    const remote = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(remote.json.remoteIdentity.operatingMode, "update_variants", remote.raw);
    assert.equal(remote.json.remoteIdentity.orderHistory, "Unknown");
    const preview = await previewUpdate(product);
    assert.equal(preview.json.blocked, false, preview.raw);
    assert.equal(preview.json.variants.find((row) => row.variantId === "var-blue").proposedQuantity, 9);
    assert.equal(preview.json.variants.find((row) => row.variantId === "var-black").changed, false);
    assert.equal(writes.length, 0);
  });

  it("stays eligible after a source stock or price change and after variant reordering", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product, { bluePrice: 30000, blackPrice: 30000, blueQty: 10, blackQty: 10, price: 30000, quantity: 20 });
    await Product.updateOne({ _id: product._id, "variants._id": "var-blue" }, { $set: { "variants.$.sizes.0.stockQuantity": 9 } });
    const stockRemote = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(stockRemote.json.remoteIdentity.operatingMode, "update_variants", stockRemote.raw);
    const stockPreview = await previewUpdate(product);
    assert.equal(stockPreview.json.variants.find((row) => row.variantId === "var-blue").proposedQuantity, 9);
    assert.equal(stockPreview.json.variants.find((row) => row.variantId === "var-black").changed, false);

    await Product.updateOne({ _id: product._id }, { $set: { price: 31000 } });
    const priceRemote = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(priceRemote.json.remoteIdentity.operatingMode, "update_variants", priceRemote.raw);

    const current = await Product.findById(product._id).lean();
    await Product.updateOne({ _id: product._id }, { $set: { variants: [...current.variants].reverse() } });
    const reorderRemote = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(reorderRemote.json.remoteIdentity.operatingMode, "update_variants", reorderRemote.raw);
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.variants.find((row) => row.brownstoreVariantId === "var-blue").giniVariantId, "180795");
    assert.equal(writes.length, 0);
  });

  it("reports the exact identity conflict and does not reassign a changed source variant", async () => {
    await connectMerchant();
    const product = await createColorProduct();
    await mapReady(product);
    await seedRemote(product);
    const stored = await Product.findById(product._id).lean();
    stored.variants[0]._id = "var-blue-replaced";
    stored.variants[0].sizes[0]._id = "size-blue-replaced";
    await Product.updateOne({ _id: product._id }, { $set: { variants: stored.variants } });
    await GiniVariantSku.updateOne(
      { productId: String(product._id), variantId: "var-blue" },
      { $set: { variantId: "var-blue-replaced", sizeId: "size-blue-replaced" } }
    );
    const remote = await call("POST", "/api/admin/platforms/gini/sync-one/verify-remote", {
      body: { productId: String(product._id) },
    });
    assert.equal(remote.json.remoteIdentity.status, "blocked");
    assert.equal(remote.json.remoteIdentity.operatingMode, "blocked");
    assert.equal(remote.json.remoteIdentity.reason, "missing_required_variant");
    const identity = await GiniProductIdentity.findOne({ brownstoreProductId: String(product._id) }).lean();
    assert.equal(identity.variants.find((row) => row.brownstoreVariantId === "var-blue").giniVariantId, "180795");
    assert.equal(writes.length, 0);
  });

  it("writes only changed variants and preserves remote IDs, SKUs, images, and visibility", async () => {
    await connectMerchant();
    const product = await createColorProduct({ blueStock: 9 });
    await mapReady(product);
    await seedRemote(product, { bluePrice: 30000, blackPrice: 30000, blueQty: 10, blackQty: 10, price: 30000, quantity: 20 });
    const preview = await previewUpdate(product);
    assert.equal(preview.json.variants.find((row) => row.variantId === "var-blue").changed, true);
    assert.equal(preview.json.variants.find((row) => row.variantId === "var-black").changed, false);
    const confirmed = await call("POST", "/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      body: approvals(preview.json.previewId),
    });
    assert.equal(confirmed.json.status, "verified_success", confirmed.raw);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].method, "PATCH");
    assert.match(String(writes[0].body), /180795/);
    assert.equal(String(writes[0].body).includes("180796"), false);
    assert.equal(remoteVariants.find((row) => row.id === 180795).quantity, 9);
    assert.equal(remoteVariants.find((row) => row.id === 180796).quantity, 10);
    assert.equal(remoteVariants.find((row) => row.id === 180795).sku, "JR-PBF27-BLUE");
    assert.equal(remoteVariants.find((row) => row.id === 180796).image, "https://cdn.example/black.webp");
    assert.equal(parentState().is_visible, 0);
  });

  it("blocks Size-only updates until Size mappings exist", async () => {
    await connectMerchant();
    const sizeOnly = await Product.create({
      ibsherId: "size-1",
      itemCode: "SIZE-1",
      name: { en: "Size only" },
      description: { en: "Local description" },
      price: 30000,
      isActive: true,
      category: { _id: "cat-1", name: { en: "Electronics" } },
      subCategory: { _id: "sub-1", name: { en: "Audio" } },
      collectionName: { _id: "col-1", name: { en: "Power Banks" } },
      createdBy: { _id: "vendor-a", name: "Brown Store" },
      variants: [
        {
          _id: "var-one",
          color: { en: "Black" },
          images: [{ url: "https://cdn.ibsher.com/uploads/products/black.png", isMain: true }],
          sizes: [
            { _id: "s1", size: "small", stockQuantity: 2 },
            { _id: "s2", size: "large", stockQuantity: 2 },
          ],
        },
      ],
    });
    await mapReady(sizeOnly);
    const blocked = await previewUpdate(sizeOnly);
    assert.equal(blocked.json.blocked, true);
    assert.equal(writes.length, 0);
  });
});
