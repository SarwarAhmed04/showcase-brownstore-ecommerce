import crypto from "node:crypto";
import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniFullSyncPreviewJob } from "../models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "../models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncItem } from "../models/GiniFullSyncItem.js";
import { GiniFullSyncConfig } from "../models/GiniFullSyncConfig.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniVariantSku } from "../models/GiniVariantSku.js";
import { GiniVendorMapping } from "../models/GiniVendorMapping.js";
import { GiniCollectionMapping } from "../models/GiniCollectionMapping.js";
import { GiniColorMapping } from "../models/GiniColorMapping.js";
import { GiniSizeMapping } from "../models/GiniSizeMapping.js";
import { GiniCategorySnapshot } from "../models/GiniCategorySnapshot.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniChangedSyncCampaign } from "../models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "../models/GiniChangedSyncCampaignSku.js";
import { GiniClientError } from "./giniClient.js";
import { PRODUCT_SELECT, loadPreviewContext, refreshPreviewEligibilityFromLive, sourceFingerprint } from "./giniFullSyncReadiness.js";
import { collectionEligibility, vendorEligibility } from "./giniVariantMapping.js";
import { loadLiveVendorMappingContext } from "./giniVendorMapping.js";
import { inspectCollectionMapping } from "./giniCollectionMapping.js";
import { CHANGED_ELIGIBLE_ACTIONS } from "../utils/giniChangeDetection.js";
import { DEFAULT_BATCH_LIMIT, HARD_MAX_BATCH_LIMIT, normalizeBatchLimit } from "../utils/giniBatchLimits.js";
import { collectProductSkuEntries, effectiveParentSku } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { loadGiniCommissionRules } from "../utils/giniPricing.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { giniBulkExecutionGateStatus } from "./giniBulkExecutionGate.js";
import { evaluateGiniSafetyIndexPreflight } from "./giniSafetyIndexes.js";
import {
  clearUnresolvedCreateEvidenceCache,
  isAnyOperationallyExcludedSku,
  isOperationallyExcludedSku,
  primeUnresolvedCreateEvidenceCache,
  publicOperationalExclusions,
} from "./giniOperationalExclusions.js";
import { findHeldUnresolvedWriteLock, listHeldUnresolvedWriteLocks } from "./giniUnresolvedWriteLock.js";
import {
  assertFrozenPilotScope,
  assertPilotPairBindings,
  assertPreviewUsableForScopedPilot,
  evaluatePilotCandidate,
  identityOnlyAdoptionAllowedLive,
  isCatalogCampaignScope,
  isCreatePilotScope,
  isFrozenPilotScope,
  isPilotScope,
  resolvePrepareScope,
  snapshotsForPage,
  wantsCreatePilotScope,
  wantsPilotScope,
} from "./giniCampaignPilotScope.js";
import {
  CATALOG_CANARY_MAX_PARENT_PRODUCTS,
  isCatalogCanaryScope,
  isCatalogScope,
  loadCampaignCatalogSnapshot,
  loadCompletedCatalogSnapshot,
  selectCanaryItems,
} from "./giniCatalogCampaignScope.js";
import {
  assertPostAdoptionCatalogReadiness,
  assertFreshPreviewAfterSuccessfulCanary,
  catalogReadinessStatus,
} from "./giniCatalogCanaryAuthorization.js";
import {
  catalogPageContext,
  evaluateCatalogCandidate,
  isManualReviewReason,
  loadCatalogPreviewContext,
} from "./giniCatalogCampaignRevalidation.js";
import {
  assertScopedPilotEvidenceCurrent,
  candidateChangedPreview,
  publicScopedEvidence,
  revalidateScopedPilot,
} from "./giniScopedPilotRevalidation.js";
import { adoptionsForPage } from "./giniBaselineAdoption.js";
import { isGiniRateLimited, rateLimitCooldownMs } from "./giniRateLimit.js";
import { GiniRemoteCatalogSnapshot } from "../models/GiniRemoteCatalogSnapshot.js";
import { snapshotCanProveAbsence } from "./giniRemoteCatalogSnapshot.js";

const PAGE_SIZE = 100;
const PAGE_LIMIT_MAX = 50;
const ACTIVE_PREPARE_STATUSES = ["preparing"];
const OPEN_CAMPAIGN_STATUSES = [
  "preparing",
  "prepared",
  "confirmed",
  "queued",
  "running",
  "pausing",
  "paused",
  "interrupted",
  "reconciliation_required",
];
const VERIFIED_ITEM_STATUSES = ["verified_success", "skipped"];
const VERIFIED_CAMPAIGN_ITEM_STATUSES = ["verified"];

let worker = null;
let preparationGate = null;
let preparationSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let preparationStats = emptyPreparationStats();

function emptyPreparationStats() {
  return {
    pagesRead: 0,
    maxPageSize: 0,
    maxProductsLoaded: 0,
    maxVerifiedLookupIds: 0,
    maxIdentityLookupIds: 0,
    eligibleRowsSeen: 0,
    itemsInserted: 0,
    usedNinExclusion: false,
    loadedFullCatalog: false,
    loadedFullIdentitySet: false,
    pageSize: PAGE_SIZE,
  };
}

const OWNERSHIP_REJECTION_REASONS = new Set([
  "unowned_remote_sku",
  "missing_verified_identity",
  "identity_mismatch",
  "missing_adoption_evidence",
  "stale_adoption_evidence",
  "snapshot_identity_mismatch",
  "uncertain_snapshot",
  "stale_identity",
  "remote_sku_mismatch",
  "ambiguous_remote_identity",
  "normalization_collision",
]);

function emptyOwnershipDiagnostics() {
  return {
    checkedUpdates: 0,
    noIdentity: 0,
    withIdentity: 0,
    matchingRemoteId: 0,
    matchingVerifiedSnapshot: 0,
    eligibleUpdates: 0,
    eligibleCreates: 0,
    ownershipRejections: 0,
    reasons: {},
  };
}

function bumpReason(map, reason) {
  const key = String(reason || "unknown");
  map[key] = (map[key] || 0) + 1;
}

function restoreOwnershipDiagnostics(saved = {}) {
  const empty = emptyOwnershipDiagnostics();
  return {
    ...empty,
    ...saved,
    reasons: { ...(saved.reasons || {}) },
  };
}

function isUnfrozenPreparationCampaign(campaign) {
  return (
    Boolean(campaign) &&
    campaign.manifestFrozen !== true &&
    !campaign.startedAt &&
    Boolean(String(campaign.lastError || "").trim() || campaign.lastSkuNormalized || campaign.lastBrownstoreProductId)
  );
}

function isPreparationRateLimited(err) {
  return isGiniRateLimited(err) || err?.code === "rate_limited";
}

async function findOpenMerchantCampaign(merchantId) {
  return GiniChangedSyncCampaign.findOne({
    merchantId,
    $or: [
      { status: { $in: OPEN_CAMPAIGN_STATUSES } },
      {
        status: "failed",
        $or: [
          { manifestFrozen: true },
          { startedAt: { $ne: null } },
          { reconciliationRequiredCount: { $gt: 0 } },
          {
            manifestFrozen: { $ne: true },
            startedAt: null,
            $or: [
              { lastError: { $nin: [null, ""] } },
              { lastSkuNormalized: { $nin: [null, ""] } },
              { lastBrownstoreProductId: { $nin: [null, ""] } },
            ],
          },
        ],
      },
    ],
  }).lean();
}

async function waitForPreparationRateLimit(campaignId, err) {
  const waitMs = rateLimitCooldownMs(err?.retryAfter);
  await touchCampaign(campaignId, {
    status: "preparing",
    manifestFrozen: false,
    lastError: "Gini rate limit reached. Preparation will continue after Retry-After.",
    rateLimitCooldownUntil: new Date(Date.now() + waitMs),
    rateLimitRetryAfter: String(err?.retryAfter || ""),
    finishedAt: null,
  });
  await preparationSleep(waitMs);
  const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!live) return "missing";
  if (live.cancelRequested) return "cancelled";
  await touchCampaign(campaignId, {
    lastError: "",
    rateLimitCooldownUntil: null,
    heartbeatAt: new Date(),
    lastActivityAt: new Date(),
  });
  return "retry";
}

export function setGiniChangedCampaignPreparationGate(fn) {
  preparationGate = typeof fn === "function" ? fn : null;
}

