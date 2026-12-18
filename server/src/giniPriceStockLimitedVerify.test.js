import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { WRITE_GATE_NAMES } from "./utils/giniPriceStockReconcile.js";
import { GINI_VERIFY_PRIVILEGES, readOnlyClientOptions, runReadOnlyReconciliation } from "./utils/giniPriceStockReconcileMongo.js";
import { RECONCILE_APPROVAL, beginLimitedVerify, beginProductionReconcile, readLimitedVerifyPm2Gates } from "./utils/giniPriceStockProduction.js";
import {
  DOCUMENTED_ADMIN_PRIVILEGES,
  DOCUMENTED_APP_PRIVILEGES,
  LIMITED_FIND_COLLECTIONS,
  LIMITED_VERIFY_APPROVAL,
  UNAVAILABLE_EVIDENCE,
  assessLimitedVerifyPrivileges,
  executeLimitedVerify,
  explainFullReconcileRoute,
  runLimitedVerifyReconciliation,
} from "./utils/giniPriceStockLimitedVerify.js";

const BLOCKED_PRODUCT_ID = "6ac61c73d59261fbdd385beb";
const PIN_8096 = "6ab76c9bf5a4cb275fae3e9d";
const MARKERS = [
  "commission-evidence-marker",
  "audit-evidence-marker",
  "result-evidence-marker",
  "owner-evidence-marker",
  "block-evidence-marker",
  "connection-evidence-marker",
  "stored-8096-hidden-id",
  "hash-should-stay-unread",
];

function signature(list) {
  return list.map((item) => ({
    db: item.resource.db || "",
    collection: item.resource.collection || "",
    cluster: item.resource.cluster === true,
    actions: [...item.actions],
  }));
}

function gatesOff() {
  return [{ name: "server", pm2_env: Object.fromEntries(WRITE_GATE_NAMES.map((name) => [name, "false"])) }];
}

function explodingDb() {
  return {
    collection() {
      throw new Error("collection-read");
    },
    command() {
      throw new Error("command");
    },
  };
}

function ready(extra = {}) {
  return {
    privileges: GINI_VERIFY_PRIVILEGES,
    pm2List: gatesOff(),
    safety: async () => "",
    env: {},
    pageSize: 2,
    ...extra,
  };
}

