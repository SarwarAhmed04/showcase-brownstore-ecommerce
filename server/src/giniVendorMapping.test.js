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
import { GiniProductIdentity } from "./models/GiniProductIdentity.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import {
  evaluateGiniVendorEligibility,
  invalidateLiveVendorMappingContext,
  loadLiveVendorMappingContext,
  refreshGiniDuplicateGroups,
  saveGiniVendorMapping,
} from "./services/giniVendorMapping.js";
import { vendorEligibility } from "./services/giniVariantMapping.js";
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
    invalidateLiveVendorMappingContext();
    await Promise.all([
      GiniConnection.deleteMany({}),
      GiniCatalogAuditJob.deleteMany({}),
      GiniCatalogAuditProduct.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
      GiniDuplicateSkuGroup.deleteMany({}),
      GiniSkuGroupIndex.deleteMany({}),
      GiniProductIdentity.deleteMany({}),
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

  it("returns each candidate image through the Products media resolver", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "img-a",
      itemCode: "IMG-DUP",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
      extras: {
        variants: [
          {
            _id: "img-a-var",
            images: [{ url: "/uploads/products/vendor-a.webp", isMain: true }],
            sizes: [{ _id: "img-a-size", size: "M", stockQuantity: 2 }],
          },
        ],
      },
    });
    const second = await createProduct({
      ibsherId: "img-b",
      itemCode: "IMG-DUP",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
      extras: {
        variants: [
          {
            _id: "img-b-var",
            images: [{ url: "https://cdn.ibsher.com/uploads/products/vendor-b.webp", isMain: true }],
            sizes: [{ _id: "img-b-size", size: "M", stockQuantity: 3 }],
          },
        ],
      },
    });
    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?q=img-dup");
    assert.equal(listed.status, 200);
    const group = listed.json.groups.find((row) => row.groupKey === "img-dup");
    const firstRow = group.candidates.find((row) => row.productId === String(first._id));
    const secondRow = group.candidates.find((row) => row.productId === String(second._id));
    assert.equal(firstRow.image, "/api/media/uploads/products/vendor-a.webp");
    assert.equal(secondRow.image, "/api/media/uploads/products/vendor-b.webp");
    assert.notEqual(firstRow.image, secondRow.image);
    const stored = await Product.findById(first._id).lean();
    assert.equal(stored.variants[0].images[0].url, "/uploads/products/vendor-a.webp");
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

  it("blocks every candidate in 2, 3 and 4 product groups until one product is selected", async () => {
    await connectMerchant();
    for (const size of [2, 3, 4]) {
      await Product.deleteMany({});
      await GiniVendorMapping.deleteMany({});
      const created = [];
      for (let index = 1; index <= size; index += 1) {
        created.push(
          await createProduct({
            ibsherId: `size-${size}-${index}`,
            itemCode: `GROUP-${size}`,
            vendorId: `vendor-${index}`,
            vendorName: `Vendor ${index}`,
          })
        );
      }
      const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
      const group = listed.json.groups.find((row) => row.groupKey === `group-${size}`);
      assert.equal(group.candidateCount, size);
      for (const product of created) {
        const eligibility = await evaluateGiniVendorEligibility(product._id);
        assert.equal(eligibility.eligible, false);
        assert.equal(eligibility.reason, "unresolved_duplicate");
      }
      await saveGiniVendorMapping({ groupKey: `group-${size}`, productId: String(created[0]._id) });
      const selected = await evaluateGiniVendorEligibility(created[0]._id);
      assert.equal(selected.eligible, true);
      for (const product of created.slice(1)) {
        const blocked = await evaluateGiniVendorEligibility(product._id);
        assert.equal(blocked.eligible, false);
        assert.equal(blocked.reason, "blocked_for_gini");
      }
    }
  });

  it("clears a mapping and blocks the group again without auto-selecting a replacement", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "clr-a",
      itemCode: "CLR-1",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const second = await createProduct({
      ibsherId: "clr-b",
      itemCode: "CLR-1",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await saveGiniVendorMapping({ groupKey: "clr-1", productId: String(first._id) });
    const cleared = await call("DELETE", "/api/admin/platforms/gini/vendor-mapping/groups/clr-1");
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.mapping.status, "cleared");
    assert.equal((await evaluateGiniVendorEligibility(first._id)).reason, "unresolved_duplicate");
    assert.equal((await evaluateGiniVendorEligibility(second._id)).reason, "unresolved_duplicate");
  });

  it("detects a newly introduced duplicate without a stored group refresh", async () => {
    await connectMerchant();
    const unique = await createProduct({
      ibsherId: "new-a",
      itemCode: "NEW-DUP",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    assert.equal((await evaluateGiniVendorEligibility(unique._id)).reason, "unique_sku");
    const added = await createProduct({
      ibsherId: "new-b",
      itemCode: "NEW-DUP",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    assert.equal((await evaluateGiniVendorEligibility(unique._id)).reason, "unresolved_duplicate");
    assert.equal((await evaluateGiniVendorEligibility(added._id)).reason, "unresolved_duplicate");
    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    assert.equal(listed.json.groups.some((row) => row.groupKey === "new-dup" && row.candidateCount === 2), true);
  });

  it("blocks a previously selected group after a new candidate appears", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "stale-a",
      itemCode: "STALE-NEW",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "stale-b",
      itemCode: "STALE-NEW",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await saveGiniVendorMapping({ groupKey: "stale-new", productId: String(first._id) });
    assert.equal((await evaluateGiniVendorEligibility(first._id)).eligible, true);
    await createProduct({
      ibsherId: "stale-c",
      itemCode: "STALE-NEW",
      vendorId: "vendor-c",
      vendorName: "Vendor C",
    });
    const selected = await evaluateGiniVendorEligibility(first._id);
    assert.equal(selected.eligible, false);
    assert.equal(selected.reason, "stale_mapping");
  });

  it("treats normalization collisions as one duplicate group", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "norm-a",
      itemCode: "16 PRO",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const second = await createProduct({
      ibsherId: "norm-b",
      itemCode: "16-pro",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    const group = listed.json.groups.find((row) => row.groupKey === "16-pro");
    assert.equal(group.kinds.includes("normalization_collision"), true);
    assert.equal((await evaluateGiniVendorEligibility(first._id)).reason, "unresolved_duplicate");
    assert.equal((await evaluateGiniVendorEligibility(second._id)).reason, "unresolved_duplicate");
  });

  it("blocks a selected product when another source already owns the Gini identity", async () => {
    await connectMerchant();
    const owner = await createProduct({
      ibsherId: "id-a",
      itemCode: "ID-SKU",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const other = await createProduct({
      ibsherId: "id-b",
      itemCode: "ID-SKU",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(owner._id),
      giniProductId: "88001",
      sku: "ID-SKU",
    });
    await saveGiniVendorMapping({ groupKey: "id-sku", productId: String(other._id) });
    const blocked = await evaluateGiniVendorEligibility(other._id);
    assert.equal(blocked.eligible, false);
    assert.equal(blocked.reason, "local_identity_sku");
    const ownerCheck = await evaluateGiniVendorEligibility(owner._id);
    assert.equal(ownerCheck.reason, "blocked_for_gini");
    const identity = await GiniProductIdentity.findOne({ merchantId: "6249", sku: "ID-SKU" }).lean();
    assert.equal(identity.brownstoreProductId, String(owner._id));
    assert.equal(identity.giniProductId, "88001");
  });

  async function createDuplicateGroup(sku, extras = {}) {
    await createProduct({
      ibsherId: `${sku}-a`,
      itemCode: extras.itemCodeA || sku,
      vendorId: extras.vendorIdA || "vendor-a",
      vendorName: extras.vendorNameA || "Vendor A",
      extras: { name: extras.nameA || `${sku} Alpha` },
    });
    await createProduct({
      ibsherId: `${sku}-b`,
      itemCode: extras.itemCodeB || sku,
      vendorId: extras.vendorIdB || "vendor-b",
      vendorName: extras.vendorNameB || "Vendor B",
      extras: { name: extras.nameB || `${sku} Beta` },
    });
  }

  it("defaults to 50 groups per page and accepts 10, 25, and 50", async () => {
    await connectMerchant();
    for (let index = 1; index <= 12; index += 1) {
      await createDuplicateGroup(`PAGE-${String(index).padStart(2, "0")}`);
    }
    const defaults = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    assert.equal(defaults.status, 200);
    assert.equal(defaults.json.pagination.limit, 50);
    assert.equal(defaults.json.pagination.total, 12);
    assert.equal(defaults.json.groups.length, 12);
    assert.equal(defaults.json.pagination.from, 1);
    assert.equal(defaults.json.pagination.to, 12);

    for (const limit of [10, 25, 50]) {
      const listed = await call("GET", `/api/admin/platforms/gini/vendor-mapping/groups?limit=${limit}`);
      assert.equal(listed.json.pagination.limit, limit);
      assert.equal(listed.json.groups.length, Math.min(limit, 12));
    }
    const capped = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=500");
    assert.equal(capped.json.pagination.limit, 50);
  });

  it("pages through first, middle, and last groups without gaps or duplicates", async () => {
    await connectMerchant();
    for (let index = 1; index <= 25; index += 1) {
      await createDuplicateGroup(`WALK-${String(index).padStart(2, "0")}`);
    }
    const first = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&page=1");
    const middle = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&page=2");
    const last = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&page=3");
    assert.equal(first.json.pagination.pages, 3);
    assert.equal(first.json.groups.length, 10);
    assert.equal(middle.json.groups.length, 10);
    assert.equal(last.json.groups.length, 5);
    assert.equal(first.json.pagination.from, 1);
    assert.equal(first.json.pagination.to, 10);
    assert.equal(last.json.pagination.from, 21);
    assert.equal(last.json.pagination.to, 25);
    const keys = [...first.json.groups, ...middle.json.groups, ...last.json.groups].map((row) => row.groupKey);
    assert.equal(keys.length, 25);
    assert.equal(new Set(keys).size, 25);
    assert.equal(keys[0], "walk-01");
    assert.equal(keys[24], "walk-25");
  });

  it("searches the full dataset, including SKUs outside page 1, hyphen/space, names, and vendors", async () => {
    await connectMerchant();
    for (let index = 1; index <= 12; index += 1) {
      await createDuplicateGroup(`SEEK-${String(index).padStart(2, "0")}`);
    }
    await createDuplicateGroup("YJ-NL65037AD", {
      itemCodeA: "YJ-NL65037AD",
      itemCodeB: "YJ NL65037AD",
      nameA: "Night Lamp",
      nameB: "Desk Lamp",
      vendorNameA: "Royal Pet",
      vendorNameB: "Home Kitchen",
    });
    const page1 = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&page=1");
    assert.equal(page1.json.groups.some((row) => row.groupKey === "yj-nl65037ad"), false);

    const exact = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&q=YJ-NL65037AD");
    assert.equal(exact.json.groups.length, 1);
    assert.equal(exact.json.groups[0].groupKey, "yj-nl65037ad");

    const spaced = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&q=YJ%20NL65037AD");
    assert.equal(spaced.json.groups.some((row) => row.groupKey === "yj-nl65037ad"), true);

    const cased = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&q=yj-nl65037ad");
    assert.equal(cased.json.groups[0].groupKey, "yj-nl65037ad");

    const byName = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&q=Night%20Lamp");
    assert.equal(byName.json.groups.some((row) => row.groupKey === "yj-nl65037ad"), true);

    const byVendor = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&q=Royal%20Pet");
    assert.equal(byVendor.json.groups.some((row) => row.groupKey === "yj-nl65037ad"), true);

    const laterSku = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10&q=SEEK-12");
    assert.equal(laterSku.json.groups.length, 1);
    assert.equal(laterSku.json.groups[0].groupKey, "seek-12");
  });

  it("preserves leading-zero SKU distinctions in grouping and search", async () => {
    await connectMerchant();
    await createDuplicateGroup("0211");
    await createDuplicateGroup("211");
    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    const keys = listed.json.groups.map((row) => row.groupKey).sort();
    assert.deepEqual(keys, ["0211", "211"]);
    const zero = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?q=0211");
    assert.equal(zero.json.groups.length, 1);
    assert.equal(zero.json.groups[0].groupKey, "0211");
    const plain = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?q=211");
    assert.equal(plain.json.groups.some((row) => row.groupKey === "211"), true);
    assert.equal(plain.json.groups.some((row) => row.groupKey === "0211"), false);
  });

  it("filters stale groups and returns stale reasons without changing the selected product", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "stale-filter-a",
      itemCode: "STALE-FILTER",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "stale-filter-b",
      itemCode: "STALE-FILTER",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await createDuplicateGroup("OPEN-GROUP");
    await saveGiniVendorMapping({ groupKey: "stale-filter", productId: String(first._id) });
    await Product.updateOne({ _id: first._id }, { $set: { createdBy: { _id: "vendor-z", name: "Vendor Z" } } });

    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=stale");
    assert.equal(listed.json.groups.length, 1);
    assert.equal(listed.json.groups[0].groupKey, "stale-filter");
    assert.equal(listed.json.groups[0].mappingStatus, "stale");
    assert.equal(listed.json.groups[0].mapping.selectedProductId, String(first._id));
    assert.equal(listed.json.groups[0].mapping.staleReasons.includes("selected_vendor_changed"), true);
    assert.equal(listed.json.summary.staleMappings, 1);
    assert.equal(listed.json.summary.mappedGroups, 0);
    assert.equal(listed.json.summary.unmappedGroups, 1);
    assert.equal(listed.json.summary.clearedMappings, 0);

    const unmapped = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=unmapped");
    assert.equal(unmapped.json.groups.every((row) => row.mappingStatus === "unmapped"), true);
    const mapped = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=mapped");
    assert.equal(mapped.json.groups.length, 0);
  });

  it("keeps mapped, unmapped, stale, and cleared counts aligned with filters and preserves mappings", async () => {
    await connectMerchant();
    const mappedProduct = await createProduct({
      ibsherId: "keep-a",
      itemCode: "KEEP-MAP",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "keep-b",
      itemCode: "KEEP-MAP",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await createDuplicateGroup("KEEP-OPEN");
    const clearProduct = await createProduct({
      ibsherId: "keep-c",
      itemCode: "KEEP-CLEAR",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "keep-d",
      itemCode: "KEEP-CLEAR",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await saveGiniVendorMapping({ groupKey: "keep-map", productId: String(mappedProduct._id) });
    await saveGiniVendorMapping({ groupKey: "keep-clear", productId: String(clearProduct._id) });
    await call("DELETE", "/api/admin/platforms/gini/vendor-mapping/groups/keep-clear");

    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups");
    assert.equal(listed.json.summary.totalGroups, 3);
    assert.equal(listed.json.summary.mappedGroups, 1);
    assert.equal(listed.json.summary.unmappedGroups, 1);
    assert.equal(listed.json.summary.staleMappings, 0);
    assert.equal(listed.json.summary.clearedMappings, 1);

    const mapped = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=mapped");
    const unmapped = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=unmapped");
    const cleared = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=cleared");
    assert.equal(mapped.json.pagination.total, listed.json.summary.mappedGroups);
    assert.equal(unmapped.json.pagination.total, listed.json.summary.unmappedGroups);
    assert.equal(cleared.json.pagination.total, listed.json.summary.clearedMappings);
    assert.equal(mapped.json.groups[0].mapping.selectedProductId, String(mappedProduct._id));

    const stored = await GiniVendorMapping.find({ merchantId: "6249" }).lean();
    assert.equal(stored.length, 2);
    assert.equal(stored.find((row) => row.groupKey === "keep-map").status, "active");
    assert.equal(stored.find((row) => row.groupKey === "keep-clear").status, "cleared");
  });

  it("does not rebuild the stored snapshot on list or summary reads", async () => {
    await connectMerchant();
    await createDuplicateGroup("SNAP-1");
    await refreshGiniDuplicateGroups();
    const before = await GiniSkuGroupIndex.findOne({ merchantId: "6249" }).lean();
    const groupsBefore = await GiniDuplicateSkuGroup.countDocuments({ merchantId: "6249" });
    await call("GET", "/api/admin/platforms/gini/vendor-mapping");
    await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?page=1&limit=10");
    await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?page=1&limit=10&q=snap");
    const after = await GiniSkuGroupIndex.findOne({ merchantId: "6249" }).lean();
    assert.equal(String(after.rebuiltAt), String(before.rebuiltAt));
    assert.equal(await GiniDuplicateSkuGroup.countDocuments({ merchantId: "6249" }), groupsBefore);
    const stored = await GiniVendorMapping.countDocuments({ merchantId: "6249" });
    assert.equal(stored, 0);
  });

  it("keeps live duplicate blocking after catalog changes without a manual refresh", async () => {
    await connectMerchant();
    const unique = await createProduct({
      ibsherId: "live-unique",
      itemCode: "LIVE-UNIQUE",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    const keeper = await createProduct({
      ibsherId: "live-keep",
      itemCode: "LIVE-KEEP",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await refreshGiniDuplicateGroups();
    const snapshotBefore = await GiniSkuGroupIndex.findOne({ merchantId: "6249" }).lean();

    const added = await createProduct({
      ibsherId: "live-added",
      itemCode: "LIVE-NEW",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    assert.equal((await evaluateGiniVendorEligibility(added._id)).reason, "unique_sku");

    await Product.updateOne({ _id: unique._id }, { $set: { itemCode: "LIVE-KEEP" } });
    assert.equal((await evaluateGiniVendorEligibility(unique._id)).reason, "unresolved_duplicate");
    assert.equal((await evaluateGiniVendorEligibility(keeper._id)).reason, "unresolved_duplicate");
    const afterSkuChange = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?q=LIVE-KEEP");
    assert.equal(afterSkuChange.json.groups.some((row) => row.groupKey === "live-keep" && row.candidateCount === 2), true);

    await saveGiniVendorMapping({ groupKey: "live-keep", productId: String(keeper._id) });
    assert.equal((await evaluateGiniVendorEligibility(keeper._id)).eligible, true);
    const extra = await createProduct({
      ibsherId: "live-extra",
      itemCode: "LIVE-KEEP",
      vendorId: "vendor-c",
      vendorName: "Vendor C",
    });
    const storedActive = await GiniVendorMapping.findOne({ merchantId: "6249", groupKey: "live-keep" }).lean();
    assert.equal(storedActive.status, "active");
    const listedStale = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?q=LIVE-KEEP");
    assert.equal(listedStale.json.groups[0].mappingStatus, "stale");
    assert.equal(listedStale.json.groups[0].mapping.selectedProductId, String(keeper._id));
    assert.equal((await evaluateGiniVendorEligibility(keeper._id)).reason, "stale_mapping");
    const live = await loadLiveVendorMappingContext("6249");
    assert.equal(
      vendorEligibility(keeper, {
        groupsByKey: live.groupsByKey,
        vendorByKey: live.vendorByKey,
        identityBySku: live.identityBySku,
      }).reason,
      "stale_mapping"
    );
    assert.equal((await GiniVendorMapping.findOne({ merchantId: "6249", groupKey: "live-keep" }).lean()).status, "active");

    await Product.deleteOne({ _id: extra._id });
    await Product.deleteOne({ _id: unique._id });
    assert.equal((await evaluateGiniVendorEligibility(keeper._id)).reason, "unique_sku");
    const afterDelete = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?q=LIVE-KEEP");
    assert.equal(afterDelete.json.groups.length, 0);

    const snapshotAfter = await GiniSkuGroupIndex.findOne({ merchantId: "6249" }).lean();
    assert.equal(String(snapshotAfter.rebuiltAt), String(snapshotBefore.rebuiltAt));
  });

  it("reloads the live cache after a non-latest product SKU change and coalesces concurrent reads", async () => {
    await connectMerchant();
    const older = await createProduct({
      ibsherId: "cache-old",
      itemCode: "CACHE-OLD",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "cache-new",
      itemCode: "CACHE-NEW",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    const previousCache = process.env.GINI_VENDOR_MAPPING_CACHE_MS;
    process.env.GINI_VENDOR_MAPPING_CACHE_MS = "60000";
    try {
      invalidateLiveVendorMappingContext();
      const first = await loadLiveVendorMappingContext("6249");
      assert.equal(first.groupsByKey.has("cache-old"), false);
      await Product.updateOne({ _id: older._id }, { $set: { itemCode: "CACHE-NEW" } });
      const second = await loadLiveVendorMappingContext("6249");
      assert.equal(second.groupsByKey.has("cache-new"), true);
      assert.equal(second.groupsByKey.get("cache-new").candidateCount, 2);
      const [left, right, summary] = await Promise.all([
        call("GET", "/api/admin/platforms/gini/vendor-mapping/groups"),
        call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?limit=10"),
        call("GET", "/api/admin/platforms/gini/vendor-mapping"),
      ]);
      assert.equal(left.status, 200);
      assert.equal(right.status, 200);
      assert.equal(summary.status, 200);
      assert.equal(left.json.summary.totalGroups, 1);
      assert.equal(right.json.pagination.total, 1);
      assert.equal(summary.json.totalGroups, 1);
    } finally {
      if (previousCache == null) delete process.env.GINI_VENDOR_MAPPING_CACHE_MS;
      else process.env.GINI_VENDOR_MAPPING_CACHE_MS = previousCache;
      invalidateLiveVendorMappingContext();
    }
  });

  it("lets an administrator explicitly remap a cleared group to the previous product", async () => {
    await connectMerchant();
    const first = await createProduct({
      ibsherId: "remap-a",
      itemCode: "REMAP-1",
      vendorId: "vendor-a",
      vendorName: "Vendor A",
    });
    await createProduct({
      ibsherId: "remap-b",
      itemCode: "REMAP-1",
      vendorId: "vendor-b",
      vendorName: "Vendor B",
    });
    await saveGiniVendorMapping({ groupKey: "remap-1", productId: String(first._id) });
    const cleared = await call("DELETE", "/api/admin/platforms/gini/vendor-mapping/groups/remap-1");
    assert.equal(cleared.json.mapping.status, "cleared");
    const listed = await call("GET", "/api/admin/platforms/gini/vendor-mapping/groups?status=cleared");
    assert.equal(listed.json.groups[0].mappingStatus, "cleared");
    assert.equal(listed.json.groups[0].candidates.every((row) => row.status === "unresolved"), true);
    assert.equal((await evaluateGiniVendorEligibility(first._id)).reason, "unresolved_duplicate");
    const saved = await call("PUT", "/api/admin/platforms/gini/vendor-mapping/groups/remap-1", {
      body: { productId: String(first._id), revision: listed.json.groups[0].mapping.revision },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.mapping.status, "active");
    assert.equal(saved.json.mapping.selectedProductId, String(first._id));
    assert.equal((await evaluateGiniVendorEligibility(first._id)).eligible, true);
  });
});
