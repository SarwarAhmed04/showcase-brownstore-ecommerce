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
import { GiniCategorySnapshot } from "./models/GiniCategorySnapshot.js";
import { GiniCollectionMapping } from "./models/GiniCollectionMapping.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import {
  evaluateGiniCollectionEligibility,
  invalidateBrownstoreCollectionCache,
  loadBrownstoreCollections,
  refreshGiniCategories,
  saveGiniCollectionMapping,
} from "./services/giniCollectionMapping.js";
import { saveGiniVendorMapping } from "./services/giniVendorMapping.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-collection-test-secret";

const CLIENT_ID = "gini-col-client-id-9f3c";
const CLIENT_SECRET = "gini-col-client-secret-not-for-browser-aa11";

let memory;
let server;
let token;
const methods = [];
let categoryPayload = defaultCategories();
let categoryStatus = 200;

function defaultCategories() {
  return {
    data: [
      {
        id: 3,
        name: "Electronics",
        slug: "electronics",
        is_active: 1,
        subcategories: [
          { id: 12, name: "Audio", slug: "audio", is_active: 1 },
          { id: 13, name: "Phones", slug: "phones", is_active: 1 },
        ],
      },
      {
        id: 8,
        name: "Home",
        slug: "home",
        is_active: 1,
        subcategories: [{ id: 21, name: "Kitchen", slug: "kitchen", is_active: 1 }],
      },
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
    const path = new URL(url).pathname;
    if (path.endsWith("/ping")) {
      return mockResponse(200, {
        data: { ok: true, merchant: { id: 6249, business_name: "Brown Store" }, signature: { version: 2 } },
      });
    }
    if (path.endsWith("/profile")) {
      return mockResponse(200, { data: { id: 6249, business_name: "Brown Store" } });
    }
    if (path.endsWith("/categories")) {
      if (categoryStatus !== 200) return mockResponse(categoryStatus, { error: "unavailable" });
      return mockResponse(200, categoryPayload);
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

async function createProduct({ ibsherId, collectionId, collectionName, categoryId, subcategoryId, extras = {} }) {
  return Product.create({
    ibsherId,
    itemCode: extras.itemCode || ibsherId,
    name: { en: extras.name || ibsherId },
    price: 1000,
    isActive: true,
    category: { _id: categoryId, name: { en: extras.categoryName || categoryId } },
    subCategory: { _id: subcategoryId, name: { en: extras.subcategoryName || subcategoryId } },
    collectionName: collectionId
      ? { _id: collectionId, name: { en: collectionName || collectionId } }
      : undefined,
    createdBy: { _id: extras.vendorId || "vendor-a", name: extras.vendorName || "Vendor A" },
    variants: [
      {
        _id: `${ibsherId}-var`,
        color: { en: "Black" },
        images: [],
        sizes: [{ _id: `${ibsherId}-size`, size: "M", stockQuantity: 2 }],
      },
    ],
  });
}

describe("Gini collection mapping", { concurrency: 1 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-collections"));
    const user = await User.create({
      email: "gini-collection@brownstore.test",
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
    categoryPayload = defaultCategories();
    categoryStatus = 200;
    setGiniFetch(null);
    invalidateBrownstoreCollectionCache();
    await Promise.all([
      GiniConnection.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniCategorySnapshot.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      Product.deleteMany({}),
    ]);
  });

  it("requires administrator authorization", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/collection-mapping", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-collection-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/collection-mapping", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
  });

  it("loads the BrownStore category, subcategory, and collection hierarchy", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
      collectionName: "Headphones",
      extras: { categoryName: "Electronics", subcategoryName: "Audio" },
    });
    await createProduct({
      ibsherId: "p2",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
      collectionName: "Headphones",
    });
    await createProduct({
      ibsherId: "p3",
      categoryId: "cat-2",
      subcategoryId: "sub-2",
      collectionId: "col-2",
      collectionName: "Kettles",
    });
    const taxonomy = await loadBrownstoreCollections();
    assert.equal(taxonomy.collectionCount, 2);
    assert.equal(taxonomy.categoryCount, 2);
    assert.equal(taxonomy.subcategoryCount, 2);
    const headphones = taxonomy.collections.find((row) => row.collectionId === "col-1");
    assert.equal(headphones.productCount, 2);
    assert.equal(headphones.categoryId, "cat-1");
    assert.equal(headphones.subcategoryId, "sub-1");
    const listed = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.summary.totalCollections, 2);
    assert.equal(listed.json.collections.length, 2);
    assert.equal(listed.raw.includes(CLIENT_SECRET), false);
  });

  it("loads and caches the Gini taxonomy with GET only", async () => {
    await connectMerchant();
    const refreshed = await call("POST", "/api/admin/platforms/gini/collection-mapping/categories/refresh");
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.json.categoryCount, 2);
    assert.equal(refreshed.json.subcategoryCount, 3);
    assert.equal(refreshed.json.categories[0].id, "3");
    assert.equal(refreshed.json.categories[0].subcategories[0].id, "12");
    const cached = await call("GET", "/api/admin/platforms/gini/collection-mapping/categories");
    assert.equal(cached.status, 200);
    assert.equal(cached.json.categoryCount, 2);
    assert.ok(cached.json.refreshedAt);
    assert.equal(methods.every((method) => method === "GET" || method === "POST"), true);
    assert.equal(methods.includes("PUT"), false);
    assert.equal(methods.includes("PATCH"), false);
    assert.equal(methods.includes("DELETE"), false);
    const categoryGets = methods.filter((method, index) => method === "GET");
    assert.ok(categoryGets.length >= 1);
  });

  it("preserves the last valid taxonomy snapshot when refresh fails", async () => {
    await connectMerchant();
    await refreshGiniCategories();
    categoryStatus = 500;
    const failed = await call("POST", "/api/admin/platforms/gini/collection-mapping/categories/refresh");
    assert.equal(failed.status >= 400, true);
    const cached = await GiniCategorySnapshot.findOne({ merchantId: "6249" }).lean();
    assert.equal(cached.categoryCount, 2);
    assert.equal(cached.categories[0].name, "Electronics");
    assert.ok(cached.refreshedAt);
    assert.ok(cached.lastError);
  });

  it("saves a valid collection mapping and persists it", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
      collectionName: "Headphones",
    });
    await refreshGiniCategories();
    const saved = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-1", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12" },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.status, "active");
    assert.equal(saved.json.giniCategoryId, "3");
    assert.equal(saved.json.giniSubcategoryId, "12");
    const reloaded = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(reloaded.merchantId, "6249");
    assert.equal(reloaded.platform, "gini");
    assert.equal(reloaded.brownCategoryId, "cat-1");
    const listed = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections?status=mapped");
    assert.equal(listed.json.collections[0].mappingStatus, "mapped");
    assert.equal(listed.json.summary.mappedCollections, 1);
    assert.equal(listed.json.summary.coveredProductCount, 1);
  });

  it("rejects an invalid category and subcategory combination", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    await refreshGiniCategories();
    const rejected = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-1", {
      body: { giniCategoryId: "3", giniSubcategoryId: "21" },
    });
    assert.equal(rejected.status, 400);
    assert.equal(await GiniCollectionMapping.countDocuments(), 0);
  });

  it("rejects missing or invalid source collection IDs", async () => {
    await connectMerchant();
    await refreshGiniCategories();
    const missing = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/missing-col", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12" },
    });
    assert.equal(missing.status, 404);
    const blank = await saveGiniCollectionMapping({
      collectionId: "",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    }).catch((err) => err);
    assert.equal(blank.status, 400);
  });

  it("allows multiple collections to share the same Gini destination", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    await createProduct({
      ibsherId: "p2",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-2",
    });
    await refreshGiniCategories();
    const first = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-1", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12" },
    });
    const second = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-2", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12" },
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(await GiniCollectionMapping.countDocuments({ giniCategoryId: "3", giniSubcategoryId: "12" }), 2);
  });

  it("marks mappings stale when a saved Gini destination disappears", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    });
    categoryPayload = {
      data: [
        {
          id: 8,
          name: "Home",
          slug: "home",
          is_active: 1,
          subcategories: [{ id: 21, name: "Kitchen", slug: "kitchen", is_active: 1 }],
        },
      ],
    };
    await refreshGiniCategories();
    const mapping = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(mapping.status, "stale");
    assert.equal(mapping.giniCategoryId, "3");
    assert.equal(mapping.giniSubcategoryId, "12");
    const listed = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections?status=stale");
    assert.equal(listed.json.summary.staleMappings, 1);
  });

  it("isolates mappings by Gini merchant", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    });
    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: "7000" } });
    const listed = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.summary.mappedCollections, 0);
    assert.equal(listed.json.collections[0].mappingStatus, "unmapped");
    const original = await GiniCollectionMapping.findOne({ merchantId: "6249", brownCollectionId: "col-1" }).lean();
    assert.equal(original.status, "active");
  });

  it("searches and paginates collection cards on the server", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
      collectionName: "Headphones",
      extras: { categoryName: "Electronics", subcategoryName: "Audio" },
    });
    await createProduct({
      ibsherId: "p2",
      categoryId: "cat-2",
      subcategoryId: "sub-2",
      collectionId: "col-2",
      collectionName: "Kettles",
      extras: { categoryName: "Home", subcategoryName: "Kitchen" },
    });
    const search = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections?q=kettle");
    assert.equal(search.status, 200);
    assert.equal(search.json.collections.length, 1);
    assert.equal(search.json.collections[0].collectionId, "col-2");
    const page = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections?page=1&limit=1");
    assert.equal(page.json.collections.length, 1);
    assert.equal(page.json.pagination.total, 2);
    assert.equal(page.json.pagination.pages, 2);
    const filtered = await call(
      "GET",
      "/api/admin/platforms/gini/collection-mapping/collections?categoryId=cat-1&subcategoryId=sub-1"
    );
    assert.equal(filtered.json.collections.length, 1);
    assert.equal(filtered.json.collections[0].collectionId, "col-1");
  });

  it("blocks products with missing, unmapped, or stale collection mappings", async () => {
    await connectMerchant();
    const mapped = await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    const unmapped = await createProduct({
      ibsherId: "p2",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-2",
    });
    const missing = await createProduct({
      ibsherId: "p3",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "",
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    });
    const ok = await evaluateGiniCollectionEligibility(mapped.toObject());
    assert.equal(ok.eligible, true);
    const blocked = await evaluateGiniCollectionEligibility(unmapped.toObject());
    assert.equal(blocked.eligible, false);
    assert.equal(blocked.reason, "unmapped_collection");
    const review = await evaluateGiniCollectionEligibility(missing.toObject());
    assert.equal(review.eligible, false);
    assert.equal(review.reason, "missing_collection");
    assert.equal(review.review, "manual");
    await GiniCollectionMapping.updateOne({ brownCollectionId: "col-1" }, { $set: { status: "stale" } });
    const stale = await evaluateGiniCollectionEligibility(mapped.toObject());
    assert.equal(stale.eligible, false);
    assert.equal(stale.reason, "stale_collection_mapping");
  });

  it("preserves vendor mappings and the provisional catalog audit", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
      extras: { itemCode: "DUP-1", vendorId: "vendor-a", vendorName: "Vendor A" },
    });
    await createProduct({
      ibsherId: "p2",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-2",
      extras: { itemCode: "DUP-1", vendorId: "vendor-b", vendorName: "Vendor B" },
    });
    const { refreshGiniDuplicateGroups } = await import("./services/giniVendorMapping.js");
    await refreshGiniDuplicateGroups();
    await saveGiniVendorMapping({ groupKey: "dup-1", productId: String(first._id) });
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
    await refreshGiniCategories();
    await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    });
    const vendor = await GiniVendorMapping.findOne({ groupKey: "dup-1" }).lean();
    assert.equal(vendor.selectedProductId, String(first._id));
    assert.equal(vendor.status, "active");
    const job = await GiniCatalogAuditJob.findOne({ merchantId: "6249" }).lean();
    assert.equal(job.uniqueCount, 21190);
    assert.equal(job.reviewState, "provisional");
    assert.equal(await GiniCatalogAuditProduct.countDocuments({ giniProductId: "600149" }), 1);
  });

  it("keeps GET mapping endpoints read-only and reports live stale destinations", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    });
    const before = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    await GiniCategorySnapshot.updateOne(
      { merchantId: "6249" },
      { $set: { "categories.0.subcategories.0.id": "99" } }
    );
    const listed = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections?status=stale");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.summary.staleMappings, 1);
    assert.equal(listed.json.collections[0].mappingStatus, "stale");
    const after = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(after.status, "active");
    assert.equal(after.revision, before.revision);
    assert.equal(String(after.updatedAt), String(before.updatedAt));
    assert.equal(after.giniCategoryId, "3");
    assert.equal(after.giniSubcategoryId, "12");
  });

  it("rejects inactive destinations and invalid parent combinations", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    categoryPayload = {
      data: [
        {
          id: 3,
          name: "Electronics",
          slug: "electronics",
          is_active: 1,
          subcategories: [
            { id: 12, name: "Audio", slug: "audio", is_active: 0 },
            { id: 13, name: "Phones", slug: "phones", is_active: 1 },
          ],
        },
        {
          id: 8,
          name: "Home",
          slug: "home",
          is_active: 0,
          subcategories: [{ id: 21, name: "Kitchen", slug: "kitchen", is_active: 1 }],
        },
      ],
    };
    await refreshGiniCategories();
    const inactiveSub = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-1", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12" },
    });
    assert.equal(inactiveSub.status, 400);
    const inactiveCat = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-1", {
      body: { giniCategoryId: "8", giniSubcategoryId: "21" },
    });
    assert.equal(inactiveCat.status, 400);
    const wrongParent = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-1", {
      body: { giniCategoryId: "3", giniSubcategoryId: "21" },
    });
    assert.equal(wrongParent.status, 400);
    assert.equal(await GiniCollectionMapping.countDocuments(), 0);
  });

  it("requires manual review for mixed hierarchies and does not auto-select a dominant path", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-mix",
      collectionName: "Mixed",
    });
    await createProduct({
      ibsherId: "p2",
      categoryId: "cat-2",
      subcategoryId: "sub-2",
      collectionId: "col-mix",
      collectionName: "Mixed",
    });
    await refreshGiniCategories();
    const taxonomy = await loadBrownstoreCollections({ bypassCache: true });
    const mixed = taxonomy.collections.find((row) => row.collectionId === "col-mix");
    assert.equal(mixed.mixedHierarchy, true);
    assert.equal(mixed.hierarchyPaths.length, 2);
    assert.equal(mixed.categoryId, "");
    const denied = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-mix", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12" },
    });
    assert.equal(denied.status, 409);
    const saved = await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-mix", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12", acknowledgeMixedHierarchy: true },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.mixedHierarchyReviewed, true);
    const listed = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections");
    assert.equal(listed.json.collections[0].hierarchyPaths.length, 2);
  });

  it("detects renamed destinations after a stored baseline and searches Gini names", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
      collectionName: "Headphones",
    });
    await refreshGiniCategories();
    await saveGiniCollectionMapping({
      collectionId: "col-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
    });
    const search = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections?q=audio");
    assert.equal(search.json.collections.length, 1);
    await GiniCategorySnapshot.updateOne(
      { merchantId: "6249" },
      { $set: { "categories.0.subcategories.0.name": "Sound", "categories.0.subcategories.0.slug": "sound" } }
    );
    const listed = await call("GET", "/api/admin/platforms/gini/collection-mapping/collections?status=stale");
    assert.equal(listed.json.collections[0].reviewReasons.includes("gini_subcategory_renamed"), true);
    const mapping = await GiniCollectionMapping.findOne({ brownCollectionId: "col-1" }).lean();
    assert.equal(mapping.status, "active");
    assert.equal(mapping.giniSubcategoryId, "12");
  });

  it("reuses cached collection aggregation until products change", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    const first = await loadBrownstoreCollections();
    const second = await loadBrownstoreCollections();
    assert.equal(first.collectionCount, 1);
    assert.equal(second.collectionCount, 1);
    await createProduct({
      ibsherId: "p2",
      categoryId: "cat-2",
      subcategoryId: "sub-2",
      collectionId: "col-2",
    });
    const third = await loadBrownstoreCollections();
    assert.equal(third.collectionCount, 2);
  });

  it("does not issue remote Gini product write requests", async () => {
    await connectMerchant();
    await createProduct({
      ibsherId: "p1",
      categoryId: "cat-1",
      subcategoryId: "sub-1",
      collectionId: "col-1",
    });
    methods.length = 0;
    await call("POST", "/api/admin/platforms/gini/collection-mapping/categories/refresh");
    await call("PUT", "/api/admin/platforms/gini/collection-mapping/collections/col-1", {
      body: { giniCategoryId: "3", giniSubcategoryId: "12" },
    });
    await call("DELETE", "/api/admin/platforms/gini/collection-mapping/collections/col-1");
    assert.equal(methods.every((method) => method === "GET"), true);
  });
});
