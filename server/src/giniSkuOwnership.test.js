import assert from "node:assert/strict";
import fs from "node:fs";
import mongoose from "mongoose";
import test from "node:test";
import { GiniVariantParentOwner } from "./models/GiniVariantParentOwner.js";
import { GiniSkuOwnership } from "./models/GiniSkuOwnership.js";
import { GiniSkuOwnershipAudit, rejectGiniSkuOwnershipAuditMutation } from "./models/GiniSkuOwnershipAudit.js";
import { GINI_APPROVED_CREATE_PIN, GINI_BLOCKED_CREATE_PILOT, isBlockedCreatePilot } from "./services/giniSkuCreate.js";
import { CREATE_GATE_NAMES, NON_CREATE_GATE_NAMES } from "./utils/giniSkuCreateGates.js";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import {
  OWNERSHIP_INDEXES_READY,
  OWNERSHIP_SAVE_ENABLED,
  assessOwnershipSavePreconditions,
  assessOwnershipSendGate,
  assessOwnershipTransactionSupport,
  ownershipCandidateFingerprint,
  ownershipLockKey,
  ownershipPreviewBinding,
  planOwnershipAudit,
  productVendorId,
  resolveGiniSkuOwnership,
  verifyOwnershipBinding,
} from "./utils/giniSkuOwnership.js";

const MERCHANT = "gini-merchant-a";
const OTHER_MERCHANT = "gini-merchant-b";

function product(id, vendorId, itemCode, extra = {}) {
  return {
    _id: id,
    itemCode,
    price: extra.price ?? 1000,
    createdBy: { _id: vendorId, name: extra.vendorName || vendorId },
    ...extra,
  };
}

function pair(extraA = {}, extraB = {}) {
  return [
    product("product-a", "vendor-a", "ABC123", { vendorName: "Vendor A", ...extraA }),
    product("product-b", "vendor-b", "abc123", { vendorName: "Vendor B", ...extraB }),
  ];
}

function selectedRecord(products, owner, version = 1, merchantId = MERCHANT, sku = "ABC123") {
  const preview = resolveGiniSkuOwnership({ merchantId, sku, products });
  return {
    merchantId,
    skuKey: preview.skuKey,
    relationship: "duplicate_listing",
    status: "selected",
    ownerProductId: owner.productId,
    ownerVendorId: owner.vendorId,
    version,
    candidateFingerprint: preview.candidateFingerprint,
    candidates: preview.products.map((row) => ({
      productId: row.productId,
      vendorId: row.vendorId,
      giniProductId: row.giniProductId,
    })),
  };
}

function replicaHello() {
  return {
    setName: "brownstore-rs",
    standalone: false,
    logicalSessionTimeoutMinutes: 30,
    maxWireVersion: 21,
    isWritablePrimary: true,
  };
}

test("vendor identity is createdBy._id and the display name is not an id", () => {
  assert.equal(productVendorId({ createdBy: { _id: "vendor-a", name: "Vendor A" } }), "vendor-a");
  assert.equal(productVendorId({ createdBy: "vendor-a" }), "");
  assert.equal(productVendorId({ createdBy: { name: "Vendor A" } }), "");
  assert.equal(productVendorId({ createdBy: { _id: "IT Lobby" } }), "");
  assert.equal(productVendorId({}), "");
});

test("models declare unique indexes and do not create them automatically", () => {
  assert.equal(mongoose.connection.readyState, 0);
  assert.equal(GiniSkuOwnership.schema.options.autoIndex, false);
  assert.equal(GiniSkuOwnership.schema.options.autoCreate, false);
  assert.equal(GiniSkuOwnership.schema.options.collection, "giniskuownerships");
  assert.equal(GiniSkuOwnershipAudit.schema.options.autoIndex, false);
  assert.equal(GiniSkuOwnershipAudit.schema.options.autoCreate, false);
  assert.equal(GiniSkuOwnershipAudit.schema.options.collection, "giniskuownershipaudits");
  const ownership = GiniSkuOwnership.schema.indexes();
  const merchantSku = ownership.find((entry) => entry[1].name === "merchant_sku_unique");
  const ownerProduct = ownership.find((entry) => entry[1].name === "merchant_owner_product_unique");
  assert.equal(merchantSku[1].unique, true);
  assert.deepEqual(merchantSku[0], { merchantId: 1, skuKey: 1 });
  assert.equal(ownerProduct[1].unique, true);
  assert.equal(ownerProduct[1].partialFilterExpression.status, "selected");
  assert.equal(ownerProduct[1].partialFilterExpression.relationship, "duplicate_listing");
  const audit = GiniSkuOwnershipAudit.schema.indexes();
  const version = audit.find((entry) => entry[1].name === "merchant_sku_version_unique");
  assert.equal(version[1].unique, true);
  assert.deepEqual(version[0], { merchantId: 1, skuKey: 1, version: 1 });
  assert.equal(GiniVariantParentOwner.schema.path("merchantId"), undefined);
  assert.equal(GiniVariantParentOwner.schema.path("skuKey").options.unique, true);
  assert.equal(GiniVariantParentOwner.collection.collectionName, "ginivariantparentowners");
});

