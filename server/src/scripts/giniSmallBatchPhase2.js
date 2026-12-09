#!/usr/bin/env node
/**
 * GET-only live verification for the three Phase 1 small-batch products.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniSmallBatchPhase2.js --confirm-production
 *
 * Re-runs the read-only Phase 1 selection, pins those three identities, and
 * revalidates ownership, confirmation, full hash, price, quantity, and category
 * mapping before any network call. Each pinned product gets at most one direct
 * product GET. Three GETs is the maximum, and a failed GET is not retried.
 * No preview, sync, MongoDB write, or update authorization.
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
  smallBatchExclusionsReady,
} from "../utils/giniSmallBatchPhase1.js";
import {
  SMALL_BATCH_PHASE2_TARGETS,
  assessSmallBatchPhase2Local,
  pinSmallBatchPhase2,
  smallBatchPhase2Report,
  smallBatchPhase2TargetsReady,
  verifySmallBatchPhase2Live,
} from "../utils/giniSmallBatchPhase2.js";
import { createPreflightReaders } from "./giniChangedUpdatePreflight.js";
import { createGetOnlyPerform } from "./giniSingleSkuVerification.js";
import { readSampleProduct } from "../utils/giniChangedUpdateLiveSample.js";
import { giniSkuKey } from "../utils/giniSyncOnePlan.js";

const ALLOWED_SKUS = new Set(SMALL_BATCH_PHASE2_TARGETS.map((target) => giniSkuKey(target.sku)));

export function parseSmallBatchPhase2Args(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = result.error || "execute_refused";
    else if (arg.startsWith("--sku=") && !ALLOWED_SKUS.has(giniSkuKey(arg.slice("--sku=".length)))) result.error = result.error || "sku_not_allowed";
    else if (arg.startsWith("--sku=")) continue;
    else if (arg.startsWith("--product-id=") || arg.startsWith("--gini-product-id=")) result.error = result.error || "identity_override_refused";
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

function writeReport(report, exitCode = 0) {
  process.stdout.write(`${sanitizeText(JSON.stringify(report))}\n`);
  if (exitCode) process.exitCode = exitCode;
}

function refusal(reason, sku = "") {
  return smallBatchPhase2Report({
    reason,
    sku,
    writeGatesOff: candidateWriteGatesOff(),
  });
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

async function loadPhase1(rules, eligibility, protectedVariantSkuKeys) {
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
  const report = selectSmallBatchPhase1(retained, {
    ownersBySku: index.owners,
    parents: parentOwnerIndex(parentRows),
    unreadable: index.unreadable,
    ownerScanComplete: index.complete === true,
    readsComplete: true,
    writeGatesOff: true,
  });
  return {
    report,
    rows: retained,
    ownersBySku: index.owners,
    parents: parentOwnerIndex(parentRows),
    unreadable: index.unreadable,
    ownerScanComplete: index.complete === true,
  };
}

export async function runSmallBatchPhase2(argv = process.argv.slice(2)) {
  const parsed = parseSmallBatchPhase2Args(argv);
  if (parsed.help) return { help: true, report: null, exitCode: 0 };
  if (parsed.error || !parsed.confirmProduction) {
    return { report: refusal(parsed.error || "confirm_required"), exitCode: parsed.error ? 2 : 4 };
  }
  if (!smallBatchPhase2TargetsReady() || !smallBatchExclusionsReady() || !candidateWriteGatesOff()) {
    const reason = !smallBatchPhase2TargetsReady() || !smallBatchExclusionsReady()
      ? "target_registry_incomplete"
      : "write_gates_enabled";
    return { report: refusal(reason), exitCode: 2 };
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  dotenv.config({ path: path.join(root, ".env") });
  if (!candidateWriteGatesOff()) {
    return { report: refusal("write_gates_enabled"), exitCode: 2 };
  }
  const uri = process.env.MONGO_URL || process.env.MONGODB_URI || "";
  const database = describeMongoTarget(uri);
  if (!uri || !database.available || database.database !== "brownstore") {
    return {
      report: null,
      exitCode: 2,
      stderr: "MONGO_URL is missing or is not the brownstore database. No database was opened.",
    };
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
    const loaded = await loadPhase1(rules, eligibility, protectedVariantSkuKeys);
    const pinned = pinSmallBatchPhase2(loaded.report);
    const local = assessSmallBatchPhase2Local(pinned, loaded.rows, {
      ownersBySku: loaded.ownersBySku,
      parents: loaded.parents,
      unreadable: loaded.unreadable,
      ownerScanComplete: loaded.ownerScanComplete === true,
      readsComplete: true,
      writeGatesOff: candidateWriteGatesOff() === true,
    });
    loaded.rows.length = 0;
    if (!local.ok || !candidateWriteGatesOff()) {
      return { report: refusal(local.ok ? "write_gates_enabled" : local.reason, local.sku), exitCode: 2 };
    }
    const { getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      return { report: refusal("connection_required"), exitCode: 2 };
    }
    const seen = new Map();
    const report = await verifySmallBatchPhase2Live(local, (target) => {
      let guarded = seen.get(target.sku);
      if (!guarded) {
        guarded = createGetOnlyPerform(async (request) => performGiniRequest(request), target.sku);
        seen.set(target.sku, guarded);
      }
      return readSampleProduct(target.sku, guarded);
    });
    return { report, exitCode: report.verified ? 0 : 2 };
  } catch (err) {
    return { report: refusal(err?.code || "read_failed"), exitCode: 2 };
  } finally {
    await mongoose.disconnect();
  }
}

async function main() {
  const outcome = await runSmallBatchPhase2(process.argv.slice(2));
  if (outcome.help) {
    console.log("GET-only live verification for KLF03PGEU, KLF03CHMEU, and HMF01RDEU. At most three direct product GETs. No update is authorized. Pass --confirm-production.");
    return;
  }
  if (outcome.stderr) {
    console.error(outcome.stderr);
    process.exitCode = outcome.exitCode;
    return;
  }
  writeReport(outcome.report, outcome.exitCode);
}

export function phase2InvokedAsCli(argvPath = process.argv[1]) {
  if (!argvPath) return false;
  return path.resolve(argvPath) === fileURLToPath(import.meta.url);
}

if (phase2InvokedAsCli()) main();