describe("limited verify role review", () => {
  it("keeps the full reconciliation refused and names no administration principal", async () => {
    const migrate = await import(pathToFileURL("C:/Users/Hp/AppData/Local/Temp/mongo-auth-migrate.mjs").href);
    assert.deepEqual(signature(DOCUMENTED_ADMIN_PRIVILEGES), signature(migrate.ROLES.brownstoreAdmin));
    assert.deepEqual(signature(DOCUMENTED_APP_PRIVILEGES), signature(migrate.ROLES.brownstoreApp));
    assert.deepEqual(signature(GINI_VERIFY_PRIVILEGES), signature(migrate.ROLES.brownstoreGiniVerify));
    const route = explainFullReconcileRoute();
    assert.equal(route.connects, false);
    assert.equal(route.changesPrivileges, false);
    assert.equal(route.principalCount, 0);
    assert.equal(route.authorizedAdministrationPrincipal, "");
    assert.equal(route.observedGrantDryRun, "admin_grant_scope_insufficient");
    const admin = route.principals.find((item) => item.user === "brownstore-admin");
    assert.equal(admin.holdsRequiredActions, false);
    assert.deepEqual(admin.missingActions, [
      { db: "brownstore", action: "grantRole" },
      { db: "brownstore", action: "revokeRole" },
    ]);
    assert.equal(route.principals.every((item) => item.holdsRequiredActions === false), true);
    assert.equal(route.futureRoute.includes("does not change brownstore-admin"), true);
    assert.equal(WRITE_GATE_NAMES.length, 28);
    assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);
    assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
    const source = fs.readFileSync(new URL("./utils/giniPriceStockLimitedVerify.js", import.meta.url), "utf8");
    assert.equal(source.includes("grantPrivilegesToRole"), false);
    assert.equal(source.includes("performGini"), false);
    assert.equal(source.includes(".updateOne("), false);
    assert.equal(source.includes(".insertOne("), false);
    assert.equal(source.includes("createIndex("), false);
    for (const item of UNAVAILABLE_EVIDENCE) assert.equal(source.includes(`.collection("${item.collection}")`), false);
  });

  it("reads only the 28 gate values from pm2 and stops before connecting", async () => {
    const secret = "pm2-env-secret-marker";
    const gates = Object.fromEntries(WRITE_GATE_NAMES.map((name) => [name, "false"]));
    const rows = await readLimitedVerifyPm2Gates(async () => ({
      stdout: JSON.stringify([{ name: "server", pm2_env: { ...gates, DATABASE_URL: secret } }]),
    }));
    assert.equal(JSON.stringify(rows).includes(secret), false);
    assert.equal(Object.keys(rows[0].pm2_env).length, 28);
    let opened = false;
    const decision = await beginLimitedVerify(["--limited-verify"], {
      BROWNSTORE_PRICE_STOCK_LIMITED_VERIFY: LIMITED_VERIFY_APPROVAL,
    }, {
      pm2Exec: async () => ({ stdout: JSON.stringify([{ name: "server", pm2_env: { ...gates, DATABASE_URL: secret } }]) }),
      safety: async () => "maintenance_required",
      connect() { opened = true; throw new Error("opened"); },
    });
    assert.equal(opened, false);
    assert.equal(decision.code, "maintenance_required");
    assert.equal(decision.connected, false);
    assert.equal(JSON.stringify(decision).includes(secret), false);
  });

  it("does not connect without its own approval", async () => {
    let opened = false;
    let listed = false;
    const deps = {
      connect() { opened = true; throw new Error("opened"); },
      pm2Exec() { listed = true; throw new Error("pm2"); },
    };
    const missing = await beginLimitedVerify(["--limited-verify"], {}, deps);
    assert.equal(missing.code, "approval_required");
    assert.equal(missing.connected, false);
    assert.equal(opened, false);
    assert.equal(listed, false);
    const other = await beginLimitedVerify(["--limited-verify"], { BROWNSTORE_PRICE_STOCK_RECONCILE: RECONCILE_APPROVAL }, deps);
    assert.equal(other.code, "approval_required");
    assert.equal(opened, false);
    const full = await beginProductionReconcile(["--read-only-reconcile"], { BROWNSTORE_PRICE_STOCK_LIMITED_VERIFY: LIMITED_VERIFY_APPROVAL }, deps);
    assert.equal(full.code, "approval_required");
    assert.equal(full.connected, false);
    assert.equal(opened, false);
    const clean = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
    const child = spawnSync(process.execPath, ["src/scripts/giniPriceStockReconcile.js", "--limited-verify"], { encoding: "utf8", env: clean });
    assert.equal(child.status, 3);
    assert.equal(child.stdout.includes("mongodb://"), false);
    assert.match(child.stdout, /not approved/);
  });

  it("refuses missing finds, writes, and enabled gates before any collection read", async () => {
    const db = explodingDb();
    const missing = await runLimitedVerifyReconciliation(ready({
      db,
      privileges: GINI_VERIFY_PRIVILEGES.filter((item) => item.resource.collection !== "products"),
    }));
    assert.equal(missing.code, "read_permission_missing");
    const writable = GINI_VERIFY_PRIVILEGES.map((item) => item.resource.collection === "products"
      ? { resource: item.resource, actions: [...item.actions, "insert"] }
      : item);
    const write = await runLimitedVerifyReconciliation(ready({ db, privileges: writable }));
    assert.equal(write.code, "write_permission_present");
    const enabled = await runLimitedVerifyReconciliation(ready({
      db,
      env: { GINI_UPDATE_WRITES_ENABLED: "true" },
    }));
    assert.equal(enabled.code, "write_gates_enabled");
    const full = await runReadOnlyReconciliation({
      db,
      privileges: GINI_VERIFY_PRIVILEGES,
      pm2List: gatesOff(),
      safety: async () => "",
      pageSize: 10,
    });
    assert.equal(full.code, "read_permission_missing");
    assert.equal(assessLimitedVerifyPrivileges(GINI_VERIFY_PRIVILEGES).code, "");
  });
});

