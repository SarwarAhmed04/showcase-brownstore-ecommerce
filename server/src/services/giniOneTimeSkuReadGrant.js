/**
 * One in-memory read grant for one simple SKU.
 * Nothing is issued at startup. Issuing a grant does not call Gini or write to Mongo.
 * The grant is spent on the first exact match and cannot authorize a second SKU.
 */
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";

export const ONE_TIME_SKU_READ_TTL_MS = 10 * 60 * 1000;

let activeGrant = null;

function normalizeSku(value) {
  const sku = normalizeGiniItemCode(value);
  if (!sku || /[,\s]/.test(sku)) return "";
  return sku;
}

function productId(value) {
  const id = String(value || "").trim();
  return /^[a-f0-9]{24}$/i.test(id) ? id : "";
}

/** Forget any open grant. This does not call Gini. */
export function disarmOneTimeSkuReadGrant() {
  activeGrant = null;
}

/** Disabled until a server-side issuer creates the one open grant. */
export function oneTimeSkuReadGrantStatus(now = Date.now()) {
  if (!activeGrant) return { state: "disabled" };
  if (activeGrant.consumedAt != null) return { state: "consumed", sku: activeGrant.sku };
  if (!(activeGrant.expiresAt > now)) return { state: "expired", sku: activeGrant.sku };
  return {
    state: "open",
    sku: activeGrant.sku,
    productId: activeGrant.productId,
    expiresAt: activeGrant.expiresAt,
  };
}

/**
 * Arm one admin read for one SKU and one Brown Store product.
 * A second SKU is refused while this grant is still open.
 */
export function issueOneTimeSkuReadGrant({ sku, productId: product, operatorId, now = Date.now(), skus, productIds, found, exists, perform, confirmLiveRead } = {}) {
  if (skus !== undefined || productIds !== undefined || found !== undefined || exists !== undefined || perform !== undefined || confirmLiveRead !== undefined) {
    return { ok: false, reason: "grant_incomplete" };
  }
  const normalized = normalizeSku(sku);
  const id = productId(product);
  const operator = String(operatorId || "").trim();
  if (!normalized || !id || !operator) return { ok: false, reason: "grant_incomplete" };
  if (activeGrant && activeGrant.consumedAt == null && activeGrant.expiresAt > now) {
    return { ok: false, reason: "grant_already_open" };
  }
  activeGrant = {
    sku: normalized,
    productId: id,
    operatorId: operator,
    role: "admin",
    issuedAt: now,
    expiresAt: now + ONE_TIME_SKU_READ_TTL_MS,
    consumedAt: null,
  };
  return { ok: true, sku: normalized, productId: id, expiresAt: activeGrant.expiresAt };
}

/**
 * Accept the open grant only for its exact SKU, product, and operator.
 * A mismatch or an expired grant is not spent and does not widen the next request.
 * The matching request is spent before any lookup starts.
 */
export function takeOneTimeSkuReadGrant({ sku, productId: product, operatorId, now = Date.now() } = {}) {
  const grant = activeGrant;
  if (!grant || grant.role !== "admin") return { ok: false, reason: "unauthorized" };
  if (grant.consumedAt != null) return { ok: false, reason: "grant_consumed" };
  if (!(grant.expiresAt > now)) return { ok: false, reason: "grant_expired" };
  if (String(grant.operatorId) !== String(operatorId || "").trim()) return { ok: false, reason: "unauthorized" };
  const requested = normalizeSku(sku);
  const requestedProduct = String(product || "").trim();
  if (!requested || giniSkuKey(grant.sku) !== giniSkuKey(requested) || grant.productId !== requestedProduct) {
    return { ok: false, reason: "grant_sku_mismatch" };
  }
  grant.consumedAt = now;
  return { ok: true };
}
