import assert from "node:assert/strict";
import fs from "node:fs";
import mongoose from "mongoose";
import test from "node:test";
import { GINI_APPROVED_CREATE_PIN, GINI_BLOCKED_CREATE_PILOT, isBlockedCreatePilot, previewGiniSkuCreate, sendGiniSkuCreate } from "./services/giniSkuCreate.js";
import { startGiniChangedSync } from "./services/giniProductUpdate.js";
import { startGiniImageReplacement } from "./services/giniImageReplacement.js";
import { startGiniResync } from "./services/giniResync.js";
import { startGiniSyncAll } from "./services/giniSyncAll.js";
import { previewGiniSyncOne, sendGiniSyncOne } from "./services/giniSyncOne.js";
import { startGiniUnifiedSync } from "./services/giniUnifiedSync.js";
import { runAuthorizedKe20PricePatch } from "./services/giniVariantPricePatch.js";
import { runAuthorizedKe20StockPatch, runKe20StockPatch } from "./services/giniVariantStockPatch.js";
import { runPreparedVariantStageA, runPreparedVariantStageB } from "./services/giniVariantSync.js";
import { CREATE_GATE_NAMES, NON_CREATE_GATE_NAMES } from "./utils/giniSkuCreateGates.js";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { previewGiniPriceStockChange, verifyPriceStockPreview } from "./utils/giniPriceStockPreview.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import {
  REQUIRED_OWNERSHIP_INDEXES,
  SKU_COORDINATION_ENABLED,
  assessOwnershipAuthorization,
  planSharedSkuCoordination,
  planSharedSkuRelease,
  previewCoordinationClaim,
  previewCoordinationRelease,
} from "./utils/giniSkuCoordination.js";
import { SKU_OWNERSHIP_GUARD_ENABLED, SKU_OWNERSHIP_PATHS, prepareGiniPathOwnership } from "./utils/giniSkuOwnershipGuard.js";
import { resolveGiniSkuOwnership } from "./utils/giniSkuOwnership.js";
import { giniPayloadHash } from "./utils/giniSyncEvaluate.js";
import { isRegularAdminPlatformBlocked } from "./utils/platformAccess.js";

const MERCHANT = "gini-merchant-a";
const TOKEN = "holder-token-0001";
const OTHER_TOKEN = "holder-token-0002";

function product(id, vendorId, itemCode, extra = {}) {
  return { _id: id, itemCode, price: 1000, createdBy: { _id: vendorId, name: vendorId }, ...extra };
}

function pair() {
  return [
    product("product-a", "vendor-a", "ABC123"),
    product("product-b", "vendor-b", "abc123"),
  ];
}

function selected(products = pair()) {
  const preview = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC123", products });
  return {
    merchantId: MERCHANT,
    skuKey: preview.skuKey,
    relationship: "duplicate_listing",
    status: "selected",
    ownerProductId: "product-a",
    ownerVendorId: "vendor-a",
    version: 1,
    candidateFingerprint: preview.candidateFingerprint,
    candidates: preview.products.map((row) => ({ productId: row.productId, vendorId: row.vendorId, giniProductId: row.giniProductId })),
  };
}

function hello() {
  return { setName: "brownstore-rs", standalone: false, logicalSessionTimeoutMinutes: 30, maxWireVersion: 21, isWritablePrimary: true };
}

function bomb() {
  const calls = [];
  const perform = () => {
    calls.push("gini");
    throw new Error("gini_request");
  };
  return { calls, perform };
}

function args(extra = {}) {
  return {
    ownershipGuard: true,
    merchantId: MERCHANT,
    sku: "ABC123",
    productId: "product-b",
    products: pair(),
    ...extra,
  };
}

async function expectBlocked(run) {
  const probe = bomb();
  const result = await run(probe);
  assert.equal(probe.calls.length, 0);
  assert.equal(result.requests, 0);
  assert.equal(result.sentToGini, 0);
  assert.equal(result.authorizesSend, false);
  assert.equal(result.passesOwnership, false);
  assert.equal(result.blocksOutbound, true);
  assert.equal(result.syncEligible, false);
  return result;
}

