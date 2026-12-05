import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniProductUpdatePath } from "./utils/giniProductUpdateContract.js";
import { createGetOnlyPerform } from "./scripts/giniSingleSkuVerification.js";
import {
  HASH_DIAGNOSTIC_TARGET,
  compareNonPriceFields,
  diagnosePayloadHash,
  parseHashDiagnosticArgs,
  liveIdentityMatches,
  readDiagnosticProduct,
  restorePriceQuantity,
} from "./scripts/giniPayloadHashDiagnostic.js";

const TARGET = HASH_DIAGNOSTIC_TARGET;

function payload(extra = {}) {
  return {
    name: "| COSRX | اسم / Name",
    description: "وصف عربي للمنتج",
    sku: TARGET.sku,
    price: TARGET.confirmedPrice,
    quantity: TARGET.quantity,
    security_stock: 1,
    category_id: 1,
    subcategory_id: 10,
    is_visible: 1,
    images: [{ url: "https://api.brownstore.net/api/media/uploads/products/patch.webp" }],
    ...extra,
  };
}

function originalPayload() {
  return payload({ price: TARGET.restoredPrice, description: "الوصف الأصلي" });
}

function audit(preserved) {
  return {
    requestSent: true,
    confirmsPayloadHash: false,
    nextPayloadHash: "",
    previousPayloadHash: preserved,
    errorCode: "fields_confirmed_hash_kept",
    giniProductId: TARGET.giniProductId,
    body: { price: 2500 },
    changes: [{ field: "price", old: 2250, new: 2500 }],
  };
}

test("a live id or SKU mismatch is not accepted", () => {
  assert.equal(liveIdentityMatches({ state: "found", giniProductId: TARGET.giniProductId, sku: TARGET.sku }), true);
  assert.equal(liveIdentityMatches({ state: "found", giniProductId: "999", sku: TARGET.sku }), false);
  assert.equal(liveIdentityMatches({ state: "found", giniProductId: TARGET.giniProductId, sku: "OTHER-SKU" }), false);
  assert.equal(liveIdentityMatches({ state: "missing", giniProductId: "", sku: "" }), false);
});

test("the diagnostic accepts only this product and refuses a write", () => {
  assert.equal(parseHashDiagnosticArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseHashDiagnosticArgs(["--sku=OTHER-SKU"]).error, "sku_not_allowed");
  assert.equal(parseHashDiagnosticArgs(["--confirm-production"]).confirmProduction, true);
  const source = fs.readFileSync(new URL("./scripts/giniPayloadHashDiagnostic.js", import.meta.url), "utf8");
  assert.equal(source.includes("updateOne"), false);
  assert.equal(source.includes("deleteMany"), false);
  assert.equal(source.includes("performGiniJsonRequest"), false);
  assert.equal(source.includes("startGini"), false);
});

test("a price-only confirmation keeps the old hash when another hashed field differs", () => {
  const saved = originalPayload();
  const preserved = giniPayloadHash(saved);
  const current = payload();
  const restored = restorePriceQuantity(current, TARGET.restoredPrice, TARGET.quantity);
  assert.notEqual(giniPayloadHash(restored), preserved);
  const diagnosis = diagnosePayloadHash({
    send: { productId: TARGET.productId, sku: TARGET.sku, giniProductId: TARGET.giniProductId, payloadHash: preserved },
    creates: [{ classification: "CREATED", payloadHash: preserved, giniPrice: 2250, quantity: 20 }],
    audits: [audit(preserved)],
    currentPayload: current,
    live: {
      state: "found",
      fields: {
        name: current.name,
        description: "  وصف   عربي للمنتج  ",
        security_stock: "1",
        category_id: 1,
        subcategory_id: 10,
        is_visible: true,
        images: ["https://cdn.gini.example/patch.webp"],
      },
    },
  });
  assert.equal(diagnosis.recordsMatch, true);
  assert.equal(diagnosis.confirmsPayloadHash, false);
  assert.equal(diagnosis.nextPayloadHashEmpty, true);
  assert.equal(diagnosis.preservedHashMatchesPrevious, true);
  assert.deepEqual(diagnosis.updateBody, { price: 2500 });
  assert.equal(diagnosis.hashes.restoredMatchesPreserved, false);
  assert.equal(diagnosis.future.classification, "CHANGED");
  assert.equal(diagnosis.future.updateEligible, false);
  assert.equal(diagnosis.future.code, "unsupported_field_change");
  assert.deepEqual(diagnosis.future.changes, []);
  const fields = Object.fromEntries(diagnosis.fields.map((item) => [item.field, item.status]));
  assert.equal(fields.description, "possible_normalization");
  assert.equal(fields.name, "equal");
  assert.equal(fields.security_stock, "possible_normalization");
  assert.equal(fields.is_visible, "possible_normalization");
  assert.equal(fields.images, "possible_remote_copy");
});

test("one product GET is the only GINI call and a second or non-GET call is refused", async () => {
  let calls = 0;
  const perform = async (request) => {
    calls += 1;
    assert.equal(request.method, "GET");
    assert.equal(request.path, giniProductUpdatePath(TARGET.sku));
    return {
      status: 200,
      json: { data: { id: TARGET.giniProductId, sku: TARGET.sku, price: 2500, quantity: 20, name: "Live", description: "Live", security_stock: 1, category_id: 1, subcategory_id: 10, is_visible: 1, images: [{ url: "https://cdn.example/a.webp" }] } },
    };
  };
  const live = await readDiagnosticProduct(TARGET.sku, perform);
  assert.equal(calls, 1);
  assert.equal(live.giniProductId, TARGET.giniProductId);
  assert.deepEqual(live.fields.images, ["https://cdn.example/a.webp"]);
  const guarded = createGetOnlyPerform(perform, TARGET.sku);
  await guarded({ method: "GET", path: giniProductUpdatePath(TARGET.sku) });
  await assert.rejects(() => guarded({ method: "GET", path: giniProductUpdatePath(TARGET.sku) }), (err) => err.code === "gini_read_limit");
  await assert.rejects(() => guarded({ method: "PUT", path: giniProductUpdatePath(TARGET.sku), rawBody: "{\"price\":2500}" }), (err) => err.code === "write_method_refused");
  assert.equal(calls, 2);
});

test("whitespace and a different description stay in separate classes", () => {
  const current = payload();
  const whitespace = compareNonPriceFields(current, { fields: { ...hashedRemote(current), description: "  وصف عربي للمنتج " } });
  const changed = compareNonPriceFields(current, { fields: { ...hashedRemote(current), description: "نص آخر" } });
  assert.equal(whitespace.find((item) => item.field === "description").status, "possible_normalization");
  assert.equal(changed.find((item) => item.field === "description").status, "confirmed_difference");
});

function hashedRemote(current) {
  return {
    name: current.name,
    description: current.description,
    security_stock: current.security_stock,
    category_id: current.category_id,
    subcategory_id: current.subcategory_id,
    is_visible: current.is_visible,
    images: current.images.map((image) => image.url),
  };
}
