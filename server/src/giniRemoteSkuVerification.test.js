import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { buildGiniPlanFromParts, giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { GINI_PRODUCTS_PATH } from "./utils/giniSyncOnePlan.js";
import { performGiniRequest } from "./services/giniConnection.js";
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
  disarmOneTimeSkuReadGrant,
  issueOneTimeSkuReadGrant,
  ONE_TIME_SKU_READ_TTL_MS,
  oneTimeSkuReadGrantStatus,
} from "./services/giniOneTimeSkuReadGrant.js";
import {
  REMOTE_SKU_VERIFY_RELEASED,
  readOnlyGiniPerform,
  runOperatorApprovedSkuRead,
  verifyIncrementalSkuRequest,
  verifyOneSimpleSku,
} from "./services/giniRemoteSkuVerification.js";

const PRODUCT_ID = "64b000000000000000000001";
const GINI_ID = "4242";
const OPERATOR = { role: "admin", operatorId: "operator-1", productId: PRODUCT_ID };
const KEYS = Object.freeze([
  "sku",
  "classification",
  "identityStatus",
  "changedFields",
  "supportedUpdateFields",
  "unresolvedChanges",
  "readinessBlockers",
  "fullySynchronized",
]);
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

function simplePlan({ itemCode = "SAFE-1", owners = [PRODUCT_ID], productId = PRODUCT_ID } = {}) {
  return buildGiniPlanFromParts({
    doc: { _id: productId, itemCode },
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
    existing: null,
  });
}

function sourceFor(plan, extra = {}) {
  const saved = extra.saved || payload({ sku: plan.sku });
  return {
    plan,
    confirmed: extra.confirmed === undefined ? confirmedFrom(saved) : extra.confirmed,
    confirmedPayload: extra.confirmedPayload === undefined ? saved : extra.confirmedPayload,
    currentPayload: extra.current || saved,
    openUncertainWrite: extra.openUncertainWrite === true,
    flow: extra.flow,
    duplicateProductIds: extra.duplicateProductIds,
  };
}

function live(id, sku = "SAFE-1") {
  return { status: 200, json: { data: { id, sku, price: 1, quantity: 1 } } };
}

function callsOf(impl) {
  const calls = [];
  const writes = [];
  const perform = async (request) => {
    const method = String(request?.method || "").toUpperCase();
    if (method !== "GET") writes.push(method);
    calls.push(request);
    return impl(request, calls);
  };
  return { calls, writes, perform };
}

function assertPublic(view) {
  assert.deepEqual(Object.keys(view), [...KEYS]);
  assert.equal(view.fullySynchronized === true || view.fullySynchronized === false, true);
}

async function verify(source, perform, extra = {}) {
  return verifyOneSimpleSku({
    ...OPERATOR,
    sku: source.plan.sku,
    productId: source.plan.productId,
    ...extra,
  }, { authorizeMock: true, perform, source });
}

