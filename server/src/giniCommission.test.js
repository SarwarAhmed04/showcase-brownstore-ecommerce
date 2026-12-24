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
import { GiniCollectionMapping } from "./models/GiniCollectionMapping.js";
import { GiniColorMapping } from "./models/GiniColorMapping.js";
import { GiniCatalogAuditJob } from "./models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "./models/GiniCatalogAuditProduct.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { refreshGiniAttributes, saveGiniColorMapping } from "./services/giniVariantMapping.js";
import { colorKeyFromColor } from "./utils/giniVariantPlan.js";
import { previewGiniProductPrice, previewGiniVariantPrices } from "./utils/giniPricing.js";
import { applyCommissionRate, roundUpPlatformPrice } from "./utils/commission.js";
import { planProductVariants } from "./utils/giniVariantPlan.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-commission-test-secret";

const CLIENT_ID = "gini-com-client-id-9f3c";
const CLIENT_SECRET = "gini-com-client-secret-not-for-browser-aa11";

let memory;
let server;
let token;
const methods = [];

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
      return mockResponse(200, [
        { id: 55, name: "Color", type: "color", values: ["Black", "White"] },
        { id: 56, name: "Size", type: "select", values: ["S", "M", "L", "small"] },
      ]);
    }
    return mockResponse(404, { error: "not found" });
  });
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  installFetch();
  await testGiniConnection({});
}

function variant({ id, color, sizes, price }) {
  return {
    _id: id,
    color,
    images: [{ url: "/uploads/products/sample.webp", isMain: true }],
    sizes: sizes || [{ _id: `${id}-size`, size: "small", stockQuantity: 4 }],
    ...(price != null ? { price } : {}),
  };
}

