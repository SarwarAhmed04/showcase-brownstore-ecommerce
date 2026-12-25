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
import { GiniDuplicateSkuGroup } from "./models/GiniDuplicateSkuGroup.js";
import { GiniSkuGroupIndex } from "./models/GiniSkuGroupIndex.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import {
  evaluateGiniVendorEligibility,
  refreshGiniDuplicateGroups,
  saveGiniVendorMapping,
} from "./services/giniVendorMapping.js";
import { buildDuplicateSkuGroups } from "./utils/giniSkuGroups.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-mapping-test-secret";

const CLIENT_ID = "gini-map-client-id-9f3c";
const CLIENT_SECRET = "gini-map-client-secret-not-for-browser-aa11";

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

async function connectMerchant(merchantId = "6249") {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  setGiniFetch(async (url, options) => {
    methods.push(String(options?.method || "GET").toUpperCase());
    const path = new URL(url).pathname;
    if (path.endsWith("/ping")) {
      return mockResponse(200, {
        data: { ok: true, merchant: { id: Number(merchantId), business_name: "Brown Store" }, signature: { version: 2 } },
      });
    }
    if (path.endsWith("/profile")) {
      return mockResponse(200, { data: { id: Number(merchantId), business_name: "Brown Store" } });
    }
    return mockResponse(404, { error: "not found" });
  });
  await testGiniConnection({});
  if (merchantId !== "6249") {
    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: String(merchantId) } });
  }
}

async function createProduct({ ibsherId, itemCode, vendorId, vendorName, extras = {} }) {
  return Product.create({
    ibsherId,
    itemCode,
    name: { en: extras.name || itemCode },
    price: extras.price ?? 1000,
    isActive: extras.isActive !== false,
    createdBy: { _id: vendorId, name: vendorName },
    variants: extras.variants || [
      {
        _id: `${ibsherId}-var`,
        color: { en: "Black" },
        images: [],
        sizes: [{ _id: `${ibsherId}-size`, size: "M", stockQuantity: extras.stock ?? 4 }],
      },
    ],
    overrides: extras.overrides || {},
  });
}

describe("Gini SKU duplicate grouping", () => {
  it("keeps unique SKUs eligible and ignores same-product variants", () => {
    const groups = buildDuplicateSkuGroups([
      {
        _id: "p1",
        ibsherId: "ibs-1",
        itemCode: "UNIQUE-1",
        name: { en: "One" },
        createdBy: { _id: "v1", name: "Vendor A" },
        variants: [
          { _id: "var-1", sku: "UNIQUE-1-BLK", sizes: [{ _id: "size-1", sku: "UNIQUE-1-BLK-M" }] },
          { _id: "var-2", sku: "UNIQUE-1-RED", sizes: [{ _id: "size-2" }] },
        ],
      },
    ]);
    assert.equal(groups.length, 0);
  });

  it("groups two vendors that share one SKU and detects normalization collisions", () => {
    const groups = buildDuplicateSkuGroups([
      {
        _id: "p1",
        ibsherId: "ibs-1",
        itemCode: "16 PRO",
        name: { en: "Phone A" },
        createdBy: { _id: "v1", name: "Vendor A" },
      },
      {
        _id: "p2",
        ibsherId: "ibs-2",
        itemCode: "16-pro",
        name: { en: "Phone B" },
        createdBy: { _id: "v2", name: "Vendor B" },
      },
    ]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].groupKey, "16-pro");
    assert.equal(groups[0].candidateCount, 2);
    assert.equal(groups[0].kinds.includes("normalization_collision"), true);
  });

  it("detects parent and variant SKU collisions across products", () => {
    const groups = buildDuplicateSkuGroups([
      {
        _id: "p1",
        ibsherId: "ibs-1",
        itemCode: "PARENT-1",
        createdBy: { _id: "v1", name: "Vendor A" },
        variants: [{ sku: "SHARED-VAR" }],
      },
      {
        _id: "p2",
        ibsherId: "ibs-2",
        itemCode: "SHARED-VAR",
        createdBy: { _id: "v2", name: "Vendor B" },
      },
    ]);
    const group = groups.find((row) => row.groupKey === "shared-var");
    assert.equal(Boolean(group), true);
    assert.equal(group.kinds.includes("parent_variant_collision"), true);
  });

  it("uses SKU overrides as the effective outbound SKU", () => {
    const groups = buildDuplicateSkuGroups([
      {
        _id: "p1",
        ibsherId: "ibs-1",
        itemCode: "OLD-1",
        overrides: { sku: "LIVE-SKU" },
        createdBy: { _id: "v1", name: "Vendor A" },
      },
      {
        _id: "p2",
        ibsherId: "ibs-2",
        itemCode: "LIVE-SKU",
        createdBy: { _id: "v2", name: "Vendor B" },
      },
    ]);
    assert.equal(groups.some((row) => row.groupKey === "live-sku" && row.candidateCount === 2), true);
  });
});