test("schema validation accepts an unresolved group and refuses a selected owner without both ids", () => {
  const fingerprint = ownershipCandidateFingerprint(MERCHANT, "abc123", [
    { productId: "product-a", vendorId: "vendor-a", giniProductId: "" },
    { productId: "product-b", vendorId: "vendor-b", giniProductId: "" },
  ]);
  const candidates = [
    { productId: "product-a", vendorId: "vendor-a" },
    { productId: "product-b", vendorId: "vendor-b" },
  ];
  const unresolved = new GiniSkuOwnership({
    merchantId: MERCHANT,
    skuKey: "abc123",
    relationship: "duplicate_listing",
    status: "unresolved",
    version: 1,
    candidateFingerprint: fingerprint,
    candidates,
  });
  assert.equal(unresolved.validateSync(), undefined);
  const namedOnly = new GiniSkuOwnership({
    merchantId: MERCHANT,
    skuKey: "abc123",
    relationship: "duplicate_listing",
    status: "selected",
    ownerProductId: "product-a",
    version: 1,
    candidateFingerprint: fingerprint,
    candidates,
  });
  assert.equal(Boolean(namedOnly.validateSync()), true);
  const distinct = new GiniSkuOwnership({
    merchantId: MERCHANT,
    skuKey: "abc123",
    relationship: "distinct_products",
    status: "selected",
    ownerProductId: "product-a",
    ownerVendorId: "vendor-a",
    version: 1,
    candidateFingerprint: fingerprint,
    candidates,
  });
  assert.equal(Boolean(distinct.validateSync()), true);
});

test("normalization and merchant isolation keep groups apart", () => {
  const folded = [
    product("product-a", "vendor-a", "ABC 123", { vendorName: "Vendor A" }),
    product("product-b", "vendor-b", "abc-123", { vendorName: "Vendor B" }),
    product("product-c", "vendor-c", "ABC123", { vendorName: "Vendor C" }),
  ];
  const group = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC 123", products: folded });
  assert.equal(group.skuKey, "abc-123");
  assert.deepEqual(group.products.map((row) => row.productId), ["product-a", "product-b"]);
  assert.equal(group.code, "missing_owner");
  const compact = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "AbC123",
    products: folded,
  });
  assert.equal(compact.skuKey, "abc123");
  assert.deepEqual(compact.products.map((row) => row.productId), ["product-c"]);
  assert.equal(compact.code, "unique_sku");
  assert.equal(compact.passesOwnership, true);
  const owned = selectedRecord(pair(), { productId: "product-a", vendorId: "vendor-a" });
  const other = resolveGiniSkuOwnership({
    merchantId: OTHER_MERCHANT,
    sku: "ABC123",
    products: pair(),
    ownership: owned,
  });
  assert.equal(other.code, "missing_owner");
  assert.equal(other.passesOwnership, false);
  assert.equal(ownershipLockKey(MERCHANT, "ABC 123"), `${MERCHANT}\0abc-123`);
  assert.notEqual(ownershipLockKey(MERCHANT, "ABC123"), ownershipLockKey(OTHER_MERCHANT, "ABC123"));
});