describe("isolated limited verify reconciliation", () => {
  let memory;
  let root;
  let verify;
  const savedGates = new Map();

  after(async () => {
    for (const [name, value] of savedGates) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await verify?.close().catch(() => {});
    await root?.close().catch(() => {});
    await memory?.stop().catch(() => {});
  });

  it("counts only the collections the verify role can already read", { timeout: 180000 }, async () => {
    for (const name of WRITE_GATE_NAMES) {
      savedGates.set(name, process.env[name]);
      delete process.env[name];
    }
    const rootPassword = randomBytes(18).toString("base64url");
    const verifyPassword = randomBytes(18).toString("base64url");
    memory = await MongoMemoryServer.create({ auth: { enable: true, customRootName: "local-root", customRootPwd: rootPassword } });
    const address = memory.instanceInfo;
    const host = address.ip === "0.0.0.0" ? "127.0.0.1" : address.ip;
    const options = readOnlyClientOptions();
    root = new MongoClient(`mongodb://${host}:${address.port}/admin`, {
      ...options,
      auth: { username: "local-root", password: rootPassword },
      authSource: "admin",
    });
    await root.connect();
    const adminDb = root.db("admin");
    await adminDb.command({
      createRole: "brownstoreGiniVerify",
      privileges: GINI_VERIFY_PRIVILEGES.map((item) => ({ resource: { db: item.resource.db, collection: item.resource.collection }, actions: [...item.actions] })),
      roles: [],
    });
    await adminDb.command({
      createUser: "brownstore-gini-verify",
      pwd: verifyPassword,
      roles: [{ role: "brownstoreGiniVerify", db: "admin" }],
    });
    const database = root.db("brownstore");
    await database.collection("products").insertMany([
      { _id: "000000000000000000000001", itemCode: "A1", isActive: true, price: 1000 },
      { _id: "000000000000000000000002", itemCode: "A2", isActive: false, price: 1000 },
      { _id: "000000000000000000000003", itemCode: "", isActive: true, price: 1000 },
      { _id: "000000000000000000000004", itemCode: "DUP", isActive: true, price: 1000 },
      { _id: "000000000000000000000005", itemCode: "DUP", isActive: true, price: 1000 },
      { _id: BLOCKED_PRODUCT_ID, itemCode: "11819", isActive: true, price: 1000 },
      { _id: PIN_8096, itemCode: "8096", isActive: true, price: 3000 },
    ]);
    await database.collection("ginisyncsendstates").insertMany([
      { _id: "send-8096", productId: PIN_8096, sku: "8096", skuKey: "8096", giniProductId: "stored-8096-hidden-id", payloadHash: "hash-should-stay-unread" },
      { _id: "send-a1", productId: "000000000000000000000001", sku: "A1", skuKey: "a1", giniProductId: "stored-a1" },
      { _id: "send-a2", productId: "000000000000000000000002", sku: "A2", skuKey: "a2", giniProductId: "" },
      { _id: "send-orphan", productId: "000000000000000000000099", sku: "ORPHAN", skuKey: "orphan", giniProductId: "stored-orphan" },
    ]);
    await database.collection("giniskucreateattempts").insertMany([
      { _id: "attempt-11819", sku: "11819", skuKey: "11819", productId: BLOCKED_PRODUCT_ID, status: "uncertain" },
      { _id: "attempt-a1", sku: "A1", skuKey: "a1", productId: "000000000000000000000001", status: "confirmed" },
      { _id: "attempt-a2", sku: "A2", skuKey: "a2", productId: "000000000000000000000002", status: "in_progress" },
    ]);
    await database.collection("platformtaxonomyconfigs").insertMany([
      { _id: "map-complete", partner: "gini", brownCollectionId: "c1", values: { categoryId: "16", subcategoryId: "88" } },
      { _id: "map-partial", partner: "gini", brownCollectionId: "c2", values: { categoryId: "16" } },
      { _id: "map-other", partner: "other", brownCollectionId: "c3", values: { categoryId: "1", subcategoryId: "2" } },
    ]);
    await database.collection("commissions").insertOne({ _id: "rule", partner: "gini", targetName: "commission-evidence-marker", percentage: 25 });
    await database.collection("giniproductupdateaudits").insertOne({ _id: "audit", sku: "8096", errorMessage: "audit-evidence-marker" });
    await database.collection("ginisyncproductresults").insertOne({ _id: "result", giniProductId: "stored-8096-hidden-id", reason: "result-evidence-marker" });
    await database.collection("ginivariantparentowners").insertOne({ _id: "owner", skuKey: "8096", approvalNote: "owner-evidence-marker", status: "approved" });
    await database.collection("catalogblocks").insertOne({ _id: "block", vendorId: "block-evidence-marker" });
    await database.collection("giniconnections").insertOne({ _id: "connection", clientSecret: "connection-evidence-marker" });
    await database.collection("giniconnectionpublic").insertOne({ _id: "public", clientId: "connection-evidence-marker" });

    verify = new MongoClient(`mongodb://${host}:${address.port}/admin`, {
      ...options,
      auth: { username: "brownstore-gini-verify", password: verifyPassword },
      authSource: "admin",
      monitorCommands: true,
    });
    await verify.connect();
    const seen = [];
    verify.on("commandStarted", (event) => {
      seen.push({ name: event.commandName, target: String(event.command?.find || event.command?.collStats || "") });
    });
    const report = await executeLimitedVerify({
      client: verify,
      pm2List: gatesOff(),
      safety: async () => "",
      pageSize: 2,
      env: {},
    });
    const text = JSON.stringify(report);
    for (const marker of MARKERS) assert.equal(text.includes(marker), false, marker);
    assert.equal(text.includes("mongodb://"), false);
    assert.equal(text.includes(verifyPassword), false);
    assert.equal(report.refused, false);
    assert.equal(report.eligibility, "unverified");
    assert.equal(report.remoteVerification, "not_requested");
    assert.equal(report.authorizesWrite, false);
    assert.equal(report.authorizesUpdate, false);
    assert.equal(report.automaticRetry, false);
    assert.equal(report.giniRequests, 0);
    assert.equal(report.databaseWrites, 0);
    assert.equal(report.retainedRows, 0);
    assert.equal(report.latchFilesRead, false);
    assert.equal(report.sku8096LatchCount, 6);
    assert.equal(report.latchesAuthorizeWrite, false);
    assert.equal(report.identity.user, "brownstore-gini-verify");
    assert.equal(report.identity.classification, "read_only");
    assert.equal(report.productCount, 7);
    assert.equal(report.counts.UNCERTAIN, 7);
    for (const name of ["VERIFIED_LINKED_UNCHANGED", "PRICE_DELTA", "QUANTITY_DELTA", "PRICE_AND_QUANTITY_DELTA", "REQUIRES_CREATE", "MISSING_MAPPING", "OWNERSHIP_CONFLICT", "BLOCKED"]) {
      assert.equal(report.counts[name], 0);
    }
    assert.equal(report.catalog.missingItemCode, 1);
    assert.equal(report.catalog.isActiveFalse, 1);
    assert.equal(report.catalog.duplicateSkuKeyCount, 1);
    assert.equal(report.catalog.productsInDuplicateSkuKeys, 2);
    assert.equal(report.storedLinks.sendStates, 4);
    assert.equal(report.storedLinks.withGiniProductId, 3);
    assert.equal(report.storedLinks.withoutGiniProductId, 1);
    assert.equal(report.createAttempts.total, 3);
    assert.equal(report.createAttempts.byStatus.uncertain, 1);
    assert.equal(report.createAttempts.byStatus.confirmed, 1);
    assert.equal(report.createAttempts.byStatus.in_progress, 1);
    assert.equal(report.mappings.gini, 2);
    assert.equal(report.mappings.giniWithCategoryAndSubcategory, 1);
    assert.equal(report.mappings.giniIncomplete, 1);
    assert.equal(report.mappings.otherPartner, 1);
    assert.equal(report.pins.sku11819.products, 1);
    assert.equal(report.pins.sku11819.attempts, 1);
    assert.equal(report.pins.sku11819.attemptStatuses.uncertain, 1);
    assert.equal(report.pins.sku11819.remoteVerification, "not_requested");
    assert.equal(report.pins.sku11819.classification, "UNCERTAIN");
    assert.equal(report.pins.sku11819.code, "create_pilot_refused");
    assert.equal(report.pins.sku8096.products, 1);
    assert.equal(report.pins.sku8096.storedLinks, 1);
    assert.equal(report.pins.sku8096.latchFilesRead, false);
    assert.equal(report.pins.sku8096.classification, "UNCERTAIN");
    assert.equal(report.ownership, "unverified");
    assert.deepEqual(report.unavailableEvidence, ["commission", "audit", "result", "ownership", "catalogBlock"]);
    assert.deepEqual(report.collectionsRead, [...LIMITED_FIND_COLLECTIONS]);
    assert.equal(report.complete, true);
    assert.equal(report.catalogDrift, false);
    const forbidden = new Set(["commissions", "giniproductupdateaudits", "ginisyncproductresults", "ginivariantparentowners", "catalogblocks", "giniconnections", "giniconnectionpublic"]);
    const reads = seen.filter((item) => item.name === "find" || item.name === "collStats");
    assert.equal(reads.every((item) => LIMITED_FIND_COLLECTIONS.includes(item.target)), true);
    assert.equal(reads.some((item) => forbidden.has(item.target)), false);
    const denied = new Set(["insert", "update", "delete", "findAndModify", "createIndexes", "grantPrivilegesToRole", "revokePrivilegesFromRole"]);
    assert.equal(seen.some((item) => denied.has(item.name)), false);
  });
});
