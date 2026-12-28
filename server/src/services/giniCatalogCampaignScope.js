import crypto from "node:crypto";
import { GiniRemoteCatalogSnapshot } from "../models/GiniRemoteCatalogSnapshot.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniClientError } from "./giniClient.js";
import { snapshotCanProveAbsence } from "./giniRemoteCatalogSnapshot.js";
import { GINI_OPERATIONAL_EXCLUSION_POLICY } from "./giniOperationalExclusions.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";

export const CATALOG_SIMPLE_ACTIONS = ["READY_TO_CREATE_SIMPLE", "READY_TO_UPDATE_SIMPLE"];
export const CATALOG_CANARY_MAX_PARENT_PRODUCTS = 10;
export const CATALOG_CANARY_MIX_TARGET = 5;

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function wantsCatalogCanaryScope(input = {}) {
  return input.mode === "catalog_canary" || input.catalogCanary === true;
}

export function wantsCatalogScope(input = {}) {
  if (wantsCatalogCanaryScope(input)) return false;
  return input.mode === "catalog" || input.catalog === true;
}

export function isCatalogScope(scope = {}) {
  return scope?.mode === "catalog";
}

export function isCatalogCanaryScope(scope = {}) {
  return scope?.mode === "catalog_canary";
}

export function isCatalogCampaignScope(scope = {}) {
  return isCatalogScope(scope) || isCatalogCanaryScope(scope);
}

export function catalogScopeFingerprint(scope = {}) {
  return fingerprintOf({
    mode: scope.mode || "",
    previewJobId: String(scope.previewJobId || ""),
    catalogSnapshotId: String(scope.catalogSnapshotId || ""),
    eligibleActions: [...(scope.eligibleActions || [])].sort(),
    maxParentProducts: Number(scope.maxParentProducts || 0),
    simpleCreatesAndUpdatesOnly: scope.simpleCreatesAndUpdatesOnly === true,
    requireVerifiedOwnership: scope.requireVerifiedOwnership === true,
    unrestrictedLiveExecution: scope.unrestrictedLiveExecution === true,
  });
}

export function catalogApprovalScope(previewJobId, extras = {}) {
  const scope = {
    mode: "catalog",
    previewJobId: String(previewJobId),
    catalogSnapshotId: String(extras.catalogSnapshotId || ""),
    eligibleActions: [...CATALOG_SIMPLE_ACTIONS],
    simpleCreatesAndUpdatesOnly: true,
    requireVerifiedOwnership: true,
    excludeBlocked: true,
    excludeUnsupported: true,
    excludeStaleAuthorization: true,
    excludeUnchanged: true,
    excludeVerifiedForPreview: true,
    zeroStockEligible: true,
    visibilityPolicy: "Existing Hidden products remain Hidden. Existing Visible products remain Visible. New products are created Hidden.",
    unrestrictedLiveExecution: false,
    maxParentProducts: 0,
  };
  scope.scopeFingerprint = catalogScopeFingerprint(scope);
  return scope;
}

export function catalogCanaryApprovalScope(previewJobId, extras = {}) {
  const scope = {
    ...catalogApprovalScope(previewJobId, extras),
    mode: "catalog_canary",
    maxParentProducts: CATALOG_CANARY_MAX_PARENT_PRODUCTS,
    mixedCreateUpdateCanary: true,
    unrestrictedLiveExecution: false,
  };
  scope.scopeFingerprint = catalogScopeFingerprint(scope);
  return scope;
}

export async function loadCompletedCatalogSnapshot(preview) {
  const snapshot = preview?.catalogSnapshotId
    ? await GiniRemoteCatalogSnapshot.findById(preview.catalogSnapshotId).lean()
    : await GiniRemoteCatalogSnapshot.findOne({ previewJobId: String(preview?._id || "") }).lean();
  if (!snapshotCanProveAbsence(snapshot)) {
    fail(
      "A completed, consistent remote catalog snapshot is required before catalog campaign discovery.",
      409,
      "catalog_snapshot_incomplete"
    );
  }
  return snapshot;
}

export async function assertCatalogCampaignScope(campaign) {
  const scope = campaign?.approvalScope || {};
  if (!isCatalogCampaignScope(scope)) return scope;
  if (scope.scopeFingerprint !== catalogScopeFingerprint(scope)) {
    fail("The frozen campaign scope changed after preparation.", 409, "pilot_scope_changed");
  }
  if (scope.simpleCreatesAndUpdatesOnly !== true) {
    fail("Catalog campaigns allow simple-product creates and updates only.", 409, "catalog_simple_only");
  }
  const match = { campaignId: String(campaign._id) };
  const [itemCount, createCount, updateCount, unsupportedCount] = await Promise.all([
    GiniChangedSyncCampaignItem.countDocuments(match),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, requestedAction: "READY_TO_CREATE_SIMPLE" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, requestedAction: "READY_TO_UPDATE_SIMPLE" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, requestedAction: { $nin: CATALOG_SIMPLE_ACTIONS } }),
  ]);
  if (unsupportedCount) {
    fail("Catalog campaigns allow simple-product creates and updates only.", 409, "catalog_simple_only");
  }
  if (isCatalogCanaryScope(scope) && itemCount > CATALOG_CANARY_MAX_PARENT_PRODUCTS) {
    fail("The mixed catalog canary cannot exceed 10 parent products.", 409, "catalog_canary_limit");
  }
  if (isCatalogCanaryScope(scope) && (createCount < 1 || updateCount < 1)) {
    fail("The mixed catalog canary requires at least one eligible create and one eligible update.", 409, "catalog_canary_mixed_required");
  }
  const excludedNormalized = GINI_OPERATIONAL_EXCLUSION_POLICY.skus.map((row) => row.skuNormalized).filter(Boolean);
  const excludedItem = await GiniChangedSyncCampaignItem.findOne({
    ...match,
    $or: [{ skuNormalized: { $in: excludedNormalized } }, { skuNormalized: "" }, { sku: "" }, { sku: null }],
  })
    .select("sku")
    .lean();
  if (excludedItem) {
    fail(`SKU ${excludedItem.sku || ""} is excluded from live campaign execution.`, 409, "operational_sku_excluded");
  }
  return scope;
}

export function selectCanaryItems(creates = [], updates = []) {
  const selected = [];
  const createTake = Math.min(CATALOG_CANARY_MIX_TARGET, creates.length);
  const updateTake = Math.min(CATALOG_CANARY_MIX_TARGET, updates.length);
  selected.push(...creates.slice(0, createTake), ...updates.slice(0, updateTake));
  const remaining = CATALOG_CANARY_MAX_PARENT_PRODUCTS - selected.length;
  if (remaining > 0) {
    const extras = [...creates.slice(createTake), ...updates.slice(updateTake)];
    selected.push(...extras.slice(0, remaining));
  }
  return selected.slice(0, CATALOG_CANARY_MAX_PARENT_PRODUCTS);
}
