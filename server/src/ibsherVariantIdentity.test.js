import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Product } from "./models/Product.js";
import { mapIbsherProduct } from "./services/ibsher.js";
import { upsertProducts } from "./routes/admin.js";
import { productVariants } from "./utils/giniSkuGroups.js";

const SOURCE_ITEM = "jr-pbf27-source";

function colorVariant({ id, sizeId, color, stock, image, size = "One" }) {
  return {
    _id: id,
    color: { en: color, ar: "", ku: "" },
    sku: `JR-PBF27-${color.toUpperCase()}`,
    images: [{ url: image, isMain: true }],
    sizes: [{ _id: sizeId, size, sku: `JR-PBF27-${color.toUpperCase()}`, stockQuantity: stock }],
  };
}

function remoteItem(extra = {}) {
  return {
    _id: SOURCE_ITEM,
    itemCode: "JR-PBF27",
    name: { en: "Power Bank", ar: "", ku: "" },
    description: { en: "Original description", ar: "", ku: "" },
    price: 30000,
    discountPrice: 0,
    status: "published",
    isActive: true,
    createdBy: { _id: "vendor-a", name: "Brown Store" },
    variants: extra.variants || [
      colorVariant({
        id: "6afc4b74e4602921be320441",
        sizeId: "6afc4b74e4602921be320443",
        color: "Blue",
        stock: 10,
        image: "/uploads/products/blue.webp",
      }),
      colorVariant({
        id: "6afc4b74e4602921be320444",
        sizeId: "6afc4b74e4602921be320446",
        color: "Black",
        stock: 10,
        image: "/uploads/products/black.webp",
      }),
    ],
    updatedAt: "2026-12-24T11:27:45.169Z",
    ...extra,
  };
}

function idsOf(product) {
  return (product.variants || []).map((variant) => ({
    variantId: String(variant._id || ""),
    sizeId: String(variant.sizes?.[0]?._id || ""),
    color: variant.color?.en || "",
    stock: variant.sizes?.[0]?.stockQuantity ?? null,
  }));
}

before(async () => {
  const memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri("brownstore-ibsher-variant-identity"));
  globalThis.__ibsherIdentityMemory = memory;
});

after(async () => {
  await mongoose.disconnect();
  await globalThis.__ibsherIdentityMemory.stop();
});

test("ordinary IBSHER stock and price changes preserve product, variant, and size identities", async () => {
  await upsertProducts([remoteItem()], new Date("2026-12-24T11:27:45.169Z"));
  const first = await Product.findOne({ ibsherId: SOURCE_ITEM }).lean();
  const stocked = remoteItem();
  stocked.variants[0].sizes[0].stockQuantity = 9;
  await upsertProducts([stocked], new Date("2026-12-25T12:00:00.000Z"));
  const afterStock = await Product.findOne({ ibsherId: SOURCE_ITEM }).lean();
  assert.equal(String(afterStock._id), String(first._id));
  assert.deepEqual(idsOf(afterStock), [
    { variantId: "6afc4b74e4602921be320441", sizeId: "6afc4b74e4602921be320443", color: "Blue", stock: 9 },
    { variantId: "6afc4b74e4602921be320444", sizeId: "6afc4b74e4602921be320446", color: "Black", stock: 10 },
  ]);

  const priced = remoteItem({ price: 31000 });
  priced.variants[0].sizes[0].stockQuantity = 9;
  await upsertProducts([priced], new Date("2026-12-25T12:05:00.000Z"));
  const afterPrice = await Product.findOne({ ibsherId: SOURCE_ITEM }).lean();
  assert.equal(afterPrice.price, 31000);
  assert.equal(afterPrice.variants[0]._id, "6afc4b74e4602921be320441");
  assert.equal(afterPrice.variants[0].sizes[0]._id, "6afc4b74e4602921be320443");
});

test("reordered variants and sizes keep the same source identities", async () => {
  const reordered = remoteItem();
  reordered.variants = [reordered.variants[1], reordered.variants[0]];
  reordered.variants[1].sizes = [
    { _id: "6afc4b74e4602921be320443", size: "One", sku: "JR-PBF27-BLUE", stockQuantity: 9 },
  ];
  await upsertProducts([reordered], new Date("2026-12-25T12:10:00.000Z"));
  const stored = await Product.findOne({ ibsherId: SOURCE_ITEM }).lean();
  assert.equal(stored.variants[0]._id, "6afc4b74e4602921be320444");
  assert.equal(stored.variants[1]._id, "6afc4b74e4602921be320441");
  assert.equal(stored.variants[1].sizes[0]._id, "6afc4b74e4602921be320443");
});

