import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Partner } from "./models/Partner.js";
import { PlatformTaxonomyConfig } from "./models/PlatformTaxonomyConfig.js";
import { Product } from "./models/Product.js";
import { GiniSyncSendState } from "./models/GiniSyncSendState.js";
import { GiniUnifiedSyncItem } from "./models/GiniUnifiedSyncItem.js";
import { GiniVariantIdentity } from "./models/GiniVariantIdentity.js";
import { GiniVariantParentOwner } from "./models/GiniVariantParentOwner.js";
import { normalizeGiniCategories } from "./utils/giniCategoryTree.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { proposeVariantSku } from "./utils/giniVariantCatalog.js";
import { finalizePreviewClassification } from "./utils/giniUnifiedSyncPlan.js";
import { getGiniUnifiedSyncStatus, previewGiniUnifiedSync, resetGiniUnifiedSyncForTests } from "./services/giniUnifiedSync.js";

const CATEGORIES = normalizeGiniCategories({
  data: [{ id: 1, name: "Home", slug: "home", is_active: 1, subcategories: [{ id: 10, name: "Blenders", slug: "blenders", is_active: 1 }] }],
}).categories;
const COLOR = { attributeId: "3696", name: "Color", values: ["Black", "Blue", "White"] };

let memory;
let calls;

function perform(request) {
  const method = String(request.method || "GET").toUpperCase();
  calls.push(method);
  if (method !== "GET") throw new Error(`preview sent ${method}`);
  const path = String(request.path || "");
  if (path.endsWith("/attributes/3696")) {
    return { status: 200, json: { data: { id: "3696", name: "Color", values: COLOR.values } } };
  }
  const searched = String(request.query || "").match(/(?:^|[?&])search=([^&]*)/);
  const sku = searched ? decodeURIComponent(searched[1]) : "";
  if (giniSkuKey(sku) === giniSkuKey("LISTED-1")) {
    return { status: 200, json: { data: [{ id: "900", sku: "LISTED-1", price: 6500, quantity: 5, is_visible: 1 }], meta: { last_page: 1 } } };
  }
  if (path.includes("/products/LISTED-1")) {
    return { status: 200, json: { data: { id: "900", sku: "LISTED-1", price: 6500, quantity: 5, is_visible: 1 } } };
  }
  if (searched) return { status: 200, json: { data: [], meta: { last_page: 1 } } };
  return { status: 404, json: { message: "Product not found." } };
}

function simpleVariant() {
  return [{
    _id: new mongoose.Types.ObjectId(),
    color: { en: "white", ar: "", ku: "" },
    images: [{ url: "/uploads/products/simple.webp", isMain: true }],
    sizes: [{ _id: new mongoose.Types.ObjectId(), size: "medium", stockQuantity: 5 }],
  }];
}

function colors(itemCode) {
  return ["Black", "Blue"].map((color, index) => ({
    _id: new mongoose.Types.ObjectId(),
    color: { en: color, ar: color, ku: color },
    images: [{ url: `/uploads/products/${itemCode}-${color}.webp`, isMain: true }],
    sizes: [{ _id: new mongoose.Types.ObjectId(), size: "One", stockQuantity: index === 0 ? 4 : 3 }],
  }));
}

async function makeProduct(itemCode, variants, collection = "col-acne") {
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
    collectionName: { _id: collection, name: { en: "Acne" } },
    isActive: true,
    variants,
  });
}

async function approveChildren(product) {
  for (const variant of product.variants) {
    for (const size of variant.sizes) {
      const sku = proposeVariantSku(product.itemCode, variant.color.en, size.size, { multipleSizes: false });
      await GiniVariantIdentity.create({
        productId: String(product._id),
        parentSku: product.itemCode,
        parentSkuKey: giniSkuKey(product.itemCode),
        sourceVariantId: String(variant._id),
        sourceSizeId: String(size._id),
        proposedSku: sku,
        proposedSkuKey: giniSkuKey(sku),
        approvedSku: sku,
        approvedSkuKey: giniSkuKey(sku),
        attributeId: "3696",
        attributeName: "Color",
        attributeValue: variant.color.en,
        status: "approved",
      });
    }
  }
}

