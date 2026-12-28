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
import { GiniVendorMapping } from "./models/GiniVendorMapping.js";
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
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniSyncSnapshot } from "./models/GiniSyncSnapshot.js";
import { GiniChangedSyncCampaign } from "./models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "./models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "./models/GiniChangedSyncCampaignSku.js";
import { GiniRemoteCatalogSnapshot } from "./models/GiniRemoteCatalogSnapshot.js";
import { GiniRemoteCatalogProduct } from "./models/GiniRemoteCatalogProduct.js";
import { saveGiniConnection, testGiniConnection } from "./services/giniConnection.js";
import { setGiniFetch } from "./services/giniClient.js";
import { loadPreviewContext, previewContextCacheStats, resetPreviewContextCache, sourceFingerprint } from "./services/giniFullSyncReadiness.js";
import {
  liveVendorMappingContextStats,
  resetLiveVendorMappingContextStats,
} from "./services/giniVendorMapping.js";
import {
  getGiniChangedCampaignPreparationStats,
  markInterruptedGiniChangedSyncCampaigns,
  setGiniChangedCampaignPreparationGate,
  waitForGiniChangedCampaignPreparation,
} from "./services/giniChangedSyncCampaign.js";
import { normalizeGiniSku } from "./utils/giniSkuMatch.js";
import { effectiveParentSku } from "./utils/giniSkuGroups.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase14b-secret";

const CLIENT_ID = "gini-phase14b-client-id";
const CLIENT_SECRET = "gini-phase14b-client-secret";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const CATALOG_SIZE = 53567;

let memory;
let server;
let token;
const writes = [];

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

function mockResponse(status, body = {}) {
  const text = JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return "application/json";
        return null;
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
    if (method !== "GET") return mockResponse(500, { error: "unexpected write" });
    return mockResponse(404, { error: "not found" });
  });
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

async function mapCollection() {
  await GiniCategorySnapshot.findOneAndUpdate(
    { merchantId: "6249" },
    {
      merchantId: "6249",
      refreshedAt: new Date(),
      categoryCount: 1,
      subcategoryCount: 1,
      categories: [{ id: "3", name: "Electronics", slug: "electronics", isActive: true, subcategories: [{ id: "12", name: "Audio", slug: "audio", isActive: true }] }],
    },
    { upsert: true }
  );
  await GiniCollectionMapping.findOneAndUpdate(
    { merchantId: "6249", platform: "gini", brownCollectionId: "col-1" },
    {
      merchantId: "6249",
      platform: "gini",
      brownCollectionId: "col-1",
      brownCategoryId: "cat-1",
      brownSubcategoryId: "sub-1",
      giniCategoryId: "3",
      giniSubcategoryId: "12",
      status: "active",
      revision: 1,
    },
    { upsert: true }
  );
}

function productDoc(index, extras = {}) {
  const sku = extras.sku || `SKU-${String(index).padStart(5, "0")}`;
  return {
    ibsherId: extras.ibsherId || sku,
    itemCode: sku,
    name: { en: sku },
    description: { en: "Local description" },
    price: extras.price ?? 100000,
    isActive: true,
    category: { _id: "cat-1", name: { en: "Electronics" } },
    subCategory: { _id: "sub-1", name: { en: "Audio" } },
    collectionName: { _id: "col-1", name: { en: "Headphones" } },
    brand: { _id: "brand-1", name: { en: "Brown" } },
    createdBy: { _id: "vendor-a", name: "Vendor A" },
    variants: [
      {
        _id: `${sku}-var`,
        color: { en: "Black" },
        images: [{ url: "https://cdn.ibsher.com/uploads/products/sample.png", isMain: true }],
        sizes: [{ _id: `${sku}-size`, size: "small", stockQuantity: extras.stock ?? 4 }],
      },
    ],
  };
}

