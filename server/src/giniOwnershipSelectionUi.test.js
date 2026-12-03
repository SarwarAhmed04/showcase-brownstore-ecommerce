import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { auditDuplicateOwnership, ownershipSaveAuthorization } from "./utils/giniVariantOwnershipAudit.js";
import { listOwnershipGroups, prepareOwnershipSelection } from "./services/giniVariantOwnershipSelection.js";
import { parentSkuItemCodes, scopeVariantCatalog } from "./services/giniVariantSync.js";
import {
  cancelTrackedRequest,
  createOwnershipRequestTrack,
  formatOwnershipPrices,
  ownershipSaveDisabledText,
  ownershipSavePayload,
  startTrackedRequest,
  trackedRequestIsCurrent,
} from "../../client/src/components/admin/platform/ownershipSelection.js";

const IT = "6adfa1c9b3764a909f694552";
const JAWAL = "6ae09068b3764a909f694975";
const IT_SOURCE = "6adf983bef43bcf3ec7d1fbd";
const JAWAL_SOURCE = "6adf9d07ef43bcf3ec7db034";
const IT_VENDOR = "6abcfd26d134be2c4f632a02";
const JAWAL_VENDOR = "6ad326b8669f3bf0af58f970";

const FIXTURES = [
  ["57542", IT, IT_SOURCE, JAWAL, JAWAL_SOURCE, ["Purple", "Black"], ["57542-PURPLE", "57542-BLACK"], 1592000, 10],
  ["47225", "6adfa1c9b3764a909f694560", "6adf982cef43bcf3ec7d1f3b", "6ae0906bb3764a909f694983", "6adf9cfaef43bcf3ec7dab0f", ["Blue", "Black"], ["47225-BLUE", "47225-BLACK"], 591000, 5],
  ["47663", "6adfa1c9b3764a909f69455d", "6adf982fef43bcf3ec7d1f4f", "6ae0906bb3764a909f694980", "6adf9cfbef43bcf3ec7dab24", ["Blue", "Black"], ["47663-BLUE", "47663-BLACK"], 307000, 2],
  ["46885", "6adfa1c9b3764a909f694561", "6adf982bef43bcf3ec7d1f30", "6ae0906bb3764a909f694985", "6adf9cf9ef43bcf3ec7dab00", ["Black", "Blue"], ["46885-BLACK", "46885-BLUE"], 183000, 2],
];

function product(sku, vendor, productId, sourceItemId, colors, skus, price, stock) {
  return {
    productId,
    name: `${vendor} ${sku}`,
    parentSku: sku,
    vendor,
    vendorId: vendor === "IT Lobby" ? IT_VENDOR : JAWAL_VENDOR,
    sourceItemId,
    blockers: ["duplicate_parent_sku", "missing_variant_sku_approval"],
    combinations: colors.map((color, index) => ({
      color,
      proposedSku: skus[index],
      stock,
      price,
    })),
  };
}

function catalog() {
  return FIXTURES.flatMap(([sku, itProduct, itSource, jawalProduct, jawalSource, colors, skus, price, stock]) => [
    product(sku, "IT Lobby", itProduct, itSource, colors, skus, price, stock),
    product(sku, "Jawal Flex", jawalProduct, jawalSource, colors, skus, price, stock),
  ]);
}

function indexDb() {
  const indexes = {
    ginivariantparentowners: [{ name: "skuKey_1", key: { skuKey: 1 }, unique: true }],
    ginivariantownershipoperations: [{ name: "operationKey_1", key: { operationKey: 1 }, unique: true }],
  };
  return {
    listCollections: () => ({
      toArray: async () => Object.keys(indexes).map((name) => ({ name })),
    }),
    collection: (name) => ({
      listIndexes: () => ({ toArray: async () => indexes[name] || [] }),
    }),
  };
}

function cardLines(candidate) {
  return [
    candidate.vendor,
    candidate.productId,
    candidate.sourceItemId,
    candidate.colors.join(", "),
    formatOwnershipPrices(candidate.prices),
    candidate.stock.map((row) => `${row.color} ${row.stock}`).join(", "),
  ];
}

