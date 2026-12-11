import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  PILOT_SKU_SCAN_LIMIT,
  selectPilotSkuCandidate,
} from "./services/giniPilotSkuSelection.js";

const FIRST_ID = "64b000000000000000000010";
const SECOND_ID = "64b000000000000000000020";
const KEYS = Object.freeze(["selected", "productId", "sku", "blocker", "remotePresence"]);
const READ_ONLY = Object.freeze({
  confirmProduction: true,
  allowLoopback: true,
  loopback: true,
  databaseName: "brownstore",
  databaseSource: "hostinger",
  readOnly: true,
  deployment: { serverPackageFound: true, packageName: "brownstore-server" },
  merchant: { hostMatches: true, clientMaskMatches: true },
  preview: { found: true, total: 41415, readyCreate: 38551, alreadyExists: 0, blocked: 661, inactive: 2203 },
  authInfo: {
    authenticatedUserRoles: [{ role: "read", db: "brownstore" }],
    authenticatedUserPrivileges: [{ resource: { db: "brownstore", collection: "products" }, actions: ["find"] }],
  },
});

function plan(sku, productId, owners = [productId]) {
  return {
    productId,
    sku,
    giniMode: "SIMPLE_PRODUCT",
    blockers: [],
    duplicateProductIds: owners,
    lookupState: "skipped",
  };
}

function catalogReader(page, extra = {}) {
  const queries = [];
  let writes = 0;
  const api = {
    queries,
    get writes() {
      return writes;
    },
    async update() {
      writes += 1;
      throw new Error("write");
    },
    async find(query) {
      queries.push(query);
      if (extra.fail === true) throw new Error("read failed");
      if (query.collection === "ginisyncjobs" && extra.activeJob) return [{ _id: "job-1" }];
      if (query.collection === "products" && query.filter?.itemCode?.$gt === "") {
        if (extra.overflow === true) return Array.from({ length: query.limit + 1 }, () => ({ _id: FIRST_ID, itemCode: "SAFE-2" }));
        return page;
      }
      if (query.collection === "products" && Array.isArray(query.filter?.itemCode?.$in)) {
        const sku = String(query.filter.itemCode.$in[0] || "");
        const doc = page.find((item) => item.itemCode === sku);
        return doc ? [{ _id: doc._id, itemCode: doc.itemCode }] : [];
      }
      if (query.collection === "ginisyncsendstates" && extra.send) return [extra.send];
      return [];
    },
  };
  return api;
}

function assertShape(view) {
  assert.deepEqual(Object.keys(view), [...KEYS]);
  assert.equal(view.remotePresence, "unknown");
}

test("product reads stay inside the scan cap", async () => {
  const page = [
    { _id: SECOND_ID, itemCode: "SAFE-3", plan: plan("SAFE-3", SECOND_ID) },
    { _id: FIRST_ID, itemCode: "SAFE-2", plan: plan("SAFE-2", FIRST_ID) },
  ];
  const reader = catalogReader(page, { send: { sku: "SAFE-2", giniProductId: "4242", payloadHash: "abc" } });
  const selected = await selectPilotSkuCandidate({
    modelReads: true,
    authorization: READ_ONLY,
    reader,
    scanLimit: 100,
  });
  assertShape(selected);
  assert.equal(selected.selected, true);
  assert.equal(selected.productId, FIRST_ID);
  assert.equal(selected.sku, "SAFE-2");
  assert.equal(JSON.stringify(selected).includes("4242"), false);
  assert.equal(reader.writes, 0);
  const productQueries = reader.queries.filter((query) => query.collection === "products");
  assert.equal(productQueries.length >= 1, true);
  assert.equal(productQueries[0].limit, PILOT_SKU_SCAN_LIMIT);
  assert.equal(productQueries.every((query) => Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= PILOT_SKU_SCAN_LIMIT), true);
  assert.equal(reader.queries.every((query) => query.limit <= PILOT_SKU_SCAN_LIMIT), true);
  assert.equal(reader.queries.some((query) => query.filter?.itemCode?.$in), true);

  const overflow = catalogReader(page, { overflow: true });
  const refused = await selectPilotSkuCandidate({
    modelReads: true,
    authorization: READ_ONLY,
    reader: overflow,
  });
  assert.equal(refused.blocker, "database_read_failed");
});

test("an active job rejects selection before the product page is read", async () => {
  const reader = catalogReader([{ _id: FIRST_ID, itemCode: "SAFE-2", plan: plan("SAFE-2", FIRST_ID) }], { activeJob: true });
  const decision = await selectPilotSkuCandidate({
    modelReads: true,
    authorization: READ_ONLY,
    reader,
  });
  assertShape(decision);
  assert.equal(decision.blocker, "active_sync_job");
  assert.equal(decision.selected, false);
  assert.equal(reader.queries.some((query) => query.collection === "products"), false);
  assert.equal(reader.writes, 0);
});

test("missing production identity and a writable session fail closed", async () => {
  let reads = 0;
  const reader = {
    async find() {
      reads += 1;
      return [];
    },
  };
  const missing = await selectPilotSkuCandidate({ modelReads: true, reader });
  const wrongSource = await selectPilotSkuCandidate({
    modelReads: true,
    reader,
    authorization: { ...READ_ONLY, databaseSource: "desktop", databaseName: "brownstore" },
  });
  const writable = await selectPilotSkuCandidate({
    modelReads: true,
    reader,
    authorization: { ...READ_ONLY, readOnly: false },
  });
  const privileged = await selectPilotSkuCandidate({
    modelReads: true,
    reader,
    authorization: { ...READ_ONLY, canWrite: true },
  });
  assert.equal(missing.blocker, "authorization_missing");
  assert.equal(wrongSource.blocker, "database_source_unverified");
  assert.equal(writable.blocker, "read_only_unverified");
  assert.equal(privileged.blocker, "read_only_unverified");
  assert.equal(reads, 0);
  for (const view of [missing, wrongSource, writable, privileged]) assertShape(view);
});

test("a database failure or an empty page does not invent a candidate", async () => {
  const failed = await selectPilotSkuCandidate({
    modelReads: true,
    authorization: READ_ONLY,
    reader: catalogReader([], { fail: true }),
  });
  const empty = await selectPilotSkuCandidate({
    modelReads: true,
    authorization: READ_ONLY,
    reader: catalogReader([]),
  });
  const unmapped = await selectPilotSkuCandidate({
    modelReads: true,
    authorization: READ_ONLY,
    reader: catalogReader([{ _id: FIRST_ID, itemCode: "SAFE-2" }]),
  });
  assert.equal(failed.blocker, "database_read_failed");
  assert.equal(empty.blocker, "no_eligible_candidate");
  assert.equal(unmapped.blocker, "no_eligible_candidate");
  assert.equal(failed.selected, false);
  assert.equal(empty.sku, "");

  const source = fs.readFileSync(new URL("./services/giniPilotSkuSelection.js", import.meta.url), "utf8");
  for (const word of ["mongoose.connect", "syncIndexes", "createIndex", "seedAdmin", "loadLocalIncrementalSource", "listGiniSkuOwnerIds", "updateOne", "performGiniRequest"]) {
    assert.equal(source.includes(word), false, word);
  }
});
