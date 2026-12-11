import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { classifyOfficialFieldChange, prepareCatalogSimpleUpdate } from "./utils/giniCatalogSync.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { GINI_COMPLETED_TSF01_UPDATE } from "./utils/giniProductUpdateContract.js";

const PRODUCT_ID = "64b000000000000000000010";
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

function planFor(body, extra = {}) {
  return {
    productId: PRODUCT_ID,
    sku: body.sku,
    giniMode: extra.giniMode || "SIMPLE_PRODUCT",
    blockers: extra.blockers || [],
    duplicateProductIds: extra.duplicateProductIds || [PRODUCT_ID],
    payloadPreview: body,
  };
}

function sendFor(saved, id = GINI_ID) {
  return {
    giniProductId: id,
    sku: saved.sku,
    productId: PRODUCT_ID,
    payloadHash: giniPayloadHash(saved),
  };
}

function matched(saved, current, found = { exists: true, giniProductId: GINI_ID, sku: current.sku }, extra = {}) {
  return prepareCatalogSimpleUpdate({
    plan: planFor(current, extra),
    localSend: sendFor(saved, extra.giniProductId || GINI_ID),
    snapshot: { giniPrice: saved.price, quantity: saved.quantity },
    confirmedPayload: saved,
    found,
    openUncertainWrite: extra.openUncertainWrite === true,
    updateInProgress: extra.updateInProgress === true,
    duplicateProductIds: extra.duplicateProductIds,
    inactive: extra.inactive === true,
  });
}

function closed(result) {
  assert.equal(result.readOnly, true);
  assert.equal(result.sendAuthorized, false);
  assert.equal(result.attemptedSend, false);
  assert.equal(result.method, "");
  assert.deepEqual(result.writes, []);
  assert.equal(result.safety.authorizesCatalogUpdate, false);
  assert.equal(result.safety.authorizesUpdate, false);
  assert.equal(result.safety.sentToGini, 0);
  assert.equal(result.identity.overwriteConfirmedId, false);
  assert.equal(result.identity.persistObservedId, false);
  assert.equal(result.identity.retainedGiniProductId, result.identity.confirmedGiniProductId);
}

test("a mocked matching product prepares price, quantity, and combined updates", () => {
  const saved = payload();
  const price = matched(saved, payload({ price: 3000 }));
  closed(price);
  assert.equal(price.classification, "CHANGED");
  assert.equal(price.changeKind, "price");
  assert.deepEqual(price.proposedPartialUpdate, { price: 3000 });
  assert.equal(price.proposedRawBody, '{"price":3000}');
  assert.deepEqual(price.unresolvedFields, []);

  const quantity = matched(saved, payload({ quantity: 0 }));
  closed(quantity);
  assert.equal(quantity.changeKind, "quantity");
  assert.deepEqual(quantity.proposedPartialUpdate, { quantity: 0 });
  assert.equal(quantity.proposedRawBody, '{"quantity":0}');

  const both = matched(saved, payload({ price: 3000, quantity: 0 }));
  closed(both);
  assert.equal(both.changeKind, "price_and_quantity");
  assert.deepEqual(both.proposedPartialUpdate, { price: 3000, quantity: 0 });
  assert.equal(both.proposedRawBody, '{"price":3000,"quantity":0}');
});

test("unsupported catalog changes stay unresolved and do not become a send", () => {
  const saved = payload();
  const image = matched(saved, payload({ images: [{ url: "https://api.brownstore.net/api/media/uploads/products/other.webp" }] }));
  closed(image);
  assert.deepEqual(image.unresolvedFields, ["images"]);
  assert.equal(image.proposedPartialUpdate, null);
  assert.equal(image.proposedRawBody, "");

  const description = matched(saved, payload({ description: "وصف آخر" }));
  assert.deepEqual(description.unresolvedFields, ["description"]);
  assert.equal(description.proposedRawBody, "");

  const category = matched(saved, payload({ category_id: 4 }));
  assert.deepEqual(category.unresolvedFields, ["category"]);

  const visibility = matched(saved, payload({ is_visible: 0 }));
  assert.deepEqual(visibility.unresolvedFields, ["visibility"]);

  const mixed = matched(saved, payload({ price: 3000, description: "وصف آخر" }));
  closed(mixed);
  assert.equal(mixed.changeKind, "price_and_unresolved");
  assert.deepEqual(mixed.proposedPartialUpdate, { price: 3000 });
  assert.deepEqual(mixed.unresolvedFields, ["description"]);
  assert.equal(mixed.fullySynchronized, false);
});

