#!/usr/bin/env node
/**
 * Read-only eligibility audit for local GINI price and quantity candidates.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniChangedUpdateEligibility.js --confirm-production
 *
 * Reuses the 250-row preflight. Ownership reads are indexed itemCode batches
 * for candidate codes only. Hash-only rows stay outside the candidate totals.
 * It does not call GINI, write MongoDB, start a job, or authorize an update.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText, writeGateSnapshot } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniProductUpdateJob } from "../models/GiniProductUpdateJob.js";
import { GiniProductUpdateLock } from "../models/GiniProductUpdateLock.js";
import { GiniVariantParentOwner } from "../models/GiniVariantParentOwner.js";
import { Product } from "../models/Product.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { PREFLIGHT_BATCH_SIZE, runChangedUpdatePreflight } from "../utils/giniChangedUpdatePreflight.js";
import { isLocalUpdateCandidate } from "../utils/giniChangedUpdateCandidateBreakdown.js";
import { giniSkuKey } from "../utils/giniSyncOnePlan.js";
import {
  classifyOwnershipCandidate,
  createOwnerIndex,
  observeNormalizedOwner,
  parentOwnerIndex,
} from "../utils/giniChangedUpdateOwnershipVerification.js";
import {
  ELIGIBILITY_QUERY_BATCH,
  INCOMPLETE_JOB_READ_LIMIT,
  INCOMPLETE_JOB_STATUSES,
  OPEN_AUDIT_STATUSES,
  chunkValues,
  evaluateEligibilityRows,
  indexedItemCodeQueries,
} from "../utils/giniChangedUpdateEligibility.js";
import { createPreflightReaders } from "./giniChangedUpdatePreflight.js";

export function parseEligibilityArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

function classifyForEligibility(input = {}) {
  const row = classifyOwnershipCandidate(input);
  return {
    ...row,
    itemCode: String(input.product?.itemCode || input.send?.sku || ""),
    giniProductId: String(input.send?.giniProductId || ""),
  };
}

async function readIndexedOwners(itemCodes, skuKeys) {
  const index = createOwnerIndex(skuKeys, (id) => mongoose.isValidObjectId(id));
  const queries = indexedItemCodeQueries(itemCodes);
  const batches = chunkValues(queries, ELIGIBILITY_QUERY_BATCH);
  for (const batch of batches) {
    const docs = await Product.find({ itemCode: { $in: batch } }).select("_id itemCode createdBy").lean();
    for (const doc of docs) observeNormalizedOwner(index, doc);
  }
  index.complete = true;
  return { index, batches: batches.length };
}

async function readParentOwners(skuKeys) {
  const rows = [];
  for (const batch of chunkValues(skuKeys, ELIGIBILITY_QUERY_BATCH)) {
    const found = await GiniVariantParentOwner.find({ skuKey: { $in: batch } })
      .select("skuKey parentSku productId vendorId status")
      .lean();
    rows.push(...found);
  }
  return parentOwnerIndex(rows);
}

async function readOpenWork(skuKeys) {
  const keys = new Set();
  for (const batch of chunkValues(skuKeys, ELIGIBILITY_QUERY_BATCH)) {
    const [audits, locks] = await Promise.all([
      GiniProductUpdateAudit.find({
        partner: "gini",
        skuKey: { $in: batch },
        requestSent: true,
        status: { $in: [...OPEN_AUDIT_STATUSES] },
      }).select("skuKey status").lean(),
      GiniProductUpdateLock.find({ skuKey: { $in: batch } }).select("skuKey").lean(),
    ]);
    for (const row of [...audits, ...locks]) {
      const key = giniSkuKey(row.skuKey);
      if (key) keys.add(key);
    }
  }
  const jobs = await GiniProductUpdateJob.find({
    partner: "gini",
    status: { $in: [...INCOMPLETE_JOB_STATUSES] },
  }).select("skuKey status").limit(INCOMPLETE_JOB_READ_LIMIT).lean();
  for (const job of jobs) {
    const key = giniSkuKey(job.skuKey);
    if (key) keys.add(key);
  }
  return { keys, openWorkReadComplete: jobs.length < INCOMPLETE_JOB_READ_LIMIT };
}

function contextKey(row) {
  return `${String(row.productId || "")}|${String(row.skuKey || "")}`;
}

async function main() {
  const parsed = parseEligibilityArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only eligibility audit. No GINI request and no update authorization. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    process.stdout.write(`${JSON.stringify({
      readOnly: true,
      writesIssued: 0,
      giniRequests: 0,
      updateAuthorization: false,
      catalogScan: false,
      reason: parsed.error || "confirm_required",
    }, null, 2)}\n`);
    process.exitCode = parsed.error ? 2 : 4;
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  dotenv.config({ path: path.join(root, ".env") });
  const uri = process.env.MONGO_URL || process.env.MONGODB_URI || "";
  const target = describeMongoTarget(uri);
  if (!uri || !target.available || target.database !== "brownstore") {
    console.error("MONGO_URL is missing or is not the brownstore database. No database was opened.");
    process.exitCode = 2;
    return;
  }
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  mongoose.set("strictQuery", true);
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000, autoIndex: false, maxPoolSize: 1, readPreference: "primary" });
    const [rules, eligibility, protectedVariantSkuKeys] = await Promise.all([
      Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
      loadEligibilityContext("gini"),
      loadProtectedVariantSkuKeys(),
    ]);
    const rows = [];
    const preflight = await runChangedUpdatePreflight({
      ...createPreflightReaders(),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      batchSize: PREFLIGHT_BATCH_SIZE,
      classify: classifyForEligibility,
      onRow: (row) => {
        rows.push(row);
      },
    });
    const candidates = rows.filter((row) => isLocalUpdateCandidate(row));
    const itemCodes = candidates.map((row) => row.itemCode).filter(Boolean);
    const skuKeys = [...new Set(candidates.map((row) => row.skuKey).filter(Boolean))];
    const [{ index, batches: ownerQueryBatches }, parents, openWork] = await Promise.all([
      readIndexedOwners(itemCodes, skuKeys),
      readParentOwners(skuKeys),
      readOpenWork(skuKeys),
    ]);
    const contexts = new Map();
    for (const row of candidates) {
      contexts.set(contextKey(row), {
        owners: index.owners.get(row.skuKey) || [],
        parentOwner: parents.get(row.skuKey) || null,
        unreadable: index.unreadable.has(row.skuKey),
        openWork: openWork.keys.has(row.skuKey),
      });
    }
    const report = evaluateEligibilityRows(rows, contexts, { openWorkReadComplete: openWork.openWorkReadComplete });
    rows.length = 0;
    process.stdout.write(`${sanitizeText(JSON.stringify({
      ...report,
      ownerQueryBatches,
      batchSize: preflight.batchSize,
      batches: preflight.batches,
      preflight: preflight.counts,
      gates: writeGateSnapshot(process.env),
      database: target.database,
      loopback: target.loopback === true,
    }, null, 2))}\n`);
  } catch (err) {
    console.error(sanitizeText(err?.message || err));
    process.exitCode = 3;
  } finally {
    await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
