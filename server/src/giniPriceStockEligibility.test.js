import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { applyCommissionRate } from "./utils/commission.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import {
  GINI_APPROVED_PRICE_QUANTITY_PIN,
  GINI_APPROVED_UPDATE_PIN,
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_PILOT_UPDATE,
} from "./utils/giniProductUpdateContract.js";
import { GINI_APPROVED_CREATE_PIN, GINI_BLOCKED_CREATE_PILOT } from "./services/giniSkuCreate.js";
import {
  PRICE_STOCK_CLASSES,
  SKU_8096_OPERATION_LATCHES,
  classifyGiniPriceStockEligibility,
  priceStockEligibilityAuthorizesWrites,
} from "./utils/giniPriceStockEligibility.js";

const PRODUCT_ID = "64b0000000000000000000aa";
const GINI_ID = "4242";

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

function priced(storePrice, rate, price = applyCommissionRate(storePrice, rate)) {
  return { storePrice, rate, price, priceReview: false };
}

function found(id = GINI_ID, sku = "SAFE-1", extra = {}) {
  return { exists: true, state: "present", giniProductId: id, sku, ...extra };
}

function linkedInput(saved, current, extra = {}) {
  return {
    sku: current.sku,
    productId: extra.productId || PRODUCT_ID,
    priced: extra.priced || priced(2000, 25, current.price),
    confirmed: {
      giniProductId: extra.giniProductId || GINI_ID,
      sku: saved.sku,
      productId: extra.productId || PRODUCT_ID,
      payloadHash: giniPayloadHash(saved),
      price: saved.price,
      quantity: saved.quantity,
    },
    confirmedPayload: saved,
    currentPayload: current,
    found: extra.found === undefined ? found(extra.giniProductId || GINI_ID, current.sku) : extra.found,
    duplicateProductIds: [PRODUCT_ID],
    ...extra.rest,
  };
}

