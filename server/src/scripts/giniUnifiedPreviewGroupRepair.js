#!/usr/bin/env node
/**
 * Repair stored Unified Preview lane groups for one completed job.
 *
 * Default is a dry run: it reads MongoDB and writes nothing.
 * It does not call GINI, start a scan, or change actions, SKUs, remote ids,
 * approvals, or products.
 *
 * From the deployed server directory, using the job id printed by the read-only audit:
 *
 *   node src/scripts/giniUnifiedPreviewGroupRepair.js --job-id <24-hex-id>
 *
 * Confirmed READY rows can be repaired without deciding duplicate-SKU ownership.
 * This mode is also a dry run until --execute is added. The full repair remains
 * the default and still refuses unresolved BLOCKED duplicates.
 *
 *   node src/scripts/giniUnifiedPreviewGroupRepair.js --job-id <24-hex-id> --scope confirmed-ready
 *
 * A later execute also needs the production confirmation flags and a backup
 * path outside this repository. Do not add --execute until the dry run prints
 * ok true, wouldChange 25700, and every safety check pass.
 *
 *   node src/scripts/giniUnifiedPreviewGroupRepair.js --job-id <24-hex-id> --backup /root/brownstore-backups/gini-unified-group-repair-<id>.json --confirm-production --allow-verified-production-loopback --execute
 *
 * Rollback is also dry by default:
 *
 *   node src/scripts/giniUnifiedPreviewGroupRepair.js --rollback --job-id <24-hex-id> --backup /root/brownstore-backups/gini-unified-group-repair-<id>.json
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import {
  parseRepairArgs,
  repairUnifiedPreviewGroups,
  rollbackUnifiedPreviewGroups,
} from "../utils/giniUnifiedPreviewGroupRepair.js";

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function scriptIsMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  const left = path.resolve(fileURLToPath(import.meta.url));
  const right = path.resolve(entry);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function main() {
  const parsed = parseRepairArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Dry run by default. Pass --execute only after every safety check passes. --scope confirmed-ready repairs only confirmed READY rows. This command does not call GINI.");
    return;
  }
  if (parsed.error) {
    console.log(JSON.stringify({ ok: false, reason: parsed.error, writesIssued: 0, databaseWrites: false }, null, 2));
    process.exitCode = 2;
    return;
  }
  const dotenv = await import("dotenv");
  dotenv.config({ path: path.join(SERVER_ROOT, ".env") });
  const target = describeMongoTarget(process.env.MONGO_URL || "");
  if (!target.available || target.database !== "brownstore") {
    console.log(JSON.stringify({ ok: false, reason: "database_name", writesIssued: 0, databaseWrites: false }, null, 2));
    process.exitCode = 2;
    return;
  }
  try {
    await mongoose.connect(process.env.MONGO_URL, { serverSelectionTimeoutMS: 15000, autoIndex: false });
    const result = parsed.rollback
      ? await rollbackUnifiedPreviewGroups(mongoose.connection.db, {
        jobId: parsed.jobId,
        backup: parsed.backup,
        execute: parsed.execute,
        confirmProduction: parsed.confirmProduction,
        allowLoopback: parsed.allowLoopback,
        target,
        serverRoot: SERVER_ROOT,
      })
      : await repairUnifiedPreviewGroups(mongoose.connection.db, {
        jobId: parsed.jobId,
        backup: parsed.backup,
        execute: parsed.execute,
        confirmProduction: parsed.confirmProduction,
        allowLoopback: parsed.allowLoopback,
        target,
        serverRoot: SERVER_ROOT,
        productionIdentity: true,
        scope: parsed.scope,
      });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 2;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, reason: sanitizeText(error?.message || error), writesIssued: 0, databaseWrites: false }, null, 2));
    process.exitCode = 2;
  } finally {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  }
}

if (scriptIsMain()) {
  main();
}
