import mongoose from "mongoose";
import { GiniClientError } from "./giniClient.js";
import { isGiniFetchMocked } from "./giniClient.js";

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

export function isProductionRuntime() {
  return process.env.NODE_ENV === "production";
}

export function isGiniProductionExecutionFlagEnabled() {
  return process.env.GINI_CAMPAIGN_EXECUTION_ENABLED === "1";
}

export function isIsolatedGiniTestHarness() {
  return process.env.NODE_TEST_CONTEXT != null;
}

export function isIsolatedGiniTestDatabase() {
  const conn = mongoose.connection;
  if (!conn || conn.readyState !== 1) return false;
  const host = String(conn.host || "").toLowerCase();
  const port = Number(conn.port);
  const name = String(conn.name || "");
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!loopback) return false;
  if (!Number.isFinite(port) || port <= 0) return false;
  if (port === 27017 && name === "brownstore") return false;
  return true;
}

export function isIsolatedGiniTestExecutionEnabled() {
  if (isProductionRuntime()) return false;
  return isIsolatedGiniTestHarness() && isGiniFetchMocked() && isIsolatedGiniTestDatabase();
}

export function isGiniRealBulkExecutionEnabled() {
  return isGiniProductionExecutionFlagEnabled();
}

export function isGiniBulkExecutionEnabled() {
  if (isGiniRealBulkExecutionEnabled()) return true;
  return isIsolatedGiniTestExecutionEnabled();
}

export function isGiniChangedCampaignExecutionEnabled() {
  return isGiniBulkExecutionEnabled();
}

export function isLegacyGiniBulkWriteAllowed() {
  return isIsolatedGiniTestExecutionEnabled() && !isGiniRealBulkExecutionEnabled();
}

export function giniBulkExecutionGateStatus() {
  const productionFlagEnabled = isGiniProductionExecutionFlagEnabled();
  const isolatedTestEnabled = isIsolatedGiniTestExecutionEnabled();
  return {
    executionEnabled: isGiniBulkExecutionEnabled(),
    productionFlagEnabled,
    isolatedTestEnabled,
    realBulkExecutionEnabled: isGiniRealBulkExecutionEnabled(),
    legacyBulkWritesAllowed: isLegacyGiniBulkWriteAllowed(),
    productionRuntime: isProductionRuntime(),
    mockedTransport: isGiniFetchMocked(),
    isolatedTestDatabase: isIsolatedGiniTestDatabase(),
    restartRequiredAfterEnvChange: true,
    automaticRestart: false,
    automaticResume: false,
  };
}

export function assertGiniBulkExecutionAllowed() {
  if (!isGiniBulkExecutionEnabled()) {
    fail(
      "Live Gini bulk execution stays disabled until GINI_CAMPAIGN_EXECUTION_ENABLED is explicitly approved. Editing an environment file does not change a running process.",
      403,
      "execution_not_exposed"
    );
  }
}

export function assertLegacyGiniBulkWriteAllowed() {
  assertGiniBulkExecutionAllowed();
  if (!isLegacyGiniBulkWriteAllowed()) {
    fail(
      "Legacy Full Sync and Changed Sync writes stay disabled during the first production pilot.",
      409,
      "legacy_bulk_blocked"
    );
  }
}

export function assertGiniJobWriteAllowed(job = {}) {
  if (String(job.source || "") === "changed_campaign") {
    assertGiniBulkExecutionAllowed();
    return;
  }
  assertLegacyGiniBulkWriteAllowed();
}

export function requiresFrozenPilotScope() {
  return isGiniRealBulkExecutionEnabled();
}
