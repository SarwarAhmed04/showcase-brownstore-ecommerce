import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { GiniClientError } from "./giniClient.js";
import { findHeldUnresolvedWriteLock } from "./giniUnresolvedWriteLock.js";

export const GINI_OPERATIONAL_EXCLUSION_POLICY = {
  id: "gini-temporary-operational-exclusions",
  inspectable: true,
  temporary: true,
  reason: "Unresolved operational evidence remains excluded from live campaign execution.",
  skus: [
    {
      sku: "02071459890",
      skuNormalized: normalizeGiniSku("02071459890"),
      reason: "missing_verified_identity_and_snapshot",
      detail: "Local Phase 13 evidence is missing a verified identity and snapshot. This record is excluded and is not repaired here.",
    },
    {
      sku: "11819",
      skuNormalized: normalizeGiniSku("11819"),
      reason: "legacy_uncertain_create",
      detail: "Historical uncertain create evidence dated 2026-12-13 remains excluded. This record is not retried or reconciled here.",
    },
  ],
};

const UNRESOLVED_CREATE_STATUSES = ["uncertain_outcome", "creating", "accepted_or_queued", "creating_parent", "creating_variants"];

export function operationalExclusionForSku(sku) {
  const key = normalizeGiniSku(sku);
  if (!key) return null;
  return GINI_OPERATIONAL_EXCLUSION_POLICY.skus.find((row) => row.skuNormalized === key) || null;
}

export function isOperationallyExcludedSku(sku) {
  return Boolean(operationalExclusionForSku(sku));
}

export function operationalExclusionForAnySku(skus = []) {
  for (const sku of skus || []) {
    const exclusion = operationalExclusionForSku(sku);
    if (exclusion) return exclusion;
  }
  return null;
}

export function isAnyOperationallyExcludedSku(skus = []) {
  return Boolean(operationalExclusionForAnySku(skus));
}

export function assertOperationalCreateAllowed(skus = [], merchantId = "") {
  const exclusion = operationalExclusionForAnySku(skus);
  if (!exclusion) return null;
  throw new GiniClientError(
    `SKU ${exclusion.sku} is excluded from Gini create operations${merchantId ? ` for merchant ${merchantId}` : ""}.`,
    { status: 409, code: "operational_sku_excluded" }
  );
}

export function publicOperationalExclusions() {
  return {
    policyId: GINI_OPERATIONAL_EXCLUSION_POLICY.id,
    inspectable: true,
    temporary: true,
    reason: GINI_OPERATIONAL_EXCLUSION_POLICY.reason,
    products: GINI_OPERATIONAL_EXCLUSION_POLICY.skus.map((row) => ({
      sku: row.sku,
      reason: row.reason,
      detail: row.detail,
    })),
  };
}

let unresolvedCreateCache = null;

async function loadUnresolvedCreateAttempts(merchantId) {
  if (unresolvedCreateCache && unresolvedCreateCache.merchantId === String(merchantId)) {
    return unresolvedCreateCache.attempts;
  }
  return GiniSyncOneAttempt.find({
    merchantId: String(merchantId),
    operation: { $in: ["create_new", "create_variants"] },
    requestStatus: { $in: UNRESOLVED_CREATE_STATUSES },
  })
    .select("sku requestStatus operation brownstoreProductId")
    .lean();
}

export async function primeUnresolvedCreateEvidenceCache(merchantId) {
  const attempts = await GiniSyncOneAttempt.find({
    merchantId: String(merchantId),
    operation: { $in: ["create_new", "create_variants"] },
    requestStatus: { $in: UNRESOLVED_CREATE_STATUSES },
  })
    .select("sku requestStatus operation brownstoreProductId")
    .lean();
  unresolvedCreateCache = { merchantId: String(merchantId), attempts };
  return attempts;
}

export function clearUnresolvedCreateEvidenceCache() {
  unresolvedCreateCache = null;
}

export async function findUnresolvedCreateEvidence(merchantId, sku) {
  const raw = String(sku || "").trim();
  const key = normalizeGiniSku(raw);
  if (!merchantId || !key) return null;
  const lock = await findHeldUnresolvedWriteLock(merchantId, raw);
  if (lock) {
    return {
      blocked: true,
      reason: "unresolved_write_lock",
      requestStatus: lock.originalRequestStatus || "failed",
      sku: lock.sku || raw,
    };
  }
  const attempts = await loadUnresolvedCreateAttempts(merchantId);
  const attempt = attempts.find((row) => normalizeGiniSku(row.sku) === key);
  if (attempt) {
    return {
      blocked: true,
      reason: "uncertain_create_requires_reconciliation",
      requestStatus: attempt.requestStatus,
      sku: attempt.sku,
    };
  }
  return null;
}