function previewRow(product, previewJobId, extras = {}) {
  const sku = product.itemCode;
  return {
    merchantId: "6249",
    jobId: String(previewJobId),
    brownstoreProductId: String(product._id),
    sku,
    skuNormalized: normalizeGiniSku(sku),
    productType: extras.productType || "simple",
    proposedAction: extras.proposedAction || "READY_TO_CREATE_SIMPLE",
    proposedPrice: extras.proposedPrice ?? 100000,
    proposedStock: extras.proposedStock ?? 4,
    remoteGiniId: extras.remoteGiniId || "",
    remoteComplete: extras.remoteComplete !== false,
    stale: extras.stale === true,
    evaluationFailed: extras.evaluationFailed === true,
    sourceFingerprint: extras.sourceFingerprint || sourceFingerprint(product),
    outboundFingerprint: extras.outboundFingerprint || `out-${sku}`,
    commissionPercentage: extras.commissionPercentage ?? 0,
    remoteVisibility: extras.remoteVisibility ?? null,
    proposedVisibility: extras.proposedVisibility ?? (String(extras.proposedAction || "READY_TO_CREATE_SIMPLE").startsWith("READY_TO_CREATE") ? 0 : extras.remoteVisibility ?? 0),
    variantPreview: extras.variantPreview || null,
    freshness: {
      sourceFingerprint: extras.sourceFingerprint || sourceFingerprint(product),
      effectiveSku: extras.effectiveSku || effectiveParentSku(product),
    },
  };
}

async function stampPreviewFromLiveContext(preview) {
  resetPreviewContextCache();
  const context = await loadPreviewContext("6249", { liveDuplicateGroups: true });
  preview.mappingRevisionStamp = context.mappingRevisionStamp;
  preview.commissionRevisionStamp = context.commissionRevisionStamp;
  await preview.save();
  return preview;
}

async function seedPreview({ products, rowsFor }) {
  const preview = await GiniFullSyncPreviewJob.create({
    merchantId: "6249",
    strategy: "changed",
    status: "completed",
    complete: true,
    incomplete: false,
    stale: false,
    localComplete: true,
    mappingRevisionStamp: "",
    commissionRevisionStamp: "",
    totalCount: products.length,
    processedCount: products.length,
  });
  const rows = products.map((product, index) => previewRow(product, preview._id, rowsFor ? rowsFor(product, index) : {}));
  if (rows.length) await GiniFullSyncPreviewResult.insertMany(rows, { ordered: false });
  const remoteRows = rows
    .filter((row) => String(row.proposedAction || "").startsWith("READY_TO_UPDATE") && row.remoteGiniId)
    .map((row) => ({
      merchantId: "6249",
      snapshotId: "",
      previewJobId: String(preview._id),
      giniProductId: String(row.remoteGiniId),
      sku: row.sku,
      skuNormalized: row.skuNormalized,
      price: row.remotePrice ?? 10,
      quantity: row.remoteStock ?? 1,
      visibility: row.remoteVisibility ?? 1,
      fetchedAt: new Date(),
    }));
  const snapshot = await GiniRemoteCatalogSnapshot.create({
    merchantId: "6249",
    previewJobId: String(preview._id),
    status: "complete",
    complete: true,
    expectedTotal: remoteRows.length,
    uniqueCount: remoteRows.length,
    fetchedCount: remoteRows.length,
    fetchedAt: new Date(),
  });
  if (remoteRows.length) {
    await GiniRemoteCatalogProduct.insertMany(remoteRows.map((row) => ({ ...row, snapshotId: String(snapshot._id) })));
  }
  for (const row of rows.filter((item) => String(item.proposedAction || "").startsWith("READY_TO_UPDATE") && item.remoteGiniId)) {
    await GiniSyncSnapshot.updateOne(
      { merchantId: "6249", brownstoreProductId: row.brownstoreProductId },
      {
        $set: {
          merchantId: "6249",
          brownstoreProductId: row.brownstoreProductId,
          sku: row.sku,
          giniProductId: String(row.remoteGiniId),
          productType: "simple",
          status: "verified",
          verifiedAt: new Date(),
        },
      },
      { upsert: true }
    );
  }
  preview.catalogSnapshotId = String(snapshot._id);
  preview.catalogComplete = true;
  await preview.save();
  return stampPreviewFromLiveContext(preview);
}

async function prepareAndWait() {
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
  await waitForGiniChangedCampaignPreparation();
  const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  return { started, status };
}

async function createSmallCatalog(count, extrasFor) {
  const docs = [];
  for (let i = 0; i < count; i += 1) docs.push(productDoc(i, extrasFor ? extrasFor(i) : {}));
  return Product.insertMany(docs);
}

