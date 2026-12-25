import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { User } from "./models/User.js";
import { Product } from "./models/Product.js";
import { GiniConnection } from "./models/GiniConnection.js";
import { GiniCatalogAuditJob } from "./models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { GiniVendorMapping } from "./models/GiniVendorMapping.js";
import { GiniCollectionMapping } from "./models/GiniCollectionMapping.js";
import { GiniAttributeSnapshot } from "./models/GiniAttributeSnapshot.js";
import { GiniColorMapping } from "./models/GiniColorMapping.js";
import { GiniSizeMapping } from "./models/GiniSizeMapping.js";
import { GiniVariantSku } from "./models/GiniVariantSku.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniAttributes, saveGiniColorMapping } from "./services/giniVariantMapping.js";
import { saveGiniCollectionMapping, refreshGiniCategories } from "./services/giniCollectionMapping.js";
import { refreshGiniDuplicateGroups, saveGiniVendorMapping } from "./services/giniVendorMapping.js";
import {
  candidateVariantSku,
  classifyProductShape,
  colorKeyFromColor,
  planProductVariants,
  productHasGenuineSizeDimension,
  validateVariantImage,
} from "./utils/giniVariantPlan.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-variant-test-secret";

const CLIENT_ID = "gini-var-client-id-9f3c";
const CLIENT_SECRET = "gini-var-client-secret-not-for-browser-aa11";

let memory;
let server;
let token;
const methods = [];
let attributePages = defaultAttributePages();
let attributeStatus = 200;

function defaultAttributePages() {
  return {
    1: [
      { id: 55, name: "Color", type: "color", values: ["Black", "White", "Blue", "Red"] },
      { id: 56, name: "Size", type: "select", values: ["S", "M", "L", "small"] },
    ],
  };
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
        data: [{ id: 3, name: "Electronics", slug: "electronics", is_active: 1, subcategories: [{ id: 12, name: "Audio", slug: "audio", is_active: 1 }] }],
      });
    }
    if (parsed.pathname.endsWith("/attributes")) {
      if (attributeStatus !== 200) return mockResponse(attributeStatus, { error: "unavailable" });
      const page = Number(parsed.searchParams.get("page") || 1);
      return mockResponse(200, attributePages[page] || []);
    }
    if (/\/attributes\/[^/]+$/.test(parsed.pathname)) {
      const id = parsed.pathname.split("/").pop();
      const found = Object.values(attributePages)
        .flat()
        .find((row) => String(row.id) === String(id));
      if (!found) return mockResponse(404, { message: "Attribute not found" });
      return mockResponse(200, { data: found });
    }
    return mockResponse(404, { error: "not found" });
  });
}

async function connectMerchant(merchantId = "6249") {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
  if (merchantId !== "6249") {
    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: String(merchantId) } });
  }
}

function variant({ id, color, images, sizes, sku }) {
  return {
    _id: id,
    color,
    images: images || [{ url: "/uploads/products/sample.webp", isMain: true }],
    sizes: sizes || [{ _id: `${id}-size`, size: "small", stockQuantity: 4 }],
    ...(sku ? { sku } : {}),
  };
}

async function createProduct({ ibsherId, itemCode, name, variants, extras = {} }) {
  return Product.create({
    ibsherId,
    itemCode: itemCode || ibsherId,
    name: { en: name || ibsherId },
    price: extras.price ?? 1000,
    discountPrice: extras.discountPrice ?? 0,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: extras.collectionId === null ? undefined : { _id: extras.collectionId || "col-1", name: { en: "Headphones" } },
    createdBy: { _id: extras.vendorId || "vendor-a", name: extras.vendorName || "Vendor A" },
    variants,
    overrides: extras.overrides,
  });
}

