import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { emptyCatalogBlocks } from "./utils/catalogBlocks.js";
import { giniSkuKey } from "./utils/giniSyncOnePlan.js";
import { emptyInactiveSets } from "./utils/platformEligibility.js";
import { PREFLIGHT_BATCH_SIZE, runChangedUpdatePreflight } from "./utils/giniChangedUpdatePreflight.js";
import {
  accumulateOwnershipVerification,
  assertOwnerScanComplete,
  classifyOwnershipCandidate,
  createOwnerIndex,
  emptyOwnershipVerification,
  isMultiColorVariant,
  newlyDiscoveredSameVendorDuplicate,
  observeNormalizedOwner,
  ownershipVerificationReport,
  parentOwnerIndex,
  sameVendorDuplicateDiagnostic,
} from "./utils/giniChangedUpdateOwnershipVerification.js";
import { parseOwnershipVerificationArgs } from "./scripts/giniChangedUpdateOwnershipVerification.js";

const PRODUCT_ID = "6adcf9b39dedbaa3dd56914a";

function eligibility() {
  return {
    partnerActive: true,
    inactive: emptyInactiveSets(),
    catalogBlocks: emptyCatalogBlocks(),
    taxonomyByCollection: new Map([["col-acne", { categoryId: "1", subcategoryId: "10" }]]),
  };
}

function product(extra = {}) {
  return {
    _id: extra._id || PRODUCT_ID,
    ibsherId: extra.ibsherId || "ibs-1035",
    itemCode: extra.itemCode || "1035-BLUE",
    name: { en: "Acne Patch", ar: "لصقات", ku: "پەچە" },
    description: { en: "English description.", ar: "وصف عربي للمنتج", ku: "وەسف" },
    price: extra.price === undefined ? 2500 : extra.price,
    discountPrice: 0,
    brand: { _id: "brand-cosrx", name: "COSRX" },
    category: { _id: "cat-beauty", name: { en: "Beauty" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin" } },
    collectionName: { _id: "col-acne", name: { en: "Acne" } },
    createdBy: extra.createdBy || { _id: "vendor-1" },
    isActive: extra.isActive !== false,
    variants: extra.variants || [
      {
        color: { en: "blue" },
        images: [{ url: "/uploads/products/patch.webp", isMain: true }],
        sizes: [{ size: "one", stockQuantity: extra.stock === undefined ? 20 : extra.stock }],
      },
    ],
  };
}

function rowFor(doc, { price = 2500, quantity = 20, hash = "preserved-hash", ownerRows, protectedVariantSkuKeys } = {}) {
  return classifyOwnershipCandidate({
    send: {
      _id: `send-${doc?._id || "missing"}`,
      productId: String(doc?._id || "missing-product"),
      sku: doc?.itemCode || "1035-BLUE",
      skuKey: giniSkuKey(doc?.itemCode || "1035-BLUE"),
      giniProductId: "602394",
      payloadHash: hash,
      createPayloadHash: hash,
    },
    product: doc,
    creates: doc ? [{
      classification: "CREATED",
      skuKey: giniSkuKey(doc.itemCode),
      giniProductId: "602394",
      payloadHash: hash,
      giniPrice: price,
      quantity,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }] : [],
    audits: [],
    rules: [],
    eligibility: eligibility(),
    ownerRows: ownerRows || (doc ? [{ _id: doc._id, itemCode: doc.itemCode }] : []),
    protectedVariantSkuKeys,
  });
}

function ownersOf(rows) {
  return rows.map((row) => ({ id: String(row._id), vendorId: String(row.createdBy?._id || row.createdBy || "") }));
}

test("case, whitespace, and hyphen variants are one SKU with separate product ids", () => {
  const state = emptyOwnershipVerification();
  const row = rowFor(product(), { price: 2250 });
  assert.equal(row.candidate, "local_price");
  assert.equal(row.duplicateOwnership, "unresolved");
  const index = createOwnerIndex([row.skuKey]);
  observeNormalizedOwner(index, product());
  observeNormalizedOwner(index, product({ _id: "other-1", itemCode: " 1035 blue ", createdBy: { _id: "vendor-2" } }));
  observeNormalizedOwner(index, product({ _id: "other-2", itemCode: "UNRELATED", ibsherId: "ibs-other" }));
  const owners = index.owners.get("1035-blue");
  assert.equal(owners.length, 2);
  assert.equal(index.owners.has(giniSkuKey("UNRELATED")), false);
  accumulateOwnershipVerification(state, row, owners);
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 1);
  assert.equal(report.mutuallyExclusive.alreadyProvenDuplicates, 0);
  assert.equal(report.mutuallyExclusive.verifiedUniqueOwnership, 0);
  assert.equal(report.overlapping.multiVendorConflicts, 1);
  assert.equal(report.overlapping.sameVendorDuplicateItemCodes, 0);
  assert.equal(report.candidatesPassingLocalChecksAndUniqueOwnership, 0);
  assert.equal(report.updateAuthorization, false);
});

test("the same vendor sharing a normalized SKU is a duplicate and is not a second color", () => {
  const state = emptyOwnershipVerification();
  const doc = product({ _id: "same-1", itemCode: "SKU-77" });
  const row = rowFor(doc, { price: 2250, ownerRows: [{ _id: "same-1", itemCode: "SKU-77" }] });
  assert.equal(row.duplicateOwnership, "unresolved");
  assert.equal(row.multiColor, false);
  const owners = ownersOf([
    doc,
    product({ _id: "same-2", itemCode: "sku-77", createdBy: { _id: "vendor-1" } }),
  ]);
  accumulateOwnershipVerification(state, row, owners);
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 1);
  assert.equal(report.overlapping.sameVendorDuplicateItemCodes, 1);
  assert.equal(report.overlapping.multiVendorConflicts, 0);
  assert.equal(report.overlapping.multiColorVariants, 0);
});