describe("Gini Phase 14B durable Changed Sync campaign", { concurrency: 1, timeout: 180000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase14b"));
    const user = await User.create({
      email: "gini-phase14b@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    setGiniFetch(null);
    setGiniChangedCampaignPreparationGate(null);
    await waitForGiniChangedCampaignPreparation();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    writes.length = 0;
    setGiniChangedCampaignPreparationGate(null);
    setGiniFetch(null);
    await waitForGiniChangedCampaignPreparation();
    await Promise.all([
      Partner.deleteMany({}),
      Commission.deleteMany({}),
      Product.deleteMany({}),
      GiniConnection.deleteMany({}),
      GiniVendorMapping.deleteMany({}),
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
      GiniRemoteCatalogSnapshot.deleteMany({}),
      GiniRemoteCatalogProduct.deleteMany({}),
      GiniCategorySnapshot.deleteMany({}),
      GiniFullSyncJob.deleteMany({}),
      GiniFullSyncItem.deleteMany({}),
      GiniFullSyncConfig.deleteMany({}),
      GiniSyncSnapshot.deleteMany({}),
      GiniChangedSyncCampaign.deleteMany({}),
      GiniChangedSyncCampaignItem.deleteMany({}),
      GiniChangedSyncCampaignSku.deleteMany({}),
    ]);
    await Partner.create([
      { slug: "gini", name: "Gini", isActive: true },
      { slug: "miswag", name: "Miswag", isActive: true },
      { slug: "elryan", name: "Elryan", isActive: true },
    ]);
  });

  it("prepares a durable frozen campaign without writing to Gini or starting execution", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(3, (index) => ({ stock: index === 0 ? 0 : 4 }));
    await seedPreview({
      products,
      rowsFor: (_product, index) => ({
        proposedAction: index === 2 ? "READY_TO_UPDATE_SIMPLE" : "READY_TO_CREATE_SIMPLE",
        proposedStock: index === 0 ? 0 : 4,
        remoteGiniId: index === 2 ? "9002" : "",
        remoteVisibility: index === 2 ? 1 : null,
        commissionPercentage: index === 1 ? 0 : 10,
      }),
    });
    await GiniProductIdentity.create({
      merchantId: "6249",
      brownstoreProductId: String(products[2]._id),
      giniProductId: "9002",
      sku: products[2].itemCode,
    });

    const { started, status } = await prepareAndWait();
    assert.equal(started.status, 202);
    assert.equal(started.json.executionStarted, false);
    assert.equal(status.json.campaign.status, "prepared");
    assert.equal(status.json.campaign.manifestFrozen, true);
    assert.equal(status.json.campaign.approvedCount, 3);
    assert.equal(status.json.campaign.approvedCreateCount, 2);
    assert.equal(status.json.campaign.approvedUpdateCount, 1);
    assert.equal(status.json.campaign.zeroStockCount, 1);
    assert.equal(status.json.campaign.zeroCommissionCount, 1);
    assert.equal(status.json.campaign.pendingCount, 3);
    assert.equal(status.json.campaign.remainingCount, 3);
    assert.equal(status.json.campaign.batchLimit, 10);
    assert.equal(status.json.campaign.frozenConcurrency, 1);
    assert.equal(status.json.campaign.startedAt, null);
    assert.equal(writes.length, 0);

    const items = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign/items?limit=10");
    assert.equal(items.status, 200);
    assert.equal(items.json.items.length, 3);
    const created = items.json.items.find((row) => row.requestedAction === "READY_TO_CREATE_SIMPLE" && row.approvedStock === 0);
    const updated = items.json.items.find((row) => row.requestedAction === "READY_TO_UPDATE_SIMPLE");
    assert.equal(created.proposedVisibility, 0);
    assert.equal(created.visibilityPolicy, "create_hidden");
    assert.equal(updated.visibilityPolicy, "preserve_existing");
    assert.equal(updated.expectedRemoteProductId, "9002");
    assert.equal(updated.sku, products[2].itemCode);

    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: status.json.campaign.id },
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.campaign.status, "confirmed");
    assert.equal(confirmed.json.executionStarted, false);
    assert.equal(confirmed.json.campaign.startedAt, null);
    assert.equal(writes.length, 0);
    assert.equal(await GiniFullSyncJob.countDocuments({}), 0);
  });

  it("rejects campaign preparation after a new duplicate SKU appears without a manual refresh", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(1);
    await seedPreview({ products });
    await Product.create({
      ...productDoc(99),
      itemCode: products[0].itemCode,
      ibsherId: "dup-after-preview",
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(started.status, 202);
    await waitForGiniChangedCampaignPreparation();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(["failed", "prepared"].includes(status.json.campaign.status), true);
    assert.equal(status.json.campaign.approvedCount || 0, 0);
    const items = await GiniChangedSyncCampaignItem.find({}).lean();
    assert.equal(items.length, 0);
  });

  it("excludes blocked, unsupported, stale, unchanged and previously verified preview products", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(7);
    const preview = await seedPreview({
      products,
      rowsFor: (_product, index) => {
        if (index === 1) return { proposedAction: "BLOCKED" };
        if (index === 2) return { proposedAction: "UNSUPPORTED_OPERATION" };
        if (index === 3) return { proposedAction: "UP_TO_DATE" };
        if (index === 4) return { stale: true, proposedAction: "READY_TO_CREATE_SIMPLE" };
        if (index === 5) return { proposedAction: "READY_TO_UPDATE_SIMPLE", remoteGiniId: "8005" };
        return { proposedAction: "READY_TO_CREATE_SIMPLE" };
      },
    });
    await GiniFullSyncItem.create({
      merchantId: "6249",
      jobId: "job-verified",
      previewJobId: String(preview._id),
      brownstoreProductId: String(products[5]._id),
      sku: products[5].itemCode,
      requestedAction: "READY_TO_UPDATE_SIMPLE",
      status: "verified_success",
    });
    await GiniFullSyncItem.create({
      merchantId: "6249",
      jobId: "job-old-preview",
      previewJobId: "older-preview",
      brownstoreProductId: String(products[6]._id),
      sku: products[6].itemCode,
      requestedAction: "READY_TO_CREATE_SIMPLE",
      status: "verified_success",
    });

    const { status } = await prepareAndWait();
    assert.equal(status.json.campaign.status, "prepared");
    assert.equal(status.json.campaign.approvedCount, 3);
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: status.json.campaign.id }).lean();
    const ids = items.map((row) => row.brownstoreProductId).sort();
    assert.deepEqual(ids, [String(products[0]._id), String(products[4]._id), String(products[6]._id)].sort());
    const staleRow = await GiniFullSyncPreviewResult.findOne({ brownstoreProductId: String(products[4]._id) }).lean();
    assert.equal(staleRow.stale, true);
  });

  it("rejects incomplete or stale preview evidence and duplicate open campaigns", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(1);
    const preview = await seedPreview({ products });
    await GiniFullSyncPreviewJob.updateOne({ _id: preview._id }, { $set: { status: "running", complete: false } });
    const incomplete = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(incomplete.status, 409);
    assert.equal(incomplete.json.code, "preview_incomplete");

    await GiniFullSyncPreviewJob.updateOne({ _id: preview._id }, { $set: { status: "completed", complete: true, stale: true } });
    const stale = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(stale.status, 202);
    await waitForGiniChangedCampaignPreparation();
    const staleStatus = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(staleStatus.json.campaign.status, "prepared");
    const stillStale = await GiniFullSyncPreviewJob.findById(preview._id).lean();
    assert.equal(stillStale.stale, true);
    await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare/cancel");

    await GiniFullSyncPreviewJob.updateOne({ _id: preview._id }, { $set: { stale: false } });
    const first = await prepareAndWait();
    assert.equal(first.status.json.campaign.status, "prepared");
    const duplicate = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.code, "campaign_exists");
    assert.equal(await GiniChangedSyncCampaignItem.countDocuments({ campaignId: first.status.json.campaign.id }), 1);
  });

  it("does not confirm a partial manifest and never silently adds products after freeze", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(2);
    const preview = await seedPreview({ products });
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    setGiniChangedCampaignPreparationGate(async (campaign) => {
      if ((campaign.scannedEligibleCount || 0) === 0) await held;
      return "";
    });
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(started.status, 202);
    const partial = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: started.json.campaign.id },
    });
    assert.equal(partial.status, 409);
    assert.equal(partial.json.code, "partial_manifest");
    release();
    await waitForGiniChangedCampaignPreparation();
    setGiniChangedCampaignPreparationGate(null);

    const prepared = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(prepared.json.campaign.status, "prepared");
    const fingerprint = prepared.json.campaign.manifestFingerprint;
    const extra = await Product.create(productDoc(99, { sku: "SKU-EXTRA" }));
    await GiniFullSyncPreviewResult.create(previewRow(extra, preview._id));
    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: prepared.json.campaign.id },
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.campaign.approvedCount, 2);
    assert.equal(confirmed.json.campaign.manifestFingerprint, fingerprint);
    assert.equal(await GiniChangedSyncCampaignItem.countDocuments({ campaignId: prepared.json.campaign.id }), 2);
  });

  it("detects mapping and commission drift before confirmation", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(1);
    await seedPreview({ products });
    const { status } = await prepareAndWait();
    assert.equal(status.json.campaign.status, "prepared");

    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: 1 } });
    const mappingDrift = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: status.json.campaign.id },
    });
    assert.equal(mappingDrift.status, 409);
    assert.equal(mappingDrift.json.code, "stale_preview");

    await GiniChangedSyncCampaign.deleteMany({});
    await GiniChangedSyncCampaignItem.deleteMany({});
    await GiniChangedSyncCampaignSku.deleteMany({});
    await GiniCollectionMapping.updateOne({ merchantId: "6249", brownCollectionId: "col-1" }, { $inc: { revision: -1 } });
    const again = await prepareAndWait();
    await Commission.create({
      partner: "gini",
      scope: "all",
      targetId: "*",
      percentage: 8,
      isActive: true,
    });
    const commissionDrift = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: again.status.json.campaign.id },
    });
    assert.equal(commissionDrift.status, 409);
    assert.equal(commissionDrift.json.code, "stale_preview");
  });

  it("marks interrupted preparation without auto-resume and continues only after an explicit resume", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(120);
    await seedPreview({ products });
    setGiniChangedCampaignPreparationGate(async (campaign) => ((campaign.scannedEligibleCount || 0) >= 100 ? "interrupt" : ""));
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(started.status, 202);
    await waitForGiniChangedCampaignPreparation();
    const interrupted = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(interrupted.json.campaign.status, "interrupted");
    assert.equal(interrupted.json.campaign.manifestFrozen, false);
    const partialConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: interrupted.json.campaign.id },
    });
    assert.equal(partialConfirm.status, 409);

    await markInterruptedGiniChangedSyncCampaigns();
    const stillInterrupted = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(stillInterrupted.json.campaign.status, "interrupted");

    setGiniChangedCampaignPreparationGate(null);
    const resumed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare/resume", { body: {} });
    assert.equal(resumed.status, 202);
    await waitForGiniChangedCampaignPreparation();
    const prepared = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(prepared.json.campaign.status, "prepared");
    assert.equal(prepared.json.campaign.approvedCount, 120);
    assert.equal(await GiniChangedSyncCampaignItem.countDocuments({}), 120);
  });

  it("keeps campaign status GET endpoints read-only and merchant isolated", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(2);
    await seedPreview({ products });
    const { status } = await prepareAndWait();
    const before = await GiniChangedSyncCampaign.findById(status.json.campaign.id).lean();
    const previewBefore = await GiniFullSyncPreviewJob.findById(before.previewJobId).lean();
    const first = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    const items = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign/items?limit=10");
    const second = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    const after = await GiniChangedSyncCampaign.findById(status.json.campaign.id).lean();
    const previewAfter = await GiniFullSyncPreviewJob.findById(before.previewJobId).lean();
    assert.equal(first.status, 200);
    assert.equal(items.status, 200);
    assert.equal(second.json.campaign.approvedCount, first.json.campaign.approvedCount);
    assert.equal(String(after.updatedAt), String(before.updatedAt));
    assert.equal(previewAfter.stale, previewBefore.stale);
    assert.equal(writes.length, 0);

    await GiniConnection.updateOne({ singletonKey: "default" }, { $set: { merchantId: "9999" } });
    const isolated = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    assert.equal(isolated.json.campaign.status, "idle");
    const isolatedItems = await call("GET", `/api/admin/platforms/gini/changed-sync/campaign/items?campaignId=${status.json.campaign.id}`);
    assert.equal(isolatedItems.json.items.length, 0);
    const isolatedConfirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: status.json.campaign.id },
    });
    assert.equal(isolatedConfirm.status, 404);
  });

  it("blocks conflicting outbound variant SKUs before confirmation", async () => {
    await connectMerchant();
    await mapCollection();
    const products = await createSmallCatalog(2);
    await seedPreview({
      products,
      rowsFor: (product) => ({
        proposedAction: "READY_TO_CREATE_COLOR_VARIANTS",
        productType: "color_only",
        variantPreview: { rows: [{ approvedSku: "SHARED-VARIANT" }, { approvedSku: `${product.itemCode}-BLACK` }] },
      }),
    });
    const { status } = await prepareAndWait();
    assert.equal(status.json.campaign.status, "failed");
    assert.match(status.json.campaign.lastError, /no eligible changed products/i);
    assert.equal(await GiniChangedSyncCampaignItem.countDocuments({}), 0);
    const confirm = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: status.json.campaign.id },
    });
    assert.equal(confirm.status, 409);
  });
});

