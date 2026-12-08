import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import {
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_COMPLETED_PILOT_UPDATE,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_PILOT_UPDATE,
} from "./utils/giniProductUpdateContract.js";
import { buildLocalPreflightPlan, classifyLocalChangedUpdate, mappingForPreflight } from "./utils/giniChangedUpdatePreflight.js";
import { classifyOwnershipCandidate } from "./utils/giniChangedUpdateOwnershipVerification.js";
import {
  classifyCandidateEligibility,
  evaluateEligibilityRows,
  indexedItemCodeQueries,
} from "./utils/giniChangedUpdateEligibility.js";
import { parseEligibilityArgs } from "./scripts/giniChangedUpdateEligibility.js";

const PILOT = GINI_PILOT_UPDATE;

function savedEligibility(values = { categoryId: "9", subcategoryId: "21" }) {
  const taxonomyByCollection = new Map();
  if (values) taxonomyByCollection.set("col-acne", values);
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection,
  };
}

function product(extra = {}) {
  return {
    _id: extra._id || "6adcf9b39dedbaa3dd56914b",
    ibsherId: extra.ibsherId || "ibs-row",
    itemCode: extra.itemCode || "SAFE-1",
    name: { en: "Acne Patch", ar: "لصقات", ku: "پەچە" },
    description: { en: "English description.", ar: extra.description || "وصف عربي للمنتج", ku: "وەسف" },
    price: extra.price === undefined ? 2500 : extra.price,
    discountPrice: 0,
    brand: extra.brand === undefined ? { _id: "brand-cosrx", name: "COSRX" } : extra.brand,
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    createdBy: { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: extra.variants || [
      {
        color: { en: "blue" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? 4 : extra.stock }],
      },
    ],
  };
}

function planOf(doc, rules = [], context = savedEligibility()) {
  return buildLocalPreflightPlan({
    product: doc,
    rules,
    eligibility: context,
    ownerIds: [String(doc._id)],
    mapping: mappingForPreflight({ categoryId: "9", subcategoryId: "21" }),
    protectedVariantSkuKeys: new Set(),
  });
}

function classified(doc, {
  price,
  quantity,
  rules = [],
  context = savedEligibility(),
  ownerRows,
  variantProtected = false,
  giniProductId = "100",
  audits = [],
  hash,
  creates,
} = {}) {
  const current = planOf(doc, rules, context);
  const preserved = hash || giniPayloadHash(current.payloadPreview);
  const confirmedPrice = price === undefined ? current.giniPrice : price;
  const confirmedQuantity = quantity === undefined ? current.quantity : quantity;
  const row = classifyOwnershipCandidate({
    send: {
      _id: `send-${doc._id}`,
      productId: String(doc._id),
      sku: doc.itemCode,
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId,
      payloadHash: preserved,
      createPayloadHash: preserved,
    },
    product: doc,
    creates: creates || [{
      classification: "CREATED",
      productId: String(doc._id),
      sku: doc.itemCode,
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId,
      payloadHash: preserved,
      giniPrice: confirmedPrice,
      quantity: confirmedQuantity,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }],
    audits,
    rules,
    eligibility: context,
    ownerRows: ownerRows || [{ _id: doc._id, itemCode: doc.itemCode }],
    protectedVariantSkuKeys: variantProtected ? new Set([giniSkuKey(doc.itemCode)]) : new Set(),
  });
  return {
    ...row,
    itemCode: doc.itemCode,
    giniProductId,
  };
}

function contextsFor(rows, extra = {}) {
  const contexts = new Map();
  for (const row of rows) {
    contexts.set(`${row.productId}|${row.skuKey}`, {
      owners: [{ id: row.productId }],
      ...extra,
    });
  }
  return contexts;
}

