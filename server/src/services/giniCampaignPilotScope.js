import crypto from "node:crypto";
import { Product } from "../models/Product.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniFullSyncPreviewResult } from "../models/GiniFullSyncPreviewResult.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { GiniClientError, giniListProducts } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { isFreshAdoptedBaseline, latestAdoptedBaseline } from "./giniBaselineAdoption.js";
import {
  findUnresolvedCreateEvidence,
  isOperationallyExcludedSku,
  operationalExclusionForSku,
} from "./giniOperationalExclusions.js";
import { requiresFrozenPilotScope } from "./giniBulkExecutionGate.js";
import { effectiveParentSku } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { withGiniReadRetry } from "../utils/giniRetry.js";

export const PILOT_MAX_PARENT_PRODUCTS = 5;
export const CREATE_PILOT_MAX_PARENT_PRODUCTS = 1;
export const PILOT_ALLOWED_ACTIONS = ["READY_TO_UPDATE_SIMPLE"];
export const CREATE_PILOT_ALLOWED_ACTIONS = ["READY_TO_CREATE_SIMPLE"];
export const PILOT_PREVIEW_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function listedStrings(values = []) {
  return (values || []).map((value) => String(value || "").trim()).filter(Boolean);
}

export function wantsCreatePilotScope(input = {}) {
  return input.mode === "create_pilot" || input.createPilot === true;
}

export function wantsPilotScope(input = {}) {
  if (wantsCreatePilotScope(input)) return false;
  return (
    input.mode === "pilot" ||
    Array.isArray(input.productIds) ||
    Array.isArray(input.skus) ||
    input.pilot === true
  );
}

export function catalogApprovalScope(previewJobId) {
  return {
    mode: "catalog",
    previewJobId: String(previewJobId),
    eligibleActions: [
      "READY_TO_CREATE_SIMPLE",
      "READY_TO_UPDATE_SIMPLE",
      "READY_TO_CREATE_COLOR_VARIANTS",
      "READY_TO_UPDATE_COLOR_VARIANTS",
      "READY_TO_CREATE_SIZE_VARIANTS",
      "READY_TO_UPDATE_SIZE_VARIANTS",
      "READY_TO_CREATE_COLOR_SIZE_VARIANTS",
      "READY_TO_UPDATE_COLOR_SIZE_VARIANTS",
    ],
    excludeBlocked: true,
    excludeUnsupported: true,
    excludeStale: true,
    excludeUnchanged: true,
    excludeVerifiedForPreview: true,
    zeroStockEligible: true,
    visibilityPolicy: "Existing Hidden products remain Hidden. Existing Visible products remain Visible. New products are created Hidden.",
    unrestrictedLiveExecution: false,
  };
}

export function pilotPairsFromScope(scope = {}) {
  if (Array.isArray(scope.pairs) && scope.pairs.length) {
    return scope.pairs.map((pair) => ({
      productId: String(pair.productId || pair.brownstoreProductId || ""),
      sku: String(pair.sku || ""),
      skuNormalized: normalizeGiniSku(pair.skuNormalized || pair.sku),
    }));
  }
  const productIds = listedStrings(scope.productIds);
  const skus = listedStrings(scope.skus);
  return productIds.map((productId, index) => ({
    productId,
    sku: String(skus[index] || ""),
    skuNormalized: normalizeGiniSku(scope.skuNormalized?.[index] || skus[index] || ""),
  }));
}

