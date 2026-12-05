import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  PRODUCTION_UNIFIED_PREVIEW_JOB_ID,
  READ_ONLY_COLLECTION_METHODS,
  auditCandidateJob,
  buildCandidateReport,
  chooseCandidates,
  confirmedPriceQuantity,
  parseCandidateAuditArgs,
  summarizeConfirmedSends,
} from "./scripts/giniChangedSyncCandidateAudit.js";
import { describeMongoTarget } from "./scripts/giniProductionReadOnlyAudit.js";
import { GINI_HISTORICAL_HOLD_SKUS } from "./utils/giniHistoricalHold.js";

const SCRIPT_PATH = new URL("./scripts/giniChangedSyncCandidateAudit.js", import.meta.url);

function send(sku, extra = {}) {
  return {
    productId: extra.productId || "product-1",
    sku,
    skuKey: String(sku).toLowerCase(),
    giniProductId: extra.giniProductId || "900",
    payloadHash: extra.payloadHash === undefined ? "hash-1" : extra.payloadHash,
    createPayloadHash: extra.createPayloadHash || "",
  };
}

function item(extra = {}) {
  return {
    productId: "product-1",
    sku: "SAFE-100",
    skuKey: "safe-100",
    flow: "simple",
    group: "regular",
    action: "UPDATE",
    counted: true,
    giniProductId: "900",
    price: 7000,
    quantity: 4,
    children: [],
    ...extra,
  };
}

function reportFor(items, sends, extra = {}) {
  return buildCandidateReport({
    job: { _id: "6b0d5e0c6e37eb3e8e495b58", status: "preview", mode: "preview", create: 0, update: 3602, unchanged: 22099, blocked: 23833, writesEnabled: false, productionWritesEnabled: false },
    laneItems: items,
    sends,
    ownersBySku: extra.ownersBySku || new Map([["safe-100", ["product-1"]]]),
    protectedSkuKeys: extra.protectedSkuKeys || new Set(),
    pendingImageSkuKeys: extra.pendingImageSkuKeys || new Set(),
    confirmedFor: extra.confirmedFor || (() => ({ price: 6500, quantity: 4 })),
  });
}

test("argument parsing refuses execution and accepts only the completed production job", () => {
  assert.equal(parseCandidateAuditArgs(["--execute"]).error, "execute_refused");
  assert.equal(parseCandidateAuditArgs(["--job-id=not-an-id"]).error, "invalid_job_id");
  assert.equal(parseCandidateAuditArgs(["--job-id=aaaaaaaaaaaaaaaaaaaaaaaa"]).error, "job_not_allowed");
  assert.equal(parseCandidateAuditArgs(["--confirm-production"]).jobId, PRODUCTION_UNIFIED_PREVIEW_JOB_ID);
  assert.deepEqual(READ_ONLY_COLLECTION_METHODS, ["find", "findOne", "countDocuments", "aggregate"]);
});

test("the audit source has no writes, GINI calls, preview starts, or credential output", () => {
  const source = fs.readFileSync(SCRIPT_PATH, "utf8");
  const forbidden = [
    ".updateOne(",
    ".updateMany(",
    ".insertOne(",
    ".insertMany(",
    ".deleteOne(",
    ".deleteMany(",
    ".bulkWrite(",
    ".replaceOne(",
    ".findOneAndUpdate(",
    ".findOneAndReplace(",
    ".findOneAndDelete(",
    ".createIndex(",
    ".drop(",
    "performGini",
    "startGini",
    "previewGini",
    "runGini",
    "fetch(",
  ];
  for (const token of forbidden) assert.equal(source.includes(token), false, token);
  assert.equal(/process\.env\.[A-Z0-9_]+\s*=/.test(source), false);
  assert.equal(/console\.(log|error|info)\([^)]*uri/.test(source), false);
  assert.equal(source.includes("mongodb://"), false);
  assert.equal(source.includes("mongodb+srv://"), false);
  const described = describeMongoTarget("mongodb://audit-user:s3cret-value@127.0.0.1:27017/brownstore");
  const printed = JSON.stringify(described);
  assert.equal(printed.includes("s3cret-value"), false);
  assert.equal(printed.includes("audit-user"), false);
  assert.equal(described.database, "brownstore");
  assert.equal(described.host, "127.0.0.1:27017");
});