test("the ownership guard stays off and every sync path is named", () => {
  assert.equal(SKU_OWNERSHIP_GUARD_ENABLED, false);
  assert.equal(SKU_COORDINATION_ENABLED, false);
  assert.deepEqual([...SKU_OWNERSHIP_PATHS], ["create", "price", "stock", "image", "resync", "bulk", "sync_one", "variant"]);
  const idle = prepareGiniPathOwnership("create", { merchantId: MERCHANT, sku: "ABC123", products: [product("only", "vendor-a", "ABC123")], productId: "only" });
  assert.equal(idle.handled, false);
  assert.equal(idle.blocksOutbound, false);
  assert.equal(idle.authorizesSend, false);
});

test("unresolved duplicates block every candidate on every path before a Gini request", async () => {
  const cases = [
    ["create", (probe) => previewGiniSkuCreate(args({ perform: probe.perform }))],
    ["create", (probe) => sendGiniSkuCreate(args({ perform: probe.perform }))],
    ["price", (probe) => startGiniChangedSync(args({ ownershipPath: "price", perform: probe.perform }))],
    ["price", (probe) => runAuthorizedKe20PricePatch(args({ perform: probe.perform, confirm: true }))],
    ["stock", (probe) => startGiniChangedSync(args({ ownershipPath: "stock", perform: probe.perform }))],
    ["stock", (probe) => runAuthorizedKe20StockPatch(args({ perform: probe.perform, confirm: true }))],
    ["stock", (probe) => runKe20StockPatch(args({ perform: probe.perform, performGet: probe.perform, performJson: probe.perform, confirm: true }))],
    ["image", (probe) => startGiniImageReplacement(args({ perform: probe.perform }))],
    ["resync", (probe) => startGiniResync(args({ perform: probe.perform, skus: ["ABC123"] }))],
    ["bulk", (probe) => startGiniSyncAll(args({ perform: probe.perform, confirm: true }))],
    ["bulk", (probe) => startGiniUnifiedSync(args({ perform: probe.perform, confirm: true }))],
    ["sync_one", (probe) => previewGiniSyncOne(args({ perform: probe.perform }))],
    ["sync_one", (probe) => sendGiniSyncOne(args({ perform: probe.perform, confirm: true }))],
    ["variant", (probe) => runPreparedVariantStageA(args({ perform: probe.perform, writesEnabled: true, approved: true }))],
    ["variant", (probe) => runPreparedVariantStageB(args({ perform: probe.perform, writesEnabled: true, approved: true }))],
  ];
  const seen = new Set();
  for (const [path, run] of cases) {
    const result = await expectBlocked(run);
    assert.equal(result.path, path);
    assert.equal(result.code, "missing_owner");
    seen.add(path);
  }
  assert.equal(seen.size, SKU_OWNERSHIP_PATHS.length);
  const ownerSide = await expectBlocked((probe) => sendGiniSkuCreate(args({ productId: "product-a", perform: probe.perform })));
  assert.equal(ownerSide.code, "missing_owner");
});

test("a selected owner passes only the ownership check and every other candidate stays blocked", async () => {
  const ownership = selected();
  const owner = await sendGiniSkuCreate(args({ productId: "product-a", ownership, perform() { throw new Error("gini_request"); } }));
  assert.equal(owner.code, "owner_selected");
  assert.equal(owner.passesOwnership, true);
  assert.equal(owner.blocksOutbound, false);
  assert.equal(owner.authorizesSend, false);
  assert.equal(owner.syncEligible, false);
  assert.equal(owner.requests, 0);
  const sibling = await sendGiniSyncOne(args({ productId: "product-b", ownership, confirm: true, perform() { throw new Error("gini_request"); } }));
  assert.equal(sibling.code, "not_owner");
  assert.equal(sibling.passesOwnership, false);
  assert.equal(sibling.requests, 0);
  const unique = await previewGiniSkuCreate({
    ownershipGuard: true,
    merchantId: MERCHANT,
    sku: "ONLY-1",
    productId: "only",
    products: [product("only", "vendor-a", "ONLY-1")],
    perform() { throw new Error("gini_request"); },
  });
  assert.equal(unique.code, "unique_sku");
  assert.equal(unique.passesOwnership, true);
  assert.equal(unique.authorizesSend, false);
  assert.equal(unique.requests, 0);
  const protectedPath = await startGiniChangedSync(args({
    ownershipPath: "price",
    productId: "product-a",
    ownership,
    variantParentProtected: true,
  }));
  assert.equal(protectedPath.code, "variant_parent_protected");
  assert.equal(protectedPath.passesOwnership, false);
  assert.equal(protectedPath.requests, 0);
});

