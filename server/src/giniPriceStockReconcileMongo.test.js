import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { WRITE_GATE_NAMES } from "./utils/giniPriceStockReconcile.js";
import {
  EXPECTED_VERIFY_USER,
  GINI_VERIFY_PRIVILEGES,
  LOCAL_RECONCILE_APPROVAL,
  REQUIRED_READS,
  assessAuthenticatedIdentity,
  assessProductionWriteGates,
  beginReadOnlyReconcile,
  compareVerifyPrivileges,
  describeReadOnlyAdapter,
  parseLocalReconcileTarget,
  readOnlySafetyBlocker,
  runReadOnlyReconciliation,
  sanitizeReconcileReport,
} from "./utils/giniPriceStockReconcileMongo.js";
import {
  VERIFY_GRANT_COLLECTIONS,
  addedPrivilegeTuples,
  preservedPrivilegesIntact,
  verifyGrantPlan,
} from "./utils/giniPriceStockVerifyGrantPlan.js";

const BLOCKED_PRODUCT_ID = "6ac61c73d59261fbdd385beb";
const PIN_8096 = "6ab76c9bf5a4cb275fae3e9d";

function fullReads(extraAction = "") {
  return REQUIRED_READS.map((item) => ({
    resource: { db: "brownstore", collection: item.collection },
    actions: extraAction ? ["find", extraAction] : ["find"],
  }));
}

function pm2(env) {
  return [{ name: "server", pm2_env: env }];
}

function gatesOff() {
  return Object.fromEntries(WRITE_GATE_NAMES.map((name) => [name, "false"]));
}

function matches(row, filter) {
  for (const [key, value] of Object.entries(filter || {})) {
    if (value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "$gt")) {
      if (String(row[key] ?? "") <= String(value.$gt)) return false;
      continue;
    }
    if (value && typeof value === "object" && Array.isArray(value.$in)) {
      if (!value.$in.map(String).includes(String(row[key] ?? ""))) return false;
      continue;
    }
    if (String(row[key] ?? "") !== String(value)) return false;
  }
  return true;
}

function memoryDb(tables, hooks = {}) {
  const calls = [];
  return {
    calls,
    collection(name) {
      if (!tables[name]) tables[name] = [];
      return {
        find(filter, options = {}) {
          calls.push({ name, op: "find" });
          if (hooks.onFind) hooks.onFind(name, options, tables);
          let list = tables[name].filter((row) => matches(row, filter));
          const query = {
            sort(spec) {
              const key = Object.keys(spec)[0];
              list = [...list].sort((left, right) => String(left[key] ?? "").localeCompare(String(right[key] ?? "")));
              return query;
            },
            limit(count) {
              list = list.slice(0, count);
              return query;
            },
            lean() {
              return query;
            },
            async toArray() {
              return list.map((row) => ({ ...row }));
            },
          };
          return query;
        },
        async insertOne() {
          calls.push({ name, op: "insert" });
          throw Object.assign(new Error("denied"), { code: 13 });
        },
        async updateOne() {
          calls.push({ name, op: "update" });
          throw Object.assign(new Error("denied"), { code: 13 });
        },
        async deleteOne() {
          calls.push({ name, op: "delete" });
          throw Object.assign(new Error("denied"), { code: 13 });
        },
      };
    },
  };
}

function ready(db, pageSize = 10) {
  return {
    db,
    privileges: fullReads(),
    pm2List: pm2(gatesOff()),
    safety: async () => "",
    pageSize,
  };
}