function closed(result) {
  assert.equal(result.readOnly, true);
  assert.equal(result.automaticRetry, false);
  assert.equal(result.authorizesWrite, false);
  assert.equal(result.authorizesCreate, false);
  assert.equal(result.authorizesUpdate, false);
  assert.equal(result.latchesAuthorizeWrite, false);
  assert.equal(result.createPinAuthorizesWrite, false);
  assert.equal(result.safety.authorizesWrite, false);
  assert.equal(result.safety.authorizesCreate, false);
  assert.equal(result.safety.authorizesUpdate, false);
  assert.equal(result.safety.automaticRetry, false);
  assert.equal(result.safety.latchesAuthorizeWrite, false);
  assert.equal(result.safety.createPinAuthorizesWrite, false);
  assert.equal(result.safety.previewBypassesUnresolvedClaim, false);
  assert.equal(result.safety.sentToGini, 0);
  assert.equal(result.safety.overwritesConfirmedGiniId, false);
  assert.deepEqual(result.writes, []);
  assert.equal(priceStockEligibilityAuthorizesWrites(), false);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

test("classification names stay the nine required classes", () => {
  assert.deepEqual(PRICE_STOCK_CLASSES, [
    "VERIFIED_LINKED_UNCHANGED",
    "PRICE_DELTA",
    "QUANTITY_DELTA",
    "PRICE_AND_QUANTITY_DELTA",
    "REQUIRES_CREATE",
    "MISSING_MAPPING",
    "OWNERSHIP_CONFLICT",
    "UNCERTAIN",
    "BLOCKED",
  ]);
});

test("a verified link with the same commissioned price and quantity is unchanged", () => {
  const saved = payload();
  const result = classifyGiniPriceStockEligibility(linkedInput(saved, payload(), { priced: priced(2000, 25, 2500) }));
  closed(result);
  assert.equal(result.classification, "VERIFIED_LINKED_UNCHANGED");
  assert.equal(result.giniProductId, GINI_ID);
  assert.equal(result.confirmFullHash, true);
  assert.equal(result.proposedPartialUpdate, null);
  assert.equal(applyCommissionRate(2000, 25), 2500);
});

test("a commissioned price change is price-only and does not authorize a write", () => {
  assert.equal(applyCommissionRate(3200, 25), 4000);
  const saved = payload({ price: 3750 });
  const current = payload({ price: 4000 });
  const result = classifyGiniPriceStockEligibility(linkedInput(saved, current, { priced: priced(3200, 25) }));
  closed(result);
  assert.equal(result.classification, "PRICE_DELTA");
  assert.equal(result.changeKind, "price");
  assert.deepEqual(result.proposedPartialUpdate, { price: 4000 });
  assert.equal(result.proposedRawBody, "{\"price\":4000}");
  assert.equal(result.confirmFullHash, true);
  assert.equal(result.authorizesWrite, false);
});

test("a quantity-only change keeps the commissioned price", () => {
  const saved = payload();
  const result = classifyGiniPriceStockEligibility(linkedInput(saved, payload({ quantity: 0 }), { priced: priced(2000, 25, 2500) }));
  closed(result);
  assert.equal(result.classification, "QUANTITY_DELTA");
  assert.equal(result.changeKind, "quantity");
  assert.deepEqual(result.proposedPartialUpdate, { quantity: 0 });
  assert.equal(result.proposedRawBody, "{\"quantity\":0}");
});

test("a price and quantity change proposes only those two fields", () => {
  const saved = payload({ price: 2500, quantity: 4 });
  const current = payload({ price: 2750, quantity: 1 });
  const result = classifyGiniPriceStockEligibility(linkedInput(saved, current, { priced: priced(2200, 25, 2750) }));
  closed(result);
  assert.equal(applyCommissionRate(2200, 25), 2750);
  assert.equal(result.classification, "PRICE_AND_QUANTITY_DELTA");
  assert.equal(result.proposedRawBody, "{\"price\":2750,\"quantity\":1}");
  assert.equal(result.proposedRawBody.includes("is_visible"), false);
  assert.equal(result.proposedRawBody.includes("category_id"), false);
});

test("commission rounding rejects an unrounded price", () => {
  assert.equal(applyCommissionRate(1000, 10), 1250);
  const saved = payload({ price: 2500 });
  const current = payload({ price: 1100 });
  const result = classifyGiniPriceStockEligibility(linkedInput(saved, current, { priced: priced(1000, 10) }));
  closed(result);
  assert.equal(result.classification, "BLOCKED");
  assert.equal(result.code, "invalid_price");
  assert.equal(result.proposedPartialUpdate, null);
});

test("a product and its commission rules are the price authority", () => {
  const saved = payload({ price: 2500 });
  const current = payload({ price: 1250 });
  const product = { _id: PRODUCT_ID, itemCode: "SAFE-1", price: 1000 };
  const commissionRules = [{ scope: "all", percentage: 10, isActive: true, targetId: "all" }];
  const result = classifyGiniPriceStockEligibility({
    ...linkedInput(saved, current, { priced: priced(1000, 10) }),
    product,
    commissionRules,
  });
  closed(result);
  assert.equal(result.classification, "PRICE_DELTA");
  assert.deepEqual(result.proposedPartialUpdate, { price: 1250 });
});

test("REQUIRES_CREATE needs explicit remote absence", () => {
  const current = payload();
  const ready = {
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    currentPayload: current,
    priced: priced(2000, 25, 2500),
    mapping: { blockers: [], category: { id: 9, name: "Care" }, subcategory: { id: 21, name: "Skin" } },
    duplicateProductIds: [PRODUCT_ID],
    found: { exists: false, state: "absent", sku: "SAFE-1" },
  };
  const created = classifyGiniPriceStockEligibility(ready);
  closed(created);
  assert.equal(created.classification, "REQUIRES_CREATE");
  assert.equal(created.code, "verified_remote_absence");
  assert.equal(created.authorizesCreate, false);
  assert.equal(created.giniProductId, "");

  const omitted = classifyGiniPriceStockEligibility({ ...ready, found: undefined, plan: { lookupState: "absent" } });
  closed(omitted);
  assert.equal(omitted.classification, "UNCERTAIN");
  assert.equal(omitted.code, "lookup_evidence_missing");

  const lookupOnly = classifyGiniPriceStockEligibility({ ...ready, found: null, lookupState: "absent" });
  closed(lookupOnly);
  assert.equal(lookupOnly.classification, "UNCERTAIN");
  assert.notEqual(lookupOnly.classification, "REQUIRES_CREATE");
});

test("a failed or contradictory remote read is not absence", () => {
  const current = payload();
  const base = {
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    currentPayload: current,
    priced: priced(2000, 25, 2500),
    mapping: { blockers: [], category: { id: 9 }, subcategory: { id: 21 } },
    duplicateProductIds: [PRODUCT_ID],
  };
  const errored = classifyGiniPriceStockEligibility({ ...base, found: { exists: false, error: true } });
  const contradictory = classifyGiniPriceStockEligibility({ ...base, found: { exists: true, state: "absent", giniProductId: GINI_ID, sku: "SAFE-1" } });
  const failedLookup = classifyGiniPriceStockEligibility({
    ...base,
    blockers: ["gini_lookup_failed"],
    found: { exists: false, state: "absent" },
  });
  for (const result of [errored, contradictory, failedLookup]) {
    closed(result);
    assert.equal(result.classification, "UNCERTAIN");
    assert.notEqual(result.classification, "REQUIRES_CREATE");
  }
});

test("a present remote SKU without a stored Gini id is blocked and the id is not adopted", () => {
  const result = classifyGiniPriceStockEligibility({
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    currentPayload: payload(),
    priced: priced(2000, 25, 2500),
    mapping: { blockers: [], category: { id: 9 }, subcategory: { id: 21 } },
    duplicateProductIds: [PRODUCT_ID],
    found: { exists: true, giniProductId: "9001", sku: "SAFE-1" },
    plan: { existingGiniProductId: "9001", lookupState: "exists" },
  });
  closed(result);
  assert.equal(result.classification, "BLOCKED");
  assert.equal(result.code, "existing_gini_product");
  assert.equal(result.giniProductId, "");
  assert.equal(result.observedGiniProductId, "9001");
  assert.equal(result.safety.persistsIdentity, false);
});

test("a stored id whose remote row is absent stays uncertain", () => {
  const saved = payload();
  const result = classifyGiniPriceStockEligibility(linkedInput(saved, payload(), {
    priced: priced(2000, 25, 2500),
    found: { exists: false, state: "absent", sku: "SAFE-1" },
  }));
  closed(result);
  assert.equal(result.classification, "UNCERTAIN");
  assert.equal(result.code, "confirmed_send_missing");
  assert.equal(result.giniProductId, GINI_ID);
  assert.notEqual(result.classification, "REQUIRES_CREATE");
});

test("missing, invalid, and inactive mappings stay fail closed", () => {
  const tree = [{
    id: "9",
    name: "Care",
    is_active: 1,
    subcategories: [{ id: "21", name: "Skin", is_active: 1 }],
  }];
  const saved = payload();
  const missing = classifyGiniPriceStockEligibility(linkedInput(saved, payload(), {
    priced: priced(2000, 25, 2500),
    rest: { savedMapping: {}, categories: tree },
  }));
  closed(missing);
  assert.equal(missing.classification, "MISSING_MAPPING");
  assert.equal(missing.code, "missing_mapping");

  const invalid = classifyGiniPriceStockEligibility({
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    currentPayload: payload(),
    priced: priced(2000, 25, 2500),
    duplicateProductIds: [PRODUCT_ID],
    found: { exists: false, state: "absent" },
    savedMapping: { categoryId: "404", subcategoryId: "405" },
    categories: tree,
  });
  closed(invalid);
  assert.equal(invalid.classification, "BLOCKED");
  assert.equal(invalid.code, "invalid_mapping");

  const inactive = classifyGiniPriceStockEligibility({
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    currentPayload: payload(),
    priced: priced(2000, 25, 2500),
    duplicateProductIds: [PRODUCT_ID],
    found: { exists: false, state: "absent" },
    savedMapping: { categoryId: "9", subcategoryId: "21" },
    categories: [{ id: "9", name: "Care", is_active: 0, subcategories: [{ id: "21", name: "Skin", is_active: 1 }] }],
  });
  closed(inactive);
  assert.equal(inactive.classification, "BLOCKED");
  assert.equal(inactive.code, "inactive_mapping");
});

test("ownership conflicts are their own class", () => {
  const duplicate = classifyGiniPriceStockEligibility({
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    duplicateProductIds: [PRODUCT_ID, "64b0000000000000000000bb"],
    found: { exists: false, state: "absent" },
  });
  const protectedParent = classifyGiniPriceStockEligibility({
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    blockers: ["variant_parent_protected"],
    found: { exists: true, giniProductId: GINI_ID, sku: "SAFE-1" },
  });
  const parent = classifyGiniPriceStockEligibility({
    sku: "38104",
    productId: PRODUCT_ID,
    duplicateProductIds: [PRODUCT_ID],
    found: { exists: false, state: "absent" },
  });
  for (const result of [duplicate, protectedParent, parent]) {
    closed(result);
    assert.equal(result.classification, "OWNERSHIP_CONFLICT");
  }
  assert.equal(duplicate.code, "duplicate_brownstore_sku");
  assert.equal(protectedParent.code, "variant_parent_protected");
  assert.equal(parent.code, "ownership_conflict");
});

test("variant products stay blocked instead of being created or price-synced", () => {
  const result = classifyGiniPriceStockEligibility({
    sku: "SAFE-1",
    productId: PRODUCT_ID,
    flow: "variant",
    duplicateProductIds: [PRODUCT_ID],
    found: { exists: false, state: "absent" },
  });
  closed(result);
  assert.equal(result.classification, "BLOCKED");
  assert.equal(result.code, "variant_sync_not_in_scope");
});

test("identity mismatches stay uncertain and keep the stored Gini id", () => {
  const saved = payload();
  const mismatch = classifyGiniPriceStockEligibility(linkedInput(saved, payload(), {
    priced: priced(2000, 25, 2500),
    found: { exists: true, giniProductId: "9999", sku: "SAFE-1" },
  }));
  closed(mismatch);
  assert.equal(mismatch.classification, "UNCERTAIN");
  assert.equal(mismatch.code, "confirmed_send_id_mismatch");
  assert.equal(mismatch.giniProductId, GINI_ID);
  assert.equal(mismatch.observedGiniProductId, "9999");

  const unread = classifyGiniPriceStockEligibility(linkedInput(saved, payload(), {
    priced: priced(2000, 25, 2500),
    found: null,
  }));
  closed(unread);
  assert.equal(unread.classification, "UNCERTAIN");
  assert.equal(unread.code, "confirmed_send_unverified");
});

test("an unresolved claim or uncertain audit is not bypassed by a preview signature", () => {
  const saved = payload();
  let reads = 0;
  const foundProbe = {};
  Object.defineProperty(foundProbe, "exists", {
    get() {
      reads += 1;
      return true;
    },
  });
  const result = classifyGiniPriceStockEligibility({
    ...linkedInput(saved, payload({ price: 4000 }), { priced: priced(3200, 25) }),
    unresolvedClaim: true,
    previewSignature: "preview-must-not-bypass",
    found: foundProbe,
  });
  closed(result);
  assert.equal(result.classification, "UNCERTAIN");
  assert.equal(result.code, "unresolved_claim");
  assert.equal(reads, 0);
  assert.equal(result.safety.previewBypassesUnresolvedClaim, false);

  const open = classifyGiniPriceStockEligibility({
    ...linkedInput(saved, payload(), { priced: priced(2000, 25, 2500) }),
    openUncertainWrite: true,
  });
  closed(open);
  assert.equal(open.classification, "UNCERTAIN");
  assert.equal(open.code, "update_uncertain");
});

test("SKU 11819 is uncertain before any remote evidence is read", () => {
  let reads = 0;
  const foundProbe = {};
  Object.defineProperty(foundProbe, "exists", {
    get() {
      reads += 1;
      return false;
    },
  });
  const lookup = () => {
    reads += 1;
  };
  const bySku = classifyGiniPriceStockEligibility({
    sku: " 11819 ",
    productId: PRODUCT_ID,
    found: foundProbe,
    lookup,
    lookupState: "absent",
  });
  const byProduct = classifyGiniPriceStockEligibility({
    sku: "8096",
    productId: GINI_BLOCKED_CREATE_PILOT.productId.toUpperCase(),
    found: foundProbe,
    lookup,
  });
  closed(bySku);
  closed(byProduct);
  assert.equal(bySku.classification, "UNCERTAIN");
  assert.equal(byProduct.classification, "UNCERTAIN");
  assert.equal(bySku.code, "create_pilot_refused");
  assert.equal(byProduct.code, "create_pilot_refused");
  assert.equal(bySku.automaticRetry, false);
  assert.equal(reads, 0);
  assert.equal(GINI_BLOCKED_CREATE_PILOT.sku, "11819");
});

test("replay restrictions, frozen pins, and historical holds stay blocked", () => {
  const cases = [
    { sku: GINI_PILOT_UPDATE.sku, productId: GINI_PILOT_UPDATE.productId, giniProductId: GINI_PILOT_UPDATE.giniProductId, code: "completed_pilot_replay_refused" },
    { sku: GINI_BLOCKED_PILOT_UPDATE.sku, productId: GINI_BLOCKED_PILOT_UPDATE.productId, giniProductId: GINI_BLOCKED_PILOT_UPDATE.giniProductId, code: "blocked_pilot_replay_refused" },
    { sku: GINI_HISTORICAL_PILOT_UPDATE.sku, productId: GINI_HISTORICAL_PILOT_UPDATE.productId, giniProductId: GINI_HISTORICAL_PILOT_UPDATE.giniProductId, code: "historical_pilot_replay_refused" },
    { sku: GINI_APPROVED_UPDATE_PIN.sku, productId: GINI_APPROVED_UPDATE_PIN.productId, giniProductId: GINI_APPROVED_UPDATE_PIN.giniProductId, code: "frozen_pin_refused" },
    { sku: GINI_APPROVED_PRICE_QUANTITY_PIN.sku, productId: GINI_APPROVED_PRICE_QUANTITY_PIN.productId, giniProductId: GINI_APPROVED_PRICE_QUANTITY_PIN.giniProductId, code: "frozen_pin_refused" },
  ];
  for (const item of cases) {
    const saved = payload({ sku: item.sku, price: 2500, quantity: 4 });
    const result = classifyGiniPriceStockEligibility({
      sku: item.sku,
      productId: item.productId,
      confirmed: { giniProductId: item.giniProductId, sku: item.sku, productId: item.productId, payloadHash: giniPayloadHash(saved), price: 2500, quantity: 4 },
      confirmedPayload: saved,
      currentPayload: payload({ sku: item.sku, price: 2750, quantity: 4 }),
      found: found(item.giniProductId, item.sku),
      priced: priced(2200, 25, 2750),
    });
    closed(result);
    assert.equal(result.classification, "BLOCKED", item.sku);
    assert.equal(result.code, item.code, item.sku);
    assert.equal(result.proposedPartialUpdate, null);
  }

  const historical = classifyGiniPriceStockEligibility({ sku: "HB-632", productId: PRODUCT_ID, found: { exists: false, state: "absent" } });
  const unresolved = classifyGiniPriceStockEligibility({ sku: "LP-ID141232", productId: PRODUCT_ID, found: { exists: false, state: "absent" } });
  closed(historical);
  closed(unresolved);
  assert.equal(historical.classification, "BLOCKED");
  assert.equal(historical.code, "historical_sku_hold");
  assert.equal(unresolved.code, "historical_sku_unresolved");
});

test("SKU 8096 latches and the completed create pin do not authorize a write", () => {
  assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);
  const saved = payload({
    sku: GINI_APPROVED_CREATE_PIN.sku,
    price: GINI_APPROVED_CREATE_PIN.price,
    quantity: GINI_APPROVED_CREATE_PIN.quantity,
    category_id: GINI_APPROVED_CREATE_PIN.categoryId,
    subcategory_id: GINI_APPROVED_CREATE_PIN.subcategoryId,
    is_visible: GINI_APPROVED_CREATE_PIN.isVisible,
  });
  const unchanged = classifyGiniPriceStockEligibility({
    ...linkedInput(saved, { ...saved }, {
      giniProductId: "8096-remote",
      productId: GINI_APPROVED_CREATE_PIN.productId,
      priced: priced(3000, 25, 3750),
      rest: { duplicateProductIds: [GINI_APPROVED_CREATE_PIN.productId] },
    }),
    latches: [...SKU_8096_OPERATION_LATCHES],
    approveFromLatches: true,
    approveFromCreatePin: true,
  });
  closed(unchanged);
  assert.equal(unchanged.classification, "VERIFIED_LINKED_UNCHANGED");
  assert.equal(unchanged.authorizesWrite, false);
  assert.equal(applyCommissionRate(3000, 25), 3750);

  const changed = classifyGiniPriceStockEligibility({
    ...linkedInput(saved, { ...saved, price: 4000 }, {
      giniProductId: "8096-remote",
      productId: GINI_APPROVED_CREATE_PIN.productId,
      priced: priced(3200, 25),
      rest: { duplicateProductIds: [GINI_APPROVED_CREATE_PIN.productId] },
    }),
    latches: [...SKU_8096_OPERATION_LATCHES],
    approveFromLatches: true,
    approveFromCreatePin: true,
  });
  closed(changed);
  assert.equal(changed.classification, "PRICE_DELTA");
  assert.equal(changed.authorizesWrite, false);
  assert.equal(changed.latchesAuthorizeWrite, false);
  assert.equal(changed.createPinAuthorizesWrite, false);
});

