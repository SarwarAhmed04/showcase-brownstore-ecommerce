import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { verifyPilotSkuProductionAccess } from "./utils/giniPilotSkuAccess.js";
import { selectPilotSkuCandidate } from "./services/giniPilotSkuSelection.js";

const PREVIEW = Object.freeze({
  found: true,
  total: 41415,
  readyCreate: 38551,
  alreadyExists: 0,
  blocked: 661,
  inactive: 2203,
});

function privileges(actions, role = "read") {
  return {
    authenticatedUserRoles: [{ role, db: "brownstore" }],
    authenticatedUserPrivileges: [{ resource: { db: "brownstore", collection: "products" }, actions }],
  };
}

function observation(extra = {}) {
  return {
    confirmProduction: true,
    allowLoopback: true,
    loopback: true,
    databaseName: "brownstore",
    databaseSource: "hostinger",
    readOnly: true,
    deployment: { serverPackageFound: true, packageName: "brownstore-server" },
    merchant: { hostMatches: true, clientMaskMatches: true },
    preview: { ...PREVIEW },
    authInfo: privileges(["find"]),
    ...extra,
  };
}

function assertClosed(view) {
  assert.equal(view.ready, false);
  assert.equal(view.writesIssued, 0);
  assert.equal(view.indexesCreated, 0);
  assert.equal(view.applicationStartup, false);
  assert.equal(view.databaseName, "");
}

test("the wrong production identity and the wrong database fail closed", () => {
  const wrongIdentity = verifyPilotSkuProductionAccess(observation({
    deployment: { serverPackageFound: true, packageName: "other-server" },
  }));
  const wrongPreview = verifyPilotSkuProductionAccess(observation({
    preview: { ...PREVIEW, total: 1 },
  }));
  const wrongDatabase = verifyPilotSkuProductionAccess(observation({ databaseName: "test" }));
  const wrongSource = verifyPilotSkuProductionAccess(observation({ databaseSource: "desktop" }));
  assert.equal(wrongIdentity.blocker, "production_identity_unverified");
  assert.equal(wrongPreview.blocker, "production_identity_unverified");
  assert.equal(wrongDatabase.blocker, "database_source_unverified");
  assert.equal(wrongSource.blocker, "database_source_unverified");
  for (const view of [wrongIdentity, wrongPreview, wrongDatabase, wrongSource]) assertClosed(view);
});

test("a missing, unverified, or writable role fails closed", () => {
  const missing = verifyPilotSkuProductionAccess(undefined);
  const empty = verifyPilotSkuProductionAccess({});
  const flagOnly = verifyPilotSkuProductionAccess(observation({ authInfo: undefined, readOnly: true }));
  const noList = verifyPilotSkuProductionAccess(observation({
    authInfo: { authenticatedUserRoles: [{ role: "read" }] },
  }));
  const writer = verifyPilotSkuProductionAccess(observation({ authInfo: privileges(["find"], "readWrite") }));
  const updateAction = verifyPilotSkuProductionAccess(observation({ authInfo: privileges(["find", "update"]) }));
  const otherDatabase = verifyPilotSkuProductionAccess(observation({
    authInfo: {
      authenticatedUserRoles: [{ role: "read", db: "admin" }],
      authenticatedUserPrivileges: [{ resource: { db: "admin", collection: "" }, actions: ["find"] }],
    },
  }));
  const standardRead = verifyPilotSkuProductionAccess(observation({
    authInfo: {
      authenticatedUserRoles: [{ role: "read", db: "brownstore" }],
      authenticatedUserPrivileges: [
        {
          resource: { db: "brownstore", collection: "" },
          actions: ["changeStream", "collStats", "dbHash", "dbStats", "find", "killCursors", "listCollections", "listIndexes", "planCacheRead"],
        },
        {
          resource: { db: "brownstore", collection: "system.js" },
          actions: ["collStats", "dbHash", "dbStats", "find", "killCursors", "listIndexes", "planCacheRead"],
        },
      ],
    },
  }));
  const claimedWrite = verifyPilotSkuProductionAccess(observation({ canWrite: true }));
  assert.equal(missing.blocker, "authorization_missing");
  assert.equal(empty.blocker, "authorization_missing");
  assert.equal(flagOnly.blocker, "read_only_unverified");
  assert.equal(noList.blocker, "read_only_unverified");
  assert.equal(writer.blocker, "read_only_unverified");
  assert.equal(updateAction.blocker, "read_only_unverified");
  assert.equal(otherDatabase.blocker, "read_only_unverified");
  assert.equal(claimedWrite.blocker, "read_only_unverified");
  assert.equal(standardRead.ready, true);
  assert.equal(standardRead.databaseName, "brownstore");
  assert.equal(standardRead.writesIssued, 0);
  for (const view of [missing, empty, flagOnly, noList, writer, updateAction, otherDatabase, claimedWrite]) assertClosed(view);
});

test("database errors, writes, and index creation fail closed without being performed", async () => {
  const commands = [];
  const database = {
    command(spec) {
      commands.push(spec);
      throw new Error("database command");
    },
    createIndex() {
      commands.push("createIndex");
    },
  };
  const failed = verifyPilotSkuProductionAccess(observation({ databaseError: true }));
  const indexed = verifyPilotSkuProductionAccess(observation({ commands: ["createIndexes"] }));
  const wrote = verifyPilotSkuProductionAccess(observation({ commands: ["insert"] }));
  const started = verifyPilotSkuProductionAccess(observation({ applicationStartup: true, seeding: true, backgroundSync: true }));
  const ready = verifyPilotSkuProductionAccess(observation());
  assert.equal(failed.blocker, "database_read_failed");
  assert.equal(indexed.blocker, "index_creation_rejected");
  assert.equal(wrote.blocker, "write_rejected");
  assert.equal(started.blocker, "application_startup_rejected");
  assert.equal(ready.ready, true);
  assert.equal(ready.databaseName, "brownstore");
  assert.equal(ready.writesIssued, 0);
  assert.equal(ready.indexesCreated, 0);
  assert.equal(ready.applicationStartup, false);
  assert.equal(commands.length, 0);
  assert.equal(typeof database.createIndex, "function");

  let reads = 0;
  const blocked = await selectPilotSkuCandidate({
    modelReads: true,
    authorization: observation({ authInfo: undefined, readOnly: true }),
    reader: { async find() { reads += 1; return []; } },
  });
  assert.equal(blocked.blocker, "read_only_unverified");
  assert.equal(blocked.selected, false);
  assert.equal(reads, 0);

  const source = fs.readFileSync(new URL("./utils/giniPilotSkuAccess.js", import.meta.url), "utf8");
  for (const word of ["mongoose.connect", ".createIndex(", "syncIndexes(", "seedAdmin", "dotenv.config", "performGiniRequest", "updateOne"]) {
    assert.equal(source.includes(word), false, word);
  }
});