export function buildPilotApprovalScope(input = {}, previewJobId = "") {
  const productIds = listedStrings(input.productIds);
  const skus = listedStrings(input.skus);
  if (!productIds.length || !skus.length) {
    fail("The first production pilot requires explicit administrator-approved product IDs and SKUs.", 400, "pilot_scope_required");
  }
  if (productIds.length > PILOT_MAX_PARENT_PRODUCTS || skus.length > PILOT_MAX_PARENT_PRODUCTS) {
    fail("The first production pilot cannot exceed 5 parent products.", 409, "pilot_scope_limit");
  }
  if (productIds.length !== skus.length) {
    fail("Each approved pilot product ID must have a matching approved SKU.", 400, "pilot_scope_mismatch");
  }
  if (new Set(productIds).size !== productIds.length) {
    fail("The frozen pilot cannot contain duplicate product IDs.", 409, "pilot_duplicate_product");
  }
  const skuNormalized = skus.map((sku) => normalizeGiniSku(sku));
  if (skuNormalized.some((sku) => !sku) || new Set(skuNormalized).size !== skuNormalized.length) {
    fail("The frozen pilot cannot contain duplicate normalized outbound SKUs.", 409, "pilot_duplicate_sku");
  }
  for (const sku of skus) {
    const exclusion = operationalExclusionForSku(sku);
    if (exclusion) {
      fail(`SKU ${exclusion.sku} is excluded from live campaign execution.`, 409, "operational_sku_excluded");
    }
  }
  const pairs = productIds.map((productId, index) => ({
    productId,
    sku: skus[index],
    skuNormalized: skuNormalized[index],
  }));
  const scope = {
    mode: "pilot",
    previewJobId: String(previewJobId),
    productIds,
    skus,
    skuNormalized,
    pairs,
    maxParentProducts: PILOT_MAX_PARENT_PRODUCTS,
    allowedActions: [...PILOT_ALLOWED_ACTIONS],
    requireVerifiedIdentity: true,
    requireVerifiedSnapshot: true,
    allowIdentityOnlyWithAdoptionEvidence: true,
    simpleUpdatesOnly: true,
    excludeBlocked: true,
    excludeUnsupported: true,
    excludeStale: true,
    excludeUnchanged: true,
    excludeVerifiedForPreview: true,
    zeroStockEligible: false,
    visibilityPolicy: "Existing Hidden products remain Hidden. Existing Visible products remain Visible. New products are created Hidden.",
    unrestrictedLiveExecution: false,
  };
  scope.scopeFingerprint = pilotScopeFingerprint(scope);
  return scope;
}

export function pilotScopeFingerprint(scope = {}) {
  const pairs = pilotPairsFromScope(scope)
    .map((pair) => ({
      productId: String(pair.productId || ""),
      skuNormalized: normalizeGiniSku(pair.skuNormalized || pair.sku),
    }))
    .sort((left, right) => left.productId.localeCompare(right.productId) || left.skuNormalized.localeCompare(right.skuNormalized));
  const payload = {
    mode: scope.mode || "",
    pairs,
    maxParentProducts: Number(scope.maxParentProducts || 0),
    allowedActions: [...(scope.allowedActions || [])].sort(),
    requireVerifiedIdentity: scope.requireVerifiedIdentity === true,
    requireVerifiedSnapshot: scope.requireVerifiedSnapshot === true,
    allowIdentityOnlyWithAdoptionEvidence: scope.allowIdentityOnlyWithAdoptionEvidence === true,
  };
  if (scope.mode === "create_pilot") {
    payload.requireRemoteSkuAbsence = scope.requireRemoteSkuAbsence === true;
    payload.simpleCreatesOnly = scope.simpleCreatesOnly === true;
  }
  return fingerprintOf(payload);
}

