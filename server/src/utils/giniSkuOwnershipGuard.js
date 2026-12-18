/**
 * Ownership check for every Gini sync path.
 * Activation is off unless a caller passes ownershipGuard: true.
 * The module constant stays false, so production sends keep their current behavior.
 * An active guard never authorizes a send.
 */
import { resolveGiniSkuOwnership } from "./giniSkuOwnership.js";

export const SKU_OWNERSHIP_GUARD_ENABLED = false;

export const SKU_OWNERSHIP_PATHS = Object.freeze([
  "create",
  "price",
  "stock",
  "image",
  "resync",
  "bulk",
  "sync_one",
  "variant",
]);

const CLOSED = Object.freeze({
  requests: 0,
  sentToGini: 0,
  authorizesSend: false,
  authorizesWrite: false,
  authorizesRetry: false,
  syncEligible: false,
  automaticRetry: false,
  persisted: false,
  saveEnabled: false,
});

export function prepareGiniPathOwnership(path, args = {}) {
  const active = args?.ownershipGuard === true || SKU_OWNERSHIP_GUARD_ENABLED === true;
  if (!active) {
    return { active: false, handled: false, blocksOutbound: false, ...CLOSED };
  }
  if (!SKU_OWNERSHIP_PATHS.includes(path)) {
    return {
      ...CLOSED,
      active: true,
      handled: true,
      blocksOutbound: true,
      passesOwnership: false,
      ok: false,
      path: String(path || ""),
      code: "ownership_path_rejected",
    };
  }
  const decision = resolveGiniSkuOwnership({
    merchantId: args.merchantId,
    sku: args.sku || args.itemCode,
    products: args.products,
    ownership: args.ownership || null,
    productId: args.productId,
    remoteByProductId: args.remoteByProductId || null,
  });
  let passesOwnership = decision.passesOwnership === true;
  let code = decision.code;
  if (args.variantParentProtected === true && path !== "variant") {
    passesOwnership = false;
    code = "variant_parent_protected";
  }
  return {
    ...CLOSED,
    active: true,
    handled: true,
    blocksOutbound: passesOwnership !== true,
    passesOwnership,
    ok: false,
    path,
    code,
    merchantId: decision.merchantId,
    skuKey: decision.skuKey,
    ownerProductId: decision.ownerProductId,
    ownerVendorId: decision.ownerVendorId,
    version: decision.version,
    candidateFingerprint: decision.candidateFingerprint,
  };
}
