#!/usr/bin/env node
/**
 * Read-only selection of up to three in-stock GINI price-only candidates.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniSmallBatchPhase1.js --confirm-production
 *
 * Pages confirmed sends by 250. Keeps a row only when the restored full hash,
 * historical chain, unique ownership, category mapping, unchanged in-stock
 * quantity, and absence of open work all hold. Completed pilots, GCP511,
 * 1035-BLUE, and WK101AI---WK1100GR are excluded. No GINI request and no
 * MongoDB write.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniProductUpdateJob } from "../models/GiniProductUpdateJob.js";
import { GiniProductUpdateLock } from "../models/GiniProductUpdateLock.js";
import { GiniVariantParentOwner } from "../models/GiniVariantParentOwner.js";
import { Product } from "../models/Product.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { PREFLIGHT_BATCH_SIZE, runChangedUpdatePreflight } from "../utils/giniChangedUpdatePreflight.js";
import {
  CANDIDATE_INCOMPLETE_JOB_STATUSES,
  CANDIDATE_OPEN_AUDIT_STATUSES,
  candidateWriteGatesOff,
} from "../utils/giniCandidateLiveIdentity.js";
import {
  assertOwnerScanComplete,
  createOwnerIndex,
  observeNormalizedOwner,
  parentOwnerIndex,
} from "../utils/giniChangedUpdateOwnershipVerification.js";
import {
  SMALL_BATCH_READ_LIMIT,
  classifySmallBatchCandidate,
  selectSmallBatchPhase1,
  smallBatchClosedReport,
  smallBatchExclusionsReady,
} from "../utils/giniSmallBatchPhase1.js";
import { createPreflightReaders } from "./giniChangedUpdatePreflight.js";

export function parseSmallBatchPhase1Args(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

async function streamOwnerIndex(wantedKeys) {
  const index = createOwnerIndex(wantedKeys, (id) => mongoose.isValidObjectId(id));
  if (!index.wanted.size) {
    index.complete = true;
    return index;
  }
  const cursor = Product.find({ itemCode: { $type: "string", $ne: "" } })
    .select("_id itemCode createdBy")
    .lean()
    .cursor({ batchSize: PREFLIGHT_BATCH_SIZE });
  try {
    for await (const doc of cursor) observeNormalizedOwner(index, doc);
    index.complete = true;
  } finally {
    await cursor.close();
  }
  assertOwnerScanComplete(index);
  return index;
}

async function boundedFind(model, query) {
  const rows = await model.find(query).select("skuKey").limit(SMALL_BATCH_READ_LIMIT).lean();
  if (rows.length >= SMALL_BATCH_READ_LIMIT) {
    const error = new Error("read_limit");
    error.code = "read_limit";
    throw error;
  }
  return rows;
}

async function openWorkKeys(skuKeys) {
  const keys = [...new Set(skuKeys.map((key) => String(key || "")).filter(Boolean))];
  const open = new Set();
  if (!keys.length) return open;
  const [audits, jobs, locks] = await Promise.all([
    boundedFind(GiniProductUpdateAudit, {
      partner: "gini",
      skuKey: { $in: keys },
      status: { $in: [...CANDIDATE_OPEN_AUDIT_STATUSES] },
    }),
    boundedFind(GiniProductUpdateJob, {
      partner: "gini",
      skuKey: { $in: keys },
      status: { $in: [...CANDIDATE_INCOMPLETE_JOB_STATUSES, "auth_failed", "rate_limited", "edge_blocked"] },
    }),
    boundedFind(GiniProductUpdateLock, { skuKey: { $in: keys } }),
  ]);
  for (const row of [...audits, ...jobs, ...locks]) open.add(String(row.skuKey || ""));
  return open;
}

function refusal(reason, exitCode) {
  process.stdout.write(`${JSON.stringify(smallBatchClosedReport(reason, candidateWriteGatesOff()))}\n`);
  process.exitCode = exitCode;
}

async function main() {
  const parsed = parseSmallBatchPhase1Args(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only small-batch candidate selection. No GINI request and no update authorization. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    refusal(parsed.error || "confirm_required", parsed.error ? 2 : 4);
    return;
  }
  if (!smallBatchExclusionsReady() || !candidateWriteGatesOff()) {
    refusal(smallBatchExclusionsReady() ? "write_gates_enabled" : "exclusion_registry_incomplete", 2);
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
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 15000,
      autoIndex: false,
      autoCreate: false,
      maxPoolSize: 1,
      readPreference: "primary",
    });
    const [rules, eligibility, protectedVariantSkuKeys] = await Promise.all([
      Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
      loadEligibilityContext("gini"),
      loadProtectedVariantSkuKeys(),
    ]);
    const retained = [];
    await runChangedUpdatePreflight({
      ...createPreflightReaders(),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      batchSize: PREFLIGHT_BATCH_SIZE,
      classify: classifySmallBatchCandidate,
      onRow: (row) => {
        if (row?.candidate === "local_price" && row.confirmFullHash === true && row.chainOk === true) retained.push(row);
      },
    });
    const open = await openWorkKeys(retained.map((row) => row.skuKey));
    for (const row of retained) row.openWork = open.has(String(row.skuKey || "")) ? 1 : 0;
    const index = await streamOwnerIndex(retained.map((row) => row.skuKey));
    const parentRows = await GiniVariantParentOwner.find({})
      .select("skuKey parentSku productId vendorId status")
      .limit(SMALL_BATCH_READ_LIMIT)
      .lean();
    if (parentRows.length >= SMALL_BATCH_READ_LIMIT) {
      const error = new Error("read_limit");
      error.code = "read_limit";
      throw error;
    }
    const parents = parentOwnerIndex(parentRows);
    const report = selectSmallBatchPhase1(retained, {
      ownersBySku: index.owners,
      parents,
      unreadable: index.unreadable,
      ownerScanComplete: index.complete === true,
      readsComplete: true,
      writeGatesOff: true,
    });
    retained.length = 0;
    process.stdout.write(`${sanitizeText(JSON.stringify(report))}\n`);
  } catch (err) {
    refusal(err?.code || "read_failed", 2);
  } finally {
    await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
