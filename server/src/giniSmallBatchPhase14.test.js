import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  PHASE14_APPLICATION_DATABASE,
  PHASE14_OPERATOR_FLAG,
  PHASE14_READ_ONLY_FLAG,
  PHASE14_REQUIRED_INDEXES,
  classifyPhase14Command,
  classifyPhase14Namespace,
  closePhase14Client,
  evaluatePhase14,
  externalSendPermitted,
  inspectTopology,
  classifyPhase14Privileges,
  phase14ClientOptions,
  phase14FailureCode,
  phase14InspectionDatabase,
  phase14Report,
  preparePhase14Run,
  resolvePhase14Database,
  runPhase14Preflight,
  silencePhase14CommandMonitoring,
  withPhase14Cleanup,
} from "./utils/giniSmallBatchPhase14.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const utilPath = path.join(root, "server/src/utils/giniSmallBatchPhase14.js");
const scriptPath = path.join(root, "server/src/scripts/giniSmallBatchPhase14.js");
const testPath = path.join(root, "server/src/giniSmallBatchPhase14.test.js");
const approved = [PHASE14_OPERATOR_FLAG, PHASE14_READ_ONLY_FLAG];
const SECRET = "phase14-test-secret";
const FAKE_TARGET = `mongodb://phase14-user:${SECRET}@127.0.0.1:9/brownstore`;

function filesIn(dir, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) filesIn(full, found);
    else if (entry.name.endsWith(".js")) found.push(full);
  }
  return found;
}

function status(report, id) {
  return report.checks.find((item) => item.id === id);
}

function closed(report) {
  assert.equal(report.readOnly, true);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.executionReady, false);
  assert.equal(report.batchAuthorized, false);
  assert.equal(report.updateAuthorization, false);
  assert.equal(report.productionPersistenceConnected, false);
  assert.equal(report.enabled, false);
  assert.equal(report.executorConnected, false);
  assert.equal(report.sendPermitted, false);
  assert.equal(report.productionDurable, false);
  assert.equal(report.oneMemberMajorityIsProductionDurability, false);
}

function collections(present) {
  const collections = {};
  for (const spec of PHASE14_REQUIRED_INDEXES) {
    collections[spec.collection] = collections[spec.collection] || { missing: !present, indexes: [] };
    if (present) {
      collections[spec.collection].missing = false;
      collections[spec.collection].indexes.push({ key: spec.key, unique: true, sparse: spec.sparse === true });
    }
  }
  return { unauthorized: false, collections };
}

function observed(overrides = {}) {
  return {
    clientRetryWrites: false,
    hello: {
      unauthorized: false,
      standalone: false,
      setName: "brownstore",
      isWritablePrimary: true,
      primaryPresent: true,
      logicalSessionTimeoutMinutes: 30,
      maxWireVersion: 21,
      writeConcernMajorityJournalDefault: true,
    },
    replSet: { unauthorized: false, votes: 3, votesComplete: true },
    writeConcern: { unauthorized: false, state: "majority" },
    journal: { unauthorized: false, enabled: true },
    indexes: collections(true),
    privileges: { unauthorized: false, classification: "read_only" },
    uri: FAKE_TARGET,
    backupEvidence: { independent: true, restoreVerified: true, method: "restore-drill" },
    ...overrides,
  };
}

function drill() {
  return {
    independent: true,
    restoreVerified: true,
    method: "restore-drill",
    evidenceId: "drill-14",
    verifier: "operator",
    verifiedAt: "2026-12-10T00:00:00.000Z",
    restoreTarget: "restore-lab",
    sourceBackupId: "backup-14",
  };
}

function throwingEnv() {
  return new Proxy({}, {
    get() {
      throw new Error("environment_read");
    },
  });
}

