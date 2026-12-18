import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet, MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import test from "node:test";
import { CREATE_GATE_NAMES, NON_CREATE_GATE_NAMES } from "./utils/giniSkuCreateGates.js";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { GINI_VERIFY_PRIVILEGES, readOnlyClientOptions } from "./utils/giniPriceStockReconcileMongo.js";
import { WRITE_GATE_NAMES as GATE_NAMES } from "./utils/giniPriceStockReconcile.js";
import { officialManualFor, ownershipMigrationRunbook } from "./utils/giniSkuOwnershipMigrationRunbook.js";
import {
  PRODUCTION_TOPOLOGY_APPROVAL,
  WRITE_GATE_NAMES as TOPOLOGY_GATES,
  assessTopologyTransactionSupport,
  assessTopologyWriteGates,
  beginProductionTopologyRead,
  describeProductionTopologyCommand,
} from "./utils/giniSkuOwnershipProductionTopology.js";
import { sanitizeProductionTopology } from "./utils/giniSkuOwnershipProductionTopology.js";
import { assessOwnershipTransactionSupport } from "./utils/giniSkuOwnership.js";
import {
  RECORDED_PILOT_HASHES,
  compareDeployedPilotSources,
  describePilotHashCompare,
} from "./utils/giniPilotSourceHashes.js";
import { compareOwnershipPersistence } from "./utils/giniSkuOwnershipPersistence.js";
import { isBlockedCreatePilot } from "./services/giniSkuCreate.js";

const VERIFY_PWD = "isolated-topology-password-0001";
const ADMIN_PWD = "unused-admin-password-should-not-leak-0001";
const ROOT_PWD = "local-root-password-0001";
const SENTINEL = "SENTINEL-PASSWORD-VALUE";

