import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { applyCommissionRate } from "./utils/commission.js";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { WRITE_GATE_NAMES } from "./utils/giniPriceStockReconcile.js";
import {
  PRICE_STOCK_PREVIEW_TTL_MS,
  previewFromLimitedReconciliation,
  previewGiniPriceStockBatch,
  previewGiniPriceStockChange,
  verifyPriceStockPreview,
} from "./utils/giniPriceStockPreview.js";
import { GINI_PILOT_UPDATE, giniPartialUpdateBody } from "./utils/giniProductUpdateContract.js";
import { GINI_APPROVED_CREATE_PIN, GINI_BLOCKED_CREATE_PILOT } from "./services/giniSkuCreate.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";

const PRODUCT_ID = "64b0000000000000000000aa";
const GINI_ID = "4242";
const NOW = Date.parse("2026-12-18T18:00:00.000Z");

function payload(overrides = {}) {
  return {
    name: "| COSRX | لصقات / Acne Patch",
    description: "وصف عربي للمنتج",
    sku: "SAFE-1",
    price: 2500,
    quantity: 4,
    security_stock: 1,
    category_id: 9,
    subcategory_id: 21,
    is_visible: 1,
    images: [{ url: "https://api.brownstore.net/api/media/uploads/products/patch.webp" }],
    ...overrides,
  };
}

function eligible(current, extra = {}) {
  const saved = extra.saved || payload();
  const productId = extra.productId || PRODUCT_ID;
  const giniProductId = extra.giniProductId || GINI_ID;
  const sku = current.sku || saved.sku;
  return {
    sku,
    productId,
    remoteVerification: "fresh_remote",
    duplicateProductIds: [productId],
    priced: extra.priced,
    confirmed: {
      giniProductId,
      sku: saved.sku,
      productId,
      payloadHash: giniPayloadHash(saved),
      price: saved.price,
      quantity: saved.quantity,
    },
    confirmedPayload: saved,
    currentPayload: current,
    found: {
      exists: true,
      state: "present",
      verified: true,
      verifiedAt: new Date(NOW).toISOString(),
      giniProductId,
      sku,
      price: saved.price,
      quantity: saved.quantity,
      priceKnown: true,
      quantityKnown: true,
    },
    ...extra.rest,
  };
}

function closed(preview) {
  assert.equal(preview.authorizesPut, false);
  assert.equal(preview.authorizesWrite, false);
  assert.equal(preview.authorizesUpdate, false);
  assert.equal(preview.automaticRetry, false);
  assert.equal(preview.authorizesRetry, false);
  assert.equal(preview.persisted, false);
  assert.equal(preview.putsAuthorized, 0);
  assert.equal(preview.latchesAuthorizeWrite, false);
  assert.equal(preview.createPinAuthorizesWrite, false);
  assert.equal(preview.pilotApprovalAuthorizesWrite, false);
  assert.equal(preview.writeGatesChanged, false);
}

test("price, quantity, and combined previews show the partial body and do not authorize a PUT", () => {
  assert.equal(PRICE_STOCK_PREVIEW_TTL_MS, 30 * 60 * 1000);
  const price = previewGiniPriceStockChange(eligible(payload({ price: 4000 }), { priced: { storePrice: 3200, rate: 25, price: 4000, priceReview: false } }), { now: NOW });
  const quantity = previewGiniPriceStockChange(eligible(payload({ quantity: 9 }), { priced: { storePrice: 2000, rate: 25, price: 2500, priceReview: false } }), { now: NOW });
  const combined = previewGiniPriceStockChange(eligible(payload({ price: 4000, quantity: 9 }), { priced: { storePrice: 3200, rate: 25, price: 4000, priceReview: false } }), { now: NOW });
  for (const preview of [price, quantity, combined]) {
    closed(preview);
    assert.equal(preview.updateEligible, true);
    assert.equal(preview.code, "preview_ready");
    assert.equal(Date.parse(preview.expiresAt) - Date.parse(preview.issuedAt), PRICE_STOCK_PREVIEW_TTL_MS);
    const checked = verifyPriceStockPreview(preview, preview, NOW + 60 * 1000);
    assert.equal(checked.ok, true);
    assert.equal(checked.authorizesPut, false);
    assert.equal(checked.updateEligible, true);
  }
  assert.equal(price.classification, "PRICE_DELTA");
  assert.equal(price.values.price.old, 2500);
  assert.equal(price.values.price.proposed, 4000);
  assert.equal(price.values.quantity.old, 4);
  assert.equal(price.values.quantity.proposed, 4);
  assert.equal(price.partialPutBody, "{\"price\":4000}");
  assert.equal(quantity.classification, "QUANTITY_DELTA");
  assert.equal(quantity.values.quantity.proposed, 9);
  assert.equal(quantity.partialPutBody, "{\"quantity\":9}");
  assert.equal(combined.classification, "PRICE_AND_QUANTITY_DELTA");
  assert.equal(combined.partialPutBody, giniPartialUpdateBody([
    { field: "price", old: 2500, new: 4000 },
    { field: "quantity", old: 4, new: 9 },
  ]));
  assert.equal(combined.partialPutBody, "{\"price\":4000,\"quantity\":9}");
  assert.equal(applyCommissionRate(3200, 25), 4000);
});

