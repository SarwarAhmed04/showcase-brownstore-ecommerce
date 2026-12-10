#!/usr/bin/env node
/**
 * Manually invoked read-only MongoDB topology preflight.
 *
 * This file is not loaded by server startup, a route, a worker, or a scheduler.
 * Both flags are required before any environment variable or database driver is loaded.
 *
 *   node src/scripts/giniSmallBatchPhase14.js --operator-approved --production-read-only
 *
 * mongodb 6.20 is configured with every log component off. Those client options
 * take precedence over MONGODB_LOG_* environment variables. Command monitoring
 * is disabled and command listeners are removed before inspection.
 *
 * The selected database is the validated application name brownstore. The driver
 * database handle is opened only with that explicit name. A missing, implicit
 * "test", invalid, or conflicting database name refuses the connection.
 *
 * Inspection reads are hello, replSetGetStatus, getDefaultRWConcern, serverStatus,
 * connectionStatus, listCollections, and listIndexes. client.close() can send
 * endSessions to retire pooled sessions. That is session housekeeping, not a
 * collection write. writesIssued stays 0. Ending pooled sessions is a server
 * session state change, so this preflight is not an absolute zero-state-change
 * inspection. The report is sanitized JSON. It does not authorize a batch, a
 * grant, or a write. Do not pass a database target on the command line.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluatePhase14,
  inspectTopology,
  parsePhase14Args,
  closePhase14Client,
  phase14ClientOptions,
  phase14ConnectionPermitted,
  phase14FailureCode,
  phase14InspectionDatabase,
  phase14Report,
  preparePhase14Run,
  silencePhase14CommandMonitoring,
  withPhase14Cleanup,
} from "../utils/giniSmallBatchPhase14.js";

function scriptIsMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  const left = path.resolve(fileURLToPath(import.meta.url));
  const right = path.resolve(entry);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function emit(report, exitCode) {
  const safe = phase14Report(report);
  process.stdout.write(`${JSON.stringify(safe)}\n`);
  if (exitCode) process.exitCode = exitCode;
}

function exitCodeFor(report) {
  if (report.reason) return 2;
  if (report.checks.some((item) => item.status === "FAIL")) return 1;
  if (report.checks.some((item) => item.status === "UNKNOWN")) return 2;
  return 0;
}

function refused(reason) {
  return phase14Report({
    reason,
    connectionAttempts: 0,
    blockers: [reason, "batch_execution_disabled", "per_sku_grants_denied"],
  });
}

export async function main() {
  const decision = phase14ConnectionPermitted(parsePhase14Args(process.argv.slice(2)));
  if (!decision.readEnvironment) {
    emit(refused(decision.reason), 2);
    return;
  }
  const dotenv = await import("dotenv");
  dotenv.config();
  const prepared = preparePhase14Run(process.argv.slice(2), process.env);
  if (!prepared.connect) {
    emit(refused(prepared.reason), 2);
    return;
  }
  const options = phase14ClientOptions(prepared.databaseName);
  if (!options) {
    emit(refused("database_namespace_rejected"), 2);
    return;
  }
  const { MongoClient } = await import("mongodb");
  const uri = String(process.env.MONGO_URL || process.env.MONGODB_URI || "");
  let client = null;
  let attempts = 0;
  try {
    client = new MongoClient(uri, options);
    if (!silencePhase14CommandMonitoring(client) || client.mongoLogger || client.monitorCommands === true) {
      await closePhase14Client(client);
      emit(phase14Report({
        reason: "inspection_failed",
        connectionAttempts: 0,
        blockers: ["inspection_failed", "batch_execution_disabled", "per_sku_grants_denied"],
      }), 1);
      return;
    }
    const report = await withPhase14Cleanup(client, async () => {
      attempts = 1;
      await client.connect();
      if (client.options?.retryWrites !== false) {
        return evaluatePhase14({ clientRetryWrites: true }, null, {
          connectionAttempts: attempts,
          reason: "retry_writes_rejected",
        });
      }
      if (client.options?.dbName !== prepared.databaseName) {
        return phase14Report({
          reason: "database_namespace_rejected",
          connectionAttempts: attempts,
          blockers: ["database_namespace_rejected", "batch_execution_disabled", "per_sku_grants_denied"],
        });
      }
      const database = phase14InspectionDatabase(client, prepared.databaseName);
      if (!database) {
        return phase14Report({
          reason: "database_namespace_rejected",
          connectionAttempts: attempts,
          blockers: ["database_namespace_rejected", "batch_execution_disabled", "per_sku_grants_denied"],
        });
      }
      const observation = await inspectTopology({
        admin: database.admin(),
        database,
        clientRetryWrites: false,
      });
      return evaluatePhase14(observation, null, { connectionAttempts: attempts });
    });
    emit(report, exitCodeFor(report));
  } catch (error) {
    const reason = phase14FailureCode(error);
    emit(phase14Report({
      reason,
      connectionAttempts: attempts,
      blockers: [reason, "batch_execution_disabled", "per_sku_grants_denied"],
    }), 1);
  } finally {
    client = null;
  }
}

if (scriptIsMain()) {
  main().catch(() => {
    emit(phase14Report({
      reason: "inspection_failed",
      connectionAttempts: 0,
      blockers: ["inspection_failed", "batch_execution_disabled", "per_sku_grants_denied"],
    }), 1);
  });
}