test("a duplicate group without a selected owner blocks every candidate", () => {
  const products = pair({ price: 100 }, { price: 9999 });
  const blocked = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC123", products });
  assert.equal(blocked.code, "missing_owner");
  assert.equal(blocked.ownershipRequired, true);
  assert.equal(blocked.passesOwnership, false);
  assert.equal(blocked.admittedProductId, "");
  assert.deepEqual(blocked.blockedProductIds, ["product-a", "product-b"]);
  assert.equal(blocked.products.every((row) => row.passesOwnership === false), true);
  const cheap = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products: pair({ price: 1 }, { price: 2 }),
  });
  assert.equal(cheap.candidateFingerprint, blocked.candidateFingerprint);
  assert.equal(cheap.code, "missing_owner");
});

test("the selected vendor passes only the ownership check and the other vendor stays blocked", () => {
  const products = pair();
  const ownership = selectedRecord(products, { productId: "product-a", vendorId: "vendor-a" });
  const owner = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products,
    ownership,
    productId: "product-a",
  });
  const sibling = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products,
    ownership,
    productId: "product-b",
  });
  assert.equal(owner.code, "owner_selected");
  assert.equal(owner.passesOwnership, true);
  assert.equal(owner.ownershipOnly, true);
  assert.equal(owner.syncEligible, false);
  assert.equal(owner.eligibilityChecked, false);
  assert.equal(owner.authorizesWrite, false);
  assert.equal(owner.authorizesSend, false);
  assert.equal(owner.authorizesPut, false);
  assert.equal(owner.authorizesRetry, false);
  assert.equal(sibling.code, "not_owner");
  assert.equal(sibling.passesOwnership, false);
  assert.equal(sibling.admittedProductId, "product-a");
  assert.equal(sibling.products.length, 2);
  assert.equal(sibling.products.find((row) => row.productId === "product-b").passesOwnership, false);
  assert.equal(sibling.transfersRemoteProductId, false);
  assert.equal(sibling.deletesRemoteProduct, false);
  assert.equal(sibling.recreatesRemoteProduct, false);
  assert.equal(sibling.publishesProduct, false);
  assert.throws(() => {
    owner.authorizesWrite = true;
  });
});

test("a vendor id that does not match createdBy._id blocks the group", () => {
  const products = [
    product("product-a", "vendor-a", "ABC123", { vendorId: "vendor-b", vendorName: "Vendor A" }),
    product("product-b", "vendor-b", "ABC123"),
  ];
  const mismatched = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC123", products });
  assert.equal(mismatched.code, "vendor_identity_mismatch");
  assert.equal(mismatched.passesOwnership, false);
  const stored = selectedRecord(pair(), { productId: "product-a", vendorId: "vendor-a" });
  stored.ownerVendorId = "vendor-b";
  const staleVendor = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products: pair(),
    ownership: stored,
    productId: "product-a",
  });
  assert.equal(staleVendor.code, "vendor_identity_mismatch");
  assert.equal(staleVendor.passesOwnership, false);
  assert.equal(staleVendor.products.length, 2);
});

test("candidate changes and ownership versions invalidate selections and previews", () => {
  const products = pair();
  const ownership = selectedRecord(products, { productId: "product-a", vendorId: "vendor-a" }, 2);
  const current = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC123", products, ownership, productId: "product-a" });
  assert.equal(current.passesOwnership, true);
  const bound = ownershipPreviewBinding(current);
  assert.equal(verifyOwnershipBinding(current, bound).valid, true);
  assert.equal(verifyOwnershipBinding(current, bound).syncEligible, false);
  assert.equal(verifyOwnershipBinding(current, { ...bound, version: 1 }).code, "stale_ownership_version");
  const grown = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products: [...products, product("product-c", "vendor-c", "ABC123")],
    ownership,
    productId: "product-a",
  });
  assert.equal(grown.code, "stale_candidate_set");
  assert.equal(grown.stale, true);
  assert.equal(grown.passesOwnership, false);
  assert.equal(grown.products.every((row) => row.passesOwnership === false), true);
  assert.equal(verifyOwnershipBinding(grown, bound).code, "stale_candidate_set");
  ownership.candidateFingerprint = "a".repeat(64);
  const rewritten = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC123", products, ownership });
  assert.equal(rewritten.code, "stale_candidate_set");
});

