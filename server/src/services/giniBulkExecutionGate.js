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

export function isGiniCreatePilotFlagEnabled() {
  return process.env.GINI_CAMPAIGN_CREATE_PILOT_ENABLED === "1";
}

export function isGiniCatalogCanaryFlagEnabled() {
  return process.env.GINI_CAMPAIGN_CATALOG_CANARY_ENABLED === "1";
}

export function isGiniCatalogExecutionFlagEnabled() {
  return process.env.GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED === "1";
}

export function isGiniBaselineAdoptionFlagEnabled() {
  return process.env.GINI_BASELINE_ADOPTION_ENABLED === "1";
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

export function isGiniCreatePilotAuthorized() {
  if (isProductionRuntime()) {
    return isGiniRealBulkExecutionEnabled() && isGiniCreatePilotFlagEnabled();
  }
  if (isIsolatedGiniTestExecutionEnabled()) return true;
  return isGiniRealBulkExecutionEnabled() && isGiniCreatePilotFlagEnabled();
}

export function isGiniCatalogCanaryAuthorized() {
  if (isProductionRuntime()) {
    return isGiniRealBulkExecutionEnabled() && isGiniCatalogCanaryFlagEnabled();
  }
  if (isIsolatedGiniTestExecutionEnabled()) return true;
  return isGiniRealBulkExecutionEnabled() && isGiniCatalogCanaryFlagEnabled();
}

export function isGiniCatalogExecutionAuthorized() {
  if (isProductionRuntime()) {
    return isGiniRealBulkExecutionEnabled() && isGiniCatalogExecutionFlagEnabled();
  }
  if (isIsolatedGiniTestExecutionEnabled()) return true;
  return isGiniRealBulkExecutionEnabled() && isGiniCatalogExecutionFlagEnabled();
}

export function isGiniBaselineAdoptionAuthorized() {
  if (isProductionRuntime()) {
    return isGiniBaselineAdoptionFlagEnabled();
  }
  if (isIsolatedGiniTestExecutionEnabled()) return true;
  return isGiniBaselineAdoptionFlagEnabled();
}

export function assertGiniCreatePilotAllowed() {
  if (!isGiniCreatePilotAuthorized()) {
    fail(
      "The single-product create pilot stays disabled until GINI_CAMPAIGN_CREATE_PILOT_ENABLED is explicitly approved. Editing an environment file does not change a running process.",
      403,
      "create_pilot_not_authorized"
    );
  }
}

export function assertGiniCatalogCanaryAllowed() {
  if (!isGiniCatalogCanaryAuthorized()) {
    fail(
      "The mixed catalog canary stays disabled until GINI_CAMPAIGN_CATALOG_CANARY_ENABLED is explicitly approved. Pilot authorization cannot unlock catalog execution.",
      403,
      "catalog_canary_not_authorized"
    );
  }
}

export function assertGiniCatalogExecutionAllowed() {
  if (!isGiniCatalogExecutionAuthorized()) {
    fail(
      "Unrestricted catalog execution stays disabled until GINI_CAMPAIGN_CATALOG_EXECUTION_ENABLED is explicitly approved. Pilot or canary authorization cannot unlock bulk catalog mode.",
      403,
      "catalog_execution_not_authorized"
    );
  }
}

export function assertGiniBaselineAdoptionAllowed() {
  if (!isGiniBaselineAdoptionAuthorized()) {
    fail(
      "Local baseline adoption persistence stays disabled until GINI_BASELINE_ADOPTION_ENABLED is explicitly approved. Catalog, canary, or campaign execution flags cannot unlock adoption.",
      403,
      "baseline_adoption_not_authorized"
    );
  }
}

export function assertGiniCampaignScopeExecutionAllowed(scope = {}) {
  assertGiniBulkExecutionAllowed();
  if (scope?.mode === "create_pilot") assertGiniCreatePilotAllowed();
  if (scope?.mode === "catalog_canary") assertGiniCatalogCanaryAllowed();
  if (scope?.mode === "catalog") assertGiniCatalogExecutionAllowed();
}

export function giniBulkExecutionGateStatus() {
  const productionFlagEnabled = isGiniProductionExecutionFlagEnabled();
  const isolatedTestEnabled = isIsolatedGiniTestExecutionEnabled();
  const createPilotFlagEnabled = isGiniCreatePilotFlagEnabled();
  return {
    executionEnabled: isGiniBulkExecutionEnabled(),
    productionFlagEnabled,
    createPilotFlagEnabled,
    createPilotAuthorized: isGiniCreatePilotAuthorized(),
    catalogCanaryFlagEnabled: isGiniCatalogCanaryFlagEnabled(),
    catalogCanaryAuthorized: isGiniCatalogCanaryAuthorized(),
    catalogExecutionFlagEnabled: isGiniCatalogExecutionFlagEnabled(),
    catalogExecutionAuthorized: isGiniCatalogExecutionAuthorized(),
    baselineAdoptionFlagEnabled: isGiniBaselineAdoptionFlagEnabled(),
    baselineAdoptionAuthorized: isGiniBaselineAdoptionAuthorized(),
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
  return false;
}
