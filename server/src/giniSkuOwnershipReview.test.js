import assert from "node:assert/strict";
import fs from "node:fs";
import mongoose from "mongoose";
import test from "node:test";
import { GiniSkuCoordination } from "./models/GiniSkuCoordination.js";
import { GiniVariantParentOwner } from "./models/GiniVariantParentOwner.js";
import { GINI_APPROVED_CREATE_PIN, GINI_BLOCKED_CREATE_PILOT, isBlockedCreatePilot } from "./services/giniSkuCreate.js";
import { loadSkuOwnershipCatalog, readSkuOwnershipReview } from "./services/giniSkuOwnershipReview.js";
import { CREATE_GATE_NAMES, NON_CREATE_GATE_NAMES } from "./utils/giniSkuCreateGates.js";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { planSharedSkuCoordination, previewCoordinationClaim } from "./utils/giniSkuCoordination.js";
import { reviewDuplicateSkuGroups } from "./utils/giniSkuOwnershipReview.js";
import { isRegularAdminPlatformBlocked } from "./utils/platformAccess.js";

const MERCHANT = "gini-merchant";
const GROUPS = 1891;

function item(id, vendorId, itemCode, price, quantity) {
  return {
    _id: id,
    itemCode,
    price,
    quantity,
    name: { en: `Product ${itemCode}` },
    createdBy: { _id: vendorId, name: `Vendor ${vendorId}` },
    image: "/logo.png",
  };
}

function duplicateCatalog(count = GROUPS) {
  const products = [];
  for (let index = 0; index < count; index += 1) {
    const sku = `SKU-${String(index).padStart(5, "0")}`;
    products.push(item(`p-${index}-a`, `v-${index}-a`, sku, 1000, 2));
    products.push(item(`p-${index}-b`, `v-${index}-b`, sku.toLowerCase(), 9000, 20));
  }
  products.push(item("unique-1", "vendor-u", "UNIQUE-1", 10, 1));
  return products;
}

function selectedRecord(group, ownerIndex = 1, patch = {}) {
  const owner = group.products[ownerIndex];
  return {
    merchantId: MERCHANT,
    skuKey: group.skuKey,
    relationship: "duplicate_listing",
    status: "selected",
    ownerProductId: owner.productId,
    ownerVendorId: owner.vendorId,
    version: 2,
    candidateFingerprint: group.candidateFingerprint,
    candidates: group.products.map((row) => ({
      productId: row.productId,
      vendorId: row.vendorId,
      giniProductId: row.giniProductId || "",
    })),
    ...patch,
  };
}

function review(extra = {}) {
  return reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products: duplicateCatalog(2),
    ownerships: [],
    remoteLinks: [],
    ...extra,
  });
}

const hello = {
  setName: "brownstore-rs",
  standalone: false,
  logicalSessionTimeoutMinutes: 30,
  maxWireVersion: 21,
  isWritablePrimary: true,
};

test("1891 duplicate groups page without repeating or dropping a SKU", () => {
  const products = duplicateCatalog();
  const seen = [];
  let cursor = "";
  let pages = 0;
  do {
    const page = reviewDuplicateSkuGroups({
      merchantId: MERCHANT,
      products,
      ownerships: [],
      remoteLinks: [],
      cursor,
      pageSize: 20,
    });
    assert.equal(page.pageSize, 20);
    assert.ok(page.groups.length > 0 && page.groups.length <= 20);
    assert.equal(page.preferredCandidate, null);
    assert.equal(page.saveEnabled, false);
    assert.equal(page.groups.some((group) => group.products.some((row) => row.productId === "unique-1")), false);
    seen.push(...page.groups.map((group) => group.skuKey));
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor);
  assert.equal(pages, 95);
  assert.equal(seen.length, GROUPS);
  assert.equal(new Set(seen).size, GROUPS);
  const once = Date.now();
  reviewDuplicateSkuGroups({ merchantId: MERCHANT, products, ownerships: [], remoteLinks: [] });
  assert.ok(Date.now() - once < 1000);
  const first = reviewDuplicateSkuGroups({ merchantId: MERCHANT, products, ownerships: [], remoteLinks: [] });
  assert.equal(first.counts.unresolved, GROUPS);
  assert.equal(first.groups[0].products.every((row) => row.passesOwnership === false), true);
  const prices = first.groups[0].products.map((row) => row.price);
  assert.equal(Math.min(...prices) < Math.max(...prices), true);
});