test("the ownership cards show both vendors and leave Save disabled for the four pilot SKUs", async () => {
  const products = catalog();
  const audit = auditDuplicateOwnership({ products, plans: products });
  const choices = {};
  assert.deepEqual(choices, {});
  for (const [sku, , , , , colors, , price, stock] of FIXTURES) {
    const group = audit.groups.find((row) => row.parentSku === sku);
    assert.equal(group.selectionOpen, true);
    assert.equal(group.preferredCandidate, null);
    assert.deepEqual(group.candidates.map((row) => row.vendor), ["IT Lobby", "Jawal Flex"]);
    assert.equal(choices[group.parentSkuKey], undefined);
    for (const candidate of group.candidates) {
      const lines = cardLines(candidate);
      assert.equal(lines[0] === "IT Lobby" || lines[0] === "Jawal Flex", true);
      assert.equal(lines[1].length > 0, true);
      assert.equal(lines[2].length > 0, true);
      assert.equal(lines[3], colors.join(", "));
      const grouped = String(price).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
      assert.equal(lines[4], `${colors[0]} ${grouped} IQD · ${colors[1]} ${grouped} IQD`);
      assert.equal(lines[5], `${colors[0]} ${stock}, ${colors[1]} ${stock}`);
    }
  }

  const writes = [];
  const preview = await prepareOwnershipSelection({
    parentSku: "57542",
    productId: JAWAL,
    confirm: true,
    administratorId: "admin-1",
    requireProductionReview: true,
  }, {
    host: "127.0.0.1",
    db: indexDb(),
    loadCatalog: async (options = {}) => {
      writes.push(options.force === true ? "forced-catalog" : "catalog");
      writes.push(options.parentSku || "unscoped");
      return { products };
    },
    loadOwners: async () => {
      writes.push("owners");
      return [];
    },
    loadOperations: async () => [],
  });
  assert.equal(preview.code, "selection_prepared_not_saved");
  assert.equal(preview.saveBinding, "selected-candidate");
  assert.equal(preview.saveAvailable, false);
  assert.equal(preview.authorizationSnapshot, null);
  assert.equal(preview.saved, false);
  assert.equal(preview.sentToGini, 0);
  assert.equal(preview.approvesVariantSkus, false);
  assert.equal(preview.automaticVendorSelection, false);
  assert.equal(preview.selected.vendor, "Jawal Flex");
  assert.equal(preview.selected.productId, JAWAL);
  assert.equal(preview.selected.sourceItemId, JAWAL_SOURCE);
  assert.equal(preview.excluded[0].productId, IT);
  assert.equal(preview.excluded[0].deletedFromBrownStore, false);
  const authorization = ownershipSaveAuthorization();
  assert.match(preview.saveDisabledReason, /OWNERSHIP_SAVE_RELEASED is false/);
  assert.match(preview.saveDisabledReason, /OWNERSHIP_SAVE_INDEXES_READY is false/);
  if (authorization.explicitGate !== true) assert.match(preview.saveDisabledReason, /GINI_VARIANT_OWNERSHIP_SAVE_ENABLED is not true/);
  if (authorization.allowGate !== true) assert.match(preview.saveDisabledReason, /GINI_ALLOW_OWNERSHIP_SAVE is not true/);
  assert.match(preview.saveDisabledReason, /ginivariantownershipoperations\.skuKey_1/);
  assert.equal(ownershipSavePayload(preview), null);
  assert.equal(ownershipSaveDisabledText(preview), preview.saveDisabledReason);
  assert.equal(writes.includes("forced-catalog"), false);
  assert.equal(writes.includes("57542"), true);
  assert.deepEqual(writes.filter((item) => item !== "catalog" && item !== "owners" && item !== "57542" && item !== "unscoped"), []);

  const calls = [];
  const api = {
    async giniVariantOwnershipSave(body) {
      calls.push(body);
      return { saved: false, sentToGini: 0 };
    },
  };
  const payload = ownershipSavePayload(preview);
  if (preview.saveAvailable === true && payload) await api.giniVariantOwnershipSave(payload);
  assert.deepEqual(calls, []);

  const legacy = await prepareOwnershipSelection({
    parentSku: "38104",
    productId: "6adf9ca49dedbaa3dd573cce",
    confirm: true,
    requireProductionReview: true,
  }, { host: "merchant.example", db: { blocked: true } });
  assert.equal(legacy.code, "production_context_unverified");
  assert.equal(legacy.saveBinding, undefined);
  assert.equal(legacy.saveAvailable, false);
  assert.equal(ownershipSaveDisabledText(legacy), "Save ownership is off until the IT Lobby SKU 38104 gates, a fresh production snapshot, and your confirmation are all valid.");
  const legacyReady = {
    ...legacy,
    saveAvailable: true,
    selected: {
      productId: "6adf9ca49dedbaa3dd573cce",
      vendorId: "it-lobby",
      sourceItemId: "6adf9824ef43bcf3ec7d1ee4",
      vendor: "IT Lobby",
    },
    authorizationSnapshot: { id: "snapshot-38104" },
    parentSku: "38104",
  };
  assert.equal(ownershipSavePayload(legacyReady).snapshotId, "snapshot-38104");
  const pilotReady = {
    saveAvailable: true,
    saveBinding: "selected-candidate",
    parentSku: "47225",
    selected: {
      productId: "6ae0906bb3764a909f694983",
      vendor: "Jawal Flex",
      vendorId: JAWAL_VENDOR,
      sourceItemId: "6adf9cfaef43bcf3ec7dab0f",
    },
    authorizationSnapshot: null,
  };
  const pilotPayload = ownershipSavePayload(pilotReady);
  assert.equal(pilotPayload.snapshotId, undefined);
  assert.equal(pilotPayload.parentSku, "47225");
  assert.equal(pilotPayload.productId, "6ae0906bb3764a909f694983");
  assert.equal(pilotPayload.vendorId, JAWAL_VENDOR);
  assert.equal(pilotPayload.sourceItemId, "6adf9cfaef43bcf3ec7dab0f");

  const panel = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniOwnershipSelectionPanel.jsx", import.meta.url), "utf8");
  assert.equal(panel.includes("formatOwnershipPrices"), true);
  assert.equal(panel.includes("ownershipSavePayload"), true);
  assert.equal(panel.includes("ownershipSaveDisabledText"), true);
  assert.equal(panel.includes('type="radio"'), true);
  assert.equal(panel.includes("useState({})"), true);
  assert.equal(panel.includes("review.saveAvailable !== true"), true);
  const reviewClick = panel.slice(panel.indexOf("Review selection") - 400, panel.indexOf("Review selection"));
  assert.equal(reviewClick.includes("giniVariantOwnershipSave"), false);
  assert.equal(panel.includes("listError"), true);
  assert.equal(panel.includes("reviewErrors"), true);
  assert.equal(panel.includes("startTrackedRequest"), true);
});

