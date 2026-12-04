import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Partner } from "./models/Partner.js";
import { Product } from "./models/Product.js";
import { PlatformTaxonomyConfig } from "./models/PlatformTaxonomyConfig.js";
import { CatalogBlock } from "./models/CatalogBlock.js";
import { GiniUnifiedSyncItem } from "./models/GiniUnifiedSyncItem.js";
import { GiniUnifiedSyncJob } from "./models/GiniUnifiedSyncJob.js";
import { GiniVariantParentOwner } from "./models/GiniVariantParentOwner.js";
import { normalizeGiniCategories } from "./utils/giniCategoryTree.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { invalidateCatalogBlockCache } from "./utils/catalogBlocks.js";
import {
  abandonGiniUnifiedPreviewForTests,
  getGiniUnifiedSyncStatus,
  previewGiniUnifiedSync,
  previewLookupForTests,
  resetGiniUnifiedSyncForTests,
} from "./services/giniUnifiedSync.js";

const CATEGORIES = normalizeGiniCategories({
  data: [{ id: 1, name: "Home", slug: "home", is_active: 1, subcategories: [{ id: 10, name: "Blenders", slug: "blenders", is_active: 1 }] }],
}).categories;
const COLOR = { attributeId: "3696", name: "Color", values: ["Black", "Blue", "White"] };
const DELAY_MS = 30;

let memory;
let calls;
let inflight;
let peak;
let jobWrites;
let countJobWrites;
let releaseRateLimit;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function simpleVariant() {
  return [{
    _id: new mongoose.Types.ObjectId(),
    color: { en: "white", ar: "", ku: "" },
    images: [{ url: "/uploads/products/simple.webp", isMain: true }],
    sizes: [{ _id: new mongoose.Types.ObjectId(), size: "medium", stockQuantity: 5 }],
  }];
}

function skuFromRequest(request) {
  const searched = String(request.query || "").match(/(?:^|[?&])search=([^&]*)/);
  if (searched) return decodeURIComponent(searched[1]);
  const clean = String(request.path || "").split("?")[0];
  const marker = "/products/";
  const index = clean.indexOf(marker);
  if (index < 0) return "";
  return decodeURIComponent(clean.slice(index + marker.length).replace(/\/variants$/, ""));
}

function present(sku) {
  return { id: `id-${giniSkuKey(sku)}`, sku, price: 6500, quantity: 5, is_visible: 1 };
}

async function perform(request) {
  const method = String(request.method || "GET").toUpperCase();
  const path = String(request.path || "");
  calls.push({ method, path, query: request.query || "" });
  if (method !== "GET") throw new Error(`preview sent ${method}`);
  if (path.endsWith("/attributes/3696")) {
    return { status: 200, json: { data: { id: "3696", name: "Color", values: COLOR.values } } };
  }
  inflight += 1;
  peak = Math.max(peak, inflight);
  try {
    await delay(DELAY_MS);
    const sku = skuFromRequest(request);
    const key = giniSkuKey(sku);
    if (key.startsWith("rate") && releaseRateLimit) {
      const wait = releaseRateLimit;
      releaseRateLimit = null;
      await wait;
      return { status: 429, retryAfter: 0, json: { message: "slow down" } };
    }
    if (key.startsWith("uncertain")) return { status: 503, json: { message: "lookup failed" } };
    if (key.startsWith("dup") && !String(request.query || "").includes("search=")) {
      const body = present(sku);
      return { status: 200, json: { data: body } };
    }
    if (String(request.query || "").includes("search=")) {
      return { status: 200, json: { data: [], meta: { last_page: 1 } } };
    }
    return { status: 404, json: { message: "Product not found." } };
  } finally {
    inflight -= 1;
  }
}

async function makeProduct(itemCode, extra = {}) {
  return Product.create({
    ibsherId: `ibs-${crypto.randomBytes(4).toString("hex")}`,
    itemCode,
    name: { en: `${itemCode} name`, ar: `${itemCode} اسم`, ku: itemCode },
    description: { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
    price: 6500,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    isActive: extra.isActive !== false,
    createdBy: extra.createdBy || undefined,
    variants: simpleVariant(),
  });
}

before(async () => {
  memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri());
  const original = GiniUnifiedSyncJob.updateOne;
  GiniUnifiedSyncJob.updateOne = function countUpdate(...args) {
    if (countJobWrites) jobWrites += 1;
    return original.apply(this, args);
  };
});

after(async () => {
  await mongoose.disconnect();
  await memory.stop();
});