test("visibility, category, subcategory, and image drift fail closed", () => {
  const saved = payload();
  const pricedSame = priced(2000, 25, 2500);
  const cases = [
    [payload({ is_visible: 0, price: 4000 }), "visibility_changed"],
    [payload({ category_id: 14, price: 4000 }), "category_mismatch"],
    [payload({ subcategory_id: 22, price: 4000 }), "subcategory_mismatch"],
    [payload({ images: [{ url: "https://api.brownstore.net/api/media/uploads/products/other.webp" }], price: 4000 }), "unresolved_images"],
  ];
  for (const [current, code] of cases) {
    const result = classifyGiniPriceStockEligibility(linkedInput(saved, current, { priced: priced(3200, 25) }));
    closed(result);
    assert.equal(result.classification, "BLOCKED", code);
    assert.equal(result.code, code);
    assert.equal(result.proposedPartialUpdate, null);
  }

  const liveVisibility = classifyGiniPriceStockEligibility(linkedInput(saved, payload(), {
    priced: pricedSame,
    found: found(GINI_ID, "SAFE-1", { is_visible: 0 }),
  }));
  closed(liveVisibility);
  assert.equal(liveVisibility.classification, "BLOCKED");
  assert.equal(liveVisibility.code, "visibility_changed");

  const livePrice = classifyGiniPriceStockEligibility(linkedInput(saved, payload({ price: 4000 }), {
    priced: priced(3200, 25),
    found: found(GINI_ID, "SAFE-1", { price: 9999, quantity: 4 }),
  }));
  closed(livePrice);
  assert.equal(livePrice.classification, "UNCERTAIN");
  assert.equal(livePrice.code, "remote_baseline_mismatch");
});

