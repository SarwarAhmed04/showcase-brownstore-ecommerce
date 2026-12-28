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
import { GiniFullSyncPreviewJob } from "./models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "./models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniChangedSyncCampaign } from "./models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "./models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "./models/GiniChangedSyncCampaignSku.js";
import { GiniChangedSyncCampaignConfirmation } from "./models/GiniChangedSyncCampaignConfirmation.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { refreshGiniCategories, saveGiniCollectionMapping } from "./services/giniCollectionMapping.js";
import { setGiniChangedPreviewSleep, waitForGiniChangedPreviewWorker } from "./services/giniChangedSync.js";
import { waitForGiniChangedCampaignPreparation } from "./services/giniChangedSyncCampaign.js";
import { scopedMappingStamp } from "./services/giniScopedPilotRevalidation.js";
import {
  PRODUCT_SELECT,
  currentFreshness,
  loadPreviewContext,
  resetPreviewContextCache,
  sourceFingerprint,
} from "./services/giniFullSyncReadiness.js";
import { setGiniImageFetch } from "./utils/giniImageDownload.js";
import { setGiniImageIntegrityFetch } from "./utils/giniImageIntegrity.js";
import { setGiniRetrySleep } from "./utils/giniRetry.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase15g2-secret";

const CLIENT_ID = "gini-phase15g2-client-id";
const CLIENT_SECRET = "gini-phase15g2-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

let memory;
let server;
let token;
const writes = [];
let remoteProducts = [];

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
        if (key === "retry-after") return headers["retry-after"] || null;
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
      return mockResponse(200, [{ id: 3696, name: "Color", type: "color", values: ["Blue"] }]);
    }
    if (parsed.pathname.endsWith("/product-brands")) {
      return mockResponse(200, { data: [], meta: { current_page: 1, last_page: 1, total: 0 } });
    }
    if (method === "GET" && parsed.pathname === "/api/v2.0/third-party/products") {
      const sku = parsed.searchParams.get("sku") || "";
      const data = remoteProducts.filter((row) => !sku || row.sku === sku);
      return mockResponse(200, { data, meta: { current_page: 1, last_page: 1, total: data.length } });
    }
    const detail = parsed.pathname.match(/^\/api\/v2\.0\/third-party\/products\/([^/]+)$/);
    if (method === "GET" && detail) {
      const found = remoteProducts.find((row) => String(row.id) === decodeURIComponent(detail[1]));
      if (!found) return mockResponse(404, { message: "Product not found." });
      return mockResponse(200, { data: { ...found, variants: [] } });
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
  await GiniFullSyncConfig.findOneAndUpdate(
    { merchantId: "6249" },
    { merchantId: "6249", maxParentProducts: 10, concurrency: 1, revision: 1 },
    { upsert: true }
  );
}

function productionLikeVariant(sku, stock) {
  return {
    _id: new mongoose.Types.ObjectId(),
    color: { en: "Black", ku: "", ar: "" },
    images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
    sizes: [{ _id: new mongoose.Types.ObjectId(), size: "small", stockQuantity: stock }],
    sku,
  };
}

async function createProductionLikeProduct({ sku, price = 70000, stock = 1, collectionId = "col-1" }) {
  return Product.create({
    ibsherId: sku,
    itemCode: sku,
    sku,
    name: { en: sku, ku: "", ar: "" },
    description: { en: "Local description for gini pilot product", ku: "", ar: "" },
    price,
    discountPrice: 0,
    ibsherDiscountPrice: 0,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: collectionId, name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    overrides: {
      sku: null,
      price: null,
      discountPrice: null,
      stock: null,
      outOfStock: false,
      isActive: null,
      name: null,
      description: null,
      variants: null,
    },
    variants: [productionLikeVariant(sku, stock)],
  });
}

async function mapCollection() {
  await refreshGiniCategories();
  await saveGiniCollectionMapping({ collectionId: "col-1", giniCategoryId: "3", giniSubcategoryId: "12" });
}

async function runChangedPreview() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/preview", { body: {} });
  assert.equal(started.status, 202);
  await waitForGiniChangedPreviewWorker();
}

async function listProducts(query = "") {
  return call("GET", `/api/admin/platforms/gini/changed-sync/products?limit=50${query}`);
}

async function storedFingerprints() {
  const rows = await GiniFullSyncPreviewResult.find({}).lean();
  return new Map(rows.map((row) => [row.sku, row.freshness?.sourceFingerprint || ""]));
}

