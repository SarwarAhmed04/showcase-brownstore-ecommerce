import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { buildGiniPlanFromParts, giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniBulkWritesEnabled } from "./services/giniSyncAll.js";
import { giniUpdateWritesEnabled } from "./services/giniProductUpdate.js";
import {
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  giniImageWritesEnabled,
  giniPilotReplayRefusal,
} from "./utils/giniProductUpdateContract.js";
import { giniResyncWritesEnabled } from "./utils/giniResyncContract.js";
import { existingGiniWriteGatesEnabled, giniSkuCreateWritesEnabled, giniSyncOneWritesEnabled } from "./utils/giniSkuCreateGates.js";
import { giniUnifiedSyncWritesEnabled } from "./utils/giniUnifiedSyncPlan.js";
import { giniVariantSyncWritesEnabled } from "./utils/giniVariantCatalog.js";
import { giniVariantStockPatchWritesEnabled } from "./utils/giniVariantStockPatchPlan.js";
import { giniVariantTestWritesEnabled } from "./utils/giniVariantTestContract.js";
import { OWNERSHIP_INDEX_MIGRATION_RELEASED } from "./utils/giniOwnershipIndexPlan.js";
import {
  OWNERSHIP_SAVE_EXCLUDED,
  OWNERSHIP_SAVE_INDEXES_READY,
  OWNERSHIP_SAVE_PILOT,
  OWNERSHIP_SAVE_RELEASED,
  ownershipSaveAuthorization,
} from "./utils/giniVariantOwnershipAudit.js";
import {
  incrementalPlannerAuthorizesWrites,
  planIncrementalSimpleSync,
} from "./utils/giniIncrementalSyncPlan.js";

const PRODUCT_ID = "64b000000000000000000001";
const GINI_ID = "4242";
const GATE_NAMES = Object.freeze([
  "GINI_BULK_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_BULK_WRITES",
  "GINI_UPDATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UPDATE_WRITES",
  "GINI_IMAGE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_IMAGE_WRITES",
  "GINI_RESYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_RESYNC_WRITES",
  "GINI_SKU_CREATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SKU_CREATE",
  "GINI_SYNC_ONE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SYNC_ONE_WRITES",
  "GINI_UNIFIED_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UNIFIED_SYNC",
  "GINI_VARIANT_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_SYNC",
  "GINI_VARIANT_STOCK_PATCH_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_STOCK_PATCH",
  "GINI_VARIANT_TEST_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_TEST",
  "GINI_VARIANT_OWNERSHIP_SAVE_ENABLED",
  "GINI_ALLOW_OWNERSHIP_SAVE",
]);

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

function confirmedFrom(body, id = GINI_ID) {
  return {
    giniProductId: id,
    sku: body.sku,
    productId: PRODUCT_ID,
    payloadHash: giniPayloadHash(body),
    price: body.price,
    quantity: body.quantity,
  };
}

function found(id = GINI_ID, sku = "SAFE-1") {
  return { exists: true, giniProductId: id, sku };
}

function shell(body, extra = {}) {
  return {
    productId: PRODUCT_ID,
    sku: body.sku,
    blockers: extra.blockers || [],
    lookupState: extra.lookupState || "exists",
    existingGiniProductId: extra.existingGiniProductId || "",
    payloadPreview: body,
    duplicateProductIds: extra.duplicateProductIds || [PRODUCT_ID],
  };
}

function matched(saved, current, extra = {}) {
  return planIncrementalSimpleSync({
    plan: shell(current),
    confirmed: confirmedFrom(saved),
    confirmedPayload: saved,
    currentPayload: current,
    found: found(GINI_ID, current.sku),
    ...extra,
  });
}

function closed(result) {
  assert.equal(result.readOnly, true);
  assert.deepEqual(result.writes, []);
  assert.equal(result.safety.productionWritesEnabled, false);
  assert.equal(result.safety.sentToGini, 0);
  assert.equal(result.safety.authorizesCreate, false);
  assert.equal(result.safety.authorizesUpdate, false);
  assert.equal(result.safety.authorizesVariantSend, false);
  assert.equal(result.safety.authorizesOwnershipSave, false);
  assert.equal(result.safety.authorizesPublish, false);
  assert.equal(result.safety.persistsIdentity, false);
  assert.equal(result.safety.persistsOwnership, false);
  assert.equal(result.safety.retriesAutomatically, false);
  assert.equal(result.safety.overwritesConfirmedGiniId, false);
  assert.equal(result.safety.changesLiveCreate, false);
  assert.equal(result.safety.authorizesCatalogUpdate, false);
  assert.equal(result.identity.overwriteConfirmedId, false);
  assert.equal(result.identity.persistObservedId, false);
  assert.equal(result.futureCreate.visibility, "hidden");
  assert.equal(result.futureCreate.appliedToLiveCreate, false);
  assert.equal(result.recovery.automaticRetry, false);
  assert.equal(result.recovery.concurrentSkuUpdateAllowed, false);
}