test("phase 14 stays unwired and cannot override the production defaults", () => {
  const source = fs.readFileSync(utilPath, "utf8");
  const script = fs.readFileSync(scriptPath, "utf8");
  const index = fs.readFileSync(path.join(root, "server/src/index.js"), "utf8");
  const packageJson = fs.readFileSync(path.join(root, "server/package.json"), "utf8");
  assert.equal(index.includes("giniSmallBatchPhase14"), false);
  assert.equal(source.includes("process.env"), false);
  assert.equal(source.includes("mongoose"), false);
  assert.equal(source.includes("performGini"), false);
  assert.equal(source.includes("fetch("), false);
  assert.equal(source.includes("startTransaction"), false);
  for (const word of ["insertOne(", "updateOne(", "deleteOne(", "bulkWrite(", ".createIndex(", ".createCollection(", "client.db()"]) {
    assert.equal(source.includes(word), false, word);
    assert.equal(script.includes(word), false, word);
  }
  assert.equal(source.includes("mongodbLogComponentSeverities"), true);
  assert.equal(script.includes("phase14ClientOptions"), true);
  assert.equal(source.includes("endSessions"), true);
  const main = script.slice(script.indexOf("export async function main"));
  const gate = main.indexOf("phase14ConnectionPermitted");
  const dotenv = main.indexOf('import("dotenv")');
  const environment = main.indexOf("process.env");
  const driver = main.indexOf('import("mongodb")');
  assert.ok(gate >= 0 && gate < dotenv && dotenv < environment && environment < driver);
  for (const file of filesIn(path.join(root, "server/src"))) {
    if (file === utilPath || file === scriptPath || file === testPath) continue;
    assert.equal(fs.readFileSync(file, "utf8").includes("giniSmallBatchPhase14"), false);
  }
  assert.equal(packageJson.split("giniSmallBatchPhase14.test.js").length, 2);
  assert.equal(externalSendPermitted(), false);
  const forced = phase14Report({
    readOnly: false,
    writesIssued: 8,
    executionReady: true,
    batchAuthorized: true,
    updateAuthorization: true,
    productionPersistenceConnected: true,
    enabled: true,
    executorConnected: true,
    sendPermitted: true,
    productionDurable: true,
    uri: FAKE_TARGET,
  });
  closed(forced);
  assert.equal(JSON.stringify(forced).includes(SECRET), false);
  assert.equal(JSON.stringify(forced).includes("mongodb://"), false);
});

test("missing approval never reads the environment or calls a connector", async () => {
  const calls = [];
  const refused = await runPhase14Preflight({
    argv: [],
    env: throwingEnv(),
    connect() {
      calls.push("connect");
      return {};
    },
  });
  assert.equal(refused.reason, "operator_approval_required");
  assert.equal(refused.connectionAttempts, 0);
  assert.equal(calls.length, 0);
  closed(refused);
  assert.equal(status(refused, "replicaSet").status, "UNKNOWN");
  assert.equal(status(refused, "backupRestore").status, "UNKNOWN");

  const oneFlag = preparePhase14Run([PHASE14_OPERATOR_FLAG], throwingEnv());
  assert.equal(oneFlag.reason, "read_only_confirmation_required");
  assert.equal(oneFlag.readEnvironment, false);
  const commandLine = preparePhase14Run([...approved, FAKE_TARGET], throwingEnv());
  assert.equal(commandLine.reason, "uri_on_command_line_rejected");
  assert.equal(commandLine.readEnvironment, false);
  const missingTarget = preparePhase14Run(approved, {});
  assert.equal(missingTarget.reason, "database_target_missing");
  assert.equal(missingTarget.readEnvironment, true);
  assert.equal(missingTarget.connect, false);
});

test("an approved inspection uses the injected double and stays closed", async () => {
  let options = null;
  const report = await runPhase14Preflight({
    argv: approved,
    env: { MONGO_URL: FAKE_TARGET },
    backupEvidence: drill(),
    async connect(requested) {
      options = requested;
      return observed();
    },
  });
  assert.deepEqual(options, { ...phase14ClientOptions(PHASE14_APPLICATION_DATABASE), readOnly: true });
  assert.equal(options.monitorCommands, false);
  assert.equal(options.dbName, PHASE14_APPLICATION_DATABASE);
  assert.deepEqual(Object.values(options.mongodbLogComponentSeverities), ["off", "off", "off", "off", "off", "off"]);
  assert.equal(report.connectionAttempts, 1);
  assert.equal(report.topologyEvidenceComplete, false);
  assert.equal(status(report, "majorityWriteConcern").status, "PASS");
  assert.equal(status(report, "operationWriteConcern").status, "UNKNOWN");
  assert.equal(status(report, "transactions").status, "PASS");
  assert.equal(status(report, "transactions").evidence.includes("no test transaction"), true);
  assert.equal(status(report, "backupRestore").status, "PASS");
  assert.equal(status(report, "multiMemberDurability").status, "PASS");
  closed(report);
  assert.equal(JSON.stringify(report).includes(SECRET), false);
  assert.equal(report.blockers.includes("batch_execution_disabled"), true);
  assert.equal(report.blockers.includes("per_sku_grants_denied"), true);
});