export function buildCreatePilotApprovalScope(input = {}, previewJobId = "") {
  if (input.acknowledgeCreatePilot !== true) {
    fail("Explicit administrator authorization is required for the single-product create pilot.", 400, "create_pilot_authorization_required");
  }
  const productIds = listedStrings(input.productIds);
  const skus = listedStrings(input.skus);
  if (productIds.length !== 1 || skus.length !== 1) {
    fail("The create pilot requires exactly one approved BrownStore product ID and SKU.", 400, "create_pilot_scope_required");
  }
  const skuNormalized = normalizeGiniSku(skus[0]);
  if (!skuNormalized) {
    fail("The create pilot requires exactly one approved BrownStore product ID and SKU.", 400, "create_pilot_scope_required");
  }
  const exclusion = operationalExclusionForSku(skus[0]);
  if (exclusion) {
    fail(`SKU ${exclusion.sku} is excluded from live campaign execution.`, 409, "operational_sku_excluded");
  }
  const pairs = [{ productId: productIds[0], sku: skus[0], skuNormalized }];
  const scope = {
    mode: "create_pilot",
    previewJobId: String(previewJobId),
    productIds,
    skus,
    skuNormalized: [skuNormalized],
    pairs,
    maxParentProducts: CREATE_PILOT_MAX_PARENT_PRODUCTS,
    allowedActions: [...CREATE_PILOT_ALLOWED_ACTIONS],
    requireVerifiedIdentity: false,
    requireVerifiedSnapshot: false,
    requireRemoteSkuAbsence: true,
    allowIdentityOnlyWithAdoptionEvidence: false,
    simpleUpdatesOnly: false,
    simpleCreatesOnly: true,
    excludeBlocked: true,
    excludeUnsupported: true,
    excludeStale: true,
    excludeUnchanged: true,
    excludeVerifiedForPreview: true,
    zeroStockEligible: true,
    visibilityPolicy: "New products are created Hidden. Existing product visibility is never changed.",
    unrestrictedLiveExecution: false,
  };
  scope.scopeFingerprint = pilotScopeFingerprint(scope);
  return scope;
}

export function resolvePrepareScope(input = {}, previewJobId = "") {
  if (wantsCreatePilotScope(input)) {
    return buildCreatePilotApprovalScope(input, previewJobId);
  }
  if (wantsPilotScope(input) || requiresFrozenPilotScope()) {
    return buildPilotApprovalScope(input, previewJobId);
  }
  return catalogApprovalScope(previewJobId);
}

export function isPilotScope(scope = {}) {
  return scope?.mode === "pilot";
}

export function isCreatePilotScope(scope = {}) {
  return scope?.mode === "create_pilot";
}

export function isFrozenPilotScope(scope = {}) {
  return isPilotScope(scope) || isCreatePilotScope(scope);
}

export function assertPilotScopePairsConsistent(scope = {}) {
  const pairs = pilotPairsFromScope(scope);
  const productIds = listedStrings(scope.productIds);
  const skuNormalized = (scope.skuNormalized || scope.skus || []).map((sku) => normalizeGiniSku(sku)).filter(Boolean);
  if (pairs.length !== productIds.length || pairs.length !== skuNormalized.length) {
    fail("The frozen pilot scope changed after preparation.", 409, "pilot_scope_changed");
  }
  for (let index = 0; index < pairs.length; index += 1) {
    if (pairs[index].productId !== productIds[index] || pairs[index].skuNormalized !== skuNormalized[index]) {
      fail("The frozen pilot scope changed after preparation.", 409, "pilot_scope_changed");
    }
  }
  return pairs;
}

export function assertPreviewFreshForPilot(preview) {
  if (!preview || preview.stale === true) {
    fail("This Changed Preview is stale. Run a fresh Changed Preview before campaign preparation.", 409, "stale_preview");
  }
  const finished = preview.finishedAt || preview.updatedAt || preview.createdAt;
  const age = finished ? Date.now() - new Date(finished).getTime() : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(age) || age > PILOT_PREVIEW_MAX_AGE_MS) {
    fail("The Changed Preview is older than the first-pilot freshness window. Run a fresh Changed Preview.", 409, "stale_preview");
  }
}

export async function snapshotsForPage(merchantId, productIds) {
  if (!productIds.length) return new Map();
  const rows = await GiniSyncSnapshot.find({
    merchantId,
    brownstoreProductId: { $in: productIds },
  })
    .select("brownstoreProductId giniProductId status proposedPrice proposedStock verifiedAt")
    .lean();
  return new Map(rows.map((row) => [String(row.brownstoreProductId), row]));
}