function manual(candidate, productId, sku, extra = {}) {
  return {
    candidate,
    productId,
    skuKey: giniSkuKey(sku),
    itemCode: sku,
    giniProductId: extra.giniProductId || "501",
    duplicateOwnership: extra.duplicateOwnership || "unresolved",
    multiColor: extra.multiColor === true,
    locallyBlocked: extra.locallyBlocked === true,
    blockers: extra.blockers || [],
    missingMapping: extra.missingMapping === true,
    missingProduct: false,
    confirmedPrice: 1000,
    currentPrice: candidate === "local_quantity" ? 1000 : 1250,
    confirmedQuantity: 2,
    currentQuantity: candidate === "local_price" ? 2 : 4,
  };
}

test("indexed itemCode queries stay exact and include the normalized key", () => {
  const values = indexedItemCodeQueries([" NJ---138 ", "NJ---138", "", "1035-BLUE"]);
  assert.equal(values.includes("NJ---138"), true);
  assert.equal(values.includes("nj---138"), true);
  assert.equal(values.includes("1035-BLUE"), true);
  assert.equal(values.includes("1035-blue"), true);
  assert.equal(values.includes(""), false);
  assert.equal(new Set(values).size, values.length);
});

test("a unique price-only row is locally eligible and still pending live verification", () => {
  const doc = product({ itemCode: "SAFE-PRICE", stock: 4, price: 2500 });
  const row = classified(doc, { price: 2000, quantity: 4 });
  assert.equal(row.candidate, "local_price");
  const decision = classifyCandidateEligibility(row, { owners: [{ id: row.productId }] });
  assert.equal(decision.disposition, "locallyEligiblePendingLiveVerification");
  assert.equal(decision.reason, "pending_live_verification");
  assert.equal(decision.change, "priceOnly");
});

test("duplicate, variant, multi-color, inactive, mapping, and missing data stay blocked", () => {
  const price = classified(product({ itemCode: "DUP-1" }), { price: 2000, quantity: 4 });
  assert.equal(classifyCandidateEligibility(price, {
    owners: [{ id: price.productId }, { id: "other-owner" }],
  }).reason, "duplicate_sku");

  const variant = classified(product({ itemCode: "VAR-1" }), { price: 2000, quantity: 4, variantProtected: true });
  assert.equal(variant.blockers.includes("variant_parent_protected"), true);
  assert.equal(classifyCandidateEligibility(variant, { owners: [{ id: variant.productId }] }).reason, "variant_parent_protected");

  const colors = classified(product({
    itemCode: "COLOR-1",
    variants: [
      { color: { en: "blue" }, images: [{ url: "/uploads/products/patch.webp" }], sizes: [{ stockQuantity: 4 }] },
      { color: { en: "red" }, images: [{ url: "/uploads/products/patch-red.webp" }], sizes: [{ stockQuantity: 4 }] },
    ],
  }), { price: 2000, quantity: 4 });
  assert.equal(colors.multiColor, true);
  assert.equal(classifyCandidateEligibility(colors, { owners: [{ id: colors.productId }] }).reason, "multi_color");

  const inactive = classified(product({ itemCode: "OFF-1", isActive: false }), { price: 2000, quantity: 4 });
  assert.equal(inactive.blockers.includes("product_inactive"), true);
  assert.equal(classifyCandidateEligibility(inactive, { owners: [{ id: inactive.productId }] }).reason, "product_inactive");

  const unmapped = classified(product({ itemCode: "MAP-1" }), { price: 2000, quantity: 4, context: savedEligibility(null) });
  assert.equal(classifyCandidateEligibility(unmapped, { owners: [{ id: unmapped.productId }] }).reason, "missing_mapping");

  const nameless = classified(product({ itemCode: "NAME-1", brand: null }), { price: 2000, quantity: 4 });
  assert.equal(classifyCandidateEligibility(nameless, { owners: [{ id: nameless.productId }] }).reason, "missing_required_data");
});