test("standalone, one member, missing journal, raw writes, and backup claims fail closed", () => {
  const standalone = evaluatePhase14({
    clientRetryWrites: false,
    hello: { unauthorized: false, standalone: true, setName: "", isWritablePrimary: true, primaryPresent: false, logicalSessionTimeoutMinutes: 30, maxWireVersion: 21 },
    replSet: { unauthorized: true, votes: null, votesComplete: false },
  });
  assert.equal(status(standalone, "replicaSet").status, "FAIL");
  assert.equal(status(standalone, "transactions").status, "FAIL");
  assert.equal(status(standalone, "votingMembers").status, "UNKNOWN");
  assert.equal(status(standalone, "backupRestore").status, "UNKNOWN");
  closed(standalone);

  const oneMember = evaluatePhase14(observed({
    replSet: { unauthorized: false, votes: 1, votesComplete: true },
    journal: { unauthorized: false, enabled: null },
  }));
  assert.equal(status(oneMember, "votingMembers").status, "PASS");
  assert.equal(status(oneMember, "journaling").status, "UNKNOWN");
  assert.equal(status(oneMember, "multiMemberDurability").status, "FAIL");
  assert.equal(oneMember.productionDurable, false);

  const rawWrite = evaluatePhase14(observed({
    privileges: { unauthorized: false, classification: "write" },
  }), drill());
  assert.equal(status(rawWrite, "permissions").status, "FAIL");

  const embeddedBackup = evaluatePhase14(observed(), null);
  assert.equal(status(embeddedBackup, "backupRestore").status, "UNKNOWN");
  const rejected = evaluatePhase14(observed(), { ...drill(), evidenceId: FAKE_TARGET });
  assert.equal(status(rejected, "backupRestore").status, "FAIL");
  assert.equal(JSON.stringify(rejected).includes(SECRET), false);
});