async function createProduct({ ibsherId, itemCode, extras = {} }) {
  return Product.create({
    ibsherId,
    itemCode: itemCode || ibsherId,
    name: { en: extras.name || ibsherId },
    price: extras.price ?? 100000,
    discountPrice: extras.discountPrice ?? 0,
    ibsherDiscountPrice: extras.ibsherDiscountPrice ?? 0,
    isActive: extras.isActive !== false,
    category: { _id: extras.categoryId || "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: extras.subCategoryId || "sub-1", name: { en: "Audio" } },
    collectionName: { _id: extras.collectionId || "col-1", name: { en: "Headphones" } },
    brand: { _id: extras.brandId || "brand-1", name: { en: "Brown" } },
    createdBy: { _id: extras.vendorId || "vendor-a", name: extras.vendorName || "Vendor A" },
    variants: extras.variants || [variant({ id: `${ibsherId}-var`, color: { en: "Black" } })],
    overrides: extras.overrides,
  });
}

async function saveRule(body) {
  return call("POST", "/api/admin/platforms/gini/commissions", { body });
}

describe("Gini commission rules", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-commissions"));
    const user = await User.create({
      email: "gini-commission@brownstore.test",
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
    setGiniFetch(null);
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      User.deleteMany({ email: "gini-commission-regular@brownstore.test" }),
      GiniConnection.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniColorMapping.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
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
    const unauth = await call("GET", "/api/admin/platforms/gini/commissions", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-commission-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/commissions", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
    const blockedSave = await call("POST", "/api/admin/platforms/gini/commissions", {
      tokenValue: regularToken,
      body: { scope: "all", percentage: 10 },
    });
    assert.equal(blockedSave.status, 403);
  });

  it("supports every BrownStore commission scope for Gini only", async () => {
    await createProduct({ ibsherId: "scope-1" });
    const scopes = [
      { scope: "all", percentage: 5 },
      { scope: "category", targetId: "cat-1", percentage: 6 },
      { scope: "subcategory", targetId: "sub-1", percentage: 7 },
      { scope: "collection", targetId: "col-1", percentage: 8 },
      { scope: "brand", targetId: "brand-1", percentage: 9 },
      { scope: "vendor", targetId: "vendor-a", percentage: 10 },
      { scope: "filter", vendorId: "vendor-a", brandId: "brand-1", categoryId: "cat-1", percentage: 11 },
    ];
    for (const body of scopes) {
      const saved = await saveRule(body);
      assert.equal(saved.status, 200, saved.raw);
      assert.equal(saved.json.commission.partner, "gini");
      assert.equal(saved.json.commission.scope, body.scope);
    }
    const listed = await call("GET", "/api/admin/platforms/gini/commissions");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.commissions.length, 7);
    assert.equal(listed.json.commissions.every((rule) => rule.partner === "gini"), true);
  });

  it("isolates Gini commission changes from Miswag and Elryan records", async () => {
    await createProduct({ ibsherId: "iso-1" });
    const saved = await saveRule({ scope: "all", percentage: 15 });
    assert.equal(saved.status, 200);
    const giniId = saved.json.commission.id;
    const miswag = await Commission.findOne({ partner: "miswag" }).lean();
    const stolen = await call("PATCH", `/api/admin/platforms/gini/commissions/${miswag._id}`, {
      body: { percentage: 99 },
    });
    assert.equal(stolen.status, 404);
    const deleted = await call("DELETE", `/api/admin/platforms/gini/commissions/${miswag._id}`);
    assert.equal(deleted.status, 404);
    await call("PATCH", `/api/admin/platforms/gini/commissions/${giniId}`, { body: { isActive: false } });
    await call("DELETE", `/api/admin/platforms/gini/commissions/${giniId}`);
    const remaining = await Commission.find().lean();
    assert.equal(remaining.length, 2);
    assert.equal(remaining.find((rule) => rule.partner === "miswag").percentage, 12);
    assert.equal(remaining.find((rule) => rule.partner === "elryan").percentage, 8);
  });

  it("keeps existing commission precedence and custom filter specificity", async () => {
    const product = await createProduct({ ibsherId: "prec-1" });
    await saveRule({ scope: "all", percentage: 1 });
    await saveRule({ scope: "category", targetId: "cat-1", percentage: 2 });
    await saveRule({ scope: "brand", targetId: "brand-1", percentage: 3 });
    await saveRule({ scope: "subcategory", targetId: "sub-1", percentage: 4 });
    await saveRule({ scope: "collection", targetId: "col-1", percentage: 5 });
    await saveRule({ scope: "vendor", targetId: "vendor-a", percentage: 6 });
    await saveRule({ scope: "filter", vendorId: "vendor-a", percentage: 7 });
    await saveRule({
      scope: "filter",
      vendorId: "vendor-a",
      brandId: "brand-1",
      categoryId: "cat-1",
      percentage: 9,
    });
    const preview = await call("GET", `/api/admin/platforms/gini/commissions/preview/${product._id}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.pricing.commissionScope, "filter");
    assert.equal(preview.json.pricing.commissionPercentage, 9);
    const rules = await Commission.find({ partner: "gini" }).lean();
    const explained = previewGiniProductPrice(product.toObject(), rules);
    assert.equal(explained.winningRule.scope, "filter");
    assert.equal(explained.commissionPercentage, 9);
  });

  it("ignores inactive rules and reports the existing no-rule behavior", async () => {
    const product = await createProduct({ ibsherId: "none-1", extras: { price: 7001 } });
    const saved = await saveRule({ scope: "all", percentage: 10 });
    await call("PATCH", `/api/admin/platforms/gini/commissions/${saved.json.commission.id}`, {
      body: { isActive: false },
    });
    const preview = await call("GET", `/api/admin/platforms/gini/commissions/preview/${product._id}`);
    assert.equal(preview.json.pricing.noRuleApplies, true);
    assert.equal(preview.json.pricing.commissionPercentage, 0);
    assert.equal(preview.json.pricing.storePrice, 7001);
    assert.equal(preview.json.pricing.finalPrice, 7250);
    assert.equal(preview.json.pricing.selectionNote.includes("0%"), true);
  });

  it("flags ambiguous winning rules for price review", async () => {
    const product = await createProduct({ ibsherId: "amb-1", extras: { price: 100000 } });
    const preview = previewGiniProductPrice(product.toObject(), [
      { partner: "gini", scope: "vendor", targetId: "vendor-a", percentage: 10, isActive: true },
      { partner: "gini", scope: "vendor", targetId: "vendor-a", percentage: 12, isActive: true },
    ]);
    assert.equal(preview.ambiguous, true);
    assert.equal(preview.priceReview, true);
    assert.equal(preview.pricingStatus, "price_review");
    assert.equal(preview.finalPrice, null);
  });

  it("uses the existing normal and discount price policy with 250 IQD rounding", async () => {
    const regular = await createProduct({ ibsherId: "price-1", extras: { price: 7000 } });
    await saveRule({ scope: "all", percentage: 10 });
    const regularPreview = await call("GET", `/api/admin/platforms/gini/commissions/preview/${regular._id}`);
    assert.equal(regularPreview.json.pricing.storePrice, 7000);
    assert.equal(regularPreview.json.pricing.rawPrice, 7700);
    assert.equal(regularPreview.json.pricing.finalPrice, 7750);
    assert.equal(applyCommissionRate(7000, 10), 7750);

    const discounted = await createProduct({
      ibsherId: "price-2",
      extras: { price: 100000, overrides: { discountPrice: 80000 } },
    });
    const discountPreview = await call("GET", `/api/admin/platforms/gini/commissions/preview/${discounted._id}`);
    assert.equal(discountPreview.json.pricing.storePrice, 80000);
    assert.equal(discountPreview.json.pricing.hasDiscount, true);
    assert.equal(discountPreview.json.pricing.finalPrice, 88000);

    const exact = await createProduct({ ibsherId: "price-3", extras: { price: 100000 } });
    const exactPreview = await call("GET", `/api/admin/platforms/gini/commissions/preview/${exact._id}`);
    assert.equal(exactPreview.json.pricing.finalPrice, 110000);
    assert.equal(roundUpPlatformPrice(110000), 110000);
  });

  it("previews genuine variant price differences and blocks invalid prices", async () => {
    await saveRule({ scope: "all", percentage: 10 });
    const product = await createProduct({
      ibsherId: "var-price",
      extras: {
        price: 100000,
        variants: [
          variant({ id: "v-black", color: { en: "Black" }, price: 100000 }),
          variant({ id: "v-white", color: { en: "White" }, price: 120000 }),
        ],
      },
    });
    const plan = planProductVariants(product.toObject());
    const priced = previewGiniVariantPrices(
      product.toObject(),
      plan,
      await Commission.find({ partner: "gini" }).lean()
    );
    const finals = priced.rows.map((row) => row.finalPrice).sort((a, b) => a - b);
    assert.deepEqual(finals, [110000, 132000]);
    assert.equal(priced.rows.every((row) => row.priceSource === "variant"), true);

    const invalid = await createProduct({
      ibsherId: "bad-price",
      extras: { price: 0 },
    });
    const invalidPreview = await call("GET", `/api/admin/platforms/gini/commissions/preview/${invalid._id}`);
    assert.equal(invalidPreview.json.pricing.priceReview, true);
    assert.equal(invalidPreview.json.pricing.finalPrice, null);
    assert.equal(invalidPreview.json.readiness.filters.includes("price_review"), true);
  });

  it("keeps combined eligibility blocked by vendor and collection mapping", async () => {
    await connectMerchant();
    await refreshGiniCategories();
    await refreshGiniAttributes();
    const product = await createProduct({
      ibsherId: "ready-1",
      extras: {
        variants: [
          variant({ id: "v-black", color: { en: "Black" } }),
          variant({ id: "v-white", color: { en: "White" } }),
        ],
      },
    });
    await saveRule({ scope: "all", percentage: 10 });
    const blocked = await call("GET", `/api/admin/platforms/gini/commissions/preview/${product._id}`);
    assert.equal(blocked.json.pricing.finalPrice, 110000);
    assert.equal(blocked.json.readiness.locallyReady, false);
    assert.equal(blocked.json.readiness.remotelyVerified, false);
    await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "Black" }), giniColorValue: "Black" });
    await saveGiniColorMapping({ colorKey: colorKeyFromColor({ en: "White" }), giniColorValue: "White" });
    const mapped = await call("GET", `/api/admin/platforms/gini/commissions/preview/${product._id}`);
    assert.equal(mapped.json.readiness.collectionEligibility.eligible, true);
    assert.equal(mapped.json.readiness.remoteVariantStatus, "unverified");
    assert.equal(mapped.json.readiness.remotelyVerified, false);
  });

  it("does not issue remote Gini product writes", async () => {
    await connectMerchant();
    await createProduct({ ibsherId: "write-1" });
    methods.length = 0;
    await saveRule({ scope: "all", percentage: 10 });
    await call("GET", "/api/admin/platforms/gini/commissions");
    await call("GET", "/api/admin/platforms/gini/commissions/preview?limit=12");
    assert.equal(methods.every((method) => method === "GET"), true);
    assert.equal(methods.includes("PUT"), false);
    assert.equal(methods.includes("POST"), false);
    assert.equal(methods.includes("DELETE"), false);
  });
});
