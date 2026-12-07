import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import { GINI_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import { buildLocalPreflightPlan, mappingForPreflight } from "./utils/giniChangedUpdatePreflight.js";
import { createOwnerIndex, observeNormalizedOwner } from "./utils/giniChangedUpdateOwnershipVerification.js";
import { createGetOnlyPerform } from "./scripts/giniSingleSkuVerification.js";
import { giniProductUpdatePath } from "./utils/giniProductUpdateContract.js";
import { readSampleProduct } from "./utils/giniChangedUpdateLiveSample.js";
import {
  CANDIDATE_LIVE_TARGETS,
  CANDIDATE_WRITE_GATES,
  assessCandidateLiveLocal,
  candidateTargetsAllowed,
  classifyLivePrice,
  parseCandidateLiveArgs,
  verifyCandidateLiveReads,
} from "./utils/giniCandidateLiveIdentity.js";

const [FIRST, SECOND] = CANDIDATE_LIVE_TARGETS;

function eligibility() {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-acne", { categoryId: "11", subcategoryId: "22" }]]),
  };
}

function productFor(target, extra = {}) {
  return {
    _id: target.productId,
    ibsherId: `ibs-${target.sku}`,
    itemCode: extra.itemCode || target.sku,
    name: { en: "Reviewed Product", ar: "منتج", ku: "بەرهەم" },
    description: { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
    price: extra.price === undefined ? target.plannedPrice : extra.price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    createdBy: { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: [
      {
        color: { en: extra.color || "silver" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? target.quantity : extra.stock }],
      },
      ...(extra.secondColor ? [{
        color: { en: "red" },
        images: [{ url: "/uploads/products/patch-red.webp", isMain: false }],
        sizes: [{ size: "one", stockQuantity: 1 }],
      }] : []),
    ],
  };
}

function planOf(target, doc = productFor(target)) {
  return buildLocalPreflightPlan({
    product: doc,
    rules: [],
    eligibility: eligibility(),
    ownerIds: [target.productId],
    mapping: mappingForPreflight({ categoryId: "11", subcategoryId: "22" }),
    protectedVariantSkuKeys: new Set(),
  });
}

function savedSend(target, hash = "historical-saved-hash") {
  return {
    productId: target.productId,
    sku: target.sku,
    skuKey: giniSkuKey(target.sku),
    giniProductId: target.giniProductId,
    payloadHash: hash,
    createPayloadHash: hash,
  };
}

function savedCreate(target, hash = "historical-saved-hash", price = target.confirmedPrice) {
  return {
    classification: "CREATED",
    productId: target.productId,
    sku: target.sku,
    skuKey: giniSkuKey(target.sku),
    giniProductId: target.giniProductId,
    payloadHash: hash,
    giniPrice: price,
    quantity: target.quantity,
    imageCount: 1,
    createdAt: new Date("2026-11-01T00:00:00.000Z"),
  };
}

function candidate(target, extra = {}) {
  const doc = extra.product || productFor(target, extra);
  return {
    sku: target.sku,
    product: doc,
    send: extra.send || savedSend(target, extra.hash),
    creates: extra.creates || [savedCreate(target, extra.hash, extra.confirmedPrice)],
    audits: extra.audits || [],
    rules: extra.rules || [],
    eligibility: extra.eligibility || eligibility(),
    protectedVariantSkuKeys: extra.protectedVariantSkuKeys || new Set(),
    owners: extra.owners || [{ id: target.productId, itemCode: doc.itemCode }],
    parentOwner: extra.parentOwner || null,
    unreadable: extra.unreadable === true,
    openAudits: extra.openAudits || 0,
    openJobs: extra.openJobs || 0,
    openLocks: extra.openLocks || 0,
    readLimited: extra.readLimited === true,
  };
}

function readyPair(extraForFirst = {}) {
  return {
    gatesOff: true,
    ownerScanComplete: true,
    candidates: [candidate(FIRST, extraForFirst), candidate(SECOND)],
  };
}

function liveData(target, extra = {}) {
  return {
    id: extra.id === undefined ? target.giniProductId : extra.id,
    sku: extra.sku === undefined ? target.sku : extra.sku,
    price: extra.price === undefined ? target.confirmedPrice : extra.price,
    quantity: extra.quantity === undefined ? target.quantity : extra.quantity,
    category_id: extra.categoryId === undefined ? "11" : extra.categoryId,
    subcategory_id: extra.subcategoryId === undefined ? "22" : extra.subcategoryId,
  };
}

function readerFor(responder) {
  let calls = 0;
  const readProduct = (sku) => {
    const target = CANDIDATE_LIVE_TARGETS.find((item) => item.sku === sku);
    return readSampleProduct(sku, createGetOnlyPerform(async (request) => {
      calls += 1;
      return responder(target, request, calls);
    }, sku));
  };
  return { readProduct, get calls() { return calls; } };
}

test("the allowlist is exactly the two reviewed SKUs and NJ---138 is refused", () => {
  assert.equal(candidateTargetsAllowed(), true);
  assert.equal(CANDIDATE_WRITE_GATES.length, 16);
  assert.equal(parseCandidateLiveArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseCandidateLiveArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseCandidateLiveArgs(["--sku", "NJ---138"]).error, "unknown_argument");
  assert.equal(parseCandidateLiveArgs([`--sku=${GINI_PILOT_UPDATE.sku}`]).error, "sku_not_allowed");
  assert.equal(parseCandidateLiveArgs(["--sku=CHP62.400SI", "--sku=GCP511"]).error, "");
  assert.equal(parseCandidateLiveArgs(["--sku=chp62.400si"]).error, "sku_not_allowed");
});

test("local preflight failure performs zero GINI reads", async () => {
  const local = assessCandidateLiveLocal({ ...readyPair(), gatesOff: false });
  assert.equal(local.ok, false);
  assert.equal(local.reason, "gates_enabled");
  const transport = readerFor(() => ({ status: 200, json: { data: liveData(FIRST) } }));
  const report = await verifyCandidateLiveReads(local, transport.readProduct);
  assert.equal(transport.calls, 0);
  assert.equal(report.giniProductRequests, 0);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.verified, false);
});