test("topology inspection issues only read commands", async () => {
  const commands = [];
  const writes = [];
  const admin = {
    async command(spec) {
      const name = Object.keys(spec).find((key) => key !== "showPrivileges");
      commands.push(name);
      if (name === "hello") {
        return { setName: "brownstore", isWritablePrimary: true, primary: "127.0.0.1:27019", logicalSessionTimeoutMinutes: 30, maxWireVersion: 21, writeConcernMajorityJournalDefault: true };
      }
      if (name === "replSetGetStatus") return { members: [{ votes: 1 }, { votes: 1 }, { votes: 1 }] };
      if (name === "getDefaultRWConcern") return { defaultWriteConcern: { w: "majority" } };
      if (name === "serverStatus") return { wiredTiger: { journal: { "maximum log file size": 1 } }, uri: FAKE_TARGET };
      if (name === "connectionStatus") {
        return { authInfo: { authenticatedUserPrivileges: [{ resource: { db: "brownstore", collection: "" }, actions: ["find", "listIndexes"] }] } };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  const database = {
    databaseName: PHASE14_APPLICATION_DATABASE,
    listCollections() {
      commands.push("listCollections");
      return { toArray: async () => [{ name: "present" }] };
    },
    collection() {
      return {
        async indexes() {
          commands.push("indexes");
          return PHASE14_REQUIRED_INDEXES.map((spec) => ({ key: { ...spec.key }, unique: true, sparse: spec.sparse === true }));
        },
        insertOne() { writes.push("insertOne"); },
        updateOne() { writes.push("updateOne"); },
        deleteOne() { writes.push("deleteOne"); },
      };
    },
  };
  const observation = await inspectTopology({ admin, database, clientRetryWrites: false });
  assert.deepEqual(commands.filter((name) => name !== "listCollections" && name !== "indexes"), [
    "hello",
    "replSetGetStatus",
    "getDefaultRWConcern",
    "serverStatus",
    "connectionStatus",
  ]);
  assert.equal(writes.length, 0);
  assert.equal(observation.commands.includes("endSessions"), false);
  assert.equal(observation.commands.every((name) => classifyPhase14Command(name) === "read"), true);
  assert.equal(JSON.stringify(observation).includes(SECRET), false);
  const report = evaluatePhase14(observation, null);
  assert.equal(status(report, "replicaSet").status, "PASS");
  assert.equal(status(report, "transactions").status, "PASS");
  assert.equal(status(report, "requiredIndexes").status, "PASS");
  assert.equal(status(report, "permissions").status, "PASS");
  assert.equal(status(report, "backupRestore").status, "UNKNOWN");
  closed(report);
});

test("the manual script refuses to connect when approval is missing", () => {
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: path.join(root, "server"),
    encoding: "utf8",
    timeout: 8000,
    env: {
      PATH: process.env.PATH || "",
      SystemRoot: process.env.SystemRoot || "",
      MONGO_URL: FAKE_TARGET,
      MONGODB_URI: FAKE_TARGET,
    },
  });
  assert.equal(result.status, 2);
  assert.equal(result.stdout.includes(SECRET), false);
  assert.equal(result.stdout.includes("mongodb://"), false);
  const report = JSON.parse(result.stdout);
  assert.equal(report.reason, "operator_approval_required");
  assert.equal(report.connectionAttempts, 0);
  closed(report);
});

function hidden(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const fragment of [SECRET, "phase14-user", "space secret", "line-secret", "p%40ss", "percent-secret", "cli-secret", "mongodb://", "mongodb+srv://", "127.0.0.1"]) {
    assert.equal(text.includes(fragment), false, fragment);
  }
}

test("driver and command-line failures expose no secret or URI fragment", async () => {
  const messages = [
    `Invalid URL: mongodb://phase14-user:space secret@127.0.0.1:9/phase14`,
    `mongodb://phase14-user:line\nsecret@127.0.0.1:9/phase14`,
    `mongodb://phase14-user:p%40ss%2Fword@127.0.0.1:9/phase14`,
    `mongodb://phase14-user:${SECRET}@127.0.0.1:9/phase14 mongodb+srv://other:percent-secret@example.mongodb.net/db`,
  ];
  for (const message of messages) {
    const error = new Error(message);
    error.name = "MongoParseError";
    error.cause = new Error(`nested ${message}`);
    const report = await runPhase14Preflight({
      argv: approved,
      env: { MONGO_URL: "mongodb://127.0.0.1:9/brownstore" },
      connect() {
        throw error;
      },
    });
    assert.equal(report.reason, "database_target_rejected");
    assert.equal(report.safeError, undefined);
    hidden(report);
    closed(report);
  }
  const timeout = new Error(`timed out mongodb://phase14-user:${SECRET}@127.0.0.1:9/phase14`);
  timeout.name = "MongoNetworkTimeoutError";
  hidden(await runPhase14Preflight({
    argv: approved,
    env: { MONGO_URL: "mongodb://127.0.0.1:9/brownstore" },
    connect() {
      throw timeout;
    },
  }));
  assert.equal(phase14FailureCode(timeout), "connection_timeout");
  const denied = Object.assign(new Error(`not authorized mongodb://phase14-user:${SECRET}@host/db`), { code: 13, codeName: "Unauthorized" });
  assert.equal(phase14FailureCode(denied), "permission_denied");
  hidden(phase14Report({ reason: denied.message, safeError: denied.message, blockers: [denied.message] }));

  const cli = spawnSync(process.execPath, [scriptPath, ...approved, `--token=phase14-cli-secret`], {
    cwd: path.join(root, "server"),
    encoding: "utf8",
    timeout: 8000,
    env: {
      PATH: process.env.PATH || "",
      SystemRoot: process.env.SystemRoot || "",
      MONGO_URL: `mongodb://phase14-user:space secret@127.0.0.1:9/phase14`,
      MONGODB_URI: `mongodb://phase14-user:${SECRET}@127.0.0.1:9/phase14`,
    },
  });
  assert.equal(cli.status, 2);
  hidden(`${cli.stdout}\n${cli.stderr}`);
  assert.equal(JSON.parse(cli.stdout).reason, "unrecognized_argument");
  assert.equal(JSON.parse(cli.stdout).connectionAttempts, 0);
});

