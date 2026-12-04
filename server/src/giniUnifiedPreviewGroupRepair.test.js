import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { ObjectId } from "mongodb";
import { getGiniUnifiedSyncStatus } from "./services/giniUnifiedSync.js";
import {
  COMPLETED_PREVIEW,
  backupPathAllowed,
  evaluateConfirmedReadyScope,
  evaluateRepairPlan,
  groupOnlyUpdate,
  parseRepairArgs,
  groupCountsFor,
  planGroupRepair,
  reconstructGroup,
  resolveCounted,
  repairUnifiedPreviewGroups,
  rollbackUnifiedPreviewGroups,
} from "./utils/giniUnifiedPreviewGroupRepair.js";

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SMALL_EXPECTED = Object.freeze({
  lanes: Object.freeze({ regular: 3, variants: 1, vendors: 0, blocked: 2, excluded: 1 }),
  wouldChange: 3,
});

function row(fields) {
  return {
    sku: fields.sku,
    skuKey: fields.skuKey,
    action: fields.action,
    flow: fields.flow,
    verified: fields.verified === true,
    giniProductId: fields.giniProductId,
    productId: fields.productId,
    ...(Object.prototype.hasOwnProperty.call(fields, "counted") ? { counted: fields.counted } : {}),
    ...(fields.group ? { group: fields.group } : {}),
    ...(fields.reasons ? { reasons: fields.reasons } : {}),
    ...(fields.children ? { children: fields.children } : {}),
    ...(fields.price != null ? { price: fields.price } : {}),
  };
}

function auditedRows() {
  const rows = [];
  for (let index = 0; index < 3602; index += 1) {
    rows.push(row({
      productId: `u-${index}`,
      action: "UPDATE",
      flow: "simple",
      sku: `SKU-U-${index}`,
      skuKey: `sku-u-${index}`,
      giniProductId: `gini-u-${index}`,
    }));
  }
  for (let index = 0; index < 3; index += 1) {
    rows.push(row({
      productId: `v-${index}`,
      action: "UNCHANGED",
      flow: "variant",
      sku: `SKU-V-${index}`,
      skuKey: `sku-v-${index}`,
      giniProductId: `gini-v-${index}`,
      children: [{ sku: `SKU-V-${index}-child` }],
    }));
  }
  for (let index = 0; index < 22095; index += 1) {
    rows.push(row({
      productId: `n-${index}`,
      action: "UNCHANGED",
      flow: "simple",
      sku: index < 54 ? `DUP-${index}` : `SKU-N-${index}`,
      skuKey: index < 54 ? `dup-${index}` : `sku-n-${index}`,
      giniProductId: `gini-n-${index}`,
    }));
  }
  rows.push(row({
    productId: "kept-regular",
    action: "UNCHANGED",
    flow: "simple",
    counted: true,
    group: "regular",
    sku: "SKU-KEPT",
    skuKey: "sku-kept",
    giniProductId: "gini-kept",
    verified: true,
  }));
  for (let index = 0; index < 23833; index += 1) {
    rows.push(row({
      productId: `b-${index}`,
      action: "BLOCKED",
      flow: "blocked",
      ...(index < 19911 ? {} : { counted: true, group: "blocked" }),
      sku: `SKU-B-${index}`,
      skuKey: `sku-b-${index}`,
      giniProductId: index % 2 === 0 ? "" : `gini-b-${index}`,
      reasons: index % 2 === 0 ? ["lookup_uncertain"] : ["missing_image"],
    }));
  }
  for (let index = 0; index < 54; index += 1) {
    rows.push(row({
      productId: `e-${index}`,
      action: "BLOCKED",
      flow: "simple",
      counted: false,
      group: "excluded",
      sku: `DUP-${index}`,
      skuKey: `dup-${index}`,
      giniProductId: "",
    }));
  }
  return rows;
}

function productionJob(id) {
  return {
    _id: id,
    partner: "gini",
    status: "preview",
    mode: "preview",
    scanned: COMPLETED_PREVIEW.scanned,
    total: COMPLETED_PREVIEW.total,
    previewTotal: COMPLETED_PREVIEW.previewTotal,
    excluded: COMPLETED_PREVIEW.excluded,
    create: 0,
    update: COMPLETED_PREVIEW.update,
    unchanged: COMPLETED_PREVIEW.unchanged,
    blocked: COMPLETED_PREVIEW.blocked,
    writesEnabled: false,
    productionWritesEnabled: false,
    createdAt: new Date("2026-12-03T12:00:00Z"),
    groupCounts: {
      regular: { total: 1, ready: 0, new: 0, changed: 0, unchanged: 1, blocked: 0, verified: 1 },
      variants: { total: 0, ready: 0, new: 0, changed: 0, unchanged: 0, blocked: 0, verified: 0 },
      vendors: { total: 0, ready: 0, new: 0, changed: 0, unchanged: 0, blocked: 0, verified: 0 },
      blocked: { total: 49533, ready: 0, new: 0, changed: 0, unchanged: 0, blocked: 23833, verified: 0 },
    },
  };
}

function preserved(doc) {
  const copy = { ...doc };
  delete copy.group;
  return copy;
}