test("an exact saved SKU matches and can be fully synchronized", async () => {
  const source = sourceFor(simplePlan());
  const { calls, writes, perform } = callsOf(() => live(GINI_ID));
  const view = await verify(source, perform);
  assertPublic(view);
  assert.equal(view.sku, "SAFE-1");
  assert.equal(view.classification, "UNCHANGED");
  assert.equal(view.identityStatus, "confirmed_match");
  assert.deepEqual(view.changedFields, []);
  assert.equal(view.fullySynchronized, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(String(calls[0].path).endsWith("/SAFE-1"), true);
  assert.deepEqual(writes, []);
  assert.equal(JSON.stringify(view).includes(GINI_ID), false);
});

test("confirmed absence is a finished lookup, and a 404 alone is not absence", async () => {
  const source = sourceFor(simplePlan(), { confirmed: null, confirmedPayload: null });
  const absent = callsOf((request) => {
    if (request.query) return { status: 200, json: { data: [], meta: { last_page: 1 } } };
    return { status: 404, json: {} };
  });
  const view = await verify(source, absent.perform);
  assertPublic(view);
  assert.equal(view.classification, "NEW");
  assert.equal(view.identityStatus, "confirmed_absence");
  assert.equal(view.fullySynchronized, false);
  assert.equal(absent.calls.length, 2);
  assert.equal(absent.calls.every((call) => call.method === "GET"), true);
  assert.equal(absent.calls[1].query.includes("search=SAFE-1"), true);

  const unfinished = callsOf((request) => {
    if (request.query) return { status: 500, json: {} };
    return { status: 404, json: {} };
  });
  const ambiguous = await verify(source, unfinished.perform);
  assert.notEqual(ambiguous.classification, "NEW");
  assert.notEqual(ambiguous.identityStatus, "confirmed_absence");
  assert.equal(ambiguous.identityStatus, "network_failure");
});

test("an Excel-imported SKU is not classified as new", async () => {
  const source = sourceFor(simplePlan(), { confirmed: null, confirmedPayload: null });
  const { writes, perform } = callsOf(() => live("9001"));
  const view = await verify(source, perform);
  assertPublic(view);
  assert.equal(view.classification, "BLOCKED");
  assert.equal(view.identityStatus, "missing_confirmed_id");
  assert.equal(view.readinessBlockers.includes("existing_gini_product"), true);
  assert.equal(view.fullySynchronized, false);
  assert.equal(JSON.stringify(view).includes("9001"), false);
  assert.deepEqual(writes, []);
});

test("a different remote id is a mismatch and is not stored", async () => {
  const source = sourceFor(simplePlan());
  const { perform } = callsOf(() => live("9999"));
  const view = await verify(source, perform);
  assertPublic(view);
  assert.equal(view.classification, "UNCERTAIN");
  assert.equal(view.identityStatus, "mismatch");
  assert.equal(view.fullySynchronized, false);
  assert.equal(JSON.stringify(view).includes("9999"), false);
  assert.equal(JSON.stringify(view).includes(GINI_ID), false);
});

test("a network failure stays uncertain and is not retried", async () => {
  const source = sourceFor(simplePlan());
  let calls = 0;
  const perform = async () => {
    calls += 1;
    throw new Error("socket down");
  };
  const view = await verify(source, perform);
  assertPublic(view);
  assert.equal(view.classification, "UNCERTAIN");
  assert.equal(view.identityStatus, "network_failure");
  assert.equal(view.fullySynchronized, false);
  assert.equal(calls, 1);
});

test("an unauthorized request and a client-supplied absence do not call Gini", async () => {
  let calls = 0;
  const perform = async () => {
    calls += 1;
    return live(GINI_ID);
  };
  const denied = await verifyOneSimpleSku({
    ...OPERATOR,
    sku: "SAFE-1",
    found: { exists: false },
  }, { perform, source: sourceFor(simplePlan()) });
  assertPublic(denied);
  assert.equal(denied.identityStatus, "unauthorized");
  assert.notEqual(denied.classification, "NEW");
  const request = await verifyIncrementalSkuRequest({
    ...OPERATOR,
    sku: "SAFE-1",
    exists: false,
    remoteReadAuthorized: true,
    authorizeMock: true,
  });
  assertPublic(request);
  assert.equal(request.identityStatus, "unauthorized");
  assert.notEqual(request.classification, "NEW");
  assert.equal(calls, 0);
});

test("an unfinished search is an incomplete lookup and is not absence", async () => {
  const source = sourceFor(simplePlan(), { confirmed: null, confirmedPayload: null });
  const { calls, perform } = callsOf((request) => {
    if (request.query) return { status: 200, json: { data: [] } };
    return { status: 404, json: {} };
  });
  const view = await verify(source, perform);
  assertPublic(view);
  assert.equal(view.classification, "UNCERTAIN");
  assert.equal(view.identityStatus, "incomplete_lookup");
  assert.notEqual(view.classification, "NEW");
  assert.equal(calls.length, 2);
  assert.equal(calls.every((call) => call.method === "GET"), true);
});

test("rate limiting is not absence", async () => {
  const source = sourceFor(simplePlan(), { confirmed: null, confirmedPayload: null });
  const { calls, perform } = callsOf(() => ({ status: 429, json: {} }));
  const view = await verify(source, perform);
  assertPublic(view);
  assert.equal(view.classification, "UNCERTAIN");
  assert.equal(view.identityStatus, "rate_limited");
  assert.notEqual(view.classification, "NEW");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
});

test("a duplicate local SKU is blocked before lookup", async () => {
  const plan = simplePlan({ owners: [PRODUCT_ID, "64b000000000000000000002"] });
  let calls = 0;
  const view = await verify(sourceFor(plan, { confirmed: null, confirmedPayload: null }), async () => {
    calls += 1;
    return { status: 404, json: {} };
  });
  assertPublic(view);
  assert.equal(view.classification, "BLOCKED");
  assert.equal(view.identityStatus, "duplicate_brownstore_sku");
  assert.equal(calls, 0);
});

test("an uncertain previous write is not fully synchronized", async () => {
  const source = sourceFor(simplePlan(), { openUncertainWrite: true, current: payload({ price: 3100 }) });
  const view = await verify(source, callsOf(() => live(GINI_ID)).perform);
  assertPublic(view);
  assert.equal(view.classification, "UNCERTAIN");
  assert.equal(view.fullySynchronized, false);
  assert.deepEqual(view.supportedUpdateFields, []);
  assert.deepEqual(view.changedFields, ["price"]);
});

test("a completed pilot is refused before lookup", async () => {
  const saved = payload({ sku: "TSF01PBEU", price: 303250, quantity: 10 });
  const plan = simplePlan({ itemCode: "TSF01PBEU" });
  let calls = 0;
  const view = await verify(sourceFor(plan, { saved, current: payload({ sku: "TSF01PBEU", price: 381000, quantity: 10 }) }), async () => {
    calls += 1;
    return live(GINI_PILOT_UPDATE.giniProductId, "TSF01PBEU");
  });
  assertPublic(view);
  assert.equal(view.classification, "BLOCKED");
  assert.equal(view.identityStatus, "completed_pilot_replay_refused");
  assert.equal(calls, 0);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(giniPilotReplayRefusal(GINI_PILOT_UPDATE), "completed_pilot_replay_refused");
});

test("SKU 38104 stays an ownership conflict before lookup", async () => {
  const plan = simplePlan({
    itemCode: "38104",
    owners: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId],
  });
  let calls = 0;
  const view = await verify(sourceFor(plan, {
    confirmed: null,
    confirmedPayload: null,
    duplicateProductIds: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId],
  }), async () => {
    calls += 1;
    return live("900", "38104");
  });
  assertPublic(view);
  assert.equal(view.sku, "38104");
  assert.equal(view.classification, "BLOCKED");
  assert.equal(view.identityStatus, "ownership_conflict");
  assert.equal(calls, 0);
  assert.equal(OWNERSHIP_SAVE_RELEASED, false);
  assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
  assert.equal(OWNERSHIP_INDEX_MIGRATION_RELEASED, false);
});