test("an exact indexed duplicate stays already proven and is not counted again", () => {
  const state = emptyOwnershipVerification();
  const doc = product({ _id: "dup-1", itemCode: "SKU-5" });
  const row = rowFor(doc, {
    price: 2250,
    ownerRows: [
      { _id: "dup-1", itemCode: "SKU-5" },
      { _id: "dup-2", itemCode: "sku-5" },
    ],
  });
  assert.equal(row.duplicateOwnership, "duplicate");
  assert.equal(row.locallyBlocked, true);
  assert.ok(row.blockers.includes("duplicate_brownstore_sku"));
  accumulateOwnershipVerification(state, row, ownersOf([
    doc,
    product({ _id: "dup-2", itemCode: " sku-5 ", createdBy: "vendor-9" }),
  ]));
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.alreadyProvenDuplicates, 1);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 0);
  assert.equal(report.overlapping.multiVendorConflicts, 1);
  assert.equal(report.candidatesPassingLocalChecksAndUniqueOwnership, 0);
});

test("one product with two colors keeps a single owner", () => {
  const colors = [
    {
      color: { en: "blue" },
      images: [{ url: "/uploads/products/patch.webp", isMain: true }],
      sizes: [{ size: "one", stockQuantity: 20 }],
    },
    {
      color: { en: "green" },
      images: [{ url: "/uploads/products/patch.webp", isMain: true }],
      sizes: [{ size: "one", stockQuantity: 4 }],
    },
  ];
  const doc = product({ _id: "color-1", itemCode: "COLOR-1", variants: colors });
  assert.equal(isMultiColorVariant(doc), true);
  const row = rowFor(doc, { price: 2250 });
  assert.equal(row.multiColor, true);
  assert.equal(row.duplicateOwnership, "unresolved");
  assert.equal(row.locallyBlocked, true);
  const state = emptyOwnershipVerification();
  accumulateOwnershipVerification(state, row, ownersOf([doc]));
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.verifiedUniqueOwnership, 1);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 0);
  assert.equal(report.overlapping.multiColorVariants, 1);
  assert.equal(report.overlapping.multiVendorConflicts, 0);
  assert.equal(report.candidatesPassingLocalChecksAndUniqueOwnership, 0);
});