function snapshotPilotBlocker(snapshot, identity) {
  if (!snapshot) return "";
  if (snapshot.status !== "verified") return "uncertain_snapshot";
  if (snapshot.giniProductId && identity?.giniProductId && String(snapshot.giniProductId) !== String(identity.giniProductId)) {
    return "snapshot_identity_mismatch";
  }
  return "";
}

export function identityOnlyAdoptionAllowed(adoption, identity, pair = {}) {
  if (!adoption || adoption.result !== "identity_only") {
    return { ok: false, reason: "missing_adoption_evidence" };
  }
  return isFreshAdoptedBaseline(adoption, {
    merchantId: identity?.merchantId,
    productId: pair.productId || identity?.brownstoreProductId,
    sku: pair.sku || identity?.sku,
    giniProductId: identity?.giniProductId,
  });
}

async function lookupRemoteSkuRows(sku) {
  const credentials = await resolveGiniCredentials();
  const listed = await withGiniReadRetry(() => giniListProducts({ ...credentials, timeoutMs: 15000 }, { sku, per_page: 5 }));
  if (!Array.isArray(listed.json?.data) && !Array.isArray(listed.json)) {
    fail("The Gini SKU lookup returned an incomplete response.", 502, "lookup_failed");
  }
  const rows = Array.isArray(listed.json?.data) ? listed.json.data : listed.json;
  const key = normalizeGiniSku(sku);
  return rows.filter((row) => normalizeGiniSku(row?.sku) === key || String(row?.sku || "") === String(sku));
}

export async function assertCreatePilotRemoteSkuAbsent(sku) {
  const matches = await lookupRemoteSkuRows(sku);
  if (matches.length) {
    fail("The approved create-pilot SKU already exists in Gini.", 409, "duplicate_sku_conflict");
  }
}

async function assertCreatePilotRemoteSkuPresent(sku, expectedRemoteId = "") {
  const matches = await lookupRemoteSkuRows(sku);
  if (matches.length !== 1) {
    fail("The verified create-pilot SKU is missing or duplicated in Gini.", 409, "duplicate_sku_conflict");
  }
  if (expectedRemoteId && String(matches[0].id) !== String(expectedRemoteId)) {
    fail("The verified create-pilot remote identity does not match the live Gini product.", 409, "identity_mismatch");
  }
}