test("write requests are rejected and production gates stay closed", async () => {
  const previous = new Map(GATE_NAMES.map((name) => [name, process.env[name]]));
  const previousNodeEnv = process.env.NODE_ENV;
  const inner = { calls: 0 };
  const guarded = readOnlyGiniPerform(async () => {
    inner.calls += 1;
    return live(GINI_ID);
  });
  await assert.rejects(guarded({ method: "POST", path: GINI_PRODUCTS_PATH }), /lookup GET/);
  await assert.rejects(guarded({ method: "PUT", path: GINI_PRODUCTS_PATH }), /lookup GET/);
  await assert.rejects(guarded({ method: "PATCH", path: GINI_PRODUCTS_PATH }), /lookup GET/);
  await assert.rejects(guarded({ method: "DELETE", path: GINI_PRODUCTS_PATH }), /lookup GET/);
  await assert.rejects(guarded({ method: "GET", path: GINI_PRODUCTS_PATH, body: "{}" }), /lookup GET/);
  assert.equal(inner.calls, 0);
  try {
    for (const name of GATE_NAMES) delete process.env[name];
    assert.equal(REMOTE_SKU_VERIFY_RELEASED, false);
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
    let calls = 0;
    const closed = await verifyOneSimpleSku({
      ...OPERATOR,
      sku: "SAFE-1",
    }, {
      perform: async () => {
        calls += 1;
        return live(GINI_ID);
      },
      source: sourceFor(simplePlan()),
    });
    assert.equal(closed.identityStatus, "unauthorized");
    assert.equal(calls, 0);
    assert.equal(giniUnifiedSyncWritesEnabled(), false);
    assert.equal(guarded === performGiniRequest, false);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
  const source = fs.readFileSync(new URL("./services/giniRemoteSkuVerification.js", import.meta.url), "utf8");
  const route = fs.readFileSync(new URL("./routes/giniConnection.js", import.meta.url), "utf8");
  const handler = route.slice(
    route.indexOf('"/platforms/gini/incremental-preview/verify"'),
    route.indexOf('"/platforms/gini/incremental-preview",')
  );
  assert.equal(source.includes("updateOne"), false);
  assert.equal(source.includes(".create("), false);
  assert.equal(source.includes("performGiniJsonRequest"), false);
  assert.equal(handler.includes("findExistingGiniProduct"), false);
  assert.equal(handler.includes("performGiniRequest"), false);
  assert.equal(handler.includes("authorizeMock: true"), false);
  assert.equal(handler.includes("issueOneTimeSkuReadGrant"), false);
  assert.match(source, /export const REMOTE_SKU_VERIFY_RELEASED = false/);
  assert.equal(source.includes("REMOTE_SKU_VERIFY_RELEASED = true"), false);
});

function arm(sku, extra = {}) {
  disarmOneTimeSkuReadGrant();
  const issued = issueOneTimeSkuReadGrant({
    sku,
    productId: extra.productId || PRODUCT_ID,
    operatorId: extra.operatorId || OPERATOR.operatorId,
    now: extra.now,
  });
  assert.equal(issued.ok, true);
  return issued;
}

async function granted(source, perform, extra = {}) {
  return runOperatorApprovedSkuRead({
    ...OPERATOR,
    sku: extra.sku || source.plan.sku,
    productId: extra.productId || source.plan.productId,
  }, {
    allowMockPerform: true,
    perform,
    source,
    now: extra.now,
  });
}

test("a one-time grant starts disabled and a client cannot arm it", async () => {
  disarmOneTimeSkuReadGrant();
  assert.equal(oneTimeSkuReadGrantStatus().state, "disabled");
  assert.equal(REMOTE_SKU_VERIFY_RELEASED, false);
  let calls = 0;
  const perform = async () => {
    calls += 1;
    return live(GINI_ID);
  };
  const absent = await verifyIncrementalSkuRequest({
    ...OPERATOR,
    sku: "SAFE-1",
    grant: { sku: "SAFE-1" },
    confirmLiveRead: true,
    useIssuedGrant: true,
  });
  assertPublic(absent);
  assert.equal(absent.identityStatus, "unauthorized");
  assert.notEqual(absent.classification, "NEW");
  const unarmed = await granted(sourceFor(simplePlan()), perform);
  assert.equal(unarmed.identityStatus, "unauthorized");
  const refused = await runOperatorApprovedSkuRead({
    ...OPERATOR,
    sku: "SAFE-1",
  }, { perform: performGiniRequest });
  assert.equal(refused.identityStatus, "unauthorized");
  assert.equal(calls, 0);
  assert.equal(oneTimeSkuReadGrantStatus().state, "disabled");
  const batch = issueOneTimeSkuReadGrant({ sku: "SAFE-1", productId: PRODUCT_ID, operatorId: OPERATOR.operatorId, skus: ["SAFE-1", "OTHER-1"] });
  assert.equal(batch.ok, false);
  assert.equal(oneTimeSkuReadGrantStatus().state, "disabled");
});

test("an expired grant and a different SKU do not call Gini", async () => {
  const now = 1_700_000_000_000;
  const source = sourceFor(simplePlan());
  let calls = 0;
  const perform = async () => {
    calls += 1;
    return live(GINI_ID);
  };
  try {
    arm("SAFE-1", { now: now - ONE_TIME_SKU_READ_TTL_MS });
    const expired = await granted(source, perform, { now });
    assertPublic(expired);
    assert.equal(expired.identityStatus, "grant_expired");
    assert.equal(expired.fullySynchronized, false);
    assert.equal(oneTimeSkuReadGrantStatus(now).state, "expired");

    disarmOneTimeSkuReadGrant();
    arm("SAFE-1", { now });
    const wrong = await granted(source, perform, { sku: "OTHER-1", now });
    assertPublic(wrong);
    assert.equal(wrong.sku, "OTHER-1");
    assert.equal(wrong.identityStatus, "grant_sku_mismatch");
    assert.equal(JSON.stringify(wrong).includes("SAFE-1"), false);
    assert.equal(oneTimeSkuReadGrantStatus(now).state, "open");
    const secondIssue = issueOneTimeSkuReadGrant({
      sku: "OTHER-1",
      productId: PRODUCT_ID,
      operatorId: OPERATOR.operatorId,
      now,
    });
    assert.equal(secondIssue.ok, false);
    assert.equal(secondIssue.reason, "grant_already_open");
    assert.equal(calls, 0);
  } finally {
    disarmOneTimeSkuReadGrant();
  }
});

test("a spent grant cannot repeat the lookup", async () => {
  const source = sourceFor(simplePlan());
  const { calls, writes, perform } = callsOf(() => live(GINI_ID));
  try {
    arm("SAFE-1");
    const first = await granted(source, perform);
    const second = await granted(source, perform);
    assertPublic(first);
    assertPublic(second);
    assert.equal(first.classification, "UNCHANGED");
    assert.equal(first.identityStatus, "confirmed_match");
    assert.equal(first.fullySynchronized, true);
    assert.equal(second.identityStatus, "grant_consumed");
    assert.equal(second.fullySynchronized, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].form, undefined);
    assert.equal(calls[0].body, undefined);
    assert.deepEqual(writes, []);
    assert.equal(oneTimeSkuReadGrantStatus().state, "consumed");
  } finally {
    disarmOneTimeSkuReadGrant();
  }
});

