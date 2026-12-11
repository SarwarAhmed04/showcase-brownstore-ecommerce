/**
 * One-SKU read-only verification.
 * The live lookup stays off until a server-side grant is released.
 * A client-supplied remote body is not proof. This module does not persist anything.
 * Absence is only the existing lookup result that required a 404 plus a finished search.
 */
import { performGiniRequest } from "./giniConnection.js";
import { findExistingGiniProduct } from "./giniSkuLookup.js";
import { previewIncrementalSimpleSku } from "./giniIncrementalPreview.js";
import { takeOneTimeSkuReadGrant } from "./giniOneTimeSkuReadGrant.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";

export const REMOTE_SKU_VERIFY_RELEASED = false;

const PUBLIC_KEYS = Object.freeze([
  "sku",
  "classification",
  "identityStatus",
  "changedFields",
  "supportedUpdateFields",
  "unresolvedChanges",
  "readinessBlockers",
  "fullySynchronized",
]);

const PRE_BLOCK = new Set([
  "ownership_conflict",
  "duplicate_brownstore_sku",
  "duplicate_parent_sku",
  "variant_sync_not_in_scope",
  "historical_pilot_replay_refused",
  "blocked_pilot_replay_refused",
  "completed_pilot_replay_refused",
]);

const CLIENT_PROOF = Object.freeze([
  "found",
  "exists",
  "remote",
  "lookup",
  "giniProductId",
  "remoteReadAuthorized",
  "authorizeMock",
  "perform",
  "grant",
  "useIssuedGrant",
  "confirmLiveRead",
  "allowMockPerform",
  "expiresAt",
  "issuedAt",
  "consumedAt",
]);

function emptyView(sku, identityStatus, classification = "UNCERTAIN", blockers = [identityStatus]) {
  return {
    sku: String(sku || ""),
    classification,
    identityStatus,
    changedFields: [],
    supportedUpdateFields: [],
    unresolvedChanges: [],
    readinessBlockers: blockers.filter(Boolean),
    fullySynchronized: false,
  };
}

function publicView(preview, identityStatus) {
  const view = {
    sku: String(preview?.sku || ""),
    classification: preview?.classification || "UNCERTAIN",
    identityStatus,
    changedFields: preview?.changedFields || [],
    supportedUpdateFields: preview?.supportedUpdateFields || [],
    unresolvedChanges: preview?.unresolvedFields || [],
    readinessBlockers: preview?.readinessBlockers || [],
    fullySynchronized: preview?.completeSynchronizationConfirmed === true,
  };
  return Object.fromEntries(PUBLIC_KEYS.map((key) => [key, view[key]]));
}

function clientProof(input) {
  if (Array.isArray(input?.skus) || Array.isArray(input?.productIds)) return true;
  return CLIENT_PROOF.some((key) => input?.[key] !== undefined);
}

function oneSku(value) {
  const sku = normalizeGiniItemCode(value);
  if (!sku || /[,\s]/.test(sku)) return "";
  return sku;
}

/** Rejects every method except the documented product lookup GET. */
export function readOnlyGiniPerform(perform) {
  return async function guarded(request) {
    const method = String(request?.method || "").toUpperCase();
    if (method !== "GET" || request?.form != null || request?.body != null) {
      const error = new Error("Only a Gini product lookup GET is authorized.");
      error.code = "write_not_authorized";
      throw error;
    }
    return perform(request);
  };
}

function mockGrantAllowed(deps) {
  return deps?.authorizeMock === true
    && typeof deps.perform === "function"
    && deps.perform !== performGiniRequest;
}

function grantPerformPermitted(deps) {
  if (typeof deps?.perform !== "function" || deps.authorizeMock === true) return false;
  if (deps.perform === performGiniRequest) return deps.confirmLiveRead === true;
  return deps.allowMockPerform === true;
}

function grantIdentity(reason) {
  if (reason === "grant_expired" || reason === "grant_sku_mismatch" || reason === "grant_consumed") return reason;
  return "unauthorized";
}

function interpretLookup(lookup, skuKey) {
  if (!lookup) return { kind: "network_failure" };
  if (lookup.failure === "rate_limited" || Number(lookup.status) === 429) return { kind: "rate_limited" };
  if (lookup.failure === "incomplete" || lookup.failure === "duplicate" || lookup.failure === "auth" || lookup.failure === "edge") {
    return { kind: "incomplete_lookup" };
  }
  if (lookup.error) return { kind: "network_failure" };
  const remoteKey = giniSkuKey(lookup.sku);
  if (lookup.exists === true && lookup.giniProductId && remoteKey === skuKey) {
    return {
      kind: "present",
      found: { exists: true, giniProductId: String(lookup.giniProductId), sku: lookup.sku },
    };
  }
  if (lookup.exists === false && lookup.error !== true) return { kind: "absent", found: { exists: false, sku: lookup.sku || "" } };
  return { kind: "incomplete_lookup" };
}