export function setGiniChangedCampaignPreparationSleep(fn) {
  preparationSleep = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function getGiniChangedCampaignPreparationStats() {
  return { ...preparationStats };
}

export function waitForGiniChangedCampaignPreparation() {
  return worker || Promise.resolve();
}

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function commissionRevisionStamp(rules) {
  return fingerprintOf(
    (rules || [])
      .map((rule) => `${rule._id}:${rule.scope}:${rule.targetId}:${rule.percentage}:${rule.isActive !== false}:${rule.updatedAt || ""}`)
      .sort()
  );
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before preparing a Changed Sync campaign.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

async function loadBatchLimit(merchantId) {
  const config = await GiniFullSyncConfig.findOne({ merchantId }).lean();
  return normalizeBatchLimit(config?.maxParentProducts, DEFAULT_BATCH_LIMIT);
}

function derivedProposedVisibility(row) {
  if (row?.proposedVisibility != null) return row.proposedVisibility;
  if (row?.remoteVisibility != null) return row.remoteVisibility;
  if (String(row?.proposedAction || "").startsWith("READY_TO_CREATE")) return 0;
  return null;
}

function eligiblePreviewFilter(merchantId, previewJobId, { catalog = false } = {}) {
  return {
    merchantId,
    jobId: String(previewJobId),
    proposedAction: { $in: catalog ? ["READY_TO_CREATE_SIMPLE", "READY_TO_UPDATE_SIMPLE"] : CHANGED_ELIGIBLE_ACTIONS },
    remoteComplete: true,
    ...(catalog ? {} : { stale: { $ne: true } }),
    evaluationFailed: { $ne: true },
  };
}

function cursorFilter(base, cursor = {}) {
  const sku = String(cursor.lastSkuNormalized || "");
  const productId = String(cursor.lastBrownstoreProductId || "");
  if (!sku && !productId) return base;
  return {
    ...base,
    $or: [{ skuNormalized: { $gt: sku } }, { skuNormalized: sku, brownstoreProductId: { $gt: productId } }],
  };
}

function outboundSkus(row) {
  const parent = String(row.sku || "").trim();
  const variants = (row.variantPreview?.rows || [])
    .map((item) => String(item?.approvedSku || item?.sku || "").trim())
    .filter(Boolean);
  return { parent, variants, all: [...new Set([parent, ...variants].filter(Boolean))] };
}

function payloadFingerprint(item) {
  return fingerprintOf({
    brownstoreProductId: item.brownstoreProductId,
    sku: item.sku,
    requestedAction: item.requestedAction,
    approvedPrice: item.approvedPrice,
    approvedStock: item.approvedStock,
    remoteGiniId: item.remoteGiniId,
    variantSkus: item.variantSkus,
    sourceFingerprint: item.sourceFingerprint,
    outboundFingerprint: item.outboundFingerprint,
    proposedVisibility: item.proposedVisibility,
  });
}

function publicCampaign(campaign, extras = {}) {
  if (!campaign) {
    return {
      status: "idle",
      manifestFrozen: false,
      approvedCount: 0,
      remainingCount: 0,
      batchLimit: extras.batchLimit || DEFAULT_BATCH_LIMIT,
      frozenConcurrency: 1,
      executionStarted: false,
      ...extras,
    };
  }
  return {
    id: String(campaign._id),
    merchantId: campaign.merchantId,
    merchantName: campaign.merchantName || "",
    previewJobId: campaign.previewJobId,
    status: campaign.status,
    approvalScope: campaign.approvalScope || {},
    manifestFingerprint: campaign.manifestFingerprint || "",
    manifestFrozen: Boolean(campaign.manifestFrozen),
    mappingRevisionStamp: campaign.mappingRevisionStamp || "",
    commissionRevisionStamp: campaign.commissionRevisionStamp || "",
    mappingDocumentStamp: campaign.mappingDocumentStamp || "",
    scopedRevalidation: publicScopedEvidence(campaign.scopedRevalidation),
    scopedEvidenceFingerprint: campaign.scopedEvidenceFingerprint || "",
    batchLimit: campaign.batchLimit || DEFAULT_BATCH_LIMIT,
    frozenConcurrency: 1,
    approvedCount: campaign.approvedCount || 0,
    approvedCreateCount: campaign.approvedCreateCount || 0,
    approvedUpdateCount: campaign.approvedUpdateCount || 0,
    zeroStockCount: campaign.zeroStockCount || 0,
    zeroCommissionCount: campaign.zeroCommissionCount || 0,
    excludedCount: campaign.excludedCount || 0,
    manualReviewCount: campaign.manualReviewCount || 0,
    ownershipRejectionCount: campaign.ownershipRejectionCount || 0,
    ownershipDiagnostics: campaign.ownershipDiagnostics || {},
    exclusionReasons: campaign.exclusionReasons || {},
    blockedCount: campaign.blockedCount || 0,
    unsupportedCount: campaign.unsupportedCount || 0,
    catalogSnapshotId: campaign.catalogSnapshotId || campaign.approvalScope?.catalogSnapshotId || "",
    catalogSnapshotFetchedAt: campaign.catalogSnapshotFetchedAt || extras.catalogSnapshotFetchedAt || null,
    catalogSnapshotFresh: extras.catalogSnapshotFresh === true,
    catalogSnapshotRefreshRequired: extras.catalogSnapshotRefreshRequired === true,
    snapshotRefreshStatus: campaign.snapshotRefreshStatus || "",
    snapshotRefreshError: campaign.snapshotRefreshError || "",
    snapshotRefreshReviewCount: campaign.snapshotRefreshReviewCount || 0,
    snapshotRefreshedAt: campaign.snapshotRefreshedAt || null,
    pendingCount: campaign.pendingCount || 0,
    processingCount: campaign.processingCount || 0,
    createdSuccessCount: campaign.createdSuccessCount || 0,
    updatedSuccessCount: campaign.updatedSuccessCount || 0,
    alreadyMatchingCount: campaign.alreadyMatchingCount || 0,
    cancelledCount: campaign.cancelledCount || 0,
    verifiedCount: campaign.verifiedCount || 0,
    skippedCount: campaign.skippedCount || 0,
    requiresRevalidationCount: campaign.requiresRevalidationCount || 0,
    failedCount: campaign.failedCount || 0,
    reconciliationRequiredCount: campaign.reconciliationRequiredCount || 0,
    quarantinedCount: campaign.quarantinedCount || 0,
    remainingCount: campaign.remainingCount || 0,
    scannedEligibleCount: campaign.scannedEligibleCount || 0,
    lastError: campaign.lastError || "",
    lastSkuNormalized: campaign.lastSkuNormalized || "",
    lastBrownstoreProductId: campaign.lastBrownstoreProductId || "",
    pauseReason: campaign.pauseReason || "",
    createdAt: campaign.createdAt,
    confirmedAt: campaign.confirmedAt,
    startedAt: campaign.startedAt,
    finishedAt: campaign.finishedAt,
    lastActivityAt: campaign.lastActivityAt,
    executionStarted: Boolean(campaign.startedAt),
    confirmationId: campaign.confirmationId || "",
    confirmationConsumedAt: campaign.confirmationConsumedAt,
    currentBatchJobId: campaign.currentBatchJobId || "",
    completedBatchCount: campaign.completedBatchCount || 0,
    rateLimitCooldownUntil: campaign.rateLimitCooldownUntil || null,
    rateLimitRetryAfter: campaign.rateLimitRetryAfter || "",
    scopeFingerprint: campaign.scopeFingerprint || campaign.approvalScope?.scopeFingerprint || "",
    elapsedMs: campaignElapsedMs(campaign),
    estimatedRemainingMs: campaignEstimatedRemainingMs(campaign),
    progressPercentage: campaignProgressPercentage(campaign),
    preparationStats: campaign.preparationStats || {},
    executionStats: campaign.executionStats || {},
    ...extras,
  };
}

function campaignElapsedMs(campaign) {
  if (!campaign?.startedAt) return 0;
  const start = new Date(campaign.startedAt).getTime();
  const end = campaign.finishedAt ? new Date(campaign.finishedAt).getTime() : Date.now();
  return Math.max(0, end - start);
}

function campaignEstimatedRemainingMs(campaign) {
  const remaining = Number(campaign?.pendingCount || 0) + Number(campaign?.processingCount || 0);
  if (!remaining) return 0;
  const average = Number(campaign?.executionStats?.averageItemDurationMs || 0);
  if (average > 0) return Math.round(remaining * average);
  return null;
}

function campaignProgressPercentage(campaign) {
  const approved = Number(campaign?.approvedCount || 0);
  if (!approved) return 0;
  const done =
    Number(campaign?.verifiedCount || 0) +
    Number(campaign?.skippedCount || 0) +
    Number(campaign?.cancelledCount || 0) +
    Number(campaign?.failedCount || 0) +
    Number(campaign?.requiresRevalidationCount || 0) +
    Number(campaign?.reconciliationRequiredCount || 0) +
    Number(campaign?.quarantinedCount || 0);
  return Math.max(0, Math.min(100, Math.round((done / approved) * 100)));
}

async function campaignReconciliationSummary(campaign) {
  if (!campaign?._id) {
    return {
      unresolvedCount: 0,
      quarantinedCount: 0,
      items: [],
      quarantinedItems: [],
      unresolvedWriteLocks: [],
      resumePermitted: false,
      nextRetryAt: campaign?.rateLimitCooldownUntil || null,
    };
  }
  const rows = await GiniChangedSyncCampaignItem.find({
    campaignId: String(campaign._id),
    status: "reconciliation_required",
  })
    .select("sku brownstoreProductId requestedAction status reason verifiedRemoteId")
    .lean();
  const quarantinedRows = await GiniChangedSyncCampaignItem.find({
    campaignId: String(campaign._id),
    status: "quarantined",
  })
    .select("sku brownstoreProductId requestedAction status reason verifiedRemoteId")
    .lean();
  const locks = await listHeldUnresolvedWriteLocks(campaign.merchantId, String(campaign._id));
  const items = rows.map((row) => {
    const reason = String(row.reason || "");
    return {
      sku: row.sku || "",
      brownstoreProductId: row.brownstoreProductId || "",
      requestedAction: row.requestedAction || "",
      status: row.status,
      reason,
      classification: reason === "edge_blocked" || reason === "edge_blocked_read" ? "edge_blocked" : reason,
      exactIdentityVerified: Boolean(row.verifiedRemoteId) && reason === "reconciled_existing_create",
      absenceEstablished: ["verified_absent_retry_safe", "verified_absent_insufficient_retry_evidence", "verified_absent_awaiting_retry_approval"].includes(
        reason
      ),
      retrySafe: reason === "verified_absent_retry_safe" || reason === "verified_unapplied_retry_safe",
    };
  });
  return {
    unresolvedCount: items.length,
    quarantinedCount: quarantinedRows.length,
    items,
    quarantinedItems: quarantinedRows.map((row) => ({
      sku: row.sku || "",
      brownstoreProductId: row.brownstoreProductId || "",
      requestedAction: row.requestedAction || "",
      status: row.status,
      reason: row.reason || "",
      unresolvedWriteLock: locks.some((lock) => normalizeGiniSku(lock.sku) === normalizeGiniSku(row.sku)),
    })),
    unresolvedWriteLocks: locks.map((lock) => ({
      sku: lock.sku || "",
      status: lock.status,
      campaignId: lock.campaignId || "",
      writeRequestCount: lock.writeRequestCount || 0,
      originalRequestStatus: lock.originalRequestStatus || "",
      originalVerificationResult: lock.originalVerificationResult || "",
    })),
    resumePermitted:
      items.length === 0 &&
      ["paused", "interrupted"].includes(campaign.status) &&
      !(campaign.rateLimitCooldownUntil && new Date(campaign.rateLimitCooldownUntil).getTime() > Date.now()),
    nextRetryAt: campaign.rateLimitCooldownUntil || null,
  };
}

function campaignResumeBlockedReason(campaign) {
  if (!campaign) return "";
  if (campaign.status === "cancelled") return "cancelled";
  if ((campaign.reconciliationRequiredCount || 0) > 0 || campaign.status === "reconciliation_required") {
    return "reconciliation_required";
  }
  if (campaign.rateLimitCooldownUntil && new Date(campaign.rateLimitCooldownUntil).getTime() > Date.now()) {
    return "rate_limit_cooldown";
  }
  if (/mapping/i.test(campaign.lastError || "")) return "mapping_changed";
  if (/commission/i.test(campaign.lastError || "")) return "commission_changed";
  return "";
}

function publicItem(row) {
  return {
    id: String(row._id),
    campaignId: row.campaignId,
    brownstoreProductId: row.brownstoreProductId,
    sku: row.sku,
    skuNormalized: row.skuNormalized,
    productType: row.productType,
    requestedAction: row.requestedAction,
    approvedPrice: row.approvedPrice,
    approvedStock: row.approvedStock,
    remoteGiniId: row.remoteGiniId,
    expectedRemoteProductId: row.expectedRemoteProductId,
    expectedVariantIds: row.expectedVariantIds || [],
    variantSkus: row.variantSkus || [],
    sourceFingerprint: row.sourceFingerprint,
    outboundFingerprint: row.outboundFingerprint,
    payloadFingerprint: row.payloadFingerprint,
    commissionPercentage: row.commissionPercentage || 0,
    mappingRevisionStamp: row.mappingRevisionStamp,
    commissionRevisionStamp: row.commissionRevisionStamp,
    remoteVisibility: row.remoteVisibility,
    proposedVisibility: row.proposedVisibility,
    visibilityPolicy: row.visibilityPolicy,
    status: row.status,
    reason: row.reason || "",
  };
}

export async function loadBoundedStampContext(merchantId) {
  const [
    vendorMappings,
    collectionMappings,
    colorMappings,
    sizeMappings,
    variantSkuCount,
    latestVariantSku,
    categorySnapshot,
    rules,
  ] = await Promise.all([
    GiniVendorMapping.find({ merchantId, platform: "gini" }).select("groupKey revision status selectedProductId updatedAt").lean(),
    GiniCollectionMapping.find({ merchantId, platform: "gini" }).lean(),
    GiniColorMapping.find({ merchantId, platform: "gini" }).select("colorKey revision status giniColorValue updatedAt").lean(),
    GiniSizeMapping.find({ merchantId, platform: "gini" }).select("sizeKey revision status giniSizeValue updatedAt").lean(),
    GiniVariantSku.countDocuments({ merchantId, platform: "gini" }),
    GiniVariantSku.findOne({ merchantId, platform: "gini" }).sort({ updatedAt: -1 }).select("updatedAt revision").lean(),
    GiniCategorySnapshot.findOne({ merchantId }).lean(),
    loadGiniCommissionRules({ activeOnly: true }),
  ]);
  const mappingDocumentStamp = fingerprintOf({
    vendors: vendorMappings.map((row) => `${row.groupKey}:${row.revision}:${row.status}:${row.selectedProductId}`).sort(),
    collections: collectionMappings.map((row) => `${row.brownCollectionId}:${row.revision}:${row.status}`).sort(),
    colors: colorMappings.map((row) => `${row.colorKey}:${row.revision}:${row.status}:${row.giniColorValue}`).sort(),
    sizes: sizeMappings.map((row) => `${row.sizeKey}:${row.revision}:${row.status}:${row.giniSizeValue}`).sort(),
    variantSkuCount,
    variantSkuUpdatedAt: latestVariantSku?.updatedAt || "",
    variantSkuRevision: latestVariantSku?.revision || 0,
    taxonomy: categorySnapshot?.refreshedAt || "",
  });
  return {
    merchantId,
    vendorMappings,
    collectionMappings,
    collectionById: new Map(collectionMappings.map((row) => [row.brownCollectionId, row])),
    vendorByKey: new Map(vendorMappings.map((row) => [row.groupKey, row])),
    categorySnapshot,
    mappingDocumentStamp,
    commissionRevisionStamp: commissionRevisionStamp(rules),
  };
}

async function latestChangedPreview(merchantId) {
  return GiniFullSyncPreviewJob.findOne({ merchantId, strategy: "changed" }).sort({ createdAt: -1 }).lean();
}

async function assertLivePreviewStamp(merchantId, job) {
  const previewContext = await loadPreviewContext(merchantId, { liveDuplicateGroups: true });
  if (job.mappingRevisionStamp && job.mappingRevisionStamp !== previewContext.mappingRevisionStamp) {
    fail("This Changed Preview is stale. Run a fresh Changed Preview before campaign preparation.", 409, "stale_preview");
  }
  if (job.commissionRevisionStamp && job.commissionRevisionStamp !== previewContext.commissionRevisionStamp) {
    fail("This Changed Preview is stale. Run a fresh Changed Preview before campaign preparation.", 409, "stale_preview");
  }
}

export async function completedChangedPreview(merchantId) {
  const job = await latestChangedPreview(merchantId);
  if (!job) fail("Run a completed Changed Preview before preparing a Changed Sync campaign.", 409, "preview_missing");
  if (job.stale === true) fail("This Changed Preview is stale. Run a fresh Changed Preview before campaign preparation.", 409, "stale_preview");
  if (!(job.status === "completed" || job.complete === true)) {
    fail("The Changed Preview is incomplete. Incomplete results cannot prepare a campaign.", 409, "preview_incomplete");
  }
  const context = await loadBoundedStampContext(merchantId);
  if (job.commissionRevisionStamp && job.commissionRevisionStamp !== context.commissionRevisionStamp) {
    fail("This Changed Preview is stale. Run a fresh Changed Preview before campaign preparation.", 409, "stale_preview");
  }
  await assertLivePreviewStamp(merchantId, job);
  return { preview: job, context };
}

export async function completedChangedPreviewForCatalog(merchantId) {
  const job = await latestChangedPreview(merchantId);
  if (!job) fail("Run a completed Changed Preview before preparing a Changed Sync campaign.", 409, "preview_missing");
  if (!(job.status === "completed" || job.complete === true)) {
    fail("The Changed Preview is incomplete. Incomplete results cannot prepare a campaign.", 409, "preview_incomplete");
  }
  const snapshot = await loadCompletedCatalogSnapshot(job);
  const context = await loadBoundedStampContext(merchantId);
  if (job.commissionRevisionStamp && job.commissionRevisionStamp !== context.commissionRevisionStamp) {
    fail("Commission changed during campaign preparation.", 409, "stale_preview");
  }
  return { preview: job, context, snapshot };
}

async function completedChangedPreviewForExistingCatalogCampaign(merchantId) {
  const job = await latestChangedPreview(merchantId);
  if (!job) fail("Run a completed Changed Preview before preparing a Changed Sync campaign.", 409, "preview_missing");
  if (!(job.status === "completed" || job.complete === true)) {
    fail("The Changed Preview is incomplete. Incomplete results cannot prepare a campaign.", 409, "preview_incomplete");
  }
  const context = await loadBoundedStampContext(merchantId);
  if (job.commissionRevisionStamp && job.commissionRevisionStamp !== context.commissionRevisionStamp) {
    fail("Commission changed during campaign preparation.", 409, "stale_preview");
  }
  return { preview: job, context };
}

export async function assertCampaignAuthorizationCurrent(campaign, merchantId) {
  const context = await loadBoundedStampContext(merchantId);
  if (isFrozenPilotScope(campaign.approvalScope)) {
    const preview = await candidateChangedPreview(merchantId);
    assertPreviewUsableForScopedPilot(preview);
    if (String(preview._id) !== String(campaign.previewJobId)) {
      fail("This campaign belongs to a previous Changed Preview.", 409, "stale_preview");
    }
    if (campaign.commissionRevisionStamp && campaign.commissionRevisionStamp !== context.commissionRevisionStamp) {
      fail("Commission changed during campaign preparation.", 409, "stale_preview");
    }
    if (campaign.mappingDocumentStamp && campaign.mappingDocumentStamp !== context.mappingDocumentStamp) {
      fail("Mapping changed during campaign preparation.", 409, "stale_preview");
    }
    const { GiniChangedSyncCampaignItem } = await import("../models/GiniChangedSyncCampaignItem.js");
    const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(campaign._id) })
      .select("status")
      .lean();
    const postWrite = items.length > 0 && items.every((item) => item.status === "verified");
    await assertScopedPilotEvidenceCurrent(campaign, {
      mappingDocumentStamp: context.mappingDocumentStamp,
      liveRemoteCheck: isCreatePilotScope(campaign.approvalScope) && !postWrite,
      postCreate: postWrite,
    });
    return { preview, context, scoped: true };
  }
  if (isCatalogCampaignScope(campaign.approvalScope)) {
    const { preview } = await completedChangedPreviewForExistingCatalogCampaign(merchantId);
    if (String(preview._id) !== String(campaign.previewJobId)) {
      fail("This campaign belongs to a previous Changed Preview.", 409, "stale_preview");
    }
    if (campaign.commissionRevisionStamp && campaign.commissionRevisionStamp !== context.commissionRevisionStamp) {
      fail("Commission changed during campaign preparation.", 409, "stale_preview");
    }
    if (campaign.mappingDocumentStamp && campaign.mappingDocumentStamp !== context.mappingDocumentStamp) {
      fail("Mapping changed during campaign preparation.", 409, "stale_preview");
    }
    const snapshot = await loadCampaignCatalogSnapshot(campaign);
    await assertPostAdoptionCatalogReadiness(merchantId, preview, snapshot);
    if (isCatalogScope(campaign.approvalScope)) {
      await assertFreshPreviewAfterSuccessfulCanary(merchantId, preview);
    }
    return { preview, context, snapshot, scoped: false, catalog: true };
  }
  const { preview } = await completedChangedPreview(merchantId);
  assertCampaignStampsCurrent(campaign, preview, context);
  return { preview, context, scoped: false };
}