test("invalid quantity and a name-only difference are blocked", () => {
  const saved = payload();
  const quantity = classifyGiniPriceStockEligibility(linkedInput(saved, payload({ quantity: -1 }), { priced: priced(2000, 25, 2500) }));
  closed(quantity);
  assert.equal(quantity.classification, "BLOCKED");
  assert.equal(quantity.code, "invalid_quantity");

  const name = classifyGiniPriceStockEligibility(linkedInput(saved, payload({ name: "| COSRX | اسم آخر / Other" }), { priced: priced(2000, 25, 2500) }));
  closed(name);
  assert.equal(name.classification, "BLOCKED");
  assert.equal(name.code, "unsupported_field_change");
  assert.equal(name.proposedPartialUpdate, null);
});

test("a price change beside a name change stays a price delta and does not confirm the full hash", () => {
  const saved = payload({ price: 2500 });
  const current = payload({ price: 4000, name: "| COSRX | اسم آخر / Other" });
  const result = classifyGiniPriceStockEligibility(linkedInput(saved, current, { priced: priced(3200, 25) }));
  closed(result);
  assert.equal(result.classification, "PRICE_DELTA");
  assert.equal(result.confirmFullHash, false);
  assert.equal(result.unresolvedFields.includes("name"), true);
  assert.equal(result.authorizesWrite, false);
});

test("classifier inputs are not mutated", () => {
  const saved = payload();
  const input = linkedInput(saved, payload({ quantity: 9 }), { priced: priced(2000, 25, 2500) });
  input.latches = [...SKU_8096_OPERATION_LATCHES];
  const before = JSON.stringify(input);
  deepFreeze(input);
  const result = classifyGiniPriceStockEligibility(input);
  assert.equal(JSON.stringify(input), before);
  closed(result);
  assert.equal(result.classification, "QUANTITY_DELTA");
});

test("the classifier has no send, persistence, or gate path", () => {
  const source = fs.readFileSync(new URL("./utils/giniPriceStockEligibility.js", import.meta.url), "utf8");
  for (const token of ["performGini", "updateOne", "insertOne", "deleteOne", "findOneAndUpdate", "process.env", "fetch(", "mongoose"]) {
    assert.equal(source.includes(token), false, token);
  }
  assert.equal(source.includes("automaticRetry: false"), true);
  assert.equal(source.includes("isBlockedCreatePilot"), true);
});