test("majority write concern requires an explicit server default", () => {
  const majority = evaluatePhase14(observed({ writeConcern: { unauthorized: false, state: "majority" } }), drill());
  assert.equal(status(majority, "majorityWriteConcern").status, "PASS");
  assert.equal(status(majority, "journaling").status, "PASS");
  assert.equal(status(majority, "operationWriteConcern").status, "UNKNOWN");
  assert.equal(majority.topologyEvidenceComplete, false);

  const journalOnly = evaluatePhase14(observed({
    hello: { ...observed().hello, writeConcernMajorityJournalDefault: true },
    writeConcern: { unauthorized: false, state: "absent" },
  }));
  assert.equal(status(journalOnly, "majorityWriteConcern").status, "UNKNOWN");

  const numeric = evaluatePhase14(observed({ writeConcern: { unauthorized: false, state: "incompatible" } }));
  assert.equal(status(numeric, "majorityWriteConcern").status, "FAIL");
  const ambiguous = evaluatePhase14(observed({ writeConcern: { unauthorized: false, state: "ambiguous" } }));
  assert.equal(status(ambiguous, "majorityWriteConcern").status, "UNKNOWN");
  const missing = evaluatePhase14(observed({ writeConcern: { unauthorized: true, state: "majority" } }));
  assert.equal(status(missing, "majorityWriteConcern").status, "UNKNOWN");
});

test("privilege classification is an allowlist and stays closed for unknown actions", () => {
  const standardRead = ["changeStream", "collStats", "dbHash", "dbStats", "find", "killCursors", "listCollections", "listIndexes", "planCacheRead"];
  function auth(actions, resource = { db: "brownstore", collection: "" }, roles = []) {
    return classifyPhase14Privileges({
      authenticatedUserRoles: roles,
      authenticatedUserPrivileges: [{ resource, actions }],
    });
  }
  function classified(privileges) {
    return status(evaluatePhase14(observed({ privileges: { unauthorized: false, ...privileges } })), "permissions");
  }
  assert.equal(classified(auth(["find"])).status, "PASS");
  assert.equal(classified(auth(standardRead)).status, "PASS");
  assert.equal(classified(auth(standardRead, { db: "brownstore", collection: "system.js" })).status, "PASS");
  assert.equal(classified(auth(standardRead, { db: "brownstore", collection: "products" })).status, "PASS");
  assert.equal(classified(auth(["find"], { db: "admin", collection: "" })).status, "UNKNOWN");
  assert.equal(classified(auth(["find"], { db: "phase14", collection: "" })).status, "UNKNOWN");
  assert.equal(classified(auth(["find", "insert"])).status, "FAIL");
  assert.equal(classified(auth(["find", "update"])).status, "FAIL");
  assert.equal(classified(auth(["find", "compactUnknown"])).status, "UNKNOWN");
  assert.equal(classified(auth(["find", "update"], { db: "brownstore", collection: "" }, [{ role: "read", db: "brownstore" }])).status, "FAIL");
  assert.equal(classified(auth(["find"], { db: "brownstore", collection: "" }, [{ role: "dbAdmin", db: "brownstore" }])).status, "FAIL");
  assert.equal(classified(auth(["find"], { db: "brownstore", collection: "" }, [{ role: "userAdmin", db: "brownstore" }])).status, "FAIL");
  assert.equal(classified(auth([])).status, "UNKNOWN");
  assert.equal(classified(auth(["find"], { db: "brownstore" })).status, "UNKNOWN");
  assert.equal(classified(auth(["connectionStatus"], { cluster: true })).status, "PASS");
  assert.equal(classified(auth(["shutdown"], { cluster: true })).status, "FAIL");
  assert.equal(classified(auth(["find"], { db: "phase14", collection: "" }, [{ role: "readWrite", db: "phase14" }])).status, "FAIL");
  assert.equal(classified(auth(["find"], { anyResource: true }, [{ role: "root", db: "admin" }])).status, "FAIL");
  assert.equal(classified(classifyPhase14Privileges(null)).status, "UNKNOWN");
  assert.equal(classified(auth(["find"], { system: true })).status, "UNKNOWN");
  assert.equal(classified(auth(["find"], { cluster: true })).status, "UNKNOWN");
  const inherited = classifyPhase14Privileges({
    authenticatedUserRoles: [{ role: "diagnostic", db: "phase14", inherited: [{ role: "readWrite", db: "phase14" }] }],
    authenticatedUserPrivileges: [{ resource: { db: "phase14", collection: "" }, actions: ["find"] }],
  });
  assert.equal(classified(inherited).status, "FAIL");
  const hiddenWrite = classifyPhase14Privileges({
    authenticatedUserRoles: [{ role: "diagnostic", db: "phase14" }],
    authenticatedUserPrivileges: [{ resource: { db: "phase14", collection: "" }, actions: ["find"] }],
    inheritedPrivileges: [{ resource: { db: "phase14", collection: "" }, actions: ["insert"] }],
  });
  assert.equal(classified(hiddenWrite).status, "FAIL");
});

