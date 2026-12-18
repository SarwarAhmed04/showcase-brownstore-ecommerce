import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { WRITE_GATE_NAMES } from "./utils/giniPriceStockReconcile.js";
import { loadCredential, selectCredential } from "./utils/giniPriceStockCredential.js";
import { GRANT_APPROVALS, assessGrantApproval, assessRoleDocument, assessRoleMembers } from "./utils/giniPriceStockGrantExecute.js";
import { GINI_VERIFY_PRIVILEGES, readOnlyClientOptions } from "./utils/giniPriceStockReconcileMongo.js";
import { VERIFY_GRANT_PRIVILEGES } from "./utils/giniPriceStockVerifyGrantPlan.js";
import { RECONCILE_APPROVAL, beginGrant, beginProductionReconcile, resolveExecutionTarget } from "./utils/giniPriceStockProduction.js";

const BLOCKED_PRODUCT_ID = "6ac61c73d59261fbdd385beb";
const PIN_8096 = "6ab76c9bf5a4cb275fae3e9d";
const ROOT_USER = "local-root";
const ROOT_PWD = "local-root-password-0001";
const ADMIN_PWD = "local-admin-password-00001";
const VERIFY_PWD = "local-verify-password-0001";
const APP_PWD = "local-application-password-01";
const UID = 1000;
const SEEDED = 250;

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function plain(item) {
  return { resource: { db: item.resource.db, collection: item.resource.collection }, actions: [...item.actions] };
}

function hexId(index) {
  return index.toString(16).padStart(24, "0");
}

function gatesOff() {
  return [{ name: "server", pm2_env: Object.fromEntries(WRITE_GATE_NAMES.map((name) => [name, "false"])) }];
}

function credentialIo(file) {
  const size = fs.statSync(file).size;
  return {
    lstatSync() {
      return { isFile: () => true, isSymbolicLink: () => false, mode: 0o100600, uid: UID, size };
    },
    readFileSync: fs.readFileSync,
  };
}

describe("production package approvals", () => {
  it("keeps the grant, rollback, and reconciliation tokens independent", () => {
    assert.equal(assessGrantApproval("grant", GRANT_APPROVALS.grant).ok, true);
    assert.equal(assessGrantApproval("grant", GRANT_APPROVALS.rollback).ok, false);
    assert.equal(assessGrantApproval("rollback", GRANT_APPROVALS.grant).ok, false);
    assert.equal(assessGrantApproval("dry-run", RECONCILE_APPROVAL).ok, false);
    assert.equal(resolveExecutionTarget({ BROWNSTORE_PRICE_STOCK_HARNESS: "1", BROWNSTORE_PRICE_STOCK_HARNESS_PORT: "27017" }).ok, false);
    const parsed = selectCredential({
      users: { "brownstore-admin": ADMIN_PWD, "brownstore-app": APP_PWD, "brownstore-gini-verify": VERIFY_PWD },
    }, "brownstore-gini-verify");
    assert.equal(parsed.code, "");
    assert.equal(digest(parsed.password), digest(VERIFY_PWD));
    assert.equal(digest(parsed.password) === digest(ADMIN_PWD), false);
    assert.equal(selectCredential({ users: {} }, "brownstore-app").code, "credential_identity_rejected");
    const members = assessRoleMembers([
      { user: "brownstore-gini-verify", db: "admin", roles: [{ role: "brownstoreGiniVerify", db: "admin" }] },
      { user: "other", db: "admin", roles: [{ role: "brownstoreGiniVerify", db: "admin" }] },
    ]);
    assert.equal(members.code, "role_shared");
    const drifted = assessRoleDocument({
      privileges: [...GINI_VERIFY_PRIVILEGES, { resource: { db: "brownstore", collection: "platforms" }, actions: ["find"] }],
      roles: [],
    });
    assert.equal(drifted.code, "baseline_differs");
    const clean = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
    const grant = spawnSync(process.execPath, ["src/scripts/giniPriceStockGrant.js", "--grant"], { encoding: "utf8", env: clean });
    assert.equal(grant.status, 3);
    assert.equal(grant.stdout.includes("mongodb://"), false);
    assert.match(grant.stdout, /not approved/);
  });
});