test("missing, stale, contradictory, and unavailable evidence fail closed", () => {
  const priced = { storePrice: 3200, rate: 25, price: 4000, priceReview: false };
  const current = payload({ price: 4000 });
  const missing = previewGiniPriceStockChange(eligible(current, { priced, rest: { remoteVerification: "not_requested", found: undefined } }), { now: NOW });
  const untagged = eligible(current, { priced });
  untagged.remoteVerification = "not_requested";
  const missingFresh = previewGiniPriceStockChange(untagged, { now: NOW });
  const staleInput = eligible(current, { priced });
  staleInput.found.verifiedAt = new Date(NOW - PRICE_STOCK_PREVIEW_TTL_MS - 1).toISOString();
  const stale = previewGiniPriceStockChange(staleInput, { now: NOW });
  const contradictory = previewGiniPriceStockChange(eligible(current, { priced, rest: { found: { ...eligible(current, { priced }).found, giniProductId: "9999" } } }), { now: NOW });
  const unavailable = previewGiniPriceStockChange(eligible(current, { priced, rest: { unavailableEvidence: ["commission", "audit"] } }), { now: NOW });
  closed(missing);
  closed(missingFresh);
  closed(stale);
  closed(contradictory);
  closed(unavailable);
  assert.equal(missing.updateEligible, false);
  assert.equal(missing.classification, "UNCERTAIN");
  assert.equal(missing.code, "confirmed_send_unverified");
  assert.equal(missingFresh.updateEligible, false);
  assert.equal(missingFresh.classification, "PRICE_DELTA");
  assert.equal(missingFresh.code, "remote_identity_unverified");
  assert.equal(stale.updateEligible, false);
  assert.equal(stale.code, "remote_evidence_stale");
  assert.equal(stale.classification, "PRICE_DELTA");
  assert.equal(contradictory.updateEligible, false);
  assert.equal(unavailable.updateEligible, false);
  assert.equal(unavailable.code, "evidence_unavailable");
  assert.equal(unavailable.classification, "PRICE_DELTA");
});

test("the limited production report produces zero update-eligible items", () => {
  const report = {
    mode: "limited_verify_reconciliation",
    eligibility: "unverified",
    remoteVerification: "not_requested",
    retainedRows: 0,
    productCount: 51134,
    storedLinks: { withGiniProductId: 26265 },
    catalog: { duplicateSkuKeyCount: 1891, productsInDuplicateSkuKeys: 3826 },
    mappings: { giniWithCategoryAndSubcategory: 994 },
    unavailableEvidence: ["commission", "audit", "result", "ownership", "catalogBlock"],
    previews: [{ updateEligible: true, authorizesPut: true }],
  };
  const preview = previewFromLimitedReconciliation(report);
  closed(preview);
  assert.equal(preview.updateEligible, 0);
  assert.equal(preview.previewCount, 0);
  assert.equal(preview.previews.length, 0);
  assert.equal(preview.code, "evidence_unavailable");
  assert.equal(preview.acknowledged.productCount, 51134);
  assert.equal(preview.acknowledged.storedGiniLinks, 26265);
  assert.equal(preview.acknowledged.duplicateSkuKeys, 1891);
  assert.equal(preview.acknowledged.productsInDuplicateSkuKeys, 3826);
  assert.equal(preview.acknowledged.completeGiniMappings, 994);
  assert.equal(previewFromLimitedReconciliation({ productCount: 1 }).updateEligible, 0);
});