beforeEach(async () => {
  resetGiniUnifiedSyncForTests();
  invalidateCatalogBlockCache();
  calls = [];
  inflight = 0;
  peak = 0;
  jobWrites = 0;
  countJobWrites = false;
  releaseRateLimit = null;
  await Promise.all([
    Partner.deleteMany({}),
    Product.deleteMany({}),
    PlatformTaxonomyConfig.deleteMany({}),
    CatalogBlock.deleteMany({}),
    GiniVariantParentOwner.deleteMany({}),
    mongoose.connection.collection("giniunifiedsyncjobs").deleteMany({}),
    mongoose.connection.collection("giniunifiedsyncitems").deleteMany({}),
  ]);
  await Partner.create({ slug: "gini", name: "Gini", isActive: true });
  await PlatformTaxonomyConfig.create({
    partner: "gini",
    brownCollectionId: "col-acne",
    values: { categoryId: "1", categoryName: "Home", subcategoryId: "10", subcategoryName: "Blenders" },
  });
});

function deps(extra = {}) {
  return { perform, categories: CATEGORIES, colorContract: COLOR, env: { NODE_ENV: "test" }, ...extra };
}

async function waitUntil(read, predicate, label) {
  const deadline = Date.now() + 20000;
  let current = await read();
  while (!predicate(current)) {
    if (Date.now() > deadline) throw new Error(label);
    await delay(15);
    current = await read();
  }
  return current;
}

function productGets(sku) {
  return calls.filter((call) => call.method === "GET" && giniSkuKey(skuFromRequest(call)) === giniSkuKey(sku));
}

test("bounded lookups are faster than the one-at-a-time scan and keep exact totals", async () => {
  const absent = 12;
  const pairs = 4;
  const inactive = 6;
  for (let index = 0; index < absent; index += 1) await makeProduct(`ABS-${index}`);
  for (let index = 0; index < pairs; index += 1) {
    const owner = await makeProduct(`DUP-${index}`);
    await makeProduct(`DUP-${index}`);
    await GiniVariantParentOwner.create({
      skuKey: giniSkuKey(`DUP-${index}`),
      parentSku: `DUP-${index}`,
      productId: String(owner._id),
      giniProductId: `id-${giniSkuKey(`DUP-${index}`)}`,
      visibility: "visible",
      status: "verified_remote",
      approvalNote: "Duplicate parent shares one remote read.",
    });
  }
  for (let index = 0; index < inactive; index += 1) await makeProduct(`OFF-${index}`, { isActive: false });
  await CatalogBlock.create({ vendorId: "vendor-hold", brandId: "" });
  invalidateCatalogBlockCache();
  await makeProduct("HELD-1", { createdBy: { _id: "vendor-hold", name: "Held Vendor" } });
  await makeProduct("UNCERTAIN-1");
  const products = absent + pairs * 2 + inactive + 2;
  const oldRemoteGets = absent * 2 + pairs * 2 + 1 * 2 + 1 + inactive * 2;
  const expectedRemoteGets = oldRemoteGets - pairs * 2 - inactive * 2;

  countJobWrites = true;
  const started = await previewGiniUnifiedSync(deps());
  const done = await waitUntil(
    () => getGiniUnifiedSyncStatus(),
    (current) => current.job?.id === started.job.id && current.job.status !== "scanning",
    "optimized preview timed out"
  );
  countJobWrites = false;
  const remoteGets = calls.filter((call) => call.path.includes("/products")).length;
  const sequentialRemoteMs = oldRemoteGets * DELAY_MS;
  const overlappedRemoteMs = Math.ceil(remoteGets / peak) * DELAY_MS;
  console.log(`GINI unified preview benchmark: sequential remote model ${sequentialRemoteMs}ms, overlapped remote model ${overlappedRemoteMs}ms, peak ${peak}, job writes ${jobWrites}, old remote GETs ${oldRemoteGets}, actual GETs ${remoteGets}`);

  assert.equal(done.job.status, "preview");
  assert.equal(done.job.total, products);
  assert.equal(done.job.scanned, products);
  assert.equal(done.job.writesEnabled, false);
  assert.equal(done.sentToGini, 0);
  assert.equal(peak, 2);
  assert.equal(remoteGets, expectedRemoteGets);
  assert.equal(overlappedRemoteMs < sequentialRemoteMs * 0.75, true);
  assert.equal(jobWrites < products, true);
  assert.equal(calls.some((call) => call.method !== "GET"), false);
  const rows = done.job.rows;
  assert.equal(rows.length, products);
  assert.equal(rows.filter((row) => row.sku.startsWith("ABS-") && row.action === "CREATE").length, absent);
  assert.equal(rows.filter((row) => row.sku.startsWith("OFF-")).every((row) => row.action === "BLOCKED" && row.reasons.includes("product_inactive")), true);
  assert.equal(rows.filter((row) => row.sku.startsWith("OFF-")).some((row) => row.action === "CREATE"), false);
  assert.equal(productGets("OFF-0").length, 0);
  for (let index = 0; index < absent; index += 1) assert.equal(productGets(`ABS-${index}`).length, 2);
  for (let index = 0; index < pairs; index += 1) {
    const copies = rows.filter((row) => row.sku === `DUP-${index}`);
    assert.equal(copies.length, 2);
    assert.equal(copies.every((row) => row.action === "BLOCKED" && row.reasons.includes("duplicate_brownstore_sku")), true);
    assert.equal(copies.filter((row) => row.counted === false).length, 1);
    assert.equal(copies.some((row) => row.action === "CREATE"), false);
    assert.equal(productGets(`DUP-${index}`).length, 0);
  }
  const uncertain = rows.find((row) => row.sku === "UNCERTAIN-1");
  assert.equal(uncertain.action, "BLOCKED");
  assert.equal(uncertain.reasons.includes("lookup_uncertain"), true);
  assert.equal(uncertain.action === "CREATE", false);
  const held = rows.find((row) => row.sku === "HELD-1");
  assert.equal(held.action, "BLOCKED");
  assert.equal(held.reasons.includes("catalog_stock_hold"), true);
  assert.equal(productGets("HELD-1").length, 2);
  assert.equal(productGets("UNCERTAIN-1").length, 1);
  const items = await GiniUnifiedSyncItem.find({ jobId: done.job.id }).lean();
  assert.equal(items.length, products);
  assert.equal(new Set(items.map((row) => row.productId)).size, products);
  assert.equal(done.job.create + done.job.update + done.job.unchanged + done.job.blocked, done.job.previewTotal);
  assert.equal(done.job.previewTotal + done.job.excluded, products);
});

