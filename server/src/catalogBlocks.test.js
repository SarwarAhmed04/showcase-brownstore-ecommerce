import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { vendorControlsRouter } from "./routes/vendorControls.js";
import { CatalogBlock } from "./models/CatalogBlock.js";
import { Product } from "./models/Product.js";
import { Partner } from "./models/Partner.js";
import {
  holdCatalogStock,
  isCatalogBlocked,
  loadCatalogBlocks,
  mergeCatalogBlocksIntoFilter,
  setVendorBlock,
  setVendorBrandBlock,
  vendorBrandKey,
} from "./utils/catalogBlocks.js";
import { loadPublicProductFilter, isPubliclyVisible, publicProductFilter, toResolvedProduct } from "./utils/productView.js";
import { evaluatePlatformEligibility } from "./utils/platformEligibility.js";
import { loadEligibilityContext } from "./utils/platformTaxonomy.js";

let memory;

function loc(en) {
  return { en, ar: en, ku: en };
}

function sampleProduct(code, vendorId, brandId) {
  return {
    ibsherId: `cb-${code}`,
    itemCode: code,
    name: loc(code),
    description: loc(code),
    price: 10000,
    isActive: true,
    createdBy: { _id: vendorId, name: vendorId },
    brand: { _id: brandId, name: loc(brandId) },
    category: { _id: "cat-1", name: loc("Cat") },
    subCategory: { _id: "sub-1", name: loc("Sub") },
    collectionName: { _id: "col-1", name: loc("Col") },
  };
}

describe("catalog vendor/brand blocks", { concurrency: 1 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("catalog-blocks"));
    await Partner.create({ slug: "miswag", name: "Miswag", isActive: true });
  });

  after(async () => {
    await mongoose.disconnect();
    if (memory) await memory.stop();
  });

  beforeEach(async () => {
    await Promise.all([CatalogBlock.deleteMany({}), Product.deleteMany({})]);
  });

  it("blocks an entire vendor and keeps other vendors visible", async () => {
    await Product.insertMany([
      sampleProduct("A1", "vendor-a", "brand-a"),
      sampleProduct("A2", "vendor-a", "brand-b"),
      sampleProduct("B1", "vendor-b", "brand-a"),
    ]);
    await setVendorBlock("vendor-a", false);
    const blocks = await loadCatalogBlocks({ force: true });
    assert.equal(blocks.vendors.has("vendor-a"), true);
    assert.equal(isCatalogBlocked(sampleProduct("A1", "vendor-a", "brand-a"), blocks), true);
    assert.equal(isCatalogBlocked(sampleProduct("B1", "vendor-b", "brand-a"), blocks), false);

    const filter = await loadPublicProductFilter();
    const visible = await Product.find(filter).lean();
    assert.equal(visible.length, 1);
    assert.equal(visible[0].itemCode, "B1");
    assert.equal(isPubliclyVisible(sampleProduct("A2", "vendor-a", "brand-b"), undefined, blocks), false);
  });

  it("blocks selected brands under a vendor without removing the vendor", async () => {
    await Product.insertMany([
      sampleProduct("A1", "vendor-a", "brand-a"),
      sampleProduct("A2", "vendor-a", "brand-b"),
      sampleProduct("A3", "vendor-a", "brand-c"),
    ]);
    await setVendorBrandBlock("vendor-a", "brand-a", false);
    await setVendorBrandBlock("vendor-a", "brand-b", false);

    const blocks = await loadCatalogBlocks({ force: true });
    assert.equal(blocks.vendors.has("vendor-a"), false);
    assert.equal(blocks.vendorBrands.has(vendorBrandKey("vendor-a", "brand-a")), true);
    assert.equal(blocks.vendorBrands.has(vendorBrandKey("vendor-a", "brand-c")), false);

    const filter = mergeCatalogBlocksIntoFilter(publicProductFilter(), blocks);
    const visible = await Product.find(filter).sort({ itemCode: 1 }).lean();
    assert.deepEqual(
      visible.map((row) => row.itemCode),
      ["A3"]
    );
  });

  it("keeps inactive vendors eligible and reports platform stock as zero", async () => {
    const saved = await Product.create({
      ...sampleProduct("A1", "vendor-a", "brand-a"),
      variants: [{ sizes: [{ size: "One", stockQuantity: 10 }] }],
    });
    await setVendorBrandBlock("vendor-a", "brand-a", false);
    const context = await loadEligibilityContext("miswag");
    const blocked = evaluatePlatformEligibility(saved, context);
    const kept = evaluatePlatformEligibility(sampleProduct("A3", "vendor-a", "brand-c"), context);
    assert.equal(blocked.eligible, true);
    assert.equal(kept.eligible, true);

    const held = toResolvedProduct(holdCatalogStock(saved.toObject(), context.catalogBlocks));
    const stored = await Product.findById(saved._id).lean();
    assert.equal(held.stock, 0);
    assert.equal(held.variants[0].sizes[0].stockQuantity, 0);
    assert.equal(stored.variants[0].sizes[0].stockQuantity, 10);

    await setVendorBlock("vendor-a", false);
    const afterVendor = await loadEligibilityContext("miswag");
    const vendorHeld = evaluatePlatformEligibility(sampleProduct("A3", "vendor-a", "brand-c"), afterVendor);
    assert.equal(vendorHeld.eligible, true);
    assert.equal(toResolvedProduct(holdCatalogStock(stored, afterVendor.catalogBlocks)).stock, 0);

    await setVendorBlock("vendor-a", true);
    await setVendorBrandBlock("vendor-a", "brand-a", true);
    const restored = await loadEligibilityContext("miswag");
    assert.equal(toResolvedProduct(holdCatalogStock(stored, restored.catalogBlocks)).stock, 10);
  });

  it("refuses brand changes while the vendor is fully inactive", async () => {
    await setVendorBlock("vendor-a", false);
    await assert.rejects(
      () => setVendorBrandBlock("vendor-a", "brand-a", false),
      (err) => err.code === "vendor_inactive"
    );
  });
});

describe("vendor control access", () => {
  it("lets only the primary admin read or change vendors and brands", async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { email: "staff@brown.com", role: "admin" };
      next();
    });
    const admin = express.Router();
    admin.use(vendorControlsRouter);
    admin.get("/stats", (_req, res) => res.json({ products: 3 }));
    app.use("/api/admin", admin);
    const server = await new Promise((resolve) => {
      const running = app.listen(0, "127.0.0.1", () => resolve(running));
    });
    try {
      const { port } = server.address();
      const root = `http://127.0.0.1:${port}/api/admin`;
      const stats = await fetch(`${root}/stats`);
      assert.equal(stats.status, 200);
      assert.deepEqual(await stats.json(), { products: 3 });
      const base = `${root}/vendor-controls`;
      const list = await fetch(base);
      const vendor = await fetch(`${base}/vendors/vendor-a`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: false }),
      });
      const brand = await fetch(`${base}/vendors/vendor-a/brands/brand-a`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: false }),
      });
      assert.equal(list.status, 403);
      assert.equal(vendor.status, 403);
      assert.equal(brand.status, 403);
      const body = await list.json();
      assert.match(body.message, /primary admin/i);
    } finally {
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