test("duplicate ownership, SKU 11819, latches, and completed pilots do not authorize a write", () => {
  const priced = { storePrice: 3200, rate: 25, price: 4000, priceReview: false };
  const duplicate = previewGiniPriceStockChange(eligible(payload({ price: 4000 }), {
    priced,
    rest: { duplicateProductIds: [PRODUCT_ID, "64b0000000000000000000bb"] },
  }), { now: NOW });
  closed(duplicate);
  assert.equal(duplicate.updateEligible, false);
  assert.equal(duplicate.classification, "OWNERSHIP_CONFLICT");

  let remoteReads = 0;
  const found = { get verified() { remoteReads += 1; return true; } };
  const blocked = previewGiniPriceStockChange({
    sku: "11819",
    productId: GINI_BLOCKED_CREATE_PILOT.productId,
    found,
    remoteVerification: "fresh_remote",
  }, { now: NOW });
  closed(blocked);
  assert.equal(blocked.updateEligible, false);
  assert.equal(blocked.code, "create_pilot_refused");
  assert.equal(blocked.classification, "UNCERTAIN");
  assert.equal(remoteReads, 0);

  const saved = payload({
    sku: GINI_APPROVED_CREATE_PIN.sku,
    price: GINI_APPROVED_CREATE_PIN.price,
    quantity: GINI_APPROVED_CREATE_PIN.quantity,
    category_id: GINI_APPROVED_CREATE_PIN.categoryId,
    subcategory_id: GINI_APPROVED_CREATE_PIN.subcategoryId,
    is_visible: GINI_APPROVED_CREATE_PIN.isVisible,
  });
  const latched = previewGiniPriceStockChange(eligible(payload({ sku: "8096", price: 4000 }), {
    saved,
    productId: GINI_APPROVED_CREATE_PIN.productId,
    giniProductId: "8096-remote",
    priced,
    rest: {
      latches: [...SKU_8096_OPERATION_LATCHES],
      approveFromLatches: true,
      approveFromCreatePin: true,
      remoteVerification: "not_requested",
    },
  }), { now: NOW });
  closed(latched);
  assert.equal(latched.updateEligible, false);
  assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);

  const replay = previewGiniPriceStockChange({
    sku: GINI_PILOT_UPDATE.sku,
    productId: GINI_PILOT_UPDATE.productId,
    confirmed: { giniProductId: GINI_PILOT_UPDATE.giniProductId, sku: GINI_PILOT_UPDATE.sku, productId: GINI_PILOT_UPDATE.productId },
    approveFromPilot: true,
  }, { now: NOW });
  closed(replay);
  assert.equal(replay.updateEligible, false);
  assert.equal(replay.classification, "BLOCKED");
  assert.equal(replay.classifierCode, "completed_pilot_replay_refused");
});

test("modified and expired previews are rejected", () => {
  const issued = previewGiniPriceStockChange(eligible(payload({ price: 4000 }), { priced: { storePrice: 3200, rate: 25, price: 4000, priceReview: false } }), { now: NOW });
  const modified = structuredClone(issued);
  modified.bound.values.price.proposed = 4500;
  modified.partialPutBody = "{\"price\":4500}";
  const changed = verifyPriceStockPreview(issued, modified, NOW + 1000);
  assert.equal(changed.ok, false);
  assert.equal(changed.code, "preview_modified");
  assert.equal(changed.authorizesPut, false);
  const expired = verifyPriceStockPreview(issued, issued, NOW + PRICE_STOCK_PREVIEW_TTL_MS);
  assert.equal(expired.ok, false);
  assert.equal(expired.code, "preview_expired");
  assert.equal(expired.authorizesPut, false);
});

test("an enabled write gate and a mutated input are refused or left unchanged", () => {
  assert.equal(WRITE_GATE_NAMES.length, 28);
  const input = eligible(payload({ quantity: 9 }), { priced: { storePrice: 2000, rate: 25, price: 2500, priceReview: false } });
  const before = JSON.stringify(input);
  const preview = previewGiniPriceStockChange(input, { now: NOW });
  assert.equal(JSON.stringify(input), before);
  closed(preview);
  assert.equal(preview.updateEligible, true);
  const gated = previewGiniPriceStockBatch([input], { now: NOW, env: { GINI_UPDATE_WRITES_ENABLED: "true" } });
  closed(gated);
  assert.equal(gated.code, "write_gates_enabled");
  assert.equal(gated.updateEligible, 0);
  assert.equal(gated.previews.length, 0);
  const source = fs.readFileSync(new URL("./utils/giniPriceStockPreview.js", import.meta.url), "utf8");
  for (const token of ["performGini", ".updateOne(", ".insertOne(", "mongoose.connect", "pm2 restart"]) {
    assert.equal(source.includes(token), false, token);
  }
});