async function preservedRecords() {
  const [products, owners, identities, mappings, sends] = await Promise.all([
    Product.find().select("itemCode price discountPrice variants isActive").sort({ _id: 1 }).lean(),
    GiniVariantParentOwner.find().sort({ skuKey: 1 }).lean(),
    GiniVariantIdentity.find().select("productId approvedSku status confirmedGiniVariantId").sort({ productId: 1, approvedSku: 1 }).lean(),
    PlatformTaxonomyConfig.find().sort({ brownCollectionId: 1 }).lean(),
    GiniSyncSendState.find().sort({ sku: 1 }).lean(),
  ]);
  return JSON.stringify({ products, owners, identities, mappings, sends });
}

async function waitPreview() {
  const started = await previewGiniUnifiedSync({ perform, categories: CATEGORIES, colorContract: COLOR, env: { NODE_ENV: "test" } });
  const deadline = Date.now() + 30000;
  let current = started;
  while (current.job?.status === "scanning") {
    if (Date.now() > deadline) throw new Error("preview scan timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
    current = await getGiniUnifiedSyncStatus();
  }
  return current;
}

before(async () => {
  memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri());
});

after(async () => {
  await mongoose.disconnect();
  await memory.stop();
});

beforeEach(async () => {
  resetGiniUnifiedSyncForTests();
  calls = [];
  await Promise.all([
    Partner.deleteMany({}),
    Product.deleteMany({}),
    PlatformTaxonomyConfig.deleteMany({}),
    GiniVariantIdentity.deleteMany({}),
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

test("unresolved ownership, missing variant approval, and unverified identity are not ready", () => {
  const blocked = finalizePreviewClassification(
    { productId: "a", flow: "variant", action: "CREATE", reasons: ["missing_variant_sku_approval"], giniProductId: "" },
    { duplicateIds: ["a", "b"] }
  );
  assert.equal(blocked.ready, false);
  assert.equal(blocked.action, "BLOCKED");
  assert.equal(blocked.reasons.includes("ownership_unverified"), true);

  const sibling = finalizePreviewClassification(
    { productId: "b", flow: "variant", action: "CREATE", reasons: [], giniProductId: "" },
    { duplicateIds: ["a", "b"], owner: { productId: "a", status: "verified_remote" } }
  );
  assert.equal(sibling.counted, false);
  assert.equal(sibling.group, "excluded");

  const canonical = finalizePreviewClassification(
    { productId: "a", flow: "variant", action: "UPDATE", reasons: [], giniProductId: "900" },
    { duplicateIds: ["a", "b"], owner: { productId: "a", status: "verified_remote" } }
  );
  assert.equal(canonical.group, "vendors");
  assert.equal(canonical.ready, true);
  assert.equal(canonical.verified, true);

  const uncertain = finalizePreviewClassification(
    { productId: "c", flow: "simple", action: "CREATE", reasons: ["lookup_uncertain"], giniProductId: "" },
    { duplicateIds: ["c"] }
  );
  assert.equal(uncertain.ready, false);
  assert.equal(uncertain.group, "blocked");
});

test("a read-only preview counts regular, multi-color, approved multi-vendor, and blocked products once", async () => {
  for (let index = 0; index < 50; index += 1) {
    await makeProduct(`REG-${String(index).padStart(2, "0")}`, simpleVariant());
  }
  for (let index = 0; index < 10; index += 1) {
    const sku = `VEND-${String(index).padStart(2, "0")}`;
    const owner = await makeProduct(sku, colors(sku));
    await makeProduct(sku, colors(sku));
    await approveChildren(owner);
    await GiniVariantParentOwner.create({
      skuKey: giniSkuKey(sku),
      parentSku: sku,
      productId: String(owner._id),
      status: "verified_remote",
      giniProductId: "",
      approvalNote: "Manual ownership approval for the preview fixture.",
    });
  }
  for (const sku of ["COLOR-1", "COLOR-2", "COLOR-3"]) {
    const product = await makeProduct(sku, colors(sku));
    await approveChildren(product);
  }
  await makeProduct("COLOR-MISSING", colors("COLOR-MISSING"));
  await makeProduct("UNMAPPED-1", simpleVariant(), "col-missing");
  await makeProduct("LISTED-1", simpleVariant());
  const unresolvedA = await makeProduct("DUP-OPEN", simpleVariant());
  await makeProduct("DUP-OPEN", simpleVariant());
  const before = await preservedRecords();

  const preview = await waitPreview();
  assert.equal(await preservedRecords(), before);
  assert.equal(preview.job.status, "preview");
  assert.equal(preview.sentToGini, 0);
  assert.equal(calls.some((method) => method !== "GET"), false);
  assert.equal(preview.job.previewTotal, 67);
  assert.equal(preview.job.ready, 63);
  assert.equal(preview.job.previewNew, 63);
  assert.equal(preview.job.update, 0);
  assert.equal(preview.job.unchanged, 1);
  assert.equal(preview.job.blocked, 3);
  assert.equal(preview.job.verified, 1);
  assert.equal(preview.job.excluded, 11);
  assert.equal(preview.job.groupCounts.regular.total, 51);
  assert.equal(preview.job.groupCounts.regular.ready, 50);
  assert.equal(preview.job.groupCounts.variants.total, 3);
  assert.equal(preview.job.groupCounts.vendors.total, 10);
  assert.equal(preview.job.groupCounts.vendors.ready, 10);
  assert.equal(preview.job.groupCounts.blocked.total, 3);
  const groupSum = ["regular", "variants", "vendors", "blocked"].reduce((sum, key) => sum + preview.job.groupCounts[key].total, 0);
  assert.equal(groupSum, preview.job.previewTotal);
  assert.equal(preview.job.groupCounts.blocked.total, 3);
  const missingApproval = await GiniUnifiedSyncItem.findOne({ sku: "COLOR-MISSING" }).lean();
  assert.equal(missingApproval.action, "BLOCKED");
  assert.equal(missingApproval.group, "blocked");
  assert.equal(missingApproval.reasons.includes("missing_variant_sku_approval"), true);

  const vendorRows = await GiniUnifiedSyncItem.find({ sku: "VEND-00" }).lean();
  assert.equal(vendorRows.length, 2);
  assert.equal(vendorRows.filter((row) => row.counted !== false).length, 1);
  assert.equal(vendorRows.find((row) => row.counted !== false).group, "vendors");
  const openRows = await GiniUnifiedSyncItem.find({ sku: "DUP-OPEN" }).lean();
  assert.equal(openRows.filter((row) => row.counted !== false && row.reasons.includes("ownership_unverified")).length, 1);
  assert.equal(openRows.filter((row) => row.group === "excluded").length, 1);
  const unmapped = await GiniUnifiedSyncItem.findOne({ sku: "UNMAPPED-1" }).lean();
  assert.equal(unmapped.action, "BLOCKED");
  assert.equal(unmapped.ready, undefined);
  assert.equal(unmapped.group, "blocked");
  assert.equal(String(unresolvedA._id).length > 0, true);

  const originalFind = Product.find;
  let catalogReads = 0;
  Product.find = function countedFind(...args) {
    catalogReads += 1;
    return originalFind.apply(this, args);
  };
  try {
    const page = await getGiniUnifiedSyncStatus(undefined, { page: 2, group: "regular" });
    assert.equal(catalogReads, 0);
    assert.equal(page.job.rowCount, 51);
    assert.equal(page.job.rows.length, 10);
    assert.equal(page.job.rows.every((row) => row.group === "regular"), true);
    assert.equal(page.job.previewTotal, 67);
    const later = await getGiniUnifiedSyncStatus(undefined, { page: 6 });
    assert.equal(later.job.rows.length, 10);
    assert.equal(later.job.rowCount, 78);
    const canonical = await getGiniUnifiedSyncStatus(undefined, { page: 1, group: "canonical" });
    assert.equal(canonical.job.rowCount, 67);
    assert.equal(canonical.job.group, "canonical");
    assert.equal(canonical.job.rows.every((row) => row.group !== "excluded"), true);
    const excludedPage = await getGiniUnifiedSyncStatus(undefined, { page: 2, group: "excluded" });
    assert.equal(excludedPage.job.rowCount, 11);
    assert.equal(excludedPage.job.rows.length, 1);
    assert.equal(excludedPage.job.rows.every((row) => row.group === "excluded"), true);
    const blockedPage = await getGiniUnifiedSyncStatus(undefined, { page: 1, group: "blocked" });
    assert.equal(blockedPage.job.rowCount, 3);
    assert.equal(blockedPage.job.rows.every((row) => row.group === "blocked"), true);
    const reasons = blockedPage.job.rows.flatMap((row) => row.reasons);
    assert.equal(reasons.includes("ownership_unverified"), true);
    assert.equal(reasons.includes("missing_variant_sku_approval"), true);
    assert.equal(reasons.includes("missing_mapping"), true);
  } finally {
    Product.find = originalFind;
  }
});
