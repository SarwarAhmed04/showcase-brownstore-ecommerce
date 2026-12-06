#!/usr/bin/env node
/**
 * Read-only breakdown of local GINI price and quantity candidates.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniChangedUpdateCandidateBreakdown.js --confirm-production
 *
 * Reuses the 250-row preflight. It does not call GINI, write MongoDB, or
 * authorize an update. Hash-only and missing-product rows are excluded.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText, writeGateSnapshot } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { PREFLIGHT_BATCH_SIZE, runChangedUpdatePreflight } from "../utils/giniChangedUpdatePreflight.js";
import {
  accumulateCandidateBreakdown,
  candidateBreakdownReport,
  emptyCandidateBreakdown,
} from "../utils/giniChangedUpdateCandidateBreakdown.js";
import { createPreflightReaders } from "./giniChangedUpdatePreflight.js";

export function parseCandidateBreakdownArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

async function main() {
  const parsed = parseCandidateBreakdownArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only candidate breakdown. No GINI request and no update authorization. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    process.stdout.write(`${JSON.stringify({
      readOnly: true,
      writesIssued: 0,
      giniRequests: 0,
      updateAuthorization: false,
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
    const breakdown = emptyCandidateBreakdown();
    const preflight = await runChangedUpdatePreflight({
      ...createPreflightReaders(),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      batchSize: PREFLIGHT_BATCH_SIZE,
      onRow: (row) => accumulateCandidateBreakdown(breakdown, row),
    });
    process.stdout.write(`${sanitizeText(JSON.stringify({
      ...candidateBreakdownReport(breakdown),
      writesIssued: 0,
      giniRequests: 0,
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