export function assertCampaignStampsCurrent(campaign, preview, context) {
  if (!preview || preview.stale === true) {
    fail("This Changed Preview is stale. Run a fresh Changed Preview before campaign preparation.", 409, "stale_preview");
  }
  if (String(preview._id) !== String(campaign.previewJobId)) {
    fail("This campaign belongs to a previous Changed Preview.", 409, "stale_preview");
  }
  if (
    campaign.commissionRevisionStamp !== context.commissionRevisionStamp ||
    (preview.commissionRevisionStamp && preview.commissionRevisionStamp !== context.commissionRevisionStamp)
  ) {
    fail("Commission changed during campaign preparation.", 409, "stale_preview");
  }
  if (campaign.mappingDocumentStamp && campaign.mappingDocumentStamp !== context.mappingDocumentStamp) {
    fail("Mapping changed during campaign preparation.", 409, "stale_preview");
  }
  if (campaign.mappingRevisionStamp && preview.mappingRevisionStamp && campaign.mappingRevisionStamp !== preview.mappingRevisionStamp) {
    fail("Mapping changed during campaign preparation.", 409, "stale_preview");
  }
}

async function latestCampaign(merchantId) {
  return GiniChangedSyncCampaign.findOne({ merchantId }).sort({ createdAt: -1 }).lean();
}

async function touchCampaign(campaignId, patch = {}) {
  const now = new Date();
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    { $set: { heartbeatAt: now, lastActivityAt: now, ...patch } }
  );
}

export async function recountCampaign(campaignId) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!campaign) return null;
  const match = { campaignId: String(campaignId), merchantId: campaign.merchantId };
  const [
    approvedCount,
    approvedCreateCount,
    approvedUpdateCount,
    zeroStockCount,
    zeroCommissionCount,
    pendingCount,
    processingCount,
    createdSuccessCount,
    updatedSuccessCount,
    alreadyMatchingCount,
    cancelledCount,
    verifiedCount,
    skippedCount,
    requiresRevalidationCount,
    failedCount,
    reconciliationRequiredCount,
    quarantinedCount,
  ] = await Promise.all([
    GiniChangedSyncCampaignItem.countDocuments(match),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, requestedAction: { $regex: "^READY_TO_CREATE" } }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, requestedAction: { $regex: "^READY_TO_UPDATE" } }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, approvedStock: 0 }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, commissionPercentage: 0 }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "pending" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "processing" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "verified", requestedAction: { $regex: "^READY_TO_CREATE" } }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "verified", requestedAction: { $regex: "^READY_TO_UPDATE" } }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "skipped", reason: "already_up_to_date" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "cancelled" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "verified" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "skipped" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "requires_revalidation" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "failed" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "reconciliation_required" }),
    GiniChangedSyncCampaignItem.countDocuments({ ...match, status: "quarantined" }),
  ]);
  const remainingCount = pendingCount + processingCount + requiresRevalidationCount;
  const patch = {
    approvedCount,
    approvedCreateCount,
    approvedUpdateCount,
    zeroStockCount,
    zeroCommissionCount,
    pendingCount,
    processingCount,
    createdSuccessCount,
    updatedSuccessCount,
    alreadyMatchingCount,
    cancelledCount,
    verifiedCount,
    skippedCount,
    requiresRevalidationCount,
    failedCount,
    reconciliationRequiredCount,
    quarantinedCount,
    remainingCount,
  };
  await GiniChangedSyncCampaign.updateOne({ _id: campaignId }, { $set: patch });
  return patch;
}

export async function freezeManifest(campaignId) {
  const cursor = GiniChangedSyncCampaignItem.find({ campaignId: String(campaignId) })
    .select("payloadFingerprint skuNormalized brownstoreProductId")
    .sort({ skuNormalized: 1, brownstoreProductId: 1 })
    .lean()
    .cursor();
  const hash = crypto.createHash("sha256");
  let count = 0;
  for await (const row of cursor) {
    hash.update(String(row.payloadFingerprint || ""));
    hash.update("|");
    count += 1;
  }
  return { fingerprint: hash.digest("hex"), count };
}

async function verifiedIdsForPage(merchantId, previewJobId, productIds) {
  preparationStats.maxVerifiedLookupIds = Math.max(preparationStats.maxVerifiedLookupIds, productIds.length);
  if (!productIds.length) return new Set();
  const [syncItems, campaignItems] = await Promise.all([
    GiniFullSyncItem.find({
      merchantId,
      previewJobId: String(previewJobId),
      brownstoreProductId: { $in: productIds },
      status: { $in: VERIFIED_ITEM_STATUSES },
    })
      .select("brownstoreProductId")
      .lean(),
    GiniChangedSyncCampaignItem.find({
      merchantId,
      previewJobId: String(previewJobId),
      brownstoreProductId: { $in: productIds },
      status: { $in: VERIFIED_CAMPAIGN_ITEM_STATUSES },
    })
      .select("brownstoreProductId")
      .lean(),
  ]);
  return new Set([...syncItems, ...campaignItems].map((row) => String(row.brownstoreProductId)));
}

async function identitiesForPage(merchantId, productIds, rawSkus) {
  preparationStats.maxIdentityLookupIds = Math.max(preparationStats.maxIdentityLookupIds, productIds.length);
  if (!productIds.length) return [];
  return GiniProductIdentity.find({
    merchantId,
    $or: [{ brownstoreProductId: { $in: productIds } }, { sku: { $in: rawSkus } }],
  })
    .select("brownstoreProductId giniProductId sku variants")
    .lean();
}

async function productsForPage(productIds) {
  if (!productIds.length) return [];
  return Product.find({ _id: { $in: productIds } }).select(PRODUCT_SELECT).lean();
}