describe("isolated production package", () => {
  let memory;
  let root;
  let admin;
  let verify;

  after(async () => {
    await verify?.close().catch(() => {});
    await admin?.close().catch(() => {});
    await root?.close().catch(() => {});
    await memory?.stop().catch(() => {});
  });

  it("grants, verifies, reconciles, and rolls back without business writes", { timeout: 180000 }, async () => {
    memory = await MongoMemoryServer.create({ auth: { enable: true, customRootName: ROOT_USER, customRootPwd: ROOT_PWD } });
    const address = memory.instanceInfo;
    const host = address.ip === "0.0.0.0" ? "127.0.0.1" : address.ip;
    const base = `mongodb://${host}:${address.port}`;
    const options = readOnlyClientOptions();
    root = new MongoClient(`${base}/admin`, { ...options, auth: { username: ROOT_USER, password: ROOT_PWD }, authSource: "admin" });
    await root.connect();
    const adminDb = root.db("admin");
    const database = root.db("brownstore");
    await adminDb.command({ createRole: "brownstoreGiniVerify", privileges: GINI_VERIFY_PRIVILEGES.map(plain), roles: [] });
    await adminDb.command({
      createRole: "brownstoreAdmin",
      privileges: [
        { resource: { db: "admin", collection: "" }, actions: ["createRole", "createUser", "dropRole", "dropUser", "grantRole", "revokeRole", "viewRole", "viewUser"] },
        { resource: { db: "brownstore", collection: "" }, actions: ["collMod", "collStats", "createCollection", "createIndex", "dbStats", "dropCollection", "dropIndex", "find", "grantRole", "insert", "killCursors", "listCollections", "listIndexes", "remove", "revokeRole", "update"] },
      ],
      roles: [],
    });
    await adminDb.command({ createUser: "brownstore-admin", pwd: ADMIN_PWD, roles: [{ role: "brownstoreAdmin", db: "admin" }] });
    await adminDb.command({ createUser: "brownstore-gini-verify", pwd: VERIFY_PWD, roles: [{ role: "brownstoreGiniVerify", db: "admin" }] });
    const products = Array.from({ length: SEEDED }, (_, index) => ({
      _id: hexId(index + 1), itemCode: `B${index}`, price: 1000, isActive: true, variants: [],
    }));
    products.push(
      { _id: hexId(20001), itemCode: "DUP", price: 1000, isActive: true, variants: [] },
      { _id: hexId(20002), itemCode: "DUP", price: 1000, isActive: true, variants: [] },
      { _id: BLOCKED_PRODUCT_ID, itemCode: "11819", price: 1000, isActive: true, variants: [] },
      { _id: PIN_8096, itemCode: "8096", price: 3000, isActive: true, variants: [{ color: "", images: [{ url: "https://example.test/a.jpg" }], sizes: [{ size: "One Size", stockQuantity: 13 }] }] }
    );
    await database.collection("products").insertMany(products);
    await database.collection("ginisyncsendstates").insertOne({
      _id: "send-8096", productId: PIN_8096, sku: "8096", skuKey: "8096", giniProductId: "stored-8096",
      payloadHash: "hash-8096", createPayloadHash: "hash-8096-create", originalGiniProductId: "stored-8096",
    });
    await database.collection("giniskucreateattempts").insertOne({
      _id: "attempt-11819", sku: "11819", skuKey: "11819", productId: BLOCKED_PRODUCT_ID, status: "uncertain", giniProductId: "",
    });
    await database.collection("ginisyncproductresults").insertOne({
      _id: "result-8096", jobId: "job-8096", productId: PIN_8096, skuKey: "8096", giniProductId: "stored-8096",
      classification: "CREATED", giniPrice: 3750, quantity: 13, imageCount: 1, payloadHash: "hash-8096-create",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await database.collection("commissions").insertOne({
      _id: "rule", partner: "gini", scope: "all", percentage: 25, isActive: true, targetId: "all",
    });

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "gini-package-"));
    const credentialFile = path.join(directory, "credentials.json");
    fs.writeFileSync(credentialFile, JSON.stringify({
      users: { "brownstore-admin": ADMIN_PWD, "brownstore-app": APP_PWD, "brownstore-gini-verify": VERIFY_PWD },
    }));
    const loaded = loadCredential({ file: credentialFile, username: "brownstore-gini-verify", uid: UID, io: credentialIo(credentialFile) });
    assert.equal(loaded.code, "");
    assert.equal(digest(loaded.password), digest(VERIFY_PWD));
    loaded.password = "";

    admin = new MongoClient(`${base}/admin`, { ...options, auth: { username: "brownstore-admin", password: ADMIN_PWD }, authSource: "admin", monitorCommands: true });
    verify = new MongoClient(`${base}/admin`, { ...options, auth: { username: "brownstore-gini-verify", password: VERIFY_PWD }, authSource: "admin", monitorCommands: true });
    await admin.connect();
    await verify.connect();
    const adminCommands = [];
    const verifyCommands = [];
    const resultFilters = [];
    admin.on("commandStarted", (event) => adminCommands.push(event.commandName));
    verify.on("commandStarted", (event) => {
      verifyCommands.push(event.commandName);
      if (event.commandName === "find" && event.command?.find === "ginisyncproductresults" && event.command.explain !== true) {
        resultFilters.push(Object.keys(event.command.filter || {}).sort().join(","));
      }
    });
    const envBase = {
      BROWNSTORE_PRICE_STOCK_HARNESS: "1",
      BROWNSTORE_PRICE_STOCK_HARNESS_PORT: String(address.port),
      BROWNSTORE_AUTH_CREDENTIALS: credentialFile,
    };
    const deps = {
      uid: UID,
      io: credentialIo(credentialFile),
      keepClient: true,
      connectAdmin: async ({ username }) => {
        assert.equal(username, "brownstore-admin");
        return admin;
      },
      connectVerify: async ({ username }) => {
        assert.equal(username, "brownstore-gini-verify");
        return verify;
      },
    };
    const dry = await beginGrant("dry-run", { ...envBase, BROWNSTORE_PRICE_STOCK_GRANT: GRANT_APPROVALS["dry-run"] }, deps);
    assert.equal(dry.code, "dry_run", `${dry.code}:${dry.step || ""}`);
    assert.equal(dry.commandsExecuted, false);
    assert.equal(dry.businessWrites, 0);
    await adminDb.command({ createUser: "shared-user", pwd: "local-shared-password-0001", roles: [{ role: "brownstoreGiniVerify", db: "admin" }] });
    const shared = await beginGrant("dry-run", { ...envBase, BROWNSTORE_PRICE_STOCK_GRANT: GRANT_APPROVALS["dry-run"] }, deps);
    assert.equal(shared.code, "role_shared");
    await adminDb.command({ dropUser: "shared-user" });
    const granted = await beginGrant("grant", { ...envBase, BROWNSTORE_PRICE_STOCK_GRANT: GRANT_APPROVALS.grant }, deps);
    assert.equal(granted.code, "grant_effective", `${granted.code}:${granted.step || ""}`);
    assert.equal(granted.commandsExecuted, true);
    assert.equal(granted.businessWrites, 0);
    const again = await beginGrant("grant", { ...envBase, BROWNSTORE_PRICE_STOCK_GRANT: GRANT_APPROVALS.grant }, deps);
    assert.equal(again.code, "grant_already_present");
    const checked = await beginGrant("verify", { ...envBase, BROWNSTORE_PRICE_STOCK_GRANT: GRANT_APPROVALS.verify }, deps);
    assert.equal(checked.state, "grant_effective");
    assert.equal(checked.commandsExecuted, false);

    const reconcile = await beginProductionReconcile(["--read-only-reconcile"], {
      ...envBase,
      BROWNSTORE_PRICE_STOCK_RECONCILE: RECONCILE_APPROVAL,
    }, {
      uid: UID,
      io: credentialIo(credentialFile),
      keepClient: true,
      pm2List: gatesOff(),
      safety: async () => "",
      pageSize: 50,
      connect: async ({ username }) => {
        assert.equal(username, "brownstore-gini-verify");
        return verify;
      },
    });
    assert.equal(reconcile.refused, false, String(reconcile.driverCode || reconcile.code));
    assert.equal(reconcile.scanned, SEEDED + 4);
    assert.equal(reconcile.catalogDrift, false);
    assert.equal(reconcile.consistentPagination, true);
    assert.equal(reconcile.ownershipConflictCount, 2);
    assert.equal(reconcile.giniRequests, 0);
    assert.equal(reconcile.databaseWrites, 0);
    assert.equal(reconcile.businessWrites, 0);
    assert.equal(reconcile.identity.user, "brownstore-gini-verify");
    assert.equal(resultFilters.every((filter) => filter === "" || filter === "_id"), true);
    const blocked = reconcile.examples.find((item) => item.sku === "11819");
    assert.equal(blocked.code, "create_pilot_refused");
    assert.equal(blocked.blockedBeforeLookup, true);
    const stored = await database.collection("ginisyncsendstates").findOne({ _id: "send-8096" });
    const attempt = await database.collection("giniskucreateattempts").findOne({ _id: "attempt-11819" });
    assert.equal(stored.payloadHash, "hash-8096");
    assert.equal(stored.createPayloadHash, "hash-8096-create");
    assert.equal(stored.originalGiniProductId, "stored-8096");
    assert.equal(attempt.status, "uncertain");
    assert.equal(reconcile.latchFilesRead, false);
    assert.equal(reconcile.sku8096LatchCount, SKU_8096_OPERATION_LATCHES.length);
    assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
    assert.equal(JSON.stringify(reconcile).includes(VERIFY_PWD), false);
    assert.equal(JSON.stringify(reconcile).includes("mongodb://"), false);
    console.log(JSON.stringify({
      scanned: reconcile.scanned,
      runtimeMs: reconcile.runtimeMs,
      heapBefore: reconcile.memory.heapBefore,
      peakHeap: reconcile.memory.peakHeap,
      heapAfter: reconcile.memory.heapAfter,
      pages: reconcile.pages,
    }));

    await adminDb.command({
      grantPrivilegesToRole: "brownstoreGiniVerify",
      privileges: [{ resource: { db: "brownstore", collection: "platforms" }, actions: ["find"] }],
    });
    const blockedRollback = await beginGrant("rollback", { ...envBase, BROWNSTORE_PRICE_STOCK_GRANT: GRANT_APPROVALS.rollback }, deps);
    assert.equal(blockedRollback.code, "baseline_differs");
    await adminDb.command({
      revokePrivilegesFromRole: "brownstoreGiniVerify",
      privileges: [{ resource: { db: "brownstore", collection: "platforms" }, actions: ["find"] }],
    });
    const rolled = await beginGrant("rollback", { ...envBase, BROWNSTORE_PRICE_STOCK_GRANT: GRANT_APPROVALS.rollback }, deps);
    assert.equal(rolled.code, "baseline_ready", String(rolled.driverCode || rolled.code));
    assert.equal(rolled.businessWrites, 0);
    const businessWrites = ["insert", "update", "delete", "findAndModify", "createIndexes"];
    assert.equal(adminCommands.some((name) => businessWrites.includes(name)), false);
    assert.equal(verifyCommands.some((name) => businessWrites.includes(name)), false);
    fs.rmSync(directory, { recursive: true, force: true });
  });
});