test("stored remote ids stay on their products and a conflicting link blocks selection", () => {
  const linkedOwner = pair({ giniProductId: "100" }, {});
  const owner = selectedRecord(linkedOwner, { productId: "product-a", vendorId: "vendor-a" });
  const admitted = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products: linkedOwner,
    ownership: owner,
    productId: "product-a",
  });
  assert.equal(admitted.passesOwnership, true);
  assert.deepEqual(admitted.preservedRemoteIds, [{ productId: "product-a", giniProductId: "100" }]);
  assert.equal(admitted.transfersRemoteProductId, false);
  const otherLinked = pair({}, { giniProductId: "200" });
  const wrongOwner = selectedRecord(otherLinked, { productId: "product-a", vendorId: "vendor-a" });
  const conflict = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products: otherLinked,
    ownership: wrongOwner,
  });
  assert.equal(conflict.code, "remote_link_conflict");
  assert.equal(conflict.manualReconciliationRequired, true);
  assert.equal(conflict.passesOwnership, false);
  assert.deepEqual(conflict.preservedRemoteIds, [{ productId: "product-b", giniProductId: "200" }]);
  const both = pair({ giniProductId: "100" }, { giniProductId: "200" });
  const bothRecord = selectedRecord(both, { productId: "product-a", vendorId: "vendor-a" });
  const split = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC123", products: both, ownership: bothRecord });
  assert.equal(split.code, "remote_link_conflict");
  assert.deepEqual(split.preservedRemoteIds, [
    { productId: "product-a", giniProductId: "100" },
    { productId: "product-b", giniProductId: "200" },
  ]);
  assert.equal(split.transfersRemoteProductId, false);
  assert.equal(split.deletesRemoteProduct, false);
  assert.equal(split.recreatesRemoteProduct, false);
  assert.equal(split.publishesProduct, false);
});

test("distinct products and variant families cannot use duplicate-listing ownership", () => {
  const products = pair();
  const base = selectedRecord(products, { productId: "product-a", vendorId: "vendor-a" });
  const distinct = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products,
    ownership: { ...base, relationship: "distinct_products", status: "selected" },
    productId: "product-a",
  });
  const family = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "ABC123",
    products,
    ownership: { ...base, relationship: "variant_family", status: "variant_deferred", ownerProductId: "", ownerVendorId: "" },
    productId: "product-a",
  });
  assert.equal(distinct.code, "distinct_products");
  assert.equal(distinct.passesOwnership, false);
  assert.equal(family.code, "variant_family");
  assert.equal(family.passesOwnership, false);
  assert.equal(family.syncEligible, false);
});

test("an unchanged unique SKU does not need an owner record", () => {
  const only = [product("product-a", "vendor-a", "UNIQUE-1", { giniProductId: "55" })];
  const resolved = resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "unique-1", products: only, productId: "product-a" });
  assert.equal(resolved.code, "unique_sku");
  assert.equal(resolved.ownershipRequired, false);
  assert.equal(resolved.passesOwnership, true);
  assert.equal(resolved.syncEligible, false);
  assert.equal(resolved.version, 0);
  assert.deepEqual(resolved.preservedRemoteIds, [{ productId: "product-a", giniProductId: "55" }]);
  const foreign = selectedRecord(pair(), { productId: "product-a", vendorId: "vendor-a" });
  const stillUnique = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "UNIQUE-1",
    products: only,
    ownership: foreign,
  });
  assert.equal(stillUnique.code, "unique_sku");
  assert.equal(stillUnique.passesOwnership, true);
});