describe("read-only Mongo reconciliation adapter", () => {
  it("reports the verify role finds that are still missing", () => {
    const comparison = compareVerifyPrivileges();
    assert.equal(comparison.role, "brownstore-gini-verify");
    assert.deepEqual(
      comparison.missing.map((item) => item.collection),
      ["commissions", "giniproductupdateaudits", "ginisyncproductresults", "ginivariantparentowners", "catalogblocks"]
    );
    assert.equal(comparison.missing.every((item) => item.action === "find"), true);
    assert.deepEqual(comparison.writeGrants, []);
    const connection = GINI_VERIFY_PRIVILEGES.find((item) => item.resource.collection === "giniconnections");
    assert.deepEqual(connection.actions, ["collStats"]);
    assert.equal(WRITE_GATE_NAMES.length, 28);
    assert.equal(describeReadOnlyAdapter().productionExecution, "not_approved");
    assert.equal(describeReadOnlyAdapter().indexesCreated, false);
  });

  it("refuses missing finds and present write grants before any query", async () => {
    const missingDb = memoryDb({});
    const missing = await runReadOnlyReconciliation({ ...ready(missingDb), privileges: GINI_VERIFY_PRIVILEGES });
    assert.equal(missing.refused, true);
    assert.equal(missing.code, "read_permission_missing");
    assert.equal(missing.databaseWrites, 0);
    assert.equal(missing.giniRequests, 0);
    assert.equal(missingDb.calls.length, 0);

    const writeDb = memoryDb({});
    const writes = await runReadOnlyReconciliation({ ...ready(writeDb), privileges: fullReads("insert") });
    assert.equal(writes.code, "write_permission_present");
    assert.equal(writeDb.calls.length, 0);
  });

  it("refuses unless the PM2 observation and the pause controls both pass", async () => {
    const db = memoryDb({});
    const enabled = await runReadOnlyReconciliation({
      ...ready(db),
      pm2List: pm2({ ...gatesOff(), GINI_UPDATE_WRITES_ENABLED: "true" }),
    });
    assert.equal(enabled.code, "write_gates_enabled");
    const unproven = await runReadOnlyReconciliation({ ...ready(db), pm2List: [] });
    assert.equal(unproven.code, "write_gates_unproven");
    assert.equal(assessProductionWriteGates(pm2({ ...gatesOff(), GINI_BULK_WRITES_ENABLED: "1" })).unproven, true);
    const maintenance = await runReadOnlyReconciliation({ ...ready(db), safety: async () => "maintenance_required" });
    assert.equal(maintenance.code, "maintenance_required");
    const pause = await runReadOnlyReconciliation({ ...ready(db), safety: async () => "ibsher_pause_required" });
    assert.equal(pause.code, "ibsher_pause_required");
    assert.equal(db.calls.length, 0);
    assert.equal(enabled.giniRequests, 0);
  });

  it("uses the maintenance file and the IBSHER pause file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gini-readonly-"));
    const maintenanceFile = path.join(root, "maintenance-startup.on");
    const pauseFile = path.join(root, "ibsher-catalog-sync.paused");
    const env = { BROWNSTORE_MAINTENANCE_FILE: maintenanceFile, BROWNSTORE_PAUSE_FILE: pauseFile };
    const previousPause = process.env.BROWNSTORE_PAUSE_FILE;
    process.env.BROWNSTORE_PAUSE_FILE = pauseFile;
    try {
      assert.equal(await readOnlySafetyBlocker(env), "maintenance_required");
      fs.writeFileSync(maintenanceFile, "maintain");
      assert.equal(await readOnlySafetyBlocker(env), "ibsher_pause_required");
      fs.writeFileSync(pauseFile, "paused");
      assert.equal(await readOnlySafetyBlocker(env), "");
    } finally {
      if (previousPause === undefined) delete process.env.BROWNSTORE_PAUSE_FILE;
      else process.env.BROWNSTORE_PAUSE_FILE = previousPause;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("pages a catalog, keeps duplicate ownership, and blocks 11819", async () => {
    const send = {
      _id: "send-8096",
      productId: PIN_8096,
      sku: "8096",
      skuKey: "8096",
      giniProductId: "stored-8096",
      payloadHash: "hash-8096",
      createPayloadHash: "hash-8096-create",
      originalGiniProductId: "stored-8096",
    };
    const attempt = {
      _id: "attempt-11819",
      sku: "11819",
      skuKey: "11819",
      productId: BLOCKED_PRODUCT_ID,
      status: "uncertain",
      giniProductId: "",
    };
    const products = [
      { _id: "0001", itemCode: "DUP", price: 1000, isActive: true, variants: [] },
      { _id: "0002", itemCode: "DUP", price: 1000, isActive: true, variants: [] },
      { _id: "0003", itemCode: "11819", price: 1000, isActive: true, variants: [] },
      { _id: "0004", itemCode: "8096", price: 3000, isActive: true, variants: [{ color: "", images: [{ url: "https://example.test/a.jpg" }], sizes: [{ size: "One Size", stockQuantity: 13 }] }] },
      { _id: "0005", itemCode: "PAGE", price: 1000, isActive: true, variants: [] },
    ];
    products[2]._id = BLOCKED_PRODUCT_ID;
    products[3]._id = PIN_8096;
    const ordered = [...products].sort((left, right) => String(left._id).localeCompare(String(right._id)));
    const db = memoryDb({
      products: ordered,
      ginisyncsendstates: [send],
      giniskucreateattempts: [attempt],
      commissions: [{ _id: "rule", partner: "gini", scope: "all", percentage: 25, isActive: true, targetId: "all" }],
    });
    const beforeSend = JSON.stringify(send);
    const beforeAttempt = JSON.stringify(attempt);
    const report = await runReadOnlyReconciliation(ready(db, 2));
    assert.equal(report.refused, false);
    assert.equal(report.scanned, 5);
    assert.equal(report.pages, 3);
    assert.equal(report.maxPageLength, 2);
    assert.equal(report.consistentPagination, true);
    assert.equal(report.catalogDrift, false);
    assert.equal(report.ownershipConflictCount, 2);
    assert.equal(report.uncertainCount >= 1, true);
    const blocked = report.examples.find((item) => item.sku === "11819");
    assert.equal(blocked.classification, "UNCERTAIN");
    assert.equal(blocked.code, "create_pilot_refused");
    assert.equal(blocked.blockedBeforeLookup, true);
    assert.equal(report.liveGets, 0);
    assert.equal(report.giniRequests, 0);
    assert.equal(report.databaseWrites, 0);
    assert.equal(report.retainedRows, 0);
    assert.equal(db.calls.some((call) => call.op !== "find"), false);
    assert.equal(db.calls.some((call) => call.name === "giniconnections"), false);
    assert.equal(JSON.stringify(send), beforeSend);
    assert.equal(JSON.stringify(attempt), beforeAttempt);
    assert.equal(report.latchFilesRead, false);
    assert.equal(report.sku8096LatchCount, SKU_8096_OPERATION_LATCHES.length);
    assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
    assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
  });

  it("detects a catalog that changes between the id pass and the product pass", async () => {
    const tables = {
      products: [
        { _id: "a", itemCode: "ONE", price: 1000, isActive: true, variants: [] },
        { _id: "b", itemCode: "TWO", price: 1000, isActive: true, variants: [] },
      ],
      commissions: [{ _id: "rule", partner: "gini", scope: "all", percentage: 25, isActive: true, targetId: "all" }],
    };
    let changed = false;
    const db = memoryDb(tables, {
      onFind(name, options) {
        if (name === "products" && options.projection?.price && !changed) {
          changed = true;
          tables.products.push({ _id: "c", itemCode: "THREE", price: 1000, isActive: true, variants: [] });
        }
      },
    });
    const report = await runReadOnlyReconciliation(ready(db, 2));
    assert.equal(report.catalogDrift, true);
    assert.equal(report.consistentPagination, false);
    assert.equal(report.idScanCount, 2);
    assert.equal(report.productCount, 3);
    assert.equal(report.databaseWrites, 0);
  });

  it("scans 50000 generated products with one page resident at a time", { timeout: 120000 }, async () => {
    const total = 50000;
    const calls = [];
    const db = {
      collection(name) {
        return {
          find(filter) {
            calls.push({ name, op: "find" });
            let rows = [];
            if (name === "products") {
              const after = filter?._id?.$gt ? Number.parseInt(filter._id.$gt, 16) : -1;
              const start = after + 1;
              rows = Array.from({ length: Math.max(0, Math.min(100, total - start)) }, (_, offset) => {
                const index = start + offset;
                const _id = index.toString(16).padStart(8, "0");
                return { _id, itemCode: `B${index}`, price: 1000, isActive: true, variants: [] };
              });
            } else if (name === "commissions") {
              rows = [{ _id: "rule", partner: "gini", scope: "all", percentage: 0, isActive: true, targetId: "all" }];
            }
            const query = {
              sort() { return query; },
              limit() { return query; },
              lean() { return query; },
              async toArray() { return rows; },
            };
            return query;
          },
        };
      },
    };
    const report = await runReadOnlyReconciliation({ ...ready(db, 100) });
    assert.equal(report.scanned, total);
    assert.equal(report.pages, 500);
    assert.equal(report.maxPageLength, 100);
    assert.equal(report.catalogDrift, false);
    assert.equal(report.retainedRows, 0);
    assert.equal(report.liveGets, 0);
    assert.equal(report.databaseWrites, 0);
    assert.equal(report.giniRequests, 0);
    assert.equal(calls.every((call) => call.op === "find"), true);
    assert.equal(report.runtimeMs > 0, true);
    assert.equal(report.memory.peakHeap >= report.memory.heapBefore, true);
    console.log(JSON.stringify({
      scanned: report.scanned,
      runtimeMs: report.runtimeMs,
      heapBefore: report.memory.heapBefore,
      peakHeap: report.memory.peakHeap,
      heapAfter: report.memory.heapAfter,
    }));
  });

  it("prepares the find grant without applying it and ignores a caller privilege list", () => {
    const plan = verifyGrantPlan();
    assert.equal(plan.executed, false);
    assert.equal(plan.commandsExecuted, false);
    assert.equal(plan.rollback.dropsRole, false);
    assert.equal(plan.rollback.revokesExistingPrivileges, false);
    assert.deepEqual(plan.grant.privileges.map((item) => item.resource.collection), [...VERIFY_GRANT_COLLECTIONS]);
    assert.equal(plan.grant.privileges.every((item) => item.resource.db === "brownstore" && item.actions.length === 1 && item.actions[0] === "find"), true);
    const before = GINI_VERIFY_PRIVILEGES;
    const after = [...before, ...plan.grant.privileges];
    assert.equal(preservedPrivilegesIntact(before, after), true);
    assert.deepEqual(addedPrivilegeTuples(before, after), [...plan.expectedAdded]);
    assert.equal(preservedPrivilegesIntact(after, before), false);
    const inherited = assessAuthenticatedIdentity({
      authInfo: {
        authenticatedUsers: [{ user: EXPECTED_VERIFY_USER, db: "brownstore" }],
        authenticatedUserRoles: [{
          role: "brownstoreGiniVerify",
          db: "brownstore",
          inheritedPrivileges: plan.grant.privileges,
        }],
        authenticatedUserPrivileges: before,
      },
    });
    assert.equal(inherited.code, "");
    const suppliedOnly = assessAuthenticatedIdentity({
      authInfo: {
        authenticatedUsers: [{ user: "brownstore-app", db: "brownstore" }],
        authenticatedUserRoles: [{ role: "readWrite", db: "brownstore" }],
        authenticatedUserPrivileges: fullReads(),
      },
    });
    assert.equal(suppliedOnly.code, "privileged_account");
    const local = parseLocalReconcileTarget(["--read-only-reconcile"], {
      BROWNSTORE_PRICE_STOCK_RECONCILE: LOCAL_RECONCILE_APPROVAL,
      BROWNSTORE_RECONCILE_URI: "mongodb://127.0.0.1:27017/brownstore",
    });
    assert.equal(local.code, "production_target_rejected");
    const decision = beginReadOnlyReconcile(["--read-only-reconcile"], {
      BROWNSTORE_PRICE_STOCK_RECONCILE: LOCAL_RECONCILE_APPROVAL,
      BROWNSTORE_RECONCILE_URI: "mongodb://127.0.0.1:27999/brownstore",
    });
    assert.equal(decision.connected, false);
    assert.equal(decision.code, "credential_load_not_approved");
    assert.equal(JSON.stringify(decision).includes("mongodb://"), false);
    assert.equal(JSON.stringify(decision).includes("27999"), false);
    const sanitized = sanitizeReconcileReport({
      mode: "read_only_mongo_reconciliation",
      refused: false,
      payloadHash: "hash-8096",
      uri: "mongodb://127.0.0.1:27999/brownstore",
      examples: [{ sku: "11819", code: "create_pilot_refused" }],
      giniRequests: 4,
    });
    assert.equal(Object.hasOwn(sanitized, "payloadHash"), false);
    assert.equal(Object.hasOwn(sanitized, "uri"), false);
    assert.equal(sanitized.giniRequests, 0);
    assert.equal(plan.sensitiveFieldReview.every((item) => item.credentialFields.length === 0), true);
  });

  it("does not connect from the command", () => {
    const script = path.resolve("src/scripts/giniPriceStockReconcile.js");
    const source = fs.readFileSync(new URL("./utils/giniPriceStockReconcileMongo.js", import.meta.url), "utf8");
    for (const token of [".updateOne(", ".insertOne(", ".deleteOne(", "performGini", "mongoose.connect", "mongoose.model", "createIndex("]) {
      assert.equal(source.includes(token), false, token);
    }
    const describeRun = spawnSync(process.execPath, [script, "--describe"], { encoding: "utf8" });
    assert.equal(describeRun.status, 0);
    const described = JSON.parse(describeRun.stdout);
    assert.equal(described.missingPermissions.length, 5);
    assert.equal(describeRun.stdout.includes("mongodb://"), false);
    const production = spawnSync(process.execPath, [script, "--read-only-reconcile"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    assert.equal(production.status, 3);
    assert.match(production.stdout, /not approved/);
  });
});
