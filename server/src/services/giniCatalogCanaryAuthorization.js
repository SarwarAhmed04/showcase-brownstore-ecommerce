import { GiniConnection } from "../models/GiniConnection.js";
import { GiniChangedSyncCampaign } from "../models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniFullSyncPreviewJob } from "../models/GiniFullSyncPreviewJob.js";
import { GiniRemoteCatalogSnapshot } from "../models/GiniRemoteCatalogSnapshot.js";
import { GiniClientError } from "./giniClient.js";
import { getAdoptionCompletionReviewStatus, resolveAdoptionReadiness } from "./giniAdoptionCompletionReview.js";
import {
  CATALOG_CANARY_MAX_PARENT_PRODUCTS,
  CATALOG_CANARY_MIX_TARGET,
  isCatalogCanaryScope,
  isCatalogScope,
} from "./giniCatalogCampaignScope.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function visibilityValue(value) {
  if (value === true || value === 1 || value === "1") return 1;
  if (value === false || value === 0 || value === "0") return 0;
  return value;
}

function asNumber(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function evidencePrice(evidence = {}) {
  return asNumber(evidence.after?.price ?? evidence.price ?? evidence.readback?.price ?? evidence.checks?.price?.remote);
}

function evidenceStock(evidence = {}) {
  return asNumber(
    evidence.after?.quantity ?? evidence.quantity ?? evidence.stock ?? evidence.readback?.quantity ?? evidence.checks?.quantity?.remote
  );
}

function explicitVisibility(value) {
  const normalized = visibilityValue(value);
  if (normalized === 0 || normalized === 1) return normalized;
  return null;
}

function evidenceVisibility(evidence = {}) {
  return explicitVisibility(
    evidence.after?.visibility ?? evidence.visibility ?? evidence.readback?.visibility ?? evidence.checks?.visibility?.remote
  );
}

function evidenceOriginalVisibility(evidence = {}) {
  return explicitVisibility(evidence.before?.visibility ?? evidence.originalVisibility ?? evidence.readback?.originalVisibility);
}

function itemReadbackVerified(item) {
  if (item.status !== "verified" || !item.verifiedRemoteId) return false;
  const evidence = item.verificationEvidence || {};
  const price = evidencePrice(evidence);
  const stock = evidenceStock(evidence);
  if (price == null || stock == null) return false;
  if (asNumber(item.approvedPrice) != null && price !== asNumber(item.approvedPrice)) return false;
  if (asNumber(item.approvedStock) != null && stock !== asNumber(item.approvedStock)) return false;
  return true;
}

function createVerifiedHidden(item) {
  if (!itemReadbackVerified(item)) return false;
  const proposed = explicitVisibility(item.proposedVisibility);
  if (proposed != null && proposed !== 0) return false;
  return evidenceVisibility(item.verificationEvidence || {}) === 0;
}

function updateVisibilityPreserved(item) {
  if (!itemReadbackVerified(item)) return false;
  const evidence = item.verificationEvidence || {};
  const original = evidenceOriginalVisibility(evidence);
  const resulting = evidenceVisibility(evidence);
  if (original == null || resulting == null) return false;
  return original === resulting;
}

const NEWER_CANARY_BLOCKING_STATUSES = new Set([
  "failed",
  "interrupted",
  "reconciliation_required",
  "completed_with_issues",
  "queued",
  "running",
  "pausing",
  "paused",
]);

function emptyCanarySummary(verificationStatus = "missing") {
  return {
    campaignId: "",
    status: verificationStatus === "missing" ? "missing" : "not_verified",
    createCount: 0,
    updateCount: 0,
    verifiedCreates: 0,
    verifiedUpdates: 0,
    verifiedSuccesses: 0,
    failedCount: 0,
    unresolvedCount: 0,
    verificationStatus,
    provenance: {},
  };
}

function canarySummary(campaign, evaluation, verificationStatus) {
  if (!campaign) return emptyCanarySummary(verificationStatus);
  return {
    campaignId: String(campaign._id),
    status: campaign.status,
    createCount: evaluation?.createCount || campaign.approvedCreateCount || 0,
    updateCount: evaluation?.updateCount || campaign.approvedUpdateCount || 0,
    verifiedCreates: evaluation?.verifiedCreates || 0,
    verifiedUpdates: evaluation?.verifiedUpdates || 0,
    verifiedSuccesses: evaluation?.verifiedSuccesses || 0,
    failedCount: evaluation?.failedCount || campaign.failedCount || 0,
    unresolvedCount: evaluation?.unresolvedCount || campaign.reconciliationRequiredCount || 0,
    verificationStatus,
    provenance: campaign.canaryProvenance || {},
  };
}

function campaignIsNewer(latest, authorizing) {
  if (!latest || !authorizing) return false;
  if (String(latest._id) === String(authorizing._id)) return false;
  const latestTime = new Date(latest.createdAt || 0).getTime();
  const authorizingTime = new Date(authorizing.createdAt || 0).getTime();
  if (latestTime !== authorizingTime) return latestTime > authorizingTime;
  return String(latest._id) > String(authorizing._id);
}

async function newerCanaryRequiresReview(latest, authorizingCampaign) {
  if (!campaignIsNewer(latest, authorizingCampaign)) return false;
  const evaluation = await evaluateMixedCanarySuccess(latest);
  if (NEWER_CANARY_BLOCKING_STATUSES.has(latest.status)) return true;
  if ((evaluation.failedCount || 0) > 0) return true;
  if (latest.status === "completed" && evaluation.ok !== true) return true;
  if (["cancelled", "interrupted", "failed", "completed_with_issues", "reconciliation_required"].includes(latest.status)) {
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(latest._id) }).select("status").lean();
    return items.some((item) =>
      ["processing", "verified", "failed", "reconciliation_required", "requires_revalidation"].includes(item.status)
    );
  }
  return (evaluation.unresolvedCount || 0) > 0 && !["preparing", "prepared", "confirmed", "cancelled"].includes(latest.status);
}