test("reconstruction keeps blocked actions blocked and matches the audited lanes", () => {
  assert.equal(reconstructGroup({ action: "BLOCKED", flow: "simple", counted: true, skuKey: "a", productId: "p" }, 2, { productId: "p", status: "approved" }), "blocked");
  assert.equal(reconstructGroup({ action: "UPDATE", flow: "simple", counted: true, skuKey: "a", productId: "p" }, 1, { productId: "p", status: "approved" }), "regular");
  assert.equal(reconstructGroup({ action: "UNCHANGED", flow: "variant", counted: true, skuKey: "a", productId: "p" }, 1, null), "variants");
  assert.equal(reconstructGroup({ action: "UPDATE", flow: "variant", counted: true, skuKey: "a", productId: "p" }, 2, { productId: "p", status: "verified_remote" }), "vendors");
  assert.equal(reconstructGroup({ action: "BLOCKED", flow: "variant", counted: false, skuKey: "a", productId: "p" }, 2, { productId: "p", status: "approved" }), "excluded");
  assert.deepEqual(groupOnlyUpdate("regular"), { $set: { group: "regular" } });
  assert.equal(JSON.stringify(groupOnlyUpdate("variants")).includes("action"), false);

  const rows = auditedRows();
  assert.equal(rows.length, 49588);
  const plan = planGroupRepair(rows, [{ skuKey: "dup-0", productId: "someone-else", status: "approved" }]);
  const decision = evaluateRepairPlan(productionJob(new ObjectId()), plan, { production: true, execute: false, scanningJobs: 0 });
  assert.equal(decision.ok, true, JSON.stringify(decision.checks.filter((entry) => !entry.pass)));
  assert.equal(plan.wouldChange, 25700);
  assert.equal(plan.confirmedMissingGroup, 25700);
  assert.equal(plan.countedMissing, 45611);
  assert.equal(plan.countedAmbiguous, 0);
  assert.equal(plan.resolvedCanonical, 49534);
  assert.equal(plan.resolvedExcluded, 54);
  assert.equal(plan.preservedBlockedMissing, 19911);
  assert.equal(plan.blockedGroupFills, 0);
  assert.equal(plan.changes.some((change) => change.action === "BLOCKED"), false);
  assert.deepEqual(plan.confirmedGroupChanges, { regular: 25697, variants: 3, vendors: 0 });
  const counted = groupCountsFor(rows, plan.changes);
  assert.equal(counted.groupCounts.regular.total, 25698);
  assert.equal(counted.groupCounts.variants.total, 3);
  assert.equal(counted.groupCounts.vendors.total, 0);
  assert.equal(counted.groupCounts.blocked.total, 23833);
  assert.equal(counted.excluded, 54);
  assert.equal(counted.create, 0);
  assert.equal(plan.lanes.regular, 25698);
  assert.equal(plan.lanes.variants, 3);
  assert.equal(plan.lanes.vendors, 0);
  assert.equal(plan.lanes.blocked, 23833);
  assert.equal(plan.lanes.excluded, 54);
  assert.equal(plan.actionTotals.create, 0);
  assert.equal(plan.blockedRetargeted, 0);
  assert.equal(Object.prototype.hasOwnProperty.call(rows.find((entry) => entry.productId === "u-0"), "counted"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(rows.find((entry) => entry.productId === "b-0"), "counted"), false);
  assert.equal(rows.find((entry) => entry.productId === "b-19911").counted, true);
  assert.equal(rows.find((entry) => entry.productId === "e-0").counted, false);
  assert.equal(plan.changes.every((change) => change.updateKeys.length === 1 && change.updateKeys[0] === "group"), true);

  const vendorPlan = planGroupRepair([
    { productId: "owner", action: "UPDATE", flow: "simple", counted: true, skuKey: "shared", sku: "SHARED", giniProductId: "9" },
    { productId: "copy", action: "BLOCKED", flow: "simple", counted: false, group: "excluded", skuKey: "shared", sku: "SHARED", giniProductId: "" },
  ], [{ skuKey: "shared", productId: "owner", status: "approved" }]);
  assert.equal(vendorPlan.lanes.vendors, 1);
  assert.equal(evaluateRepairPlan(productionJob(new ObjectId()), vendorPlan, { production: true }).ok, false);
});

test("legacy missing counted is resolved from saved rows and ambiguous rows fail closed", () => {
  const legacyExcluded = {
    productId: "copy",
    action: "BLOCKED",
    flow: "simple",
    group: "excluded",
    sku: "SHARED",
    skuKey: "shared",
    reasons: ["duplicate_parent_not_counted"],
  };
  const legacyCanonical = { productId: "owner", action: "UNCHANGED", flow: "simple", sku: "SHARED", skuKey: "shared" };
  const uniqueBlocked = { productId: "held", action: "BLOCKED", flow: "blocked", sku: "HELD", skuKey: "held" };
  const resolved = planGroupRepair([legacyCanonical, legacyExcluded, uniqueBlocked]);
  assert.equal(resolved.countedMissing, 3);
  assert.equal(resolved.countedAmbiguous, 0);
  assert.equal(resolved.resolvedCanonical, 2);
  assert.equal(resolved.resolvedExcluded, 1);
  assert.equal(resolved.lanes.regular, 1);
  assert.equal(resolved.lanes.blocked, 1);
  assert.equal(resolved.lanes.excluded, 1);
  assert.equal(resolved.wouldChange, 1);
  assert.equal(resolved.changes[0].productId, "owner");
  assert.equal(resolved.changes[0].updateKeys.join(","), "group");
  assert.equal(Object.prototype.hasOwnProperty.call(resolved.changes[0], "counted"), true);
  assert.equal(resolved.changes[0].counted, undefined);
  assert.deepEqual(resolveCounted(legacyExcluded, [legacyCanonical, legacyExcluded]), { status: "legacy", counted: false });
  assert.deepEqual(resolveCounted(uniqueBlocked, [uniqueBlocked]), { status: "legacy", counted: true });

  const ambiguous = planGroupRepair([
    { productId: "a", action: "BLOCKED", flow: "blocked", sku: "SAME", skuKey: "same" },
    { productId: "b", action: "BLOCKED", flow: "blocked", sku: "SAME", skuKey: "same" },
  ]);
  assert.equal(ambiguous.countedAmbiguous, 2);
  assert.equal(ambiguous.wouldChange, 0);
  assert.equal(ambiguous.undecided, 2);
  assert.equal(evaluateRepairPlan({ status: "preview", mode: "preview", partner: "gini", writesEnabled: false, create: 0, update: 0, unchanged: 0, blocked: 0 }, ambiguous, {
    production: false,
    expected: { lanes: { regular: 0, variants: 0, vendors: 0, blocked: 0, excluded: 0 } },
  }).checks.find((entry) => entry.id === "counted_present").pass, false);

  const conflict = planGroupRepair([
    { productId: "c", action: "UPDATE", flow: "simple", sku: "C", skuKey: "c", reasons: ["duplicate_parent_not_counted"] },
  ]);
  assert.equal(conflict.countedAmbiguous, 1);
  assert.equal(conflict.wouldChange, 0);
  const invalid = planGroupRepair([
    { productId: "d", action: "BLOCKED", flow: "blocked", sku: "D", skuKey: "d", counted: "yes" },
  ]);
  assert.equal(invalid.countedAmbiguous, 1);
  assert.equal(invalid.wouldChange, 0);
  const storedConflict = planGroupRepair([
    { productId: "e", action: "BLOCKED", flow: "blocked", sku: "E", skuKey: "e", counted: true, group: "excluded" },
  ]);
  assert.equal(storedConflict.countedAmbiguous, 1);
  assert.equal(storedConflict.changes.some((change) => change.updateKeys.includes("counted")), false);

  const rows = auditedRows();
  rows.find((entry) => entry.productId === "b-0").skuKey = "shared-blocked";
  rows.find((entry) => entry.productId === "b-1").skuKey = "shared-blocked";
  const production = planGroupRepair(rows, [{ skuKey: "dup-0", productId: "someone-else", status: "approved" }]);
  const decision = evaluateRepairPlan(productionJob(new ObjectId()), production, { production: true, execute: false, scanningJobs: 0 });
  assert.equal(production.countedAmbiguous, 2);
  assert.equal(production.wouldChange, 25700);
  assert.equal(decision.ok, false);
  assert.equal(decision.checks.find((entry) => entry.id === "counted_present").pass, false);
  assert.equal(decision.checks.find((entry) => entry.id === "counted_present").detail, "2");
  assert.equal(decision.checks.filter((entry) => entry.id !== "counted_present" && entry.id !== "undecided_zero" && entry.id !== "lanes" && entry.id !== "actions_match_job").every((entry) => entry.pass), true);
});

function withAmbiguousBlockedDuplicates(rows) {
  return rows.map((entry) => {
    const match = /^b-(\d+)$/.exec(entry.productId);
    const index = match ? Number(match[1]) : -1;
    if (index < 0 || index >= 2851 || Object.prototype.hasOwnProperty.call(entry, "group")) return entry;
    const cluster = index < 2848 ? Math.floor(index / 2) : 1424;
    return {
      ...entry,
      sku: `LEGACY-DUP-${cluster}`,
      skuKey: `legacy-dup-${cluster}`,
      reasons: ["duplicate_brownstore_sku"],
    };
  });
}

test("confirmed-ready scope repairs only the 25700 ready rows and leaves ambiguous duplicates unchanged", () => {
  const rows = withAmbiguousBlockedDuplicates(auditedRows());
  assert.equal(rows.length, 49588);
  const plan = planGroupRepair(rows, [{ skuKey: "dup-0", productId: "someone-else", status: "approved" }]);
  const job = productionJob(new ObjectId());
  const full = evaluateRepairPlan(job, plan, { production: true, execute: false, scanningJobs: 0 });
  assert.equal(full.ok, false);
  for (const id of ["undecided_zero", "counted_present", "lanes", "actions_match_job"]) {
    assert.equal(full.checks.find((entry) => entry.id === id).pass, false, id);
  }
  assert.equal(plan.wouldChange, 25700);
  assert.equal(plan.countedAmbiguous, 2851);
  assert.equal(plan.preservedBlockedMissing, 17060);
  assert.equal(plan.confirmedGroupChanges.regular, 25697);
  assert.equal(plan.confirmedGroupChanges.variants, 3);
  assert.equal(plan.confirmedGroupChanges.vendors, 0);
  assert.equal(plan.changes.every((change) => change.action !== "BLOCKED" && change.previousGroup === null), true);
  assert.equal(plan.changes.some((change) => plan.ambiguousProductIds.has(change.productId)), false);
  const recounted = groupCountsFor(rows, plan.changes);
  const scoped = evaluateConfirmedReadyScope(job, plan, recounted, { execute: false, scanningJobs: 0, initialShape: true });
  assert.equal(scoped.ok, true, JSON.stringify(scoped.checks.filter((entry) => !entry.pass)));
  assert.equal(recounted.previewTotal, 49534);
  assert.equal(recounted.excluded, 54);
  assert.equal(recounted.blocked, 23833);
  assert.equal(recounted.create, 0);
  assert.equal(recounted.update, 3602);
  assert.equal(recounted.unchanged, 22099);
  assert.equal(recounted.groupCounts.regular.total, 25698);
  assert.equal(recounted.groupCounts.variants.total, 3);
  assert.equal(recounted.groupCounts.vendors.total, 0);
  assert.equal(recounted.groupCounts.blocked.total, 23833);
  assert.equal(recounted.groupCounts.blocked.blocked, 23833);
});

test("the command defaults to a dry run and does not name a GINI call", () => {
  const jobId = new ObjectId().toHexString();
  const parsed = parseRepairArgs(["--job-id", jobId]);
  assert.equal(parsed.execute, false);
  assert.equal(parsed.rollback, false);
  assert.equal(parsed.error, "");
  assert.equal(parseRepairArgs(["--job-id", jobId, "--execute"]).error, "confirmation_required");
  assert.equal(parseRepairArgs(["--job-id", jobId, "--execute", "--confirm-production"]).error, "backup_required");
  assert.equal(parseRepairArgs(["--job-id", jobId, "--force"]).error, "unknown_argument");
  assert.equal(parseRepairArgs(["--job-id", jobId, "--scope", "confirmed-ready"]).execute, false);
  assert.equal(parseRepairArgs(["--job-id", jobId, "--scope", "confirmed-ready"]).scope, "confirmed-ready");
  assert.equal(parseRepairArgs(["--job-id", jobId, "--scope", "confirmed-ready", "--execute"]).error, "confirmation_required");
  assert.equal(parseRepairArgs(["--job-id", jobId, "--scope", "other"]).error, "unknown_scope");
  assert.equal(backupPathAllowed(path.join(SERVER_ROOT, "group-repair.json"), SERVER_ROOT), false);
  const source = [
    fs.readFileSync(new URL("./utils/giniUnifiedPreviewGroupRepair.js", import.meta.url), "utf8"),
    fs.readFileSync(new URL("./scripts/giniUnifiedPreviewGroupRepair.js", import.meta.url), "utf8"),
  ].join("\n");
  assert.equal(source.includes("previewGiniUnifiedSync"), false);
  assert.equal(source.includes("performGiniRequest"), false);
  assert.equal(source.includes("merchant.gini"), false);
  assert.equal(source.includes("GINI_UNIFIED_SYNC_WRITES_ENABLED"), false);
});

test("dry run, concurrency, interruption, rollback, and status refresh stay on stored rows", { timeout: 180000 }, async () => {
  const memory = await MongoMemoryServer.create();
  const backups = [];
  try {
    await mongoose.connect(memory.getUri(), { dbName: "brownstore" });
    const db = mongoose.connection.db;
    assert.equal(db.databaseName, "brownstore");
    const productionId = new ObjectId();
    const rows = auditedRows();
    const jobs = db.collection("giniunifiedsyncjobs");
    const items = db.collection("giniunifiedsyncitems");
    const products = db.collection("products");
    const owners = db.collection("ginivariantparentowners");
    const product = { _id: new ObjectId(), itemCode: "KEEP-ME", name: "unchanged product" };
    const owner = { _id: new ObjectId(), skuKey: "dup-0", productId: "someone-else", status: "approved", approvalNote: "do not copy" };
    await products.insertOne(product);
    await owners.insertOne(owner);
    await jobs.insertOne(productionJob(productionId));
    for (let index = 0; index < rows.length; index += 5000) {
      await items.insertMany(rows.slice(index, index + 5000).map((entry) => ({ ...entry, jobId: productionId })), { ordered: false });
    }
    const beforeJob = await jobs.findOne({ _id: productionId });
    const beforeItem = await items.findOne({ jobId: productionId, productId: "u-0" });
    const dry = await repairUnifiedPreviewGroups(db, {
      jobId: String(productionId),
      execute: false,
      productionIdentity: true,
      serverRoot: SERVER_ROOT,
    });
    assert.equal(dry.ok, true, JSON.stringify((dry.checks || []).filter((entry) => !entry.pass)));
    assert.equal(dry.reason, "dry_run");
    assert.equal(dry.writesIssued, 0);
    assert.equal(dry.databaseWrites, false);
    assert.equal(dry.plan.wouldChange, 25700);
    assert.equal(dry.plan.countedMissing, 45611);
    assert.equal(dry.plan.countedAmbiguous, 0);
    assert.equal(dry.plan.resolvedCanonical, 49534);
    assert.equal(dry.plan.resolvedExcluded, 54);
    assert.equal(dry.plan.preservedBlockedMissing, 19911);
    assert.equal(dry.plan.blockedGroupFills, 0);
    assert.equal(dry.plan.confirmedGroupChanges.regular, 25697);
    assert.equal(dry.plan.confirmedGroupChanges.variants, 3);
    assert.equal(dry.plan.uiLanesAfterRepair.regular, 25698);
    assert.equal(dry.plan.uiLanesAfterRepair.variants, 3);
    assert.equal(dry.plan.uiLanesAfterRepair.vendors, 0);
    assert.equal(dry.plan.uiLanesAfterRepair.blocked, 23833);
    assert.equal(dry.plan.uiLanesAfterRepair.excluded, 54);
    assert.equal(dry.plan.uiLanesAfterRepair.create, 0);
    assert.equal(dry.plan.uiLanesAfterRepair.update, 3602);
    assert.equal(dry.plan.uiLanesAfterRepair.unchanged, 22099);
    assert.equal(dry.plan.uiLanesAfterRepair.blockedAction, 23833);
    assert.deepEqual(await jobs.findOne({ _id: productionId }), beforeJob);
    assert.deepEqual(await items.findOne({ jobId: productionId, productId: "u-0" }), beforeItem);
    assert.equal((await items.findOne({ jobId: productionId, productId: "b-0" })).group, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(await items.findOne({ jobId: productionId, productId: "u-0" }), "counted"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(await items.findOne({ jobId: productionId, productId: "b-0" }), "counted"), false);
    assert.equal((await items.findOne({ jobId: productionId, productId: "e-0" })).counted, false);
    assert.equal((await items.findOne({ jobId: productionId, productId: "b-19911" })).group, "blocked");
    assert.deepEqual(await products.findOne({ _id: product._id }), product);
    assert.deepEqual(await owners.findOne({ _id: owner._id }), owner);

    const scanning = new ObjectId();
    await jobs.insertOne({ _id: scanning, partner: "gini", status: "scanning", mode: "preview", createdAt: new Date("2026-12-04T00:00:00Z") });
    const blockedExecute = await repairUnifiedPreviewGroups(db, {
      jobId: String(productionId),
      execute: true,
      confirmProduction: true,
      allowLoopback: true,
      target: { loopback: true, database: "brownstore" },
      backup: path.join(os.tmpdir(), `gini-group-should-not-write-${randomUUID()}.json`),
      serverRoot: SERVER_ROOT,
      productionIdentity: true,
    });
    assert.equal(blockedExecute.ok, false);
    assert.equal(blockedExecute.writesIssued, 0);
    assert.equal(blockedExecute.checks.find((entry) => entry.id === "no_scanning_job").pass, false);
    await jobs.deleteOne({ _id: scanning });

    async function insertSmall(createdAt) {
      const id = new ObjectId();
      const docs = [
        row({ productId: "r1", action: "UPDATE", flow: "simple", counted: true, sku: "R1", skuKey: "r1", giniProductId: "g-r1", price: 10, reasons: ["kept-reason"] }),
        row({ productId: "r2", action: "UNCHANGED", flow: "simple", counted: true, sku: "R2", skuKey: "r2", giniProductId: "g-r2" }),
        row({ productId: "r3", action: "UNCHANGED", flow: "simple", counted: true, group: "regular", sku: "R3", skuKey: "r3", giniProductId: "g-r3", verified: true }),
        row({ productId: "v1", action: "UNCHANGED", flow: "variant", counted: true, sku: "V1", skuKey: "v1", giniProductId: "g-v1", children: [{ sku: "V1-C" }] }),
        row({ productId: "b1", action: "BLOCKED", flow: "blocked", counted: true, group: "blocked", sku: "B1", skuKey: "b1", giniProductId: "", reasons: ["lookup_uncertain"] }),
        row({ productId: "b-missing", action: "BLOCKED", flow: "blocked", counted: true, sku: "B-MISSING", skuKey: "b-missing", giniProductId: "g-blocked-kept", reasons: ["lookup_uncertain"] }),
        row({ productId: "e1", action: "BLOCKED", flow: "simple", counted: false, group: "excluded", sku: "R1", skuKey: "r1", giniProductId: "" }),
      ].map((entry) => ({ ...entry, jobId: id }));
      await items.insertMany(docs);
      await jobs.insertOne({
        _id: id,
        partner: "gini",
        status: "preview",
        mode: "preview",
        scanned: 7,
        total: 7,
        previewTotal: 6,
        excluded: 1,
        create: 0,
        update: 1,
        unchanged: 3,
        blocked: 2,
        writesEnabled: false,
        productionWritesEnabled: false,
        createdAt,
        groupCounts: {
          regular: { total: 1, ready: 0, new: 0, changed: 0, unchanged: 1, blocked: 0, verified: 1 },
          variants: { total: 0, ready: 0, new: 0, changed: 0, unchanged: 0, blocked: 0, verified: 0 },
          vendors: { total: 0, ready: 0, new: 0, changed: 0, unchanged: 0, blocked: 0, verified: 0 },
          blocked: { total: 5, ready: 0, new: 0, changed: 1, unchanged: 1, blocked: 2, verified: 0 },
        },
      });
      return id;
    }

    function backupFile() {
      const file = path.join(os.tmpdir(), `gini-group-repair-${randomUUID()}.json`);
      backups.push(file);
      return file;
    }

    function repairOptions(id, backup, extra = {}) {
      return {
        jobId: String(id),
        execute: true,
        productionIdentity: false,
        expected: SMALL_EXPECTED,
        confirmProduction: true,
        allowLoopback: true,
        target: { loopback: true, database: "brownstore" },
        backup,
        serverRoot: SERVER_ROOT,
        ...extra,
      };
    }

    const concurrentId = await insertSmall(new Date("2026-12-04T01:00:00Z"));
    const firstBackup = backupFile();
    const secondBackup = backupFile();
    const raced = await Promise.all([
      repairUnifiedPreviewGroups(db, repairOptions(concurrentId, firstBackup)),
      repairUnifiedPreviewGroups(db, repairOptions(concurrentId, secondBackup)),
    ]);
    const itemWrites = raced.reduce((sum, result) => sum + (result.itemGroupsWritten || 0), 0);
    assert.equal(itemWrites, 3, JSON.stringify(raced.map((result) => ({ reason: result.reason, writes: result.itemGroupsWritten || 0, ok: result.ok }))));
    assert.equal(raced.every((result) => result.ok || result.reason === "lock_not_acquired" || result.reason === "repair_lock_held"), true, JSON.stringify(raced.map((result) => result.reason)));
    assert.equal(raced.every((result) => (result.itemGroupsWritten || 0) === 0 || result.ok), true);
    assert.equal(await items.countDocuments({ jobId: concurrentId, action: "CREATE" }), 0);
    assert.equal(await items.countDocuments({ jobId: concurrentId, action: "UPDATE" }), 1);
    assert.equal(await items.countDocuments({ jobId: concurrentId, group: "regular" }), 3);
    assert.equal(await items.countDocuments({ jobId: concurrentId, group: "variants" }), 1);
    assert.equal(await items.countDocuments({ jobId: concurrentId, group: "vendors" }), 0);
    assert.equal((await items.findOne({ jobId: concurrentId, productId: "b-missing" })).group, undefined);
    assert.equal((await items.findOne({ jobId: concurrentId, productId: "b-missing" })).giniProductId, "g-blocked-kept");
    const repeat = await repairUnifiedPreviewGroups(db, repairOptions(concurrentId, backupFile()));
    assert.equal(repeat.ok, true);
    assert.equal(repeat.reason, "already_repaired");
    assert.equal(repeat.writesIssued, 0);

    const interruptId = await insertSmall(new Date("2026-12-04T02:00:00Z"));
    const interruptBackup = backupFile();
    const originalGroups = new Map((await items.find({ jobId: interruptId }).toArray()).map((entry) => [entry.productId, preserved(entry)]));
    const interrupted = await repairUnifiedPreviewGroups(db, repairOptions(interruptId, interruptBackup, { maxChanges: 2 }));
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.reason, "interrupted");
    assert.equal(interrupted.itemGroupsWritten, 2);
    assert.equal((await jobs.findOne({ _id: interruptId })).groupCounts.regular.total, 1);
    assert.ok((await jobs.findOne({ _id: interruptId })).groupRepairLock?.token);
    const resumed = await repairUnifiedPreviewGroups(db, repairOptions(interruptId, interruptBackup));
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.reason, "resumed");
    assert.equal(resumed.itemGroupsWritten, 1);
    const third = await repairUnifiedPreviewGroups(db, repairOptions(interruptId, backupFile()));
    assert.equal(third.reason, "already_repaired");
    assert.equal(third.writesIssued, 0);
    for (const [productId, previous] of originalGroups) {
      const current = await items.findOne({ jobId: interruptId, productId });
      assert.deepEqual(preserved(current), previous);
      assert.equal(current.action === "BLOCKED" && ["regular", "variants", "vendors"].includes(current.group), false);
    }

    const rollbackId = await insertSmall(new Date("2026-12-04T03:00:00Z"));
    const rollbackBackup = backupFile();
    const beforeRollback = await jobs.findOne({ _id: rollbackId });
    const repaired = await repairUnifiedPreviewGroups(db, repairOptions(rollbackId, rollbackBackup));
    assert.equal(repaired.ok, true, JSON.stringify(repaired));
    assert.equal(repaired.itemGroupsWritten, 3);
    const preview = await rollbackUnifiedPreviewGroups(db, {
      ...repairOptions(rollbackId, rollbackBackup),
      execute: false,
    });
    assert.equal(preview.reason, "rollback_dry_run");
    assert.equal(preview.writesIssued, 0);
    assert.equal(preview.wouldRestore, 3);
    assert.equal((await items.findOne({ jobId: rollbackId, productId: "r1" })).group, "regular");
    const rolled = await rollbackUnifiedPreviewGroups(db, repairOptions(rollbackId, rollbackBackup));
    assert.equal(rolled.ok, true, JSON.stringify(rolled));
    assert.equal(rolled.itemGroupsWritten, 3);
    assert.equal((await items.findOne({ jobId: rollbackId, productId: "r1" })).group, undefined);
    assert.equal((await items.findOne({ jobId: rollbackId, productId: "r3" })).group, "regular");
    assert.deepEqual((await jobs.findOne({ _id: rollbackId })).groupCounts, beforeRollback.groupCounts);
    const rolledAgain = await rollbackUnifiedPreviewGroups(db, repairOptions(rollbackId, rollbackBackup));
    assert.equal(rolledAgain.reason, "rollback_already_done");
    assert.equal(rolledAgain.writesIssued, 0);
    await items.updateOne({ jobId: rollbackId, productId: "r2" }, { $set: { action: "BLOCKED" } });
    const conflicted = await rollbackUnifiedPreviewGroups(db, repairOptions(rollbackId, rollbackBackup));
    assert.equal(conflicted.ok, false);
    assert.equal(conflicted.reason, "rollback_conflict");
    assert.equal(conflicted.writesIssued, 0);
    await items.updateOne({ jobId: rollbackId, productId: "r2" }, { $set: { action: "UNCHANGED" } });

    await jobs.updateOne({ _id: rollbackId }, { $set: { createdAt: new Date("2099-01-01T00:00:00Z") } });
    await repairUnifiedPreviewGroups(db, repairOptions(rollbackId, backupFile()));
    let giniCalled = false;
    const status = await getGiniUnifiedSyncStatus({
      perform() {
        giniCalled = true;
        throw new Error("GINI was called");
      },
    }, { page: 1, group: "regular" });
    assert.equal(giniCalled, false);
    assert.equal(status.job.status, "preview");
    assert.equal(status.job.create, 0);
    assert.equal(status.job.update, 1);
    assert.equal(status.job.unchanged, 3);
    assert.equal(status.job.blocked, 2);
    assert.equal(status.job.groupCounts.regular.total, 3);
    assert.equal(status.job.groupCounts.variants.total, 1);
    assert.equal(status.job.groupCounts.vendors.total, 0);
    assert.equal(status.job.groupCounts.blocked.total, 2);
    assert.equal(status.job.excluded, 1);
    assert.equal(status.job.previewTotal, 6);
    assert.equal((await items.findOne({ jobId: rollbackId, productId: "b-missing" })).group, undefined);
    assert.equal(status.job.rowCount, 3);
    assert.equal(status.job.rows.every((entry) => entry.group === "regular" && entry.action !== "BLOCKED"), true);
    const variantPage = await getGiniUnifiedSyncStatus(undefined, { page: 1, group: "variants" });
    assert.equal(variantPage.job.rowCount, 1);
    assert.equal(variantPage.job.rows[0].giniProductId, "g-v1");
    assert.deepEqual(await products.findOne({ _id: product._id }), product);
    assert.equal((await owners.findOne({ _id: owner._id })).approvalNote, "do not copy");
  } finally {
    for (const file of backups) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      if (fs.existsSync(`${file}.tmp`)) fs.unlinkSync(`${file}.tmp`);
    }
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await memory.stop();
  }
});