async function duplicateOwnersForPage(pageProducts) {
  const rawSkus = [];
  const itemCodes = [];
  for (const product of pageProducts) {
    if (product.itemCode) itemCodes.push(String(product.itemCode));
    if (product.sku) itemCodes.push(String(product.sku));
    for (const entry of collectProductSkuEntries(product)) rawSkus.push(entry.raw);
  }
  const uniqueRaw = [...new Set(rawSkus.filter(Boolean))];
  const uniqueCodes = [...new Set(itemCodes.filter(Boolean))];
  if (!uniqueCodes.length) {
    preparationStats.maxProductsLoaded = Math.max(preparationStats.maxProductsLoaded, pageProducts.length);
    return { products: pageProducts, rawSkus: uniqueRaw };
  }
  const extras = await Product.find({ itemCode: { $in: uniqueCodes } }).select(PRODUCT_SELECT).lean();
  const byId = new Map(pageProducts.map((row) => [String(row._id), row]));
  for (const row of extras) byId.set(String(row._id), row);
  const products = [...byId.values()];
  preparationStats.maxProductsLoaded = Math.max(preparationStats.maxProductsLoaded, products.length);
  return { products, rawSkus: uniqueRaw };
}

function groupsByKeyFromProducts(products) {
  const owners = new Map();
  for (const product of products) {
    const productId = String(product._id);
    for (const entry of collectProductSkuEntries(product)) {
      const list = owners.get(entry.key) || [];
      if (!list.includes(productId)) list.push(productId);
      owners.set(entry.key, list);
    }
  }
  const groupsByKey = new Map();
  for (const [key, ids] of owners.entries()) {
    if (ids.length > 1) groupsByKey.set(key, { groupKey: key, productIds: ids, candidateCount: ids.length });
  }
  return groupsByKey;
}

async function pageProtectionContext(merchantId, pageProducts, stampContext) {
  const { products, rawSkus } = await duplicateOwnersForPage(pageProducts);
  const keys = [...new Set(products.flatMap((product) => collectProductSkuEntries(product).map((entry) => entry.key)))];
  const productIds = pageProducts.map((row) => String(row._id));
  const [identities, variantSkus, auditJob, live] = await Promise.all([
    identitiesForPage(merchantId, productIds, rawSkus),
    rawSkus.length
      ? GiniVariantSku.find({
          merchantId,
          platform: "gini",
          $or: [{ productId: { $in: productIds } }, { approvedSku: { $in: rawSkus } }],
        })
          .select("productId approvedSku candidateSku")
          .lean()
      : [],
    GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).select("_id").lean(),
    loadLiveVendorMappingContext(merchantId),
  ]);
  const auditRows =
    auditJob?._id && keys.length
      ? await GiniCatalogAuditProduct.find({
          merchantId,
          auditId: String(auditJob._id),
          skuNormalized: { $in: keys },
        })
          .select("sku skuNormalized variantSkus brownstoreProductId variantStatus")
          .lean()
      : [];
  return {
    productsById: new Map(pageProducts.map((row) => [String(row._id), row])),
    identitiesByProduct: new Map(identities.map((row) => [String(row.brownstoreProductId), row])),
    identityBySku: live.identityBySku,
    variantSkus,
    auditRows,
    groupsByKey: live.groupsByKey,
    vendorByKey: live.vendorByKey,
    collectionById: stampContext.collectionById,
    categorySnapshot: stampContext.categorySnapshot,
  };
}

function collectionStillValid(product, context) {
  const stored = collectionEligibility(product, context);
  if (!stored.eligible) return stored;
  const collectionId = String(product?.collectionName?._id || "").trim();
  const mapping = context.collectionById.get(collectionId);
  const source = {
    collectionId,
    categoryId: String(product?.category?._id || mapping?.brownCategoryId || ""),
    subcategoryId: String(product?.subCategory?._id || mapping?.brownSubcategoryId || ""),
    mixedHierarchy: false,
  };
  const inspected = inspectCollectionMapping(mapping, source, context.categorySnapshot);
  if (!inspected.eligible) {
    return { eligible: false, reason: inspected.reasons[0] || "stale_collection_mapping" };
  }
  return stored;
}

function outboundSkuConflict(row, product, context) {
  const productId = String(product._id);
  const skus = outboundSkus(row);
  for (const raw of skus.all) {
    const key = normalizeGiniSku(raw);
    const identity = context.identityBySku.get(key);
    if (identity && String(identity.brownstoreProductId) !== productId) return "local_identity_sku";
    const variantOwner = context.variantSkus.find(
      (item) =>
        String(item.productId) !== productId &&
        (normalizeGiniSku(item.approvedSku) === key || normalizeGiniSku(item.candidateSku) === key)
    );
    if (variantOwner) return "local_variant_sku";
    const auditOwners = context.auditRows.filter((item) => normalizeGiniSku(item.skuNormalized || item.sku) === key);
    if (auditOwners.some((item) => item.brownstoreProductId && String(item.brownstoreProductId) !== productId)) {
      return "audit_sku";
    }
  }
  return "";
}

function skuRowsForItem(campaign, item) {
  const skuRows = [];
  const parentKey = normalizeGiniSku(item.sku);
  if (parentKey) {
    skuRows.push({
      merchantId: campaign.merchantId,
      campaignId: String(campaign._id),
      skuNormalized: parentKey,
      rawSku: item.sku,
      brownstoreProductId: item.brownstoreProductId,
      kind: "parent",
    });
  }
  for (const raw of item.variantSkus || []) {
    const key = normalizeGiniSku(raw);
    if (!key) continue;
    skuRows.push({
      merchantId: campaign.merchantId,
      campaignId: String(campaign._id),
      skuNormalized: key,
      rawSku: raw,
      brownstoreProductId: item.brownstoreProductId,
      kind: "variant",
    });
  }
  if (!skuRows.length) fail("A campaign item is missing an outbound SKU.", 409, "missing_sku");
  return skuRows;
}

async function reserveSkusForPage(campaign, items) {
  const skuRows = items.flatMap((item) => skuRowsForItem(campaign, item));
  const seen = new Set();
  for (const row of skuRows) {
    if (seen.has(row.skuNormalized)) {
      fail("This campaign contains conflicting outbound SKUs. Conflicting candidates were blocked before confirmation.", 409, "duplicate_campaign_sku");
    }
    seen.add(row.skuNormalized);
  }
  try {
    await GiniChangedSyncCampaignSku.insertMany(skuRows, { ordered: true });
  } catch (err) {
    if (err?.code === 11000) {
      fail("This campaign contains conflicting outbound SKUs. Conflicting candidates were blocked before confirmation.", 409, "duplicate_campaign_sku");
    }
    throw err;
  }
}

async function evaluateCandidate(row, { product, identity, snapshot, adoption, verified, context, campaign, exclusionContext = null }) {
  if (verified) return { include: false, reason: "already_verified_for_preview" };
  if (!product) return { include: false, reason: "missing_source_product" };
  if (isAnyOperationallyExcludedSku([row.sku, ...outboundSkus(row).variants])) {
    return { include: false, reason: "operational_sku_excluded" };
  }
  for (const sku of outboundSkus(row).all) {
    const lockedSku = await findHeldUnresolvedWriteLock(campaign.merchantId || row.merchantId, sku);
    if (lockedSku) return { include: false, reason: "unresolved_write_lock", manualReview: true };
  }
  const { rejectedAdoptionExclusionMatch } = await import("./giniAdoptionCompletionReview.js");
  const rejected = await rejectedAdoptionExclusionMatch(
    campaign.merchantId || row.merchantId,
    {
      productId: String(row.brownstoreProductId || product?._id || ""),
      sku: row.sku,
      remoteGiniId: row.remoteGiniId || identity?.giniProductId || "",
    },
    exclusionContext
  );
  if (rejected.excluded) return { include: false, reason: "adoption_rejected_excluded" };
  const pilot = evaluatePilotCandidate(row, {
    product,
    identity,
    snapshot,
    adoption,
    scope: campaign.approvalScope || {},
  });
  if (!pilot.ok) {
    if (pilot.reason === "stale_adoption_evidence") {
      const allowed = await identityOnlyAdoptionAllowedLive(adoption, identity, {
        productId: String(row.brownstoreProductId || product?._id || ""),
        sku: String(row.sku || ""),
      });
      if (!allowed.ok) return { include: false, reason: allowed.reason || "stale_adoption_evidence" };
    } else {
      return { include: false, reason: pilot.reason };
    }
  }
  const liveFingerprint = sourceFingerprint(product);
  const previousSku = String(row.freshness?.effectiveSku || row.sku || "");
  if (
    (row.sourceFingerprint && row.sourceFingerprint !== liveFingerprint) ||
    (previousSku && previousSku !== effectiveParentSku(product))
  ) {
    return { include: false, reason: "source_changed" };
  }
  if (row.proposedPrice == null || row.proposedStock == null || !Number.isFinite(Number(row.proposedPrice)) || !Number.isFinite(Number(row.proposedStock))) {
    return { include: false, reason: "invalid_approved_values" };
  }
  const vendor = vendorEligibility(product, context);
  if (!vendor.eligible) return { include: false, reason: vendor.reason || "vendor_blocked" };
  const collection = collectionStillValid(product, context);
  if (!collection.eligible) return { include: false, reason: collection.reason || "unmapped_collection" };
  const skuConflict = outboundSkuConflict(row, product, context);
  if (skuConflict) return { include: false, reason: skuConflict };
  const action = String(row.proposedAction || "");
  if (action.startsWith("READY_TO_CREATE") && identity) {
    return { include: false, reason: "stale_create_identity" };
  }
  if (action.startsWith("READY_TO_UPDATE") && identity && row.remoteGiniId && String(identity.giniProductId) !== String(row.remoteGiniId)) {
    return { include: false, reason: "identity_mismatch" };
  }
  const skus = outboundSkus(row);
  const item = {
    brownstoreProductId: String(row.brownstoreProductId),
    previewResultId: String(row._id),
    sku: String(row.sku || ""),
    skuNormalized: normalizeGiniSku(row.sku),
    productType: row.productType || "simple",
    requestedAction: action,
    approvedPrice: row.proposedPrice,
    approvedStock: row.proposedStock,
    remoteGiniId: row.remoteGiniId || identity?.giniProductId || "",
    expectedRemoteProductId: row.remoteGiniId || identity?.giniProductId || "",
    expectedVariantIds: (identity?.variants || []).map((entry) => String(entry.giniVariantId || "")).filter(Boolean),
    variantSkus: skus.variants,
    sourceFingerprint: liveFingerprint,
    outboundFingerprint: row.outboundFingerprint || "",
    commissionPercentage: Number(row.commissionPercentage || 0),
    commissionRevisionStamp: campaign.commissionRevisionStamp,
    mappingRevisionStamp: campaign.mappingRevisionStamp,
    commissionRule: row.commissionRule || null,
    remoteVisibility: row.remoteVisibility,
    proposedVisibility: derivedProposedVisibility(row),
    visibilityPolicy: action.startsWith("READY_TO_CREATE") ? "create_hidden" : "preserve_existing",
    verificationEvidence:
      adoption && (!snapshot || snapshot.status !== "verified")
        ? {
            identityOnlyBaseline: adoption.result === "identity_only",
            baselineAdoptionId: String(adoption._id),
            adoptedGiniProductId: String(adoption.giniProductId || ""),
            adoptedRemotePrice: adoption.remotePrice,
            adoptedRemoteStock: adoption.remoteStock,
            adoptedRemoteVisibility: adoption.remoteVisibility,
            adoptedVerifiedAt: adoption.verifiedAt || adoption.adoptedAt,
            approvedPrice: row.proposedPrice,
            approvedStock: row.proposedStock,
          }
        : {},
    status: "pending",
  };
  item.payloadFingerprint = payloadFingerprint(item);
  return { include: true, item };
}