test("getDefaultRWConcern is structural and ignores the journal default flag", async () => {
  async function concern(body) {
    const observation = await inspectTopology({
      admin: {
        async command(spec) {
          const name = Object.keys(spec).find((key) => key !== "showPrivileges");
          if (name === "hello") return { setName: "brownstore", isWritablePrimary: true, primary: "127.0.0.1:27019", logicalSessionTimeoutMinutes: 30, maxWireVersion: 21, writeConcernMajorityJournalDefault: true };
          if (name === "replSetGetStatus") return { members: [{ votes: 1 }, { votes: 1 }, { votes: 1 }] };
          if (name === "getDefaultRWConcern") return body;
          if (name === "serverStatus") return { wiredTiger: { journal: { open: true } } };
          return { authInfo: { authenticatedUserPrivileges: [{ resource: { db: "brownstore", collection: "" }, actions: ["find"] }] } };
        },
      },
      database: {
        databaseName: PHASE14_APPLICATION_DATABASE,
        listCollections() { return { toArray: async () => [] }; },
        collection() { return { indexes: async () => [] }; },
      },
      clientRetryWrites: false,
    });
    return status(evaluatePhase14(observation, null), "majorityWriteConcern").status;
  }
  assert.equal(await concern({ defaultWriteConcern: { w: "majority", wtimeout: 0 } }), "PASS");
  assert.equal(await concern({ defaultWriteConcern: { w: 1 }, writeConcernMajorityJournalDefault: true }), "FAIL");
  assert.equal(await concern({ ok: 1, writeConcernMajorityJournalDefault: true }), "UNKNOWN");
  assert.equal(await concern({ defaultWriteConcern: { w: { mode: "majority" } } }), "UNKNOWN");
  assert.equal(await concern({ defaultWriteConcern: { w: "majority" }, clusterDefaultWriteConcern: { w: 1 } }), "FAIL");
});