test("a mixed-case duplicate owner fails closed before a GET", async () => {
  const index = createOwnerIndex([giniSkuKey(FIRST.sku)]);
  observeNormalizedOwner(index, { _id: FIRST.productId, itemCode: "CHP62.400SI" });
  observeNormalizedOwner(index, { _id: "6aae476f023c0be610d48099", itemCode: "chp62.400si" });
  const owners = index.owners.get(giniSkuKey(FIRST.sku));
  assert.equal(owners.length, 2);
  const local = assessCandidateLiveLocal(readyPair({ owners }));
  assert.equal(local.ok, false);
  assert.equal(local.reason, "duplicate_ownership");
  assert.equal(local.sku, FIRST.sku);
  const transport = readerFor(() => ({ status: 200, json: { data: liveData(FIRST) } }));
  const report = await verifyCandidateLiveReads(local, transport.readProduct);
  assert.equal(transport.calls, 0);
  assert.equal(report.giniProductRequests, 0);
});

test("an outstanding price change may keep a different planned hash", () => {
  const doc = productFor(FIRST);
  const currentHash = giniPayloadHash(planOf(FIRST, doc).payloadPreview);
  const local = assessCandidateLiveLocal(readyPair());
  assert.equal(local.ok, true);
  assert.equal(local.results[0].historicalConfirmationVerified, true);
  assert.equal(local.results[0].plannedHashDiffers, true);
  assert.equal(local.results[0].expectedOutstandingChange, true);
  assert.notEqual(currentHash, "historical-saved-hash");
  assert.equal(JSON.stringify(local).includes("payloadHash"), false);
  assert.equal(JSON.stringify(local).includes(currentHash), false);

  const sameHash = currentHash;
  const matched = assessCandidateLiveLocal(readyPair({
    hash: sameHash,
    creates: [savedCreate(FIRST, sameHash)],
    send: savedSend(FIRST, sameHash),
  }));
  assert.equal(matched.ok, true);
  assert.equal(matched.results[0].plannedHashDiffers, false);
  assert.equal(matched.results[0].historicalConfirmationVerified, true);
});