test("a granted rate limit or remote mismatch is not a match and is not repeated", async () => {
  const source = sourceFor(simplePlan(), { confirmed: null, confirmedPayload: null });
  const limited = callsOf(() => ({ status: 429, json: {} }));
  try {
    arm("SAFE-1");
    const view = await granted(source, limited.perform);
    const again = await granted(source, limited.perform);
    assertPublic(view);
    assert.equal(view.identityStatus, "rate_limited");
    assert.notEqual(view.classification, "NEW");
    assert.equal(again.identityStatus, "grant_consumed");
    assert.equal(limited.calls.length, 1);
  } finally {
    disarmOneTimeSkuReadGrant();
  }

  const mismatch = callsOf(() => live("9999"));
  try {
    arm("SAFE-1");
    const view = await granted(sourceFor(simplePlan()), mismatch.perform);
    assertPublic(view);
    assert.equal(view.classification, "UNCERTAIN");
    assert.equal(view.identityStatus, "mismatch");
    assert.equal(view.fullySynchronized, false);
    assert.equal(JSON.stringify(view).includes("9999"), false);
    assert.equal(JSON.stringify(view).includes(GINI_ID), false);
    assert.equal(mismatch.calls.length, 1);
    assert.equal(mismatch.calls[0].method, "GET");
  } finally {
    disarmOneTimeSkuReadGrant();
  }
});