export async function currentConnectionMerchantId() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  return String(stored?.merchantId || "").trim();
}

export async function evaluateMixedCanarySuccess(campaign) {
  if (!campaign || !isCatalogCanaryScope(campaign.approvalScope)) {
    return { ok: false, reason: "not_canary", createCount: 0, updateCount: 0, verifiedCreates: 0, verifiedUpdates: 0, failedCount: 0, unresolvedCount: 0 };
  }
  const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(campaign._id) }).lean();
  const creates = items.filter((item) => String(item.requestedAction || "").startsWith("READY_TO_CREATE"));
  const updates = items.filter((item) => String(item.requestedAction || "").startsWith("READY_TO_UPDATE"));
  const verifiedCreates = creates.filter((item) => createVerifiedHidden(item));
  const verifiedUpdates = updates.filter((item) => updateVisibilityPreserved(item));
  const failedCount = items.filter((item) => item.status === "failed").length;
  const unresolvedCount = items.filter((item) =>
    ["pending", "processing", "reconciliation_required", "requires_revalidation"].includes(item.status)
  ).length;
  const skuSet = new Set(items.map((item) => normalizeGiniSku(item.sku)).filter(Boolean));
  const remoteIds = items.map((item) => String(item.verifiedRemoteId || item.remoteGiniId || "")).filter(Boolean);
  const duplicateProducts = skuSet.size !== items.length || new Set(remoteIds).size !== remoteIds.length;
  const ok =
    campaign.status === "completed" &&
    items.length === CATALOG_CANARY_MAX_PARENT_PRODUCTS &&
    creates.length === CATALOG_CANARY_MIX_TARGET &&
    updates.length === CATALOG_CANARY_MIX_TARGET &&
    verifiedCreates.length === CATALOG_CANARY_MIX_TARGET &&
    verifiedUpdates.length === CATALOG_CANARY_MIX_TARGET &&
    failedCount === 0 &&
    unresolvedCount === 0 &&
    duplicateProducts === false &&
    Number(campaign.failedCount || 0) === 0 &&
    Number(campaign.reconciliationRequiredCount || 0) === 0;
  return {
    ok,
    reason: ok ? "" : "canary_not_verified",
    createCount: creates.length,
    updateCount: updates.length,
    verifiedCreates: verifiedCreates.length,
    verifiedUpdates: verifiedUpdates.length,
    verifiedSuccesses: verifiedCreates.length + verifiedUpdates.length,
    failedCount,
    unresolvedCount,
    duplicateProducts,
    hiddenCreatesVerified: verifiedCreates.length === creates.length && creates.length === CATALOG_CANARY_MIX_TARGET,
    visibilityPreserved: verifiedUpdates.length === updates.length && updates.length === CATALOG_CANARY_MIX_TARGET,
  };
}

export async function recordSuccessfulCanaryProvenance(campaignId) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!campaign || !isCatalogCanaryScope(campaign.approvalScope)) return null;
  const evaluation = await evaluateMixedCanarySuccess(campaign);
  if (!evaluation.ok) {
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      {
        $set: {
          canaryProvenance: {
            verified: false,
            merchantId: campaign.merchantId,
            campaignId: String(campaign._id),
            evaluation,
          },
        },
      }
    );
    return evaluation;
  }
  const connectionMerchantId = await currentConnectionMerchantId();
  const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(campaign._id) })
    .select("brownstoreProductId sku requestedAction verifiedRemoteId")
    .lean();
  const provenance = {
    verified: true,
    merchantId: String(campaign.merchantId),
    connectionMerchantId,
    campaignId: String(campaign._id),
    previewJobId: String(campaign.previewJobId || ""),
    catalogSnapshotId: String(campaign.catalogSnapshotId || ""),
    workflow: "changed_sync_catalog",
    verifiedCreates: evaluation.verifiedCreates,
    verifiedUpdates: evaluation.verifiedUpdates,
    productIds: items.map((item) => String(item.brownstoreProductId)),
    skus: items.map((item) => String(item.sku || "")),
    completedAt: campaign.finishedAt || new Date(),
    evaluation,
  };
  await GiniChangedSyncCampaign.updateOne({ _id: campaignId }, { $set: { canaryProvenance: provenance } });
  return provenance;
}