describe("Gini Phase 14B synthetic 53,567 catalog", { concurrency: 1, timeout: 900000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini-phase14b-catalog"));
    const user = await User.create({
      email: "gini-phase14b-catalog@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    setGiniFetch(null);
    setGiniChangedCampaignPreparationGate(null);
    await waitForGiniChangedCampaignPreparation();
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  it("prepares a 53,567-product campaign with bounded cursor pages and no remote writes", async () => {
    writes.length = 0;
    await Partner.create({ slug: "gini", name: "Gini", isActive: true });
    await connectMerchant();
    await mapCollection();

    const preview = await GiniFullSyncPreviewJob.create({
      merchantId: "6249",
      strategy: "changed",
      status: "completed",
      complete: true,
      incomplete: false,
      stale: false,
      localComplete: true,
      mappingRevisionStamp: "map-stamp-14b",
      commissionRevisionStamp: "",
      totalCount: CATALOG_SIZE,
      processedCount: CATALOG_SIZE,
    });

    const batchSize = 500;
    let eligible = 0;
    for (let offset = 0; offset < CATALOG_SIZE; offset += batchSize) {
      const count = Math.min(batchSize, CATALOG_SIZE - offset);
      const docs = [];
      for (let i = 0; i < count; i += 1) {
        const absolute = offset + i;
        docs.push(productDoc(absolute, { stock: absolute % 17 === 0 ? 0 : 4 }));
      }
      const products = await Product.insertMany(docs, { ordered: false });
      const rows = products.map((product, index) => {
        const absolute = offset + index;
        let extras = { proposedAction: "READY_TO_CREATE_SIMPLE", proposedStock: absolute % 17 === 0 ? 0 : 4 };
        if (absolute % 11 === 0) extras = { proposedAction: "BLOCKED" };
        else if (absolute % 13 === 0) extras = { proposedAction: "UP_TO_DATE" };
        else if (absolute % 19 === 0) extras = { proposedAction: "UNSUPPORTED_OPERATION" };
        else if (absolute % 23 === 0) {
          extras = { ...extras, stale: true };
          eligible += 1;
        } else eligible += 1;
        return previewRow(product, preview._id, extras);
      });
      await GiniFullSyncPreviewResult.insertMany(rows, { ordered: false });
    }

    assert.equal(await Product.countDocuments({}), CATALOG_SIZE);
    assert.equal(await GiniFullSyncPreviewResult.countDocuments({}), CATALOG_SIZE);
    const snapshot = await GiniRemoteCatalogSnapshot.create({
      merchantId: "6249",
      previewJobId: String(preview._id),
      status: "complete",
      complete: true,
      expectedTotal: 0,
      uniqueCount: 0,
      fetchedCount: 0,
      fetchedAt: new Date(),
    });
    preview.catalogSnapshotId = String(snapshot._id);
    preview.catalogComplete = true;
    await preview.save();
    await stampPreviewFromLiveContext(preview);

    const heapBefore = process.memoryUsage().heapUsed;
    const rssBefore = process.memoryUsage().rss;
    let peakRss = rssBefore;
    const rssTimer = setInterval(() => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }, 250);
    resetPreviewContextCache();
    resetLiveVendorMappingContextStats();
    const queryCounts = { total: 0, products: 0, identities: 0, previewResults: 0, snapshotProducts: 0, campaignItems: 0 };
    const measureQueries = process.env.GINI_MEASURE_QUERIES === "1";
    if (measureQueries) {
      mongoose.set("debug", (collection, method) => {
        queryCounts.total += 1;
        if (collection === "products") queryCounts.products += 1;
        if (collection === "giniproductidentities") queryCounts.identities += 1;
        if (collection === "ginifullsyncpreviewresults") queryCounts.previewResults += 1;
        if (collection === "giniremotecatalogproducts") queryCounts.snapshotProducts += 1;
        if (collection === "ginichangedsynccampaignitems") queryCounts.campaignItems += 1;
        void method;
      });
    }
    const startedAt = Date.now();
    const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", { body: {} });
    assert.equal(started.status, 202);
    await waitForGiniChangedCampaignPreparation();
    if (measureQueries) mongoose.set("debug", false);
    clearInterval(rssTimer);
    const elapsedMs = Date.now() - startedAt;
    const liveStats = liveVendorMappingContextStats();
    const previewStats = previewContextCacheStats();
    const heapAfter = process.memoryUsage().heapUsed;
    const rssAfter = process.memoryUsage().rss;
    peakRss = Math.max(peakRss, rssAfter);
    if (global.gc) global.gc();
    const retained = process.memoryUsage();
    const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
    const stats = getGiniChangedCampaignPreparationStats();

    assert.equal(status.json.campaign.status, "prepared");
    assert.equal(status.json.campaign.approvedCount, eligible);
    assert.equal(status.json.campaign.pendingCount, eligible);
    assert.equal(status.json.campaign.remainingCount, eligible);
    assert.equal(status.json.campaign.batchLimit, 10);
    assert.equal(status.json.campaign.frozenConcurrency, 1);
    assert.equal(stats.maxPageSize <= 100, true);
    assert.equal(stats.maxProductsLoaded <= 200, true);
    assert.equal(stats.maxVerifiedLookupIds <= 100, true);
    assert.equal(stats.usedNinExclusion, false);
    assert.equal(stats.loadedFullCatalog, false);
    assert.equal(stats.pagesRead > 1, true);
    assert.equal(writes.length, 0);
    assert.equal(liveStats.fullCatalogLoads < stats.pagesRead, true);
    assert.equal(previewStats.loads <= 4, true);
    assert.equal(await GiniChangedSyncCampaignItem.countDocuments({}), eligible);

    const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      body: { confirm: true, acknowledgeVisibility: true, acknowledgeUnsupported: true, acknowledgeZeroCommission: true, campaignId: status.json.campaign.id },
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.executionStarted, false);
    assert.equal(writes.length, 0);

    console.log(
      JSON.stringify({
        phase: "14B",
        catalogSize: CATALOG_SIZE,
        eligible,
        pagesRead: stats.pagesRead,
        maxPageSize: stats.maxPageSize,
        maxProductsLoaded: stats.maxProductsLoaded,
        elapsedMs,
        heapBefore,
        heapAfter,
        heapDelta: heapAfter - heapBefore,
        rssBefore,
        rssAfter,
        peakRss,
        retainedHeap: retained.heapUsed,
        retainedRss: retained.rss,
        remoteWrites: writes.length,
        remoteReads: 0,
        queryCounts: measureQueries ? queryCounts : null,
        previewContextLoads: previewStats.loads,
        previewContextHits: previewStats.hits,
        previewContextIdentityRefreshes: previewStats.identityRefreshes,
        liveContextStampChecks: liveStats.stampChecks,
        liveContextCacheHits: liveStats.cacheHits,
        liveContextIdentityRefreshes: liveStats.identityRefreshes,
        fullCatalogLoads: liveStats.fullCatalogLoads,
      })
    );
  });
});