async function prepareScopedPilotCampaign(campaignId) {
  const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!live) return;
  const context = await loadBoundedStampContext(live.merchantId);
  const scoped = await revalidateScopedPilot({
    merchantId: live.merchantId,
    scope: live.approvalScope,
    previewJobId: live.previewJobId,
    mappingDocumentStamp: context.mappingDocumentStamp,
  });
  const pendingItems = [];
  const { loadRejectedAdoptionExclusionContext } = await import("./giniAdoptionCompletionReview.js");
  const exclusionContext = await loadRejectedAdoptionExclusionContext(live.merchantId);
  for (const pair of scoped.livePairs) {
    const freshRow = {
      ...pair.local,
      ...pair.remote,
      _id: pair.previewResultId,
      brownstoreProductId: pair.productId,
      sku: pair.sku,
      sourceFingerprint: pair.sourceFingerprint,
      outboundFingerprint: pair.outboundFingerprint,
      proposedPrice: pair.approvedPrice,
      proposedStock: pair.approvedStock,
      proposedAction: pair.operation,
      freshness: {
        ...(pair.local.freshness || {}),
        sourceFingerprint: pair.sourceFingerprint,
        effectiveSku: pair.sku,
        vendorMappingRevision: pair.scopedMappingStamp,
        commissionRuleState: pair.commissionRevisionStamp,
      },
      stale: false,
    };
    const snapshots = isFrozenPilotScope(live.approvalScope) ? await snapshotsForPage(live.merchantId, [pair.productId]) : new Map();
    const adoptions = isPilotScope(live.approvalScope) ? await adoptionsForPage(live.merchantId, [pair.productId]) : new Map();
    const pageProducts = await productsForPage([pair.productId]);
    const protection = await pageProtectionContext(live.merchantId, pageProducts, context);
    const decision = await evaluateCandidate(freshRow, {
      product: protection.productsById.get(pair.productId) || pair.product,
      identity: protection.identitiesByProduct.get(pair.productId) || null,
      snapshot: snapshots.get(pair.productId) || null,
      adoption: adoptions.get(pair.productId) || null,
      verified: false,
      context: protection,
      campaign: {
        ...live,
        mappingRevisionStamp: pair.scopedMappingStamp,
        commissionRevisionStamp: pair.commissionRevisionStamp,
      },
      exclusionContext,
    });
    if (!decision.include) {
      fail("The selected pilot product is not eligible for the approved scoped operation.", 409, decision.reason || "scoped_pilot_ineligible");
    }
    decision.item.mappingRevisionStamp = pair.scopedMappingStamp;
    decision.item.commissionRevisionStamp = pair.commissionRevisionStamp;
    decision.item.verificationEvidence = {
      ...(decision.item.verificationEvidence || {}),
      scopedPilot: true,
      scopedMappingStamp: pair.scopedMappingStamp,
      commissionRevisionStamp: pair.commissionRevisionStamp,
      mappingDocumentStamp: context.mappingDocumentStamp,
      sourceFingerprint: pair.sourceFingerprint,
    };
    decision.item.payloadFingerprint = payloadFingerprint(decision.item);
    pendingItems.push({
      merchantId: live.merchantId,
      campaignId: String(live._id),
      previewJobId: live.previewJobId,
      ...decision.item,
    });
  }
  if (pendingItems.length) {
    await GiniChangedSyncCampaignItem.insertMany(pendingItems, { ordered: true });
    await reserveSkusForPage(live, pendingItems);
  }
  const created = pendingItems.filter((item) => String(item.requestedAction || "").startsWith("READY_TO_CREATE")).length;
  const updated = pendingItems.filter((item) => String(item.requestedAction || "").startsWith("READY_TO_UPDATE")).length;
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    {
      $set: {
        heartbeatAt: new Date(),
        lastActivityAt: new Date(),
        mappingRevisionStamp: scoped.evidence.pairs[0]?.scopedMappingStamp || live.mappingRevisionStamp,
        commissionRevisionStamp: scoped.evidence.commissionRevisionStamp,
        mappingDocumentStamp: context.mappingDocumentStamp,
        scopedRevalidation: scoped.evidence,
        scopedEvidenceFingerprint: scoped.evidence.evidenceFingerprint,
        scannedEligibleCount: pendingItems.length,
        excludedCount: 0,
        approvedCount: pendingItems.length,
        approvedCreateCount: created,
        approvedUpdateCount: updated,
        zeroStockCount: pendingItems.filter((item) => Number(item.approvedStock) === 0).length,
        zeroCommissionCount: pendingItems.filter((item) => Number(item.commissionPercentage || 0) === 0).length,
        pendingCount: pendingItems.length,
        remainingCount: pendingItems.length,
      },
    }
  );
}

async function insertCatalogItems(live, pendingItems) {
  if (!pendingItems.length) return;
  try {
    await GiniChangedSyncCampaignItem.insertMany(pendingItems, { ordered: false });
  } catch (err) {
    if (err?.code !== 11000 && err?.writeErrors?.every((entry) => entry.code === 11000) !== true) throw err;
  }
  await reserveSkusForPage(live, pendingItems);
  preparationStats.itemsInserted += pendingItems.length;
}

async function scanCatalogCandidates(live, { collectOnly = false, allowedIds = null } = {}) {
  const previewContext = await loadCatalogPreviewContext(live.merchantId);
  await primeUnresolvedCreateEvidenceCache(live.merchantId);
  const { loadRejectedAdoptionExclusionContext } = await import("./giniAdoptionCompletionReview.js");
  const exclusionContext = await loadRejectedAdoptionExclusionContext(live.merchantId);
  const collected = [];
  const resumeFromCheckpoint = Boolean(live.lastSkuNormalized || live.lastBrownstoreProductId);
  const ownershipDiagnostics = resumeFromCheckpoint
    ? restoreOwnershipDiagnostics(live.ownershipDiagnostics)
    : emptyOwnershipDiagnostics();
  const exclusionReasons = resumeFromCheckpoint ? { ...(live.exclusionReasons || {}) } : {};
  let cursor = { lastSkuNormalized: live.lastSkuNormalized || "", lastBrownstoreProductId: live.lastBrownstoreProductId || "" };
  if (!collectOnly && resumeFromCheckpoint) await recountCampaign(live._id);
  try {
  while (true) {
    const current = await GiniChangedSyncCampaign.findById(live._id).lean();
    if (!current) return collected;
    if (current.cancelRequested) {
      await touchCampaign(live._id, {
        status: "cancelled",
        manifestFrozen: false,
        finishedAt: new Date(),
        lastError: "Campaign preparation was cancelled.",
      });
      return collected;
    }
    if (typeof preparationGate === "function") {
      const gate = await preparationGate(current);
      if (gate === "interrupt") {
        await touchCampaign(live._id, {
          status: "interrupted",
          lastError: "Campaign preparation was interrupted.",
          manifestFrozen: false,
        });
        return collected;
      }
    }
    const rows = await GiniFullSyncPreviewResult.find(
      cursorFilter(eligiblePreviewFilter(live.merchantId, live.previewJobId, { catalog: true }), cursor)
    )
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .limit(PAGE_SIZE)
      .lean();
    preparationStats.pagesRead += 1;
    preparationStats.maxPageSize = Math.max(preparationStats.maxPageSize, rows.length);
    if (!rows.length) break;
    const productIds = rows.map((row) => String(row.brownstoreProductId));
    preparationStats.eligibleRowsSeen += rows.length;
    const collectedAtPageStart = collected.length;
    try {
    const pageProducts = await productsForPage(productIds);
    const protection = await pageProtectionContext(live.merchantId, pageProducts, {
      collectionById: previewContext.eligibility?.collectionById || new Map(),
      categorySnapshot: previewContext.categorySnapshot,
    });
    await refreshPreviewEligibilityFromLive(live.merchantId, previewContext);
    const catalogContext = await catalogPageContext(
      live.merchantId,
      live.catalogSnapshotId || live.approvalScope?.catalogSnapshotId,
      pageProducts
    );
    const verified = await verifiedIdsForPage(live.merchantId, live.previewJobId, productIds);
    let excluded = 0;
    let manualReview = 0;
    let ownershipRejected = 0;
    const pendingItems = [];
    const pageOwnership = restoreOwnershipDiagnostics(ownershipDiagnostics);
    const pageExclusions = { ...exclusionReasons };
    for (const row of rows) {
      const productId = String(row.brownstoreProductId);
      if (allowedIds && !allowedIds.has(productId)) continue;
      const identity = catalogContext.identitiesByProduct.get(productId) || protection.identitiesByProduct.get(productId) || null;
      const snapshot = catalogContext.snapshots.get(productId) || null;
      if (String(row.proposedAction || "") === "READY_TO_UPDATE_SIMPLE") {
        pageOwnership.checkedUpdates += 1;
        if (!identity?.giniProductId) pageOwnership.noIdentity += 1;
        else {
          pageOwnership.withIdentity += 1;
          if (row.remoteGiniId && String(identity.giniProductId) === String(row.remoteGiniId)) {
            pageOwnership.matchingRemoteId += 1;
          }
          if (snapshot?.status === "verified" && String(snapshot.giniProductId || "") === String(identity.giniProductId)) {
            pageOwnership.matchingVerifiedSnapshot += 1;
          }
        }
      }
      if (verified.has(productId)) {
        excluded += 1;
        bumpReason(pageExclusions, "already_verified_for_preview");
        continue;
      }
      const product = protection.productsById.get(productId) || null;
      const decision = await evaluateCatalogCandidate({
        merchantId: live.merchantId,
        row,
        product,
        previewContext,
        pageContext: catalogContext,
        mappingDocumentStamp: live.mappingDocumentStamp,
        campaign: live,
        exclusionContext,
      });
      if (!decision.include) {
        excluded += 1;
        bumpReason(pageExclusions, decision.reason);
        if (decision.manualReview || isManualReviewReason(decision.reason)) manualReview += 1;
        if (OWNERSHIP_REJECTION_REASONS.has(String(decision.reason || ""))) {
          ownershipRejected += 1;
          pageOwnership.ownershipRejections += 1;
          bumpReason(pageOwnership.reasons, decision.reason);
        }
        continue;
      }
      const vendor = vendorEligibility(product, protection);
      if (!vendor.eligible) {
        excluded += 1;
        bumpReason(pageExclusions, vendor.reason || "vendor_blocked");
        continue;
      }
      const collection = collectionStillValid(product, protection);
      if (!collection.eligible) {
        excluded += 1;
        bumpReason(pageExclusions, collection.reason || "unmapped_collection");
        continue;
      }
      const skuConflict = outboundSkuConflict(row, product, protection);
      if (skuConflict) {
        excluded += 1;
        bumpReason(pageExclusions, skuConflict);
        if (isManualReviewReason(skuConflict) || skuConflict.includes("sku")) manualReview += 1;
        continue;
      }
      const item = {
        merchantId: live.merchantId,
        campaignId: String(live._id),
        previewJobId: live.previewJobId,
        mappingDocumentStamp: live.mappingDocumentStamp,
        ...decision.item,
      };
      item.payloadFingerprint = payloadFingerprint(item);
      if (collectOnly) {
        const isCreate = String(item.requestedAction || "").startsWith("READY_TO_CREATE");
        const creates = collected.filter((row) => String(row.requestedAction).startsWith("READY_TO_CREATE")).length;
        const updates = collected.filter((row) => String(row.requestedAction).startsWith("READY_TO_UPDATE")).length;
        if (isCreate && creates >= CATALOG_CANARY_MAX_PARENT_PRODUCTS) continue;
        if (!isCreate && updates >= CATALOG_CANARY_MAX_PARENT_PRODUCTS) continue;
        collected.push(item);
        if (isCreate) pageOwnership.eligibleCreates += 1;
        else pageOwnership.eligibleUpdates += 1;
      } else {
        pendingItems.push(item);
        if (String(item.requestedAction || "").startsWith("READY_TO_CREATE")) pageOwnership.eligibleCreates += 1;
        else pageOwnership.eligibleUpdates += 1;
      }
    }
    if (!collectOnly && pendingItems.length) await insertCatalogItems(live, pendingItems);
    const last = rows[rows.length - 1];
    cursor = {
      lastSkuNormalized: last.skuNormalized || "",
      lastBrownstoreProductId: String(last.brownstoreProductId),
    };
    Object.assign(ownershipDiagnostics, pageOwnership);
    Object.keys(exclusionReasons).forEach((key) => delete exclusionReasons[key]);
    Object.assign(exclusionReasons, pageExclusions);
    const recounted = collectOnly ? null : await recountCampaign(live._id);
    await GiniChangedSyncCampaign.updateOne(
      { _id: live._id },
      {
        $set: {
          heartbeatAt: new Date(),
          lastActivityAt: new Date(),
          lastSkuNormalized: cursor.lastSkuNormalized,
          lastBrownstoreProductId: cursor.lastBrownstoreProductId,
          ownershipDiagnostics,
          exclusionReasons,
          ...(recounted
            ? {
                approvedCount: recounted.approvedCount,
                approvedCreateCount: recounted.approvedCreateCount,
                approvedUpdateCount: recounted.approvedUpdateCount,
                zeroStockCount: recounted.zeroStockCount,
                zeroCommissionCount: recounted.zeroCommissionCount,
                pendingCount: recounted.pendingCount,
                remainingCount: recounted.remainingCount,
              }
            : {}),
        },
        $inc: {
          scannedEligibleCount: rows.length,
          excludedCount: excluded,
          manualReviewCount: manualReview,
          ownershipRejectionCount: ownershipRejected,
        },
      }
    );
    if (collectOnly && isCatalogCanaryScope(live.approvalScope)) {
      const creates = collected.filter((item) => String(item.requestedAction).startsWith("READY_TO_CREATE"));
      const updates = collected.filter((item) => String(item.requestedAction).startsWith("READY_TO_UPDATE"));
      if (creates.length >= 10 && updates.length >= 10) break;
    }
    } catch (err) {
      collected.length = collectedAtPageStart;
      if (!isPreparationRateLimited(err)) throw err;
      const waited = await waitForPreparationRateLimit(live._id, err);
      if (waited === "cancelled") {
        await touchCampaign(live._id, {
          status: "cancelled",
          manifestFrozen: false,
          finishedAt: new Date(),
          lastError: "Campaign preparation was cancelled.",
        });
        return collected;
      }
      if (waited !== "retry") return collected;
    }
  }
  return collected;
  } finally {
    clearUnresolvedCreateEvidenceCache();
  }
}

