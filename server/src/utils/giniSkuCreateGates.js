const EXISTING_EIGHT_GATES = Object.freeze([
  "GINI_BULK_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_BULK_WRITES",
  "GINI_UPDATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UPDATE_WRITES",
  "GINI_IMAGE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_IMAGE_WRITES",
  "GINI_RESYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_RESYNC_WRITES",
]);

export function giniSkuCreateWritesEnabled(env = process.env) {
  return env.GINI_SKU_CREATE_WRITES_ENABLED === "true" && env.GINI_ALLOW_LIVE_SKU_CREATE === "true";
}

export function giniSyncOneWritesEnabled(env = process.env) {
  return env.GINI_SYNC_ONE_WRITES_ENABLED === "true" && env.GINI_ALLOW_LIVE_SYNC_ONE_WRITES === "true";
}

export function existingGiniWriteGatesEnabled(env = process.env) {
  return EXISTING_EIGHT_GATES.some((name) => env[name] === "true");
}

export const CREATE_GATE_NAMES = Object.freeze([
  "GINI_SKU_CREATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SKU_CREATE",
]);

/** The other 26 write flags. Both price-patch pairs are included. */
export const NON_CREATE_GATE_NAMES = Object.freeze([
  ...EXISTING_EIGHT_GATES,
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
  "GINI_KE20_PRICE_PATCH_ENABLED",
  "GINI_ALLOW_LIVE_KE20_PRICE_PATCH",
  "GINI_EI8888_PRICE_PATCH_ENABLED",
  "GINI_ALLOW_LIVE_EI8888_PRICE_PATCH",
]);

/** Every write flag that must stay off while the frozen CREATE pilot is the only allowed send. */
const CREATE_PILOT_FORBIDDEN_GATES = NON_CREATE_GATE_NAMES;

export function createPilotForeignWritesEnabled(env = process.env) {
  return CREATE_PILOT_FORBIDDEN_GATES.some((name) => env[name] === "true");
}

/** Request-time CREATE pilot booleans. Values and names of other variables are never returned. */
export function giniSkuCreateWriteGateStatus(env = process.env) {
  return {
    createWritesEnabled: giniSkuCreateWritesEnabled(env) === true,
    foreignWriteGatesEnabled: createPilotForeignWritesEnabled(env) === true,
  };
}

export const GINI_SKU_CREATE_GATES_STARTUP = "GINI_SKU_CREATE_GATES_STARTUP";

/** Boot log of the same two booleans. Raw environment values are never included. */
export function formatGiniSkuCreateWriteGateStartupLine(env = process.env) {
  const status = giniSkuCreateWriteGateStatus(env);
  return `${GINI_SKU_CREATE_GATES_STARTUP} ${JSON.stringify({
    createWritesEnabled: status.createWritesEnabled === true,
    foreignWriteGatesEnabled: status.foreignWriteGatesEnabled === true,
  })}`;
}
