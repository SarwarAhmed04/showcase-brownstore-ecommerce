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
  INCREMENTAL_REMOTE_READ_DEPENDENCY,
  previewIncrementalSimpleSku,
  previewStoredIncrementalSku,
} from "./services/giniIncrementalPreview.js";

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

function previewMatched(saved, current, extra = {}) {
  return previewIncrementalSimpleSku({
    remoteReadAuthorized: true,
    plan: shell(current),
    confirmed: confirmedFrom(saved),
    confirmedPayload: saved,
    currentPayload: current,
    found: { exists: true, giniProductId: extra.giniProductId || GINI_ID, sku: current.sku },
    ...extra,
  });
}

function closed(preview) {
  assert.equal(preview.readOnly, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.sentToGini, 0);
  assert.equal(preview.giniRequests, 0);
  assert.deepEqual(preview.writes, []);
  assert.equal(preview.persisted, false);
  assert.equal(preview.productionWritesEnabled, false);
  assert.equal(preview.remoteReadPerformed, false);
  assert.equal(preview.remoteReadDependency, INCREMENTAL_REMOTE_READ_DEPENDENCY);
}

function simplePlan({ itemCode = "SAFE-1", existing = { exists: false }, owners = [PRODUCT_ID] } = {}) {
  return buildGiniPlanFromParts({
    doc: { _id: PRODUCT_ID, itemCode },
    resolved: {
      brand: { name: "COSRX" },
      name: { en: "Acne Patch", ar: "لصقات" },
      description: { ar: "وصف عربي للمنتج" },
      sellingPrice: 2500,
      stock: 4,
      isActive: true,
      outOfStock: false,
      variants: [
        {
          color: { en: "blue" },
          images: [{ url: "/uploads/products/patch.webp" }],
          sizes: [{ size: "one", stockQuantity: 4 }],
        },
      ],
    },
    priced: { price: 2500, storePrice: 2000, rate: 0, priceReview: false, priceReviewReason: "" },
    duplicateProductIds: owners,
    mapping: { blockers: [], category: { id: 9, name: "Care" }, subcategory: { id: 21, name: "Skin" } },
    existing,
  });
}

test("a verified-absent simple product previews as NEW without a payload", () => {
  const plan = simplePlan();
  assert.equal(plan.payloadPreview.is_visible, 1);
  const preview = previewIncrementalSimpleSku({
    remoteReadAuthorized: true,
    plan,
    found: { exists: false, sku: "SAFE-1" },
  });
  closed(preview);
  assert.equal(preview.productId, PRODUCT_ID);
  assert.equal(preview.sku, "SAFE-1");
  assert.equal(preview.classification, "NEW");
  assert.equal(preview.identityStatus, "verified_absent");
  assert.equal(preview.confirmedIdentityPresent, false);
  assert.equal(preview.completeSynchronizationConfirmed, false);
  assert.deepEqual(preview.supportedUpdateFields, []);
  assert.equal(JSON.stringify(preview).includes("payloadPreview"), false);
  assert.equal(plan.payloadPreview.is_visible, 1);
});

test("an Excel-imported SKU is not created again", () => {
  const plan = simplePlan({ existing: { exists: true, giniProductId: "9001" } });
  const preview = previewIncrementalSimpleSku({
    remoteReadAuthorized: true,
    plan,
    found: { exists: true, giniProductId: "9001", sku: "SAFE-1" },
  });
  closed(preview);
  assert.equal(preview.classification, "BLOCKED");
  assert.equal(preview.readinessBlockers.includes("existing_gini_product"), true);
  assert.equal(preview.identityStatus, "missing_confirmed_id");
  assert.equal(preview.confirmedIdentityPresent, false);
  assert.equal(JSON.stringify(preview).includes("9001"), false);
});

test("a missing confirmed Gini id stays missing", () => {
  const preview = previewIncrementalSimpleSku({
    remoteReadAuthorized: true,
    plan: shell(payload(), { existingGiniProductId: "9001" }),
    found: { exists: true, giniProductId: "9001", sku: "SAFE-1" },
  });
  closed(preview);
  assert.equal(preview.classification, "BLOCKED");
  assert.equal(preview.identityStatus, "missing_confirmed_id");
  assert.equal(preview.confirmedIdentityPresent, false);
  assert.equal(preview.completeSynchronizationConfirmed, false);
});

test("an unchanged confirmed product can be fully confirmed", () => {
  const saved = payload();
  const preview = previewMatched(saved, payload());
  closed(preview);
  assert.equal(preview.classification, "UNCHANGED");
  assert.equal(preview.changeType, "");
  assert.deepEqual(preview.changedFields, []);
  assert.equal(preview.identityStatus, "verified");
  assert.equal(preview.confirmedIdentityPresent, true);
  assert.equal(preview.completeSynchronizationConfirmed, true);
  assert.deepEqual(preview.readinessBlockers, []);
  assert.equal(JSON.stringify(preview).includes(GINI_ID), false);
});