async function prepareCatalogCampaign(campaignId) {
  const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!live) return;
  const { preview, context, snapshot } = await completedChangedPreviewForCatalog(live.merchantId);
  await assertPostAdoptionCatalogReadiness(live.merchantId, preview, snapshot);
  if (String(preview._id) !== String(live.previewJobId)) {
    fail("This campaign belongs to a previous Changed Preview.", 409, "stale_preview");
  }
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    {
      $set: {
        catalogSnapshotId: String(snapshot._id),
        mappingDocumentStamp: context.mappingDocumentStamp,
        commissionRevisionStamp: context.commissionRevisionStamp,
        approvalScope: {
          ...(live.approvalScope || {}),
          catalogSnapshotId: String(snapshot._id),
        },
      },
    }
  );
  const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (isCatalogCanaryScope(campaign.approvalScope)) {
    await GiniChangedSyncCampaignItem.deleteMany({ campaignId: String(campaignId), status: "pending" });
    await GiniChangedSyncCampaignSku.deleteMany({ campaignId: String(campaignId) });
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      {
        $set: {
          lastSkuNormalized: "",
          lastBrownstoreProductId: "",
          scannedEligibleCount: 0,
          excludedCount: 0,
          manualReviewCount: 0,
          ownershipRejectionCount: 0,
          approvedCount: 0,
          approvedCreateCount: 0,
          approvedUpdateCount: 0,
          pendingCount: 0,
          remainingCount: 0,
          ownershipDiagnostics: {},
          exclusionReasons: {},
        },
      }
    );
    const canaryCampaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
    const collected = await scanCatalogCandidates(canaryCampaign, { collectOnly: true });
    const afterCollect = await GiniChangedSyncCampaign.findById(campaignId).lean();
    if (!afterCollect || ["cancelled", "interrupted"].includes(afterCollect.status)) return;
    const creates = collected.filter((item) => String(item.requestedAction).startsWith("READY_TO_CREATE"));
    const updates = collected.filter((item) => String(item.requestedAction).startsWith("READY_TO_UPDATE"));
    if (creates.length < 5 || updates.length < 5) {
      const diagnostics = afterCollect?.ownershipDiagnostics || {};
      fail(
        `The mixed catalog canary requires exactly 5 eligible simple creates and 5 eligible simple updates. Eligible creates: ${creates.length}. Eligible updates: ${updates.length}. Ownership rejections: ${afterCollect?.ownershipRejectionCount || diagnostics.ownershipRejections || 0}. Checked updates: ${diagnostics.checkedUpdates || 0}. Updates without identity: ${diagnostics.noIdentity || 0}.`,
        409,
        "catalog_canary_exact_mix_required"
      );
    }
    const selected = selectCanaryItems(creates, updates);
    const allowedIds = new Set(selected.map((item) => String(item.brownstoreProductId)));
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      {
        $set: {
          lastSkuNormalized: "",
          lastBrownstoreProductId: "",
          scannedEligibleCount: 0,
          excludedCount: 0,
          manualReviewCount: 0,
          ownershipRejectionCount: 0,
          ownershipDiagnostics: {},
          exclusionReasons: {},
        },
      }
    );
    const refreshed = await GiniChangedSyncCampaign.findById(campaignId).lean();
    await scanCatalogCandidates(refreshed, { allowedIds });
    return;
  }
  await scanCatalogCandidates(campaign);
}

async function runPreparation(campaignId) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId);
  if (!campaign) return;
  preparationStats = emptyPreparationStats();
  try {
    await touchCampaign(campaignId, { status: "preparing", lastError: "" });
    if (campaign.rateLimitCooldownUntil && new Date(campaign.rateLimitCooldownUntil).getTime() > Date.now()) {
      const remainingMs = new Date(campaign.rateLimitCooldownUntil).getTime() - Date.now();
      const waited = await waitForPreparationRateLimit(campaignId, {
        retryAfter: String(Math.max(1, Math.ceil(remainingMs / 1000))),
      });
      if (waited === "cancelled") {
        await touchCampaign(campaignId, {
          status: "cancelled",
          manifestFrozen: false,
          finishedAt: new Date(),
          lastError: "Campaign preparation was cancelled.",
        });
        return;
      }
    }
    if (isCatalogCampaignScope(campaign.approvalScope)) {
      await prepareCatalogCampaign(campaignId);
      const afterCatalog = await GiniChangedSyncCampaign.findById(campaignId).lean();
      if (!afterCatalog || ["cancelled", "interrupted"].includes(afterCatalog.status)) return;
      const frozen = await freezeManifest(campaignId);
      const counts = await recountCampaign(campaignId);
      const preparedCampaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
      if (!counts?.approvedCount) {
        fail("The current Changed Preview has no eligible changed products.", 409, "no_eligible_products");
      }
      if (frozen.count !== counts.approvedCount) {
        fail("The campaign manifest is incomplete and cannot be frozen.", 409, "partial_manifest");
      }
      if (isCatalogCanaryScope(preparedCampaign?.approvalScope) && counts.approvedCount > 10) {
        fail("The mixed catalog canary cannot exceed 10 parent products.", 409, "catalog_canary_limit");
      }
      if (
        isCatalogCanaryScope(preparedCampaign?.approvalScope) &&
        (counts.approvedCount !== 10 || counts.approvedCreateCount !== 5 || counts.approvedUpdateCount !== 5)
      ) {
        fail(
          `The mixed catalog canary requires exactly 5 eligible simple creates and 5 eligible simple updates. Approved creates: ${counts.approvedCreateCount || 0}. Approved updates: ${counts.approvedUpdateCount || 0}.`,
          409,
          "catalog_canary_exact_mix_required"
        );
      }
      if (isCatalogScope(preparedCampaign?.approvalScope)) {
        const latestPreview = await GiniFullSyncPreviewJob.findById(preparedCampaign.previewJobId).lean();
        await assertFreshPreviewAfterSuccessfulCanary(preparedCampaign.merchantId, latestPreview);
      }
      await touchCampaign(campaignId, {
        status: "prepared",
        manifestFrozen: true,
        manifestFingerprint: frozen.fingerprint,
        scopeFingerprint: preparedCampaign?.approvalScope?.scopeFingerprint || "",
        catalogSnapshotId: preparedCampaign?.catalogSnapshotId || "",
        finishedAt: new Date(),
        lastError: "",
        preparationStats: { ...preparationStats, pageSize: PAGE_SIZE, hardMaxBatchLimit: HARD_MAX_BATCH_LIMIT },
      });
      return;
    }
    if (isFrozenPilotScope(campaign.approvalScope)) {
      await prepareScopedPilotCampaign(campaignId);
      const frozen = await freezeManifest(campaignId);
      const counts = await recountCampaign(campaignId);
      const preparedCampaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
      if (!counts?.approvedCount) {
        fail("The current Changed Preview has no eligible changed products.", 409, "no_eligible_products");
      }
      if (frozen.count !== counts.approvedCount) {
        fail("The campaign manifest is incomplete and cannot be frozen.", 409, "partial_manifest");
      }
      if (isCreatePilotScope(preparedCampaign?.approvalScope) && counts.approvedCount !== 1) {
        fail("The create pilot requires exactly one approved product.", 409, "create_pilot_scope_required");
      }
      if (isPilotScope(preparedCampaign?.approvalScope) && counts.approvedCount > 5) {
        fail("The first production pilot cannot exceed 5 parent products.", 409, "pilot_scope_limit");
      }
      await touchCampaign(campaignId, {
        status: "prepared",
        manifestFrozen: true,
        manifestFingerprint: frozen.fingerprint,
        scopeFingerprint: preparedCampaign?.approvalScope?.scopeFingerprint || "",
        finishedAt: new Date(),
        lastError: "",
        preparationStats: { ...preparationStats, pageSize: PAGE_SIZE, hardMaxBatchLimit: HARD_MAX_BATCH_LIMIT },
      });
      return;
    }
    const { loadRejectedAdoptionExclusionContext } = await import("./giniAdoptionCompletionReview.js");
    const exclusionContext = await loadRejectedAdoptionExclusionContext(
      (await GiniChangedSyncCampaign.findById(campaignId).lean())?.merchantId
    );
    while (true) {
      const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
      if (!live) return;
      if (live.cancelRequested) {
        await touchCampaign(campaignId, {
          status: "cancelled",
          manifestFrozen: false,
          finishedAt: new Date(),
          lastError: "Campaign preparation was cancelled.",
        });
        return;
      }
      if (typeof preparationGate === "function") {
        const gate = await preparationGate(live);
        if (gate === "interrupt") {
          await touchCampaign(campaignId, {
            status: "interrupted",
            lastError: "Campaign preparation was interrupted.",
            manifestFrozen: false,
          });
          return;
        }
      }
      const preview = await GiniFullSyncPreviewJob.findById(live.previewJobId).lean();
      const context = await loadBoundedStampContext(live.merchantId);
      assertCampaignStampsCurrent(live, preview, context);

      const rows = await GiniFullSyncPreviewResult.find(
        cursorFilter(eligiblePreviewFilter(live.merchantId, live.previewJobId), live)
      )
        .sort({ skuNormalized: 1, brownstoreProductId: 1 })
        .limit(PAGE_SIZE)
        .lean();
      preparationStats.pagesRead += 1;
      preparationStats.maxPageSize = Math.max(preparationStats.maxPageSize, rows.length);
      if (!rows.length) break;

      const productIds = rows.map((row) => String(row.brownstoreProductId));
      preparationStats.eligibleRowsSeen += rows.length;
      const pageProducts = await productsForPage(productIds);
      const protection = await pageProtectionContext(live.merchantId, pageProducts, context);
      const verified = await verifiedIdsForPage(live.merchantId, live.previewJobId, productIds);
      const snapshots = isFrozenPilotScope(live.approvalScope) ? await snapshotsForPage(live.merchantId, productIds) : new Map();
      const adoptions = isPilotScope(live.approvalScope) ? await adoptionsForPage(live.merchantId, productIds) : new Map();

      let excluded = 0;
      const pendingItems = [];
      try {
      for (const row of rows) {
        const productId = String(row.brownstoreProductId);
        const product = protection.productsById.get(productId) || null;
        const decision = await evaluateCandidate(row, {
          product,
          identity: protection.identitiesByProduct.get(productId) || null,
          snapshot: snapshots.get(productId) || null,
          adoption: adoptions.get(productId) || null,
          verified: verified.has(productId),
          context: protection,
          campaign: live,
          exclusionContext,
        });
        if (!decision.include) {
          excluded += 1;
          continue;
        }
        pendingItems.push({
          merchantId: live.merchantId,
          campaignId: String(live._id),
          previewJobId: live.previewJobId,
          ...decision.item,
        });
      }
      if (pendingItems.length) {
        try {
          await GiniChangedSyncCampaignItem.insertMany(pendingItems, { ordered: false });
        } catch (err) {
          if (err?.code !== 11000 && err?.writeErrors?.every((entry) => entry.code === 11000) !== true) throw err;
        }
        await reserveSkusForPage(live, pendingItems);
        preparationStats.itemsInserted += pendingItems.length;
      }

      const last = rows[rows.length - 1];
      const recounted = await recountCampaign(campaignId);
      await GiniChangedSyncCampaign.updateOne(
        { _id: campaignId },
        {
          $set: {
            heartbeatAt: new Date(),
            lastActivityAt: new Date(),
            lastSkuNormalized: last.skuNormalized || "",
            lastBrownstoreProductId: String(last.brownstoreProductId),
            approvedCount: recounted.approvedCount,
            approvedCreateCount: recounted.approvedCreateCount,
            approvedUpdateCount: recounted.approvedUpdateCount,
            zeroStockCount: recounted.zeroStockCount,
            zeroCommissionCount: recounted.zeroCommissionCount,
            pendingCount: recounted.pendingCount,
            remainingCount: recounted.remainingCount,
          },
          $inc: {
            scannedEligibleCount: rows.length,
            excludedCount: excluded,
          },
        }
      );
      } catch (err) {
        if (!isPreparationRateLimited(err)) throw err;
        const waited = await waitForPreparationRateLimit(campaignId, err);
        if (waited === "cancelled") {
          await touchCampaign(campaignId, {
            status: "cancelled",
            manifestFrozen: false,
            finishedAt: new Date(),
            lastError: "Campaign preparation was cancelled.",
          });
          return;
        }
        if (waited !== "retry") return;
      }
    }

    const frozen = await freezeManifest(campaignId);
    const counts = await recountCampaign(campaignId);
    const preparedCampaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
    if (!counts?.approvedCount) {
      fail("The current Changed Preview has no eligible changed products.", 409, "no_eligible_products");
    }
    if (frozen.count !== counts.approvedCount) {
      fail("The campaign manifest is incomplete and cannot be frozen.", 409, "partial_manifest");
    }
    if (isCreatePilotScope(preparedCampaign?.approvalScope) && counts.approvedCount !== 1) {
      fail("The create pilot requires exactly one approved product.", 409, "create_pilot_scope_required");
    }
    if (isPilotScope(preparedCampaign?.approvalScope) && counts.approvedCount > 5) {
      fail("The first production pilot cannot exceed 5 parent products.", 409, "pilot_scope_limit");
    }
    await touchCampaign(campaignId, {
      status: "prepared",
      manifestFrozen: true,
      manifestFingerprint: frozen.fingerprint,
      scopeFingerprint: preparedCampaign?.approvalScope?.scopeFingerprint || "",
      finishedAt: new Date(),
      lastError: "",
      preparationStats: { ...preparationStats, pageSize: PAGE_SIZE, hardMaxBatchLimit: HARD_MAX_BATCH_LIMIT },
    });
  } catch (err) {
    if (isPreparationRateLimited(err)) {
      await touchCampaign(campaignId, {
        status: "interrupted",
        manifestFrozen: false,
        lastError: sanitizeGiniText(err?.message || "Gini rate limit reached. Try again shortly."),
        rateLimitCooldownUntil: new Date(Date.now() + rateLimitCooldownMs(err?.retryAfter)),
        rateLimitRetryAfter: String(err?.retryAfter || ""),
        finishedAt: null,
        preparationStats: { ...preparationStats, pageSize: PAGE_SIZE },
      });
      return;
    }
    await touchCampaign(campaignId, {
      status: "failed",
      manifestFrozen: false,
      lastError: sanitizeGiniText(err?.message || "Campaign preparation failed."),
      finishedAt: new Date(),
      preparationStats: { ...preparationStats, pageSize: PAGE_SIZE },
    });
  } finally {
    worker = null;
  }
}