test("search, filters, normalization, and merchant scope stay exact", () => {
  const products = [
    item("product-a", "vendor-a", "ABC 123", 100, 1),
    item("product-b", "vendor-b", "abc-123", 900, 8),
    item("product-c", "vendor-c", "ABC123", 50, 3),
    item("other-a", "other-a", "OTHER", 10, 1),
  ];
  const page = reviewDuplicateSkuGroups({ merchantId: MERCHANT, products, ownerships: [], remoteLinks: [] });
  assert.equal(page.duplicateGroups, 1);
  assert.equal(page.groups[0].skuKey, "abc-123");
  assert.deepEqual(page.groups[0].products.map((row) => row.productId), ["product-a", "product-b"]);
  const byProduct = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products,
    ownerships: [],
    remoteLinks: [],
    search: "product-b",
  });
  assert.equal(byProduct.groups.length, 1);
  const byVendor = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products,
    ownerships: [],
    remoteLinks: [],
    search: "vendor-a",
  });
  assert.equal(byVendor.groups[0].skuKey, "abc-123");
  const base = page.groups[0];
  const selected = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products,
    ownerships: [selectedRecord(base)],
    remoteLinks: [],
    filter: "selected",
  });
  assert.equal(selected.groups.length, 1);
  assert.equal(selected.groups[0].products.find((row) => row.productId === "product-b").passesOwnership, true);
  assert.equal(selected.groups[0].products.find((row) => row.productId === "product-a").passesOwnership, false);
  assert.equal(selected.groups[0].syncEligible, false);
  assert.equal(selected.groups[0].authorizesWrite, false);
  const otherMerchant = reviewDuplicateSkuGroups({
    merchantId: "other-merchant",
    products,
    ownerships: [selectedRecord(base)],
    remoteLinks: [],
  });
  assert.equal(otherMerchant.groups[0].filterClass, "unresolved");
  const distinct = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products,
    ownerships: [selectedRecord(base, 0, { relationship: "distinct_products", status: "unresolved", ownerProductId: "", ownerVendorId: "" })],
    remoteLinks: [],
    filter: "distinct_products",
  });
  assert.equal(distinct.groups[0].code, "distinct_products");
  assert.equal(distinct.groups[0].products.every((row) => row.passesOwnership === false), true);
  const family = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products,
    ownerships: [selectedRecord(base, 0, { relationship: "variant_family", status: "variant_deferred", ownerProductId: "", ownerVendorId: "" })],
    remoteLinks: [],
    filter: "variant_family",
  });
  assert.equal(family.groups[0].code, "variant_family");
});

test("missing evidence is not inferred and remote ids are not transferred", () => {
  const products = duplicateCatalog(1);
  const hidden = reviewDuplicateSkuGroups({ merchantId: MERCHANT, products, ownerships: null, remoteLinks: null });
  assert.equal(hidden.ownershipEvidence, "unavailable");
  assert.equal(hidden.linkEvidence, "unavailable");
  assert.equal(hidden.counts.unresolved, null);
  assert.equal(hidden.counts.selected, null);
  assert.equal(hidden.groups[0].filterClass, "unverified");
  assert.equal(hidden.groups[0].products.every((row) => row.giniLinkStatus === "unavailable"), true);
  assert.equal(hidden.groups[0].products.every((row) => row.passesOwnership === false), true);
  const refused = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products,
    ownerships: null,
    remoteLinks: null,
    filter: "selected",
  });
  assert.equal(refused.code, "ownership_evidence_unavailable");
  assert.equal(refused.groups.length, 0);
  const linked = review({
    products,
    remoteLinks: [
      { productId: "p-0-a", giniProductId: "100" },
      { productId: "p-0-b", giniProductId: "200" },
    ],
    ownerships: [],
  });
  assert.equal(linked.groups[0].code, "remote_link_conflict");
  assert.deepEqual(linked.groups[0].preservedRemoteIds, [
    { productId: "p-0-a", giniProductId: "100" },
    { productId: "p-0-b", giniProductId: "200" },
  ]);
  assert.equal(linked.groups[0].transfersRemoteProductId, false);
  const before = JSON.stringify(products);
  reviewDuplicateSkuGroups({ merchantId: MERCHANT, products, ownerships: [], remoteLinks: [] });
  assert.equal(JSON.stringify(products), before);
});

test("stale ownership, pilots, latches, and write gates stay closed", () => {
  const products = [
    item(GINI_BLOCKED_CREATE_PILOT.productId, "vendor-a", "11819", 100, 1),
    item("product-b", "vendor-b", "11819", 50, 9),
  ];
  const open = reviewDuplicateSkuGroups({ merchantId: MERCHANT, products, ownerships: [], remoteLinks: [] });
  const record = selectedRecord(open.groups[0], 0, { version: 4 });
  const current = reviewDuplicateSkuGroups({ merchantId: MERCHANT, products, ownerships: [record], remoteLinks: [] });
  assert.equal(current.groups[0].version, 4);
  assert.equal(current.groups[0].syncEligible, false);
  assert.equal(current.groups[0].authorizesWrite, false);
  assert.equal(isBlockedCreatePilot("11819", current.groups[0].storedOwnerProductId), true);
  const stale = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products: [...products, item("product-c", "vendor-c", "11819", 1, 1)],
    ownerships: [record],
    remoteLinks: [],
  });
  assert.equal(stale.groups[0].code, "stale_candidate_set");
  assert.equal(stale.groups[0].products.every((row) => row.passesOwnership === false), true);
  const approved = reviewDuplicateSkuGroups({
    merchantId: MERCHANT,
    products: [item(GINI_APPROVED_CREATE_PIN.productId, "vendor-a", GINI_APPROVED_CREATE_PIN.sku, 3750, 13)],
    ownerships: [],
    remoteLinks: [],
  });
  assert.equal(approved.duplicateGroups, 0);
  assert.equal(CREATE_GATE_NAMES.length + NON_CREATE_GATE_NAMES.length, 28);
  assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
});