test("transaction support and an active send fail closed, and a clear check still does not save", () => {
  assert.equal(assessOwnershipTransactionSupport({ standalone: true, setName: "brownstore-rs" }).code, "transaction_unsupported");
  assert.equal(assessOwnershipTransactionSupport(replicaHello()).started, false);
  const products = pair();
  const ownership = selectedRecord(products, { productId: "product-a", vendorId: "vendor-a" }, 3);
  const unsupported = assessOwnershipSavePreconditions({
    hello: { standalone: true },
    activeSends: [],
    merchantId: MERCHANT,
    sku: "ABC123",
    expectedVersion: 3,
    ownership,
    products,
  });
  assert.equal(unsupported.code, "transaction_unsupported");
  assert.equal(unsupported.preconditionsMet, false);
  assert.equal(unsupported.writes, 0);
  const sending = assessOwnershipSavePreconditions({
    hello: replicaHello(),
    activeSends: [{ merchantId: MERCHANT, sku: "AbC123", active: true, kind: "price" }],
    merchantId: MERCHANT,
    sku: "ABC123",
    expectedVersion: 3,
    ownership,
    products,
  });
  assert.equal(sending.code, "ownership_send_in_progress");
  assert.equal(sending.executed, false);
  const legacyLock = assessOwnershipSavePreconditions({
    hello: replicaHello(),
    activeSends: [{ skuKey: "abc123", active: true }],
    merchantId: MERCHANT,
    sku: "ABC123",
    expectedVersion: 3,
    ownership,
    products,
  });
  assert.equal(legacyLock.code, "ownership_send_in_progress");
  const otherMerchant = assessOwnershipSavePreconditions({
    hello: replicaHello(),
    activeSends: [{ merchantId: OTHER_MERCHANT, skuKey: "abc123", active: true }],
    merchantId: MERCHANT,
    sku: "ABC123",
    expectedVersion: 3,
    ownership,
    products,
  });
  assert.equal(otherMerchant.preconditionsMet, true);
  assert.equal(otherMerchant.code, "save_not_enabled");
  assert.equal(otherMerchant.saveEnabled, false);
  assert.equal(otherMerchant.executed, false);
  assert.equal(otherMerchant.writes, 0);
  assert.equal(otherMerchant.indexesCreated, false);
  assert.equal(OWNERSHIP_SAVE_ENABLED, false);
  assert.equal(OWNERSHIP_INDEXES_READY, false);
  const unverified = assessOwnershipSavePreconditions({
    hello: replicaHello(),
    merchantId: MERCHANT,
    sku: "ABC123",
    expectedVersion: 3,
    ownership,
    products,
  });
  assert.equal(unverified.code, "ownership_send_unverified");
  const staleVersion = assessOwnershipSavePreconditions({
    hello: replicaHello(),
    activeSends: [],
    merchantId: MERCHANT,
    sku: "ABC123",
    expectedVersion: 2,
    ownership,
    products,
  });
  assert.equal(staleVersion.code, "stale_ownership_version");
  const activeMutation = assessOwnershipSendGate({
    merchantId: MERCHANT,
    sku: "ABC123",
    ownershipMutation: { merchantId: MERCHANT, skuKey: "abc123", active: true },
  });
  assert.equal(activeMutation.blocked, true);
  assert.equal(activeMutation.code, "ownership_mutation_in_progress");
  assert.equal(activeMutation.authorizesSend, false);
  assert.equal(activeMutation.sendStarted, false);
  const idle = assessOwnershipSendGate({
    merchantId: MERCHANT,
    sku: "ABC123",
    ownershipMutation: { merchantId: MERCHANT, skuKey: "abc123", active: false },
  });
  assert.equal(idle.blocked, false);
  assert.equal(idle.authorizesSend, false);
  assert.equal(assessOwnershipSendGate({ merchantId: MERCHANT, sku: "ABC123" }).code, "ownership_mutation_unverified");
});

test("audit plans are append-only and are not written", () => {
  assert.throws(() => rejectGiniSkuOwnershipAuditMutation(), (error) => error.code === "audit_append_only");
  const products = pair();
  const ownership = selectedRecord(products, { productId: "product-a", vendorId: "vendor-a" });
  const planned = planOwnershipAudit({
    merchantId: MERCHANT,
    skuKey: ownership.skuKey,
    version: 1,
    action: "select",
    relationship: "duplicate_listing",
    ownerProductId: "product-a",
    ownerVendorId: "vendor-a",
    candidateFingerprint: ownership.candidateFingerprint,
    candidates: ownership.candidates,
    administratorId: "admin-1",
    reasonCode: "owner_selected",
  });
  assert.equal(planned.accepted, true);
  assert.equal(planned.saved, false);
  assert.equal(planned.writes, 0);
  assert.equal(planned.updates, 0);
  assert.equal(planned.deletes, 0);
  assert.equal(planned.document.status, "recorded");
  assert.equal(planOwnershipAudit({ operation: "update" }).code, "audit_append_only");
  assert.equal(planOwnershipAudit({ operation: "delete" }).code, "audit_append_only");
  const audit = new GiniSkuOwnershipAudit({
    ...planned.document,
    candidates: ownership.candidates,
    preservedRemoteIds: [],
  });
  assert.equal(audit.validateSync(), undefined);
  audit.isNew = false;
  assert.equal(audit.validateSync(), undefined);
});