describe("Gini color and variant mapping", { concurrency: 1 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-variants"));
    const user = await User.create({
      email: "gini-variant@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    setGiniFetch(null);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    methods.length = 0;
    attributePages = defaultAttributePages();
    attributeStatus = 200;
    setGiniFetch(null);
    await Promise.all([
      GiniConnection.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniAttributeSnapshot.deleteMany({}),
      GiniColorMapping.deleteMany({}),
      GiniSizeMapping.deleteMany({}),
      GiniVariantSku.deleteMany({}),
      Product.deleteMany({}),
    ]);
  });

  it("requires administrator authorization", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/color-mapping", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-variant-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/variants", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
  });

  it("retrieves, paginates, and caches Gini attributes with GET only", async () => {
    await connectMerchant();
    attributePages = {
      1: Array.from({ length: 15 }, (_, index) => ({
        id: index + 1,
        name: index === 0 ? "Color" : `Attr ${index + 1}`,
        type: index === 0 ? "color" : "select",
        values: index === 0 ? ["Black"] : ["A"],
      })),
      2: [{ id: 56, name: "Size", type: "select", values: ["S", "M"] }],
    };
    const refreshed = await call("POST", "/api/admin/platforms/gini/attributes/refresh");
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.colorAttribute.id, "1");
    assert.equal(refreshed.json.sizeAttribute.id, "56");
    assert.equal(refreshed.json.colorConfigurationRequired, false);
    const cached = await call("GET", "/api/admin/platforms/gini/attributes");
    assert.equal(cached.status, 200);
    assert.equal(cached.json.attributes.length, 16);
    assert.equal(methods.every((method) => method === "GET"), true);
    assert.equal(cached.raw.includes(CLIENT_SECRET), false);
  });

  it("reports when the merchant has no Color attribute", async () => {
    await connectMerchant();
    attributePages = { 1: [{ id: 56, name: "Size", type: "select", values: ["S"] }] };
    const refreshed = await call("POST", "/api/admin/platforms/gini/attributes/refresh");
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.colorConfigurationRequired, true);
    await createProduct({
      ibsherId: "p-color",
      variants: [variant({ id: "v1", color: { en: "Black" } })],
    });
    const saved = await call("PUT", `/api/admin/platforms/gini/color-mapping/colors/${encodeURIComponent(colorKeyFromColor({ en: "Black" }))}`, {
      body: { giniColorValue: "Black" },
    });
    assert.equal(saved.status, 409);
  });

  it("persists color mappings and keeps language aliases separate until mapped", async () => {
    await connectMerchant();
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "p1",
      variants: [variant({ id: "v1", color: { en: "Black", ku: "ڕەش", ar: "أسود" } })],
    });
    await createProduct({
      ibsherId: "p2",
      variants: [variant({ id: "v2", color: { en: "Black" } })],
    });
    const listed = await call("GET", "/api/admin/platforms/gini/color-mapping/colors");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.summary.totalColors, 2);
    const bilingual = listed.json.colors.find((row) => row.labels.ku === "ڕەش");
    const english = listed.json.colors.find((row) => row.labels.en === "Black" && !row.labels.ku);
    assert.ok(bilingual);
    assert.ok(english);
    const saved = await call("PUT", `/api/admin/platforms/gini/color-mapping/colors/${encodeURIComponent(bilingual.colorKey)}`, {
      body: { giniColorValue: "Black" },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.giniColorValue, "Black");
    assert.equal(saved.json.giniAttributeId, "55");
    const again = await GiniColorMapping.findOne({ colorKey: bilingual.colorKey }).lean();
    assert.equal(again.status, "active");
    assert.equal(again.merchantId, "6249");
  });

  it("marks stale color mappings when a Gini value disappears", async () => {
    await connectMerchant();
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "p1",
      variants: [variant({ id: "v1", color: { en: "Black" } })],
    });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "Black" }), giniColorValue: "Black" });
    attributePages = { 1: [{ id: 55, name: "Color", type: "color", values: ["White"] }, { id: 56, name: "Size", type: "select", values: ["small"] }] };
    await refreshGiniAttributes();
    const mapping = await GiniColorMapping.findOne({ colorKey: colorKeyFromColor({ en: "Black" }) }).lean();
    assert.equal(mapping.status, "stale");
    const listed = await call("GET", "/api/admin/platforms/gini/color-mapping/colors?status=stale");
    assert.equal(listed.json.colors.length, 1);
  });

  it("rejects invalid destination colors that are not in the cached catalog", async () => {
    await connectMerchant();
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "p1",
      variants: [variant({ id: "v1", color: { en: "Black" } })],
    });
    const saved = await call("PUT", `/api/admin/platforms/gini/color-mapping/colors/${encodeURIComponent(colorKeyFromColor({ en: "Black" }))}`, {
      body: { giniColorValue: "Invented" },
    });
    assert.equal(saved.status, 400);
  });

  it("keeps a single-color product simple and reuses the parent SKU", async () => {
    const product = await createProduct({
      ibsherId: "simple-1",
      itemCode: "SIMPLE-1",
      variants: [
        variant({
          id: "v-simple",
          color: { en: "Black" },
          images: [
            { url: "/uploads/products/a.webp", isMain: true },
            { url: "/uploads/products/b.webp" },
          ],
        }),
      ],
    });
    assert.equal(classifyProductShape(product.toObject()), "simple");
    const plan = planProductVariants(product.toObject());
    assert.equal(plan.genuineVariants, false);
    assert.equal(plan.childCount, 0);
    assert.equal(plan.rows[0].candidateSku, "SIMPLE-1");
    assert.equal(plan.rows[0].images.length, 2);
  });

  it("plans one child per genuine color and does not invent combinations", async () => {
    const product = await createProduct({
      ibsherId: "multi-1",
      itemCode: "MULTI-1",
      variants: [
        variant({ id: "v-black", color: { en: "Black" }, sizes: [{ _id: "s1", size: "small", stockQuantity: 2 }] }),
        variant({ id: "v-white", color: { en: "White" }, sizes: [{ _id: "s2", size: "small", stockQuantity: 3 }] }),
        variant({ id: "v-blue", color: { en: "Blue" }, sizes: [{ _id: "s3", size: "small", stockQuantity: 1 }] }),
      ],
    });
    const plan = planProductVariants(product.toObject());
    assert.equal(plan.shape, "color_only");
    assert.equal(plan.rows.length, 3);
    assert.deepEqual(
      plan.rows.map((row) => row.colorLabels.en),
      ["Black", "White", "Blue"]
    );
    assert.equal(plan.rows[0].stock, 2);
    assert.equal(plan.rows[1].stock, 3);
    assert.notEqual(plan.rows[0].stock, 6);
  });

  it("preserves existing color and size combinations without a cartesian product", async () => {
    const product = await createProduct({
      ibsherId: "combo-1",
      itemCode: "COMBO-1",
      variants: [
        variant({
          id: "v-black",
          color: { en: "Black" },
          sizes: [
            { _id: "s-s", size: "S", stockQuantity: 1 },
            { _id: "s-m", size: "M", stockQuantity: 2 },
          ],
        }),
        variant({
          id: "v-white",
          color: { en: "White" },
          sizes: [{ _id: "s-l", size: "L", stockQuantity: 5 }],
        }),
      ],
    });
    const plan = planProductVariants(product.toObject());
    assert.equal(plan.shape, "color_size");
    assert.equal(plan.rows.length, 3);
    assert.equal(
      plan.rows.some((row) => row.colorLabels.en === "White" && row.sizeLabel === "S"),
      false
    );
  });

  it("flags missing color data and missing variant SKUs with a stable candidate", async () => {
    const product = await createProduct({
      ibsherId: "missing-1",
      itemCode: "MISS-1",
      variants: [
        variant({ id: "v-missing", color: {}, images: [] }),
        variant({ id: "v-white", color: { en: "White" } }),
      ],
    });
    const plan = planProductVariants(product.toObject());
    assert.equal(plan.issues.includes("missing_color"), true);
    assert.equal(plan.issues.includes("missing_image"), true);
    const candidate = candidateVariantSku({
      parentSku: "MISS-1",
      ibsherId: "missing-1",
      variantId: "v-white",
      sizeId: "v-white-size",
      simple: false,
    });
    assert.equal(candidate, "MISS-1-v-white-v-white-size");
    assert.equal(
      candidateVariantSku({
        parentSku: "MISS-1",
        ibsherId: "missing-1",
        variantId: "v-white",
        sizeId: "v-white-size",
        simple: false,
      }),
      candidate
    );
  });

  it("blocks parent and variant SKU collisions", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "owner",
      itemCode: "COLLIDE-v1-s1",
      variants: [variant({ id: "owner-v", color: { en: "Black" } })],
    });
    await createProduct({
      ibsherId: "other",
      itemCode: "COLLIDE",
      variants: [
        variant({ id: "v1", color: { en: "White" }, sizes: [{ _id: "s1", size: "small", stockQuantity: 2 }] }),
        variant({ id: "v2", color: { en: "Blue" }, sizes: [{ _id: "s2", size: "small", stockQuantity: 2 }] }),
      ],
    });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&status=sku_conflict");
    assert.equal(listed.status, 200);
    assert.ok(listed.json.products.length >= 1);
  });

  it("flags shared or unknown stock instead of copying parent inventory", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "stock-1",
      itemCode: "STOCK-1",
      variants: [
        variant({
          id: "v1",
          color: { en: "Black" },
          sizes: [{ _id: "s1", size: "small" }],
        }),
        variant({
          id: "v2",
          color: { en: "White" },
          sizes: [{ _id: "s2", size: "small" }],
        }),
      ],
      extras: { overrides: { stock: 20 } },
    });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&status=missing_stock");
    assert.equal(listed.json.products.length, 1);
    const preview = await call("GET", `/api/admin/platforms/gini/variants/products/${listed.json.products[0].productId}`);
    assert.equal(preview.json.plan.rows.every((row) => row.stock == null), true);
    assert.equal(preview.json.plan.issues.includes("ambiguous_stock"), true);
  });

  it("flags missing variant images and does not substitute another color image", async () => {
    const product = await createProduct({
      ibsherId: "img-1",
      itemCode: "IMG-1",
      variants: [
        variant({ id: "v-black", color: { en: "Black" }, images: [{ url: "/uploads/products/black.webp", isMain: true }] }),
        variant({ id: "v-white", color: { en: "White" }, images: [] }),
      ],
    });
    const plan = planProductVariants(product.toObject());
    const white = plan.rows.find((row) => row.colorLabels.en === "White");
    assert.equal(white.image, "");
    assert.equal(white.imageCheck.ok, false);
    assert.equal(plan.issues.includes("missing_image"), true);
  });

  it("keeps vendor and collection blocked products ineligible", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "dup-a",
      itemCode: "DUP-VAR",
      variants: [
        variant({ id: "a1", color: { en: "Black" } }),
        variant({ id: "a2", color: { en: "White" } }),
      ],
    });
    await createProduct({
      ibsherId: "dup-b",
      itemCode: "DUP-VAR",
      extras: { vendorId: "vendor-b", vendorName: "Vendor B" },
      variants: [
        variant({ id: "b1", color: { en: "Black" } }),
        variant({ id: "b2", color: { en: "White" } }),
      ],
    });
    await refreshGiniDuplicateGroups();
    await saveGiniVendorMapping({ groupKey: "dup-var", productId: String(first._id) });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1");
    const blocked = listed.json.products.find((row) => row.parentSku === "DUP-VAR" && row.vendorBlocked);
    const selected = listed.json.products.find((row) => row.productId === String(first._id));
    assert.equal(selected.vendorBlocked, false);
    assert.ok(blocked);
    assert.equal(blocked.validationStatus === "ready", false);

    await createProduct({
      ibsherId: "nocol",
      itemCode: "NOCOL-1",
      extras: { collectionId: null },
      variants: [
        variant({ id: "n1", color: { en: "Black" } }),
        variant({ id: "n2", color: { en: "White" } }),
      ],
    });
    const again = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&q=NOCOL-1");
    assert.equal(again.json.products[0].collectionBlocked, true);
    assert.equal(again.json.products[0].validationStatus === "ready", false);
  });

  it("isolates mappings by merchant", async () => {
    await connectMerchant("6249");
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "p1",
      variants: [variant({ id: "v1", color: { en: "Black" } })],
    });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "Black" }), giniColorValue: "Black" });
    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: "9999" } });
    await GiniAttributeSnapshot.create({
      merchantId: "9999",
      attributes: [{ id: "55", name: "Color", type: "color", values: ["Black"] }],
      colorAttributeId: "55",
      colorConfigurationRequired: false,
    });
    const listed = await call("GET", "/api/admin/platforms/gini/color-mapping/colors");
    assert.equal(listed.json.summary.mappedColors, 0);
    assert.equal(await GiniColorMapping.countDocuments({ merchantId: "6249", status: "active" }), 1);
  });

  it("preserves existing Gini audit and mapping records", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "keep-a",
      itemCode: "KEEP-1",
      variants: [variant({ id: "k1", color: { en: "Black" } })],
    });
    await createProduct({
      ibsherId: "keep-b",
      itemCode: "KEEP-1",
      extras: { vendorId: "vendor-b", vendorName: "Vendor B" },
      variants: [variant({ id: "k2", color: { en: "White" } })],
    });
    await refreshGiniDuplicateGroups();
    await saveGiniVendorMapping({ groupKey: "keep-1", productId: String(first._id) });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    await GiniCatalogAuditJob.create({
      merchantId: "6249",
      status: "incomplete",
      complete: false,
      catalogReady: true,
      uniqueCount: 21190,
      reviewState: "provisional",
    });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: "audit-keep",
      giniProductId: "600149",
      matchStatus: "ambiguous",
      protectionStatus: "unknown",
      variantStatus: "pending",
    });
    await refreshGiniAttributes();
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "Black" }), giniColorValue: "Black" });
    const vendor = await GiniVendorMapping.findOne({ groupKey: "keep-1" }).lean();
    assert.equal(vendor.selectedProductId, String(first._id));
    const collection = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(collection.status, "active");
    const job = await GiniCatalogAuditJob.findOne({ merchantId: "6249" }).lean();
    assert.equal(job.uniqueCount, 21190);
    assert.equal(await GiniCatalogAuditProduct.countDocuments({ giniProductId: "600149" }), 1);
  });

  it("does not issue remote Gini product or attribute write requests", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      variants: [
        variant({ id: "v1", color: { en: "Black" } }),
        variant({ id: "v2", color: { en: "White" } }),
      ],
    });
    methods.length = 0;
    await call("POST", "/api/admin/platforms/gini/attributes/refresh");
    await call("PUT", `/api/admin/platforms/gini/color-mapping/colors/${encodeURIComponent(colorKeyFromColor({ en: "Black" }))}`, {
      body: { giniColorValue: "Black" },
    });
    await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1");
    assert.equal(methods.every((method) => method === "GET"), true);
    assert.equal(methods.includes("PUT"), false);
    assert.equal(methods.includes("POST"), false);
    assert.equal(methods.includes("DELETE"), false);
  });

  it("lets a mapped color-only variant pass local validation without a Gini Size attribute", async () => {
    await connectMerchant();
    attributePages = { 1: [{ id: 55, name: "Color", type: "color", values: ["Black", "White"] }] };
    await refreshGiniAttributes();
    const product = await createProduct({
      ibsherId: "color-only-ready",
      itemCode: "COLOR-ONLY-1",
      variants: [
        variant({ id: "v-black", color: { en: "Black" }, sizes: [{ _id: "s-black", size: "small", stockQuantity: 2 }] }),
        variant({ id: "v-white", color: { en: "White" }, sizes: [{ _id: "s-white", size: "small", stockQuantity: 3 }] }),
      ],
    });
    assert.equal(classifyProductShape(product.toObject()), "color_only");
    assert.equal(productHasGenuineSizeDimension(product.toObject()), false);
    await refreshGiniCategories();
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "Black" }), giniColorValue: "Black" });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "White" }), giniColorValue: "White" });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&q=COLOR-ONLY-1");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.products.length, 1);
    assert.equal(listed.json.products[0].shape, "color_only");
    assert.equal(listed.json.products[0].filters.includes("needs_size"), false);
    assert.equal(listed.json.products[0].validationStatus, "ready");
    const snapshot = await call("GET", "/api/admin/platforms/gini/attributes");
    assert.equal(snapshot.json.sizeConfigurationRequired, true);
  });

  it("does not require variant color or size attributes for simple products", async () => {
    await connectMerchant();
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "simple-ready",
      itemCode: "SIMPLE-READY",
      variants: [variant({ id: "v-simple", color: { en: "Black" }, sizes: [{ _id: "s1", size: "small", stockQuantity: 4 }] })],
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=0&q=SIMPLE-READY");
    assert.equal(listed.json.products.length, 1);
    assert.equal(listed.json.products[0].genuineVariants, false);
    assert.equal(listed.json.products[0].filters.includes("needs_color"), false);
    assert.equal(listed.json.products[0].filters.includes("needs_size"), false);
    assert.equal(listed.json.products[0].validationStatus, "ready");
  });

  it("requires size mapping only when a genuine size dimension exists", async () => {
    await connectMerchant();
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "color-size-1",
      itemCode: "COLOR-SIZE-1",
      variants: [
        variant({
          id: "v-black",
          color: { en: "Black" },
          sizes: [
            { _id: "s-s", size: "S", stockQuantity: 1 },
            { _id: "s-m", size: "M", stockQuantity: 2 },
          ],
        }),
        variant({
          id: "v-white",
          color: { en: "White" },
          sizes: [{ _id: "s-l", size: "L", stockQuantity: 5 }],
        }),
      ],
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "Black" }), giniColorValue: "Black" });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "White" }), giniColorValue: "White" });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&q=COLOR-SIZE-1");
    assert.equal(listed.json.products[0].filters.includes("needs_size"), true);
    assert.equal(listed.json.products[0].validationStatus === "ready", false);
  });

  it("blocks genuine variants with missing or stale color mappings", async () => {
    await connectMerchant();
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "stale-color",
      itemCode: "STALE-COLOR",
      variants: [
        variant({ id: "v-black", color: { en: "Black" } }),
        variant({ id: "v-white", color: { en: "White" } }),
      ],
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    const unmapped = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&q=STALE-COLOR");
    assert.equal(unmapped.json.products[0].filters.includes("needs_color"), true);
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "Black" }), giniColorValue: "Black" });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "White" }), giniColorValue: "White" });
    attributePages = { 1: [{ id: 55, name: "Color", type: "color", values: ["Black"] }, { id: 56, name: "Size", type: "select", values: ["small"] }] };
    await refreshGiniAttributes();
    const stale = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&q=STALE-COLOR");
    assert.equal(stale.json.products[0].filters.includes("needs_color"), true);
  });

  it("keeps candidate and approved SKUs stable and rejects conflicting approvals", async () => {
    await connectMerchant();
    await GiniVariantSku.syncIndexes();
    const product = await createProduct({
      ibsherId: "sku-stable",
      itemCode: "SKU-STABLE",
      variants: [
        variant({ id: "v-black", color: { en: "Black" }, sizes: [{ _id: "s-black", size: "small", stockQuantity: 2 }] }),
        variant({ id: "v-white", color: { en: "White" }, sizes: [{ _id: "s-white", size: "small", stockQuantity: 2 }] }),
      ],
    });
    const first = await call("GET", `/api/admin/platforms/gini/variants/products/${product._id}`);
    const second = await call("GET", `/api/admin/platforms/gini/variants/products/${product._id}`);
    assert.deepEqual(
      first.json.plan.rows.map((row) => row.candidateSku),
      second.json.plan.rows.map((row) => row.candidateSku)
    );
    const black = first.json.plan.rows[0];
    const white = first.json.plan.rows[1];
    const approved = await call("PUT", `/api/admin/platforms/gini/variants/products/${product._id}/sku`, {
      body: { variantId: black.variantId, sizeId: black.sizeId, sku: black.candidateSku },
    });
    assert.equal(approved.status, 200);
    const conflict = await call("PUT", `/api/admin/platforms/gini/variants/products/${product._id}/sku`, {
      body: { variantId: white.variantId, sizeId: white.sizeId, sku: black.candidateSku },
    });
    assert.equal(conflict.status, 409);
    const concurrent = await Promise.all([
      call("PUT", `/api/admin/platforms/gini/variants/products/${product._id}/sku`, {
        body: { variantId: white.variantId, sizeId: white.sizeId, sku: "SKU-STABLE-SHARED" },
      }),
      call("PUT", `/api/admin/platforms/gini/variants/products/${product._id}/sku`, {
        body: { variantId: black.variantId, sizeId: black.sizeId, sku: "SKU-STABLE-SHARED" },
      }),
    ]);
    const statuses = concurrent.map((row) => row.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    const preview = await call("GET", `/api/admin/platforms/gini/variants/products/${product._id}`);
    const approvedSkus = preview.json.plan.rows.map((row) => row.approvedSku).filter(Boolean);
    assert.equal(new Set(approvedSkus).size, approvedSkus.length);
  });

  it("keeps unverified remote SKU collisions unverified", async () => {
    await connectMerchant();
    const product = await createProduct({
      ibsherId: "remote-sku",
      itemCode: "REMOTE-SKU",
      variants: [
        variant({ id: "v-black", color: { en: "Black" }, sizes: [{ _id: "s-black", size: "small", stockQuantity: 2 }] }),
        variant({ id: "v-white", color: { en: "White" }, sizes: [{ _id: "s-white", size: "small", stockQuantity: 2 }] }),
      ],
    });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: "audit-remote",
      giniProductId: "700001",
      sku: "REMOTE-SKU-v-black-s-black",
      skuNormalized: "remote-sku-v-black-s-black",
      variantStatus: "pending",
      matchStatus: "unmatched",
    });
    const listed = await call("GET", "/api/admin/platforms/gini/variants/products?genuineOnly=1&q=REMOTE-SKU");
    assert.equal(listed.json.products[0].remoteVariantStatus, "unverified");
    assert.equal(listed.json.products[0].filters.includes("sku_conflict"), false);
    const preview = await call("GET", `/api/admin/platforms/gini/variants/products/${product._id}`);
    assert.equal(preview.json.remoteVariantStatus, "unverified");
  });

  it("keeps unknown CDN image sizes unverified", async () => {
    const check = validateVariantImage("https://cdn.ibsher.com/uploads/products/sample.webp");
    assert.equal(check.ok, true);
    assert.equal(check.sizeStatus, "unverified");
  });

  it("detects genuine size-only products and ignores a single placeholder size", async () => {
    const sizeOnly = await createProduct({
      ibsherId: "size-only-1",
      itemCode: "SIZE-ONLY-1",
      variants: [
        variant({
          id: "v-black",
          color: { en: "Black" },
          sizes: [
            { _id: "s-s", size: "S", stockQuantity: 2 },
            { _id: "s-m", size: "M", stockQuantity: 3 },
          ],
        }),
      ],
    });
    assert.equal(classifyProductShape(sizeOnly.toObject()), "size_only");
    assert.equal(productHasGenuineSizeDimension(sizeOnly.toObject()), true);
    const placeholder = await createProduct({
      ibsherId: "placeholder-1",
      itemCode: "PLACEHOLDER-1",
      variants: [variant({ id: "v-simple", color: { en: "Black" }, sizes: [{ _id: "s1", size: "small", stockQuantity: 4 }] })],
    });
    assert.equal(classifyProductShape(placeholder.toObject()), "simple");
    assert.equal(productHasGenuineSizeDimension(placeholder.toObject()), false);
  });

  it("classifies mixed one-size-per-color labels as ambiguous rather than genuine Color + Size", async () => {
    const product = await createProduct({
      ibsherId: "ambiguous-1",
      itemCode: "AMBIGUOUS-1",
      variants: [
        variant({ id: "v-black", color: { en: "Black" }, sizes: [{ _id: "s1", size: "small", stockQuantity: 2 }] }),
        variant({ id: "v-white", color: { en: "White" }, sizes: [{ _id: "s2", size: "medium", stockQuantity: 3 }] }),
      ],
    });
    assert.equal(classifyProductShape(product.toObject()), "ambiguous");
    assert.equal(productHasGenuineSizeDimension(product.toObject()), false);
  });

  it("lists only genuine size labels for Size Mapping and does not auto-create mappings", async () => {
    await connectMerchant();
    await refreshGiniAttributes();
    await createProduct({
      ibsherId: "map-size-1",
      itemCode: "MAP-SIZE-1",
      variants: [
        variant({
          id: "v-black",
          color: { en: "Black" },
          sizes: [
            { _id: "s-s", size: "S", stockQuantity: 1 },
            { _id: "s-m", size: "M", stockQuantity: 1 },
          ],
        }),
        variant({
          id: "v-blue",
          color: { en: "Blue" },
          sizes: [{ _id: "s-m-blue", size: "M", stockQuantity: 1 }],
        }),
      ],
    });
    await createProduct({
      ibsherId: "placeholder-map",
      itemCode: "PLACEHOLDER-MAP",
      variants: [variant({ id: "v1", color: { en: "Black" }, sizes: [{ _id: "s1", size: "small", stockQuantity: 4 }] })],
    });
    const listed = await call("GET", "/api/admin/platforms/gini/size-mapping/sizes");
    assert.equal(listed.status, 200);
    const keys = (listed.json.sizes || []).map((row) => row.sizeKey).sort();
    assert.deepEqual(keys, ["m", "s"]);
    assert.equal(listed.json.sizes.every((row) => row.mappingStatus === "unmapped"), true);
    assert.equal(await GiniSizeMapping.countDocuments({}), 0);
    const medium = (listed.json.sizes || []).find((row) => row.sizeKey === "m");
    assert.equal(medium?.productCount, 1);
    assert.deepEqual((medium?.sourceSizeIds || []).slice().sort(), ["s-m", "s-m-blue"]);
  });
});