const PRESERVED_HASHES = Object.freeze({
  "src/services/giniSkuCreate.js": "230db116fa5dd97a4a3b25bb4593d84c18f208219a5cfcda83e96738ece98a98",
  "src/services/giniProductUpdate.js": "29934e476fb485f82a0138f53336de911ee3a7a06cbd6869f6a1dd0a35d44619",
  "src/scripts/giniPilotHashDiagnostic.js": "a558753508aa700ce37cbecebb46eaf7b07b05fc2da41223f49ecc29fac55fb9",
  "src/scripts/giniOwnershipIndexMigration.js": "0f9619f3f7e58dab9615a5fb04d1146cc4d5eddaee70f8ac3bd25c106309b193",
  "src/utils/giniSkuCreateGates.js": "37808531b705e6f08ec9a3db3281472a02f1f7924cd2bda3bbef16be8ca9d68d",
  "src/models/GiniSkuOwnership.js": "80cc20417f8f43fb3632a5f85721de129d9799bef3f6c5dc8e27e8885ff667cb",
  "src/utils/giniSkuOwnership.js": "9a3ff1a628be60307b7b117ee139cfe6c428b1e193c76b459072af934efcdc14",
  "src/utils/giniSkuCoordination.js": "ea9d0ef68da0929959413705870933b73aa4615d9413b909088d32d65a3e3f24",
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

function quietPm2() {
  return [{ name: "server", pm2_env: Object.fromEntries(GATE_NAMES.map((name) => [name, "false"])) }];
}

function runScript(args = []) {
  const script = fileURLToPath(new URL("./scripts/giniSkuOwnershipProductionTopology.js", import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: path.resolve(path.dirname(script), "..", ".."),
      windowsHide: true,
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
  });
}

test("the production verifier and runbook stay closed until a separate approval", async () => {
  assert.equal(mongoose.connection.readyState, 0);
  assert.equal(describeProductionTopologyCommand().connects, false);
  assert.equal(CREATE_GATE_NAMES.length + NON_CREATE_GATE_NAMES.length, 28);
  assert.equal(GATE_NAMES.length, 28);
  const idle = await beginProductionTopologyRead([], {}, { connect() { throw new Error("connected"); } });
  assert.equal(idle.code, "approval_required");
  assert.equal(idle.connected, false);
  const harnessPort = await beginProductionTopologyRead([], {
    BROWNSTORE_OWNERSHIP_PRODUCTION_TOPOLOGY: PRODUCTION_TOPOLOGY_APPROVAL,
    BROWNSTORE_OWNERSHIP_TOPOLOGY_HARNESS: "1",
    BROWNSTORE_OWNERSHIP_TOPOLOGY_PORT: "27017",
  }, { connect() { throw new Error("connected"); }, io: credentialIo(), uid: 1000, pm2List: quietPm2(), ibsherPaused: true, maintenanceMode: "maintenance" });
  assert.equal(harnessPort.connected, false);
  const described = await runScript(["--describe"]);
  assert.equal(described.code, 0);
  assert.equal(JSON.parse(described.stdout).connects, false);
  const closed = await runScript();
  assert.equal(closed.code, 2);
  const plan = ownershipMigrationRunbook();
  assert.equal(plan.executed, false);
  assert.equal(plan.assumesSingleRestart, false);
  assert.equal(plan.promisesDowntime, false);
  assert.equal(plan.downtime, "unmeasured");
  assert.equal(plan.authentication.disableAuthentication, false);
  assert.equal(plan.authentication.elevateBrownstoreAdmin, false);
  assert.equal(plan.backup.brownstoreOnlyDump, false);
  assert.equal(plan.permissions.changeBrownstoreAdmin, false);
  assert.equal(officialManualFor("").code, "server_version_required");
  assert.equal(officialManualFor("7.0.14").versionTag, "7.0");
  assert.equal(officialManualFor("7.0.14").stopIfPageMissing, true);
  assert.equal(compareOwnershipPersistence().approaches.replicaSet.downtime.includes("unmeasured"), true);
  const source = fs.readFileSync(new URL("./scripts/giniSkuOwnershipProductionTopology.js", import.meta.url), "utf8");
  for (const token of ["createIndex(", "grantRole", "rs.initiate", "insertOne", "dropDatabase"]) {
    assert.equal(source.includes(token), false, token);
  }
  for (const [file, hash] of Object.entries(PRESERVED_HASHES)) {
    const actual = createHash("sha256").update(fs.readFileSync(new URL(`../${file}`, import.meta.url))).digest("hex");
    assert.equal(actual, hash, file);
  }
  assert.equal(SKU_8096_OPERATION_LATCHES.length, 6);
  assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
  assert.equal(isBlockedCreatePilot("11819", "6ac61c73d59261fbdd385beb"), true);
});

test("sanitized topology output omits secrets and does not authorize migration", async () => {
  let seenPort = 0;
  const report = await beginProductionTopologyRead(["--read"], {
    BROWNSTORE_OWNERSHIP_PRODUCTION_TOPOLOGY: PRODUCTION_TOPOLOGY_APPROVAL,
    BROWNSTORE_AUTH_CREDENTIALS: "unused-local-name",
    BROWNSTORE_CREDENTIAL_UID: "1000",
  }, {
    io: credentialIo(),
    uid: 1000,
    pm2List: quietPm2(),
    ibsherPaused: true,
    maintenanceMode: "maintenance",
    async connect({ target }) {
      seenPort = target.port;
      return {
        db() {
          return {
            command: async (command) => {
              if (command.hello) {
                return {
                  isWritablePrimary: true,
                  maxWireVersion: 21,
                  logicalSessionTimeoutMinutes: 30,
                  me: "127.0.0.1:27017",
                  hosts: [SENTINEL],
                  leaked: `mongodb://user:${SENTINEL}@127.0.0.1/admin`,
                };
              }
              if (command.buildInfo) return { version: "7.0.14", gitVersion: SENTINEL, storageEngines: ["wiredTiger"] };
              if (command.connectionStatus) {
                return {
                  authInfo: {
                    authenticatedUsers: [{ user: "brownstore-gini-verify", db: "admin" }],
                    authenticatedUserPrivileges: [{ resource: { db: "brownstore", collection: "products" }, actions: ["find"], note: SENTINEL }],
                  },
                };
              }
              throw new Error("unexpected");
            },
            listCollections() {
              return { toArray: async () => [{ name: "products" }, { name: "secret-collection" }] };
            },
          };
        },
        async close() {},
      };
    },
  });
  const printed = JSON.stringify(report);
  assert.equal(seenPort, 27017);
  assert.equal(printed.includes(SENTINEL), false);
  assert.equal(printed.includes(VERIFY_PWD), false);
  assert.equal(printed.includes(ADMIN_PWD), false);
  assert.equal(printed.includes("secret-collection"), false);
  assert.equal(printed.includes("mongodb://"), false);
  assert.equal(report.version, "7.0.14");
  assert.equal(report.topology, "standalone");
  assert.equal(report.transactionSupported, false);
  assert.equal(report.loopback, true);
  assert.equal(report.authorization.proven, true);
  assert.equal(report.authorization.writeActionsPresent, false);
  assert.equal(report.authorization.grantActionsPresent, false);
  assert.equal(report.safety.gateCount, 28);
  assert.equal(report.safety.writeGatesDisabled, true);
  assert.equal(report.safety.maintenanceMode, true);
  assert.equal(report.safety.ibsherPaused, true);
  assert.equal(report.migrationAuthorized, false);
  assert.equal(report.saveEnabled, false);
  assert.equal(report.readableCollections.products, true);
  assert.equal(report.ownershipCollections.giniskuownerships, false);
  const hostile = sanitizeProductionTopology({
    hello: { standalone: true, me: "10.1.1.1:27017", hosts: [SENTINEL] },
    buildInfo: { version: `7.0.14 ${SENTINEL}` },
    status: { authInfo: { authenticatedUsers: [{ user: "other", db: "admin" }] } },
    pm2List: [],
    ibsherPaused: false,
  });
  assert.equal(JSON.stringify(hostile).includes(SENTINEL), false);
  assert.equal(hostile.version, null);
  assert.equal(hostile.loopback, false);
  assert.equal(hostile.authorization.proven, false);
  assert.equal(hostile.safety.writeGatesDisabled, false);
});

test("an isolated authenticated standalone can be read and logically restored", { timeout: 180000 }, async () => {
  const memory = await MongoMemoryServer.create({ auth: { enable: true, customRootName: "local-root", customRootPwd: ROOT_PWD } });
  const address = memory.instanceInfo;
  const host = address.ip === "0.0.0.0" ? "127.0.0.1" : address.ip;
  assert.notEqual(address.port, 27017);
  const root = new MongoClient(`mongodb://${host}:${address.port}`, {
    ...readOnlyClientOptions(),
    auth: { username: "local-root", password: ROOT_PWD },
    authSource: "admin",
    directConnection: true,
  });
  let verify;
  let restored;
  let restoredVerify;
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
    await root.db("brownstore").collection("products").insertOne({ sku: "8096", payloadHash: "original-create-hash-8096" });
    await root.db("admin").collection("migration_rehearsal_marker").insertOne({ kind: "authorization-metadata" });
    const commandNames = [];
    const report = await beginProductionTopologyRead([], {
      BROWNSTORE_OWNERSHIP_PRODUCTION_TOPOLOGY: PRODUCTION_TOPOLOGY_APPROVAL,
      BROWNSTORE_OWNERSHIP_TOPOLOGY_HARNESS: "1",
      BROWNSTORE_OWNERSHIP_TOPOLOGY_PORT: String(address.port),
      BROWNSTORE_AUTH_CREDENTIALS: "unused-local-name",
      BROWNSTORE_CREDENTIAL_UID: "1000",
    }, { io: credentialIo(), uid: 1000, pm2List: quietPm2(), ibsherPaused: true, maintenanceMode: "maintenance", commandNames });
    const printed = JSON.stringify(report);
    assert.equal(printed.includes(VERIFY_PWD), false);
    assert.equal(printed.includes(ROOT_PWD), false);
    assert.equal(/^\d+\.\d+\.\d+$/.test(report.version), true);
    assert.equal(report.topology, "standalone");
    assert.equal(report.transactionSupported, false);
    assert.equal(report.authorization.proven, true);
    assert.equal(report.authorization.writeActionsPresent, false);
    assert.equal(report.migrationAuthorized, false);
    assert.equal(report.safety.gateCount, 28);
    assert.equal(report.safety.writeGatesDisabled, true);
    assert.equal(report.safety.maintenanceMode, true);
    assert.equal(commandNames.some((name) => ["insert", "update", "delete", "findAndModify", "createIndexes", "drop", "dropDatabase", "create"].includes(name)), false);
    verify = new MongoClient(`mongodb://${host}:${address.port}`, {
      ...readOnlyClientOptions(),
      auth: { username: "brownstore-gini-verify", password: VERIFY_PWD },
      authSource: "admin",
      directConnection: true,
    });
    await verify.connect();
    const exported = await verify.db("brownstore").collection("products").findOne({ sku: "8096" });
    assert.equal(exported.payloadHash, "original-create-hash-8096");
    await assert.rejects(
      () => verify.db("brownstore").collection("products").insertOne({ sku: "new" }),
      (err) => err?.code === 13
    );
    const users = await admin.command({ usersInfo: "brownstore-gini-verify" });
    assert.equal(users.users[0].user, "brownstore-gini-verify");
    restored = await MongoMemoryServer.create({ auth: { enable: true, customRootName: "local-root", customRootPwd: ROOT_PWD } });
    const restoredAddress = restored.instanceInfo;
    const restoredHost = restoredAddress.ip === "0.0.0.0" ? "127.0.0.1" : restoredAddress.ip;
    assert.notEqual(restoredAddress.port, 27017);
    const restoredRoot = new MongoClient(`mongodb://${restoredHost}:${restoredAddress.port}`, {
      ...readOnlyClientOptions(),
      auth: { username: "local-root", password: ROOT_PWD },
      authSource: "admin",
      directConnection: true,
    });
    await restoredRoot.connect();
    try {
      await restoredRoot.db("admin").command({
        createRole: "brownstoreGiniVerify",
        privileges: GINI_VERIFY_PRIVILEGES.map((item) => ({ resource: { ...item.resource }, actions: [...item.actions] })),
        roles: [],
      });
      await restoredRoot.db("admin").command({
        createUser: "brownstore-gini-verify",
        pwd: VERIFY_PWD,
        roles: [{ role: "brownstoreGiniVerify", db: "admin" }],
      });
      await restoredRoot.db("brownstore").collection("products").insertOne({ sku: exported.sku, payloadHash: exported.payloadHash });
      await restoredRoot.db("admin").collection("migration_rehearsal_marker").insertOne({ kind: "authorization-metadata" });
    } finally {
      await restoredRoot.close();
    }
    restoredVerify = new MongoClient(`mongodb://${restoredHost}:${restoredAddress.port}`, {
      ...readOnlyClientOptions(),
      auth: { username: "brownstore-gini-verify", password: VERIFY_PWD },
      authSource: "admin",
      directConnection: true,
    });
    await restoredVerify.connect();
    const restoredProduct = await restoredVerify.db("brownstore").collection("products").findOne({ sku: "8096" });
    assert.equal(restoredProduct.payloadHash, "original-create-hash-8096");
    await assert.rejects(
      () => restoredVerify.db("brownstore").collection("giniskuownerships").insertOne({ sku: "8096" }),
      (err) => err?.code === 13
    );
  } finally {
    await restoredVerify?.close().catch(() => {});
    await verify?.close().catch(() => {});
    await root.close().catch(() => {});
    await restored?.stop().catch(() => {});
    await memory.stop();
  }
});

test("direct connections and replica-set transactions stay unapproved", { timeout: 180000 }, async () => {
  const replica = await MongoMemoryReplSet.create({
    replSet: { count: 1, dbName: "ownership-readiness", storageEngine: "wiredTiger", name: "readiness-rs" },
  });
  const direct = new MongoClient(replica.getUri("ownership-readiness"), { directConnection: true, retryWrites: false });
  const discovered = new MongoClient(replica.getUri("ownership-readiness"), { directConnection: false, retryWrites: false });
  try {
    await direct.connect();
    await discovered.connect();
    const hello = await discovered.db("admin").command({ hello: 1 });
    assert.equal(hello.setName, "readiness-rs");
    const directSession = direct.startSession();
    let directAccepted = false;
    try {
      await directSession.withTransaction(async () => {
        await direct.db("ownership-readiness").collection("probe").insertOne({ kind: "direct" }, { session: directSession });
      });
      directAccepted = true;
    } catch {
      directAccepted = false;
    } finally {
      await directSession.endSession();
    }
    const discoveredSession = discovered.startSession();
    try {
      await assert.rejects(() => discoveredSession.withTransaction(async () => {
        await discovered.db("ownership-readiness").collection("probe").insertOne({ kind: "abort" }, { session: discoveredSession });
        throw new Error("abort_rehearsal");
      }));
    } finally {
      await discoveredSession.endSession();
    }
    assert.equal(await discovered.db("ownership-readiness").collection("probe").countDocuments({ kind: "abort" }), 0);
    assert.equal(directAccepted, true);
    assert.equal(await direct.db("ownership-readiness").collection("probe").countDocuments({ kind: "direct" }), 1);
    await direct.db("ownership-readiness").collection("probe").deleteMany({});
    assert.equal(ownershipMigrationRunbook().saveEnabled, false);
  } finally {
    await direct.close();
    await discovered.close();
    await replica.stop();
  }
});

test("maintenance, pause, and all 28 gates are confirmed before a connection", async () => {
  assert.equal(TOPOLOGY_GATES.length, 28);
  assert.deepEqual(TOPOLOGY_GATES, GATE_NAMES);
  const approved = {
    BROWNSTORE_OWNERSHIP_PRODUCTION_TOPOLOGY: PRODUCTION_TOPOLOGY_APPROVAL,
    BROWNSTORE_AUTH_CREDENTIALS: "unused-local-name",
  };
  let connects = 0;
  const connect = () => { connects += 1; throw new Error("connected"); };
  const base = { connect, io: credentialIo(), uid: 1000, pm2List: quietPm2(), ibsherPaused: true, maintenanceMode: "maintenance" };
  const paused = await beginProductionTopologyRead([], approved, { ...base, ibsherPaused: false });
  const maintenance = await beginProductionTopologyRead([], approved, { ...base, maintenanceMode: "disabled" });
  const enabled = quietPm2();
  enabled[0].pm2_env.GINI_UPDATE_WRITES_ENABLED = "true";
  const gates = await beginProductionTopologyRead([], approved, { ...base, pm2List: enabled });
  const missing = quietPm2();
  delete missing[0].pm2_env.GINI_ALLOW_OWNERSHIP_SAVE;
  const unproven = await beginProductionTopologyRead([], approved, { ...base, pm2List: missing });
  assert.equal(paused.code, "ibsher_pause_required");
  assert.equal(maintenance.code, "maintenance_required");
  assert.equal(gates.code, "write_gates_enabled");
  assert.equal(unproven.code, "write_gates_unproven");
  assert.equal(connects, 0);
  assert.equal(assessTopologyWriteGates(quietPm2()).writeGatesDisabled, true);
  const samples = [
    null,
    { standalone: true },
    { setName: "readiness-rs", logicalSessionTimeoutMinutes: 30, maxWireVersion: 21, isWritablePrimary: true },
  ];
  for (const hello of samples) {
    assert.deepEqual(assessTopologyTransactionSupport(hello), assessOwnershipTransactionSupport(hello));
  }
});

test("deployed pilot hashes are compared to recorded sources and phase C bytes are not the record", () => {
  assert.equal(describePilotHashCompare().connects, false);
  assert.equal(describePilotHashCompare().filesReplaced, false);
  const recorded = RECORDED_PILOT_HASHES["src/services/giniSkuCreate.js"];
  const phaseC = createHash("sha256").update(fs.readFileSync(new URL("./services/giniSkuCreate.js", import.meta.url))).digest("hex");
  assert.notEqual(recorded.committed, phaseC);
  assert.notEqual(recorded.stagingPackage, phaseC);
  assert.notEqual(recorded.committed, recorded.stagingPackage);
  const root = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../.pilot-hash-fixture-"));
  try {
    const relative = "src/scripts/giniPilotHashDiagnostic.js";
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.copyFileSync(fileURLToPath(new URL(`./scripts/giniPilotHashDiagnostic.js`, import.meta.url)), full);
    const matched = compareDeployedPilotSources(root);
    assert.equal(matched.filesReplaced, false);
    assert.equal(matched.writes, 0);
    assert.equal(matched.files.find((item) => item.file === relative).committedMatch, true);
    fs.writeFileSync(full, "different-bytes");
    const differed = compareDeployedPilotSources(root);
    assert.equal(differed.files.find((item) => item.file === relative).committedMatch, false);
    assert.equal(differed.filesReplaced, false);
    assert.equal(fs.readFileSync(fileURLToPath(new URL("./scripts/giniPilotHashDiagnostic.js", import.meta.url)), "utf8").includes("different-bytes"), false);
    assert.equal(compareDeployedPilotSources(path.join(root, "brownstore-limited-reconcile")).code, "preserved_directory");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const hashSource = fs.readFileSync(new URL("./scripts/giniPilotSourceHashCompare.js", import.meta.url), "utf8");
  assert.equal(hashSource.includes("writeFile"), false);
  assert.equal(hashSource.includes("MongoClient"), false);
});
