import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import test from "node:test";
import { CREATE_GATE_NAMES, NON_CREATE_GATE_NAMES } from "./utils/giniSkuCreateGates.js";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { GINI_VERIFY_PRIVILEGES, readOnlyClientOptions } from "./utils/giniPriceStockReconcileMongo.js";
import { explainFullReconcileRoute, UNAVAILABLE_EVIDENCE } from "./utils/giniPriceStockLimitedVerify.js";
import { VERIFY_GRANT_COLLECTIONS } from "./utils/giniPriceStockVerifyGrantPlan.js";
import {
  PRESERVED_REHEARSAL_COLLECTIONS,
  REHEARSAL_DATABASE,
  rehearseOwnershipIndexMigration,
  rollbackOwnershipIndexRehearsal,
} from "./utils/giniSkuOwnershipIndexPreflight.js";
import { assessAtomicOwnershipCommit, compareOwnershipPersistence } from "./utils/giniSkuOwnershipPersistence.js";
import {
  TOPOLOGY_APPROVAL,
  beginOwnershipTopologyRead,
  commandLineRejected,
  describeOwnershipTopologyCommand,
} from "./utils/giniSkuOwnershipTopology.js";
import { isBlockedCreatePilot } from "./services/giniSkuCreate.js";

const VERIFY_PWD = "isolated-topology-password-0001";
const ADMIN_PWD = "unused-admin-password-should-not-leak-0001";
const ROOT_PWD = "local-root-password-0001";
const CREATE_HASH = "original-create-hash-8096";

const PRESERVED_HASHES = Object.freeze({
  "src/services/giniSkuCreate.js": "230db116fa5dd97a4a3b25bb4593d84c18f208219a5cfcda83e96738ece98a98",
  "src/services/giniProductUpdate.js": "29934e476fb485f82a0138f53336de911ee3a7a06cbd6869f6a1dd0a35d44619",
  "src/scripts/giniPilotHashDiagnostic.js": "a558753508aa700ce37cbecebb46eaf7b07b05fc2da41223f49ecc29fac55fb9",
  "src/scripts/giniPilotUpdateConfirmation.js": "2abb66f3e7baf7b412052799cb71d2f8fa3f38daeb3774555b4b708066dd0699",
  "src/scripts/giniAlternativePricePilot.js": "4750de60fdc30f267708d5670e83daaac6cb22e9f338beb9faf55211f2e86356",
  "src/scripts/giniAlternativePricePilotLive.js": "3356b56bf412e578638906a138c0ccd904406eac5d59bcd9e9ec9f94ea0f8a49",
  "src/scripts/giniOwnershipIndexMigration.js": "0f9619f3f7e58dab9615a5fb04d1146cc4d5eddaee70f8ac3bd25c106309b193",
  "src/utils/giniSkuCreateGates.js": "37808531b705e6f08ec9a3db3281472a02f1f7924cd2bda3bbef16be8ca9d68d",
  "src/utils/giniPriceStockEligibility.js": "3f53f5850460c9c2d5e12bacfd858100b915c82f3c5530b362b458d3f10e00a8",
  "src/models/GiniVariantParentOwner.js": "1067bd8c65f14a31d0f37b82b5a9ea14c5561c8b5e5273d7f771382671f32cda",
  "src/models/GiniSkuOwnership.js": "80cc20417f8f43fb3632a5f85721de129d9799bef3f6c5dc8e27e8885ff667cb",
  "src/models/GiniSkuOwnershipAudit.js": "0ef307d37b149ed1324e358d9c60ebe4d98579f68d6e05eb1926f0318e64b9f1",
  "src/models/GiniSkuCoordination.js": "4512ed900e75aadb0a25a1e257ef426287d283ca2125d970f07008c89c8151ec",
  "src/utils/giniPriceStockLimitedVerify.js": "e0350301d7e8715adf535d528b10192368bca4866e081307d6c46bffbab865ca",
  "src/utils/giniPriceStockVerifyGrantPlan.js": "ddaee4631509d5b543a6ba2d3772c5e0eba1725dc3f6dffff4fb1313058c9f8d",
});