async function assertCreatePilotPairBindings(
  merchantId,
  scope = {},
  { previewJobId = "", requirePreview = false, liveRemoteCheck = false, postCreate = false } = {}
) {
  const pairs = assertPilotScopePairsConsistent(scope);
  if (pairs.length !== CREATE_PILOT_MAX_PARENT_PRODUCTS) {
    fail("The create pilot requires exactly one approved BrownStore product ID and SKU.", 409, "create_pilot_scope_required");
  }
  const pair = pairs[0];
  if (!pair.productId || !pair.skuNormalized) {
    fail("Each approved pilot product ID must match its approved normalized outbound SKU.", 409, "pilot_pair_mismatch");
  }
  if (isOperationallyExcludedSku(pair.sku)) {
    fail(`SKU ${pair.sku} is excluded from live campaign execution.`, 409, "operational_sku_excluded");
  }
  const product = await Product.findById(pair.productId).lean();
  if (!product) fail("An approved pilot product is missing.", 409, "pilot_product_missing");
  const actualSku = normalizeGiniSku(effectiveParentSku(product));
  if (actualSku !== pair.skuNormalized) {
    fail("Each approved BrownStore product ID must match its actual approved normalized outbound SKU.", 409, "pilot_pair_mismatch");
  }
  const identity = await GiniProductIdentity.findOne({
    merchantId: String(merchantId),
    brownstoreProductId: pair.productId,
  }).lean();
  if (postCreate) {
    if (!identity?.giniProductId) {
      fail("A verified create-pilot product must keep the remote identity recorded after read-back.", 409, "missing_verified_identity");
    }
    const snapshot = await GiniSyncSnapshot.findOne({
      merchantId: String(merchantId),
      brownstoreProductId: pair.productId,
    }).lean();
    if (!snapshot || snapshot.status !== "verified" || String(snapshot.giniProductId || "") !== String(identity.giniProductId)) {
      fail("A verified create-pilot product must keep the snapshot recorded after read-back.", 409, "uncertain_snapshot");
    }
    if (liveRemoteCheck) {
      await assertCreatePilotRemoteSkuPresent(pair.sku, identity.giniProductId);
    }
    return pairs;
  }
  if (identity?.giniProductId) {
    fail("Create-pilot products must not already have a verified remote identity.", 409, "stale_create_identity");
  }
  const unresolved = await findUnresolvedCreateEvidence(merchantId, pair.sku);
  if (unresolved) {
    fail(
      "A prior uncertain, creating, or queued create exists for this SKU. An absent remote SKU is not sufficient authorization to retry.",
      409,
      "uncertain_create_requires_reconciliation"
    );
  }
  if (requirePreview) {
    const previewId = String(previewJobId || scope.previewJobId || "");
    const row = previewId
      ? await GiniFullSyncPreviewResult.findOne({
          merchantId: String(merchantId),
          jobId: previewId,
          brownstoreProductId: pair.productId,
        }).lean()
      : null;
    if (!row) fail("An approved pilot product is missing from the completed Changed Preview.", 409, "pilot_product_missing");
    if (String(row.proposedAction || "") !== "READY_TO_CREATE_SIMPLE") {
      fail("The create pilot allows one simple-product creation only.", 409, "create_pilot_creates_only");
    }
    if (String(row.productType || "simple") !== "simple") {
      fail("The create pilot allows one simple-product creation only.", 409, "create_pilot_creates_only");
    }
    if (normalizeGiniSku(row.sku) !== pair.skuNormalized) {
      fail("Each approved BrownStore product ID must match its actual approved normalized outbound SKU.", 409, "pilot_pair_mismatch");
    }
    if (row.remoteGiniId || row.remoteComplete !== true) {
      fail("The create pilot requires a completed preview that confirms the remote SKU is absent.", 409, "sku_not_absent");
    }
    if (row.proposedPrice == null || row.proposedStock == null || !Number.isFinite(Number(row.proposedPrice)) || !Number.isFinite(Number(row.proposedStock))) {
      fail("The create pilot requires valid approved price and stock values.", 409, "invalid_approved_values");
    }
  }
  if (liveRemoteCheck) {
    await assertCreatePilotRemoteSkuAbsent(pair.sku);
  }
  return pairs;
}

