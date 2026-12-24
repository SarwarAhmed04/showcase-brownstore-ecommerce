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
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import {
  setGiniAuditSleep,
  startGiniCatalogAudit,
  waitForGiniAuditWorker,
} from "./services/giniCatalogAudit.js";
import {
  buildBrownstoreSkuIndex,
  classifyGiniMatch,
  normalizeGiniSku,
} from "./utils/giniSkuMatch.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-audit-test-secret";

const CLIENT_ID = "gini-audit-client-id-9f3c";
const CLIENT_SECRET = "gini-audit-client-secret-not-for-browser-aa11";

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
  };
}

function pingOk() {
  return {
    data: {
      ok: true,
      merchant: { id: 6249, business_name: "Brown Store" },
      signature: { version: 2 },
    },
  };
}

function profileOk() {
  return { data: { id: 6249, business_name: "Brown Store" } };
}

function product(id, sku, extras = {}) {
  return {
    id,
    name: extras.name || `Product ${id}`,
    slug: extras.slug || `slug-${id}`,
    sku,
    price: extras.price ?? 1000,
    final_price: extras.price ?? 1000,
    quantity: extras.quantity ?? 3,
    is_visible: extras.is_visible ?? 1,
    sold_count: extras.sold_count ?? 0,
    thumb_image: "",
    ...extras,
  };
}

function pagePayload(rows, { page = 1, lastPage = 1, total = rows.length } = {}) {
  return {
    data: rows,
    meta: { current_page: page, last_page: lastPage, per_page: 100, total },
  };
}

async function connectMerchant() {
  await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  setGiniFetch(async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/ping")) return mockResponse(200, pingOk());
    if (path.endsWith("/profile")) return mockResponse(200, profileOk());
    return mockResponse(404, { error: "not found" });
  });
  await testGiniConnection({});
}

async function runScan() {
  await startGiniCatalogAudit();
  await waitForGiniAuditWorker();
}

describe("Gini SKU matching helpers", () => {
  it("normalizes spaces and case", () => {
    assert.equal(normalizeGiniSku("16 PRO"), "16-pro");
    assert.equal(normalizeGiniSku("16-PRO"), "16-pro");
  });

  it("classifies exact, unmatched, and ambiguous SKUs", () => {
    const index = buildBrownstoreSkuIndex([
      { _id: "p1", itemCode: "ABC-1", name: { en: "One" }, createdBy: { _id: "v1", name: "Vendor A" } },
      { _id: "p2", itemCode: "DUP", name: { en: "Two" }, createdBy: { _id: "v1", name: "Vendor A" } },
      { _id: "p3", itemCode: "DUP", name: { en: "Three" }, createdBy: { _id: "v2", name: "Vendor B" } },
      {
        _id: "p4",
        itemCode: "PARENT",
        name: { en: "Four" },
        variants: [{ _id: "var-9", sku: "VAR-9" }],
        createdBy: { _id: "v1", name: "Vendor A" },
      },
    ]);
    assert.equal(classifyGiniMatch({ sku: "abc-1", index }).matchStatus, "matched");
    assert.equal(classifyGiniMatch({ sku: "missing", index }).matchStatus, "unmatched");
    assert.equal(classifyGiniMatch({ sku: "DUP", index }).matchStatus, "ambiguous");
    assert.equal(classifyGiniMatch({ sku: "NOPE", variantSkus: ["VAR-9"], index }).matchStatus, "matched");
  });

  it("treats normalized SKU collisions as ambiguous", () => {
    const index = buildBrownstoreSkuIndex([
      { _id: "p1", itemCode: "16 PRO", name: { en: "One" }, createdBy: { _id: "v1", name: "Vendor A" } },
      { _id: "p2", itemCode: "16-pro", name: { en: "Two" }, createdBy: { _id: "v2", name: "Vendor B" } },
    ]);
    assert.equal(classifyGiniMatch({ sku: "16-PRO", index }).matchStatus, "ambiguous");
  });
});