function simpleDoc(itemCode = "SAFE-1") {
  return { _id: PRODUCT_ID, itemCode };
}

function simpleResolved(stock = 4) {
  return {
    brand: { name: "COSRX" },
    name: { en: "Acne Patch", ar: "لصقات" },
    description: { ar: "وصف عربي للمنتج" },
    sellingPrice: 2500,
    stock,
    isActive: true,
    outOfStock: stock === 0,
    variants: [
      {
        color: { en: "blue" },
        images: [{ url: "/uploads/products/patch.webp" }],
        sizes: [{ size: "one", stockQuantity: stock }],
      },
    ],
  };
}

function simplePlan({ itemCode = "SAFE-1", existing = { exists: false }, owners = [PRODUCT_ID], stock = 4 } = {}) {
  return buildGiniPlanFromParts({
    doc: simpleDoc(itemCode),
    resolved: simpleResolved(stock),
    priced: { price: 2500, storePrice: 2000, rate: 0, priceReview: false, priceReviewReason: "" },
    duplicateProductIds: owners,
    mapping: { blockers: [], category: { id: 9, name: "Care" }, subcategory: { id: 21, name: "Skin" } },
    existing,
  });
}

test("a verified-absent simple product is NEW and live create visibility stays unchanged", () => {
  const plan = simplePlan();
  assert.equal(plan.payloadPreview.is_visible, 1);
  assert.equal(plan.lookupState, "absent");
  assert.deepEqual(plan.blockers, []);
  const result = planIncrementalSimpleSync({ plan, found: { exists: false, sku: "SAFE-1" } });
  closed(result);
  assert.equal(result.classification, "NEW");
  assert.equal(result.fullySynchronized, false);
  assert.equal(result.proposedPartialUpdate, null);
  assert.equal(result.identity.confirmedGiniProductId, "");
  assert.equal(plan.payloadPreview.is_visible, 1);
});

test("a matching confirmed hash is UNCHANGED and fully synchronized", () => {
  const saved = payload();
  const result = matched(saved, payload());
  closed(result);
  assert.equal(result.classification, "UNCHANGED");
  assert.equal(result.fullySynchronized, true);
  assert.equal(result.confirmFullHash, true);
  assert.equal(result.proposedPartialUpdate, null);
  assert.equal(result.identity.retainedGiniProductId, GINI_ID);
});

test("a price-only change proposes price and stays unconfirmed", () => {
  const saved = payload();
  const current = payload({ price: 3000 });
  const result = matched(saved, current);
  closed(result);
  assert.equal(result.classification, "CHANGED");
  assert.equal(result.changeKind, "price");
  assert.deepEqual(result.proposedPartialUpdate, { price: 3000 });
  assert.equal(result.proposedRawBody, "{\"price\":3000}");
  assert.equal(result.unresolved, false);
  assert.equal(result.fullySynchronized, false);
  assert.equal(result.confirmFullHash, true);
});

test("a quantity-only change proposes quantity", () => {
  const saved = payload();
  const result = matched(saved, payload({ quantity: 2 }));
  closed(result);
  assert.equal(result.classification, "CHANGED");
  assert.equal(result.changeKind, "quantity");
  assert.deepEqual(result.proposedPartialUpdate, { quantity: 2 });
  assert.equal(result.proposedRawBody, "{\"quantity\":2}");
  assert.equal(result.fullySynchronized, false);
});

test("a simple product can propose quantity 0", () => {
  const saved = payload();
  const result = matched(saved, payload({ quantity: 0 }));
  closed(result);
  assert.equal(result.classification, "CHANGED");
  assert.equal(result.changeKind, "quantity");
  assert.deepEqual(result.proposedPartialUpdate, { quantity: 0 });
  assert.equal(result.fullySynchronized, false);
  assert.equal(result.safety.authorizesUpdate, false);
});

test("a combined price and quantity change proposes only those fields", () => {
  const saved = payload();
  const result = matched(saved, payload({ price: 2750, quantity: 1 }));
  closed(result);
  assert.equal(result.classification, "CHANGED");
  assert.equal(result.changeKind, "price_and_quantity");
  assert.deepEqual(result.proposedPartialUpdate, { price: 2750, quantity: 1 });
  assert.equal(result.proposedRawBody, "{\"price\":2750,\"quantity\":1}");
  assert.equal(result.proposedRawBody.includes("description"), false);
  assert.equal(result.fullySynchronized, false);
});