export async function assertPilotPairBindings(
  merchantId,
  scope = {},
  { previewJobId = "", requirePreview = false, liveRemoteCheck = false, postCreate = false } = {}
) {
  if (isCreatePilotScope(scope)) {
    return assertCreatePilotPairBindings(merchantId, scope, { previewJobId, requirePreview, liveRemoteCheck, postCreate });
  }
  if (!isPilotScope(scope)) return [];
  const pairs = assertPilotScopePairsConsistent(scope);
  if (!pairs.length) fail("The first production pilot requires explicit administrator-approved product IDs and SKUs.", 400, "pilot_scope_required");
  if (pairs.length > PILOT_MAX_PARENT_PRODUCTS) {
    fail("The first production pilot cannot exceed 5 parent products.", 409, "pilot_scope_limit");
  }
  const seenIds = new Set();
  const seenSkus = new Set();
  for (const pair of pairs) {
    if (!pair.productId || !pair.skuNormalized) {
      fail("Each approved pilot product ID must match its approved normalized outbound SKU.", 409, "pilot_pair_mismatch");
    }
    if (seenIds.has(pair.productId)) fail("The frozen pilot cannot contain duplicate product IDs.", 409, "pilot_duplicate_product");
    if (seenSkus.has(pair.skuNormalized)) fail("The frozen pilot cannot contain duplicate normalized outbound SKUs.", 409, "pilot_duplicate_sku");
    seenIds.add(pair.productId);
    seenSkus.add(pair.skuNormalized);
    if (isOperationallyExcludedSku(pair.sku)) {
      fail(`SKU ${pair.sku} is excluded from live campaign execution.`, 409, "operational_sku_excluded");
    }
    const product = await Product.findById(pair.productId).lean();
    if (!product) fail("An approved pilot product is missing.", 409, "pilot_product_missing");
    const actualSku = normalizeGiniSku(effectiveParentSku(product));
    if (actualSku !== pair.skuNormalized) {
      fail("Each approved BrownStore product ID must match its actual approved normalized outbound SKU.", 409, "pilot_pair_mismatch");
    }
    const identity = await GiniProductIdentity.findOne({
      merchantId: String(merchantId),
      brownstoreProductId: pair.productId,
    }).lean();
    if (!identity?.giniProductId) fail("Pilot products require a verified remote identity.", 409, "missing_verified_identity");
    if (String(identity.merchantId) !== String(merchantId)) {
      fail("An approved pilot product is outside the merchant scope.", 409, "merchant_mismatch");
    }
    const snapshot = await GiniSyncSnapshot.findOne({
      merchantId: String(merchantId),
      brownstoreProductId: pair.productId,
    }).lean();
    const snapshotBlocker = snapshotPilotBlocker(snapshot, identity);
    if (snapshotBlocker === "uncertain_snapshot") {
      fail("Pilot products cannot use a stale, provisional, or uncertain snapshot.", 409, "uncertain_snapshot");
    }
    if (snapshotBlocker === "snapshot_identity_mismatch") {
      fail("Pilot snapshot identity does not match the verified remote identity.", 409, "snapshot_identity_mismatch");
    }
    if (!snapshot || snapshot.status !== "verified") {
      const adoption = await latestAdoptedBaseline(merchantId, pair.productId);
      const allowed = identityOnlyAdoptionAllowed(adoption, identity, pair);
      if (!allowed.ok) {
        fail(
          "Pilot products require a verified snapshot or fresh approved identity-only baseline adoption evidence.",
          409,
          allowed.reason || "missing_adoption_evidence"
        );
      }
    }
    if (requirePreview) {
      const previewId = String(previewJobId || scope.previewJobId || "");
      const row = previewId
        ? await GiniFullSyncPreviewResult.findOne({
            merchantId: String(merchantId),
            jobId: previewId,
            brownstoreProductId: pair.productId,
          }).lean()
        : null;
      if (!row) fail("An approved pilot product is missing from the completed Changed Preview.", 409, "pilot_product_missing");
      if (String(row.proposedAction || "") !== "READY_TO_UPDATE_SIMPLE") {
        fail("The first production pilot allows simple existing-product updates only.", 409, "pilot_updates_only");
      }
      if (normalizeGiniSku(row.sku) !== pair.skuNormalized) {
        fail("Each approved BrownStore product ID must match its actual approved normalized outbound SKU.", 409, "pilot_pair_mismatch");
      }
    }
  }
  return pairs;
}