export async function resolveMixedCanaryAuthorization(merchantId) {
  const connectionMerchantId = await currentConnectionMerchantId();
  const latestCanary = merchantId
    ? await GiniChangedSyncCampaign.findOne({
        merchantId: String(merchantId),
        "approvalScope.mode": "catalog_canary",
      })
        .sort({ createdAt: -1, _id: -1 })
        .lean()
    : null;
  const latestEvaluation = latestCanary ? await evaluateMixedCanarySuccess(latestCanary) : null;
  if (!merchantId || !connectionMerchantId || connectionMerchantId !== String(merchantId)) {
    return {
      authorizing: null,
      blockReason: "catalog_canary_connection_mismatch",
      latestCanary,
      latestEvaluation,
      connectionMerchantId,
    };
  }
  const candidates = await GiniChangedSyncCampaign.find({
    merchantId: String(merchantId),
    "approvalScope.mode": "catalog_canary",
    status: "completed",
    "canaryProvenance.verified": true,
  })
    .sort({ finishedAt: -1, createdAt: -1 })
    .lean();
  let authorizing = null;
  for (const campaign of candidates) {
    const provenance = campaign.canaryProvenance || {};
    if (String(provenance.merchantId || "") !== String(merchantId)) continue;
    if (String(provenance.connectionMerchantId || "") !== connectionMerchantId) continue;
    if (String(provenance.workflow || "") !== "changed_sync_catalog") continue;
    if (String(provenance.campaignId || "") !== String(campaign._id)) continue;
    const evaluation = await evaluateMixedCanarySuccess(campaign);
    if (evaluation.ok) {
      authorizing = { campaign, provenance, evaluation };
      break;
    }
  }
  if (authorizing && (await newerCanaryRequiresReview(latestCanary, authorizing.campaign))) {
    return {
      authorizing: null,
      superseded: authorizing,
      blockReason: "newer_canary_requires_review",
      latestCanary,
      latestEvaluation,
      connectionMerchantId,
    };
  }
  if (!authorizing) {
    const connectionMismatch = candidates.some(
      (campaign) => String(campaign.canaryProvenance?.connectionMerchantId || "") && String(campaign.canaryProvenance.connectionMerchantId) !== connectionMerchantId
    );
    return {
      authorizing: null,
      blockReason: connectionMismatch ? "catalog_canary_connection_mismatch" : "catalog_canary_required",
      latestCanary,
      latestEvaluation,
      connectionMerchantId,
    };
  }
  return {
    authorizing,
    blockReason: "",
    latestCanary,
    latestEvaluation,
    connectionMerchantId,
  };
}

export async function findValidSuccessfulMixedCanary(merchantId) {
  const resolved = await resolveMixedCanaryAuthorization(merchantId);
  return resolved.authorizing;
}

export async function assertSuccessfulMixedCanaryForBulk(merchantId) {
  const resolved = await resolveMixedCanaryAuthorization(merchantId);
  if (!resolved.authorizing) {
    const code = resolved.blockReason || "catalog_canary_required";
    const message =
      code === "newer_canary_requires_review"
        ? "Bulk catalog Changed Sync stays blocked because a newer canary failed, was interrupted, or still has unresolved remote writes. Review and reconcile that attempt, then complete a fresh successful mixed canary."
        : code === "catalog_canary_connection_mismatch"
          ? "Bulk catalog Changed Sync stays blocked because the successful mixed canary does not match the current Gini connection."
          : "Bulk catalog Changed Sync stays blocked until a successful mixed canary of exactly 5 verified Hidden creates and 5 verified updates exists for this merchant and connection.";
    fail(message, 409, code);
  }
  return resolved.authorizing;
}

export async function assertFreshPreviewAfterSuccessfulCanary(merchantId, preview) {
  const valid = await findValidSuccessfulMixedCanary(merchantId);
  if (!valid) return null;
  const completedAt = valid.provenance?.completedAt ? new Date(valid.provenance.completedAt).getTime() : 0;
  const previewFinishedAt = preview?.finishedAt
    ? new Date(preview.finishedAt).getTime()
    : preview?.createdAt
      ? new Date(preview.createdAt).getTime()
      : 0;
  if (!previewFinishedAt || previewFinishedAt < completedAt) {
    fail(
      "A fresh Changed Sync Preview is required after the successful mixed canary. The 10 canary products must not be created or updated again from pre-canary evidence.",
      409,
      "stale_post_canary_preview"
    );
  }
  return valid;
}

