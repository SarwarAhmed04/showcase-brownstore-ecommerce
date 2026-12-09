#!/usr/bin/env node
/**
 * Read-only Phase 3 review. Runs the Phase 2 verifier once and passes that
 * report object into the historical comparison. It does not authorize an update.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniSmallBatchPhase3.js --confirm-production
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { runSmallBatchPhase2 } from "./giniSmallBatchPhase2.js";
import { reviewSmallBatchPhase3 } from "../utils/giniSmallBatchPhase3.js";

export function parseSmallBatchPhase3Args(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = result.error || "execute_refused";
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

export async function runSmallBatchPhase3(argv, runPhase2 = runSmallBatchPhase2) {
  const parsed = parseSmallBatchPhase3Args(argv);
  if (parsed.help) return { help: true, review: null, exitCode: 0, phase2Calls: 0 };
  if (parsed.error || !parsed.confirmProduction) {
    const review = reviewSmallBatchPhase3(null);
    const reason = parsed.error || "confirm_required";
    review.reasonCodes = [reason, ...review.reasonCodes.filter((code) => code !== reason)];
    return { review, exitCode: parsed.error ? 2 : 4, phase2Calls: 0 };
  }
  const outcome = await runPhase2(argv);
  const review = reviewSmallBatchPhase3(outcome?.report ?? null);
  if (outcome?.stderr) {
    const reason = "database_unavailable";
    review.reasonCodes = [reason, ...review.reasonCodes.filter((code) => code !== reason)];
  }
  review.executionReady = false;
  review.batchAuthorized = false;
  review.updateAuthorization = false;
  review.writesIssued = 0;
  review.readOnly = true;
  let exitCode = Number.isInteger(outcome?.exitCode) ? outcome.exitCode : 2;
  if (!review.identitiesStillMatch && exitCode === 0) exitCode = 2;
  return { review, exitCode, phase2Calls: 1 };
}

function writeReview(review, exitCode = 0) {
  process.stdout.write(`${sanitizeText(JSON.stringify(review))}\n`);
  if (exitCode) process.exitCode = exitCode;
}

async function main() {
  const outcome = await runSmallBatchPhase3(process.argv.slice(2));
  if (outcome.help) {
    console.log("Read-only Phase 3 comparison. One Phase 2 verification, then the historical identity check. No update is authorized. Pass --confirm-production.");
    return;
  }
  writeReview(outcome.review, outcome.exitCode);
}

export function phase3InvokedAsCli(argvPath = process.argv[1]) {
  if (!argvPath) return false;
  return path.resolve(argvPath) === fileURLToPath(import.meta.url);
}

if (phase3InvokedAsCli()) main();
