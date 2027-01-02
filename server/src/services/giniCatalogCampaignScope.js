import crypto from "node:crypto";
import { GiniRemoteCatalogSnapshot } from "../models/GiniRemoteCatalogSnapshot.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniClientError } from "./giniClient.js";
import { snapshotCanProveAbsence } from "./giniRemoteCatalogSnapshot.js";
import { GINI_OPERATIONAL_EXCLUSION_POLICY } from "./giniOperationalExclusions.js";
import { loadRejectedAdoptionExclusions } from "./giniAdoptionCompletionReview.js";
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
    mixedCreateUpdateCanary: scope.mixedCreateUpdateCanary === true,
    requiredCreateCount: Number(scope.requiredCreateCount || 0),
    requiredUpdateCount: Number(scope.requiredUpdateCount || 0),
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
    requiredCreateCount: CATALOG_CANARY_MIX_TARGET,
    requiredUpdateCount: CATALOG_CANARY_MIX_TARGET,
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

export async function loadCampaignCatalogSnapshot(campaign) {
  const snapshotId = String(campaign?.catalogSnapshotId || campaign?.approvalScope?.catalogSnapshotId || "");
  const snapshot = snapshotId ? await GiniRemoteCatalogSnapshot.findById(snapshotId).lean() : null;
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
  if (
    isCatalogCanaryScope(scope) &&
    (itemCount !== CATALOG_CANARY_MAX_PARENT_PRODUCTS ||
      createCount !== CATALOG_CANARY_MIX_TARGET ||
      updateCount !== CATALOG_CANARY_MIX_TARGET)
  ) {
    fail(
      `The mixed catalog canary requires exactly 5 eligible simple creates and 5 eligible simple updates. Approved creates: ${createCount}. Approved updates: ${updateCount}.`,
      409,
      "catalog_canary_exact_mix_required"
    );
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
  const rejected = await loadRejectedAdoptionExclusions(campaign.merchantId);
  if (rejected.skus.size || rejected.productIds.size) {
    const rejectedItem = await GiniChangedSyncCampaignItem.findOne({
      ...match,
      $or: [
        { brownstoreProductId: { $in: [...rejected.productIds] } },
        { skuNormalized: { $in: [...rejected.skus] } },
        { remoteGiniId: { $in: [...rejected.remoteIds] } },
      ],
    })
      .select("sku")
      .lean();
    if (rejectedItem) {
      fail(`SKU ${rejectedItem.sku || ""} remains excluded after baseline adoption rejection.`, 409, "adoption_rejected_excluded");
    }
  }
  return scope;
}

export function selectCanaryItems(creates = [], updates = []) {
  if (creates.length < CATALOG_CANARY_MIX_TARGET || updates.length < CATALOG_CANARY_MIX_TARGET) {
    fail(
      `The mixed catalog canary requires exactly 5 eligible simple creates and 5 eligible simple updates. Eligible creates: ${creates.length}. Eligible updates: ${updates.length}.`,
      409,
      "catalog_canary_exact_mix_required"
    );
  }
  return [...creates.slice(0, CATALOG_CANARY_MIX_TARGET), ...updates.slice(0, CATALOG_CANARY_MIX_TARGET)];
}