test("ownership does not bypass pilots, latches, allowlists, or write gates", () => {
  assert.equal(CREATE_GATE_NAMES.length + NON_CREATE_GATE_NAMES.length, 28);
  assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
  assert.equal(isBlockedCreatePilot(GINI_BLOCKED_CREATE_PILOT.sku, GINI_BLOCKED_CREATE_PILOT.productId), true);
  const products = [
    product(GINI_BLOCKED_CREATE_PILOT.productId, "vendor-a", GINI_BLOCKED_CREATE_PILOT.sku),
    product("product-b", "vendor-b", GINI_BLOCKED_CREATE_PILOT.sku),
  ];
  const ownership = selectedRecord(products, {
    productId: GINI_BLOCKED_CREATE_PILOT.productId,
    vendorId: "vendor-a",
  }, 1, MERCHANT, "11819");
  const blocked = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: "11819",
    products,
    ownership,
    productId: GINI_BLOCKED_CREATE_PILOT.productId,
  });
  assert.equal(blocked.passesOwnership, true);
  assert.equal(blocked.syncEligible, false);
  assert.equal(blocked.authorizesWrite, false);
  assert.equal(blocked.bypassesPilotRestrictions, false);
  assert.equal(blocked.changesWriteGates, false);
  assert.equal(isBlockedCreatePilot("11819", blocked.admittedProductId), true);
  const approved = resolveGiniSkuOwnership({
    merchantId: MERCHANT,
    sku: GINI_APPROVED_CREATE_PIN.sku,
    products: [product(GINI_APPROVED_CREATE_PIN.productId, "vendor-a", GINI_APPROVED_CREATE_PIN.sku)],
    productId: GINI_APPROVED_CREATE_PIN.productId,
  });
  assert.equal(approved.code, "unique_sku");
  assert.equal(approved.authorizesWrite, false);
  assert.equal(approved.syncEligible, false);
});

test("resolver inputs stay unchanged and sender paths call the disabled guard", () => {
  const products = Object.freeze(pair().map((row) => Object.freeze({ ...row, createdBy: Object.freeze({ ...row.createdBy }) })));
  const before = JSON.stringify(products);
  resolveGiniSkuOwnership({ merchantId: MERCHANT, sku: "ABC123", products });
  assert.equal(JSON.stringify(products), before);
  const root = new URL(".", import.meta.url);
  const resolver = fs.readFileSync(new URL("./utils/giniSkuOwnership.js", root), "utf8");
  for (const token of ["performGini", "mongoose.connect", "createIndex(", ".updateOne(", ".insertOne(", ".deleteOne(", "pm2 restart"]) {
    assert.equal(resolver.includes(token), false, token);
  }
  for (const relative of [
    "./services/giniProductUpdate.js",
    "./services/giniSkuCreate.js",
    "./services/giniSyncOne.js",
    "./services/giniSyncAll.js",
    "./services/giniResync.js",
  ]) {
    const source = fs.readFileSync(new URL(relative, root), "utf8");
    assert.equal(source.includes("giniSkuOwnershipGuard"), true, relative);
    assert.equal(source.includes("resolveGiniSkuOwnership"), false, relative);
    assert.equal(source.includes("SKU_OWNERSHIP_GUARD_ENABLED = true"), false, relative);
  }
  const route = fs.readFileSync(new URL("./routes/giniConnection.js", root), "utf8");
  assert.equal(route.includes('get("/platforms/gini/sku-ownership"'), true);
  assert.equal(route.includes('post("/platforms/gini/sku-ownership"'), false);
  assert.equal(route.includes("resolveGiniSkuOwnership"), false);
  for (const relative of ["./models/GiniSkuOwnership.js", "./models/GiniSkuOwnershipAudit.js"]) {
    const source = fs.readFileSync(new URL(relative, root), "utf8");
    assert.equal(source.includes("mongoose.connect"), false, relative);
    assert.equal(source.includes("createIndex("), false, relative);
  }
});