test("ownership mutations and sends share one atomic claim", () => {
  assert.equal(mongoose.connection.readyState, 0);
  assert.equal(GiniSkuCoordination.schema.options.autoIndex, false);
  assert.equal(GiniSkuCoordination.schema.options.autoCreate, false);
  const index = GiniSkuCoordination.schema.indexes().find((entry) => entry[1].name === "merchant_sku_coordination_unique");
  assert.equal(index[1].unique, true);
  assert.equal(GiniVariantParentOwner.schema.path("merchantId"), undefined);
  const locked = planSharedSkuCoordination({
    hello,
    merchantId: MERCHANT,
    sku: "ABC123",
    purpose: "send",
    lockChecked: true,
  });
  assert.equal(locked.code, "lock_check_insufficient");
  assert.equal(locked.executed, false);
  const token = "ownership-claim-001";
  const save = planSharedSkuCoordination({
    hello,
    merchantId: MERCHANT,
    sku: "ABC123",
    purpose: "ownership_mutation",
    expectedEpoch: 0,
    expectedOwnershipVersion: 2,
    nextOwnershipVersion: 3,
    holderToken: token,
  });
  const send = planSharedSkuCoordination({
    hello,
    merchantId: MERCHANT,
    sku: "ABC123",
    purpose: "send",
    expectedEpoch: 0,
    expectedOwnershipVersion: 2,
    holderToken: token,
  });
  assert.equal(save.operation, "findOneAndUpdate");
  assert.equal(send.operation, "findOneAndUpdate");
  assert.deepEqual(save.filter, send.filter);
  assert.equal(save.executed, false);
  assert.equal(save.writes, 0);
  assert.equal(save.authorizesSend, false);
  const state = { merchantId: MERCHANT, skuKey: "abc123", epoch: 0, holder: "", ownershipVersion: 2 };
  const first = previewCoordinationClaim(state, save);
  assert.equal(first.matched, true);
  assert.equal(first.persisted, false);
  assert.equal(first.next.ownershipVersion, 3);
  assert.equal(first.next.holder, "ownership_mutation");
  const second = previewCoordinationClaim(first.next, send);
  assert.equal(second.matched, false);
  assert.equal(second.code, "coordination_conflict");
  assert.equal(planSharedSkuCoordination({ hello: { standalone: true }, merchantId: MERCHANT, sku: "ABC123", purpose: "send", expectedEpoch: 0, expectedOwnershipVersion: 2, holderToken: token }).code, "transaction_unsupported");
});

test("the admin read stays disconnected, read-only, and separate from variant ownership", async () => {
  const loaded = await loadSkuOwnershipCatalog();
  assert.equal(loaded.connected, false);
  assert.equal(loaded.products, null);
  assert.equal(mongoose.connection.readyState, 0);
  const page = await readSkuOwnershipReview({ merchantId: MERCHANT, filter: "unresolved" }, {
    loadCatalog: async () => ({ merchantId: MERCHANT, products: duplicateCatalog(1), ownerships: [], remoteLinks: [] }),
  });
  assert.equal(page.groups.length, 1);
  assert.equal(page.saveEnabled, false);
  const route = fs.readFileSync(new URL("./routes/giniConnection.js", import.meta.url), "utf8");
  const admin = fs.readFileSync(new URL("./routes/admin.js", import.meta.url), "utf8");
  assert.equal(route.includes('get("/platforms/gini/sku-ownership"'), true);
  assert.equal(route.includes('post("/platforms/gini/sku-ownership"'), false);
  assert.ok(admin.indexOf("adminRouter.use(requireAdmin)") < admin.indexOf("adminRouter.use(giniConnectionRouter)"));
  assert.equal(isRegularAdminPlatformBlocked("GET", "/platforms/gini/sku-ownership"), true);
  const service = fs.readFileSync(new URL("./services/giniSkuOwnershipReview.js", import.meta.url), "utf8");
  assert.ok(service.indexOf("readyState") < service.indexOf("Product.find"));
  for (const token of ["createIndex(", ".insertOne(", ".updateOne(", ".deleteOne(", "performGini"]) {
    assert.equal(service.includes(token), false, token);
  }
  const panel = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniSkuOwnershipPage.jsx", import.meta.url), "utf8");
  const variant = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniVariantSyncPanel.jsx", import.meta.url), "utf8");
  assert.equal(panel.includes("Save is off"), true);
  assert.equal(panel.includes("Persistence is not enabled yet"), true);
  assert.equal(panel.includes("defaultChecked"), false);
  assert.equal(panel.includes("type=\"radio\""), true);
  assert.equal(variant.includes("GiniSkuOwnershipPage"), false);
  assert.equal(review().code, "ok");
});