test("the same SKU shares one lookup and only two lookups run at once", async () => {
  let active = 0;
  let peakLookups = 0;
  const seen = [];
  const lookups = previewLookupForTests(async (request) => {
    if (String(request.method || "GET").toUpperCase() !== "GET") throw new Error("lookup sent a write");
    active += 1;
    peakLookups = Math.max(peakLookups, active);
    seen.push(String(request.path || "") + String(request.query || ""));
    await delay(40);
    active -= 1;
    const searched = String(request.query || "").includes("search=");
    if (searched) return { status: 200, json: { data: [], meta: { last_page: 1 } } };
    return { status: 404, json: { message: "Product not found." } };
  });
  const shared = await Promise.all([lookups.parent("SAME-SKU"), lookups.parent("SAME-SKU")]);
  assert.equal(shared[0].exists, false);
  assert.equal(shared[1].exists, false);
  assert.equal(seen.filter((path) => path.includes("SAME-SKU")).length, 2);
  const many = await Promise.all(["A-1", "A-2", "A-3", "A-4"].map((sku) => lookups.parent(sku)));
  assert.equal(many.length, 4);
  assert.equal(peakLookups <= 2, true);
  assert.equal(peakLookups >= 2, true);
});

test("a 429 keeps the same scanning job and does not classify the SKU as new", async () => {
  let gate;
  releaseRateLimit = new Promise((resolve) => {
    gate = resolve;
  });
  await makeProduct("RATE-1");
  await makeProduct("ABS-AFTER");
  const started = await previewGiniUnifiedSync(deps());
  await delay(80);
  const mid = await GiniUnifiedSyncJob.findById(started.job.id).lean();
  const early = await GiniUnifiedSyncItem.find({ jobId: started.job.id, sku: "RATE-1" }).lean();
  assert.equal(mid.status, "scanning");
  assert.equal(early.length, 0);
  assert.equal(await GiniUnifiedSyncJob.countDocuments({}), 1);
  gate();
  const done = await waitUntil(
    () => getGiniUnifiedSyncStatus(),
    (current) => current.job?.status === "preview",
    "rate limited preview timed out"
  );
  assert.equal(done.job.id, started.job.id);
  assert.equal(done.job.errorCode, "");
  const rateRow = done.job.rows.find((row) => row.sku === "RATE-1");
  assert.equal(rateRow.action, "CREATE");
  assert.equal(rateRow.reasons.includes("lookup_uncertain"), false);
  assert.equal(calls.filter((call) => call.method === "GET" && giniSkuKey(skuFromRequest(call)) === giniSkuKey("RATE-1")).length >= 2, true);
  assert.equal(calls.some((call) => call.method !== "GET"), false);
});