test("another job id never opens a collection", async () => {
  const refused = await auditCandidateJob({
    collection() {
      throw new Error("collection opened");
    },
  }, "aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(refused.reason, "job_not_allowed");
  assert.equal(refused.databaseWrites, false);
  assert.equal(refused.giniApiCalls, 0);
  assert.equal(refused.previewsStarted, 0);
});

test("historical confirmed sends produce no Changed Sync candidate", () => {
  const sends = GINI_HISTORICAL_HOLD_SKUS.map((sku, index) => send(sku, { productId: `held-${index}`, giniProductId: String(1000 + index) }));
  const summary = summarizeConfirmedSends(sends);
  assert.equal(summary.allHistoricallyHeld, true);
  assert.equal(summary.unheld, 0);
  const report = reportFor([
    item({ sku: "HA0449", skuKey: "ha0449", productId: "held-5", giniProductId: "1005" }),
    item(),
  ], sends, {
    ownersBySku: new Map([["ha0449", ["held-5"]], ["safe-100", ["product-1"]]]),
    confirmedFor: () => ({ price: 1000, quantity: 2 }),
  });
  assert.equal(report.candidates.length, 0);
  assert.equal(report.changedSync.allConfirmedSendsHistoricallyHeld, true);
  assert.equal(report.changedSync.message, "Changed Sync has NO eligible first-update candidate.");
  assert.equal(report.proposalRequired, true);
  assert.equal(report.rejected.historical_hold, 1);
  assert.equal(report.rejected.no_confirmed_send, 1);
  assert.equal(report.writesIssued, 0);
  assert.equal(report.giniApiCalls, 0);
});

test("a price-only single-owner row is ranked ahead of a quantity change and is not send authorization", () => {
  const price = item();
  const quantity = item({ sku: "SAFE-200", skuKey: "safe-200", productId: "product-2", giniProductId: "901", price: 6500, quantity: 2 });
  const unchanged = item({ sku: "SAFE-300", skuKey: "safe-300", productId: "product-3", giniProductId: "902", price: 6500, quantity: 4 });
  const zero = item({ sku: "SAFE-400", skuKey: "safe-400", productId: "product-4", giniProductId: "903", price: 6500, quantity: 0 });
  const report = reportFor([price, quantity, unchanged, zero], [
    send("SAFE-100"),
    send("SAFE-200", { productId: "product-2", giniProductId: "901" }),
    send("SAFE-300", { productId: "product-3", giniProductId: "902" }),
    send("SAFE-400", { productId: "product-4", giniProductId: "903" }),
  ], {
    ownersBySku: new Map([
      ["safe-100", ["product-1"]],
      ["safe-200", ["product-2"]],
      ["safe-300", ["product-3"]],
      ["safe-400", ["product-4"]],
    ]),
  });
  assert.equal(report.candidates.length, 2);
  assert.equal(report.candidates[0].sku, "SAFE-100");
  assert.equal(report.candidates[0].change, "price_only");
  assert.deepEqual([report.candidates[0].previousPrice, report.candidates[0].nextPrice], [6500, 7000]);
  assert.equal(report.candidates[0].previousQuantity, 4);
  assert.equal(report.candidates[0].sendAuthorized, false);
  assert.equal(report.candidates[0].hashExplanation, "not_computed_without_gini");
  assert.equal(report.candidates[1].change, "quantity_only");
  assert.equal(report.rejected.local_fields_unchanged, 1);
  assert.equal(report.rejected.quantity_below_one, 1);
  assert.equal(report.proposalRequired, false);
  assert.equal(report.changedSync.sendAuthorized, false);
});

test("reconciliation SKUs and conflicting saved identities are excluded", () => {
  const report = reportFor([
    item({ sku: "6", skuKey: "6", productId: "r6", giniProductId: "61" }),
    item({ sku: "10", skuKey: "10", productId: "r10", giniProductId: "101" }),
    item({ sku: "LP-ID141232", skuKey: "lp-id141232", productId: "held-lp", giniProductId: "141" }),
    item({ sku: "SKU-MIS", skuKey: "sku-mis", productId: "owner-a", giniProductId: "77" }),
  ], [
    send("6", { productId: "r6", giniProductId: "61" }),
    send("10", { productId: "r10", giniProductId: "101" }),
    send("LP-ID141232", { productId: "held-lp", giniProductId: "141" }),
    send("SKU-MIS", { productId: "owner-b", giniProductId: "77" }),
    send("OTHER", { productId: "owner-a", giniProductId: "88" }),
  ], {
    ownersBySku: new Map([
      ["6", ["r6"]],
      ["10", ["r10"]],
      ["lp-id141232", ["held-lp"]],
      ["sku-mis", ["owner-a"]],
    ]),
  });
  assert.equal(report.candidates.length, 0);
  assert.equal(report.rejected.historical_unresolved, 2);
  assert.equal(report.rejected.historical_hold, 1);
  assert.equal(report.rejected.send_identity_conflict, 1);
  assert.equal(JSON.stringify(report).includes("hash-1"), false);
});

test("duplicate owners, protected parents, pending images, and broken identity are rejected", () => {
  const rows = [
    item({ sku: "DUP-1", skuKey: "dup-1", productId: "a", giniProductId: "1" }),
    item({ sku: "PARENT-1", skuKey: "parent-1", productId: "b", giniProductId: "2" }),
    item({ sku: "IMG-1", skuKey: "img-1", productId: "c", giniProductId: "3" }),
    item({ sku: "ID-1", skuKey: "id-1", productId: "d", giniProductId: "4" }),
    item({ sku: "HASH-1", skuKey: "hash-1", productId: "e", giniProductId: "5" }),
  ];
  const report = reportFor(rows, [
    send("DUP-1", { productId: "a", giniProductId: "1" }),
    send("PARENT-1", { productId: "b", giniProductId: "2" }),
    send("IMG-1", { productId: "c", giniProductId: "3" }),
    send("ID-1", { productId: "d", giniProductId: "999" }),
    send("HASH-1", { productId: "e", giniProductId: "5", payloadHash: "" }),
  ], {
    ownersBySku: new Map([
      ["dup-1", ["a", "other"]],
      ["parent-1", ["b"]],
      ["img-1", ["c"]],
      ["id-1", ["d"]],
      ["hash-1", ["e"]],
    ]),
    protectedSkuKeys: new Set(["parent-1"]),
    pendingImageSkuKeys: new Set(["img-1"]),
  });
  assert.equal(report.candidates.length, 0);
  assert.equal(report.rejected.duplicate_owner, 1);
  assert.equal(report.rejected.variant_parent_protected, 1);
  assert.equal(report.rejected.image_replacement_pending, 1);
  assert.equal(report.rejected.send_id_mismatch, 1);
  assert.equal(report.rejected.missing_payload_hash, 1);
  assert.equal(report.proposalRequired, true);
});

test("candidate selection keeps the three smallest price-only changes", () => {
  const eligible = [1, 50, 5, 20].map((delta, index) => ({
    change: "price_only",
    sku: `S-${index}`,
    productId: `p-${index}`,
    giniProductId: String(index),
    previousPrice: 1000,
    nextPrice: 1000 + delta,
    previousQuantity: 2,
    nextQuantity: 2,
    ownerCount: 1,
  }));
  const chosen = chooseCandidates(eligible, 3);
  assert.deepEqual(chosen.map((row) => row.sku), ["S-0", "S-2", "S-3"]);
  assert.equal(chosen[0].sendAuthorized, false);
});

test("confirmed price follows a chained field audit and ignores an open image replacement", () => {
  const saved = send("SAFE-100", { payloadHash: "after", createPayloadHash: "create" });
  const rows = [{
    giniProductId: "900",
    skuKey: "safe-100",
    classification: "CREATED",
    payloadHash: "create",
    giniPrice: 5000,
    quantity: 3,
    createdAt: "2026-11-01T00:00:00.000Z",
  }];
  const audits = [
    {
      giniProductId: "900",
      skuKey: "safe-100",
      requestSent: true,
      kind: "json_put",
      method: "PUT",
      status: "updated",
      previousPayloadHash: "create",
      nextPayloadHash: "after",
      confirmsPayloadHash: true,
      changes: [{ field: "price", old: 5000, new: 6400 }],
      createdAt: "2026-11-02T00:00:00.000Z",
    },
    {
      giniProductId: "900",
      skuKey: "safe-100",
      requestSent: true,
      kind: "image_replacement",
      method: "POST",
      status: "pending_verification",
      previousPayloadHash: "after",
      changes: [],
      createdAt: "2026-11-03T00:00:00.000Z",
    },
  ];
  assert.deepEqual(confirmedPriceQuantity(saved, rows, audits), { price: 6400, quantity: 3 });
});