export async function assertBulkCatalogItemsExcludeCanaryCreates(campaign, provenance) {
  if (!campaign || !provenance?.productIds?.length) return;
  const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(campaign._id) })
    .select("brownstoreProductId sku requestedAction")
    .lean();
  const canaryIds = new Set((provenance.productIds || []).map((id) => String(id)));
  const rewritten = items.find(
    (item) => canaryIds.has(String(item.brownstoreProductId)) && String(item.requestedAction || "").startsWith("READY_TO_CREATE")
  );
  if (rewritten) {
    fail(
      `Canary product ${rewritten.sku || rewritten.brownstoreProductId} is still marked for create after the successful mixed canary. Refresh the Changed Sync Preview before bulk execution.`,
      409,
      "canary_duplicate_create_blocked"
    );
  }
}

export async function assertPostAdoptionCatalogReadiness(merchantId, preview, snapshot, precomputed = null) {
  return resolveAdoptionReadiness(merchantId, preview, snapshot, precomputed);
}

export async function catalogReadinessStatus(merchantId, precomputedReview = null) {
  const blockedReasons = [];
  let adoptionReady = true;
  const preview = await GiniFullSyncPreviewJob.findOne({ merchantId: String(merchantId), strategy: "changed" })
    .sort({ createdAt: -1 })
    .lean();
  const adoptionReview = precomputedReview || (await getAdoptionCompletionReviewStatus(merchantId));
  let adoptionReadinessState = adoptionReview.adoptionReadinessState || "";
  try {
    const snapshot = preview?.catalogSnapshotId
      ? await GiniRemoteCatalogSnapshot.findById(preview.catalogSnapshotId).lean()
      : null;
    await assertPostAdoptionCatalogReadiness(merchantId, preview, snapshot, adoptionReview);
    if (adoptionReview.job) adoptionReadinessState = "adoption_review_verified";
  } catch (err) {
    adoptionReady = false;
    blockedReasons.push(err.code || "adoption_incomplete");
    if (["stale_pre_adoption_preview", "stale_pre_adoption_catalog"].includes(err.code)) {
      adoptionReadinessState = "ready_for_fresh_preview";
    } else if (err.code) {
      adoptionReadinessState = err.code;
    }
  }
  const resolved = await resolveMixedCanaryAuthorization(merchantId);
  if (!resolved.authorizing) {
    blockedReasons.push(resolved.blockReason || "catalog_canary_required");
    if (adoptionReady) adoptionReadinessState = "catalog_canary_required";
  }
  const authorizingCanary = resolved.authorizing
    ? canarySummary(resolved.authorizing.campaign, resolved.authorizing.evaluation, "verified_success")
    : emptyCanarySummary(resolved.latestCanary ? "not_verified" : "missing");
  const latestCanaryAttempt = resolved.latestCanary
    ? canarySummary(
        resolved.latestCanary,
        resolved.latestEvaluation,
        resolved.authorizing && String(resolved.authorizing.campaign._id) === String(resolved.latestCanary._id)
          ? "verified_success"
          : "not_verified"
      )
    : emptyCanarySummary("missing");
  const latestCanaryDiffers = Boolean(
    latestCanaryAttempt.campaignId && authorizingCanary.campaignId && latestCanaryAttempt.campaignId !== authorizingCanary.campaignId
  ) || Boolean(latestCanaryAttempt.campaignId && !authorizingCanary.campaignId);
  return {
    adoptionReady,
    adoptionReadinessState,
    adoptionReview: {
      required: adoptionReview.reviewRequired === true,
      state: adoptionReadinessState,
      reviewId: adoptionReview.review?._id ? String(adoptionReview.review._id) : "",
      reviewedAt: adoptionReview.review?.reviewedAt || null,
    },
    previewJobId: preview?._id ? String(preview._id) : "",
    previewStrategy: preview?.strategy || "",
    authorizingCanary,
    latestCanaryAttempt,
    latestCanaryDiffers,
    canary: authorizingCanary.verificationStatus === "verified_success" ? authorizingCanary : {
      ...authorizingCanary,
      verificationStatus: resolved.latestCanary ? "not_verified" : "missing",
    },
    bulkExecutionEligible: adoptionReady && Boolean(resolved.authorizing),
    bulkBlockedReasons: blockedReasons,
  };
}

export function isBulkCatalogScope(scope = {}) {
  return isCatalogScope(scope);
}