function startPreparation(campaignId) {
  if (worker) fail("A Changed Sync campaign is already being prepared.", 409, "campaign_preparing");
  worker = runPreparation(campaignId);
}

export async function markInterruptedGiniChangedSyncCampaigns() {
  const { recoverGiniChangedSyncCampaignOutcomes } = await import("./giniChangedSyncCampaignExecution.js");
  const { markInterruptedCatalogSnapshotRefreshes } = await import("./giniCatalogSnapshotRefresh.js");
  const { completeRegisteringUnresolvedWriteLocks } = await import("./giniUnresolvedWriteLock.js");
  await completeRegisteringUnresolvedWriteLocks();
  await recoverGiniChangedSyncCampaignOutcomes();
  await markInterruptedCatalogSnapshotRefreshes();
  await GiniChangedSyncCampaign.updateMany(
    { status: { $in: ACTIVE_PREPARE_STATUSES } },
    {
      $set: {
        status: "interrupted",
        lastError: "Campaign preparation interrupted before completion.",
        manifestFrozen: false,
      },
    }
  );
  await GiniChangedSyncCampaignItem.updateMany(
    { status: "processing" },
    { $set: { status: "reconciliation_required", reason: "interrupted_before_verification" } }
  );
  const active = await GiniChangedSyncCampaign.find({
    status: { $in: ["queued", "running", "pausing"] },
  }).lean();
  for (const campaign of active) {
    await recountCampaign(campaign._id);
    const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: String(campaign._id),
      status: "reconciliation_required",
    });
    const quarantined = await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: String(campaign._id),
      status: "quarantined",
    });
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaign._id },
      {
        $set: {
          status: uncertain ? "reconciliation_required" : quarantined ? "paused" : "interrupted",
          lastError: uncertain
            ? "Campaign execution interrupted with uncertain writes that require reconciliation."
            : quarantined
              ? "Campaign execution interrupted with quarantined unresolved writes. Manual resume is required."
              : "Campaign execution interrupted before completion.",
          pauseReason: quarantined && !uncertain ? "Quarantined unresolved writes remain isolated. Manual resume is required." : "",
          pauseRequested: false,
          controlAction: "",
        },
      }
    );
  }
}

async function confirmationSummary(campaign, preview) {
  const counts = preview?.actionCounts || {};
  return {
    totalApproved: campaign?.approvedCount || 0,
    productsToCreate: campaign?.approvedCreateCount || 0,
    productsToUpdate: campaign?.approvedUpdateCount || 0,
    blockedAndUnsupported: Number(counts.BLOCKED || 0) + Number(counts.UNSUPPORTED_OPERATION || 0),
    alreadyUpToDate: Number(preview?.upToDateCount || counts.UP_TO_DATE || 0),
    zeroStockProducts: campaign?.zeroStockCount || 0,
    zeroCommissionProducts: campaign?.zeroCommissionCount || 0,
    previouslyVerifiedExclusions: campaign?.excludedCount || 0,
    manualReviewProducts: campaign?.manualReviewCount || 0,
    ownershipRejections: campaign?.ownershipRejectionCount || 0,
    ownershipDiagnostics: campaign?.ownershipDiagnostics || {},
    batchLimit: campaign?.batchLimit || DEFAULT_BATCH_LIMIT,
    writeConcurrency: 1,
  };
}

export async function getGiniChangedSyncCampaignStatus() {
  const { isGiniChangedCampaignExecutionEnabled } = await import("./giniChangedSyncCampaignExecution.js");
  const gate = giniBulkExecutionGateStatus();
  const indexes = await evaluateGiniSafetyIndexPreflight().catch(() => ({
    ok: false,
    blocker: "required_index_missing",
    message: "Required Gini safety indexes could not be verified.",
    missing: [],
  }));
  const merchant = await currentMerchant().catch(() => null);
  if (!merchant?.merchantId) {
    return {
      campaign: publicCampaign(null),
      executionStarted: false,
      executionEnabled: isGiniChangedCampaignExecutionEnabled(),
      gate,
      indexes,
      operationalExclusions: publicOperationalExclusions(),
      legacyBulkWritesAllowed: gate.legacyBulkWritesAllowed === true,
    };
  }
  const campaign = await latestCampaign(merchant.merchantId);
  const batchLimit = await loadBatchLimit(merchant.merchantId);
  const preview = campaign?.previewJobId
    ? await GiniFullSyncPreviewJob.findOne({ _id: campaign.previewJobId, merchantId: merchant.merchantId }).lean()
    : null;
  let resumeBlockedReason = campaignResumeBlockedReason(campaign);
  if (!indexes.ok && ["confirmed", "paused", "interrupted"].includes(campaign?.status)) {
    resumeBlockedReason = resumeBlockedReason || indexes.blocker;
  }
  const snapshotId = campaign?.catalogSnapshotId || campaign?.approvalScope?.catalogSnapshotId || "";
  const snapshot = snapshotId ? await GiniRemoteCatalogSnapshot.findById(snapshotId).lean() : null;
  const catalogSnapshotFresh = snapshotCanProveAbsence(snapshot);
  const reconciliation = await campaignReconciliationSummary(campaign);
  return {
    campaign: publicCampaign(campaign, {
      batchLimit,
      merchantId: merchant.merchantId,
      resumeBlockedReason,
      catalogSnapshotFetchedAt: snapshot?.fetchedAt || campaign?.catalogSnapshotFetchedAt || null,
      catalogSnapshotFresh,
      catalogSnapshotRefreshRequired: Boolean(campaign?.manifestFrozen && isCatalogCampaignScope(campaign?.approvalScope) && !catalogSnapshotFresh),
      reconciliation,
    }),
    confirmationSummary: await confirmationSummary(campaign, preview),
    executionStarted: Boolean(campaign?.startedAt),
    executionEnabled: isGiniChangedCampaignExecutionEnabled(),
    gate,
    indexes,
    operationalExclusions: publicOperationalExclusions(),
    legacyBulkWritesAllowed: gate.legacyBulkWritesAllowed === true,
    batchLimit,
    concurrency: 1,
    catalogReadiness: await catalogReadinessStatus(merchant.merchantId),
  };
}

export async function listGiniChangedSyncCampaignItems(query = {}) {
  const merchant = await currentMerchant();
  const campaign = query.campaignId
    ? await GiniChangedSyncCampaign.findOne({ _id: query.campaignId, merchantId: merchant.merchantId }).lean()
    : await latestCampaign(merchant.merchantId);
  if (!campaign) return { items: [], pagination: { page: 1, limit: 25, total: 0, pages: 0 } };
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(query.limit) || 25));
  const filter = { merchantId: merchant.merchantId, campaignId: String(campaign._id) };
  if (query.status) filter.status = String(query.status);
  const [total, rows] = await Promise.all([
    GiniChangedSyncCampaignItem.countDocuments(filter),
    GiniChangedSyncCampaignItem.find(filter)
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);
  return {
    items: rows.map(publicItem),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    campaign: publicCampaign(campaign),
  };
}