test("a price-only change names price and does not confirm full sync", () => {
  const preview = previewMatched(payload(), payload({ price: 3000 }));
  closed(preview);
  assert.equal(preview.classification, "CHANGED");
  assert.equal(preview.changeType, "price");
  assert.deepEqual(preview.changedFields, ["price"]);
  assert.deepEqual(preview.supportedUpdateFields, ["price"]);
  assert.deepEqual(preview.unresolvedFields, []);
  assert.equal(preview.completeSynchronizationConfirmed, false);
  assert.equal(JSON.stringify(preview).includes("3000"), false);
});

test("a quantity-only change names quantity", () => {
  const preview = previewMatched(payload(), payload({ quantity: 2 }));
  closed(preview);
  assert.equal(preview.classification, "CHANGED");
  assert.equal(preview.changeType, "quantity");
  assert.deepEqual(preview.supportedUpdateFields, ["quantity"]);
  assert.equal(preview.completeSynchronizationConfirmed, false);
});

test("simple quantity zero is a quantity change and is not fully synchronized", () => {
  const preview = previewMatched(payload(), payload({ quantity: 0 }));
  closed(preview);
  assert.equal(preview.classification, "CHANGED");
  assert.equal(preview.changeType, "quantity");
  assert.deepEqual(preview.changedFields, ["quantity"]);
  assert.deepEqual(preview.supportedUpdateFields, ["quantity"]);
  assert.equal(preview.completeSynchronizationConfirmed, false);
});

test("price and quantity together stay inside the supported fields", () => {
  const preview = previewMatched(payload(), payload({ price: 2750, quantity: 1 }));
  closed(preview);
  assert.equal(preview.classification, "CHANGED");
  assert.equal(preview.changeType, "price_and_quantity");
  assert.deepEqual(preview.changedFields, ["price", "quantity"]);
  assert.deepEqual(preview.supportedUpdateFields, ["price", "quantity"]);
  assert.equal(preview.completeSynchronizationConfirmed, false);
});

test("image and description changes stay unresolved", () => {
  const preview = previewMatched(payload(), payload({
    description: "وصف مختلف",
    images: [{ url: "https://api.brownstore.net/api/media/uploads/products/other.webp" }],
  }));
  closed(preview);
  assert.equal(preview.classification, "CHANGED");
  assert.equal(preview.changeType, "unsupported");
  assert.deepEqual(preview.changedFields, ["description", "images"]);
  assert.deepEqual(preview.supportedUpdateFields, []);
  assert.deepEqual(preview.unresolvedFields, ["description", "images"]);
  assert.equal(preview.completeSynchronizationConfirmed, false);
  assert.equal(JSON.stringify(preview).includes("other.webp"), false);
  assert.equal(JSON.stringify(preview).includes("وصف مختلف"), false);
});

test("a mismatched remote identity is not adopted", () => {
  const preview = previewMatched(payload(), payload(), { giniProductId: "9999" });
  closed(preview);
  assert.equal(preview.classification, "UNCERTAIN");
  assert.equal(preview.identityStatus, "mismatched");
  assert.equal(preview.confirmedIdentityPresent, true);
  assert.equal(preview.completeSynchronizationConfirmed, false);
  assert.equal(JSON.stringify(preview).includes("9999"), false);
  assert.equal(JSON.stringify(preview).includes(GINI_ID), false);
});

test("an open uncertain write withholds the update", () => {
  const preview = previewMatched(payload(), payload({ price: 3100 }), { openUncertainWrite: true });
  closed(preview);
  assert.equal(preview.classification, "UNCERTAIN");
  assert.equal(preview.readinessBlockers.includes("update_uncertain"), true);
  assert.deepEqual(preview.supportedUpdateFields, []);
  assert.equal(preview.completeSynchronizationConfirmed, false);
  assert.deepEqual(preview.changedFields, ["price"]);
});

test("a duplicate Brown Store SKU is blocked", () => {
  const plan = simplePlan({ owners: [PRODUCT_ID, "64b000000000000000000002"] });
  const preview = previewIncrementalSimpleSku({
    remoteReadAuthorized: true,
    plan,
    found: { exists: false, sku: "SAFE-1" },
  });
  closed(preview);
  assert.equal(preview.classification, "BLOCKED");
  assert.equal(preview.readinessBlockers.includes("duplicate_brownstore_sku"), true);
  assert.notEqual(preview.classification, "NEW");
});