test("identity, duplicates, pilots, variants, and locks withhold the proposal", () => {
  const saved = payload();
  const mismatch = matched(saved, payload({ price: 3000 }), { exists: true, giniProductId: "9999", sku: "SAFE-1" });
  closed(mismatch);
  assert.equal(mismatch.classification, "UNCERTAIN");
  assert.equal(mismatch.code, "confirmed_send_id_mismatch");
  assert.equal(mismatch.proposedPartialUpdate, null);
  assert.equal(mismatch.identity.confirmedGiniProductId, GINI_ID);
  assert.equal(mismatch.identity.retainedGiniProductId, GINI_ID);

  const missing = matched(saved, payload({ price: 3000 }), { exists: false, sku: "SAFE-1" });
  assert.equal(missing.code, "confirmed_send_missing");
  assert.equal(missing.proposedRawBody, "");

  const unreadable = matched(saved, payload({ price: 3000 }), { error: true });
  assert.equal(unreadable.code, "confirmed_send_unverified");
  assert.equal(unreadable.proposedRawBody, "");

  const duplicate = matched(saved, payload({ price: 3000 }), { exists: true, giniProductId: GINI_ID, sku: "SAFE-1" }, {
    duplicateProductIds: [PRODUCT_ID, "64b000000000000000000099"],
  });
  closed(duplicate);
  assert.equal(duplicate.classification, "BLOCKED");
  assert.equal(duplicate.code, "duplicate_brownstore_sku");
  assert.equal(duplicate.proposedRawBody, "");

  const pilotBody = payload({
    sku: GINI_COMPLETED_TSF01_UPDATE.sku,
    price: GINI_COMPLETED_TSF01_UPDATE.confirmedPrice,
    quantity: GINI_COMPLETED_TSF01_UPDATE.quantity,
  });
  const pilot = prepareCatalogSimpleUpdate({
    plan: planFor(payload({ sku: GINI_COMPLETED_TSF01_UPDATE.sku, price: 400000 }), {
      duplicateProductIds: [GINI_COMPLETED_TSF01_UPDATE.productId],
    }),
    localSend: {
      giniProductId: GINI_COMPLETED_TSF01_UPDATE.giniProductId,
      sku: GINI_COMPLETED_TSF01_UPDATE.sku,
      productId: GINI_COMPLETED_TSF01_UPDATE.productId,
      payloadHash: giniPayloadHash(pilotBody),
    },
    snapshot: { giniPrice: pilotBody.price, quantity: pilotBody.quantity },
    confirmedPayload: pilotBody,
    found: { exists: true, giniProductId: GINI_COMPLETED_TSF01_UPDATE.giniProductId, sku: GINI_COMPLETED_TSF01_UPDATE.sku },
  });
  closed(pilot);
  assert.equal(pilot.classification, "BLOCKED");
  assert.equal(pilot.code, "completed_pilot_replay_refused");
  assert.equal(pilot.proposedRawBody, "");

  const variant = matched(saved, payload({ price: 3000 }), { exists: true, giniProductId: GINI_ID, sku: "SAFE-1" }, {
    giniMode: "VARIANT_PARENT",
  });
  assert.equal(variant.code, "variant_sync_not_in_scope");
  assert.equal(variant.proposedRawBody, "");

  const uncertain = matched(saved, payload({ price: 3000 }), { exists: true, giniProductId: GINI_ID, sku: "SAFE-1" }, {
    openUncertainWrite: true,
  });
  assert.equal(uncertain.classification, "UNCERTAIN");
  assert.equal(uncertain.code, "update_uncertain");
  assert.equal(uncertain.proposedPartialUpdate, null);

  const locked = matched(saved, payload({ quantity: 1 }), { exists: true, giniProductId: GINI_ID, sku: "SAFE-1" }, {
    updateInProgress: true,
  });
  assert.equal(locked.code, "update_in_progress");
  assert.equal(locked.proposedRawBody, "");
});

test("catalog classification keeps the refusal and the preparation cannot send", () => {
  const saved = payload();
  const current = payload({ price: 3000, quantity: 0 });
  const row = classifyOfficialFieldChange({
    plan: planFor(current),
    localSend: sendFor(saved),
    snapshot: { giniPrice: saved.price, quantity: saved.quantity },
    confirmedPayload: saved,
  });
  assert.equal(row.classification, "CHANGED");
  assert.equal(row.preparedUpdate.sendAuthorized, false);
  assert.equal(row.preparedUpdate.method, "");
  assert.deepEqual(row.preparedUpdate.proposedPartialUpdate, { price: 3000, quantity: 0 });
  assert.equal(row.preparedUpdate.attemptedSend, false);

  const catalog = fs.readFileSync(new URL("./utils/giniCatalogSync.js", import.meta.url), "utf8");
  const syncAll = fs.readFileSync(new URL("./services/giniSyncAll.js", import.meta.url), "utf8");
  const sender = syncAll.slice(syncAll.indexOf("async function postCatalogUpdate"), syncAll.indexOf("async function rememberSend"));
  assert.equal(catalog.includes("performGiniRequest"), false);
  assert.equal(catalog.includes("performGiniJsonRequest"), false);
  assert.equal(catalog.includes("planIncrementalSimpleSync"), true);
  assert.match(syncAll, /pilot_catalog_update_refused/);
  assert.equal(sender.includes("performGiniRequest"), false);
  assert.equal(sender.includes("performGiniJsonRequest"), false);
  assert.equal(sender.includes("attemptedSend: false"), true);
  assert.equal(sender.includes("sendAuthorized: false"), true);
});