export async function streamGiniChangedSyncCampaignCsv(query = {}, writable) {
  const merchant = await currentMerchant();
  const campaign = query.campaignId
    ? await GiniChangedSyncCampaign.findOne({ _id: query.campaignId, merchantId: merchant.merchantId }).lean()
    : await latestCampaign(merchant.merchantId);
  if (!campaign) fail("No Changed Sync campaign results are available to export.", 404, "missing_campaign");
  const header = [
    "sku",
    "brownstoreProductId",
    "requestedAction",
    "status",
    "approvedPrice",
    "approvedStock",
    "verifiedRemoteId",
    "reason",
    "quarantined",
    "unresolvedWriteLock",
  ];
  writable.write(`${header.join(",")}\n`);
  const locks = await listHeldUnresolvedWriteLocks(merchant.merchantId, String(campaign._id));
  const lockedSkus = new Set(locks.map((lock) => String(lock.skuNormalized || "")));
  const writeRow = (row) => {
    const quarantined = row.status === "quarantined";
    const values = [
      row.sku,
      row.brownstoreProductId,
      row.requestedAction,
      row.status,
      row.approvedPrice,
      row.approvedStock,
      row.verifiedRemoteId,
      row.reason,
      quarantined ? "yes" : "no",
      lockedSkus.has(String(row.skuNormalized || "")) ? "held" : "",
    ].map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`);
    writable.write(`${values.join(",")}\n`);
  };
  const quarantinedCursor = GiniChangedSyncCampaignItem.find({
    merchantId: merchant.merchantId,
    campaignId: String(campaign._id),
    status: "quarantined",
  })
    .sort({ skuNormalized: 1, brownstoreProductId: 1 })
    .lean()
    .cursor();
  for await (const row of quarantinedCursor) writeRow(row);
  const cursor = GiniChangedSyncCampaignItem.find({
    merchantId: merchant.merchantId,
    campaignId: String(campaign._id),
    status: { $ne: "quarantined" },
  })
    .sort({ skuNormalized: 1, brownstoreProductId: 1 })
    .lean()
    .cursor();
  for await (const row of cursor) writeRow(row);
}

async function assertNoLegacyChangedSync(merchantId) {
  const { GiniFullSyncJob } = await import("../models/GiniFullSyncJob.js");
  const active = await GiniFullSyncJob.findOne({
    merchantId,
    source: "changed",
    status: { $in: ["awaiting_confirmation", "queued", "running", "paused", "cancel_requested", "interrupted"] },
  }).lean();
  if (active) fail("A legacy Changed Sync batch is already active for this merchant.", 409, "legacy_sync_running");
}

export async function prepareGiniChangedSyncCampaign(administrator = {}, input = {}) {
  const merchant = await currentMerchant();
  if (!merchant.connected) fail("Reconnect and test the Gini merchant connection before campaign preparation.", 409, "not_connected");
  await assertNoLegacyChangedSync(merchant.merchantId);
  const active = await findOpenMerchantCampaign(merchant.merchantId);
  if (active) fail("A Changed Sync campaign is already open for this merchant.", 409, "campaign_exists");
  const scopedPilot = wantsCreatePilotScope(input) || wantsPilotScope(input);
  const catalogPrepare = !scopedPilot;
  const catalogPreview = catalogPrepare ? await completedChangedPreviewForCatalog(merchant.merchantId) : null;
  if (catalogPrepare) {
    await assertPostAdoptionCatalogReadiness(merchant.merchantId, catalogPreview.preview, catalogPreview.snapshot);
  }
  const preview = scopedPilot
    ? await candidateChangedPreview(merchant.merchantId)
    : catalogPreview.preview;
  if (scopedPilot) assertPreviewUsableForScopedPilot(preview);
  const context = catalogPreview?.context || (await loadBoundedStampContext(merchant.merchantId));
  const approvalScope = resolvePrepareScope(input, preview._id, {
    catalogSnapshotId: catalogPreview?.snapshot?._id || "",
  });
  if (isCatalogScope(approvalScope)) {
    await assertFreshPreviewAfterSuccessfulCanary(merchant.merchantId, preview);
  }
  if (isFrozenPilotScope(approvalScope)) {
    assertPreviewUsableForScopedPilot(preview);
    await assertPilotPairBindings(merchant.merchantId, approvalScope, {
      previewJobId: String(preview._id),
      requirePreview: true,
      liveRemoteCheck: isCreatePilotScope(approvalScope),
    });
    await revalidateScopedPilot({
      merchantId: merchant.merchantId,
      scope: approvalScope,
      previewJobId: String(preview._id),
      mappingDocumentStamp: context.mappingDocumentStamp,
    });
  }
  const batchLimit = await loadBatchLimit(merchant.merchantId);
  const campaign = await GiniChangedSyncCampaign.create({
    merchantId: merchant.merchantId,
    merchantName: merchant.merchantName,
    previewJobId: String(preview._id),
    status: "preparing",
    approvalScope,
    scopeFingerprint: approvalScope.scopeFingerprint || "",
    mappingRevisionStamp: preview.mappingRevisionStamp || "",
    commissionRevisionStamp: context.commissionRevisionStamp,
    mappingDocumentStamp: context.mappingDocumentStamp,
    catalogSnapshotId: catalogPreview?.snapshot?._id ? String(catalogPreview.snapshot._id) : "",
    batchLimit,
    frozenConcurrency: 1,
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    createdByAdministratorId: String(administrator.id || ""),
    heartbeatAt: new Date(),
    lastActivityAt: new Date(),
  });
  startPreparation(String(campaign._id));
  return getGiniChangedSyncCampaignStatus();
}

export async function resumeGiniChangedSyncCampaignPreparation(administrator = {}) {
  const merchant = await currentMerchant();
  const campaign = await GiniChangedSyncCampaign.findOne({
    merchantId: merchant.merchantId,
    $or: [
      { status: "interrupted", manifestFrozen: { $ne: true } },
      {
        status: "failed",
        manifestFrozen: { $ne: true },
        startedAt: null,
        $or: [
          { lastError: { $nin: [null, ""] } },
          { lastSkuNormalized: { $nin: [null, ""] } },
          { lastBrownstoreProductId: { $nin: [null, ""] } },
        ],
      },
    ],
  }).sort({ createdAt: -1 });
  if (!campaign) fail("There is no interrupted campaign preparation to resume.", 409, "nothing_to_resume");
  if (campaign.manifestFrozen) fail("A frozen campaign manifest cannot be resumed for preparation.", 409, "manifest_frozen");
  if (!isUnfrozenPreparationCampaign(campaign)) {
    fail("Only an unfinished campaign preparation can be resumed.", 409, "nothing_to_resume");
  }
  await recountCampaign(campaign._id);
  const { preview, context } = await assertCampaignAuthorizationCurrent(campaign, merchant.merchantId);
  if (isFrozenPilotScope(campaign.approvalScope)) {
    assertPreviewUsableForScopedPilot(preview);
    await assertPilotPairBindings(merchant.merchantId, campaign.approvalScope, {
      previewJobId: String(preview._id),
      requirePreview: true,
      liveRemoteCheck: isCreatePilotScope(campaign.approvalScope),
    });
  } else if (!isCatalogCampaignScope(campaign.approvalScope)) {
    assertCampaignStampsCurrent(campaign, preview, context);
  }
  campaign.status = "preparing";
  campaign.cancelRequested = false;
  campaign.lastError = "";
  campaign.administratorId = String(administrator.id || campaign.administratorId || "");
  campaign.administratorEmail = String(administrator.email || campaign.administratorEmail || "");
  campaign.heartbeatAt = new Date();
  campaign.lastActivityAt = new Date();
  await campaign.save();
  startPreparation(String(campaign._id));
  return getGiniChangedSyncCampaignStatus();
}

export async function cancelGiniChangedSyncCampaignPreparation() {
  const merchant = await currentMerchant();
  const campaign = await GiniChangedSyncCampaign.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ["preparing", "interrupted", "prepared", "failed"] },
  }).sort({ createdAt: -1 });
  if (!campaign) fail("There is no campaign preparation to cancel.", 409, "nothing_to_cancel");
  if (campaign.status === "failed" && !isUnfrozenPreparationCampaign(campaign)) {
    fail("There is no campaign preparation to cancel.", 409, "nothing_to_cancel");
  }
  if (campaign.status === "prepared") {
    campaign.status = "cancelled";
    campaign.finishedAt = new Date();
    campaign.lastError = "Prepared campaign was cancelled before confirmation.";
    await campaign.save();
    return getGiniChangedSyncCampaignStatus();
  }
  campaign.cancelRequested = true;
  if (["interrupted", "failed"].includes(campaign.status)) {
    campaign.status = "cancelled";
    campaign.finishedAt = new Date();
    campaign.lastError = "Campaign preparation was cancelled.";
  }
  await campaign.save();
  return getGiniChangedSyncCampaignStatus();
}

export async function confirmGiniChangedSyncCampaign(input = {}, administrator = {}) {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeVisibility !== true) {
    fail("Visibility acknowledgement is required before campaign confirmation.", 400, "visibility_ack_required");
  }
  if (input.acknowledgeUnsupported !== true) {
    fail("Unsupported-operation acknowledgement is required before campaign confirmation.", 400, "unsupported_ack_required");
  }
  const merchant = await currentMerchant();
  const campaign = await GiniChangedSyncCampaign.findOne({
    _id: input.campaignId,
    merchantId: merchant.merchantId,
  });
  if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
  if (campaign.status !== "prepared" || campaign.manifestFrozen !== true) {
    fail("A partial campaign manifest cannot be confirmed.", 409, "partial_manifest");
  }
  if (Number(campaign.zeroCommissionCount || 0) > 0 && input.acknowledgeZeroCommission !== true) {
    fail("Zero-commission acknowledgement is required before campaign confirmation.", 400, "zero_commission_ack_required");
  }
  await assertCampaignAuthorizationCurrent(campaign, merchant.merchantId);
  if (isFrozenPilotScope(campaign.approvalScope) || isCatalogCampaignScope(campaign.approvalScope)) {
    await assertFrozenPilotScope(campaign, { liveRemoteCheck: isCreatePilotScope(campaign.approvalScope) });
  }
  const { assertCampaignItemsExcludeRejectedAdoption } = await import("./giniAdoptionCompletionReview.js");
  await assertCampaignItemsExcludeRejectedAdoption(campaign);
  const frozen = await freezeManifest(campaign._id);
  if (frozen.fingerprint !== campaign.manifestFingerprint || frozen.count !== campaign.approvedCount) {
    fail("The frozen campaign manifest changed after preparation.", 409, "manifest_changed");
  }
  if (campaign.scopeFingerprint && campaign.approvalScope?.scopeFingerprint && campaign.scopeFingerprint !== campaign.approvalScope.scopeFingerprint) {
    fail("The frozen campaign scope changed after preparation.", 409, "pilot_scope_changed");
  }
  const { GiniChangedSyncCampaignConfirmation } = await import("../models/GiniChangedSyncCampaignConfirmation.js");
  const confirmation = await GiniChangedSyncCampaignConfirmation.create({
    merchantId: merchant.merchantId,
    campaignId: String(campaign._id),
    previewJobId: campaign.previewJobId,
    manifestFingerprint: campaign.manifestFingerprint,
    approvedCount: campaign.approvedCount,
    approvedValuesFingerprint: campaign.manifestFingerprint,
    scopeFingerprint: campaign.scopeFingerprint || campaign.approvalScope?.scopeFingerprint || "",
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    administratorId: String(administrator.id || campaign.administratorId || ""),
    administratorEmail: String(administrator.email || campaign.administratorEmail || ""),
  });
  campaign.status = "confirmed";
  campaign.confirmedAt = new Date();
  campaign.startedAt = null;
  campaign.confirmationId = String(confirmation._id);
  campaign.confirmationConsumedAt = null;
  campaign.administratorId = String(administrator.id || campaign.administratorId || "");
  campaign.administratorEmail = String(administrator.email || campaign.administratorEmail || "");
  campaign.lastActivityAt = new Date();
  await campaign.save();
  return {
    ...(await getGiniChangedSyncCampaignStatus()),
    executionStarted: false,
  };
}