test("either SKU failing locally, an unfinished owner scan, or a full limited read performs zero GETs", async () => {
  const secondDuplicate = assessCandidateLiveLocal({
    gatesOff: true,
    ownerScanComplete: true,
    candidates: [candidate(FIRST), candidate(SECOND, { owners: [{ id: SECOND.productId }, { id: "6aae476f023c0be610d48098" }] })],
  });
  const unfinished = assessCandidateLiveLocal({ ...readyPair(), ownerScanComplete: false });
  const limited = assessCandidateLiveLocal(readyPair({ readLimited: true }));
  assert.equal(secondDuplicate.reason, "duplicate_ownership");
  assert.equal(secondDuplicate.sku, SECOND.sku);
  assert.equal(unfinished.reason, "owner_scan_incomplete");
  assert.equal(limited.reason, "read_limit_reached");
  for (const local of [secondDuplicate, unfinished, limited]) {
    const transport = readerFor(() => ({ status: 200, json: { data: liveData(FIRST) } }));
    const report = await verifyCandidateLiveReads(local, transport.readProduct);
    assert.equal(transport.calls, 0);
    assert.equal(report.giniProductRequests, 0);
    assert.equal(report.updateAuthorization, false);
  }
});

test("a broken confirmation chain fails closed", async () => {
  const local = assessCandidateLiveLocal(readyPair({ creates: [] }));
  assert.equal(local.ok, false);
  assert.equal(local.reason, "confirmation_unverified");
  const transport = readerFor(() => ({ status: 200, json: { data: liveData(FIRST) } }));
  const report = await verifyCandidateLiveReads(local, transport.readProduct);
  assert.equal(transport.calls, 0);
  assert.equal(report.giniProductRequests, 0);
});

test("a confirming audit can establish the historical price without matching the planned hash", () => {
  const createHash = "create-hash-before-review";
  const local = assessCandidateLiveLocal(readyPair({
    hash: createHash,
    confirmedPrice: 90000,
    creates: [savedCreate(FIRST, createHash, 90000)],
    audits: [{
      requestSent: true,
      status: "updated",
      confirmsPayloadHash: false,
      previousPayloadHash: createHash,
      giniProductId: FIRST.giniProductId,
      skuKey: giniSkuKey(FIRST.sku),
      changes: [{ field: "price", old: 90000, new: FIRST.confirmedPrice }],
      body: { price: FIRST.confirmedPrice },
      createdAt: new Date("2026-11-02T00:00:00.000Z"),
    }],
  }));
  assert.equal(local.ok, true);
  assert.equal(local.results[0].plannedHashDiffers, true);
  assert.equal(local.results[0].historicalConfirmationVerified, true);
});

test("price drift is classified and a category mismatch fails that SKU", async () => {
  assert.equal(classifyLivePrice(FIRST.confirmedPrice, FIRST), "confirmed");
  assert.equal(classifyLivePrice(FIRST.plannedPrice, FIRST), "planned");
  assert.equal(classifyLivePrice(1, FIRST), "drifted");
  const local = assessCandidateLiveLocal(readyPair());
  const drifted = readerFor((target) => ({
    status: 200,
    json: {
      data: liveData(target, target.sku === FIRST.sku ? { price: 100000, categoryId: "99" } : {}),
    },
  }));
  const driftReport = await verifyCandidateLiveReads(local, drifted.readProduct);
  assert.equal(drifted.calls, 2);
  assert.equal(driftReport.giniProductRequests, 2);
  assert.equal(driftReport.results[0].priceClass, "drifted");
  assert.equal(driftReport.results[0].identityMatched, true);
  assert.equal(driftReport.results[0].categoryMatched, false);
  assert.equal(driftReport.results[0].reason, "category_mismatch");
  assert.equal(driftReport.results[0].verified, false);
  assert.equal(driftReport.results[1].priceClass, "confirmed");
  assert.equal(driftReport.results[1].verified, true);
  assert.equal(driftReport.updateAuthorization, false);
  assert.equal(JSON.stringify(driftReport).includes("payloadHash"), false);

  const priceOnly = readerFor((target) => ({
    status: 200,
    json: { data: liveData(target, { price: target.plannedPrice }) },
  }));
  const planned = await verifyCandidateLiveReads(local, priceOnly.readProduct);
  assert.equal(planned.results.every((result) => result.priceClass === "planned"), true);
  assert.equal(planned.verified, true);
  assert.equal(planned.updateAuthorization, false);
});