describe("Gini vendor mapping", { concurrency: 1 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-mapping"));
    await GiniVendorMapping.syncIndexes();
    const user = await User.create({
      email: "gini-mapping@brownstore.test",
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
      GiniConnection.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniDuplicateSkuGroup.deleteMany({}),
      GiniSkuGroupIndex.deleteMany({}),
      Product.deleteMany({}),
    ]);
  });

  it("requires administrator authorization", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/vendor-mapping", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-mapping-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/vendor-mapping", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
  });

  it("does not select a vendor automatically and blocks unresolved duplicates", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "ibs-a",
      itemCode: "DUP-1",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const second = await createProduct({
      ibsherId: "ibs-b",
      itemCode: "DUP-1",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await createProduct({
      ibsherId: "ibs-u",
      itemCode: "UNIQUE-9",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const unique = await Product.findOne({ ibsherId: "ibs-u" }).lean();

    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.summary.totalGroups, 1);
    assert.equal(listed.json.summary.mappedGroups, 0);
    assert.equal(listed.json.groups[0].mapping, null);
    assert.equal(listed.json.groups[0].candidates.every((row) => row.status === "unresolved"), true);

    const blocked = await evaluateGiniVendorEligibility(first._id);
    assert.equal(blocked.eligible, false);
    assert.equal(blocked.reason, "unresolved_duplicate");
    const uniqueEligible = await evaluateGiniVendorEligibility(unique._id);
    assert.equal(uniqueEligible.eligible, true);
    assert.equal(uniqueEligible.reason, "unique_sku");
    assert.equal(String(second._id).length > 0, true);
  });

  it("saves exactly one candidate and blocks the others for Gini only", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "ibs-a",
      itemCode: "DUP-2",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const second = await createProduct({
      ibsherId: "ibs-b",
      itemCode: "DUP-2",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await refreshGiniDuplicateGroups();
    const saved = await call("PUT", "/api/admin/platforms/gini/vendor-mapping/groups/dup-2", {
      body: { productId: String(first._id) },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.mapping.selectedProductId, String(first._id));
    assert.equal(saved.json.mapping.selectedVendorId, "vendor-a");
    assert.equal(saved.json.mapping.selectedIbsherId, "ibs-a");

    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    const statuses = Object.fromEntries(listed.json.groups[0].candidates.map((row) => [row.productId, row.status]));
    assert.equal(statuses[String(first._id)], "selected");
    assert.equal(statuses[String(second._id)], "blocked");

    const selected = await evaluateGiniVendorEligibility(first._id);
    const other = await evaluateGiniVendorEligibility(second._id);
    assert.equal(selected.eligible, true);
    assert.equal(other.eligible, false);
    assert.equal(other.reason, "blocked_for_gini");

    const unchanged = await Product.findById(second._id).lean();
    assert.equal(unchanged.isActive, true);
    assert.equal(unchanged.createdBy._id, "vendor-b");
    assert.equal(methods.every((method) => method === "GET"), true);
    assert.equal(saved.raw.includes(CLIENT_SECRET), false);
  });

  it("changes the selected candidate and persists after reload", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "ibs-a",
      itemCode: "DUP-3",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const second = await createProduct({
      ibsherId: "ibs-b",
      itemCode: "DUP-3",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await refreshGiniDuplicateGroups();
    await saveGiniVendorMapping({ groupKey: "dup-3", productId: String(first._id) });
    const changed = await call("PUT", "/api/admin/platforms/gini/vendor-mapping/groups/dup-3", {
      body: { productId: String(second._id) },
    });
    assert.equal(changed.status, 200);
    const stored = await GiniVendorMapping.findOne({ groupKey: "dup-3" }).lean();
    assert.equal(stored.selectedProductId, String(second._id));
    assert.equal(stored.previousProductId, String(first._id));
    const reloaded = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=mapped");
    assert.equal(reloaded.json.groups[0].mapping.selectedProductId, String(second._id));
  });

  it("marks mappings stale without selecting a replacement", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "ibs-a",
      itemCode: "DUP-4",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "ibs-b",
      itemCode: "DUP-4",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await refreshGiniDuplicateGroups();
    await saveGiniVendorMapping({ groupKey: "dup-4", productId: String(first._id) });
    await Product.updateOne({ _id: first._id }, { $set: { createdBy: { _id: "vendor-z", name: "Vendor Z" } } });
    await refreshGiniDuplicateGroups();
    const after = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    const stale = after.json.groups.find((row) => row.groupKey === "dup-4");
    assert.equal(Boolean(stale), true);
    assert.equal(stale.mapping.status, "stale");
    assert.equal(stale.mapping.selectedProductId, String(first._id));
    assert.equal(stale.candidates.some((row) => row.status === "selected"), false);
    const eligibility = await evaluateGiniVendorEligibility(first._id);
    assert.equal(eligibility.eligible, false);
  });

  it("prevents concurrent updates from creating two winners", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "ibs-a",
      itemCode: "DUP-5",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const second = await createProduct({
      ibsherId: "ibs-b",
      itemCode: "DUP-5",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await refreshGiniDuplicateGroups();
    const results = await Promise.allSettled([
      saveGiniVendorMapping({ groupKey: "dup-5", productId: String(first._id) }),
      saveGiniVendorMapping({ groupKey: "dup-5", productId: String(second._id) }),
    ]);
    const stored = await GiniVendorMapping.find({ merchantId: "6249", groupKey: "dup-5" }).lean();
    assert.equal(stored.length, 1);
    assert.equal(["active"].includes(stored[0].status), true);
    assert.equal([String(first._id), String(second._id)].includes(stored[0].selectedProductId), true);
    assert.equal(results.some((row) => row.status === "fulfilled"), true);
  });

  it("isolates mappings by merchant and preserves audit records", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "ibs-a",
      itemCode: "DUP-6",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "ibs-b",
      itemCode: "DUP-6",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    const job = await GiniCatalogAuditJob.create({
      merchantId: "6249",
      status: "incomplete",
      uniqueCount: 1,
      catalogReady: true,
      page: 1,
      lastPage: 1,
    });
    await GiniCatalogAuditProduct.create({
      merchantId: "6249",
      auditId: String(job._id),
      giniProductId: "9001",
      sku: "DUP-6",
      skuNormalized: "dup-6",
      matchStatus: "ambiguous",
      protectionStatus: "unknown",
      variantStatus: "pending",
    });
    await refreshGiniDuplicateGroups();
    await saveGiniVendorMapping({ groupKey: "dup-6", productId: String(first._id) });

    const auditListed = await call("GET", "/api/admin/platforms/gini/audit/products");
    assert.equal(auditListed.json.products.length, 1);
    assert.equal(auditListed.json.products[0].matchStatus, "ambiguous");
    assert.equal(auditListed.json.products[0].protectionStatus, "unknown");
    assert.equal(auditListed.json.products[0].variantStatus, "pending");
    assert.equal(auditListed.json.products[0].vendorMapping.selectedProductId, String(first._id));

    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: "7000" } });
    const other = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    assert.equal(other.json.summary.merchantId, "7000");
    assert.equal(other.json.summary.mappedGroups, 0);
    const remainingAudit = await GiniCatalogAuditProduct.countDocuments({ merchantId: "6249" });
    assert.equal(remainingAudit, 1);
    const originalMapping = await GiniVendorMapping.findOne({ merchantId: "6249", groupKey: "dup-6" }).lean();
    assert.equal(originalMapping.selectedProductId, String(first._id));
  });
});