test("a repeated product id is one owner, and a protected parent is not authorized", () => {
  const doc = product({ _id: "own-1", itemCode: "OWN-1" });
  const index = createOwnerIndex([giniSkuKey("OWN-1")]);
  observeNormalizedOwner(index, doc);
  observeNormalizedOwner(index, { ...doc });
  assert.equal(index.owners.get(giniSkuKey("OWN-1")).length, 1);
  const unique = rowFor(doc, { price: 2250 });
  const protectedRow = rowFor(product({ _id: "prot-1", itemCode: "PROT-1" }), {
    price: 2250,
    protectedVariantSkuKeys: new Set([giniSkuKey("PROT-1")]),
  });
  assert.ok(protectedRow.blockers.includes("variant_parent_protected"));
  const state = emptyOwnershipVerification();
  accumulateOwnershipVerification(state, unique, index.owners.get(giniSkuKey("OWN-1")));
  accumulateOwnershipVerification(state, protectedRow, ownersOf([product({ _id: "prot-1", itemCode: "PROT-1" })]));
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.verifiedUniqueOwnership, 2);
  assert.equal(report.candidatesPassingLocalChecksAndUniqueOwnership, 1);
  assert.equal(report.overlapping.protectedVariantParents, 1);
  assert.equal(report.updateAuthorization, false);
  assert.equal(JSON.stringify(report).includes("updateEligible"), false);
});

test("a parent owner record naming another product id is a conflict, not a color split", () => {
  const doc = product({ _id: "parent-self", itemCode: "PARENT-1" });
  const row = rowFor(doc, { price: 2250 });
  const parents = parentOwnerIndex([{ skuKey: "parent-1", productId: "someone-else", vendorId: "vendor-9", status: "verified_remote" }]);
  const state = emptyOwnershipVerification();
  accumulateOwnershipVerification(state, row, ownersOf([doc]), parents.get(row.skuKey));
  const matched = parentOwnerIndex([{ skuKey: row.skuKey, productId: doc._id, status: "verified_remote" }]);
  accumulateOwnershipVerification(emptyOwnershipVerification(), row, ownersOf([doc]), matched.get(row.skuKey));
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 1);
  assert.equal(report.overlapping.parentSkuOwnerConflicts, 1);
  assert.equal(report.overlapping.multiColorVariants, 0);
  assert.equal(report.overlapping.multiVendorConflicts, 0);
  assert.equal(report.candidatesPassingLocalChecksAndUniqueOwnership, 0);
});

test("no observed owner stays unresolved, and a missing vendor id is not called a shared vendor", () => {
  const doc = product({ _id: "wait-1", itemCode: "WAIT-1" });
  const unresolved = rowFor(doc, { price: 2250 });
  const unverified = rowFor(product({ _id: "ven-1", itemCode: "VEN-1" }), { price: 2250 });
  const state = emptyOwnershipVerification();
  accumulateOwnershipVerification(state, unresolved, []);
  accumulateOwnershipVerification(state, unverified, [
    { id: "ven-1", vendorId: "vendor-1" },
    { id: "ven-2", vendorId: "" },
  ]);
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.ownershipStillUnresolved, 1);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 1);
  assert.equal(report.overlapping.vendorUnverifiedDuplicates, 1);
  assert.equal(report.overlapping.sameVendorDuplicateItemCodes, 0);
  assert.equal(report.mutuallyExclusive.verifiedUniqueOwnership, 0);
});

test("hash-only and missing-product rows stay outside the ownership totals", () => {
  const state = emptyOwnershipVerification();
  const hashOnly = rowFor(product({ _id: "hash-1", itemCode: "HASH-1" }), { price: 2500, quantity: 20, hash: "old-full-hash" });
  const missing = rowFor(null, { hash: "orphan-hash" });
  assert.equal(hashOnly.candidate, "hash_only");
  assert.equal(missing.missingProduct, true);
  accumulateOwnershipVerification(state, hashOnly, ownersOf([product({ _id: "hash-1", itemCode: "HASH-1" })]));
  accumulateOwnershipVerification(state, missing, []);
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.totalCandidates, 0);
  assert.equal(report.reconciled, true);
});