export function evaluatePilotCandidate(row, { product, identity, snapshot, adoption, scope }) {
  if (!isFrozenPilotScope(scope)) return { ok: true };
  const productId = String(row.brownstoreProductId || product?._id || "");
  const sku = String(row.sku || "");
  if (isOperationallyExcludedSku(sku)) {
    return { ok: false, reason: "operational_sku_excluded" };
  }
  const pair = pilotPairsFromScope(scope).find((item) => item.productId === productId);
  if (!pair) {
    return { ok: false, reason: "outside_pilot_scope" };
  }
  if (pair.skuNormalized !== normalizeGiniSku(sku)) {
    return { ok: false, reason: "pilot_pair_mismatch" };
  }
  if (isCreatePilotScope(scope)) {
    if (String(row.proposedAction || "") !== "READY_TO_CREATE_SIMPLE" || String(row.productType || "simple") !== "simple") {
      return { ok: false, reason: "create_pilot_creates_only" };
    }
    if (identity?.giniProductId) return { ok: false, reason: "stale_create_identity" };
    if (row.remoteGiniId) return { ok: false, reason: "sku_not_absent" };
    return { ok: true };
  }
  if (String(row.proposedAction || "") !== "READY_TO_UPDATE_SIMPLE") {
    return { ok: false, reason: "pilot_updates_only" };
  }
  if (!identity?.giniProductId) {
    return { ok: false, reason: "missing_verified_identity" };
  }
  if (row.remoteGiniId && String(identity.giniProductId) !== String(row.remoteGiniId)) {
    return { ok: false, reason: "identity_mismatch" };
  }
  const snapshotBlocker = snapshotPilotBlocker(snapshot, identity);
  if (snapshotBlocker) return { ok: false, reason: snapshotBlocker };
  if (!snapshot || snapshot.status !== "verified") {
    const allowed = identityOnlyAdoptionAllowed(adoption, identity, pair);
    if (!allowed.ok) return { ok: false, reason: allowed.reason || "missing_adoption_evidence" };
  }
  return { ok: true };
}

export async function assertFrozenPilotScope(campaign, { liveRemoteCheck = false } = {}) {
  const scope = campaign?.approvalScope || {};
  if (requiresFrozenPilotScope() && !isFrozenPilotScope(scope)) {
    fail("Unrestricted live catalog campaigns stay disabled during the first production pilot.", 409, "unrestricted_campaign_blocked");
  }
  if (!isFrozenPilotScope(scope)) return scope;
  if (scope.scopeFingerprint !== pilotScopeFingerprint(scope)) {
    fail("The frozen pilot scope changed after preparation.", 409, "pilot_scope_changed");
  }
  assertPilotScopePairsConsistent(scope);
  const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(campaign._id) })
    .select("brownstoreProductId sku requestedAction remoteGiniId status")
    .lean();
  const createPilotVerified = isCreatePilotScope(scope) && items.length === 1 && items[0].status === "verified";
  await assertPilotPairBindings(campaign.merchantId, scope, {
    previewJobId: campaign.previewJobId,
    requirePreview: false,
    liveRemoteCheck: liveRemoteCheck && isCreatePilotScope(scope),
    postCreate: createPilotVerified,
  });
  if (isCreatePilotScope(scope) && items.length !== CREATE_PILOT_MAX_PARENT_PRODUCTS) {
    fail("The create pilot requires exactly one approved product.", 409, "create_pilot_scope_required");
  }
  if (items.length > (isCreatePilotScope(scope) ? CREATE_PILOT_MAX_PARENT_PRODUCTS : PILOT_MAX_PARENT_PRODUCTS)) {
    fail("The first production pilot cannot exceed 5 parent products.", 409, "pilot_scope_limit");
  }
  const pairs = pilotPairsFromScope(scope);
  const pairById = new Map(pairs.map((pair) => [pair.productId, pair]));
  for (const item of items) {
    const pair = pairById.get(String(item.brownstoreProductId));
    if (!pair || pair.skuNormalized !== normalizeGiniSku(item.sku)) {
      fail("A campaign item is outside the frozen pilot scope.", 409, "outside_pilot_scope");
    }
    if (isOperationallyExcludedSku(item.sku)) {
      fail(`SKU ${item.sku} is excluded from live campaign execution.`, 409, "operational_sku_excluded");
    }
    if (isCreatePilotScope(scope)) {
      if (String(item.requestedAction || "") !== "READY_TO_CREATE_SIMPLE") {
        fail("The create pilot allows one simple-product creation only.", 409, "create_pilot_creates_only");
      }
    } else if (String(item.requestedAction || "") !== "READY_TO_UPDATE_SIMPLE") {
      fail("The first production pilot allows simple existing-product updates only.", 409, "pilot_updates_only");
    }
  }
  return scope;
}