test("unsupported field changes stay unresolved and propose nothing", () => {
  const saved = payload();
  const current = payload({
    description: "وصف مختلف",
    category_id: 14,
    is_visible: 0,
    images: [{ url: "https://api.brownstore.net/api/media/uploads/products/other.webp" }],
  });
  const result = matched(saved, current);
  closed(result);
  assert.equal(result.classification, "CHANGED");
  assert.equal(result.changeKind, "unsupported");
  assert.equal(result.proposedPartialUpdate, null);
  assert.equal(result.proposedRawBody, "");
  assert.equal(result.unresolved, true);
  assert.equal(result.fullySynchronized, false);
  assert.deepEqual(result.unresolvedFields, ["description", "category", "visibility", "images"]);
});

test("a price change beside an unsupported field keeps the partial body and the old confirmation", () => {
  const saved = payload();
  const result = matched(saved, payload({ price: 3200, description: "وصف مختلف" }));
  closed(result);
  assert.equal(result.classification, "CHANGED");
  assert.equal(result.changeKind, "price_and_unresolved");
  assert.deepEqual(result.proposedPartialUpdate, { price: 3200 });
  assert.deepEqual(result.unresolvedFields, ["description"]);
  assert.equal(result.confirmFullHash, false);
  assert.equal(result.fullySynchronized, false);
  assert.equal(result.syncConfirmation, "partial");
});

test("a second Brown Store owner blocks creation", () => {
  const plan = simplePlan({ owners: [PRODUCT_ID, "64b000000000000000000002"] });
  const result = planIncrementalSimpleSync({ plan, found: { exists: false, sku: "SAFE-1" } });
  closed(result);
  assert.equal(result.classification, "BLOCKED");
  assert.equal(result.code, "duplicate_brownstore_sku");
  assert.equal(plan.blockers.includes("duplicate_brownstore_sku"), true);
});

test("an exact remote SKU without a confirmed id is kept as an existing product", () => {
  const plan = simplePlan({ existing: { exists: true, giniProductId: "9001" } });
  const result = planIncrementalSimpleSync({
    plan,
    found: { exists: true, giniProductId: "9001", sku: "SAFE-1" },
  });
  closed(result);
  assert.equal(result.classification, "BLOCKED");
  assert.equal(result.code, "existing_gini_product");
  assert.equal(result.identity.confirmedGiniProductId, "");
  assert.equal(result.identity.observedRemoteId, "9001");
  assert.equal(result.identity.retainedGiniProductId, "");
  assert.equal(result.identity.persistObservedId, false);
});

test("a confirmed Gini id is kept when the remote response is uncertain or disagrees", () => {
  const saved = payload();
  const uncertain = matched(saved, payload(), { found: { error: true } });
  closed(uncertain);
  assert.equal(uncertain.classification, "UNCERTAIN");
  assert.equal(uncertain.code, "confirmed_send_unverified");
  assert.equal(uncertain.identity.retainedGiniProductId, GINI_ID);
  assert.equal(uncertain.proposedPartialUpdate, null);

  const mismatch = matched(saved, payload(), { found: { exists: true, giniProductId: "9999", sku: "SAFE-1" } });
  closed(mismatch);
  assert.equal(mismatch.classification, "UNCERTAIN");
  assert.equal(mismatch.code, "confirmed_send_id_mismatch");
  assert.equal(mismatch.identity.retainedGiniProductId, GINI_ID);
  assert.equal(mismatch.identity.observedRemoteId, "9999");
  assert.equal(mismatch.identity.overwriteConfirmedId, false);
});

test("an open or in-progress write withholds the proposal and does not retry", () => {
  const saved = payload();
  const current = payload({ price: 3100 });
  const uncertain = matched(saved, current, { openUncertainWrite: true });
  closed(uncertain);
  assert.equal(uncertain.classification, "UNCERTAIN");
  assert.equal(uncertain.code, "update_uncertain");
  assert.equal(uncertain.proposedPartialUpdate, null);
  assert.equal(uncertain.fullySynchronized, false);
  assert.deepEqual(uncertain.detectedChanges, [{ field: "price", old: 2500, new: 3100 }]);
  assert.equal(uncertain.recovery.automaticRetry, false);

  const busy = matched(saved, current, { updateInProgress: true });
  closed(busy);
  assert.equal(busy.classification, "UNCERTAIN");
  assert.equal(busy.code, "update_in_progress");
  assert.equal(busy.proposedPartialUpdate, null);
  assert.equal(busy.recovery.concurrentSkuUpdateAllowed, false);
});

