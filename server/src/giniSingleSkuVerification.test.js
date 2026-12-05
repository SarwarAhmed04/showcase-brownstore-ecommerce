import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { isGiniHistoricalHoldSku } from "./utils/giniHistoricalHold.js";
import { giniProductUpdatePath } from "./utils/giniProductUpdateContract.js";
import {
  PRODUCT_READ_PROJECTION,
  SINGLE_SKU_TARGET,
  assessSingleSkuVerification,
  createGetOnlyPerform,
  parseSingleSkuArgs,
  readSingleGiniProduct,
  recomputedGiniPrice,
} from "./scripts/giniSingleSkuVerification.js";

const SCRIPT_PATH = new URL("./scripts/giniSingleSkuVerification.js", import.meta.url);
const TARGET = SINGLE_SKU_TARGET;

function product() {
  return {
    _id: TARGET.productId,
    itemCode: TARGET.sku,
    isActive: true,
    sellingPrice: 2500,
    variants: [{ sku: TARGET.sku, price: 2500, sizes: [{ stock: 20 }] }],
  };
}

function evidence(extra = {}) {
  return {
    previewItem: {
      productId: TARGET.productId,
      sku: TARGET.sku,
      skuKey: "1035-blue",
      flow: "simple",
      group: "regular",
      counted: true,
      action: "UPDATE",
      giniProductId: TARGET.giniProductId,
      price: TARGET.plannedPrice,
      quantity: TARGET.quantity,
      children: [],
    },
    sends: [{
      productId: TARGET.productId,
      sku: TARGET.sku,
      skuKey: "1035-blue",
      giniProductId: TARGET.giniProductId,
      payloadHash: "hash-should-not-print",
    }],
    owners: [TARGET.productId],
    variantProtected: false,
    pendingImage: false,
    confirmed: { price: TARGET.confirmedPrice, quantity: TARGET.quantity },
    product: product(),
    live: {
      state: "found",
      status: 200,
      giniProductId: TARGET.giniProductId,
      sku: TARGET.sku,
      price: TARGET.confirmedPrice,
      quantity: TARGET.quantity,
      priceKnown: true,
      quantityKnown: true,
    },
    recomputed: { price: TARGET.plannedPrice, quantity: TARGET.quantity, simple: true, inactive: false },
    activeCreate: false,
    freshChangedPreview: { fresh: false },
    ...extra,
  };
}

test("argument parsing accepts only this SKU and refuses execution", () => {
  assert.equal(parseSingleSkuArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseSingleSkuArgs(["--sku=OTHER"]).error, "sku_not_allowed");
  assert.equal(parseSingleSkuArgs(["--job-id=aaaaaaaaaaaaaaaaaaaaaaaa"]).error, "job_not_allowed");
  assert.equal(parseSingleSkuArgs(["--confirm-production", `--sku=${TARGET.sku}`]).confirmProduction, true);
  assert.equal(isGiniHistoricalHoldSku(TARGET.sku), false);
});

test("the verification source performs one GET and has no writes or preview starts", () => {
  const source = fs.readFileSync(SCRIPT_PATH, "utf8");
  for (const token of [
    ".updateOne(",
    ".updateMany(",
    ".insertOne(",
    ".deleteOne(",
    ".deleteMany(",
    ".bulkWrite(",
    "startGini",
    "findExistingGiniProduct",
    "fetchGiniCategoryTree",
    "method: \"PUT\"",
    "method: \"POST\"",
    "method: \"PATCH\"",
    "method: \"DELETE\"",
    "process.env.GINI_",
  ]) {
    assert.equal(source.includes(token), false, token);
  }
});