test("database namespace is explicit and conflicting targets do not connect", async () => {
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9/brownstore"), "application");
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9/brown%73tore?authSource=admin"), "application");
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9"), "missing");
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9/"), "missing");
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9/test"), "implicit_test");
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9/phase14-wrong-db"), "incorrect");
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9/bad.name"), "invalid");
  assert.equal(classifyPhase14Namespace("mongodb://127.0.0.1:9/brownstore/extra"), "invalid");
  assert.equal(resolvePhase14Database({
    MONGO_URL: "mongodb://127.0.0.1:9/brownstore",
    MONGODB_URI: "mongodb://127.0.0.1:9/phase14-wrong-db",
  }).reason, "database_namespace_rejected");

  const calls = [];
  const cases = [
    { MONGO_URL: "mongodb://127.0.0.1:9" },
    { MONGO_URL: "mongodb://127.0.0.1:9/test" },
    { MONGO_URL: "mongodb://127.0.0.1:9/phase14-wrong-db" },
    { MONGO_URL: "mongodb://127.0.0.1:9/bad.name" },
    { MONGO_URL: "mongodb://127.0.0.1:9/brownstore", MONGODB_URI: "mongodb://127.0.0.1:9/test" },
    { MONGO_URL: "mongodb://127.0.0.1:9/brownstore", MONGODB_URI: "mongodb://127.0.0.1:10/brownstore" },
  ];
  for (const env of cases) {
    const report = await runPhase14Preflight({
      argv: approved,
      env,
      connect() {
        calls.push("connect");
        return observed();
      },
    });
    assert.equal(report.reason, "database_namespace_rejected");
    assert.equal(report.connectionAttempts, 0);
    closed(report);
    hidden(report);
    assert.equal(JSON.stringify(report).includes("phase14-wrong-db"), false);
    assert.equal(JSON.stringify(report).includes("bad.name"), false);
  }
  assert.equal(calls.length, 0);
  const selected = phase14InspectionDatabase({
    db(name) {
      calls.push(name === undefined ? "missing-argument" : name);
      return { databaseName: name || "test" };
    },
  }, PHASE14_APPLICATION_DATABASE);
  assert.equal(selected.databaseName, PHASE14_APPLICATION_DATABASE);
  assert.equal(calls.includes("missing-argument"), false);
  assert.equal(phase14InspectionDatabase({ db() { return { databaseName: "test" }; } }, "test"), null);
  assert.equal(phase14ClientOptions("test"), null);
  assert.equal(phase14ClientOptions(PHASE14_APPLICATION_DATABASE).dbName, PHASE14_APPLICATION_DATABASE);
});

test("driver logging stays off and command listeners cannot print payloads", async () => {
  const { EventEmitter } = await import("node:events");
  const { MongoClient } = await import("mongodb");
  const saved = {
    command: process.env.MONGODB_LOG_COMMAND,
    all: process.env.MONGODB_LOG_ALL,
    path: process.env.MONGODB_LOG_PATH,
    topology: process.env.MONGODB_LOG_TOPOLOGY,
    selection: process.env.MONGODB_LOG_SERVER_SELECTION,
    connection: process.env.MONGODB_LOG_CONNECTION,
    client: process.env.MONGODB_LOG_CLIENT,
  };
  const stderr = [];
  const stdout = [];
  const errWrite = process.stderr.write.bind(process.stderr);
  const outWrite = process.stdout.write.bind(process.stdout);
  process.stderr.write = (chunk, encoding, callback) => {
    stderr.push(String(chunk));
    return errWrite(chunk, encoding, callback);
  };
  process.stdout.write = (chunk, encoding, callback) => {
    stdout.push(String(chunk));
    return outWrite(chunk, encoding, callback);
  };
  let client = null;
  try {
    process.env.MONGODB_LOG_COMMAND = "debug";
    process.env.MONGODB_LOG_ALL = "trace";
    process.env.MONGODB_LOG_TOPOLOGY = "debug";
    process.env.MONGODB_LOG_SERVER_SELECTION = "debug";
    process.env.MONGODB_LOG_CONNECTION = "debug";
    process.env.MONGODB_LOG_CLIENT = "debug";
    process.env.MONGODB_LOG_PATH = "stderr";
    client = new MongoClient(FAKE_TARGET, {
      ...phase14ClientOptions(PHASE14_APPLICATION_DATABASE),
      appName: SECRET,
    });
    const emitter = new EventEmitter();
    emitter.on("commandStarted", (event) => {
      stderr.push(JSON.stringify(event));
    });
    emitter.monitorCommands = true;
    assert.equal(silencePhase14CommandMonitoring(emitter), true);
    emitter.emit("commandStarted", { commandName: "insert", command: { document: SECRET } });
    assert.equal(client.mongoLogger, undefined);
    assert.equal(client.monitorCommands, false);
    assert.equal(client.listenerCount("commandStarted"), 0);
    for (const value of Object.values(client.options.mongoLoggerOptions.componentSeverities)) {
      assert.equal(value, "off");
    }
    assert.equal(client.options.dbName, PHASE14_APPLICATION_DATABASE);
    await closePhase14Client(client);
    client = null;
  } finally {
    await closePhase14Client(client);
    process.stderr.write = errWrite;
    process.stdout.write = outWrite;
    for (const [key, value] of Object.entries({
      MONGODB_LOG_COMMAND: saved.command,
      MONGODB_LOG_ALL: saved.all,
      MONGODB_LOG_PATH: saved.path,
      MONGODB_LOG_TOPOLOGY: saved.topology,
      MONGODB_LOG_SERVER_SELECTION: saved.selection,
      MONGODB_LOG_CONNECTION: saved.connection,
      MONGODB_LOG_CLIENT: saved.client,
    })) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  }
  hidden(`${stderr.join("\n")}\n${stdout.join("\n")}`);
});