test("exclusive ownership counts reconcile and local-check passes are a subset", () => {
  const state = emptyOwnershipVerification();
  const proven = rowFor(product({ _id: "mix-dup", itemCode: "MIX-DUP" }), {
    price: 2250,
    ownerRows: [
      { _id: "mix-dup", itemCode: "MIX-DUP" },
      { _id: "mix-dup-2", itemCode: "mix-dup" },
    ],
  });
  const discovered = rowFor(product({ _id: "mix-new", itemCode: "MIX-NEW" }), { price: 2250 });
  const unique = rowFor(product({ _id: "mix-ok", itemCode: "MIX-OK" }), { price: 2250 });
  const waiting = rowFor(product({ _id: "mix-wait", itemCode: "MIX-WAIT" }), { price: 2250 });
  accumulateOwnershipVerification(state, proven, ownersOf([
    product({ _id: "mix-dup", itemCode: "MIX-DUP", createdBy: "vendor-1" }),
    product({ _id: "mix-dup-2", itemCode: "mix-dup", createdBy: "vendor-1" }),
  ]));
  accumulateOwnershipVerification(state, discovered, ownersOf([
    product({ _id: "mix-new", itemCode: "MIX-NEW", createdBy: "vendor-1" }),
    product({ _id: "mix-new-2", itemCode: "mix-new", createdBy: "vendor-2" }),
  ]));
  accumulateOwnershipVerification(state, unique, ownersOf([product({ _id: "mix-ok", itemCode: "MIX-OK" })]));
  accumulateOwnershipVerification(state, waiting, []);
  accumulateOwnershipVerification(state, rowFor(product({ _id: "mix-hash", itemCode: "MIX-HASH" }), { hash: "old-full-hash" }), []);
  const report = ownershipVerificationReport(state);
  const exclusive = report.mutuallyExclusive;
  assert.equal(exclusive.alreadyProvenDuplicates + exclusive.newlyDiscoveredDuplicates + exclusive.verifiedUniqueOwnership + exclusive.ownershipStillUnresolved, exclusive.totalCandidates);
  assert.equal(report.reconciled, true);
  assert.equal(report.overlapping.duplicateShapesReconciled, true);
  assert.equal(exclusive.totalCandidates, 4);
  assert.equal(report.candidatesPassingLocalChecksAndUniqueOwnership, 1);
  assert.ok(report.candidatesPassingLocalChecksAndUniqueOwnership <= exclusive.verifiedUniqueOwnership);
});

test("missing, repeated, and malformed ids cannot become verified unique ownership", () => {
  const valid = "aaaaaaaaaaaaaaaaaaaaaaaa";
  const index = createOwnerIndex(["sku-1"], (id) => /^[a-f0-9]{24}$/.test(id));
  observeNormalizedOwner(index, { itemCode: "SKU-1" });
  observeNormalizedOwner(index, { _id: { bad: true }, itemCode: "SKU-1" });
  observeNormalizedOwner(index, { _id: valid, itemCode: "SKU-1" });
  observeNormalizedOwner(index, { _id: valid, itemCode: " sku-1 " });
  assert.equal(index.unreadable.has("sku-1"), true);
  assert.equal(index.owners.get("sku-1").length, 1);
  const state = emptyOwnershipVerification();
  accumulateOwnershipVerification(state, {
    candidate: "local_price",
    productId: valid,
    skuKey: "sku-1",
    locallyBlocked: false,
    duplicateOwnership: "unresolved",
    blockers: [],
  }, index.owners.get("sku-1"), null, { unreadable: true });
  assert.equal(state.verifiedUniqueOwnership, 0);
  assert.equal(state.ownershipStillUnresolved, 1);
  assert.equal(state.candidatesPassingLocalChecksAndUniqueOwnership, 0);

  const conflicted = createOwnerIndex(["sku-2"], (id) => /^[a-f0-9]{24}$/.test(id));
  observeNormalizedOwner(conflicted, { _id: valid, itemCode: "SKU-2" });
  observeNormalizedOwner(conflicted, { _id: "bbbbbbbbbbbbbbbbbbbbbbbb", itemCode: "SKU-2" });
  observeNormalizedOwner(conflicted, { itemCode: "SKU-2" });
  const duplicate = emptyOwnershipVerification();
  accumulateOwnershipVerification(duplicate, {
    candidate: "local_price",
    productId: valid,
    skuKey: "sku-2",
    locallyBlocked: false,
    duplicateOwnership: "unresolved",
    blockers: [],
  }, conflicted.owners.get("sku-2"), null, { unreadable: true });
  assert.equal(duplicate.newlyDiscoveredDuplicates, 1);
  assert.equal(duplicate.verifiedUniqueOwnership, 0);

  const open = createOwnerIndex(["sku-1"]);
  assert.throws(() => assertOwnerScanComplete(open), (error) => error.code === "owner_scan_incomplete");
  open.complete = true;
  assert.doesNotThrow(() => assertOwnerScanComplete(open));
});