test("a matching price-only product can qualify, and the report does not print the payload hash", () => {
  const report = assessSingleSkuVerification(evidence());
  assert.equal(report.ok, true);
  assert.equal(report.refused, false);
  assert.equal(report.giniReadAllowed, true);
  assert.equal(report.identityReady, true);
  assert.deepEqual(report.requirements, {
    productId: true,
    uniqueOwnership: true,
    regularSimpleUpdate: true,
    confirmedSend: true,
    giniIdentity: true,
  });
  assert.equal(report.canQualifyForFreshChangedPreview, true);
  assert.equal(report.changedPreviewReady, false);
  assert.equal(report.sendAuthorized, false);
  assert.equal(report.putSent, false);
  assert.equal(report.change, "price_only");
  assert.deepEqual(report.expectedChange, { field: "price", old: 2250, new: 2500 });
  assert.equal(report.held, false);
  assert.equal(report.duplicated, false);
  assert.equal(report.variantProtected, false);
  assert.equal(JSON.stringify(report).includes("hash-should-not-print"), false);
  assert.equal(report.remainingRequirements.length >= 8, true);
});

test("hold, duplicate ownership, and variant protection block qualification", () => {
  const duplicated = assessSingleSkuVerification(evidence({ owners: [TARGET.productId, "other-product"] }));
  assert.equal(duplicated.blockers.includes("duplicate_owner"), true);
  assert.equal(duplicated.canQualifyForFreshChangedPreview, false);
  const protectedRow = assessSingleSkuVerification(evidence({ variantProtected: true }));
  assert.equal(protectedRow.blockers.includes("variant_parent_protected"), true);
  const conflict = assessSingleSkuVerification(evidence({
    sends: [
      { productId: TARGET.productId, sku: TARGET.sku, giniProductId: TARGET.giniProductId, payloadHash: "a" },
      { productId: "other", sku: TARGET.sku, giniProductId: "999", payloadHash: "b" },
    ],
  }));
  assert.equal(conflict.blockers.includes("send_identity_conflict"), true);
  const otherOwner = assessSingleSkuVerification(evidence({ owners: ["other-product"] }));
  assert.equal(otherOwner.blockers.includes("owner_product_mismatch"), true);
  assert.equal(otherOwner.ownership.matchesTarget, false);
  assert.equal(otherOwner.giniReadAllowed, false);
  assert.equal(otherOwner.identityReady, false);
  assert.equal(otherOwner.ok, false);
  assert.equal(otherOwner.refused, true);
  const missingProduct = assessSingleSkuVerification(evidence({ product: null, owners: [] }));
  assert.equal(missingProduct.reason, "product_not_found");
  assert.equal(missingProduct.giniReadAllowed, false);
  assert.equal(missingProduct.requirements.productId, false);
  assert.equal(missingProduct.requirements.uniqueOwnership, false);
  assert.equal(missingProduct.requirements.giniIdentity, false);
  assert.equal(missingProduct.refused, true);
});

test("a live id, price, or quantity mismatch blocks the price update", () => {
  const drifted = assessSingleSkuVerification(evidence({
    live: { state: "found", giniProductId: "111", sku: TARGET.sku, price: 2250, quantity: 20, priceKnown: true, quantityKnown: true },
  }));
  assert.equal(drifted.ok, false);
  assert.equal(drifted.refused, true);
  assert.equal(drifted.requirements.giniIdentity, false);
  assert.equal(drifted.blockers.includes("live_id_mismatch"), true);
  const price = assessSingleSkuVerification(evidence({
    live: { state: "found", giniProductId: TARGET.giniProductId, sku: TARGET.sku, price: 2500, quantity: 20, priceKnown: true, quantityKnown: true },
  }));
  assert.equal(price.blockers.includes("live_price_differs_from_confirmed"), true);
  const quantity = assessSingleSkuVerification(evidence({
    live: { state: "found", giniProductId: TARGET.giniProductId, sku: TARGET.sku, price: 2250, quantity: 0, priceKnown: true, quantityKnown: true },
  }));
  assert.equal(quantity.blockers.includes("live_quantity_differs"), true);
});

