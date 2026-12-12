/**
 * Effective write-gate booleans from the running process.
 * Values are never returned. A gate counts only when it is exactly "true".
 */

const UPDATE_WRITES = "GINI_UPDATE_WRITES_ENABLED";
const ALLOW_LIVE_UPDATE_WRITES = "GINI_ALLOW_LIVE_UPDATE_WRITES";

export const OTHER_WRITE_GATES = Object.freeze([
  "GINI_BULK_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_BULK_WRITES",
  "GINI_IMAGE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_IMAGE_WRITES",
  "GINI_RESYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_RESYNC_WRITES",
  "GINI_SKU_CREATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SKU_CREATE",
  "GINI_SYNC_ONE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SYNC_ONE_WRITES",
  "GINI_UNIFIED_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UNIFIED_SYNC",
  "GINI_VARIANT_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_SYNC",
  "GINI_VARIANT_STOCK_PATCH_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_STOCK_PATCH",
  "GINI_VARIANT_TEST_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_TEST",
  "GINI_VARIANT_OWNERSHIP_SAVE_ENABLED",
  "GINI_ALLOW_OWNERSHIP_SAVE",
  "ELRYAN_PRODUCT_WRITES_ENABLED",
  "ELRYAN_ALLOW_LIVE_PRODUCT_WRITES",
]);

export function isLoopbackAddress(address) {
  const value = String(address || "").trim().toLowerCase();
  return value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1";
}

function enabled(env, name) {
  return env[name] === "true";
}

export function giniWriteGateStatus(env = process.env) {
  return {
    updateWritesEnabled: enabled(env, UPDATE_WRITES),
    allowLiveUpdateWrites: enabled(env, ALLOW_LIVE_UPDATE_WRITES),
    otherWriteGateEnabled: OTHER_WRITE_GATES.some((name) => enabled(env, name)),
  };
}

export const GINI_WRITE_GATES_STARTUP = "GINI_WRITE_GATES_STARTUP";

export function formatGiniWriteGateStartupLine(env = process.env) {
  const status = giniWriteGateStatus(env);
  return `${GINI_WRITE_GATES_STARTUP} ${JSON.stringify({
    updateWritesEnabled: status.updateWritesEnabled === true,
    allowLiveUpdateWrites: status.allowLiveUpdateWrites === true,
    otherWriteGateEnabled: status.otherWriteGateEnabled === true,
  })}`;
}