test("ownership binding changes invalidate a price or stock preview", () => {
  const saved = {
    name: "Patch",
    description: "وصف",
    sku: "SAFE-1",
    price: 2500,
    quantity: 4,
    security_stock: 1,
    category_id: 9,
    subcategory_id: 21,
    is_visible: 1,
    images: [{ url: "https://example.invalid/patch.webp" }],
  };
  const productId = "64b0000000000000000000aa";
  const binding = {
    merchantId: MERCHANT,
    skuKey: "safe-1",
    ownerProductId: productId,
    ownerVendorId: "vendor-a",
    candidateFingerprint: "candidate-set-a",
    ownershipVersion: 2,
  };
  const input = {
    sku: saved.sku,
    productId,
    remoteVerification: "fresh_remote",
    duplicateProductIds: [productId],
    priced: { storePrice: 2000, rate: 25, price: 2500, priceReview: false },
    ownershipBinding: binding,
    confirmed: {
      giniProductId: "4242",
      sku: saved.sku,
      productId,
      payloadHash: giniPayloadHash(saved),
      price: saved.price,
      quantity: saved.quantity,
    },
    confirmedPayload: saved,
    currentPayload: { ...saved, price: 4000 },
    found: {
      exists: true,
      state: "present",
      verified: true,
      verifiedAt: "2026-12-18T18:00:00.000Z",
      giniProductId: "4242",
      sku: saved.sku,
      price: saved.price,
      quantity: saved.quantity,
      priceKnown: true,
      quantityKnown: true,
    },
  };
  const now = Date.parse("2026-12-18T18:00:00.000Z");
  const preview = previewGiniPriceStockChange(input, { now });
  assert.equal(preview.authorizesPut, false);
  assert.deepEqual(preview.bound.ownershipBinding, binding);
  const changed = JSON.parse(JSON.stringify(preview));
  changed.bound.ownershipBinding.ownershipVersion = 3;
  changed.fingerprint = preview.fingerprint;
  const checked = verifyPriceStockPreview(preview, changed, now + 1000);
  assert.equal(checked.ok, false);
  assert.equal(checked.code, "preview_modified");
  assert.equal(checked.authorizesPut, false);
  for (const field of ["merchantId", "skuKey", "ownerProductId", "ownerVendorId", "candidateFingerprint"]) {
    const next = JSON.parse(JSON.stringify(preview));
    next.bound.ownershipBinding[field] = `${binding[field]}-changed`;
    const result = verifyPriceStockPreview(preview, next, now + 1000);
    assert.equal(result.code, "preview_modified", field);
    assert.equal(result.authorizesPut, false);
  }
});