test("completed pilots and the active allowlist entry stay refused", () => {
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_UPDATE.sku, "TSF01PBEU");
  assert.equal(giniPilotReplayRefusal(GINI_PILOT_UPDATE), "completed_pilot_replay_refused");
  const saved = payload({ sku: "TSF01PBEU", price: 303250, quantity: 10 });
  const result = planIncrementalSimpleSync({
    plan: shell(payload({ sku: "TSF01PBEU", price: 381000, quantity: 10 }), { sku: "TSF01PBEU" }),
    confirmed: {
      ...confirmedFrom(saved, GINI_PILOT_UPDATE.giniProductId),
      sku: "TSF01PBEU",
      productId: GINI_PILOT_UPDATE.productId,
    },
    confirmedPayload: saved,
    currentPayload: payload({ sku: "TSF01PBEU", price: 381000, quantity: 10 }),
    found: found(GINI_PILOT_UPDATE.giniProductId, "TSF01PBEU"),
  });
  closed(result);
  assert.equal(result.classification, "BLOCKED");
  assert.equal(result.code, "completed_pilot_replay_refused");
  assert.equal(result.proposedPartialUpdate, null);
});

test("SKU 38104 stays blocked and ownership save stays closed", () => {
  const plan = simplePlan({ itemCode: "38104", owners: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId] });
  const result = planIncrementalSimpleSync({
    plan,
    duplicateProductIds: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId],
    found: { exists: true, giniProductId: "900", sku: "38104" },
  });
  closed(result);
  assert.equal(result.classification, "BLOCKED");
  assert.equal(result.code, "ownership_conflict");
  assert.equal(result.reasons.includes("duplicate_parent_sku"), true);
  assert.equal(result.identity.persistObservedId, false);
  assert.equal(OWNERSHIP_SAVE_RELEASED, false);
  assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
  assert.equal(OWNERSHIP_INDEX_MIGRATION_RELEASED, false);
  assert.equal(ownershipSaveAuthorization({}).enabled, false);

  const variant = planIncrementalSimpleSync({
    plan: simplePlan(),
    flow: "variant",
    found: { exists: false, sku: "SAFE-1" },
  });
  closed(variant);
  assert.equal(variant.classification, "BLOCKED");
  assert.equal(variant.code, "variant_sync_not_in_scope");
});

test("production write gates stay closed and the planner cannot authorize them", () => {
  const previous = new Map(GATE_NAMES.map((name) => [name, process.env[name]]));
  const previousNodeEnv = process.env.NODE_ENV;
  try {
    for (const name of GATE_NAMES) delete process.env[name];
    assert.equal(giniBulkWritesEnabled(), false);
    assert.equal(giniUpdateWritesEnabled(), false);
    assert.equal(giniImageWritesEnabled(), false);
    assert.equal(giniResyncWritesEnabled(), false);
    assert.equal(giniSkuCreateWritesEnabled(), false);
    assert.equal(giniSyncOneWritesEnabled(), false);
    assert.equal(existingGiniWriteGatesEnabled(), false);
    assert.equal(giniUnifiedSyncWritesEnabled(), false);
    assert.equal(giniVariantSyncWritesEnabled(), false);
    assert.equal(giniVariantStockPatchWritesEnabled(), false);
    assert.equal(giniVariantTestWritesEnabled(), false);
    assert.equal(ownershipSaveAuthorization().enabled, false);

    for (const name of GATE_NAMES) process.env[name] = "true";
    process.env.NODE_ENV = "production";
    const opened = matched(payload(), payload({ price: 3300 }));
    closed(opened);
    assert.equal(incrementalPlannerAuthorizesWrites(), false);
    assert.equal(giniUnifiedSyncWritesEnabled(), false);
    assert.equal(opened.safety.productionWritesEnabled, false);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }

  const planner = fs.readFileSync(new URL("./utils/giniIncrementalSyncPlan.js", import.meta.url), "utf8");
  const evaluate = fs.readFileSync(new URL("./utils/giniSyncEvaluate.js", import.meta.url), "utf8");
  const syncAll = fs.readFileSync(new URL("./services/giniSyncAll.js", import.meta.url), "utf8");
  const update = fs.readFileSync(new URL("./services/giniProductUpdate.js", import.meta.url), "utf8");
  assert.equal(planner.includes("performGiniRequest"), false);
  assert.equal(planner.includes("updateOne"), false);
  assert.equal(planner.includes("planIncrementalSimpleSync"), true);
  assert.match(evaluate, /const isVisible = resolved\?\.isActive === false \? 0 : 1/);
  assert.match(syncAll, /pilot_catalog_update_refused/);
  assert.equal(syncAll.includes("planIncrementalSimpleSync"), false);
  assert.match(update, /let pilotLock = true/);
  assert.equal(update.includes("planIncrementalSimpleSync"), false);
});