test("stop, pause, and a restart keep the same items and finish the same job", async () => {
  await makeProduct("ONE");
  await makeProduct("TWO");
  await makeProduct("THREE");
  let hold;
  const gate = new Promise((resolve) => {
    hold = resolve;
  });
  let held = false;
  const options = deps({
    async afterProduct() {
      if (!held) {
        held = true;
        await gate;
      }
    },
  });
  const started = await previewGiniUnifiedSync(options);
  const mid = await waitUntil(
    () => getGiniUnifiedSyncStatus(options),
    (current) => (current.job?.scanned || 0) >= 1,
    "scan did not record the first product"
  );
  assert.equal(mid.job.id, started.job.id);
  abandonGiniUnifiedPreviewForTests();
  const parked = await GiniUnifiedSyncJob.findById(started.job.id).lean();
  assert.equal(parked.status, "scanning");
  assert.equal(parked.scanned, 1);
  assert.equal(await GiniUnifiedSyncItem.countDocuments({ jobId: started.job.id }), 1);
  hold();
  const resumed = await waitUntil(
    () => getGiniUnifiedSyncStatus(options),
    (current) => current.job?.status === "preview",
    "restarted preview timed out"
  );
  assert.equal(resumed.job.id, started.job.id);
  assert.equal(resumed.job.scanned, 3);
  assert.equal(resumed.job.create, 3);
  assert.equal(await GiniUnifiedSyncItem.countDocuments({ jobId: started.job.id }), 3);

  resetGiniUnifiedSyncForTests();
  await Product.deleteMany({});
  await mongoose.connection.collection("giniunifiedsyncjobs").deleteMany({});
  await mongoose.connection.collection("giniunifiedsyncitems").deleteMany({});
  await makeProduct("STOP-1");
  await makeProduct("STOP-2");
  let stopped = false;
  const stopRun = await previewGiniUnifiedSync(deps({
    async afterProduct() {
      if (!stopped) {
        stopped = true;
        await GiniUnifiedSyncJob.updateOne({ status: "scanning" }, { $set: { status: "stopped" } });
      }
    },
  }));
  const stoppedJob = await waitUntil(
    () => GiniUnifiedSyncJob.findById(stopRun.job.id).lean(),
    (job) => job?.status === "stopped",
    "preview did not stop"
  );
  await delay(80);
  assert.equal(stoppedJob.status, "stopped");
  assert.equal(await GiniUnifiedSyncItem.countDocuments({ jobId: stopRun.job.id }), 1);
  await GiniUnifiedSyncJob.updateOne({ _id: stopRun.job.id }, { $set: { status: "scanning" } });
  const finished = await waitUntil(
    () => getGiniUnifiedSyncStatus(deps()),
    (current) => current.job?.status === "preview",
    "resumed stopped preview timed out"
  );
  assert.equal(finished.job.id, stopRun.job.id);
  assert.equal(finished.job.scanned, 2);
  assert.equal(await GiniUnifiedSyncItem.countDocuments({ jobId: stopRun.job.id }), 2);

  resetGiniUnifiedSyncForTests();
  await Product.deleteMany({});
  await mongoose.connection.collection("giniunifiedsyncjobs").deleteMany({});
  await mongoose.connection.collection("giniunifiedsyncitems").deleteMany({});
  await makeProduct("PAUSE-1");
  await makeProduct("PAUSE-2");
  let paused = false;
  const pauseRun = await previewGiniUnifiedSync(deps({
    async afterProduct() {
      if (!paused) {
        paused = true;
        await GiniUnifiedSyncJob.updateOne({ status: "scanning" }, { $set: { status: "paused" } });
      }
    },
  }));
  await waitUntil(
    () => GiniUnifiedSyncJob.findById(pauseRun.job.id).lean(),
    (job) => job?.status === "paused",
    "preview did not pause"
  );
  await delay(80);
  assert.equal(await GiniUnifiedSyncItem.countDocuments({ jobId: pauseRun.job.id }), 1);
  await GiniUnifiedSyncJob.updateOne({ _id: pauseRun.job.id }, { $set: { status: "scanning" } });
  const continued = await waitUntil(
    () => getGiniUnifiedSyncStatus(deps()),
    (current) => current.job?.id === pauseRun.job.id && current.job?.status === "preview",
    "resumed paused preview timed out"
  );
  assert.equal(continued.job.scanned, 2);
  assert.equal(calls.some((call) => call.method !== "GET"), false);
});