test("a variant product is blocked and not sent", () => {
  const preview = previewIncrementalSimpleSku({
    remoteReadAuthorized: true,
    flow: "variant",
    plan: simplePlan(),
    found: { exists: false, sku: "SAFE-1" },
  });
  closed(preview);
  assert.equal(preview.classification, "BLOCKED");
  assert.equal(preview.readinessBlockers.includes("variant_sync_not_in_scope"), true);
  assert.equal(preview.giniRequests, 0);
});

test("SKU 38104 stays an ownership conflict", () => {
  const plan = simplePlan({
    itemCode: "38104",
    owners: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId],
  });
  const preview = previewIncrementalSimpleSku({
    remoteReadAuthorized: true,
    plan,
    duplicateProductIds: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId],
    found: { exists: true, giniProductId: "900", sku: "38104" },
  });
  closed(preview);
  assert.equal(preview.sku, "38104");
  assert.equal(preview.classification, "BLOCKED");
  assert.equal(preview.identityStatus, "ownership_conflict");
  assert.equal(preview.readinessBlockers.includes("ownership_conflict"), true);
  assert.equal(preview.readinessBlockers.includes("duplicate_parent_sku"), true);
  assert.equal(JSON.stringify(preview).includes("900"), false);
  assert.equal(OWNERSHIP_SAVE_RELEASED, false);
  assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
  assert.equal(OWNERSHIP_INDEX_MIGRATION_RELEASED, false);
  assert.equal(ownershipSaveAuthorization({}).enabled, false);
});

test("production gates stay closed and an unauthorized absence is not NEW", () => {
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
    assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
    assert.equal(giniPilotReplayRefusal(GINI_PILOT_UPDATE), "completed_pilot_replay_refused");

    for (const name of GATE_NAMES) process.env[name] = "true";
    process.env.NODE_ENV = "production";
    const spoofed = previewIncrementalSimpleSku({
      plan: simplePlan(),
      found: { exists: false, sku: "SAFE-1" },
    });
    closed(spoofed);
    assert.notEqual(spoofed.classification, "NEW");
    assert.equal(spoofed.identityStatus, "remote_read_not_authorized");
    assert.equal(spoofed.productionWritesEnabled, false);
    assert.equal(giniUnifiedSyncWritesEnabled(), false);

    const pilot = previewMatched(
      payload({ sku: "TSF01PBEU", price: 303250, quantity: 10 }),
      payload({ sku: "TSF01PBEU", price: 381000, quantity: 10 }),
      { giniProductId: GINI_PILOT_UPDATE.giniProductId }
    );
    assert.equal(pilot.classification, "BLOCKED");
    assert.equal(pilot.readinessBlockers.includes("completed_pilot_replay_refused"), true);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }

  let remoteReads = 0;
  return previewStoredIncrementalSku({ productId: PRODUCT_ID }, {
    loadSource: async () => {
      remoteReads += 1;
      return { plan: simplePlan(), found: { exists: false, sku: "SAFE-1" } };
    },
  }).then((stored) => {
    closed(stored);
    assert.equal(remoteReads, 1);
    assert.notEqual(stored.classification, "NEW");
    assert.equal(stored.remoteReadAuthorized, false);
    assert.equal(stored.giniRequests, 0);
    const previewSource = fs.readFileSync(new URL("./services/giniIncrementalPreview.js", import.meta.url), "utf8");
    const routeSource = fs.readFileSync(new URL("./routes/giniConnection.js", import.meta.url), "utf8");
    const evaluate = fs.readFileSync(new URL("./utils/giniSyncEvaluate.js", import.meta.url), "utf8");
    const syncAll = fs.readFileSync(new URL("./services/giniSyncAll.js", import.meta.url), "utf8");
    assert.equal(previewSource.includes("performGiniRequest"), false);
    assert.equal(previewSource.includes("findExistingGiniProduct"), false);
    assert.equal(previewSource.includes("updateOne"), false);
    assert.equal(previewSource.includes(".create("), false);
    const handler = routeSource.slice(routeSource.indexOf('"/platforms/gini/incremental-preview",'), routeSource.indexOf('"/platforms/gini/sync-one/preview"'));
    assert.equal(handler.includes("previewStoredIncrementalSku"), true);
    assert.equal(handler.includes("found"), false);
    assert.equal(handler.includes("performGiniRequest"), false);
    assert.match(evaluate, /const isVisible = resolved\?\.isActive === false \? 0 : 1/);
    assert.match(syncAll, /pilot_catalog_update_refused/);
    assert.equal(syncAll.includes("previewIncrementalSimpleSku"), false);
  });
});