test("confirmed-ready scope writes only ready groups on the legacy production shape", { timeout: 180000 }, async () => {
  const memory = await MongoMemoryServer.create();
  const backups = [];
  try {
    await mongoose.connect(memory.getUri(), { dbName: "brownstore" });
    const db = mongoose.connection.db;
    const jobId = new ObjectId();
    const rows = withAmbiguousBlockedDuplicates(auditedRows());
    const jobs = db.collection("giniunifiedsyncjobs");
    const items = db.collection("giniunifiedsyncitems");
    await jobs.insertOne(productionJob(jobId));
    for (let index = 0; index < rows.length; index += 5000) {
      await items.insertMany(rows.slice(index, index + 5000).map((entry) => ({ ...entry, jobId })), { ordered: false });
    }
    const backup = path.join(os.tmpdir(), `gini-group-repair-scope-${randomUUID()}.json`);
    backups.push(backup);
    const base = {
      jobId: String(jobId),
      productionIdentity: true,
      serverRoot: SERVER_ROOT,
      confirmProduction: true,
      allowLoopback: true,
      target: { loopback: true, database: "brownstore" },
      backup,
    };
    const fullDry = await repairUnifiedPreviewGroups(db, { ...base, execute: false });
    assert.equal(fullDry.ok, false);
    assert.equal(fullDry.reason, "safety_checks_failed");
    assert.equal(fullDry.scope, "full");
    assert.equal(fullDry.writesIssued, 0);
    const fullExecute = await repairUnifiedPreviewGroups(db, { ...base, execute: true });
    assert.equal(fullExecute.ok, false);
    assert.equal(fullExecute.reason, "safety_checks_failed");
    assert.equal(fullExecute.writesIssued, 0);
    assert.equal((await jobs.findOne({ _id: jobId })).groupRepairLock, undefined);
    const scopedDry = await repairUnifiedPreviewGroups(db, { ...base, execute: false, scope: "confirmed-ready" });
    assert.equal(scopedDry.ok, true, JSON.stringify((scopedDry.checks || []).filter((entry) => !entry.pass)));
    assert.equal(scopedDry.reason, "dry_run");
    assert.equal(scopedDry.scope, "confirmed-ready");
    assert.equal(scopedDry.writesIssued, 0);
    assert.equal(scopedDry.databaseWrites, false);
    assert.equal(scopedDry.plan.wouldChange, 25700);
    assert.equal(scopedDry.plan.confirmedGroupChanges.regular, 25697);
    assert.equal(scopedDry.plan.confirmedGroupChanges.variants, 3);
    assert.equal(scopedDry.plan.countedAmbiguous, 2851);
    assert.equal(scopedDry.plan.uiLanesAfterRepair.canonical, 49534);
    assert.equal(scopedDry.plan.uiLanesAfterRepair.excluded, 54);
    assert.equal(scopedDry.plan.uiLanesAfterRepair.blockedAction, 23833);
    assert.equal(scopedDry.plan.uiLanesAfterRepair.regular, 25698);
    assert.equal(scopedDry.plan.uiLanesAfterRepair.variants, 3);
    assert.equal(scopedDry.plan.uiLanesAfterRepair.blocked, 23833);
    assert.equal((await items.findOne({ jobId, productId: "u-0" })).group, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(await items.findOne({ jobId, productId: "b-0" }), "counted"), false);
    assert.equal((await items.findOne({ jobId, productId: "b-0" })).group, undefined);
    const interrupted = await repairUnifiedPreviewGroups(db, { ...base, execute: true, scope: "confirmed-ready", maxChanges: 2 });
    assert.equal(interrupted.ok, false);
    assert.equal(interrupted.reason, "interrupted");
    assert.equal(interrupted.itemGroupsWritten, 2);
    assert.equal((await items.findOne({ jobId, productId: "b-0" })).group, undefined);
    assert.ok((await jobs.findOne({ _id: jobId })).groupRepairLock?.token);
    const resumed = await repairUnifiedPreviewGroups(db, { ...base, execute: true, scope: "confirmed-ready" });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.reason, "resumed");
    assert.equal(resumed.itemGroupsWritten, 25698);
    const finished = await jobs.findOne({ _id: jobId });
    assert.equal(finished.groupRepairLock, undefined);
    assert.equal(finished.blocked, 23833);
    assert.equal(finished.create, 0);
    assert.equal(finished.update, 3602);
    assert.equal(finished.unchanged, 22099);
    assert.equal(finished.previewTotal, 49534);
    assert.equal(finished.excluded, 54);
    assert.equal(finished.groupCounts.regular.total, 25698);
    assert.equal(finished.groupCounts.variants.total, 3);
    assert.equal(finished.groupCounts.vendors.total, 0);
    assert.equal(finished.groupCounts.blocked.total, 23833);
    assert.equal(finished.groupCounts.blocked.blocked, 23833);
    const ready = await items.findOne({ jobId, productId: "u-0" });
    const ambiguous = await items.findOne({ jobId, productId: "b-0" });
    const storedBlocked = await items.findOne({ jobId, productId: "b-19911" });
    const excluded = await items.findOne({ jobId, productId: "e-0" });
    const variant = await items.findOne({ jobId, productId: "v-0" });
    assert.equal(ready.group, "regular");
    assert.equal(Object.prototype.hasOwnProperty.call(ready, "counted"), false);
    assert.equal(ready.skuKey, "sku-u-0");
    assert.equal(variant.group, "variants");
    assert.equal(ambiguous.group, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(ambiguous, "counted"), false);
    assert.equal(ambiguous.action, "BLOCKED");
    assert.equal(ambiguous.skuKey, "legacy-dup-0");
    assert.equal(storedBlocked.group, "blocked");
    assert.equal(storedBlocked.counted, true);
    assert.equal(excluded.group, "excluded");
    assert.equal(excluded.counted, false);
    assert.equal(await items.countDocuments({ jobId, group: "regular" }), 25698);
    assert.equal(await items.countDocuments({ jobId, group: "variants" }), 3);
    assert.equal(await items.countDocuments({ jobId, action: "BLOCKED", group: "blocked" }), 3922);
    const repeat = await repairUnifiedPreviewGroups(db, { ...base, execute: true, scope: "confirmed-ready" });
    assert.equal(repeat.ok, true, JSON.stringify(repeat));
    assert.equal(repeat.reason, "already_repaired");
    assert.equal(repeat.writesIssued, 0);
    const rolled = await rollbackUnifiedPreviewGroups(db, { ...base, execute: true, scope: "confirmed-ready" });
    assert.equal(rolled.ok, true, JSON.stringify(rolled));
    assert.equal((await items.findOne({ jobId, productId: "u-0" })).group, undefined);
    assert.equal((await items.findOne({ jobId, productId: "b-0" })).group, undefined);
    assert.equal((await items.findOne({ jobId, productId: "e-0" })).counted, false);
    assert.equal((await jobs.findOne({ _id: jobId })).blocked, 23833);
  } finally {
    for (const file of backups) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      if (fs.existsSync(`${file}.tmp`)) fs.unlinkSync(`${file}.tmp`);
    }
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    await memory.stop();
  }
});

after(() => {
  if (mongoose.connection.readyState !== 0) return mongoose.disconnect();
  return undefined;
});