function credentialIo() {
  return {
    lstatSync() {
      return { isFile: () => true, isSymbolicLink: () => false, mode: 0o100600, uid: 1000, size: 180 };
    },
    readFileSync() {
      return JSON.stringify({ users: { "brownstore-gini-verify": VERIFY_PWD, "brownstore-admin": ADMIN_PWD } });
    },
  };
}

function runScript(args = []) {
  const script = fileURLToPath(new URL("./scripts/giniSkuOwnershipTopology.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: path.resolve(path.dirname(script), "..", ".."), windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("the topology command stays closed and keeps the current source hashes", async () => {
  assert.equal(mongoose.connection.readyState, 0);
  const plan = describeOwnershipTopologyCommand();
  assert.equal(plan.connects, false);
  assert.equal(plan.productionExecution, "not_enabled");
  assert.equal(plan.username, "brownstore-gini-verify");
  assert.deepEqual(plan.commands, ["hello", "connectionStatus", "listCollections"]);
  assert.equal(plan.indexesCreated, false);
  assert.equal(plan.grants, false);
  const idle = await beginOwnershipTopologyRead([], {}, { connect() { throw new Error("connected"); } });
  assert.equal(idle.code, "approval_required");
  assert.equal(idle.connected, false);
  const production = await beginOwnershipTopologyRead([], {
    BROWNSTORE_OWNERSHIP_TOPOLOGY: TOPOLOGY_APPROVAL,
  }, { connect() { throw new Error("connected"); } });
  assert.equal(production.code, "production_execution_not_enabled");
  const loopback = await beginOwnershipTopologyRead([], {
    BROWNSTORE_OWNERSHIP_TOPOLOGY: TOPOLOGY_APPROVAL,
    BROWNSTORE_OWNERSHIP_TOPOLOGY_HARNESS: "1",
    BROWNSTORE_OWNERSHIP_TOPOLOGY_PORT: "27017",
  }, { connect() { throw new Error("connected"); } });
  assert.equal(loopback.code, "production_target_rejected");
  assert.equal(commandLineRejected(["mongodb://127.0.0.1/brownstore"]), true);
  const described = await runScript(["--describe"]);
  assert.equal(described.code, 0);
  assert.equal(JSON.parse(described.stdout).connects, false);
  assert.equal(described.stdout.includes(VERIFY_PWD), false);
  const refused = await runScript();
  assert.equal(refused.code, 2);
  for (const [file, hash] of Object.entries(PRESERVED_HASHES)) {
    const actual = createHash("sha256").update(fs.readFileSync(new URL(`../${file}`, import.meta.url))).digest("hex");
    assert.equal(actual, hash, file);
  }
  const source = fs.readFileSync(new URL("./scripts/giniSkuOwnershipTopology.js", import.meta.url), "utf8");
  for (const token of ["createIndex(", "grantRole", "dropDatabase", "insertOne", "updateOne"]) {
    assert.equal(source.includes(token), false, token);
  }
});

test("an isolated verify user can read topology and cannot create ownership collections", { timeout: 180000 }, async () => {
  const memory = await MongoMemoryServer.create({ auth: { enable: true, customRootName: "local-root", customRootPwd: ROOT_PWD } });
  const address = memory.instanceInfo;
  const host = address.ip === "0.0.0.0" ? "127.0.0.1" : address.ip;
  assert.equal(host, "127.0.0.1");
  assert.notEqual(address.port, 27017);
  const root = new MongoClient(`mongodb://${host}:${address.port}`, {
    ...readOnlyClientOptions(),
    auth: { username: "local-root", password: ROOT_PWD },
    authSource: "admin",
    directConnection: true,
  });
  let verify;
  try {
    await root.connect();
    const admin = root.db("admin");
    await admin.command({
      createRole: "brownstoreGiniVerify",
      privileges: GINI_VERIFY_PRIVILEGES.map((item) => ({ resource: { ...item.resource }, actions: [...item.actions] })),
      roles: [],
    });
    await admin.command({
      createUser: "brownstore-gini-verify",
      pwd: VERIFY_PWD,
      roles: [{ role: "brownstoreGiniVerify", db: "admin" }],
    });
    const report = await beginOwnershipTopologyRead([], {
      BROWNSTORE_OWNERSHIP_TOPOLOGY: TOPOLOGY_APPROVAL,
      BROWNSTORE_OWNERSHIP_TOPOLOGY_HARNESS: "1",
      BROWNSTORE_OWNERSHIP_TOPOLOGY_PORT: String(address.port),
      BROWNSTORE_AUTH_CREDENTIALS: "unused-local-name",
      BROWNSTORE_CREDENTIAL_UID: "1000",
    }, { io: credentialIo(), uid: 1000 });
    const printed = JSON.stringify(report);
    assert.equal(printed.includes(VERIFY_PWD), false);
    assert.equal(printed.includes(ADMIN_PWD), false);
    assert.equal(printed.includes(ROOT_PWD), false);
    assert.equal(report.connected, true);
    assert.equal(report.username, "brownstore-gini-verify");
    assert.equal(report.topology, "standalone");
    assert.equal(report.transactionSupported, false);
    assert.equal(report.code, "transaction_unsupported");
    assert.equal(report.indexesCreated, false);
    assert.equal(report.databaseWrites, 0);
    assert.equal(report.authorizesSend, false);
    assert.equal(report.saveEnabled, false);
    assert.equal(report.collections.giniskuownerships, false);
    assert.equal(report.collections.giniskuownershipaudits, false);
    assert.equal(report.collections.giniskucoordinations, false);
    verify = new MongoClient(`mongodb://${host}:${address.port}`, {
      ...readOnlyClientOptions(),
      auth: { username: "brownstore-gini-verify", password: VERIFY_PWD },
      authSource: "admin",
      directConnection: true,
    });
    await verify.connect();
    await assert.rejects(
      () => verify.db("brownstore").collection("giniskuownerships").insertOne({ merchantId: "gini", skuKey: "abc123" }),
      (err) => err?.code === 13
    );
    const names = (await verify.db("brownstore").listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name);
    assert.equal(names.includes("giniskuownerships"), false);
  } finally {
    await verify?.close().catch(() => {});
    await root.close().catch(() => {});
    await memory.stop();
  }
});

test("index rehearsal creates, rejects duplicates, and rolls back without touching preserved records", { timeout: 180000 }, async () => {
  const memory = await MongoMemoryServer.create();
  const client = new MongoClient(memory.getUri());
  try {
    await client.connect();
    const port = memory.instanceInfo.port;
    assert.notEqual(port, 27017);
    const proof = { database: REHEARSAL_DATABASE, host: "127.0.0.1", port };
    const db = client.db(REHEARSAL_DATABASE);
    await db.collection("giniskucreateattempts").insertOne({ sku: "8096", payloadHash: CREATE_HASH, status: "confirmed" });
    await db.collection("giniproductupdateaudits").insertOne({ sku: "8096", action: "historical" });
    await db.collection("ginivariantparentowners").insertOne({ skuKey: "38104", vendorId: "kept" });
    const blocked = await rehearseOwnershipIndexMigration(client.db("brownstore"), proof);
    assert.equal(blocked.code, "rehearsal_database_required");
    assert.equal(blocked.indexesCreated, false);
    const wrongPort = await rehearseOwnershipIndexMigration(db, { ...proof, port: 27017 });
    assert.equal(wrongPort.code, "production_target_rejected");
    await db.collection("giniskuownerships").insertMany([
      { merchantId: "gini", skuKey: "abc123", status: "unresolved" },
      { merchantId: "gini", skuKey: "abc123", status: "unresolved" },
    ]);
    const withheld = await rehearseOwnershipIndexMigration(db, proof);
    assert.equal(withheld.code, "duplicates_block_index_creation");
    assert.equal(withheld.indexesCreated, false);
    const kept = await rollbackOwnershipIndexRehearsal(db, proof);
    assert.equal(kept.code, "rollback_refused_documents_present");
    assert.equal(await db.collection("giniskuownerships").countDocuments(), 2);
    await db.collection("giniskuownerships").deleteMany({});
    const ready = await rehearseOwnershipIndexMigration(db, proof);
    assert.equal(ready.indexesCreated, true);
    assert.equal(ready.saveEnabled, false);
    assert.equal(ready.authorizesSend, false);
    const ownership = db.collection("giniskuownerships");
    await ownership.insertOne({ merchantId: "gini", skuKey: "abc123", status: "unresolved", relationship: "duplicate_listing", ownerProductId: "" });
    await assert.rejects(
      () => ownership.insertOne({ merchantId: "gini", skuKey: "abc123", status: "unresolved", relationship: "duplicate_listing", ownerProductId: "" }),
      (err) => err?.code === 11000
    );
    await ownership.insertOne({ merchantId: "gini", skuKey: "other", status: "unresolved", relationship: "duplicate_listing", ownerProductId: "" });
    await ownership.insertOne({ merchantId: "gini", skuKey: "owned-a", status: "selected", relationship: "duplicate_listing", ownerProductId: "product-a" });
    await assert.rejects(
      () => ownership.insertOne({ merchantId: "gini", skuKey: "owned-b", status: "selected", relationship: "duplicate_listing", ownerProductId: "product-a" }),
      (err) => err?.code === 11000
    );
    await db.collection("giniskucoordinations").insertOne({ merchantId: "gini", skuKey: "abc123", epoch: 0, holder: "" });
    await assert.rejects(
      () => db.collection("giniskucoordinations").insertOne({ merchantId: "gini", skuKey: "abc123", epoch: 1, holder: "send" }),
      (err) => err?.code === 11000
    );
    await db.collection("giniskuownershipaudits").insertOne({ merchantId: "gini", skuKey: "abc123", version: 1 });
    await assert.rejects(
      () => db.collection("giniskuownershipaudits").insertOne({ merchantId: "gini", skuKey: "abc123", version: 1 }),
      (err) => err?.code === 11000
    );
    await db.collection("giniskuownershipaudits").insertOne({ merchantId: "gini", skuKey: "abc123", version: 2 });
    for (const name of ["giniskuownerships", "giniskuownershipaudits", "giniskucoordinations"]) {
      await db.collection(name).deleteMany({});
    }
    const rolled = await rollbackOwnershipIndexRehearsal(db, proof);
    assert.equal(rolled.rolledBack, true);
    assert.deepEqual(rolled.preserved, PRESERVED_REHEARSAL_COLLECTIONS);
    const attempt = await db.collection("giniskucreateattempts").findOne({ sku: "8096" });
    assert.equal(attempt.payloadHash, CREATE_HASH);
    assert.equal(await db.collection("giniproductupdateaudits").countDocuments(), 1);
    assert.equal((await db.collection("ginivariantparentowners").findOne({ skuKey: "38104" })).vendorId, "kept");
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name);
    assert.equal(names.includes("giniskuownerships"), false);
    assert.equal(names.includes("giniskucoordinations"), false);
    assert.equal(names.includes("giniskuownershipaudits"), false);
  } finally {
    await client.close();
    await memory.stop();
  }
});