function identityFor(preview, kind) {
  if (kind === "rate_limited") return "rate_limited";
  if (kind === "network_failure") return "network_failure";
  if (kind === "incomplete_lookup") return "incomplete_lookup";
  if (preview?.identityStatus === "ownership_conflict") return "ownership_conflict";
  const blocked = (preview?.readinessBlockers || []).find((code) => PRE_BLOCK.has(code));
  if (blocked) return blocked;
  if (kind === "absent" || preview?.identityStatus === "verified_absent") return "confirmed_absence";
  if (kind === "present" && preview?.identityStatus === "mismatched") return "mismatch";
  if (kind === "present" && preview?.identityStatus === "missing_confirmed_id") return "missing_confirmed_id";
  if (kind === "present" && preview?.identityStatus === "verified") return "confirmed_match";
  if (preview?.identityStatus === "verified") return "confirmed_match";
  return preview?.identityStatus || "unverified";
}

function previewSource(source, found) {
  return previewIncrementalSimpleSku({
    plan: source?.plan,
    confirmed: source?.confirmed,
    confirmedPayload: source?.confirmedPayload,
    currentPayload: source?.currentPayload,
    openUncertainWrite: source?.openUncertainWrite === true,
    updateInProgress: source?.updateInProgress === true,
    inactive: source?.inactive === true,
    flow: source?.flow,
    duplicateProductIds: source?.duplicateProductIds,
    remoteReadAuthorized: true,
    found,
  });
}

/**
 * Verify one simple SKU. Disabled unless a released server grant or a test mock grant is present.
 * The mock grant cannot be the real Gini client, and this function never writes.
 */
export async function verifyOneSimpleSku(input = {}, deps = {}) {
  const sku = oneSku(input.sku || input.plan?.sku || input.source?.plan?.sku);
  if (input.role !== "admin" || !String(input.operatorId || "").trim() || clientProof(input)) {
    return emptyView(sku, "unauthorized");
  }
  if (deps.useIssuedGrant === true) {
    if (!grantPerformPermitted(deps)) return emptyView(sku, "unauthorized");
    const decision = takeOneTimeSkuReadGrant({
      sku,
      productId: input.productId,
      operatorId: input.operatorId,
      now: Number.isFinite(deps.now) ? deps.now : Date.now(),
    });
    if (!decision.ok) return emptyView(sku, grantIdentity(decision.reason));
  } else {
    const allowed = mockGrantAllowed(deps) || (REMOTE_SKU_VERIFY_RELEASED === true && deps.perform === performGiniRequest && deps.authorizeMock !== true);
    if (!allowed) return emptyView(sku, "unauthorized");
  }
  const source = deps.source || input.source;
  if (!source?.plan || giniSkuKey(source.plan.sku) !== giniSkuKey(sku) || String(source.plan.productId || "") !== String(input.productId || "")) {
    return emptyView(sku, "incomplete_lookup");
  }
  const provisional = previewSource(source, { error: true, state: "uncertain" });
  if ((provisional.readinessBlockers || []).some((code) => PRE_BLOCK.has(code)) || provisional.identityStatus === "ownership_conflict") {
    return publicView(provisional, identityFor(provisional, ""));
  }
  let lookup;
  try {
    lookup = await findExistingGiniProduct(sku, readOnlyGiniPerform(deps.perform));
  } catch {
    return emptyView(sku, "network_failure");
  }
  const interpreted = interpretLookup(lookup, giniSkuKey(sku));
  if (!interpreted.found) return emptyView(sku, interpreted.kind);
  const preview = previewSource(source, interpreted.found);
  const view = publicView(preview, identityFor(preview, interpreted.kind));
  if (interpreted.kind === "present" && view.classification === "NEW") {
    return emptyView(sku, "missing_confirmed_id", "BLOCKED", ["existing_gini_product"]);
  }
  return view;
}

/** HTTP entry. It cannot enable the lookup or accept a remote body as proof. */
export async function verifyIncrementalSkuRequest(input = {}) {
  return verifyOneSimpleSku({
    productId: input.productId,
    sku: input.sku,
    operatorId: input.operatorId,
    role: input.role,
    skus: input.skus,
    productIds: input.productIds,
    found: input.found,
    exists: input.exists,
    remote: input.remote,
    lookup: input.lookup,
    giniProductId: input.giniProductId,
    remoteReadAuthorized: input.remoteReadAuthorized,
    authorizeMock: input.authorizeMock,
    grant: input.grant,
    useIssuedGrant: input.useIssuedGrant,
    confirmLiveRead: input.confirmLiveRead,
    allowMockPerform: input.allowMockPerform,
    expiresAt: input.expiresAt,
    issuedAt: input.issuedAt,
    consumedAt: input.consumedAt,
  });
}

/**
 * Later operator entry for one read. This phase does not call it with the live client.
 * A live call still requires the one open grant, confirmLiveRead, and a locally loaded source.
 * REMOTE_SKU_VERIFY_RELEASED stays false either way.
 */
export async function runOperatorApprovedSkuRead(input = {}, deps = {}) {
  const sku = oneSku(input.sku);
  const perform = deps.perform;
  if (perform === performGiniRequest) {
    if (deps.confirmLiveRead !== true || !deps.source) return emptyView(sku, "unauthorized");
    return verifyOneSimpleSku(input, {
      perform,
      source: deps.source,
      now: deps.now,
      useIssuedGrant: true,
      confirmLiveRead: true,
    });
  }
  if (deps.allowMockPerform !== true || typeof perform !== "function") return emptyView(sku, "unauthorized");
  return verifyOneSimpleSku(input, {
    perform,
    source: deps.source,
    now: deps.now,
    useIssuedGrant: true,
    allowMockPerform: true,
  });
}