test("description and image updates keep variant identities across repeated imports", async () => {
  const updated = remoteItem({
    description: { en: "Updated description", ar: "", ku: "" },
  });
  updated.variants[0].images = [{ url: "/uploads/products/blue-2.webp", isMain: true }];
  await upsertProducts([updated], new Date("2026-12-25T12:15:00.000Z"));
  await upsertProducts([updated], new Date("2026-12-25T12:16:00.000Z"));
  const stored = await Product.findOne({ ibsherId: SOURCE_ITEM }).lean();
  assert.equal(stored.description.en, "Updated description");
  assert.equal(stored.variants[0].images[0].url, "/uploads/products/blue-2.webp");
  assert.equal(stored.variants[0]._id, "6afc4b74e4602921be320441");
  assert.equal(stored.variants[1]._id, "6afc4b74e4602921be320444");
});

test("added or removed IBSHER variants replace the stored source list without inventing IDs", async () => {
  const added = remoteItem();
  added.variants.push(
    colorVariant({
      id: "6afc4b74e4602921be320447",
      sizeId: "6afc4b74e4602921be320449",
      color: "Purple",
      stock: 4,
      image: "/uploads/products/purple.webp",
    })
  );
  await upsertProducts([added], new Date("2026-12-25T12:20:00.000Z"));
  const withPurple = await Product.findOne({ ibsherId: SOURCE_ITEM }).lean();
  assert.equal(withPurple.variants.length, 3);
  assert.equal(withPurple.variants[2]._id, "6afc4b74e4602921be320447");

  const removed = remoteItem();
  await upsertProducts([removed], new Date("2026-12-25T12:25:00.000Z"));
  const withoutPurple = await Product.findOne({ ibsherId: SOURCE_ITEM }).lean();
  assert.equal(withoutPurple.variants.length, 2);
  assert.deepEqual(
    withoutPurple.variants.map((variant) => variant._id),
    ["6afc4b74e4602921be320441", "6afc4b74e4602921be320444"]
  );
});

test("missing or ambiguous source identifiers are stored as received", async () => {
  const missing = remoteItem({ _id: "missing-ids" });
  missing.variants[0]._id = "";
  missing.variants[0].sizes[0]._id = "";
  await upsertProducts([missing], new Date("2026-12-25T12:30:00.000Z"));
  const missingStored = await Product.findOne({ ibsherId: "missing-ids" }).lean();
  assert.equal(missingStored.variants[0]._id, "");
  assert.equal(missingStored.variants[0].sizes[0]._id, "");

  const ambiguous = remoteItem({ _id: "ambiguous-ids" });
  ambiguous.variants[1]._id = ambiguous.variants[0]._id;
  await upsertProducts([ambiguous], new Date("2026-12-25T12:31:00.000Z"));
  const ambiguousStored = await Product.findOne({ ibsherId: "ambiguous-ids" }).lean();
  assert.equal(ambiguousStored.variants[0]._id, ambiguousStored.variants[1]._id);
  assert.equal(mapIbsherProduct(ambiguous).variants[0]._id, mapIbsherProduct(ambiguous).variants[1]._id);
});

test("local variant overrides survive later IBSHER stock imports", async () => {
  const item = remoteItem({ _id: "override-source" });
  await upsertProducts([item], new Date("2026-12-25T12:40:00.000Z"));
  const stored = await Product.findOne({ ibsherId: "override-source" }).lean();
  await Product.updateOne(
    { ibsherId: "override-source" },
    {
      $set: {
        "overrides.stock": 19,
        "overrides.variants": stored.variants.map((variant) => ({
          ...variant,
          color: { en: variant.color.en, ku: variant.color.en, ar: variant.color.en },
          sizes: variant.sizes.map((size) => ({
            ...size,
            stockQuantity: variant.color.en === "Blue" ? 9 : size.stockQuantity,
          })),
        })),
      },
    }
  );
  const later = remoteItem({ _id: "override-source" });
  later.variants[0].sizes[0].stockQuantity = 8;
  await upsertProducts([later], new Date("2026-12-25T12:45:00.000Z"));
  const after = await Product.findOne({ ibsherId: "override-source" }).lean();
  assert.equal(after.variants[0].sizes[0].stockQuantity, 8);
  assert.equal(after.overrides.stock, 19);
  assert.equal(after.overrides.variants[0].sizes[0].stockQuantity, 9);
  assert.equal(productVariants(after)[0].sizes[0].stockQuantity, 9);
  assert.equal(after.variants[0]._id, "6afc4b74e4602921be320441");
});