test("an open audit and an unproven owner stay unresolved", () => {
  const doc = product({ itemCode: "OPEN-1" });
  const row = classified(doc, { price: 2000, quantity: 4 });
  assert.equal(classifyCandidateEligibility(row, { owners: [{ id: row.productId }], openWork: true }).disposition, "unresolved");
  assert.equal(classifyCandidateEligibility(row, { owners: [{ id: row.productId }], openWork: true }).reason, "unresolved_audit_or_job");
  assert.equal(classifyCandidateEligibility(row, { owners: [] }).reason, "ownership_unresolved");
  assert.equal(classifyCandidateEligibility(row, {
    owners: [{ id: row.productId }],
    parentOwner: { productId: "other-parent", conflict: false },
  }).reason, "parent_sku_owner_conflict");
});

test("duplicate ownership wins when mapping is also missing", () => {
  const row = manual("local_price", "6ac1f5e7d59261fbdd381681", "BOTH-1", {
    duplicateOwnership: "duplicate",
    missingMapping: true,
    locallyBlocked: true,
    blockers: ["duplicate_brownstore_sku", "missing_mapping"],
  });
  assert.equal(classifyCandidateEligibility(row, { owners: [{ id: row.productId }] }).reason, "duplicate_sku");
});

test("hash-only and NJ---138 stay outside outstanding price and quantity changes", () => {
  const rules = [{ scope: "all", percentage: 25, isActive: true }];
  const doc = product({
    _id: GINI_COMPLETED_PILOT_UPDATE.productId,
    itemCode: GINI_COMPLETED_PILOT_UPDATE.sku,
    price: 8000,
    stock: GINI_COMPLETED_PILOT_UPDATE.quantity,
  });
  const current = planOf(doc, rules);
  assert.equal(current.giniPrice, GINI_COMPLETED_PILOT_UPDATE.plannedPrice);
  assert.equal(current.quantity, GINI_COMPLETED_PILOT_UPDATE.quantity);
  const currentHash = giniPayloadHash(current.payloadPreview);
  const createHash = "create-hash-9500";
  const pilot = classified(doc, {
    rules,
    giniProductId: GINI_COMPLETED_PILOT_UPDATE.giniProductId,
    hash: currentHash,
    creates: [{
      classification: "CREATED",
      productId: GINI_COMPLETED_PILOT_UPDATE.productId,
      sku: GINI_COMPLETED_PILOT_UPDATE.sku,
      skuKey: giniSkuKey(GINI_COMPLETED_PILOT_UPDATE.sku),
      giniProductId: GINI_COMPLETED_PILOT_UPDATE.giniProductId,
      payloadHash: createHash,
      giniPrice: GINI_COMPLETED_PILOT_UPDATE.confirmedPrice,
      quantity: GINI_COMPLETED_PILOT_UPDATE.quantity,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }],
    audits: [{
      requestSent: true,
      status: "updated",
      confirmsPayloadHash: true,
      previousPayloadHash: createHash,
      nextPayloadHash: currentHash,
      giniProductId: GINI_COMPLETED_PILOT_UPDATE.giniProductId,
      skuKey: giniSkuKey(GINI_COMPLETED_PILOT_UPDATE.sku),
      body: { price: GINI_COMPLETED_PILOT_UPDATE.plannedPrice },
      changes: [{ field: "price", old: GINI_COMPLETED_PILOT_UPDATE.confirmedPrice, new: GINI_COMPLETED_PILOT_UPDATE.plannedPrice }],
      createdAt: new Date("2026-12-06T00:00:00.000Z"),
    }],
  });
  assert.equal(pilot.candidate, "unchanged");
  assert.equal(pilot.confirmedPrice, GINI_COMPLETED_PILOT_UPDATE.plannedPrice);
  assert.equal(pilot.currentPrice, GINI_COMPLETED_PILOT_UPDATE.plannedPrice);

  const hashDoc = product({ _id: "6adcf9b39dedbaa3dd56914c", itemCode: "HASH-1", price: 2500, stock: 4 });
  const hashPlan = planOf(hashDoc);
  const oldHash = giniPayloadHash({ ...hashPlan.payloadPreview, description: "وصف سابق" });
  const hashOnly = classified(hashDoc, {
    hash: oldHash,
    creates: [{
      classification: "CREATED",
      productId: String(hashDoc._id),
      sku: hashDoc.itemCode,
      skuKey: giniSkuKey(hashDoc.itemCode),
      giniProductId: "100",
      payloadHash: oldHash,
      giniPrice: hashPlan.giniPrice,
      quantity: hashPlan.quantity,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }],
  });
  assert.equal(hashOnly.candidate, "hash_only");

  const price = classified(product({ _id: "6adcf9b39dedbaa3dd56914d", itemCode: "SAFE-2" }), { price: 2000, quantity: 4 });
  const report = evaluateEligibilityRows([pilot, hashOnly, price], contextsFor([price]));
  assert.equal(report.evaluatedCandidates, 1);
  assert.equal(report.byChange.priceOnly, 1);
  assert.equal(report.separate.hashOnly.total, 1);
  assert.equal(report.separate.hashOnly.automaticUpdateCandidates, false);
  assert.equal(report.separate.hashOnly.excludedFromEligibility, true);
  assert.equal(report.separate.unchanged, 1);
  assert.equal(report.pilot.seen, false);
  assert.equal(report.pilot.outstandingPriceQuantityChange, false);
  assert.equal(report.reviewSamples.some((sample) => sample.sku === GINI_COMPLETED_PILOT_UPDATE.sku), false);
  assert.equal(report.reviewSamples.some((sample) => sample.sku === PILOT.sku), false);
});