describe("Gini Phase 15G.2 preview freshness consistency", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase15g2"));
    const user = await User.create({
      email: "gini-phase15g2@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
    await Promise.all([
      GiniChangedSyncCampaign.syncIndexes(),
      GiniChangedSyncCampaignItem.syncIndexes(),
      GiniChangedSyncCampaignSku.syncIndexes(),
      GiniChangedSyncCampaignConfirmation.syncIndexes(),
    ]);
  });

  after(async () => {
    setGiniFetch(null);
    await waitForGiniChangedPreviewWorker();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    writes.length = 0;
    remoteProducts = [];
    delete process.env.GINI_CAMPAIGN_EXECUTION_ENABLED;
    delete process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED;
    setGiniChangedPreviewSleep(async () => {});
    setGiniRetrySleep(async () => {});
    resetPreviewContextCache();
    await waitForGiniChangedPreviewWorker();
    await waitForGiniChangedCampaignPreparation();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniCollectionMapping.deleteMany({}),
      GiniFullSyncPreviewJob.deleteMany({}),
      GiniFullSyncPreviewResult.deleteMany({}),
      GiniChangedSyncCampaign.deleteMany({}),
      GiniChangedSyncCampaignItem.deleteMany({}),
      GiniChangedSyncCampaignSku.deleteMany({}),
      GiniChangedSyncCampaignConfirmation.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("keeps production-like fingerprints stable across preview, list, search, and revalidation", async () => {
    await connectMerchant();
    const pilot = await createProductionLikeProduct({ sku: "0085715166722", price: 70000, stock: 1 });
    await createProductionLikeProduct({ sku: "050934CT3233", collectionId: "col-unmapped" });
    await createProductionLikeProduct({ sku: "STABLE-B", stock: 2 });
    await mapCollection();
    await runChangedPreview();
    const before = await storedFingerprints();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const listed = await listProducts();
      assert.equal(listed.json.products.every((row) => row.stale !== true), true, JSON.stringify(listed.json.products));
    }
    const searchedPilot = await listProducts("&q=0085715166722");
    const searchedUnmapped = await listProducts("&q=050934CT3233");
    assert.equal(searchedPilot.json.products[0].stale, false);
    assert.equal(searchedUnmapped.json.products[0].proposedAction, "BLOCKED");
    assert.equal(searchedUnmapped.json.products[0].stale, false);
    const after = await storedFingerprints();
    const context = await loadPreviewContext("6249");
    for (const sku of ["0085715166722", "050934CT3233", "STABLE-B"]) {
      const product = await Product.findOne({ itemCode: sku }).select(PRODUCT_SELECT).lean();
      const row = await GiniFullSyncPreviewResult.findOne({ sku }).lean();
      const live = currentFreshness(product, context, row.freshness || {});
      assert.equal(before.get(sku), after.get(sku));
      assert.equal(row.freshness.sourceFingerprint, sourceFingerprint(product));
      assert.equal(live.stale, false);
      assert.equal(row.stale, false);
    }
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/preview");
    assert.equal(status.json.stale, false);
    assert.equal(String(pilot._id).length > 0, true);
    assert.equal(writes.length, 0);
  });

  it("does not stale unchanged rows when listing during preview generation", async () => {
    await connectMerchant();
    await createProductionLikeProduct({ sku: "0085715166722" });
    await createProductionLikeProduct({ sku: "STABLE-B" });
    await mapCollection();
    setGiniChangedPreviewSleep(async () => {
      await listProducts();
    });
    await runChangedPreview();
    const listed = await listProducts();
    assert.equal(listed.json.products.every((row) => row.stale !== true), true, JSON.stringify(listed.json.products));
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/preview");
    assert.equal(status.json.status, "completed");
    assert.equal(status.json.stale, false);
    assert.equal(writes.length, 0);
  });

  it("still marks listed unchanged rows stale after genuine global mapping-stamp drift", async () => {
    await connectMerchant();
    const pilot = await createProductionLikeProduct({ sku: "0085715166722" });
    await createProductionLikeProduct({ sku: "DUP-A" });
    const dupB = await createProductionLikeProduct({ sku: "DUP-B" });
    await Product.updateOne({ _id: dupB._id }, { $set: { itemCode: "DUP-A", sku: "DUP-A" } });
    await mapCollection();
    await runChangedPreview();
    await listProducts("&q=0085715166722");
    const before = await GiniFullSyncPreviewResult.findOne({ brownstoreProductId: String(pilot._id) }).lean();
    assert.equal(before.stale, false);
    await Product.updateOne({ _id: dupB._id }, { $set: { isActive: false, updatedAt: new Date() } });
    resetPreviewContextCache();
    const listed = await listProducts("&q=0085715166722");
    assert.equal(listed.json.products[0].stale, true);
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/preview");
    assert.equal(status.json.stale, true);
    const afterProduct = await Product.findById(pilot._id).lean();
    assert.equal(String(afterProduct.updatedAt), String((await Product.findById(pilot._id).lean()).updatedAt));
    assert.equal(writes.length, 0);
  });

  it("lets an unrelated duplicate-group change stale the catalog without blocking a fresh scoped pilot", async () => {
    await connectMerchant();
    const pilot = await createProductionLikeProduct({ sku: "0085715166722" });
    await createProductionLikeProduct({ sku: "DUP-A" });
    const dupB = await createProductionLikeProduct({ sku: "DUP-B" });
    await Product.updateOne({ _id: dupB._id }, { $set: { itemCode: "DUP-A", sku: "DUP-A" } });
    await mapCollection();
    await runChangedPreview();
    const beforeContext = await loadPreviewContext("6249");
    const beforeScoped = scopedMappingStamp(await Product.findById(pilot._id).select(PRODUCT_SELECT).lean(), beforeContext);
    await Product.updateOne({ _id: dupB._id }, { $set: { isActive: false, updatedAt: new Date() } });
    resetPreviewContextCache();
    const listed = await listProducts("&q=0085715166722");
    assert.equal(listed.json.products[0].stale, true);
    const afterContext = await loadPreviewContext("6249");
    const afterProduct = await Product.findById(pilot._id).select(PRODUCT_SELECT).lean();
    assert.notEqual(beforeContext.mappingRevisionStamp, afterContext.mappingRevisionStamp);
    assert.equal(scopedMappingStamp(afterProduct, afterContext), beforeScoped);
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: {
        mode: "create_pilot",
        productIds: [String(pilot._id)],
        skus: ["0085715166722"],
        acknowledgeCreatePilot: true,
      },
    });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const campaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(campaign.json.campaign.status, "prepared", JSON.stringify(campaign.json));
    assert.equal(campaign.json.campaign.scopedRevalidation.pairs[0].sku, "0085715166722");
    assert.equal(campaign.json.campaign.scopedRevalidation.pairs[0].operation, "READY_TO_CREATE_SIMPLE");
    const job = await GiniFullSyncPreviewJob.findOne({ strategy: "changed" }).sort({ createdAt: -1 }).lean();
    assert.equal(job.stale, true);
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: {
        campaignId: campaign.json.campaign.id,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeUnsupported: true,
        acknowledgeZeroCommission: true,
      },
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(writes.length, 0);
  });

  it("rejects selected-product, mapping, and new-duplicate drift after scoped revalidation", async () => {
    await connectMerchant();
    const pilot = await createProductionLikeProduct({ sku: "0085715166722", price: 70000 });
    await mapCollection();
    await runChangedPreview();

    async function preparePilot() {
      const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
        body: {
          mode: "create_pilot",
          productIds: [String(pilot._id)],
          skus: ["0085715166722"],
          acknowledgeCreatePilot: true,
        },
      });
      assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
      await waitForGiniChangedCampaignPreparation();
      const campaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
      assert.equal(campaign.json.campaign.status, "prepared", JSON.stringify(campaign.json));
      return campaign.json.campaign;
    }

    async function confirmPilot(campaignId) {
      return call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
        body: {
          campaignId,
          confirm: true,
          acknowledgeVisibility: true,
          acknowledgeUnsupported: true,
          acknowledgeZeroCommission: true,
        },
      });
    }

    const priced = await preparePilot();
    await Product.updateOne({ _id: pilot._id }, { $set: { price: 71000, updatedAt: new Date() } });
    const priceConfirm = await confirmPilot(priced.id);
    assert.equal(priceConfirm.status, 409, JSON.stringify(priceConfirm.json));
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await Product.updateOne({ _id: pilot._id }, { $set: { price: 70000, updatedAt: new Date() } });
    await runChangedPreview();

    const mapped = await preparePilot();
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    const mappingConfirm = await confirmPilot(mapped.id);
    assert.equal(mappingConfirm.status, 409, JSON.stringify(mappingConfirm.json));
    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: -1 } });
    await runChangedPreview();

    const duplicated = await preparePilot();
    const duplicate = await createProductionLikeProduct({ sku: "DUP-PILOT" });
    await Product.updateOne({ _id: duplicate._id }, { $set: { itemCode: "0085715166722", sku: "0085715166722" } });
    resetPreviewContextCache();
    const duplicateConfirm = await confirmPilot(duplicated.id);
    assert.equal(duplicateConfirm.status, 409, JSON.stringify(duplicateConfirm.json));
    assert.equal(writes.length, 0);
  });

  it("refuses to treat stale catalog approval as scoped authorization", async () => {
    await connectMerchant();
    const pilot = await createProductionLikeProduct({ sku: "0085715166722" });
    await mapCollection();
    await runChangedPreview();
    await GiniFullSyncPreviewJob.updateMany({ strategy: "changed" }, { $set: { stale: true } });
    await GiniFullSyncPreviewResult.updateMany({}, { $set: { stale: true } });
    const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      body: {
        mode: "create_pilot",
        productIds: [String(pilot._id)],
        skus: ["0085715166722"],
        acknowledgeCreatePilot: true,
      },
    });
    assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
    await waitForGiniChangedCampaignPreparation();
    const campaign = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(campaign.json.campaign.status, "prepared", JSON.stringify(campaign.json));
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaign.json.campaign.id },
      { $set: { scopedRevalidation: {}, scopedEvidenceFingerprint: "" } }
    );
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: {
        campaignId: campaign.json.campaign.id,
        confirm: true,
        acknowledgeVisibility: true,
        acknowledgeUnsupported: true,
        acknowledgeZeroCommission: true,
      },
    });
    assert.equal(confirmed.status, 409, JSON.stringify(confirmed.json));
    const job = await GiniFullSyncPreviewJob.findOne({ strategy: "changed" }).lean();
    assert.equal(job.stale, true);
    assert.equal(writes.length, 0);
  });
});