describe("Gini catalog audit", { concurrency: 1 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-audit"));
    const user = await User.create({
      email: "gini-audit@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    setGiniAuditSleep(async () => {});
  });

  after(async () => {
    setGiniFetch(null);
    setGiniAuditSleep(null);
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
      Product.deleteMany({}),
    ]);
  });

  it("requires administrator authorization", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/audit", { auth: false });
    assert.equal(unauth.status, 401);
    const regular = await User.create({
      email: "gini-audit-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const blocked = await call("GET", "/api/admin/platforms/gini/audit", { tokenValue: regularToken });
    assert.equal(blocked.status, 403);
  });

  it("paginates the Gini catalog and matches SKUs without writing products", async () => {
    await connectMerchant();
    await Product.create({
      ibsherId: "ibs-1",
      itemCode: "16 PRO",
      name: { en: "Phone" },
      createdBy: { _id: "vendor-1", name: "Vendor One" },
    });
    await Product.create({
      ibsherId: "ibs-2",
      itemCode: "OTHER",
      name: { en: "Variant host" },
      variants: [{ _id: "var-1", sku: "VAR-SKU" }],
      createdBy: { _id: "vendor-1", name: "Vendor One" },
    });
    await Product.create({
      ibsherId: "ibs-3",
      itemCode: "DUP-SKU",
      name: { en: "Dup A" },
      createdBy: { _id: "vendor-a", name: "Vendor A" },
    });
    await Product.create({
      ibsherId: "ibs-4",
      itemCode: "DUP-SKU",
      name: { en: "Dup B" },
      createdBy: { _id: "vendor-b", name: "Vendor B" },
    });

    setGiniFetch(async (url, options) => {
      methods.push(String(options?.method || "GET").toUpperCase());
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        const page = Number(parsed.searchParams.get("page") || 1);
        assert.equal(parsed.searchParams.get("per_page"), "100");
        if (page === 1) {
          return mockResponse(
            200,
            pagePayload(
              [
                product(1, "16-PRO"),
                product(2, "DUP-SKU"),
                product(3, "NO-MATCH", { sold_count: 0 }),
              ],
              { page: 1, lastPage: 2, total: 4 }
            )
          );
        }
        return mockResponse(200, pagePayload([product(4, "PARENT-ONLY")], { page: 2, lastPage: 2, total: 4 }));
      }
      if (parsed.pathname === "/api/v2.0/third-party/products/4") {
        return mockResponse(200, { data: { id: 4, sku: "PARENT-ONLY", variants: [{ sku: "VAR-SKU" }] } });
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        return mockResponse(200, { data: { id: 1, variants: [] } });
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        return mockResponse(200, pagePayload([{ id: 90 }], { total: 1 }));
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders/90") {
        return mockResponse(200, { data: { id: 90, items: [{ product_id: 1, product: { sku: "16-PRO" } }] } });
      }
      return mockResponse(404, { error: "not found" });
    });

    const started = await call("POST", "/api/admin/platforms/gini/audit/scan");
    assert.equal(started.status, 202);
    await waitForGiniAuditWorker();

    const status = await call("GET", "/api/admin/platforms/gini/audit");
    assert.equal(status.json.status, "complete");
    assert.equal(status.json.catalogReady, true);
    assert.equal(status.json.reviewState, "verified");
    assert.equal(status.json.remoteTotal, 4);
    assert.equal(status.json.matched, 2);
    assert.equal(status.json.unmatched, 1);
    assert.equal(status.json.ambiguous, 1);
    assert.equal(status.json.protectedCount, 1);
    assert.equal(status.raw.includes(CLIENT_SECRET), false);

    const listed = await call("GET", "/api/admin/platforms/gini/audit/products?limit=25");
    const byId = Object.fromEntries(listed.json.products.map((row) => [row.giniProductId, row]));
    assert.equal(byId["1"].matchStatus, "matched");
    assert.equal(byId["1"].protectionStatus, "protected");
    assert.equal(byId["1"].vendorName, "Vendor One");
    assert.equal(byId["2"].matchStatus, "ambiguous");
    assert.equal(byId["2"].vendorName, "");
    assert.equal(byId["3"].matchStatus, "unmatched");
    assert.equal(byId["3"].protectionStatus, "unknown");
    assert.equal(byId["4"].matchStatus, "matched");
    assert.equal(byId["4"].brownstoreSku, "VAR-SKU");
    assert.equal(methods.every((method) => method === "GET"), true);

    const csv = await call("GET", "/api/admin/platforms/gini/audit/export");
    assert.equal(csv.status, 200);
    assert.equal(csv.raw.includes(CLIENT_SECRET), false);
    assert.equal(csv.raw.includes("clientSecret"), false);
  });

  it("recovers an interrupted catalog page without treating it as empty", async () => {
    await connectMerchant();
    let failPageTwo = true;
    setGiniFetch(async (url, options) => {
      methods.push(String(options?.method || "GET").toUpperCase());
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        const page = Number(parsed.searchParams.get("page") || 1);
        if (page === 1) {
          return mockResponse(200, pagePayload([product(11, "KEEP-1")], { page: 1, lastPage: 2, total: 2 }));
        }
        if (failPageTwo) return mockResponse(500, { error: "temporary" });
        return mockResponse(200, pagePayload([product(12, "KEEP-2")], { page: 2, lastPage: 2, total: 2 }));
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        return mockResponse(200, { data: { variants: [] } });
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        return mockResponse(200, pagePayload([], { total: 0 }));
      }
      return mockResponse(404, { error: "not found" });
    });

    await runScan();
    const failed = await GiniCatalogAuditJob.findOne({ merchantId: "6249" }).sort({ createdAt: -1 }).lean();
    assert.equal(failed.status, "failed");
    assert.equal(failed.complete, false);
    const listedFailed = await call("GET", "/api/admin/platforms/gini/audit/products");
    assert.equal(listedFailed.json.audit.status, "failed");
    assert.notEqual(listedFailed.json.audit.remoteTotal, 0);

    failPageTwo = false;
    const pagesBeforeResume = [];
    setGiniFetch(async (url, options) => {
      methods.push(String(options?.method || "GET").toUpperCase());
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        const page = Number(parsed.searchParams.get("page") || 1);
        pagesBeforeResume.push(page);
        if (page === 1) {
          return mockResponse(200, pagePayload([product(11, "KEEP-1")], { page: 1, lastPage: 2, total: 2 }));
        }
        return mockResponse(200, pagePayload([product(12, "KEEP-2")], { page: 2, lastPage: 2, total: 2 }));
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        return mockResponse(200, { data: { variants: [] } });
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        return mockResponse(200, pagePayload([], { total: 0 }));
      }
      return mockResponse(404, { error: "not found" });
    });
    await runScan();
    const recovered = await call("GET", "/api/admin/platforms/gini/audit");
    assert.equal(recovered.json.status, "complete");
    assert.equal(recovered.json.uniqueCount, 2);
    assert.equal(pagesBeforeResume.includes(1), false);
    assert.equal(methods.every((method) => method === "GET"), true);
  });

  it("keeps catalog results reviewable while variant verification is pending", async () => {
    await connectMerchant();
    let releaseVariants;
    const variantsGate = new Promise((resolve) => {
      releaseVariants = resolve;
    });
    setGiniFetch(async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        return mockResponse(200, pagePayload([product(41, "HOLD-1")], { total: 1 }));
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        await variantsGate;
        return mockResponse(200, { data: { variants: [] } });
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        return mockResponse(200, pagePayload([], { total: 0 }));
      }
      return mockResponse(404, { error: "not found" });
    });

    await startGiniCatalogAudit();
    let ready = null;
    for (let i = 0; i < 40; i += 1) {
      const status = await call("GET", "/api/admin/platforms/gini/audit");
      if (status.json.catalogReady) {
        ready = status.json;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(ready?.catalogReady, true);
    assert.equal(ready?.complete, false);
    assert.equal(ready?.reviewState, "provisional");
    const listed = await call("GET", "/api/admin/platforms/gini/audit/products");
    assert.equal(listed.json.products.length, 1);
    assert.equal(listed.json.products[0].variantStatus, "pending");
    releaseVariants();
    await waitForGiniAuditWorker();
  });

  it("does not overwrite a successful audit with an incomplete result", async () => {
    await connectMerchant();
    setGiniFetch(async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        return mockResponse(200, pagePayload([product(21, "SAFE-1")], { total: 1 }));
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        return mockResponse(200, { data: { variants: [] } });
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        return mockResponse(200, pagePayload([], { total: 0 }));
      }
      return mockResponse(404, { error: "not found" });
    });
    await runScan();
    const first = await call("GET", "/api/admin/platforms/gini/audit/products");
    assert.equal(first.json.products.length, 1);
    assert.equal(first.json.products[0].sku, "SAFE-1");

    setGiniFetch(async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        return mockResponse(500, { error: "down" });
      }
      return mockResponse(404, { error: "not found" });
    });
    await runScan();
    const after = await call("GET", "/api/admin/platforms/gini/audit");
    assert.equal(after.json.status, "failed");
    const listed = await call("GET", "/api/admin/platforms/gini/audit/products");
    assert.equal(listed.json.products.length, 1);
    assert.equal(listed.json.products[0].sku, "SAFE-1");
    assert.equal(listed.json.audit.successful.complete, true);
  });

  it("resumes variant verification without repeating checked products", async () => {
    await connectMerchant();
    const job = await GiniCatalogAuditJob.create({
      merchantId: "6249",
      status: "incomplete",
      phase: "variants",
      page: 1,
      lastPage: 1,
      remoteTotal: 2,
      fetchedCount: 2,
      uniqueCount: 2,
      catalogComplete: true,
      matchingComplete: true,
      catalogReady: true,
      variantStatus: "pending",
      reviewState: "provisional",
      startedAt: new Date(),
    });
    await GiniCatalogAuditProduct.create([
      {
        merchantId: "6249",
        auditId: String(job._id),
        giniProductId: "51",
        sku: "CHECKED-1",
        matchStatus: "unmatched",
        protectionStatus: "unknown",
        variantStatus: "checked",
        variantSkus: [],
      },
      {
        merchantId: "6249",
        auditId: String(job._id),
        giniProductId: "52",
        sku: "PENDING-2",
        matchStatus: "unmatched",
        protectionStatus: "unknown",
        variantStatus: "pending",
      },
    ]);
    const variantGets = [];
    setGiniFetch(async (url, options) => {
      methods.push(String(options?.method || "GET").toUpperCase());
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        throw new Error("catalog pages should not be refetched");
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        variantGets.push(parsed.pathname.split("/").pop());
        return mockResponse(200, { data: { variants: [] } });
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        return mockResponse(200, pagePayload([], { total: 0 }));
      }
      return mockResponse(404, { error: "not found" });
    });
    await runScan();
    const status = await call("GET", "/api/admin/platforms/gini/audit");
    assert.equal(status.json.status, "complete");
    assert.deepEqual(variantGets, ["52"]);
    assert.equal(methods.every((method) => method === "GET"), true);
  });

  it("keeps earlier protected products when order history resumes", async () => {
    await connectMerchant();
    const job = await GiniCatalogAuditJob.create({
      merchantId: "6249",
      status: "incomplete",
      phase: "orders",
      page: 1,
      lastPage: 1,
      remoteTotal: 2,
      fetchedCount: 2,
      uniqueCount: 2,
      catalogComplete: true,
      matchingComplete: true,
      catalogReady: true,
      variantStatus: "complete",
      orderStatus: "pending",
      orderPage: 1,
      orderLastPage: 2,
      ordersScanned: 1,
      ordersChecked: 1,
      reviewState: "provisional",
      startedAt: new Date(),
    });
    await GiniCatalogAuditProduct.create([
      {
        merchantId: "6249",
        auditId: String(job._id),
        giniProductId: "61",
        sku: "SOLD-1",
        matchStatus: "unmatched",
        protectionStatus: "protected",
        variantStatus: "checked",
        recommendedAction: "preserve_protected",
      },
      {
        merchantId: "6249",
        auditId: String(job._id),
        giniProductId: "62",
        sku: "SOLD-2",
        matchStatus: "unmatched",
        protectionStatus: "unknown",
        variantStatus: "checked",
      },
    ]);
    const orderPages = [];
    setGiniFetch(async (url, options) => {
      methods.push(String(options?.method || "GET").toUpperCase());
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        throw new Error("catalog pages should not be refetched");
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        throw new Error("checked variants should not be refetched");
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        const page = Number(parsed.searchParams.get("page") || 1);
        orderPages.push(page);
        return mockResponse(200, pagePayload([{ id: 92 }], { page: 2, lastPage: 2, total: 2 }));
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders/92") {
        return mockResponse(200, { data: { id: 92, items: [{ product_id: 62 }] } });
      }
      return mockResponse(404, { error: "not found" });
    });
    await runScan();
    const listed = await call("GET", "/api/admin/platforms/gini/audit/products");
    const byId = Object.fromEntries(listed.json.products.map((row) => [row.giniProductId, row]));
    assert.deepEqual(orderPages, [2]);
    assert.equal(byId["61"].protectionStatus, "protected");
    assert.equal(byId["62"].protectionStatus, "protected");
    assert.equal(listed.json.audit.status, "complete");
  });

  it("retries a rate-limited catalog page", async () => {
    await connectMerchant();
    let hits = 0;
    setGiniFetch(async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/api/v2.0/third-party/products") {
        hits += 1;
        if (hits === 1) return mockResponse(429, { error: "slow down" }, { "retry-after": "0" });
        return mockResponse(200, pagePayload([product(31, "RATE-1")], { total: 1 }));
      }
      if (parsed.pathname.startsWith("/api/v2.0/third-party/products/")) {
        return mockResponse(200, { data: { variants: [] } });
      }
      if (parsed.pathname === "/api/v2.0/third-party/orders") {
        return mockResponse(200, pagePayload([], { total: 0 }));
      }
      return mockResponse(404, { error: "not found" });
    });
    await runScan();
    const status = await call("GET", "/api/admin/platforms/gini/audit");
    assert.equal(status.json.status, "complete");
    assert.equal(hits >= 2, true);
  });
});