test("coordination claims, releases, stale holders, and crashes cannot create a second send", () => {
  const base = { merchantId: MERCHANT, sku: "ABC123", hello: hello(), expectedOwnershipVersion: 1 };
  const claim = planSharedSkuCoordination({ ...base, purpose: "send", expectedEpoch: 0, holderToken: TOKEN });
  assert.equal(claim.accepted, true);
  assert.equal(claim.executed, false);
  assert.equal(claim.writes, 0);
  assert.equal(claim.authorizesSend, false);
  const empty = { merchantId: MERCHANT, skuKey: "abc123", epoch: 0, holder: "", holderToken: "", ownershipVersion: 1 };
  const first = previewCoordinationClaim(empty, claim);
  assert.equal(first.matched, true);
  assert.equal(first.persisted, false);
  const raced = previewCoordinationClaim(first.next, claim);
  assert.equal(raced.matched, false);
  assert.equal(raced.code, "coordination_conflict");
  const uncertain = planSharedSkuRelease({ ...base, purpose: "send", holderToken: TOKEN, epoch: first.next.epoch, ownershipVersion: 1, outcome: "uncertain" });
  assert.equal(uncertain.code, "uncertain_release_forbidden");
  assert.equal(uncertain.automaticRelease, false);
  assert.equal(uncertain.authorizesRetry, false);
  const stale = planSharedSkuRelease({ ...base, purpose: "send", holderToken: OTHER_TOKEN, epoch: first.next.epoch, ownershipVersion: 1, outcome: "confirmed" });
  const staleResult = previewCoordinationRelease(first.next, stale);
  assert.equal(staleResult.code, "stale_holder");
  assert.equal(staleResult.next.holder, "send");
  assert.equal(staleResult.authorizesRetry, false);
  const retry = planSharedSkuCoordination({ ...base, purpose: "send", expectedEpoch: 0, holderToken: OTHER_TOKEN });
  const crashed = previewCoordinationClaim(first.next, retry);
  assert.equal(crashed.matched, false);
  const release = planSharedSkuRelease({ ...base, purpose: "send", holderToken: TOKEN, epoch: first.next.epoch, ownershipVersion: 1, outcome: "confirmed" });
  const released = previewCoordinationRelease(first.next, release);
  assert.equal(released.matched, true);
  assert.equal(released.next.holder, "");
  assert.equal(released.writes, 0);
  assert.equal(released.persisted, false);
  const again = previewCoordinationClaim(released.next, planSharedSkuCoordination({
    ...base,
    purpose: "send",
    expectedEpoch: released.next.epoch,
    holderToken: OTHER_TOKEN,
  }));
  assert.equal(again.matched, true);
  assert.equal(again.persisted, false);
  assert.equal(again.next.authorizesSend, undefined);
});

test("missing transaction support or unique indexes fail closed", () => {
  const indexes = REQUIRED_OWNERSHIP_INDEXES.map((index) => ({ ...index, key: { ...index.key }, unique: true }));
  const missingIndexes = assessOwnershipAuthorization({ hello: hello() });
  assert.equal(missingIndexes.code, "indexes_unverified");
  assert.equal(missingIndexes.authorized, false);
  assert.equal(missingIndexes.authorizesSend, false);
  assert.equal(missingIndexes.indexesCreated, false);
  const standalone = assessOwnershipAuthorization({ hello: { standalone: true }, indexes });
  assert.equal(standalone.code, "transaction_unsupported");
  assert.equal(standalone.authorizesSend, false);
  const ready = assessOwnershipAuthorization({ hello: hello(), indexes });
  assert.equal(ready.indexesVerified, true);
  assert.equal(ready.transactionReady, true);
  assert.equal(ready.code, "ownership_send_not_enabled");
  assert.equal(ready.authorized, false);
  assert.equal(ready.saveEnabled, false);
  assert.equal(ready.authorizesSend, false);
});

test("gates, pilots, latches, allowlists, and admin authorization stay unchanged", () => {
  assert.equal(CREATE_GATE_NAMES.length + NON_CREATE_GATE_NAMES.length, 28);
  assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
  assert.equal(isBlockedCreatePilot(GINI_BLOCKED_CREATE_PILOT.sku, GINI_BLOCKED_CREATE_PILOT.productId), true);
  assert.equal(GINI_APPROVED_CREATE_PIN.sku, "8096");
  assert.equal(isRegularAdminPlatformBlocked("GET", "/platforms/gini/sku-ownership"), true);
  assert.equal(mongoose.connection.readyState, 0);
  const root = new URL(".", import.meta.url);
  const route = fs.readFileSync(new URL("./routes/giniConnection.js", root), "utf8");
  assert.equal(route.includes('post("/platforms/gini/sku-ownership"'), false);
  const variantOwner = fs.readFileSync(new URL("./models/GiniVariantParentOwner.js", root), "utf8");
  assert.equal(variantOwner.includes("skuKey"), true);
  assert.equal(variantOwner.includes("merchantId"), false);
  for (const relative of [
    "./utils/giniSkuOwnershipGuard.js",
    "./utils/giniSkuCoordination.js",
    "./services/giniImageReplacement.js",
    "./services/giniVariantSync.js",
    "./services/giniVariantPricePatch.js",
    "./services/giniVariantStockPatch.js",
    "./services/giniUnifiedSync.js",
  ]) {
    const source = fs.readFileSync(new URL(relative, root), "utf8");
    assert.equal(source.includes("mongoose.connect("), false, relative);
    assert.equal(source.includes("createIndex("), false, relative);
    assert.equal(source.includes("pm2 restart"), false, relative);
  }
});