test("reason totals do not overlap and an incomplete job read withholds eligibility", () => {
  const eligibleA = manual("local_price", "6ac1f5e7d59261fbdd381671", "A-1");
  const eligibleB = manual("local_price", "6ac1f5e7d59261fbdd381672", "A-2");
  const duplicate = manual("local_quantity", "6ac1f5e7d59261fbdd381674", "DUP-2", { duplicateOwnership: "duplicate" });
  const unmapped = manual("local_price_and_quantity", "6ac1f5e7d59261fbdd381675", "MAP-2", { missingMapping: true, locallyBlocked: true, blockers: ["missing_mapping"] });
  const open = manual("local_price", "6ac1f5e7d59261fbdd381676", "OPEN-2");
  const unknown = manual("local_quantity", "6ac1f5e7d59261fbdd381677", "OWN-2");
  const rows = [eligibleA, eligibleB, duplicate, unmapped, open, unknown];
  const contexts = contextsFor(rows);
  contexts.set(`${open.productId}|${open.skuKey}`, { owners: [{ id: open.productId }], openWork: true });
  contexts.set(`${unknown.productId}|${unknown.skuKey}`, { owners: [] });
  const report = evaluateEligibilityRows(rows, contexts);
  assert.equal(report.evaluatedCandidates, 6);
  assert.equal(report.byChange.priceOnly + report.byChange.quantityOnly + report.byChange.priceAndQuantity, 6);
  assert.equal(report.disposition.locallyEligiblePendingLiveVerification, 2);
  assert.equal(report.disposition.blocked, 2);
  assert.equal(report.disposition.unresolved, 2);
  assert.equal(report.byChangeAndDisposition.locallyEligiblePendingLiveVerification.priceOnly, 2);
  assert.equal(report.byChangeAndDisposition.blocked.quantityOnly, 1);
  assert.equal(report.byChangeAndDisposition.blocked.priceAndQuantity, 1);
  assert.equal(report.blockerReasons.pending_live_verification, 2);
  assert.equal(report.blockerReasons.duplicate_sku, 1);
  assert.equal(report.blockerReasons.missing_mapping, 1);
  assert.equal(report.blockerReasons.unresolved_audit_or_job, 1);
  assert.equal(report.blockerReasons.ownership_unresolved, 1);
  assert.equal(Object.values(report.blockerReasons).reduce((sum, value) => sum + value, 0), 6);
  assert.equal(report.reconciled, true);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.catalogScan, false);

  const held = evaluateEligibilityRows([eligibleA], contextsFor([eligibleA]), { openWorkReadComplete: false });
  assert.equal(held.disposition.locallyEligiblePendingLiveVerification, 0);
  assert.equal(held.disposition.unresolved, 1);
  assert.equal(held.blockerReasons.unresolved_audit_or_job, 1);
  assert.equal(held.reviewSampleCount, 0);
});