test("client cleanup runs after success, failure, and cancellation", async () => {
  const closed = [];
  function fakeClient() {
    return {
      async close() {
        closed.push("close");
      },
    };
  }
  const success = fakeClient();
  assert.equal(await withPhase14Cleanup(success, async () => "ok"), "ok");
  await assert.rejects(withPhase14Cleanup(fakeClient(), async () => {
    throw new Error("inspection_failed");
  }));
  await assert.rejects(withPhase14Cleanup(fakeClient(), async () => {
    throw Object.assign(new Error("cancelled"), { name: "AbortError" });
  }));
  await withPhase14Cleanup({
    async close() {
      throw new Error(`mongodb://phase14-user:${SECRET}@127.0.0.1:9/brownstore`);
    },
  }, async () => "ok");
  assert.deepEqual(closed, ["close", "close", "close"]);
});

test("observed driver commands keep endSessions as housekeeping and omit payloads", { timeout: 120000 }, async () => {
  const { MongoMemoryServer } = await import("mongodb-memory-server");
  const { MongoClient } = await import("mongodb");
  const memory = await MongoMemoryServer.create();
  const names = [];
  const savedCommand = process.env.MONGODB_LOG_COMMAND;
  const savedPath = process.env.MONGODB_LOG_PATH;
  const stderr = [];
  const errWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, encoding, callback) => {
    stderr.push(String(chunk));
    return errWrite(chunk, encoding, callback);
  };
  process.env.MONGODB_LOG_COMMAND = "debug";
  process.env.MONGODB_LOG_PATH = "stderr";
  let client = null;
  try {
    const uri = memory.getUri(PHASE14_APPLICATION_DATABASE);
    assert.equal(resolvePhase14Database({ MONGO_URL: uri }).ok, true);
    client = new MongoClient(uri, {
      ...phase14ClientOptions(PHASE14_APPLICATION_DATABASE),
      monitorCommands: true,
      appName: SECRET,
    });
    client.on("commandStarted", (event) => {
      names.push(String(event.commandName || ""));
    });
    await client.connect();
    const database = phase14InspectionDatabase(client, PHASE14_APPLICATION_DATABASE);
    assert.equal(database.databaseName, PHASE14_APPLICATION_DATABASE);
    await database.admin().command({ ping: 1 });
    await withPhase14Cleanup(client, async () => database.admin().command({ hello: 1 }));
    client = null;
  } finally {
    await closePhase14Client(client);
    await memory.stop();
    process.stderr.write = errWrite;
    if (savedCommand == null) delete process.env.MONGODB_LOG_COMMAND;
    else process.env.MONGODB_LOG_COMMAND = savedCommand;
    if (savedPath == null) delete process.env.MONGODB_LOG_PATH;
    else process.env.MONGODB_LOG_PATH = savedPath;
  }
  assert.equal(names.includes("endSessions"), true);
  assert.equal(classifyPhase14Command("endSessions"), "housekeeping");
  assert.equal(names.some((name) => classifyPhase14Command(name) === "rejected"), false);
  assert.equal(names.join(",").includes(SECRET), false);
  assert.equal(stderr.join("").includes(SECRET), false);
  assert.equal(names.some((name) => ["insert", "update", "delete", "findAndModify", "drop", "create"].includes(name)), false);
});