test("unchanged local fields and a non-regular preview row do not qualify", () => {
  const unchanged = assessSingleSkuVerification(evidence({
    previewItem: { ...evidence().previewItem, price: 2250 },
    recomputed: { price: 2250, quantity: 20, simple: true, inactive: false },
  }));
  assert.equal(unchanged.blockers.includes("local_fields_unchanged"), true);
  const grouped = assessSingleSkuVerification(evidence({
    previewItem: { ...evidence().previewItem, group: "variants", flow: "variant" },
  }));
  assert.equal(grouped.requirements.regularSimpleUpdate, false);
  assert.equal(grouped.ok, false);
  assert.equal(grouped.blockers.includes("preview_not_regular_update"), true);
  const noSend = assessSingleSkuVerification(evidence({ sends: [], confirmed: null }));
  assert.equal(noSend.requirements.confirmedSend, false);
  assert.equal(noSend.blockers.includes("no_confirmed_send"), true);
  assert.equal(noSend.refused, true);
});

test("a missing regular price stays unresolved and a different recomputed price still mismatches", () => {
  assert.equal(PRODUCT_READ_PROJECTION.price, 1);
  assert.equal(PRODUCT_READ_PROJECTION.overrides, 1);
  assert.equal(PRODUCT_READ_PROJECTION.ibsherDiscountPrice, 1);
  assert.equal(PRODUCT_READ_PROJECTION.createdBy, 1);
  assert.equal(Object.hasOwn(PRODUCT_READ_PROJECTION, "sellingPrice"), false);
  const stored = {
    _id: TARGET.productId,
    itemCode: TARGET.sku,
    price: 2500,
    discountPrice: 1800,
    variants: [{ sku: TARGET.sku, price: 2500, sizes: [{ stockQuantity: 20 }] }],
  };
  assert.equal(recomputedGiniPrice(stored, []), 2500);
  const omittedRegularPrice = { ...stored, sellingPrice: 2500 };
  delete omittedRegularPrice.price;
  assert.equal(recomputedGiniPrice(omittedRegularPrice, []), null);
  const overridden = { ...stored, price: 3000, overrides: { price: 2500 } };
  assert.equal(recomputedGiniPrice(overridden, []), 2500);
  const commissioned = recomputedGiniPrice(
    { ...stored, price: 2000, category: { _id: "cat-1" } },
    [{ partner: "gini", isActive: true, scope: "category", targetId: "cat-1", percentage: 25 }]
  );
  assert.equal(commissioned, 2500);
  const unavailable = assessSingleSkuVerification(evidence({
    recomputed: { price: null, quantity: 20, simple: true, inactive: false },
  }));
  assert.equal(unavailable.blockers.includes("recomputed_price_unavailable"), true);
  assert.equal(unavailable.blockers.includes("recomputed_price_mismatch"), false);
  assert.equal(unavailable.ok, false);
  const zero = assessSingleSkuVerification(evidence({
    recomputed: { price: 0, quantity: 20, simple: true, inactive: false },
  }));
  assert.equal(zero.blockers.includes("recomputed_price_mismatch"), true);
  assert.equal(zero.ok, false);
});

test("the GINI reader allows one exact GET and refuses another method or path", async () => {
  const calls = [];
  const perform = async (request) => {
    calls.push(request);
    return { status: 200, json: { data: { id: 602394, sku: "1035-BLUE", price: 2250, quantity: 20, secret: "do-not-copy" } } };
  };
  const live = await readSingleGiniProduct(TARGET.sku, perform);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].path, giniProductUpdatePath(TARGET.sku));
  assert.equal(live.giniProductId, "602394");
  assert.equal(live.price, 2250);
  assert.equal(JSON.stringify(live).includes("do-not-copy"), false);
  const guarded = createGetOnlyPerform(perform, TARGET.sku);
  await assert.rejects(guarded({ method: "PUT", path: giniProductUpdatePath(TARGET.sku) }), /write_method_refused/);
  await assert.rejects(guarded({ method: "GET", path: "/api/v2.0/third-party/products", query: "?search=1035-BLUE" }), /path_refused/);
});