test("ownership search and review reuse a scoped catalog read", async () => {
  const calls = [];
  const products = catalog();
  const deps = {
    host: "127.0.0.1",
    db: indexDb(),
    loadCatalog: async (options = {}) => {
      calls.push({ force: options.force === true, parentSku: options.parentSku || "" });
      return { products };
    },
    loadOwners: async () => [],
    loadOperations: async () => [],
  };
  for (const sku of ["57542", "47225", "47663", "46885"]) {
    const listed = await listOwnershipGroups({ query: sku, page: 1, pageSize: 10 }, deps);
    assert.equal(listed.groups.length, 1);
    assert.deepEqual(listed.groups[0].candidates.map((row) => row.vendor), ["IT Lobby", "Jawal Flex"]);
    assert.equal(calls.at(-1).force, false);
    assert.equal(calls.at(-1).parentSku, sku);
  }
  const named = await listOwnershipGroups({ query: "Jawal Flex", page: 1, pageSize: 10 }, deps);
  assert.equal(named.total, 4);
  assert.equal(calls.at(-1).parentSku, "");
  assert.equal(calls.at(-1).force, false);
  const review = await prepareOwnershipSelection({
    parentSku: "46885",
    productId: "6ae0906bb3764a909f694985",
    confirm: true,
    requireProductionReview: true,
  }, deps);
  assert.equal(review.code, "selection_prepared_not_saved");
  assert.equal(review.selected.vendor, "Jawal Flex");
  assert.equal(review.saveAvailable, false);
  assert.equal(calls.at(-1).force, false);
  assert.equal(calls.at(-1).parentSku, "46885");
  assert.equal(calls.some((call) => call.force), false);
});

test("a fresh catalog can satisfy one parent SKU without keeping the other products", () => {
  const catalogResult = {
    products: [
      { parentSku: "57542", productId: "it" },
      { parentSku: "47225", productId: "other" },
    ],
  };
  assert.deepEqual(scopeVariantCatalog(catalogResult, "57542").products, [{ parentSku: "57542", productId: "it" }]);
  assert.deepEqual(parentSkuItemCodes(" 57542 "), ["57542"]);
  assert.deepEqual(parentSkuItemCodes("EFR 575D"), ["EFR 575D", "EFR-575D", "efr-575d"]);
});

test("a newer ownership request cancels the request it replaces", () => {
  const track = createOwnershipRequestTrack();
  const first = startTrackedRequest(track, "list");
  const second = startTrackedRequest(track, "list");
  assert.equal(first.signal.aborted, true);
  assert.equal(trackedRequestIsCurrent(track, "list", first.requestId), false);
  assert.equal(trackedRequestIsCurrent(track, "list", second.requestId), true);
  const review = startTrackedRequest(track, "review:57542");
  cancelTrackedRequest(track, "review:57542");
  assert.equal(review.signal.aborted, true);
  assert.equal(trackedRequestIsCurrent(track, "review:57542", review.requestId), false);
  assert.equal(trackedRequestIsCurrent(track, "list", second.requestId), true);
});