test("the same-vendor diagnostic reports one newly discovered duplicate and fails closed otherwise", () => {
  const doc = product({ _id: "b-product", itemCode: "SKU-77", createdBy: { _id: "vendor-1" } });
  const other = product({ _id: "a-product", itemCode: " sku-77 ", createdBy: { _id: "vendor-1" } });
  const row = rowFor(doc, { price: 2250, ownerRows: [{ _id: doc._id, itemCode: doc.itemCode }] });
  assert.equal(row.duplicateOwnership, "unresolved");
  const index = createOwnerIndex([row.skuKey]);
  index.keepItemCodes = true;
  observeNormalizedOwner(index, doc);
  observeNormalizedOwner(index, other);
  observeNormalizedOwner(index, { ...doc });
  const owners = index.owners.get(row.skuKey);
  assert.equal(owners.length, 2);
  assert.equal(owners.some((owner) => Object.prototype.hasOwnProperty.call(owner, "itemCode")), true);
  const plain = createOwnerIndex([row.skuKey]);
  observeNormalizedOwner(plain, doc);
  assert.equal(Object.prototype.hasOwnProperty.call(plain.owners.get(row.skuKey)[0], "itemCode"), false);

  const state = emptyOwnershipVerification();
  accumulateOwnershipVerification(state, row, owners);
  const match = newlyDiscoveredSameVendorDuplicate(row, owners);
  const report = ownershipVerificationReport(state);
  const diagnostic = sameVendorDuplicateDiagnostic([match]);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 1);
  assert.equal(report.mutuallyExclusive.alreadyProvenDuplicates, 0);
  assert.equal(report.overlapping.sameVendorDuplicateItemCodes, 1);
  assert.equal(JSON.stringify(report).includes("normalizedSku"), false);
  assert.deepEqual(diagnostic, {
    ok: true,
    normalizedSku: "sku-77",
    itemCodes: [" sku-77 ", "SKU-77"],
    productIds: ["a-product", "b-product"],
    sameVendor: true,
  });

  const proven = rowFor(product({ _id: "dup-a", itemCode: "DUP-A" }), {
    price: 2250,
    ownerRows: [
      { _id: "dup-a", itemCode: "DUP-A" },
      { _id: "dup-b", itemCode: "dup-a" },
    ],
  });
  assert.equal(newlyDiscoveredSameVendorDuplicate(proven, ownersOf([
    product({ _id: "dup-a", itemCode: "DUP-A", createdBy: "vendor-1" }),
    product({ _id: "dup-b", itemCode: "dup-a", createdBy: "vendor-1" }),
  ])), null);
  const multi = rowFor(product({ _id: "mix-a", itemCode: "MIX-A" }), { price: 2250 });
  assert.equal(newlyDiscoveredSameVendorDuplicate(multi, ownersOf([
    product({ _id: "mix-a", itemCode: "MIX-A", createdBy: "vendor-1" }),
    product({ _id: "mix-b", itemCode: "mix-a", createdBy: "vendor-2" }),
  ])), null);
  assert.equal(sameVendorDuplicateDiagnostic([]).ok, false);
  assert.equal(sameVendorDuplicateDiagnostic([match, match]).reason, "same_vendor_duplicate_count");
  assert.equal(sameVendorDuplicateDiagnostic([match, match]).matches, 2);
  assert.equal(parseOwnershipVerificationArgs(["--confirm-production", "--same-vendor-duplicate"]).sameVendorDuplicate, true);
  assert.equal(parseOwnershipVerificationArgs(["--confirm-production"]).sameVendorDuplicate, false);
});