test("a granted absence still requires a finished search and does not bypass local protections", async () => {
  const absentSource = sourceFor(simplePlan(), { confirmed: null, confirmedPayload: null });
  const unfinished = callsOf((request) => {
    if (request.query) return { status: 200, json: { data: [] } };
    return { status: 404, json: {} };
  });
  try {
    arm("SAFE-1");
    const ambiguous = await granted(absentSource, unfinished.perform);
    assert.equal(ambiguous.identityStatus, "incomplete_lookup");
    assert.notEqual(ambiguous.classification, "NEW");
    assert.equal(unfinished.calls.length, 2);
  } finally {
    disarmOneTimeSkuReadGrant();
  }

  const finished = callsOf((request) => {
    if (request.query) return { status: 200, json: { data: [], meta: { last_page: 1 } } };
    return { status: 404, json: {} };
  });
  try {
    arm("SAFE-1");
    const absent = await granted(absentSource, finished.perform);
    assertPublic(absent);
    assert.equal(absent.classification, "NEW");
    assert.equal(absent.identityStatus, "confirmed_absence");
    assert.equal(absent.fullySynchronized, false);
    assert.equal(finished.calls.every((call) => call.method === "GET"), true);
  } finally {
    disarmOneTimeSkuReadGrant();
  }

  const pilot = sourceFor(simplePlan({ itemCode: "TSF01PBEU" }), {
    saved: payload({ sku: "TSF01PBEU", price: 303250, quantity: 10 }),
    current: payload({ sku: "TSF01PBEU", price: 381000, quantity: 10 }),
  });
  let pilotCalls = 0;
  try {
    arm("TSF01PBEU");
    const view = await granted(pilot, async () => {
      pilotCalls += 1;
      return live(GINI_ID, "TSF01PBEU");
    });
    assert.equal(view.classification, "BLOCKED");
    assert.equal(view.identityStatus, "completed_pilot_replay_refused");
    assert.equal(pilotCalls, 0);
  } finally {
    disarmOneTimeSkuReadGrant();
  }

  const owned = sourceFor(simplePlan({
    itemCode: "38104",
    owners: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId],
  }), {
    confirmed: null,
    confirmedPayload: null,
    duplicateProductIds: [OWNERSHIP_SAVE_PILOT.productId, OWNERSHIP_SAVE_EXCLUDED.productId],
  });
  let ownedCalls = 0;
  try {
    arm("38104");
    const view = await granted(owned, async () => {
      ownedCalls += 1;
      return live("900", "38104");
    });
    assert.equal(view.identityStatus, "ownership_conflict");
    assert.equal(ownedCalls, 0);
    assert.equal(OWNERSHIP_SAVE_RELEASED, false);
  } finally {
    disarmOneTimeSkuReadGrant();
  }
});