test("network use stops at two GETs and does not retry after a rate limit or identity mismatch", async () => {
  const local = assessCandidateLiveLocal(readyPair());
  const ok = readerFor((target) => ({ status: 200, json: { data: liveData(target) } }));
  const done = await verifyCandidateLiveReads(local, ok.readProduct);
  assert.equal(ok.calls, 2);
  assert.equal(done.giniProductRequests, 2);
  assert.equal(done.verified, true);
  const once = createGetOnlyPerform(async () => ({ status: 200, json: { data: liveData(FIRST) } }), FIRST.sku);
  const allowedPath = giniProductUpdatePath(FIRST.sku);
  await once({ method: "GET", path: allowedPath });
  await assert.rejects(once({ method: "GET", path: allowedPath }), /gini_read_limit/);

  let puts = 0;
  const guarded = createGetOnlyPerform(async () => {
    puts += 1;
    return { status: 200 };
  }, FIRST.sku);
  await assert.rejects(guarded({ method: "PUT", path: "/api/v2.0/third-party/products/CHP62.400SI", body: { price: 1 } }), /write_method_refused/);
  assert.equal(puts, 0);

  const limited = readerFor((target, request, call) => {
    assert.equal(request.method, "GET");
    if (call === 1) return { status: 429 };
    return { status: 200, json: { data: liveData(target) } };
  });
  const stopped = await verifyCandidateLiveReads(local, limited.readProduct);
  assert.equal(limited.calls, 1);
  assert.equal(stopped.giniProductRequests, 1);
  assert.equal(stopped.results[1].reason, "not_read");
  assert.equal(stopped.verified, false);

  const mismatched = readerFor((target) => ({
    status: 200,
    json: { data: liveData(target, target.sku === FIRST.sku ? { id: "1" } : {}) },
  }));
  const identity = await verifyCandidateLiveReads(local, mismatched.readProduct);
  assert.equal(mismatched.calls, 1);
  assert.equal(identity.results[0].reason, "identity_mismatch");
  assert.equal(identity.results[1].reason, "not_read");
  assert.equal(identity.updateAuthorization, false);

  for (const status of [401, 500]) {
    const failed = readerFor(() => ({ status }));
    const report = await verifyCandidateLiveReads(local, failed.readProduct);
    assert.equal(failed.calls, 1);
    assert.equal(report.giniProductRequests, 1);
    assert.equal(report.results[1].reason, "not_read");
    assert.equal(report.verified, false);
  }

  const timedOut = readerFor(() => {
    throw Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORT_ERR" });
  });
  const timeout = await verifyCandidateLiveReads(local, timedOut.readProduct);
  assert.equal(timedOut.calls, 1);
  assert.equal(timeout.giniProductRequests, 1);
  assert.equal(timeout.results[0].reason, "live_error");
  assert.equal(timeout.results[1].reason, "not_read");

  const namedTimeout = readerFor(() => {
    throw Object.assign(new Error("live_timeout"), { code: "timeout", status: 504 });
  });
  const named = await verifyCandidateLiveReads(local, namedTimeout.readProduct);
  assert.equal(namedTimeout.calls, 1);
  assert.equal(named.results[0].reason, "live_timeout");
  assert.equal(named.results[1].reason, "not_read");
  assert.equal(named.updateAuthorization, false);
});

test("the production script stays GET-only", () => {
  const source = fs.readFileSync(new URL("./scripts/giniCandidateLiveIdentity.js", import.meta.url), "utf8");
  assert.equal(source.includes("createGetOnlyPerform"), true);
  assert.equal(source.includes("performGiniRequest"), true);
  assert.equal(source.indexOf("if (!local.ok") < source.indexOf("performGiniRequest"), true);
  assert.equal(source.includes("fetchGiniCategoryTree"), false);
  assert.equal(source.includes(".cursor("), true);
  assert.equal(source.includes("updateOne"), false);
  assert.equal(source.includes("deleteMany"), false);
  assert.equal(source.includes("bulkWrite"), false);
  assert.equal(source.includes("NJ---138"), false);
});