test("the ownership script cannot write, call GINI, or run a regex per SKU", () => {
  const script = fs.readFileSync(new URL("./scripts/giniChangedUpdateOwnershipVerification.js", import.meta.url), "utf8");
  const util = fs.readFileSync(new URL("./utils/giniChangedUpdateOwnershipVerification.js", import.meta.url), "utf8");
  for (const source of [script, util]) {
    assert.equal(source.includes("updateOne"), false);
    assert.equal(source.includes("deleteMany"), false);
    assert.equal(source.includes("insertMany"), false);
    assert.equal(source.includes("bulkWrite"), false);
    assert.equal(source.includes("createIndex"), false);
    assert.equal(source.includes("performGini"), false);
    assert.equal(source.includes("fetchGini"), false);
    assert.equal(source.includes("startGini"), false);
    assert.equal(source.includes("buildSkuOwnerIndex"), false);
    assert.equal(source.includes("skuKeyCandidatePattern"), false);
    assert.equal(source.includes("updateEligible"), false);
  }
  assert.equal(script.includes('itemCode: { $type: "string", $ne: "" }'), true);
  assert.equal(script.includes('.select("_id itemCode createdBy")'), true);
  assert.equal(script.includes("PREFLIGHT_BATCH_SIZE"), true);
  assert.equal(script.includes("classifyOwnershipCandidate"), true);
  assert.equal(script.includes("assertOwnerScanComplete"), true);
  assert.equal(script.includes("isValidObjectId"), true);
  assert.equal(parseOwnershipVerificationArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseOwnershipVerificationArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parseOwnershipVerificationArgs(["--batch-size=1000"]).error, "unknown_argument");
});

test("the preflight exact match stays unresolved until one normalized stream compares product ids", async () => {
  const doc = product({ _id: "stream-1", itemCode: "Sku-9", ibsherId: "ibs-stream" });
  const hidden = product({ _id: "stream-2", itemCode: "sku-9", ibsherId: "ibs-hidden", createdBy: { _id: "vendor-2" } });
  const candidates = [];
  const summary = await runChangedUpdatePreflight({
    batchSize: PREFLIGHT_BATCH_SIZE,
    rules: [],
    eligibility: eligibility(),
    classify: classifyOwnershipCandidate,
    readSendBatch: async ({ afterId, limit }) => {
      assert.equal(limit, 250);
      if (afterId) return [];
      return [
        { _id: "stream-1", productId: "stream-1", sku: "Sku-9", skuKey: "sku-9", giniProductId: "1", payloadHash: "h1" },
        { _id: "stream-3", productId: "missing-product", sku: "GONE", skuKey: "gone", giniProductId: "3", payloadHash: "h3" },
      ];
    },
    readProducts: async (ids) => [doc].filter((row) => ids.includes(String(row._id))),
    readCreates: async () => [{
      classification: "CREATED",
      skuKey: "sku-9",
      giniProductId: "1",
      payloadHash: "h1",
      giniPrice: 2250,
      quantity: 20,
      imageCount: 1,
      createdAt: new Date("2026-11-01T00:00:00.000Z"),
    }],
    readAudits: async () => [],
    readOwners: async (codes) => [doc, hidden].filter((row) => codes.includes(row.itemCode)).map((row) => ({ _id: row._id, itemCode: row.itemCode })),
    onRow: (row) => {
      if (row.candidate === "local_price" || row.candidate === "local_quantity" || row.candidate === "local_price_and_quantity") candidates.push(row);
    },
  });
  assert.equal(summary.batchSize, 250);
  assert.equal(summary.counts.missingProducts, 1);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].duplicateOwnership, "unresolved");
  const index = createOwnerIndex(candidates.map((row) => row.skuKey));
  for (const row of [doc, hidden, product({ _id: "stream-9", itemCode: "OTHER-9" })]) observeNormalizedOwner(index, row);
  const state = emptyOwnershipVerification();
  accumulateOwnershipVerification(state, candidates[0], index.owners.get(candidates[0].skuKey) || []);
  const report = ownershipVerificationReport(state);
  assert.equal(report.mutuallyExclusive.totalCandidates, 1);
  assert.equal(report.mutuallyExclusive.newlyDiscoveredDuplicates, 1);
  assert.equal(report.overlapping.multiVendorConflicts, 1);
  assert.equal(report.candidatesPassingLocalChecksAndUniqueOwnership, 0);
  assert.equal(summary.giniRequests, 0);
  assert.equal(summary.writesIssued, 0);
});