test("standalone writes are not an atomic ownership commit, and a replica set transaction is", { timeout: 180000 }, async () => {
  const comparison = compareOwnershipPersistence();
  assert.equal(comparison.recommended, "replica_set_transaction");
  assert.equal(comparison.independentWrites, "rejected");
  assert.equal(comparison.approaches.replicaSet.equivalent, true);
  assert.equal(comparison.approaches.singleDocument.equivalent, false);
  assert.equal(comparison.saveEnabled, false);
  const standaloneHello = { standalone: true, maxWireVersion: 21, logicalSessionTimeoutMinutes: 30, isWritablePrimary: true };
  assert.equal(assessAtomicOwnershipCommit({ hello: standaloneHello, indexesVerified: true }).code, "transaction_unsupported");
  assert.equal(assessAtomicOwnershipCommit({ hello: standaloneHello, indexesVerified: true }).writes, 0);

  const memory = await MongoMemoryServer.create();
  const client = new MongoClient(memory.getUri());
  try {
    await client.connect();
    const db = client.db("ownership-hazard-rehearsal");
    const ownership = db.collection("giniskuownerships");
    await ownership.insertOne({ merchantId: "gini", skuKey: "abc123", version: 1, ownerProductId: "product-a" });
    await ownership.updateOne({ merchantId: "gini", skuKey: "abc123", version: 1 }, { $set: { version: 2, ownerProductId: "product-b" } });
    let auditWritten = false;
    try {
      throw Object.assign(new Error("audit_failed"), { code: "audit_failed" });
    } catch {
      auditWritten = false;
    }
    assert.equal(auditWritten, false);
    assert.equal((await ownership.findOne({ skuKey: "abc123" })).version, 2);
    assert.equal(await db.collection("giniskuownershipaudits").countDocuments(), 0);
  } finally {
    await client.close();
    await memory.stop();
  }

  const { MongoMemoryReplSet } = await import("mongodb-memory-server");
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: "ownership-tx-rehearsal", storageEngine: "wiredTiger", name: "ownership-d-rs" },
  });
  const replicaClient = new MongoClient(replica.getUri("ownership-tx-rehearsal"), { retryWrites: false, directConnection: false });
  try {
    await replicaClient.connect();
    const port = replica.servers[0]?.instanceInfo?.port;
    assert.notEqual(port, 27017);
    const hello = await replicaClient.db("admin").command({ hello: 1 });
    assert.equal(hello.setName, "ownership-d-rs");
    assert.equal(assessAtomicOwnershipCommit({ hello, indexesVerified: true }).code, "ownership_save_not_enabled");
    const db = replicaClient.db("ownership-tx-rehearsal");
    const session = replicaClient.startSession();
    try {
      await assert.rejects(() => session.withTransaction(async () => {
        await db.collection("giniskuownerships").insertOne({ merchantId: "gini", skuKey: "abc123", version: 1 }, { session });
        await db.collection("giniskuownershipaudits").insertOne({ merchantId: "gini", skuKey: "abc123", version: 1 }, { session });
        throw new Error("abort_rehearsal");
      }));
    } finally {
      await session.endSession();
    }
    assert.equal(await db.collection("giniskuownerships").countDocuments(), 0);
    assert.equal(await db.collection("giniskuownershipaudits").countDocuments(), 0);
    const commit = replicaClient.startSession();
    try {
      await commit.withTransaction(async () => {
        await db.collection("giniskuownerships").insertOne({ merchantId: "gini", skuKey: "abc123", version: 1 }, { session: commit });
        await db.collection("giniskucoordinations").insertOne({ merchantId: "gini", skuKey: "abc123", epoch: 1, holder: "ownership_mutation" }, { session: commit });
        await db.collection("giniskuownershipaudits").insertOne({ merchantId: "gini", skuKey: "abc123", version: 1 }, { session: commit });
      });
    } finally {
      await commit.endSession();
    }
    assert.equal(await db.collection("giniskuownerships").countDocuments(), 1);
    assert.equal(await db.collection("giniskucoordinations").countDocuments(), 1);
    assert.equal(await db.collection("giniskuownershipaudits").countDocuments(), 1);
  } finally {
    await replicaClient.close();
    await replica.stop();
  }
});

test("the reconciliation permission gap stays a separate DBA grant", () => {
  const route = explainFullReconcileRoute();
  assert.equal(route.connects, false);
  assert.equal(route.changesPrivileges, false);
  assert.equal(route.observedGrantDryRun, "admin_grant_scope_insufficient");
  assert.equal(route.authorizedAdministrationPrincipal, "");
  assert.deepEqual(route.fullReconcileUnreadCollections, UNAVAILABLE_EVIDENCE.map((item) => item.collection));
  assert.deepEqual([...VERIFY_GRANT_COLLECTIONS], ["commissions", "giniproductupdateaudits", "ginisyncproductresults", "ginivariantparentowners", "catalogblocks"]);
  assert.equal(CREATE_GATE_NAMES.length + NON_CREATE_GATE_NAMES.length, 28);
  assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
  assert.equal(isBlockedCreatePilot("11819", "6ac61c73d59261fbdd385beb"), true);
  assert.equal(mongoose.connection.readyState, 0);
});