test("review samples stay at five low-risk rows and exclude completed or refused pilots", () => {
  const rows = [
    manual("local_quantity", "6ac1f5e7d59261fbdd381661", "QTY-1"),
    manual("local_price", "6ac1f5e7d59261fbdd381666", "PRICE-6"),
    manual("local_price", "6ac1f5e7d59261fbdd381662", "PRICE-2"),
    manual("local_price", "6ac1f5e7d59261fbdd381663", "PRICE-3"),
    manual("local_price", "6ac1f5e7d59261fbdd381664", "PRICE-4"),
    manual("local_price", "6ac1f5e7d59261fbdd381665", "PRICE-5"),
    manual("local_price", "6ac1f5e7d59261fbdd381660", "PRICE-0"),
    manual("local_price", "6ac1f5e7d59261fbdd381650", GINI_COMPLETED_PILOT_UPDATE.sku),
    manual("local_price", "6ac1f5e7d59261fbdd381651", GINI_PILOT_UPDATE.sku),
    manual("local_price", GINI_HISTORICAL_PILOT_UPDATE.productId, GINI_HISTORICAL_PILOT_UPDATE.sku),
    manual("local_price", GINI_BLOCKED_PILOT_UPDATE.productId, GINI_BLOCKED_PILOT_UPDATE.sku),
    manual("local_price_and_quantity", "6ac1f5e7d59261fbdd381667", "BOTH-2"),
  ];
  const report = evaluateEligibilityRows(rows, contextsFor(rows));
  assert.equal(report.reviewSampleCount, 5);
  assert.deepEqual(report.reviewSamples.map((sample) => sample.sku), ["PRICE-0", "PRICE-2", "PRICE-3", "PRICE-4", "PRICE-5"]);
  assert.equal(report.reviewSamples.every((sample) => sample.candidate === "local_price"), true);
  assert.equal(report.reviewSamples.every((sample) => sample.updateAuthorization === false && sample.manualReviewOnly === true), true);
  assert.equal(JSON.stringify(report).includes("payloadHash"), false);
  assert.equal(report.reviewSamples.some((sample) => sample.sku === PILOT.sku), false);
});

test("missing products and missing GINI ids are counted apart from candidates", () => {
  const missingProduct = classifyLocalChangedUpdate({
    send: { productId: "missing", sku: "MISS-1", skuKey: "miss-1", giniProductId: "9", payloadHash: "abc" },
    product: null,
    creates: [],
    audits: [],
    rules: [],
    eligibility: savedEligibility(),
    ownerRows: [],
  });
  const missingId = classified(product({ itemCode: "NO-ID" }), { giniProductId: "" });
  assert.equal(missingId.candidate, "");
  const report = evaluateEligibilityRows([
    { ...missingProduct, itemCode: "MISS-1", giniProductId: "9" },
    missingId,
  ]);
  assert.equal(report.evaluatedCandidates, 0);
  assert.equal(report.separate.missingProducts, 1);
  assert.equal(report.separate.missingGiniProductId, 1);
});

test("the production script stays read-only and refuses execution", () => {
  const source = fs.readFileSync(new URL("./scripts/giniChangedUpdateEligibility.js", import.meta.url), "utf8");
  assert.equal(source.includes("itemCode: { $in: batch }"), true);
  assert.equal(source.includes("skuKey: { $in: batch }"), true);
  assert.equal(source.includes(".cursor("), false);
  assert.equal(source.includes("performGiniRequest"), false);
  assert.equal(source.includes("updateOne"), false);
  assert.equal(source.includes("deleteMany"), false);
  assert.equal(source.includes("bulkWrite"), false);
  assert.equal(parseEligibilityArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseEligibilityArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseEligibilityArgs(["--sku", "OTHER"]).error, "unknown_argument");
  assert.equal(parseEligibilityArgs([]).confirmProduction, false);
});
