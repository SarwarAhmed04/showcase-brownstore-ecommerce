import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { ObjectId } from "mongodb";
import test from "node:test";
import { commitOwnershipSave, OWNERSHIP_COMMIT_TEST, saveOwnershipSelection } from "./services/giniVariantOwnershipSelection.js";
import { armFourProductOwnershipWindow, resetOwnershipWindowForTests } from "./utils/giniOwnershipAuthorizationWindow.js";
import { CLOSED_LOCK_LINES } from "./utils/giniOwnershipFirstSaveProcedure.js";
import { decideOwnershipIndexMigration } from "./utils/giniOwnershipIndexPlan.js";
import {
  FOUR_PRODUCT_OWNERSHIP_SCOPE,
  FOUR_PRODUCT_OWNERSHIP_SKUS,
  fourProductInsertAllowed,
  fourProductScopeAuthorizes,
  isFourProductOwnershipSku,
  planFourProductOwnershipPilot,
} from "./utils/giniOwnershipFourProductPilot.js";
import { OWNERSHIP_PRODUCTION_PREVIEW } from "./utils/giniOwnershipProductionContext.js";
import {
  OWNERSHIP_SAVE_INDEXES_READY,
  OWNERSHIP_SAVE_PILOT,
  OWNERSHIP_SAVE_RELEASED,
  evaluateOwnershipSave,
  ownershipSaveAuthorization,
} from "./utils/giniVariantOwnershipAudit.js";

const IT_VENDOR = "6abcfd26d134be2c4f632a02";
const JAWAL_VENDOR = "6ad326b8669f3bf0af58f970";
const ENABLED = { GINI_VARIANT_OWNERSHIP_SAVE_ENABLED: "true", GINI_ALLOW_OWNERSHIP_SAVE: "true" };
const FIXTURES = [
  ["57542", "6adfa1c9b3764a909f694552", "6adf983bef43bcf3ec7d1fbd", "6ae09068b3764a909f694975", "6adf9d07ef43bcf3ec7db034", ["Purple", "Black"], ["57542-PURPLE", "57542-BLACK"], 1592000, 10],
  ["47225", "6adfa1c9b3764a909f694560", "6adf982cef43bcf3ec7d1f3b", "6ae0906bb3764a909f694983", "6adf9cfaef43bcf3ec7dab0f", ["Blue", "Black"], ["47225-BLUE", "47225-BLACK"], 591000, 5],
  ["47663", "6adfa1c9b3764a909f69455d", "6adf982fef43bcf3ec7d1f4f", "6ae0906bb3764a909f694980", "6adf9cfbef43bcf3ec7dab24", ["Blue", "Black"], ["47663-BLUE", "47663-BLACK"], 307000, 2],
  ["46885", "6adfa1c9b3764a909f694561", "6adf982bef43bcf3ec7d1f30", "6ae0906bb3764a909f694985", "6adf9cf9ef43bcf3ec7dab00", ["Black", "Blue"], ["46885-BLACK", "46885-BLUE"], 183000, 2],
];
const PRESERVED = ["ke20", "efr-575d-1adf", "ei-8888", "71868", "69392", "75244"];

function candidate(parentSku, vendor, productId, sourceItemId, colors, skus, price, stock) {
  return {
    productId,
    vendor,
    vendorId: vendor === "IT Lobby" ? IT_VENDOR : JAWAL_VENDOR,
    sourceItemId,
    parentSku,
    colors,
    variantSkus: skus,
    stock: colors.map((color, index) => ({ color, sku: skus[index], stock })),
    price,
    role: "non_owner",
    blockers: ["duplicate_parent_sku", "missing_variant_sku_approval"],
  };
}

function scopeFor(parentSku) {
  return {
    parentSkus: [...FOUR_PRODUCT_OWNERSHIP_SKUS],
    authorizedParentSku: parentSku,
  };
}

function tempClosedRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bs-four-sku-scope-"));
  const relative = "server/src/utils/giniVariantOwnershipAudit.js";
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${CLOSED_LOCK_LINES.OWNERSHIP_SAVE_RELEASED}\n${CLOSED_LOCK_LINES.OWNERSHIP_SAVE_INDEXES_READY}\n`);
  const git = (args) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" });
  git(["init", "--quiet"]);
  git(["add", "--", relative]);
  git(["-c", "user.email=four-sku@brownstore.test", "-c", "user.name=four-sku", "commit", "-m", "closed", "--quiet"]);
  return { root, sha: git(["rev-parse", "HEAD"]).trim() };
}

function armFourSkuWindow(parentSku) {
  resetOwnershipWindowForTests();
  const repo = tempClosedRepo();
  const armed = armFourProductOwnershipWindow({ parentSku, repoRoot: repo.root, sha: repo.sha, env: {} });
  assert.equal(armed.armed, true);
  assert.equal(armed.scope, "four-product");
  assert.equal(armed.authorizedParentSku, parentSku);
  assert.equal(armed.authorizes38104, false);
  assert.equal(OWNERSHIP_SAVE_RELEASED, false);
  assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
  return repo;
}

async function seedVerifiedProduction(db) {
  await db.collection("giniconnections").insertOne({
    baseUrl: "https://merchant.gini.iq/api",
    clientId: "142300002bee",
  });
  await db.collection("ginisyncjobs").insertOne({
    mode: "preview",
    ...OWNERSHIP_PRODUCTION_PREVIEW,
    createdAt: new Date(),
  });
}

function groups() {
  return FIXTURES.map(([sku, itProduct, itSource, jawalProduct, jawalSource, colors, skus, price, stock]) => ({
    parentSku: sku,
    selectionOpen: true,
    verifiedOwner: null,
    approvedOwner: null,
    conflictingOwners: false,
    preferredCandidate: null,
    selectedProductId: null,
    candidates: [
      candidate(sku, "IT Lobby", itProduct, itSource, colors, skus, price, stock),
      candidate(sku, "Jawal Flex", jawalProduct, jawalSource, colors, skus, price, stock),
    ],
  }));
}

function observedIndex({ duplicateSkuKeyCount = 0 } = {}) {
  return {
    identity: {
      databaseName: "brownstore",
      loopback: true,
      merchantHostMatches: true,
      clientMaskMatches: true,
      previewFingerprintMatches: true,
    },
    databaseName: "brownstore",
    parentCollectionExists: true,
    collectionExists: true,
    operationIndexes: [
      { name: "_id_", key: { _id: 1 } },
      { name: "operationKey_1", key: { operationKey: 1 }, unique: true },
    ],
    parentOwnerIndexes: [
      { name: "_id_", key: { _id: 1 } },
      { name: "skuKey_1", key: { skuKey: 1 }, unique: true },
    ],
    duplicateOperationKeyCount: 0,
    blankOperationKeyCount: 0,
    duplicateSkuKeyCount,
    blankSkuKeyCount: 0,
    documentCount: duplicateSkuKeyCount > 0 ? 2 : 0,
    parentDocumentCount: 6,
  };
}

test("the four-product ownership plan keeps both vendors selectable and every gate closed", () => {
  const plan = planFourProductOwnershipPilot({
    groups: groups(),
    indexObservation: observedIndex(),
    existingOwnerSkuKeys: PRESERVED,
    env: {},
  });
  assert.equal(OWNERSHIP_SAVE_RELEASED, false);
  assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
  assert.equal(OWNERSHIP_SAVE_PILOT.parentSku, "38104");
  assert.equal(plan.savePathExtended, true);
  assert.equal(isFourProductOwnershipSku("38104"), false);
  assert.equal(fourProductInsertAllowed({
    owner: { parentSku: "38104", productId: "6adf9ca49dedbaa3dd573cce", vendorId: "it", status: "approved", giniProductId: "" },
    operation: { parentSku: "38104", productId: "6adf9ca49dedbaa3dd573cce", vendorId: "it", sourceItemId: "source", status: "recorded", excludedProductIds: ["other"] },
  }, { parentSku: "38104", productId: "6adf9ca49dedbaa3dd573cce", vendorId: "it", sourceItemId: "source", excludedProductId: "other" }), false);
  assert.equal(plan.currentCommitPilotSku, "38104");
  assert.equal(FOUR_PRODUCT_OWNERSHIP_SCOPE.authorizedParentSku, "");
  assert.deepEqual([...FOUR_PRODUCT_OWNERSHIP_SCOPE.parentSkus], [...FOUR_PRODUCT_OWNERSHIP_SKUS]);
  assert.equal(plan.scope.authorizes38104, false);
  assert.equal(plan.scope.authorizesRequestedParent, false);
  assert.equal(fourProductScopeAuthorizes("38104"), false);
  assert.equal(fourProductScopeAuthorizes("38104", { parentSkus: [...FOUR_PRODUCT_OWNERSHIP_SKUS, "38104"], authorizedParentSku: "38104" }), false);
  assert.equal(fourProductScopeAuthorizes("53165", { parentSkus: ["53165"], authorizedParentSku: "53165" }), false);
  assert.equal(fourProductScopeAuthorizes("57542"), false);
  assert.equal(fourProductScopeAuthorizes("47225", scopeFor("57542")), false);
  assert.equal(fourProductScopeAuthorizes("57542", scopeFor("57542")), true);
  assert.equal(plan.saveEnabled, false);
  assert.equal(plan.currentSaveCode, "ownership_save_disabled");
  assert.deepEqual(plan.writes, []);
  assert.equal(plan.automaticVendorSelection, false);
  assert.equal(plan.approvesVariantSkus, false);
  assert.equal(plan.sentToGini, 0);
  assert.deepEqual(plan.groups.map((row) => row.parentSku), [...FOUR_PRODUCT_OWNERSHIP_SKUS]);
  assert.deepEqual(plan.preservedOwnerSkuKeys, ["69392", "71868", "75244", "efr-575d-1adf", "ei-8888", "ke20"]);
  assert.deepEqual(plan.pilotSkuAlreadyOwned, []);
  for (const group of plan.groups) {
    assert.equal(group.selectionOpen, true);
    assert.deepEqual(group.choices.map((choice) => choice.vendor), ["IT Lobby", "Jawal Flex"]);
    for (const choice of group.choices) {
      assert.equal(choice.preselected, false);
      assert.equal(choice.excluded.length, 1);
      assert.equal(choice.excluded[0].disposition, "excluded_from_gini_ownership");
      assert.equal(choice.excluded[0].deletedFromBrownStore, false);
      assert.equal(choice.excluded[0].productFieldsChanged, false);
      assert.equal(choice.excluded[0].mappingChanged, false);
      assert.equal(choice.excluded[0].skuApprovalChanged, false);
      assert.notEqual(choice.excluded[0].productId, choice.productId);
    }
  }
  assert.equal(plan.index.executed, false);
  assert.equal(plan.index.code, "ready_to_create");
  assert.equal(plan.index.duplicateSkuKeyBlocksIndex, false);
  assert.equal(plan.index.authorizesOwnershipSave, false);
  assert.equal(plan.index.modifiesParentOwners, false);
  assert.deepEqual(plan.index.commands, [
    'db.ginivariantownershipoperations.createIndex({ skuKey: 1 }, { unique: true, name: "skuKey_1" })',
  ]);
  assert.equal(plan.index.rollback.preserveParentOwnerSkuKeyIndex, true);
  assert.equal(plan.index.rollback.openOwnershipSaveGates, false);
});

test("a duplicate operation skuKey blocks the unique index and leaves no command", () => {
  const observation = observedIndex({ duplicateSkuKeyCount: 1 });
  const decision = decideOwnershipIndexMigration(observation);
  const plan = planFourProductOwnershipPilot({
    groups: groups(),
    indexObservation: observation,
    existingOwnerSkuKeys: PRESERVED,
    env: ENABLED,
  });
  assert.equal(decision.code, "duplicate_sku_key");
  assert.equal(decision.executed, false);
  assert.deepEqual(decision.commands, []);
  assert.equal(plan.index.duplicateSkuKeyBlocksIndex, true);
  assert.deepEqual(plan.index.commands, []);
  assert.equal(plan.saveEnabled, false);
  assert.equal(ownershipSaveAuthorization(ENABLED).enabled, false);
});

test("the live save path refuses every four-product vendor while the source locks stay closed", async () => {
  for (const [sku, itProduct, itSource, jawalProduct, jawalSource] of FIXTURES) {
    for (const [productId, sourceItemId, vendorId] of [
      [itProduct, itSource, IT_VENDOR],
      [jawalProduct, jawalSource, JAWAL_VENDOR],
    ]) {
      const preview = evaluateOwnershipSave({
        group: groups().find((row) => row.parentSku === sku),
        parentSku: sku,
        productId,
        vendorId,
        sourceItemId,
        confirm: true,
        confirmOwnershipSave: true,
      });
      assert.equal(preview.code, "ownership_save_ready");
      assert.equal(preview.saved, false);
      assert.deepEqual(preview.writes, []);
      const repo = armFourSkuWindow(sku);
      try {
        const committed = await commitOwnershipSave({
          parentSku: sku,
          productId,
          vendorId,
          sourceItemId,
          confirm: true,
          confirmOwnershipSave: true,
          administratorId: "admin-1",
        }, {
          unitCommit: OWNERSHIP_COMMIT_TEST,
          env: ENABLED,
          host: "merchant.example",
          db: { blocked: true },
        });
        assert.equal(committed.code, "production_context_unverified");
        assert.equal(committed.windowClosed, true);
        assert.equal(committed.saved, false);
        assert.deepEqual(committed.writes, []);
        const repeat = await commitOwnershipSave({
          parentSku: sku,
          productId,
          vendorId,
          sourceItemId,
          confirm: true,
          confirmOwnershipSave: true,
          administratorId: "admin-1",
        }, { unitCommit: OWNERSHIP_COMMIT_TEST, env: ENABLED, host: "127.0.0.1", db: { blocked: true } });
        assert.equal(repeat.code, "ownership_window_closed");
        assert.equal(repeat.saved, false);
      } finally {
        resetOwnershipWindowForTests();
        fs.rmSync(repo.root, { recursive: true, force: true });
      }
      const locked = await commitOwnershipSave({
        parentSku: sku,
        productId,
        vendorId,
        sourceItemId,
        confirm: true,
        confirmOwnershipSave: true,
        administratorId: "admin-1",
      }, { env: ENABLED, host: "127.0.0.1", db: { blocked: true } });
      assert.equal(locked.code, "ownership_save_disabled");
      assert.equal(locked.saved, false);
      const saved = await saveOwnershipSelection({
        parentSku: sku,
        productId,
        vendorId,
        sourceItemId,
        confirm: true,
        confirmOwnershipSave: true,
        administratorId: "admin-1",
      }, { env: ENABLED });
      assert.equal(saved.code, "ownership_save_disabled");
      assert.equal(saved.saved, false);
      assert.equal(saved.sentToGini, 0);
    }
  }
});

test("fixture saves accept one manual vendor for each of the four SKUs and reject invalid, duplicate, and conflicting choices", async () => {
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  const memory = await MongoMemoryServer.create();
  const repos = [];
  try {
    await mongoose.connect(memory.getUri(), { dbName: "brownstore", autoIndex: false, autoCreate: false });
    const db = mongoose.connection.db;
    await db.collection("ginivariantparentowners").createIndex({ skuKey: 1 }, { unique: true, name: "skuKey_1" });
    await db.collection("ginivariantownershipoperations").createIndex({ operationKey: 1 }, { unique: true, name: "operationKey_1" });
    const preservedOwner = {
      skuKey: "ke20",
      parentSku: "KE20",
      productId: "6adc7938b3764a909f6929d6",
      vendorId: "6a9ea85375e4e5319a4b9931",
      status: "verified_remote",
      giniProductId: "remote-ke20",
    };
    await db.collection("ginivariantparentowners").insertOne({ ...preservedOwner });
    const productRows = [];
    const mappingRows = [];
    const identityRows = [];
    for (const [sku, itProduct, itSource, jawalProduct, jawalSource, colors, skus, price, stock] of FIXTURES) {
      for (const [productId, sourceItemId, vendor] of [
        [itProduct, itSource, "IT Lobby"],
        [jawalProduct, jawalSource, "Jawal Flex"],
      ]) {
        productRows.push({
          _id: new ObjectId(productId),
          itemCode: sku,
          vendor,
          price,
          stock,
          variants: colors.map((color, index) => ({ color, sku: skus[index], stock, price })),
        });
        identityRows.push({ productId, proposedSku: skus[0], status: "approved", attributeId: "3696" });
      }
      mappingRows.push({ partner: "gini", parentSku: sku, giniCategoryId: "3", giniSubcategoryId: "3" });
    }
    await db.collection("products").insertMany(productRows);
    await db.collection("platformtaxonomyconfigs").insertMany(mappingRows);
    await db.collection("ginivariantidentities").insertMany(identityRows);
    await seedVerifiedProduction(db);
    let catalog = groups().flatMap((group) => group.candidates.map((candidate) => ({
      ...candidate,
      name: `${candidate.vendor} ${group.parentSku}`,
      blockers: candidate.blockers,
      combinations: candidate.stock.map((row) => ({ color: row.color, proposedSku: row.sku, stock: row.stock, price: candidate.price })),
    })));
    const open = (sku) => {
      const repo = armFourSkuWindow(sku);
      repos.push(repo);
      return repo;
    };
    const deps = {
      host: "127.0.0.1",
      db,
      unitCommit: OWNERSHIP_COMMIT_TEST,
      env: ENABLED,
      loadCatalog: async () => ({ products: catalog }),
    };
    const inputFor = (sku, vendor) => {
      const row = FIXTURES.find((item) => item[0] === sku);
      const it = vendor === "IT Lobby";
      return {
        parentSku: sku,
        productId: it ? row[1] : row[3],
        sourceItemId: it ? row[2] : row[4],
        vendorId: it ? IT_VENDOR : JAWAL_VENDOR,
        confirm: true,
        confirmOwnershipSave: true,
        administratorId: "admin-1",
      };
    };
    const ordered = (rows, field) => [...rows].map((row) => {
      const copy = { ...row };
      delete copy._id;
      return copy;
    }).sort((left, right) => String(left[field]).localeCompare(String(right[field])));
    const unchanged = async () => {
      const products = await db.collection("products").find({}).toArray();
      const productLabel = (row) => `${row.itemCode}:${row.vendor}:${row.price}:${row.stock}:${row.variants.map((item) => item.sku).join(",")}`;
      assert.deepEqual(products.map(productLabel).sort(), productRows.map(productLabel).sort());
      assert.deepEqual(ordered(await db.collection("platformtaxonomyconfigs").find({}).toArray(), "parentSku"), ordered(mappingRows, "parentSku"));
      assert.deepEqual(ordered(await db.collection("ginivariantidentities").find({}).toArray(), "productId"), ordered(identityRows, "productId"));
      const owner = await db.collection("ginivariantparentowners").findOne({ skuKey: "ke20" });
      assert.equal(owner.productId, preservedOwner.productId);
      assert.equal(owner.status, preservedOwner.status);
      assert.equal(owner.giniProductId, preservedOwner.giniProductId);
      assert.equal(owner.vendorId, preservedOwner.vendorId);
    };

    open("57542");
    const blocked = await commitOwnershipSave(inputFor("57542", "IT Lobby"), deps);
    assert.equal(blocked.windowClosed, true);
    assert.equal(blocked.code, "ownership_indexes_not_ready");
    assert.equal(blocked.saved, false);
    assert.equal(await db.collection("ginivariantownershipoperations").countDocuments(), 0);
    await unchanged();

    await db.collection("ginivariantownershipoperations").createIndex({ skuKey: 1 }, { unique: true, name: "skuKey_1" });
    open("57542");
    const original = catalog;
    catalog = catalog.map((row) => (row.parentSku === "57542" && row.vendor === "Jawal Flex" ? { ...row, vendor: "Other Shop" } : row));
    const wrongPair = await commitOwnershipSave(inputFor("57542", "IT Lobby"), deps);
    catalog = original;
    assert.equal(wrongPair.code, "pilot_not_authorized");
    assert.equal(wrongPair.saved, false);

    open("46885");
    const missingProduct = await commitOwnershipSave({ ...inputFor("46885", "IT Lobby"), productId: "000000000000000000000099" }, deps);
    open("46885");
    const wrongVendor = await commitOwnershipSave({ ...inputFor("46885", "IT Lobby"), vendorId: "wrong-vendor" }, deps);
    open("46885");
    const wrongSource = await commitOwnershipSave({ ...inputFor("46885", "IT Lobby"), sourceItemId: "wrong-source" }, deps);
    open("46885");
    const staleCandidates = await commitOwnershipSave({ ...inputFor("46885", "Jawal Flex"), seenProductIds: ["stale-product"] }, deps);
    for (const result of [missingProduct, wrongVendor, wrongSource, staleCandidates]) {
      assert.equal(result.saved, false);
      assert.equal(result.sentToGini, 0);
      assert.deepEqual(result.writes, []);
    }
    assert.equal(missingProduct.code, "candidate_not_in_group");
    assert.equal(wrongVendor.code, "stale_identity");
    assert.equal(wrongSource.code, "stale_identity");
    assert.equal(staleCandidates.code, "concurrent_selection");

    open("57542");
    const outside = await commitOwnershipSave({
      ...inputFor("57542", "IT Lobby"),
      parentSku: "53165",
    }, deps);
    assert.equal(outside.code, "pilot_not_authorized");
    assert.equal(outside.windowClosed, true);
    assert.equal(outside.saved, false);

    const windowClosed = await commitOwnershipSave(inputFor("57542", "IT Lobby"), deps);
    assert.equal(windowClosed.code, "ownership_window_closed");
    assert.equal(windowClosed.saved, false);
    assert.equal(windowClosed.sentToGini, 0);
    open("57542");
    const first = await commitOwnershipSave(inputFor("57542", "IT Lobby"), deps);
    assert.equal(first.ok, true);
    assert.equal(first.saved, true);
    assert.equal(first.code, "ownership_recorded");
    assert.equal(first.sentToGini, 0);
    assert.equal(first.canSend, false);
    assert.equal(first.approvesVariantSkus, false);
    assert.equal(first.deletedFromBrownStore, false);
    assert.equal(first.automaticVendorSelection, false);
    assert.equal(first.windowClosed, true);
    assert.deepEqual(first.writes, ["GiniVariantParentOwner.create", "GiniVariantOwnershipOperation.create"]);
    const closedRepeat = await commitOwnershipSave(inputFor("57542", "IT Lobby"), deps);
    assert.equal(closedRepeat.code, "ownership_window_closed");
    assert.equal(closedRepeat.saved, false);
    open("57542");
    const repeat = await commitOwnershipSave(inputFor("57542", "IT Lobby"), deps);
    assert.equal(repeat.code, "ownership_already_recorded");
    assert.equal(repeat.windowClosed, true);
    assert.equal(repeat.saved, false);
    assert.deepEqual(repeat.writes, []);
    open("57542");
    const otherVendor = await commitOwnershipSave(inputFor("57542", "Jawal Flex"), deps);
    assert.equal(otherVendor.code, "concurrent_selection");
    assert.equal(otherVendor.saved, false);
    assert.deepEqual(otherVendor.writes, []);
    const owner57542 = await db.collection("ginivariantparentowners").findOne({ skuKey: "57542" });
    const operation57542 = await db.collection("ginivariantownershipoperations").findOne({ skuKey: "57542" });
    assert.equal(owner57542.productId, FIXTURES[0][1]);
    assert.equal(owner57542.status, "approved");
    assert.equal(owner57542.giniProductId, "");
    assert.deepEqual(operation57542.excludedProductIds, [FIXTURES[0][3]]);
    const excludedProduct = await db.collection("products").findOne({ _id: new ObjectId(FIXTURES[0][3]) });
    assert.equal(excludedProduct.vendor, "Jawal Flex");
    assert.equal(excludedProduct.price, 1592000);
    assert.equal(excludedProduct.stock, 10);

    open("57542");
    const otherParent = await commitOwnershipSave(inputFor("47225", "Jawal Flex"), deps);
    assert.equal(otherParent.code, "pilot_not_authorized");
    assert.equal(otherParent.windowClosed, true);
    assert.equal(otherParent.saved, false);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments({ skuKey: "47225" }), 0);
    const closedNext = await commitOwnershipSave(inputFor("47225", "Jawal Flex"), deps);
    assert.equal(closedNext.code, "ownership_window_closed");
    assert.equal(closedNext.saved, false);
    assert.equal(closedNext.sentToGini, 0);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments({ skuKey: "47225" }), 0);
    open("47225");
    const jawal = await commitOwnershipSave(inputFor("47225", "Jawal Flex"), deps);
    assert.equal(jawal.saved, true);
    assert.deepEqual((await db.collection("ginivariantownershipoperations").findOne({ skuKey: "47225" })).excludedProductIds, [FIXTURES[1][1]]);

    open("47663");
    const raced = await Promise.all([
      commitOwnershipSave(inputFor("47663", "IT Lobby"), deps),
      commitOwnershipSave(inputFor("47663", "Jawal Flex"), deps),
    ]);
    assert.equal(raced.filter((row) => row.saved === true).length, 1);
    assert.equal(raced.every((row) => row.sentToGini === 0 && row.approvesVariantSkus === false), true);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments({ skuKey: "47663" }), 1);
    assert.equal(await db.collection("ginivariantownershipoperations").countDocuments({ skuKey: "47663" }), 1);

    open("46885");
    const last = await commitOwnershipSave(inputFor("46885", "IT Lobby"), deps);
    assert.equal(last.saved, true);
    assert.equal(last.code, "ownership_recorded");
    await unchanged();
    assert.equal(OWNERSHIP_SAVE_RELEASED, false);
    assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments(), 5);
    assert.equal(last.windowClosed, true);
    open("57542");
    const isolated = await commitOwnershipSave({
      parentSku: "38104",
      productId: OWNERSHIP_SAVE_PILOT.productId,
      vendorId: IT_VENDOR,
      sourceItemId: OWNERSHIP_SAVE_PILOT.sourceItemId,
      confirm: true,
      confirmOwnershipSave: true,
      administratorId: "admin-1",
    }, deps);
    assert.equal(isolated.code, "pilot_not_authorized");
    assert.equal(isolated.windowClosed, true);
    assert.equal(isolated.saved, false);
    assert.equal(isolated.sentToGini, 0);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments({ skuKey: "38104" }), 0);
    assert.equal(OWNERSHIP_SAVE_RELEASED, false);
    assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
  } finally {
    resetOwnershipWindowForTests();
    for (const repo of repos) fs.rmSync(repo.root, { recursive: true, force: true });
    await mongoose.disconnect();
    await memory.stop();
  }
});

test("a four-SKU save appends its own records and leaves seven owners and one operation unchanged", async () => {
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  const memory = await MongoMemoryServer.create();
  let windowRepo = null;
  const originalFetch = globalThis.fetch;
  const giniCalls = [];
  globalThis.fetch = async (url) => {
    giniCalls.push(String(url));
    throw new Error("GINI writes are not part of ownership save");
  };
  try {
    await mongoose.connect(memory.getUri(), { dbName: "brownstore", autoIndex: false, autoCreate: false });
    const db = mongoose.connection.db;
    await db.collection("ginivariantparentowners").createIndex({ skuKey: 1 }, { unique: true, name: "skuKey_1" });
    await db.collection("ginivariantownershipoperations").createIndex({ operationKey: 1 }, { unique: true, name: "operationKey_1" });
    await db.collection("ginivariantownershipoperations").createIndex({ skuKey: 1 }, { unique: true, name: "skuKey_1" });
    const owners = [...PRESERVED, "preserved-seventh"].map((skuKey, index) => ({
      skuKey,
      parentSku: skuKey.toUpperCase(),
      productId: `preserved-product-${index}`,
      vendorId: "preserved-vendor",
      status: "verified_remote",
      giniProductId: `remote-${index}`,
    }));
    const operation = {
      operationKey: "preserved-operation",
      skuKey: "preserved-seventh",
      parentSku: "PRESERVED-SEVENTH",
      productId: "preserved-product-6",
      vendorId: "preserved-vendor",
      sourceItemId: "preserved-source",
      status: "recorded",
      excludedProductIds: ["left-alone"],
    };
    await db.collection("ginivariantparentowners").insertMany(owners);
    await db.collection("ginivariantownershipoperations").insertOne(operation);
    const [sku, itProduct, itSource, jawalProduct, jawalSource, colors, skus, price, stock] = FIXTURES[0];
    const catalog = [
      candidate(sku, "IT Lobby", itProduct, itSource, colors, skus, price, stock),
      candidate(sku, "Jawal Flex", jawalProduct, jawalSource, colors, skus, price, stock),
    ].map((row) => ({
      ...row,
      name: `${row.vendor} ${sku}`,
      combinations: row.stock.map((item) => ({ color: item.color, proposedSku: item.sku, stock: item.stock, price: row.price })),
    }));
    const deps = {
      host: "127.0.0.1",
      db,
      unitCommit: OWNERSHIP_COMMIT_TEST,
      env: ENABLED,
      loadCatalog: async () => ({ products: catalog }),
    };
    assert.equal(armFourProductOwnershipWindow({ parentSku: "38104", repoRoot: process.cwd(), sha: "0".repeat(40) }).code, "pilot_not_authorized");
    windowRepo = armFourSkuWindow(sku);
    const unverified = await commitOwnershipSave({
      parentSku: sku,
      productId: itProduct,
      vendorId: IT_VENDOR,
      sourceItemId: itSource,
      confirm: true,
      confirmOwnershipSave: true,
      administratorId: "admin-1",
    }, deps);
    assert.equal(unverified.code, "production_context_unverified");
    assert.equal(unverified.windowClosed, true);
    assert.equal(unverified.saved, false);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments(), owners.length);
    await seedVerifiedProduction(db);
    const beforeWindow = await commitOwnershipSave({
      parentSku: sku,
      productId: itProduct,
      vendorId: IT_VENDOR,
      sourceItemId: itSource,
      confirm: true,
      confirmOwnershipSave: true,
      administratorId: "admin-1",
    }, deps);
    assert.equal(beforeWindow.code, "ownership_window_closed");
    assert.equal(beforeWindow.saved, false);
    fs.rmSync(windowRepo.root, { recursive: true, force: true });
    windowRepo = armFourSkuWindow(sku);
    const saved = await commitOwnershipSave({
      parentSku: sku,
      productId: itProduct,
      vendorId: IT_VENDOR,
      sourceItemId: itSource,
      confirm: true,
      confirmOwnershipSave: true,
      administratorId: "admin-1",
    }, deps);
    assert.equal(saved.code, "ownership_recorded");
    assert.equal(saved.saved, true);
    assert.equal(saved.sentToGini, 0);
    const preservedOwners = await db.collection("ginivariantparentowners").find({ skuKey: { $in: owners.map((row) => row.skuKey) } }).toArray();
    const preservedOperation = await db.collection("ginivariantownershipoperations").findOne({ operationKey: operation.operationKey });
    const withoutId = (row) => {
      const copy = { ...row };
      delete copy._id;
      return copy;
    };
    assert.deepEqual(preservedOwners.map(withoutId).sort((left, right) => left.skuKey.localeCompare(right.skuKey)), owners.map(withoutId).sort((left, right) => left.skuKey.localeCompare(right.skuKey)));
    assert.deepEqual(withoutId(preservedOperation), withoutId(operation));
    assert.equal(await db.collection("ginivariantparentowners").countDocuments(), 8);
    assert.equal(await db.collection("ginivariantownershipoperations").countDocuments(), 2);

    fs.rmSync(windowRepo.root, { recursive: true, force: true });
    windowRepo = armFourSkuWindow(sku);
    const pilot = await commitOwnershipSave({
      parentSku: "38104",
      productId: OWNERSHIP_SAVE_PILOT.productId,
      vendorId: IT_VENDOR,
      sourceItemId: OWNERSHIP_SAVE_PILOT.sourceItemId,
      confirm: true,
      confirmOwnershipSave: true,
      administratorId: "admin-1",
    }, deps);
    assert.equal(pilot.windowClosed, true);
    const fifth = await commitOwnershipSave({
      parentSku: "53165",
      productId: itProduct,
      vendorId: IT_VENDOR,
      sourceItemId: itSource,
      confirm: true,
      confirmOwnershipSave: true,
      administratorId: "admin-1",
    }, deps);
    assert.equal(pilot.code, "pilot_not_authorized");
    assert.equal(pilot.saved, false);
    assert.equal(pilot.sentToGini, 0);
    assert.equal(fifth.code, "pilot_not_authorized");
    assert.equal(fifth.saved, false);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments({ skuKey: "38104" }), 0);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments(), 8);
    assert.equal(await db.collection("ginivariantownershipoperations").countDocuments(), 2);
    const publicSave = await saveOwnershipSelection({
      parentSku: sku,
      productId: jawalProduct,
      vendorId: JAWAL_VENDOR,
      sourceItemId: jawalSource,
      confirm: true,
      confirmOwnershipSave: true,
      administratorId: "admin-1",
    }, { env: ENABLED });
    assert.equal(publicSave.code, "ownership_save_disabled");
    assert.equal(publicSave.saved, false);
    assert.equal(publicSave.sentToGini, 0);
    assert.equal(OWNERSHIP_SAVE_RELEASED, false);
    assert.equal(OWNERSHIP_SAVE_INDEXES_READY, false);
    assert.deepEqual(giniCalls, []);
    const service = fs.readFileSync(new URL("./services/giniVariantOwnershipSelection.js", import.meta.url), "utf8");
    assert.equal(service.includes("performGiniRequest"), false);
    const commitSource = service.slice(service.indexOf("export async function commitOwnershipSave"), service.indexOf("export async function saveOwnershipSelection"));
    assert.ok(commitSource.indexOf("fourProductWindowIsOpen") < commitSource.indexOf("OWNERSHIP_SAVE_RELEASED"));
    fs.rmSync(windowRepo.root, { recursive: true, force: true });
    windowRepo = armFourSkuWindow(sku);
    const raced = await Promise.all([
      commitOwnershipSave({
        parentSku: sku,
        productId: itProduct,
        vendorId: IT_VENDOR,
        sourceItemId: itSource,
        confirm: true,
        confirmOwnershipSave: true,
        administratorId: "admin-1",
      }, deps),
      commitOwnershipSave({
        parentSku: sku,
        productId: jawalProduct,
        vendorId: JAWAL_VENDOR,
        sourceItemId: jawalSource,
        confirm: true,
        confirmOwnershipSave: true,
        administratorId: "admin-2",
      }, deps),
    ]);
    assert.equal(raced.every((row) => row.saved === false && row.sentToGini === 0), true);
    assert.equal(await db.collection("ginivariantparentowners").countDocuments({ skuKey: sku }), 1);
  } finally {
    globalThis.fetch = originalFetch;
    resetOwnershipWindowForTests();
    if (windowRepo) fs.rmSync(windowRepo.root, { recursive: true, force: true });
    await mongoose.disconnect();
    await memory.stop();
  }
});
