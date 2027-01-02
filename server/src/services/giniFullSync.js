import crypto from "node:crypto";
import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniFullSyncPreviewJob } from "../models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "../models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncJob } from "../models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "../models/GiniFullSyncItem.js";
import { GiniFullSyncConfirmation } from "../models/GiniFullSyncConfirmation.js";
import { GiniFullSyncConfig } from "../models/GiniFullSyncConfig.js";
import { GiniFullSyncWorkerLock } from "../models/GiniFullSyncWorkerLock.js";
import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import { GiniClientError, giniGetProduct, giniListProducts, giniPing } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import {
  PRODUCT_SELECT,
  currentFreshness,
  evaluateLocalReadiness,
  loadPreviewContext,
  verifyRemoteIdentity,
} from "./giniFullSyncReadiness.js";
import { previewGiniSyncOneProduct, confirmGiniSyncOneUpdate } from "./giniSyncOne.js";
import { confirmGiniSyncOneUpdateVariants } from "./giniSyncOneUpdateVariants.js";
import { confirmGiniSyncOneCreate } from "./giniSyncOneCreate.js";
import { confirmGiniSyncOneCreateVariants, resumeGiniSyncOneCreateVariants } from "./giniSyncOneCreateVariants.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { BACKUP_ADMIN_STEPS, evaluateGiniBackupPreflight, recordGiniBackupEvidence } from "./giniBackupEvidence.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import {
  markGiniSnapshotAttemptPendingIfWriteAttempted,
  recordVerifiedGiniSnapshot,
} from "./giniSyncSnapshot.js";
import { persistIdentityIfSafe } from "./giniVerifiedPersistence.js";
import {
  adoptedRemoteEvidenceChanged,
  copiedAdoptedRemoteEvidenceComplete,
  latestAdoptedBaseline,
} from "./giniBaselineAdoption.js";
import {
  DEFAULT_BATCH_LIMIT,
  HARD_MAX_BATCH_LIMIT,
  isAllowedBatchSize,
  normalizeBatchLimit,
} from "../utils/giniBatchLimits.js";
import { currentGiniTelemetry, startGiniTelemetry, stopGiniTelemetry } from "../utils/giniSyncTelemetry.js";
import {
  estimatedGiniCallsForItem,
  isGiniRateLimited,
  observationIsFresh,
  remainingQuotaInsufficient,
} from "./giniRateLimit.js";
import { startGiniLockHeartbeat } from "./giniLockHeartbeat.js";
import { isGiniEdgeBlocked } from "./giniEdgeBlock.js";
import { lookupExactSkuComplete, readExactRemoteProduct } from "./giniExactSkuLookup.js";
import { withGiniReadRetry } from "../utils/giniRetry.js";
import { assertPreviewStampsCurrent } from "./giniPreviewFreshness.js";
import {
  assertGiniBulkExecutionAllowed,
  assertGiniCampaignScopeExecutionAllowed,
  assertGiniJobWriteAllowed,
  assertLegacyGiniBulkWriteAllowed,
  giniBulkExecutionGateStatus,
  isGiniBulkExecutionEnabled,
  isLegacyGiniBulkWriteAllowed,
} from "./giniBulkExecutionGate.js";
import { GiniChangedSyncCampaign } from "../models/GiniChangedSyncCampaign.js";
import { assertGiniSafetyIndexes, evaluateGiniSafetyIndexPreflight } from "./giniSafetyIndexes.js";
import {
  clearUnresolvedCreateEvidenceCache,
  findUnresolvedCreateEvidence,
  isAnyOperationallyExcludedSku,
  isOperationallyExcludedSku,
  primeUnresolvedCreateEvidenceCache,
} from "./giniOperationalExclusions.js";
import { assertGiniSkuWritesAllowed, completeRegisteringUnresolvedWriteLocks } from "./giniUnresolvedWriteLock.js";

const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const WORKER_LOCK_MS = 2 * 60 * 1000;
const STALE_HEARTBEAT_MS = 120000;
const PAGE_LIMIT_MAX = 50;
const ACTIVE_JOB_STATUSES = ["queued", "running", "paused", "cancel_requested", "interrupted", "awaiting_confirmation"];
const SYSTEMIC_FAILURE_LIMIT = 3;
const CREATE_VARIANT_ACTIONS = [
  "READY_TO_CREATE_COLOR_VARIANTS",
  "READY_TO_CREATE_SIZE_VARIANTS",
  "READY_TO_CREATE_COLOR_SIZE_VARIANTS",
];
const UPDATE_VARIANT_ACTIONS = [
  "READY_TO_UPDATE_COLOR_VARIANTS",
  "READY_TO_UPDATE_SIZE_VARIANTS",
  "READY_TO_UPDATE_COLOR_SIZE_VARIANTS",
];
const ELIGIBLE_ACTIONS = [
  "READY_TO_CREATE_SIMPLE",
  "READY_TO_UPDATE_SIMPLE",
  ...CREATE_VARIANT_ACTIONS,
  ...UPDATE_VARIANT_ACTIONS,
];

function isCreateVariantAction(action) {
  return CREATE_VARIANT_ACTIONS.includes(action);
}

function isUpdateVariantAction(action) {
  return UPDATE_VARIANT_ACTIONS.includes(action);
}
const PROCESSING_STATUSES = ["validating", "creating", "updating", "creating_variants", "verifying"];
const TERMINAL_JOB_STATUSES = ["cancelled", "completed", "completed_with_issues", "failed"];

let worker = null;
let workerMerchantId = "";
let sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function setGiniFullSyncSleep(fn) {
  sleepImpl = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function waitForGiniFullSyncWorker() {
  return worker || Promise.resolve();
}

function sleep(ms) {
  return sleepImpl(ms);
}

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

async function assertCampaignJobWriteAllowed(job = {}) {
  if (String(job.source || "") !== "changed_campaign") {
    assertGiniJobWriteAllowed(job);
    return;
  }
  assertGiniBulkExecutionAllowed();
  if (!job.campaignId) fail("Campaign batch execution requires the original campaign confirmation.", 409, "confirmation_required");
  const campaign = await GiniChangedSyncCampaign.findById(job.campaignId).select("approvalScope").lean();
  if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
  assertGiniCampaignScopeExecutionAllowed(campaign.approvalScope || {});
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function asInt(value) {
  const amount = Number(value);
  return Number.isInteger(amount) ? amount : null;
}

function asMoney(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount) : null;
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before running Full Sync.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

async function loadConfig(merchantId) {
  const existing = await GiniFullSyncConfig.findOne({ merchantId }).lean();
  if (existing) return existing;
  const created = await GiniFullSyncConfig.create({
    merchantId,
    maxParentProducts: DEFAULT_BATCH_LIMIT,
    concurrency: 1,
    revision: 1,
  });
  return created.toObject();
}

async function loadConfigReadOnly(merchantId) {
  const existing = await GiniFullSyncConfig.findOne({ merchantId }).lean();
  if (existing) return existing;
  return {
    merchantId,
    maxParentProducts: DEFAULT_BATCH_LIMIT,
    concurrency: 1,
    revision: 1,
  };
}

function configuredBatchLimit(config) {
  return normalizeBatchLimit(config?.maxParentProducts, DEFAULT_BATCH_LIMIT);
}

function configuredRevision(config) {
  const revision = Number(config?.revision);
  return Number.isInteger(revision) && revision >= 1 ? revision : 1;
}

function revisionMatchFilter(merchantId, expectedRevision) {
  if (expectedRevision === 1) {
    return {
      merchantId,
      $or: [{ revision: 1 }, { revision: { $exists: false } }, { revision: null }],
    };
  }
  return { merchantId, revision: expectedRevision };
}

function elapsedMs(job) {
  if (!job?.startedAt) return 0;
  const running = ["queued", "running", "cancel_requested"].includes(job.status);
  const end = job.finishedAt
    ? new Date(job.finishedAt).getTime()
    : running
      ? Date.now()
      : new Date(job.lastActivityAt || job.updatedAt || job.startedAt).getTime();
  return Math.max(0, end - new Date(job.startedAt).getTime());
}

async function activeProcessingMs(job) {
  const items = await GiniFullSyncItem.find({ jobId: String(job._id) })
    .select("brownstoreProductId startedAt finishedAt")
    .lean();
  const productIds = items.map((row) => String(row.brownstoreProductId || "")).filter(Boolean);
  if (productIds.length && job.startedAt) {
    const attempts = await GiniSyncOneAttempt.find({
      merchantId: job.merchantId,
      brownstoreProductId: { $in: productIds },
      createdAt: {
        $gte: new Date(job.startedAt),
        $lte: new Date(job.finishedAt || Date.now()),
      },
    })
      .select("startedAt finishedAt")
      .lean();
    if (attempts.length) {
      return attempts.reduce((sum, row) => {
        if (!row.startedAt || !row.finishedAt) return sum;
        return sum + Math.max(0, new Date(row.finishedAt).getTime() - new Date(row.startedAt).getTime());
      }, 0);
    }
  }
  return items.reduce((sum, row) => {
    if (!row.startedAt || !row.finishedAt) return sum;
    return sum + Math.max(0, new Date(row.finishedAt).getTime() - new Date(row.startedAt).getTime());
  }, 0);
}

function isTerminalJobStatus(status) {
  return ["completed", "completed_with_issues", "cancelled"].includes(status);
}

function recoveryRequired(job) {
  if (!job || isTerminalJobStatus(job.status) || job.status === "awaiting_confirmation") return false;
  return Boolean(
    (job.reconciliationRequiredCount || 0) + (job.partialFailureCount || 0) > 0 ||
      (["failed", "interrupted", "paused"].includes(job.status) && (job.pendingCount || 0) > 0)
  );
}

function estimatedRemainingMs(job) {
  const processed = Number(job?.selectedCount || 0) - Number(job?.pendingCount || 0);
  const total = Number(job?.selectedCount) || 0;
  const elapsed = elapsedMs(job);
  if (!["running"].includes(job?.status) || processed < 1 || !total) return null;
  const averageItem = Number(job?.telemetry?.averageItemDurationMs || 0);
  if (processed >= 1 && averageItem > 0) {
    return Math.round((total - processed) * averageItem);
  }
  if (processed < 2 || elapsed < 1000) return null;
  const rate = processed / (elapsed / 1000);
  if (!rate) return null;
  return Math.round(((total - processed) / rate) * 1000);
}

function resultFilter(job, query = {}) {
  const filter = { merchantId: job.merchantId, jobId: String(job._id) };
  const q = String(query.q || query.sku || query.name || "").trim();
  if (q) filter.searchText = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  if (query.sku && !query.q) filter.skuNormalized = String(query.sku).trim().toLowerCase();
  if (query.vendor) {
    filter.$or = [
      { vendorId: String(query.vendor) },
      { vendorName: new RegExp(String(query.vendor).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") },
    ];
  }
  if (query.category) filter.categoryId = String(query.category);
  if (query.subcategory) filter.subcategoryId = String(query.subcategory);
  if (query.collection) filter.collectionId = String(query.collection);
  if (query.productType) filter.productType = String(query.productType);
  if (query.proposedAction) filter.proposedAction = String(query.proposedAction);
  if (query.blocker) filter.blockers = String(query.blocker);
  if (query.remoteVerificationState) filter.remoteVerificationState = String(query.remoteVerificationState);
  return filter;
}

function isEligiblePreviewRow(row) {
  return (
    ELIGIBLE_ACTIONS.includes(row.proposedAction) &&
    !row.stale &&
    !row.evaluationFailed &&
    row.remoteComplete === true
  );
}

function publicPreviewRow(row) {
  return {
    id: String(row._id),
    brownstoreProductId: row.brownstoreProductId,
    ibsherId: row.ibsherId,
    name: row.name,
    sku: row.sku,
    vendorName: row.vendorName,
    collectionName: row.collectionName,
    productType: row.productType,
    image: row.image,
    sourceStock: row.sourceStock,
    proposedPrice: row.proposedPrice,
    proposedStock: row.proposedStock,
    remotePrice: row.remotePrice,
    remoteStock: row.remoteStock,
    remoteGiniId: row.remoteGiniId,
    remoteVisibility: row.remoteVisibility,
    proposedVisibility: row.proposedVisibility,
    proposedAction: row.proposedAction,
    primaryBlocker: row.primaryBlocker,
    blockers: row.blockers || [],
    stale: Boolean(row.stale),
    evaluationFailed: Boolean(row.evaluationFailed),
    remoteComplete: Boolean(row.remoteComplete),
    eligible: isEligiblePreviewRow(row),
    commissionPercentage: row.commissionPercentage || 0,
    noRuleApplies: Number(row.commissionPercentage || 0) === 0,
    variantCount: row.variantPreview?.variantCount || (row.variantPreview?.rows || []).length || 0,
    variantPreview: row.variantPreview || null,
    sourceFingerprint: row.sourceFingerprint || "",
  };
}

function derivedProposedVisibility(row) {
  if (row?.proposedVisibility != null) return row.proposedVisibility;
  if (row?.remoteVisibility != null) return row.remoteVisibility;
  if (String(row?.proposedAction || row?.requestedAction || "").startsWith("READY_TO_CREATE")) return 0;
  return null;
}

function manifestEntry(row) {
  const variantSkus = (row.variantPreview?.rows || []).map((item) => item.approvedSku).filter(Boolean);
  const entry = {
    brownstoreProductId: row.brownstoreProductId,
    previewResultId: String(row._id),
    sku: row.sku,
    name: row.name,
    productType: row.productType,
    requestedAction: row.proposedAction,
    approvedPrice: row.proposedPrice,
    approvedStock: row.proposedStock,
    currentPrice: row.remotePrice,
    currentStock: row.remoteStock,
    remoteGiniId: row.remoteGiniId || "",
    remoteVisibility: row.remoteVisibility,
    proposedVisibility: derivedProposedVisibility(row),
    commissionPercentage: row.commissionPercentage || 0,
    noRuleApplies: Number(row.commissionPercentage || 0) === 0,
    variantCount: variantSkus.length || row.variantPreview?.variantCount || 0,
    variantSkus,
    sourceFingerprint: row.sourceFingerprint || "",
  };
  entry.payloadFingerprint = fingerprintOf(entry);
  return entry;
}

function publicJob(job, extras = {}) {
  if (!job) {
    return { status: "idle", selectedCount: 0, ...extras };
  }
  return {
    id: String(job._id),
    merchantId: job.merchantId,
    merchantName: job.merchantName,
    previewJobId: job.previewJobId,
    source: job.source || "full",
    status: job.status,
    selectionMode: job.selectionMode,
    selectedCount: job.selectedCount || 0,
    createCount: job.createCount || 0,
    updateCount: job.updateCount || 0,
    variantParentCount: job.variantParentCount || 0,
    variantChildCount: job.variantChildCount || 0,
    excludedCount: job.excludedCount || 0,
    blockedCount: job.blockedCount || 0,
    unsupportedCount: job.unsupportedCount || 0,
    staleCount: job.staleCount || 0,
    zeroCommissionCount: job.zeroCommissionCount || 0,
    pendingCount: job.pendingCount || 0,
    processingCount: job.processingCount || 0,
    createdSuccessCount: job.createdSuccessCount || 0,
    updatedSuccessCount: job.updatedSuccessCount || 0,
    variantParentsCreatedCount: job.variantParentsCreatedCount || 0,
    childVariantsCreatedCount: job.childVariantsCreatedCount || 0,
    variantParentsUpdatedCount: job.variantParentsUpdatedCount || 0,
    childVariantsUpdatedCount: job.childVariantsUpdatedCount || 0,
    childVariantsUnchangedCount: job.childVariantsUnchangedCount || 0,
    variantParentUpdateCount: job.variantParentUpdateCount || 0,
    alreadyUpToDateCount: job.alreadyUpToDateCount || 0,
    skippedCount: job.skippedCount || 0,
    blockedItemCount: job.blockedItemCount || 0,
    failedCount: job.failedCount || 0,
    partialFailureCount: job.partialFailureCount || 0,
    reconciliationRequiredCount: job.reconciliationRequiredCount || 0,
    requiresRevalidationCount: job.requiresRevalidationCount || 0,
    verifiedSuccessCount: job.verifiedSuccessCount || 0,
    failedRequests: job.failedRequests || 0,
    currentProductId: job.currentProductId || "",
    currentSku: job.currentSku || "",
    percentage: job.selectedCount
      ? Math.min(100, Math.round(((job.selectedCount - (job.pendingCount || 0)) / job.selectedCount) * 1000) / 10)
      : 0,
    elapsedMs: elapsedMs(job),
    totalDurationMs: elapsedMs(job),
    activeProcessingMs: extras.activeProcessingMs ?? job.activeProcessingMs ?? null,
    estimatedRemainingMs: estimatedRemainingMs(job),
    recoveryRequired: recoveryRequired(job),
    terminal: isTerminalJobStatus(job.status),
    lastActivityAt: job.lastActivityAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    lastError: job.lastError || "",
    batchLimit: job.batchLimit || DEFAULT_BATCH_LIMIT,
    frozenConcurrency: job.frozenConcurrency || 1,
    telemetry: job.telemetry || {},
    actionStats: job.actionStats || {},
    confirmationConsumed: Boolean(job.confirmationConsumedAt),
    confirmationActive: job.status === "awaiting_confirmation" && !job.confirmationConsumedAt,
    administratorEmail: job.administratorEmail || "",
    warnings: job.warnings || [],
    limitations: job.limitations || [],
    manifest: Array.isArray(job.manifest)
      ? job.manifest.map((row) => ({
          brownstoreProductId: row.brownstoreProductId,
          sku: row.sku,
          name: row.name,
          requestedAction: row.requestedAction,
          approvedPrice: row.approvedPrice,
          approvedStock: row.approvedStock,
          currentPrice: row.currentPrice,
          currentStock: row.currentStock,
          remoteGiniId: row.remoteGiniId || "",
          remoteVisibility: row.remoteVisibility,
          proposedVisibility: derivedProposedVisibility(row),
        }))
      : [],
    createdAt: job.createdAt,
    ...extras,
  };
}

function publicItem(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    jobId: row.jobId,
    brownstoreProductId: row.brownstoreProductId,
    ibsherId: row.ibsherId,
    name: row.name,
    sku: row.sku,
    productType: row.productType,
    requestedAction: row.requestedAction,
    approvedPrice: row.approvedPrice,
    approvedStock: row.approvedStock,
    currentPrice: row.currentPrice,
    currentStock: row.currentStock,
    remoteGiniId: row.remoteGiniId,
    remoteVisibility: row.remoteVisibility,
    proposedVisibility: derivedProposedVisibility(row),
    commissionPercentage: row.commissionPercentage,
    noRuleApplies: row.noRuleApplies,
    variantCount: row.variantCount,
    status: row.status,
    reason: row.reason || "",
    attempts: row.attempts || 0,
    verifiedRemoteId: row.verifiedRemoteId || "",
    verifiedVariantIds: row.verifiedVariantIds || [],
    updatedVariantIds: row.updatedVariantIds || [],
    unchangedVariantIds: row.unchangedVariantIds || [],
    errorMessage: row.errorMessage || "",
    telemetry: row.telemetry || {},
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

function uniqueIds(list) {
  return [...new Set((list || []).map((value) => String(value || "")).filter(Boolean))];
}

function mutationEvidenceFromItem(row) {
  if (Array.isArray(row.updatedVariantIds) || Array.isArray(row.unchangedVariantIds)) {
    return {
      complete: true,
      updatedVariantIds: uniqueIds(row.updatedVariantIds),
      unchangedVariantIds: uniqueIds(row.unchangedVariantIds),
    };
  }
  const evidence = row.verificationEvidence || {};
  const checks = evidence.checks?.variants || [];
  if (Array.isArray(evidence.applied) || checks.length) {
    return { complete: true, ...variantMutationIds({ updatedVariantIds: [] }, evidence, row.verifiedVariantIds || []) };
  }
  return { complete: false, updatedVariantIds: [], unchangedVariantIds: [] };
}

function variantMutationIds(item, evidence = {}, verifiedIds = []) {
  const applied = uniqueIds((evidence.applied || []).map((row) => row.variant_id || row.giniVariantId || row.id));
  const checks = evidence.checks?.variants || [];
  const verifiedOk = uniqueIds(
    checks.filter((row) => row.found !== false && row.priceOk !== false && row.quantityOk !== false).map((row) => row.giniVariantId || row.id)
  );
  const identities = uniqueIds(verifiedIds.length ? verifiedIds : checks.map((row) => row.giniVariantId || row.id));
  const newlyUpdated = applied.filter((id) => (verifiedOk.length ? verifiedOk.includes(id) : identities.includes(id) || !identities.length));
  const updatedVariantIds = uniqueIds([...(item.updatedVariantIds || []), ...newlyUpdated]);
  const unchangedVariantIds = identities.filter((id) => !updatedVariantIds.includes(id));
  return { updatedVariantIds, unchangedVariantIds };
}

async function computeJobCounts(jobId) {
  const match = { jobId: String(jobId) };
  const job = await GiniFullSyncJob.findById(jobId).lean();
  const rows = await GiniFullSyncItem.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 } } }]);
  const counts = Object.fromEntries(rows.map((row) => [row._id, row.count]));
  const items = await GiniFullSyncItem.find(match)
    .select("status requestedAction verifiedVariantIds updatedVariantIds unchangedVariantIds verificationEvidence reason")
    .lean();
  const createdSuccessCount = items.filter(
    (row) => row.status === "verified_success" && row.requestedAction === "READY_TO_CREATE_SIMPLE"
  ).length;
  const updatedSuccessCount = items.filter(
    (row) => row.status === "verified_success" && row.requestedAction === "READY_TO_UPDATE_SIMPLE"
  ).length;
  const variantParentsCreatedCount = items.filter(
    (row) => row.status === "verified_success" && isCreateVariantAction(row.requestedAction)
  ).length;
  const childVariantsCreatedCount = items
    .filter((row) => row.status === "verified_success" && isCreateVariantAction(row.requestedAction))
    .reduce((sum, row) => sum + (row.verifiedVariantIds || []).length, 0);
  const variantParentsUpdatedCount = items.filter(
    (row) => row.status === "verified_success" && isUpdateVariantAction(row.requestedAction)
  ).length;
  const updateItems = items.filter((row) => isUpdateVariantAction(row.requestedAction));
  const relevantUpdateItems = updateItems.filter(
    (row) => ["verified_success", "partial_failure"].includes(row.status) || row.reason === "already_up_to_date"
  );
  const historicalIncomplete =
    Boolean(job && isTerminalJobStatus(job.status)) && relevantUpdateItems.some((row) => !mutationEvidenceFromItem(row).complete);
  const childVariantsUpdatedCount = historicalIncomplete
    ? job.childVariantsUpdatedCount || 0
    : relevantUpdateItems.reduce((sum, row) => sum + mutationEvidenceFromItem(row).updatedVariantIds.length, 0);
  const childVariantsUnchangedCount = historicalIncomplete
    ? job.childVariantsUnchangedCount || 0
    : relevantUpdateItems.reduce((sum, row) => sum + mutationEvidenceFromItem(row).unchangedVariantIds.length, 0);
  const alreadyUpToDateCount = items.filter((row) => row.reason === "already_up_to_date").length;
  const patch = {
    pendingCount: counts.pending || 0,
    processingCount: PROCESSING_STATUSES.reduce((sum, status) => sum + (counts[status] || 0), 0),
    createdSuccessCount,
    updatedSuccessCount,
    variantParentsCreatedCount,
    childVariantsCreatedCount,
    variantParentsUpdatedCount,
    childVariantsUpdatedCount,
    childVariantsUnchangedCount,
    alreadyUpToDateCount,
    skippedCount: counts.skipped || 0,
    blockedItemCount: counts.blocked || 0,
    failedCount: counts.failed || 0,
    partialFailureCount: counts.partial_failure || 0,
    reconciliationRequiredCount: counts.reconciliation_required || 0,
    quarantinedCount: counts.quarantined || 0,
    requiresRevalidationCount: counts.requires_revalidation || 0,
    verifiedSuccessCount: counts.verified_success || 0,
  };
  return patch;
}

async function recountJob(jobId) {
  const patch = await computeJobCounts(jobId);
  await GiniFullSyncJob.updateOne({ _id: jobId }, { $set: patch });
  return patch;
}

async function latestPreviewJob(merchantId, previewJobId = "") {
  if (previewJobId) {
    const job = await GiniFullSyncPreviewJob.findOne({ _id: previewJobId, merchantId }).lean();
    if (!job) fail("The selected Full Sync Preview was not found.", 404, "preview_missing");
    return job;
  }
  const job = await GiniFullSyncPreviewJob.findOne({ merchantId, strategy: { $ne: "changed" } }).sort({ createdAt: -1 }).lean();
  if (!job) fail("Generate a completed Full Sync Preview before selecting products.", 409, "preview_missing");
  return job;
}

function previewIsUsable(job) {
  return Boolean(job && (job.status === "completed" || job.complete === true) && job.stale !== true);
}

async function assertPreviewAvailableForExecution(previewJob) {
  if (!previewJob) fail("Generate a completed Full Sync Preview before selecting products.", 409, "preview_missing");
  if (previewJob.stale === true) {
    fail("This Full Sync Preview is stale. Generate a fresh preview before execution.", 409, "stale_preview");
  }
  const consumed = await GiniFullSyncJob.findOne({
    previewJobId: String(previewJob._id),
    status: { $in: ["completed", "completed_with_issues"] },
  }).lean();
  if (consumed && previewJob.strategy !== "changed") {
    fail("This Full Sync Preview was already used by a completed job. Generate a fresh preview before execution.", 409, "stale_preview");
  }
}

function eligiblePreviewFilter(previewJob, extra = {}) {
  return {
    ...resultFilter(previewJob, extra.filters || {}),
    proposedAction: extra.proposedAction || { $in: ELIGIBLE_ACTIONS },
    stale: { $ne: true },
    evaluationFailed: { $ne: true },
    remoteComplete: true,
  };
}

async function resolveSelection(merchant, input = {}) {
  const previewJob = await latestPreviewJob(merchant.merchantId, input.previewJobId);
  if (!previewIsUsable(previewJob) && input.selectionMode !== "selected") {
    fail("Select products from a completed or sufficiently verified Full Sync Preview.", 409, "preview_incomplete");
  }
  const mode = String(input.selectionMode || "selected");
  const filters = input.filters || {};
  const config = await loadConfig(merchant.merchantId);
  const batchLimit = configuredBatchLimit(config);
  let rows = [];
  if (mode === "selected") {
    const ids = [...new Set((input.productIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (!ids.length) fail("Select at least one eligible product.", 400, "empty_selection");
    if (ids.length > batchLimit) {
      fail(
        `The current live-test limit is ${batchLimit} parent products. Select a smaller batch. Increasing the limit requires a separate administrator-approved configuration change.`,
        409,
        "batch_limit"
      );
    }
    rows = await GiniFullSyncPreviewResult.find({
      merchantId: merchant.merchantId,
      jobId: String(previewJob._id),
      brownstoreProductId: { $in: ids },
    })
      .select(
        "brownstoreProductId sku name productType proposedAction proposedPrice proposedStock remotePrice remoteStock remoteGiniId remoteVisibility proposedVisibility commissionPercentage variantPreview sourceFingerprint stale evaluationFailed remoteComplete"
      )
      .lean();
  } else if (mode === "page") {
    const page = Math.max(1, Number(input.page) || 1);
    const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(input.limit) || 25), batchLimit);
    rows = await GiniFullSyncPreviewResult.find(resultFilter(previewJob, filters))
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
  } else {
    const extra =
      mode === "ready_to_create"
        ? { filters, proposedAction: "READY_TO_CREATE_SIMPLE" }
        : mode === "ready_to_update"
          ? { filters, proposedAction: { $in: ["READY_TO_UPDATE_SIMPLE", ...UPDATE_VARIANT_ACTIONS] } }
          : { filters };
    const eligibleFilter = eligiblePreviewFilter(previewJob, extra);
    const eligibleCount = await GiniFullSyncPreviewResult.countDocuments(eligibleFilter);
    if (eligibleCount > batchLimit) {
      fail(
        `The current live-test limit is ${batchLimit} parent products. Select a smaller batch. Increasing the limit requires a separate administrator-approved configuration change.`,
        409,
        "batch_limit"
      );
    }
    rows = await GiniFullSyncPreviewResult.find(eligibleFilter)
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .limit(batchLimit)
      .lean();
  }

  const eligible = [];
  const excluded = [];
  for (const row of rows) {
    if (isEligiblePreviewRow(row) && (previewIsUsable(previewJob) || row.remoteComplete)) eligible.push(row);
    else excluded.push(row);
  }
  if (!previewIsUsable(previewJob) && eligible.some((row) => !row.remoteComplete)) {
    fail("Selected products require completed remote verification.", 409, "preview_incomplete");
  }
  return { previewJob, mode, filters, rows, eligible, excluded };
}

async function assertBatchLimit(merchantId, count, frozenLimit = null) {
  const limit = frozenLimit != null ? normalizeBatchLimit(frozenLimit, DEFAULT_BATCH_LIMIT) : configuredBatchLimit(await loadConfig(merchantId));
  if (count > limit) {
    fail(
      `The current live-test limit is ${limit} parent products. Select a smaller batch. Increasing the limit requires a separate administrator-approved configuration change.`,
      409,
      "batch_limit"
    );
  }
  return limit;
}

function assertUniqueOutboundSkus(rows) {
  const seen = new Map();
  for (const row of rows) {
    const productId = String(row.brownstoreProductId || "");
    const keys = [
      normalizeGiniSku(row.sku),
      ...((row.variantSkus || row.variantPreview?.rows || []).map((item) =>
        normalizeGiniSku(typeof item === "string" ? item : item?.approvedSku || item?.sku)
      ) || []),
    ].filter(Boolean);
    for (const key of keys) {
      const owner = seen.get(key);
      if (owner && owner !== productId) {
        fail("This batch contains conflicting outbound SKUs. Conflicting candidates were blocked before execution.", 409, "duplicate_batch_sku");
      }
      seen.set(key, productId);
    }
  }
}

export async function getGiniFullSyncPreflight() {
  const merchant = await currentMerchant();
  const config = await loadConfigReadOnly(merchant.merchantId);
  const backup = await evaluateGiniBackupPreflight(merchant.merchantId);
  return {
    merchant,
    batchLimit: configuredBatchLimit(config),
    allowedBatchSizes: [5, 10],
    hardMaxBatchLimit: HARD_MAX_BATCH_LIMIT,
    concurrency: 1,
    revision: configuredRevision(config),
    backup,
    backupSteps: BACKUP_ADMIN_STEPS,
    liveWritesAllowed: isLegacyGiniBulkWriteAllowed(),
    executionEnabled: isGiniBulkExecutionEnabled(),
    legacyBulkWritesAllowed: isLegacyGiniBulkWriteAllowed(),
    gate: giniBulkExecutionGateStatus(),
    indexes: await evaluateGiniSafetyIndexPreflight().catch(() => ({
      ok: false,
      blocker: "required_index_missing",
      message: "Required Gini safety indexes could not be verified.",
      missing: [],
    })),
  };
}

export async function recordGiniFullSyncBackup(input = {}, administrator = {}) {
  const merchant = await currentMerchant();
  return recordGiniBackupEvidence(input, administrator, merchant.merchantId);
}

export async function updateGiniFullSyncBatchLimit(input = {}, administrator = {}) {
  if (!administrator?.id && !administrator?.email) {
    fail("Administrator authorization is required to change the batch limit.", 403, "unauthorized");
  }
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to change the batch limit.", 400, "confirmation_required");
  const merchant = await currentMerchant();
  const next = Number(input.maxParentProducts);
  if (!Number.isInteger(next) || next < 1) fail("Provide a supported parent-product batch limit.", 400, "invalid_batch_limit");
  if (next > HARD_MAX_BATCH_LIMIT) fail("The batch limit cannot exceed 10 parent products.", 400, "batch_limit_too_high");
  if (!isAllowedBatchSize(next)) fail("Allowed batch sizes for this phase are 5 and 10.", 400, "invalid_batch_limit");
  if (input.revision == null || input.revision === "") {
    fail("The current batch configuration revision is required. Reload and try again.", 409, "revision_required");
  }
  const expectedRevision = Number(input.revision);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
    fail("The batch configuration changed concurrently. Reload and try again.", 409, "config_conflict");
  }
  const active = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ACTIVE_JOB_STATUSES },
  }).lean();
  if (active) fail("Batch settings cannot change while a Gini sync job is active.", 409, "sync_running");
  const existing = await GiniFullSyncConfig.findOne({ merchantId: merchant.merchantId }).lean();
  const config = existing || {
    merchantId: merchant.merchantId,
    maxParentProducts: DEFAULT_BATCH_LIMIT,
    concurrency: 1,
    revision: 1,
  };
  const current = configuredBatchLimit(config);
  const currentRevision = configuredRevision(config);
  if (expectedRevision !== currentRevision) {
    fail("The batch configuration changed concurrently. Reload and try again.", 409, "config_conflict");
  }
  if (next > current) {
    if (input.acknowledgeIncrease !== true) {
      fail("Increasing the batch limit requires a separate administrator-approved configuration change.", 400, "limit_increase_required");
    }
    if (!String(input.reason || "").trim()) {
      fail("Provide a reason before increasing the batch limit.", 400, "reason_required");
    }
  }
  if (next === current && Number(config.concurrency || 1) === 1) {
    return getGiniFullSyncPreflight();
  }
  if (!existing) await loadConfig(merchant.merchantId);
  const updated = await GiniFullSyncConfig.findOneAndUpdate(
    revisionMatchFilter(merchant.merchantId, expectedRevision),
    {
      $set: {
        maxParentProducts: next,
        concurrency: 1,
        revision: expectedRevision + 1,
        lastLimitChangeAt: new Date(),
        lastLimitChangedBy: String(administrator.email || administrator.id || ""),
        lastLimitChangeReason: String(input.reason || "administrator_configuration_change"),
      },
    },
    { new: true }
  );
  if (!updated) fail("The batch configuration changed concurrently. Reload and try again.", 409, "config_conflict");
  return getGiniFullSyncPreflight();
}

export async function listGiniFullSyncPreviewProducts(query = {}) {
  const merchant = await currentMerchant();
  const previewJob = await latestPreviewJob(merchant.merchantId, query.previewJobId).catch(() => null);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(query.limit) || 25));
  if (!previewJob) {
    return { products: [], pagination: { page, limit, total: 0, pages: 0 }, previewJob: null };
  }
  const consumedPreview = Boolean(
    await GiniFullSyncJob.findOne({
      previewJobId: String(previewJob._id),
      status: { $in: ["completed", "completed_with_issues"] },
    }).lean()
  );
  const previewStale = Boolean(previewJob.stale) || consumedPreview;
  const filter = resultFilter(previewJob, query);
  const [total, rows, eligibleCount, blockedCount, unsupportedCount, staleCount] = await Promise.all([
    GiniFullSyncPreviewResult.countDocuments(filter),
    GiniFullSyncPreviewResult.find(filter)
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    GiniFullSyncPreviewResult.countDocuments({
      merchantId: merchant.merchantId,
      jobId: String(previewJob._id),
      proposedAction: { $in: ELIGIBLE_ACTIONS },
      stale: { $ne: true },
      evaluationFailed: { $ne: true },
      remoteComplete: true,
    }),
    GiniFullSyncPreviewResult.countDocuments({ merchantId: merchant.merchantId, jobId: String(previewJob._id), proposedAction: "BLOCKED" }),
    GiniFullSyncPreviewResult.countDocuments({
      merchantId: merchant.merchantId,
      jobId: String(previewJob._id),
      proposedAction: "UNSUPPORTED_OPERATION",
    }),
    GiniFullSyncPreviewResult.countDocuments({ merchantId: merchant.merchantId, jobId: String(previewJob._id), stale: true }),
  ]);
  return {
    products: rows.map((row) => {
      const published = publicPreviewRow(row);
      if (!previewStale) return published;
      return { ...published, stale: true, eligible: false, primaryBlocker: published.primaryBlocker || "stale_preview" };
    }),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    previewJob: {
      id: String(previewJob._id),
      status: previewJob.status,
      complete: Boolean(previewJob.complete),
      stale: previewStale,
    },
    counts: {
      eligibleCount: previewStale ? 0 : eligibleCount,
      blockedCount,
      unsupportedCount,
      staleCount: previewStale ? total : staleCount,
    },
  };
}

export async function prepareGiniFullSync(input = {}, administrator = {}) {
  const merchant = await currentMerchant();
  if (!merchant.connected) fail("Reconnect and test the Gini merchant connection before Full Sync.", 409, "not_connected");
  const running = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ["queued", "running", "paused", "cancel_requested", "interrupted"] },
  }).lean();
  if (running) fail("A Full Sync job is already active for this merchant.", 409, "sync_running");

  const resolved = await resolveSelection(merchant, input);
  await assertPreviewAvailableForExecution(resolved.previewJob);
  const previewContext = await loadPreviewContext(merchant.merchantId, { liveDuplicateGroups: true });
  assertPreviewStampsCurrent(resolved.previewJob, previewContext);
  const identityIds = resolved.eligible.map((row) => String(row.brownstoreProductId));
  const identities = identityIds.length
    ? await GiniProductIdentity.find({ merchantId: merchant.merchantId, brownstoreProductId: { $in: identityIds } }).lean()
    : [];
  const identityByProduct = new Map(identities.map((row) => [String(row.brownstoreProductId), row]));
  const blockedCreates = resolved.eligible.filter(
    (row) => String(row.proposedAction || "").startsWith("READY_TO_CREATE") && identityByProduct.has(String(row.brownstoreProductId))
  );
  if (blockedCreates.length) {
    fail(
      "A selected create already has a persisted Gini identity. Generate a fresh preview; a stale create will not be converted into an update.",
      409,
      "stale_preview"
    );
  }
  if (!resolved.eligible.length) fail("No eligible products were selected for execution.", 409, "no_eligible_products");
  if (
    resolved.eligible.some(
      (row) =>
        String(row.proposedAction || "").startsWith("READY_TO_CREATE") &&
        isAnyOperationallyExcludedSku([row.sku, ...(row.variantSkus || [])])
    )
  ) {
    fail("An excluded operational SKU cannot be created.", 409, "operational_sku_excluded");
  }
  const batchLimit = await assertBatchLimit(merchant.merchantId, resolved.eligible.length);
  const manifest = resolved.eligible.map(manifestEntry);
  assertUniqueOutboundSkus(manifest);
  const manifestFingerprint = fingerprintOf(manifest.map((row) => row.payloadFingerprint));
  const warnings = [];
  if (manifest.some((row) => row.noRuleApplies)) warnings.push("zero_commission_products");
  if (manifest.some((row) => Number(row.approvedStock) === 0)) warnings.push("zero_stock_products");
  const limitations = ["visibility_never_changed"];

  const job = await GiniFullSyncJob.create({
    merchantId: merchant.merchantId,
    merchantName: merchant.merchantName,
    previewJobId: String(resolved.previewJob._id),
    status: "awaiting_confirmation",
    selectionMode: resolved.mode,
    selectionFilters: resolved.filters,
    manifest,
    manifestFingerprint,
    selectedCount: manifest.length,
    createCount: manifest.filter((row) => row.requestedAction === "READY_TO_CREATE_SIMPLE").length,
    updateCount: manifest.filter((row) => row.requestedAction === "READY_TO_UPDATE_SIMPLE").length,
    variantParentCount: manifest.filter((row) => isCreateVariantAction(row.requestedAction)).length,
    variantParentUpdateCount: manifest.filter((row) => isUpdateVariantAction(row.requestedAction)).length,
    variantChildCount: manifest.reduce((sum, row) => sum + Number(row.variantCount || 0), 0),
    excludedCount: resolved.excluded.length,
    blockedCount: resolved.excluded.filter((row) => row.proposedAction === "BLOCKED").length,
    unsupportedCount: resolved.excluded.filter((row) => row.proposedAction === "UNSUPPORTED_OPERATION").length,
    staleCount: resolved.excluded.filter((row) => row.stale).length,
    zeroCommissionCount: manifest.filter((row) => row.noRuleApplies).length,
    pendingCount: manifest.length,
    batchLimit,
    frozenConcurrency: 1,
    mappingRevisionStamp: previewContext.mappingRevisionStamp,
    commissionRevisionStamp: previewContext.commissionRevisionStamp,
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    warnings,
    limitations,
  });

  await GiniFullSyncItem.insertMany(
    manifest.map((row) => ({
      merchantId: merchant.merchantId,
      jobId: String(job._id),
      previewJobId: String(resolved.previewJob._id),
      previewResultId: row.previewResultId,
      brownstoreProductId: row.brownstoreProductId,
      name: row.name,
      sku: row.sku,
      skuNormalized: normalizeGiniSku(row.sku),
      productType: row.productType,
      requestedAction: row.requestedAction,
      approvedPrice: row.approvedPrice,
      approvedStock: row.approvedStock,
      currentPrice: row.currentPrice,
      currentStock: row.currentStock,
      remoteGiniId: row.remoteGiniId,
      remoteVisibility: row.remoteVisibility,
      proposedVisibility: derivedProposedVisibility(row),
      commissionPercentage: row.commissionPercentage,
      noRuleApplies: row.noRuleApplies,
      variantCount: row.variantCount,
      variantSkus: row.variantSkus,
      sourceFingerprint: row.sourceFingerprint,
      payloadFingerprint: row.payloadFingerprint,
      status: "pending",
    }))
  );

  const token = crypto.randomBytes(32).toString("hex");
  const confirmation = await GiniFullSyncConfirmation.create({
    merchantId: merchant.merchantId,
    jobId: String(job._id),
    tokenHash: hashToken(token),
    manifestFingerprint,
    selectedCount: manifest.length,
    approvedPrices: Object.fromEntries(manifest.map((row) => [row.brownstoreProductId, row.approvedPrice])),
    approvedStocks: Object.fromEntries(manifest.map((row) => [row.brownstoreProductId, row.approvedStock])),
    expiresAt: new Date(Date.now() + CONFIRMATION_TTL_MS),
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
  });
  await GiniFullSyncJob.updateOne({ _id: job._id }, { $set: { confirmationId: String(confirmation._id) } });
  const backup = await evaluateGiniBackupPreflight(merchant.merchantId);
  return {
    job: publicJob({ ...job.toObject(), confirmationId: String(confirmation._id) }),
    confirmationToken: token,
    expiresAt: confirmation.expiresAt,
    preview: {
      merchantName: merchant.merchantName,
      merchantId: merchant.merchantId,
      selectedCount: manifest.length,
      createCount: job.createCount,
      updateCount: job.updateCount,
      variantParentCount: job.variantParentCount,
      variantChildCount: job.variantChildCount,
      excludedCount: job.excludedCount,
      blockedCount: job.blockedCount,
      unsupportedCount: job.unsupportedCount,
      staleCount: job.staleCount,
      zeroCommissionCount: job.zeroCommissionCount,
      products: manifest,
      warnings,
      limitations,
      visibilityPolicy: "Existing Hidden products remain Hidden. Existing Visible products remain Visible. New products are created Hidden.",
    },
    backup,
    batchLimit,
  };
}

export async function restoreGiniFullSyncConfirmation(jobId, administrator = {}) {
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findById(jobId).lean();
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (job.merchantId !== merchant.merchantId) fail("Merchant isolation check failed.", 409, "merchant_mismatch");
  if (job.status !== "awaiting_confirmation") fail("This Full Sync job is not awaiting confirmation.", 409, "not_awaiting_confirmation");
  if (job.confirmationConsumedAt) fail("This execution confirmation was already used.", 409, "consumed_confirmation");
  const confirmation = await GiniFullSyncConfirmation.findOne({
    jobId: String(job._id),
    merchantId: merchant.merchantId,
    consumedAt: null,
  }).sort({ createdAt: -1 });
  if (!confirmation) fail("The execution confirmation token is invalid.", 409, "invalid_confirmation");
  if (confirmation.expiresAt.getTime() <= Date.now()) fail("This execution confirmation has expired.", 409, "expired_confirmation");
  if (confirmation.manifestFingerprint !== job.manifestFingerprint) {
    fail("The execution manifest changed after confirmation was generated.", 409, "manifest_changed");
  }
  const token = crypto.randomBytes(32).toString("hex");
  confirmation.tokenHash = hashToken(token);
  confirmation.administratorId = String(administrator.id || confirmation.administratorId || "");
  confirmation.administratorEmail = String(administrator.email || confirmation.administratorEmail || "");
  await confirmation.save();
  const backup = await evaluateGiniBackupPreflight(merchant.merchantId);
  const batchLimit = job.batchLimit || DEFAULT_BATCH_LIMIT;
  return {
    job: publicJob(job),
    confirmationToken: token,
    expiresAt: confirmation.expiresAt,
    preview: {
      merchantName: merchant.merchantName,
      merchantId: merchant.merchantId,
      selectedCount: job.selectedCount,
      createCount: job.createCount,
      updateCount: job.updateCount,
      variantParentCount: job.variantParentCount,
      variantChildCount: job.variantChildCount,
      excludedCount: job.excludedCount,
      blockedCount: job.blockedCount,
      unsupportedCount: job.unsupportedCount,
      staleCount: job.staleCount,
      zeroCommissionCount: job.zeroCommissionCount,
      products: publicJob(job).manifest,
      warnings: job.warnings || [],
      limitations: job.limitations || [],
      visibilityPolicy: "Existing Hidden products remain Hidden. Existing Visible products remain Visible. New products are created Hidden.",
    },
    backup,
    batchLimit,
  };
}

async function loadConfirmation(job, token) {
  const confirmation = await GiniFullSyncConfirmation.findOne({
    jobId: String(job._id),
    tokenHash: hashToken(token),
  });
  if (!confirmation) fail("The execution confirmation token is invalid.", 409, "invalid_confirmation");
  if (confirmation.consumedAt) fail("This execution confirmation was already used.", 409, "consumed_confirmation");
  if (confirmation.expiresAt.getTime() <= Date.now()) fail("This execution confirmation has expired.", 409, "expired_confirmation");
  if (confirmation.merchantId !== job.merchantId) fail("Merchant identity changed after the execution preview.", 409, "merchant_mismatch");
  if (confirmation.manifestFingerprint !== job.manifestFingerprint) {
    fail("The execution manifest changed after confirmation was generated.", 409, "manifest_changed");
  }
  return confirmation;
}

async function assertApprovedValuesUnchanged(job, confirmation) {
  const items = await GiniFullSyncItem.find({ jobId: String(job._id) }).lean();
  for (const item of items) {
    if (Number(confirmation.approvedPrices[item.brownstoreProductId]) !== Number(item.approvedPrice)) {
      fail("Approved prices changed after the execution preview.", 409, "approved_values_changed");
    }
    if (Number(confirmation.approvedStocks[item.brownstoreProductId]) !== Number(item.approvedStock)) {
      fail("Approved quantities changed after the execution preview.", 409, "approved_values_changed");
    }
  }
  const currentFingerprint = fingerprintOf((job.manifest || []).map((row) => row.payloadFingerprint));
  if (currentFingerprint !== job.manifestFingerprint) {
    fail("The execution manifest was modified.", 409, "manifest_changed");
  }
}

export async function confirmGiniFullSync(input = {}, administrator = {}) {
  assertLegacyGiniBulkWriteAllowed();
  if (input.confirm !== true) fail("Explicit administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeVisibility !== true) fail("Confirm that visibility will not be changed automatically.", 400, "confirmation_required");
  if (input.acknowledgeNoUnsupported !== true) {
    fail("Confirm that unsupported operations will not be converted into other writes.", 400, "confirmation_required");
  }
  await assertGiniSafetyIndexes();
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findById(input.jobId);
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (job.merchantId !== merchant.merchantId) fail("Merchant isolation check failed.", 409, "merchant_mismatch");
  if (job.source === "changed_campaign") fail("Campaign batches inherit the original campaign confirmation.", 409, "campaign_confirmation_required");
  if (job.status !== "awaiting_confirmation") fail("This Full Sync job is not awaiting confirmation.", 409, "not_awaiting_confirmation");
  const confirmItems = await GiniFullSyncItem.find({ jobId: String(job._id) }).select("sku variantSkus requestedAction").lean();
  if (confirmItems.some((item) => isAnyOperationallyExcludedSku([item.sku, ...(item.variantSkus || [])]) && String(item.requestedAction || "").startsWith("READY_TO_CREATE"))) {
    fail("An excluded operational SKU cannot be created.", 409, "operational_sku_excluded");
  }
  const confirmation = await loadConfirmation(job, input.confirmationToken);
  await assertApprovedValuesUnchanged(job, confirmation);
  const backup = await evaluateGiniBackupPreflight(merchant.merchantId);
  if (!backup.ok) fail(backup.message, 409, backup.blocker);
  await assertBatchLimit(merchant.merchantId, job.selectedCount, job.batchLimit);
  if (Number(job.frozenConcurrency || 1) !== 1) fail("Write concurrency must remain 1.", 409, "invalid_concurrency");
  const previewJob = await GiniFullSyncPreviewJob.findById(job.previewJobId).lean();
  const previewContext = await loadPreviewContext(merchant.merchantId, { liveDuplicateGroups: true });
  assertPreviewStampsCurrent(previewJob, previewContext);

  const consumed = await GiniFullSyncConfirmation.findOneAndUpdate(
    { _id: confirmation._id, consumedAt: null },
    { $set: { consumedAt: new Date() } },
    { new: true }
  );
  if (!consumed) fail("This execution confirmation was already used.", 409, "consumed_confirmation");

  job.status = "queued";
  job.confirmationConsumedAt = consumed.consumedAt;
  job.backupEvidenceId = backup.evidence?.id || "";
  job.approvalEvidence = {
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    confirmedAt: new Date(),
    selectedCount: job.selectedCount,
    manifestFingerprint: job.manifestFingerprint,
    backupEvidenceId: backup.evidence?.id || "",
  };
  job.administratorId = String(administrator.id || job.administratorId || "");
  job.administratorEmail = String(administrator.email || job.administratorEmail || "");
  await job.save();
  startWorker(String(job._id), merchant.merchantId);
  return getGiniFullSyncStatus(String(job._id));
}

async function touchJob(jobId, patch = {}) {
  const now = new Date();
  await GiniFullSyncJob.updateOne(
    { _id: jobId },
    { $set: { workerHeartbeatAt: now, lastActivityAt: now, ...patch } }
  );
}

async function acquireWorkerLock(merchantId, jobId, workerId) {
  const now = new Date();
  await GiniFullSyncWorkerLock.deleteMany({ merchantId, expiresAt: { $lte: now } });
  const existing = await GiniFullSyncWorkerLock.findOne({ merchantId });
  if (existing && existing.workerId !== workerId) {
    fail("Another Full Sync worker already owns this merchant.", 409, "worker_owned");
  }
  await GiniFullSyncWorkerLock.findOneAndUpdate(
    { merchantId },
    {
      merchantId,
      jobId,
      workerId,
      heartbeatAt: now,
      expiresAt: new Date(Date.now() + WORKER_LOCK_MS),
    },
    { upsert: true }
  );
}

async function heartbeatWorker(merchantId, workerId) {
  const updated = await GiniFullSyncWorkerLock.findOneAndUpdate(
    { merchantId, workerId, expiresAt: { $gt: new Date() } },
    { $set: { heartbeatAt: new Date(), expiresAt: new Date(Date.now() + WORKER_LOCK_MS) } },
    { new: true }
  );
  if (!updated) fail("Full Sync worker ownership was lost.", 409, "lost_worker_ownership");
}

async function releaseWorkerLock(merchantId, workerId) {
  await GiniFullSyncWorkerLock.deleteOne({ merchantId, workerId });
}

function systemicError(err) {
  const code = String(err?.code || "");
  const status = Number(err?.httpStatus || err?.status || 0);
  return (
    [
      "unauthorized",
      "forbidden",
      "merchant_mismatch",
      "not_connected",
      "lost_worker_ownership",
      "lost_lock_ownership",
      "rate_limited",
      "invalid_signature",
      "invalid_client_id",
      "auth_failed",
      "expired_timestamp",
      "request_already_used",
    ].includes(code) ||
    status === 401 ||
    (status === 403 && !isGiniEdgeBlocked(err)) ||
    /auth|credential|merchant mismatch|invalid signature/i.test(err?.message || "")
  );
}

function edgeBlockedError(err) {
  return isGiniEdgeBlocked(err);
}

async function revalidateItem(item, merchant, credentials, context) {
  if (!merchant.connected) fail("Merchant connection is not valid.", 409, "not_connected");
  const product = await Product.findById(item.brownstoreProductId).select(PRODUCT_SELECT).lean();
  if (!product) return { ok: false, status: "blocked", reason: "missing_product" };
  const { rejectedAdoptionExclusionMatch } = await import("./giniAdoptionCompletionReview.js");
  const rejected = await rejectedAdoptionExclusionMatch(
    merchant.merchantId,
    {
      productId: String(item.brownstoreProductId),
      sku: item.sku,
      remoteGiniId: item.remoteGiniId,
    },
    context?.rejectedAdoptionExclusions || null
  );
  if (rejected.excluded) {
    return { ok: false, status: "blocked", reason: "adoption_rejected_excluded" };
  }
  const localStarted = Date.now();
  const local = evaluateLocalReadiness(product, context);
  const freshness = currentFreshness(product, context, {
    sourceFingerprint: item.sourceFingerprint,
    effectiveSku: item.sku,
    vendorMappingRevision: context.mappingRevisionStamp,
    collectionMappingRevision: context.mappingRevisionStamp,
    commissionRuleState: context.commissionRevisionStamp,
  });
  const localValidationMs = Date.now() - localStarted;
  const remoteStarted = Date.now();
  const remote = await withGiniReadRetry(() => verifyRemoteIdentity({ result: local, credentials, context }));
  const remoteVerificationMs = Date.now() - remoteStarted;
  if (remote.lookupFailed) {
    return { ok: false, status: "requires_revalidation", reason: "failed_remote_lookup", localValidationMs, remoteVerificationMs };
  }
  if (freshness.stale) {
    return { ok: false, status: "requires_revalidation", reason: "stale_source_or_mapping", localValidationMs, remoteVerificationMs };
  }
  const scopedEvidence = item.verificationEvidence || {};
  if (scopedEvidence.scopedPilot === true || scopedEvidence.catalogCampaign === true) {
    const { scopedMappingStamp } = await import("./giniScopedPilotRevalidation.js");
    if (scopedMappingStamp(product, context) !== scopedEvidence.scopedMappingStamp) {
      return { ok: false, status: "requires_revalidation", reason: "scoped_mapping_changed", localValidationMs, remoteVerificationMs };
    }
    if (scopedEvidence.commissionRevisionStamp && context.commissionRevisionStamp !== scopedEvidence.commissionRevisionStamp) {
      return { ok: false, status: "requires_revalidation", reason: "commission_changed", localValidationMs, remoteVerificationMs };
    }
  }
  if (scopedEvidence.catalogCampaign === true && String(item.requestedAction || "").startsWith("READY_TO_UPDATE")) {
    const identity = context.identityByProduct?.get(String(item.brownstoreProductId));
    if (!identity?.giniProductId) {
      return { ok: false, status: "requires_revalidation", reason: "missing_verified_identity", localValidationMs, remoteVerificationMs };
    }
    if (item.remoteGiniId && String(identity.giniProductId) !== String(item.remoteGiniId)) {
      return { ok: false, status: "requires_revalidation", reason: "identity_mismatch", localValidationMs, remoteVerificationMs };
    }
  }
  const adoptedEvidence = item.verificationEvidence || {};
  if (adoptedEvidence.identityOnlyBaseline || adoptedEvidence.baselineAdoptionId) {
    if (!copiedAdoptedRemoteEvidenceComplete(adoptedEvidence)) {
      return {
        ok: false,
        status: "requires_revalidation",
        reason: "incomplete_adoption_evidence",
        localValidationMs,
        remoteVerificationMs,
      };
    }
    const adoption = adoptedEvidence.baselineAdoptionId
      ? await latestAdoptedBaseline(merchant.merchantId, item.brownstoreProductId)
      : null;
    if (
      !adoption ||
      String(adoption._id) !== String(adoptedEvidence.baselineAdoptionId) ||
      adoptedRemoteEvidenceChanged(adoption, remote) ||
      adoptedRemoteEvidenceChanged(
        {
          giniProductId: adoptedEvidence.adoptedGiniProductId,
          sku: item.sku,
          remoteSku: item.sku,
          remotePrice: adoptedEvidence.adoptedRemotePrice,
          remoteStock: adoptedEvidence.adoptedRemoteStock,
          remoteVisibility: adoptedEvidence.adoptedRemoteVisibility,
        },
        remote
      )
    ) {
      return {
        ok: false,
        status: "requires_revalidation",
        reason: "adopted_remote_evidence_changed",
        localValidationMs,
        remoteVerificationMs,
      };
    }
  }
  if (remote.proposedAction !== item.requestedAction) {
    if (item.requestedAction === "READY_TO_CREATE_SIMPLE" && remote.proposedAction === "READY_TO_UPDATE_SIMPLE") {
      return { ok: false, status: "requires_revalidation", reason: "create_target_already_exists", localValidationMs, remoteVerificationMs };
    }
    if (item.requestedAction === "READY_TO_UPDATE_SIMPLE" && String(remote.proposedAction).startsWith("READY_TO_CREATE")) {
      return { ok: false, status: "requires_revalidation", reason: "update_target_missing", localValidationMs, remoteVerificationMs };
    }
    if (
      remote.proposedAction === "UP_TO_DATE" &&
      (item.requestedAction === "READY_TO_UPDATE_SIMPLE" || isUpdateVariantAction(item.requestedAction))
    ) {
      return { ok: true, alreadyMatches: true, local, remote, product, localValidationMs, remoteVerificationMs };
    }
    return {
      ok: false,
      status: "requires_revalidation",
      reason: `action_changed:${remote.proposedAction}`,
      localValidationMs,
      remoteVerificationMs,
    };
  }
  if (Number(local.proposedPrice) !== Number(item.approvedPrice) || Number(local.proposedStock) !== Number(item.approvedStock)) {
    return { ok: false, status: "requires_revalidation", reason: "approved_price_or_stock_changed", localValidationMs, remoteVerificationMs };
  }
  if (item.remoteGiniId && remote.remoteGiniId && String(item.remoteGiniId) !== String(remote.remoteGiniId)) {
    return { ok: false, status: "requires_revalidation", reason: "remote_identity_changed", localValidationMs, remoteVerificationMs };
  }
  if (!ELIGIBLE_ACTIONS.includes(remote.proposedAction)) {
    return {
      ok: false,
      status: remote.proposedAction === "BLOCKED" ? "blocked" : "requires_revalidation",
      reason: remote.primaryBlocker || remote.proposedAction,
      localValidationMs,
      remoteVerificationMs,
    };
  }
  return { ok: true, alreadyMatches: false, local, remote, product, localValidationMs, remoteVerificationMs };
}

function itemTelemetrySnapshot({ startedAt, contextLoadMs, localValidationMs, remoteVerificationMs, executeMs, api }) {
  const telemetry = api || {};
  return {
    totalItemDurationMs: Date.now() - startedAt,
    localValidationDurationMs: localValidationMs || 0,
    databaseContextLoadingDurationMs: contextLoadMs || 0,
    remoteVerificationDurationMs: remoteVerificationMs || 0,
    imageDownloadAndPreparationDurationMs: telemetry.imageDownloadMs || 0,
    apiRequestCount: telemetry.apiRequestCount || 0,
    apiDurationMs: telemetry.apiDurationMs || 0,
    readRequestCount: telemetry.readRequestCount || 0,
    writeRequestCount: telemetry.writeRequestCount || 0,
    retryCount: telemetry.retryCount || 0,
    rateLimitCount: telemetry.rateLimitCount || 0,
    retryAfterEvents: telemetry.retryAfterEvents || [],
    readbackVerificationDurationMs: telemetry.readbackDurationMs || executeMs || 0,
    lastRateLimitRemaining: telemetry.lastRateLimitRemaining || "",
  };
}

async function persistItemTelemetry(job, item, telemetry, status) {
  await GiniFullSyncItem.updateOne({ _id: item._id }, { $set: { telemetry } });
  const live = await GiniFullSyncJob.findById(job._id).lean();
  const previous = live?.telemetry || {};
  const retryablePause = status === "pending";
  const itemCount = retryablePause ? Number(previous.itemCount || 0) : Number(previous.itemCount || 0) + 1;
  const totalItemDurationMs = retryablePause
    ? Number(previous.totalItemDurationMs || 0)
    : Number(previous.totalItemDurationMs || 0) + Number(telemetry.totalItemDurationMs || 0);
  const actionStats = { ...(live?.actionStats || {}) };
  if (!retryablePause) {
    const action = String(item.requestedAction || "unknown");
    const bucket = actionStats[action] || { success: 0, failure: 0 };
    if (status === "verified_success" || status === "skipped") bucket.success += 1;
    else bucket.failure += 1;
    actionStats[action] = bucket;
  }
  await GiniFullSyncJob.updateOne(
    { _id: job._id },
    {
      $set: {
        actionStats,
        telemetry: {
          itemCount,
          totalItemDurationMs,
          averageItemDurationMs: itemCount ? Math.round(totalItemDurationMs / itemCount) : 0,
          apiRequestCount: Number(previous.apiRequestCount || 0) + Number(telemetry.apiRequestCount || 0),
          readRequestCount: Number(previous.readRequestCount || 0) + Number(telemetry.readRequestCount || 0),
          writeRequestCount: Number(previous.writeRequestCount || 0) + Number(telemetry.writeRequestCount || 0),
          retryCount: Number(previous.retryCount || 0) + Number(telemetry.retryCount || 0),
          rateLimitCount: Number(previous.rateLimitCount || 0) + Number(telemetry.rateLimitCount || 0),
          retryAfterEvents: [...(previous.retryAfterEvents || []), ...(telemetry.retryAfterEvents || [])],
          lastRetryAfter: String(
            (telemetry.retryAfterEvents || []).slice(-1)[0]?.retryAfter || previous.lastRetryAfter || ""
          ),
          lastRateLimitRemaining:
            telemetry.lastRateLimitRemaining !== "" && telemetry.lastRateLimitRemaining != null
              ? String(telemetry.lastRateLimitRemaining)
              : previous.lastRateLimitRemaining || "",
          lastRateLimitObservedAt:
            telemetry.lastRateLimitRemaining !== "" && telemetry.lastRateLimitRemaining != null
              ? new Date()
              : previous.lastRateLimitObservedAt || null,
          imageDownloadAndPreparationDurationMs:
            Number(previous.imageDownloadAndPreparationDurationMs || 0) +
            Number(telemetry.imageDownloadAndPreparationDurationMs || 0),
        },
      },
    }
  );
}

function syncOneMode(action) {
  if (action === "READY_TO_CREATE_SIMPLE") return "create_new";
  if (isCreateVariantAction(action)) return "create_variants";
  if (isUpdateVariantAction(action)) return "update_variants";
  return "update_existing";
}

function confirmPayload(action, previewId) {
  if (action === "READY_TO_CREATE_SIMPLE") {
    return {
      previewId,
      confirm: true,
      acknowledgeCreateOne: true,
      acknowledgeSkuPriceStockImages: true,
      acknowledgeHidden: true,
      acknowledgeNoUpdateOrDelete: true,
      acknowledgeNoCommissionRule: true,
      acknowledgeBrandOmitted: true,
      acknowledgeSecurityStock: true,
    };
  }
  if (isCreateVariantAction(action)) {
    return {
      previewId,
      confirm: true,
      acknowledgeCreateOneParent: true,
      acknowledgeReviewedVariants: true,
      acknowledgeHidden: true,
      acknowledgeVariantPayload: true,
      acknowledgeNoUpdateOrDelete: true,
      acknowledgeNoCommissionRule: true,
      acknowledgeBrandOmitted: true,
      acknowledgeSecurityStock: true,
    };
  }
  if (isUpdateVariantAction(action)) {
    return {
      previewId,
      confirm: true,
      acknowledgeNoCreate: true,
      acknowledgeVisibilityUnchanged: true,
      acknowledgePreserveVariants: true,
      acknowledgeNoCommissionRule: true,
    };
  }
  return {
    previewId,
    confirm: true,
    acknowledgeNoCreate: true,
    acknowledgeVisibilityUnchanged: true,
    acknowledgeNoCommissionRule: true,
  };
}

async function executeApprovedAction(item, administrator, lockOwner, jobId) {
  const mode = syncOneMode(item.requestedAction);
  const preview = await previewGiniSyncOneProduct(item.brownstoreProductId, administrator, { mode });
  if (preview.remoteIdentity?.reason === "rate_limited") {
    const err = new GiniClientError("Gini rate limit reached. Try again shortly.", {
      status: 429,
      code: "rate_limited",
      httpStatus: 429,
    });
    err.retryAfter = preview.remoteIdentity.retryAfter || "";
    throw err;
  }
  if (preview.blocked || preview.status !== "ready_for_confirmation") {
    return { status: "blocked", reason: "sync_one_preview_blocked", preview };
  }
  const previewOperation = preview.operation || preview.attempt?.operation || (mode === "update_existing" ? "update_existing" : mode);
  if (item.requestedAction === "READY_TO_CREATE_SIMPLE" && previewOperation !== "create_new") {
    return { status: "requires_revalidation", reason: "create_target_already_exists", preview };
  }
  if (item.requestedAction === "READY_TO_UPDATE_SIMPLE" && previewOperation && previewOperation !== "update_existing") {
    return { status: "requires_revalidation", reason: "update_target_missing", preview };
  }
  if (isCreateVariantAction(item.requestedAction) && previewOperation !== "create_variants") {
    return { status: "requires_revalidation", reason: "variant_create_no_longer_eligible", preview };
  }
  if (isUpdateVariantAction(item.requestedAction) && previewOperation !== "update_variants") {
    return { status: "requires_revalidation", reason: "variant_update_no_longer_eligible", preview };
  }
  if (
    preview.payload?.price != null &&
    Number(preview.payload.price) !== Number(item.approvedPrice) &&
    !isCreateVariantAction(item.requestedAction) &&
    !isUpdateVariantAction(item.requestedAction)
  ) {
    return { status: "requires_revalidation", reason: "approved_price_or_stock_changed", preview };
  }
  if (
    preview.payload?.quantity != null &&
    Number(preview.payload.quantity) !== Number(item.approvedStock) &&
    !isCreateVariantAction(item.requestedAction) &&
    !isUpdateVariantAction(item.requestedAction)
  ) {
    return { status: "requires_revalidation", reason: "approved_price_or_stock_changed", preview };
  }
  if (
    isUpdateVariantAction(item.requestedAction) &&
    (Number(preview.confirmation?.proposedPrice) !== Number(item.approvedPrice) ||
      Number(preview.confirmation?.proposedStock) !== Number(item.approvedStock))
  ) {
    return { status: "requires_revalidation", reason: "approved_price_or_stock_changed", preview };
  }

  await GiniFullSyncItem.updateOne(
    { _id: item._id },
    {
      $set: {
        syncOnePreviewId: preview.previewId,
        idempotencyKey: preview.idempotencyKey || item.idempotencyKey || "",
        status:
          item.requestedAction === "READY_TO_UPDATE_SIMPLE" || isUpdateVariantAction(item.requestedAction)
            ? "updating"
            : isCreateVariantAction(item.requestedAction)
              ? "creating_variants"
              : "creating",
      },
    }
  );

  const options = { lockOwner, jobId };
  let result;
  if (item.requestedAction === "READY_TO_CREATE_SIMPLE") {
    result = await confirmGiniSyncOneCreate(confirmPayload(item.requestedAction, preview.previewId), administrator, options);
  } else if (isCreateVariantAction(item.requestedAction)) {
    result = await confirmGiniSyncOneCreateVariants(confirmPayload(item.requestedAction, preview.previewId), administrator, options);
  } else if (isUpdateVariantAction(item.requestedAction)) {
    result = await confirmGiniSyncOneUpdateVariants(confirmPayload(item.requestedAction, preview.previewId), administrator, options);
  } else {
    result = await confirmGiniSyncOneUpdate(confirmPayload(item.requestedAction, preview.previewId), administrator, options);
  }
  return { result, preview };
}

function mapSyncOneResult(item, executed) {
  const result = executed.result || {};
  const status = result.status || "";
  if (status === "verified_success" && result.verified) {
    const verifiedVariantIds = (result.evidence?.checks?.variants || result.attempt?.verificationEvidence?.checks?.variants || []).map(
      (row) => String(row.giniVariantId || row.id || "")
    );
    const evidence = {
      ...(result.attempt?.verificationEvidence || {}),
      ...(result.evidence || {}),
      before: result.evidence?.before || result.attempt?.verificationEvidence?.before || result.attempt?.before || {},
      after: result.evidence?.after || result.attempt?.verificationEvidence?.after || result.attempt?.after || {},
    };
    const mutations =
      isUpdateVariantAction(item.requestedAction)
        ? variantMutationIds(item, evidence, verifiedVariantIds)
        : { updatedVariantIds: item.updatedVariantIds, unchangedVariantIds: item.unchangedVariantIds };
    return {
      status: "verified_success",
      reason: "verified",
      verifiedRemoteId: result.remoteProductId || result.attempt?.remoteProductId || "",
      verifiedVariantIds,
      ...mutations,
      syncOneAttemptId: result.attempt?.id || "",
      verificationEvidence: evidence,
    };
  }
  if (["partial_failure"].includes(status)) {
    const evidence = result.evidence || result.attempt?.verificationEvidence || {};
    const verifiedVariantIds = (evidence.checks?.variants || []).map((row) => String(row.giniVariantId || row.id || ""));
    const mutations =
      isUpdateVariantAction(item.requestedAction)
        ? variantMutationIds(item, evidence, verifiedVariantIds)
        : {};
    return {
      status: "partial_failure",
      reason: result.attempt?.errorMessage || "partial_failure",
      syncOneAttemptId: result.attempt?.id || "",
      verifiedVariantIds,
      verificationEvidence: evidence,
      ...mutations,
    };
  }
  if (["reconciliation_required", "uncertain_outcome", "accepted_or_queued", "parent_verified"].includes(status)) {
    return {
      status: "reconciliation_required",
      reason: result.attempt?.verificationResult || status,
      verifiedRemoteId: result.remoteProductId || "",
      syncOneAttemptId: result.attempt?.id || "",
    };
  }
  if (status === "duplicate_sku_conflict") {
    return { status: "blocked", reason: "duplicate_sku_conflict", syncOneAttemptId: result.attempt?.id || "" };
  }
  return {
    status: "failed",
    reason: result.attempt?.errorMessage || status || "write_failed",
    syncOneAttemptId: result.attempt?.id || "",
  };
}

async function processItem(job, item, merchant, administrator) {
  await assertCampaignJobWriteAllowed(job);
  if (item.status === "quarantined") {
    return { isolated: true };
  }
  try {
    await assertGiniSkuWritesAllowed(merchant.merchantId, [item.sku, ...(item.variantSkus || [])]);
  } catch (err) {
    if (err?.code === "unresolved_write_lock") {
      await GiniFullSyncItem.updateOne(
        { _id: item._id, status: { $ne: "quarantined" } },
        {
          $set: {
            status: "reconciliation_required",
            reason: "unresolved_write_lock",
            errorMessage: err.message,
            finishedAt: new Date(),
          },
        }
      );
      return { isolated: true };
    }
    throw err;
  }
  if (isAnyOperationallyExcludedSku([item.sku, ...(item.variantSkus || [])])) {
    await GiniFullSyncItem.updateOne(
      { _id: item._id },
      { $set: { status: "blocked", reason: "operational_sku_excluded", errorMessage: "operational_sku_excluded", finishedAt: new Date() } }
    );
    return { isolated: true };
  }
  if (String(item.requestedAction || "").startsWith("READY_TO_CREATE")) {
    const createSkus = [item.sku, ...(item.variantSkus || [])];
    let unresolved = null;
    for (const sku of createSkus) {
      unresolved = await findUnresolvedCreateEvidence(merchant.merchantId, sku);
      if (unresolved) break;
    }
    if (unresolved) {
      await GiniFullSyncItem.updateOne(
        { _id: item._id },
        {
          $set: {
            status: "reconciliation_required",
            reason: unresolved.reason,
            errorMessage: unresolved.reason,
            finishedAt: new Date(),
          },
        }
      );
      return { isolated: true };
    }
  }
  const lockOwner = `full_sync:${job._id}`;
  const startedAt = Date.now();
  startGiniTelemetry();
  let contextLoadMs = 0;
  let localValidationMs = 0;
  let remoteVerificationMs = 0;
  let executeMs = 0;
  const heartbeat = startGiniLockHeartbeat({
    renewWorker: () => heartbeatWorker(merchant.merchantId, job.workerId),
    merchantId: merchant.merchantId,
    brownstoreProductId: item.brownstoreProductId,
    owner: lockOwner,
    sku: String(item.requestedAction || "").startsWith("READY_TO_CREATE") ? item.sku : "",
  });
  try {
    await acquireGiniProductWriteLock({
      merchantId: merchant.merchantId,
      brownstoreProductId: item.brownstoreProductId,
      sku: item.sku,
      owner: lockOwner,
      jobId: String(job._id),
    });
    await GiniFullSyncItem.updateOne(
      { _id: item._id },
      { $set: { status: "validating", startedAt: item.startedAt || new Date() }, $inc: { attempts: 1 } }
    );
    const credentials = await resolveGiniCredentials();
    const contextStarted = Date.now();
    const context = await loadPreviewContext(merchant.merchantId, { liveDuplicateGroups: true });
    contextLoadMs = Date.now() - contextStarted;
    await heartbeat.assertOwned();
    const checked = await revalidateItem(item, merchant, credentials, context);
    localValidationMs = checked.localValidationMs || 0;
    remoteVerificationMs = checked.remoteVerificationMs || 0;
    if (!checked.ok) {
      await GiniFullSyncItem.updateOne(
        { _id: item._id },
        { $set: { status: checked.status, reason: checked.reason, errorMessage: checked.reason, finishedAt: new Date() } }
      );
      await markGiniSnapshotAttemptPendingIfWriteAttempted({
        merchantId: merchant.merchantId,
        productId: item.brownstoreProductId,
        sku: item.sku,
        jobId: String(job._id),
      });
      return { isolated: true };
    }
    if (checked.alreadyMatches) {
      await persistIdentityIfSafe(
        merchant.merchantId,
        item.brownstoreProductId,
        checked.remote.remoteGiniId || item.remoteGiniId,
        item.sku,
        ""
      );
      await recordVerifiedGiniSnapshot({
        merchantId: merchant.merchantId,
        local: checked.local,
        remoteGiniId: checked.remote.remoteGiniId || item.remoteGiniId,
        action: item.requestedAction,
        jobId: String(job._id),
        context,
      });
      const identity = await GiniProductIdentity.findOne({
        merchantId: merchant.merchantId,
        brownstoreProductId: item.brownstoreProductId,
      }).lean();
      const unchangedVariantIds =
        isUpdateVariantAction(item.requestedAction)
          ? uniqueIds((identity?.variants || []).map((row) => row.giniVariantId))
          : [];
      await GiniFullSyncItem.updateOne(
        { _id: item._id },
        {
          $set: {
            status: "skipped",
            reason: "already_up_to_date",
            verifiedRemoteId: checked.remote.remoteGiniId || item.remoteGiniId,
            updatedVariantIds: isUpdateVariantAction(item.requestedAction) ? [] : item.updatedVariantIds,
            unchangedVariantIds,
            finishedAt: new Date(),
          },
        }
      );
      return { isolated: true };
    }

    await heartbeat.assertOwned();
    const executeStarted = Date.now();
    const executed = await executeApprovedAction(item, administrator, lockOwner, String(job._id));
    executeMs = Date.now() - executeStarted;
    await heartbeat.assertOwned();
    if (executed.status) {
      await GiniFullSyncItem.updateOne(
        { _id: item._id },
        {
          $set: {
            status: executed.status,
            reason: executed.reason,
            errorMessage: executed.reason,
            syncOnePreviewId: executed.preview?.previewId || "",
            finishedAt: new Date(),
          },
        }
      );
      return { isolated: true };
    }
    const mapped = mapSyncOneResult(item, executed);
    if (mapped.status === "verified_success") {
      await persistIdentityIfSafe(
        merchant.merchantId,
        item.brownstoreProductId,
        mapped.verifiedRemoteId,
        item.sku,
        mapped.syncOneAttemptId
      );
      await recordVerifiedGiniSnapshot({
        merchantId: merchant.merchantId,
        local: checked.local,
        remoteGiniId: mapped.verifiedRemoteId,
        action: item.requestedAction,
        jobId: String(job._id),
        attemptId: mapped.syncOneAttemptId,
        context,
      });
    } else {
      await markGiniSnapshotAttemptPendingIfWriteAttempted({
        merchantId: merchant.merchantId,
        productId: item.brownstoreProductId,
        sku: item.sku,
        jobId: String(job._id),
        attemptId: mapped.syncOneAttemptId,
      });
    }
    await GiniFullSyncItem.updateOne(
      { _id: item._id },
      {
        $set: {
          ...mapped,
          errorMessage: mapped.status === "verified_success" ? "" : mapped.reason,
          finishedAt: new Date(),
        },
      }
    );
    return { isolated: mapped.status !== "verified_success" };
  } catch (err) {
    const systemic = systemicError(err);
    const revalidate = ["preview_changed", "identity_changed", "identity_failed", "sku_not_absent", "validation_failed"].includes(
      err.code
    );
    const blocked = ["duplicate_sku_conflict", "concurrent_write", "concurrent_create", "concurrent_update"].includes(err.code);
    if (heartbeat.lostOwnership() || err?.code === "lost_lock_ownership" || err?.code === "lost_worker_ownership") {
      await GiniFullSyncItem.updateOne(
        { _id: item._id },
        {
          $set: {
            status: "reconciliation_required",
            reason: "lost_lock_ownership",
            errorMessage: "Lock ownership was lost. Further writes stopped until the in-flight result is reconciled.",
            finishedAt: new Date(),
          },
        }
      );
      throw err?.code ? err : Object.assign(new Error("Gini lock ownership was lost."), { code: "lost_lock_ownership" });
    }
    const liveItem = await GiniFullSyncItem.findById(item._id).lean();
    let attemptId = err.syncOneAttemptId || liveItem?.syncOneAttemptId || item.syncOneAttemptId || "";
    const previewId = err.syncOnePreviewId || liveItem?.syncOnePreviewId || item.syncOnePreviewId || "";
    if (!attemptId && previewId) {
      const attempt = await GiniSyncOneAttempt.findOne({ previewId }).sort({ createdAt: -1 }).lean();
      attemptId = attempt ? String(attempt._id) : "";
    }
    const writeAttempted = Number(currentGiniTelemetry()?.writeRequestCount || 0) > 0;
    if ((isGiniRateLimited(err) || edgeBlockedError(err)) && !writeAttempted) {
      await GiniFullSyncItem.updateOne(
        { _id: item._id },
        {
          $set: {
            status: "pending",
            reason: edgeBlockedError(err) ? "edge_blocked_read" : "",
            errorMessage: edgeBlockedError(err) ? sanitizeGiniText(err.message) : "",
            finishedAt: null,
          },
        }
      );
      throw err;
    }
    await GiniFullSyncItem.updateOne(
      { _id: item._id },
      {
        $set: {
          status:
            isGiniRateLimited(err) || systemic || (edgeBlockedError(err) && writeAttempted)
              ? "reconciliation_required"
              : revalidate
                ? "requires_revalidation"
                : blocked
                  ? "blocked"
                  : "failed",
          reason: err.code || "write_failed",
          errorMessage: sanitizeGiniText(err.message),
          syncOneAttemptId: attemptId,
          syncOnePreviewId: previewId,
          finishedAt: new Date(),
        },
      }
    );
    await GiniFullSyncJob.updateOne({ _id: job._id }, { $inc: { failedRequests: 1 } });
    await markGiniSnapshotAttemptPendingIfWriteAttempted({
      merchantId: merchant.merchantId,
      productId: item.brownstoreProductId,
      sku: item.sku,
      jobId: String(job._id),
      attemptId,
    });
    if (systemic || isGiniRateLimited(err) || edgeBlockedError(err)) throw err;
    return { isolated: true };
  } finally {
    heartbeat.stop();
    const api = stopGiniTelemetry();
    const liveItem = await GiniFullSyncItem.findById(item._id).lean();
    const telemetry = itemTelemetrySnapshot({
      startedAt,
      contextLoadMs,
      localValidationMs,
      remoteVerificationMs,
      executeMs,
      api,
    });
    await persistItemTelemetry(job, item, telemetry, liveItem?.status || "");
    await releaseGiniProductWriteLock({
      merchantId: merchant.merchantId,
      brownstoreProductId: item.brownstoreProductId,
      owner: lockOwner,
    });
  }
}

async function lookupExactSku(credentials, sku) {
  return lookupExactSkuComplete(credentials, sku);
}

async function writeWasAttempted(item) {
  if (Number(item?.telemetry?.writeRequestCount || 0) > 0) return true;
  if (!item?.syncOneAttemptId) return false;
  const attempt = await GiniSyncOneAttempt.findById(item.syncOneAttemptId).lean();
  if (!attempt) return true;
  return ["creating", "sending", "uncertain_outcome", "accepted_or_queued", "failed", "verified_success"].includes(
    String(attempt.requestStatus || "")
  );
}

function hiddenRemote(value) {
  return value === 0 || value === false || value === "0";
}

function createMatchesApproved(detail, item) {
  return (
    String(detail?.sku || "") === String(item.sku) &&
    Number(detail?.price) === Number(item.approvedPrice) &&
    Number(detail?.quantity) === Number(item.approvedStock) &&
    hiddenRemote(detail?.is_visible)
  );
}

async function reconcileUncertainCreate(item, credentials) {
  let matches;
  try {
    matches = await lookupExactSku(credentials, item.sku);
  } catch (err) {
    item.status = "reconciliation_required";
    item.reason = isGiniEdgeBlocked(err) ? "edge_blocked" : "remote_lookup_failed";
    item.errorMessage = sanitizeGiniText(err.message);
    await item.save();
    return item;
  }
  if (matches.length > 1) {
    item.status = "reconciliation_required";
    item.reason = "ambiguous_remote_match";
    await item.save();
    return item;
  }
  if (!matches.length) {
    const attempted = await writeWasAttempted(item);
    if (!attempted) {
      item.status = "pending";
      item.reason = "verified_absent_retry_safe";
      item.errorMessage = "";
      item.finishedAt = null;
      await item.save();
      return item;
    }
    item.status = "reconciliation_required";
    item.reason = "verified_absent_insufficient_retry_evidence";
    item.errorMessage =
      "Exact SKU absence was established, but a previous create may have been sent. Absence alone is not authorization to retry.";
    await item.save();
    return item;
  }
  let detail = matches[0];
  try {
    detail = (await readExactRemoteProduct(credentials, matches[0].id)) || matches[0];
  } catch (err) {
    item.status = "reconciliation_required";
    item.reason = isGiniEdgeBlocked(err) ? "edge_blocked" : "remote_lookup_failed";
    item.errorMessage = sanitizeGiniText(err.message);
    await item.save();
    return item;
  }
  if (String(detail?.sku || "") !== String(item.sku)) {
    item.status = "reconciliation_required";
    item.reason = "remote_mismatch_requires_review";
    item.verifiedRemoteId = String(detail.id || "");
    await item.save();
    return item;
  }
  const remoteMerchantId = String(detail?.merchant_id || detail?.merchantId || detail?.merchant?.id || "");
  if (remoteMerchantId && remoteMerchantId !== String(item.merchantId || "")) {
    item.status = "reconciliation_required";
    item.reason = "merchant_ownership_mismatch";
    item.verifiedRemoteId = String(detail.id || "");
    await item.save();
    return item;
  }
  if (!createMatchesApproved(detail, item)) {
    item.status = "reconciliation_required";
    item.reason = "remote_mismatch_requires_review";
    item.verifiedRemoteId = String(detail.id || "");
    item.remoteGiniId = String(detail.id || item.remoteGiniId || "");
    await item.save();
    return item;
  }
  item.status = "verified_success";
  item.reason = "reconciled_existing_create";
  item.verifiedRemoteId = String(detail.id || "");
  item.remoteGiniId = String(detail.id || "");
  item.errorMessage = "";
  item.finishedAt = new Date();
  await item.save();
  await persistIdentityIfSafe(
    item.merchantId,
    item.brownstoreProductId,
    item.verifiedRemoteId,
    item.sku,
    item.syncOneAttemptId
  );
  const product = await Product.findById(item.brownstoreProductId).select(PRODUCT_SELECT).lean();
  if (product) {
    const context = await loadPreviewContext(item.merchantId, { liveDuplicateGroups: true });
    const local = evaluateLocalReadiness(product, context);
    await recordVerifiedGiniSnapshot({
      merchantId: item.merchantId,
      local,
      remoteGiniId: item.verifiedRemoteId,
      action: item.requestedAction,
      jobId: item.jobId,
      attemptId: item.syncOneAttemptId,
      context,
    });
  }
  return item;
}

async function reconcileUncertainUpdate(item, credentials) {
  const remoteId = String(item.verifiedRemoteId || item.remoteGiniId || item.expectedRemoteProductId || "");
  if (!remoteId) {
    item.status = "reconciliation_required";
    item.reason = "missing_verified_identity";
    await item.save();
    return item;
  }
  let matches;
  try {
    matches = await lookupExactSku(credentials, item.sku);
  } catch (err) {
    item.status = "reconciliation_required";
    item.reason = isGiniEdgeBlocked(err) ? "edge_blocked" : "remote_lookup_failed";
    item.errorMessage = sanitizeGiniText(err.message);
    await item.save();
    return item;
  }
  if (matches.length > 1) {
    item.status = "reconciliation_required";
    item.reason = "ambiguous_remote_match";
    await item.save();
    return item;
  }
  if (!matches.length || String(matches[0].id) !== remoteId) {
    item.status = "reconciliation_required";
    item.reason = matches.length ? "identity_mismatch" : "update_target_missing";
    await item.save();
    return item;
  }
  let detail;
  try {
    detail = await readExactRemoteProduct(credentials, remoteId);
  } catch (err) {
    item.status = "reconciliation_required";
    item.reason = isGiniEdgeBlocked(err) ? "edge_blocked" : "remote_lookup_failed";
    item.errorMessage = sanitizeGiniText(err.message);
    await item.save();
    return item;
  }
  if (!detail || String(detail.sku || "") !== String(item.sku) || String(detail.id || "") !== remoteId) {
    item.status = "reconciliation_required";
    item.reason = "identity_mismatch";
    await item.save();
    return item;
  }
  const priceMatches = Number(detail.price) === Number(item.approvedPrice);
  const stockMatches = Number(detail.quantity) === Number(item.approvedStock);
  if (priceMatches && stockMatches) {
    item.status = "verified_success";
    item.reason = "reconciled_existing_update";
    item.verifiedRemoteId = remoteId;
    item.remoteGiniId = remoteId;
    item.errorMessage = "";
    item.finishedAt = new Date();
    await item.save();
    return item;
  }
  const attempted = await writeWasAttempted(item);
  if (!attempted) {
    item.status = "pending";
    item.reason = "verified_unapplied_retry_safe";
    item.errorMessage = "";
    item.finishedAt = null;
    await item.save();
    return item;
  }
  item.status = "reconciliation_required";
  item.reason = "remote_write_requires_review";
  item.errorMessage = "The remote update outcome is still uncertain. Resume stays blocked until administrator review.";
  await item.save();
  return item;
}

async function reconcileInterruptedItems(job, merchant) {
  const items = await GiniFullSyncItem.find({
    jobId: String(job._id),
    status: { $in: [...PROCESSING_STATUSES, "reconciliation_required"] },
  });
  const credentials = await resolveGiniCredentials();
  for (const item of items) {
    try {
      if (item.syncOneAttemptId) {
        const attempt = await GiniSyncOneAttempt.findById(item.syncOneAttemptId).lean();
        if (attempt?.requestStatus === "verified_success") {
          item.status = "verified_success";
          item.reason = "reconciled_verified";
          item.verifiedRemoteId = attempt.remoteProductId || item.verifiedRemoteId;
          const evidence = attempt.verificationEvidence || {};
          const verifiedVariantIds = (evidence.checks?.variants || []).map((row) => String(row.giniVariantId || row.id || ""));
          if (isUpdateVariantAction(item.requestedAction)) {
            const mutations = variantMutationIds(item, evidence, verifiedVariantIds);
            item.verifiedVariantIds = verifiedVariantIds;
            item.updatedVariantIds = mutations.updatedVariantIds;
            item.unchangedVariantIds = mutations.unchangedVariantIds;
            item.verificationEvidence = evidence;
          }
          item.finishedAt = new Date();
          await item.save();
          continue;
        }
      }
      if (item.requestedAction !== "READY_TO_UPDATE_SIMPLE" && !isUpdateVariantAction(item.requestedAction) && item.sku) {
        if (!item.verifiedRemoteId && !item.remoteGiniId) {
          await reconcileUncertainCreate(item, credentials);
          continue;
        }
        const listed = await giniGetProduct({ ...credentials, timeoutMs: 15000 }, item.verifiedRemoteId || item.remoteGiniId).catch(() => null);
        if (listed?.json?.data) {
          item.status = "reconciliation_required";
          item.reason = "remote_write_requires_review";
          await item.save();
          continue;
        }
      }
      if (item.requestedAction === "READY_TO_UPDATE_SIMPLE" && item.sku) {
        await reconcileUncertainUpdate(item, credentials);
        continue;
      }
      if (PROCESSING_STATUSES.includes(item.status)) {
        item.status = "reconciliation_required";
        item.reason = "interrupted_before_verification";
        await item.save();
      }
    } catch (err) {
      item.status = "reconciliation_required";
      item.reason = sanitizeGiniText(err.message);
      await item.save();
    }
  }
}

async function persistJobRateLimitObservation(jobId, remaining, retryAfter = "") {
  const live = await GiniFullSyncJob.findById(jobId).lean();
  const previous = live?.telemetry || {};
  await GiniFullSyncJob.updateOne(
    { _id: jobId },
    {
      $set: {
        telemetry: {
          ...previous,
          lastRateLimitRemaining: remaining == null || remaining === "" ? previous.lastRateLimitRemaining || "" : String(remaining),
          lastRateLimitObservedAt: new Date(),
          lastRetryAfter: retryAfter || previous.lastRetryAfter || "",
        },
      },
    }
  );
}

async function pingJobRateLimitQuota(job) {
  const credentials = await resolveGiniCredentials();
  try {
    const ping = await giniPing({ ...credentials, timeoutMs: 15000 });
    await persistJobRateLimitObservation(job._id, ping.rateLimitRemaining || "", "");
    return { remaining: ping.rateLimitRemaining || "", retryAfter: "" };
  } catch (err) {
    if (isGiniRateLimited(err)) {
      await persistJobRateLimitObservation(job._id, err.rateLimitRemaining || "0", err.retryAfter || "");
    }
    throw err;
  }
}

async function refreshJobRateLimitQuota(job, needed) {
  const live = await GiniFullSyncJob.findById(job._id).lean();
  const telemetry = live?.telemetry || job?.telemetry || {};
  const remaining = telemetry.lastRateLimitRemaining;
  const fresh = observationIsFresh(telemetry.lastRateLimitObservedAt);
  if (fresh && remaining === "") {
    return { remaining: "", retryAfter: telemetry.lastRetryAfter || "" };
  }
  if (fresh && remaining !== "" && !remainingQuotaInsufficient(remaining, needed)) {
    return { remaining, retryAfter: telemetry.lastRetryAfter || "" };
  }
  return pingJobRateLimitQuota(job);
}

async function finishJob(jobId, status, lastError = "") {
  await recountJob(jobId);
  const job = await GiniFullSyncJob.findById(jobId).lean();
  const issues =
    (job.failedCount || 0) +
    (job.partialFailureCount || 0) +
    (job.reconciliationRequiredCount || 0) +
    (job.requiresRevalidationCount || 0) +
    (job.blockedItemCount || 0);
  const finalStatus = status === "completed" && issues ? "completed_with_issues" : status;
  await touchJob(jobId, {
    status: finalStatus,
    currentProductId: "",
    currentSku: "",
    lastError,
    finishedAt: TERMINAL_JOB_STATUSES.includes(finalStatus) ? new Date() : null,
    workerId: "",
  });
}

async function runJob(jobId) {
  const workerId = crypto.randomBytes(8).toString("hex");
  let merchantId = "";
  try {
    const job = await GiniFullSyncJob.findById(jobId);
    if (!job) return;
    merchantId = job.merchantId;
    await assertCampaignJobWriteAllowed(job);
    await primeUnresolvedCreateEvidenceCache(job.merchantId);
    const merchant = await currentMerchant();
    if (merchant.merchantId !== job.merchantId) fail("Merchant identity changed.", 409, "merchant_mismatch");
    await acquireWorkerLock(merchant.merchantId, String(job._id), workerId);
    await touchJob(jobId, { status: "running", workerId, startedAt: job.startedAt || new Date(), lastError: "" });
    if (job.status === "interrupted" || job.status === "paused") {
      await reconcileInterruptedItems(job, merchant);
    }
    const administrator = { id: job.administratorId, email: job.administratorEmail };
    let consecutiveSystemic = 0;
    while (true) {
      await heartbeatWorker(merchant.merchantId, workerId);
      const live = await GiniFullSyncJob.findById(jobId).lean();
      if (!live) return;
      if (live.cancelRequested || live.status === "cancel_requested") {
        await GiniFullSyncItem.updateMany(
          { jobId: String(jobId), status: "pending" },
          { $set: { status: "skipped", reason: "cancelled", finishedAt: new Date() } }
        );
        await finishJob(jobId, "cancelled");
        return;
      }
      if (live.pauseRequested || live.status === "paused") {
        await touchJob(jobId, { status: "paused", pauseRequested: false });
        await recountJob(jobId);
        return;
      }
      try {
        await assertCampaignJobWriteAllowed(live);
      } catch (err) {
        await touchJob(jobId, { status: "paused", lastError: "Live Gini bulk execution was disabled before the next write." });
        await recountJob(jobId);
        return;
      }
      const next = await GiniFullSyncItem.findOne({ jobId: String(jobId), status: "pending" }).sort({ skuNormalized: 1 });
      if (!next) {
        await finishJob(jobId, "completed");
        return;
      }
      try {
        const quota = await refreshJobRateLimitQuota(live, estimatedGiniCallsForItem(next));
        if (remainingQuotaInsufficient(quota.remaining, estimatedGiniCallsForItem(next))) {
          await touchJob(jobId, {
            status: "paused",
            lastError: "Paused because the remaining Gini rate limit is too low for the next item.",
          });
          await recountJob(jobId);
          return;
        }
        await touchJob(jobId, { currentProductId: next.brownstoreProductId, currentSku: next.sku });
        await processItem(live, next, merchant, administrator);
        consecutiveSystemic = 0;
        const afterItem = await GiniFullSyncJob.findById(jobId).lean();
        const remaining = Number(afterItem?.telemetry?.lastRateLimitRemaining);
        if (afterItem?.telemetry?.lastRateLimitRemaining !== "" && Number.isFinite(remaining) && remaining <= 2) {
          await touchJob(jobId, { status: "paused", lastError: "Paused because the remaining Gini rate limit is low." });
          await recountJob(jobId);
          return;
        }
        if (live.source === "changed_campaign") {
          const finishedItem = await GiniFullSyncItem.findById(next._id).lean();
          if (
            finishedItem &&
            (["reconciliation_required", "partial_failure"].includes(finishedItem.status) ||
              ["server_error", "timeout", "network_error"].includes(finishedItem.reason))
          ) {
            await finishJob(jobId, "interrupted", "Uncertain write requires reconciliation before the campaign can continue.");
            return;
          }
        }
      } catch (err) {
        if (["concurrent_write", "concurrent_create", "concurrent_update"].includes(err?.code)) {
          consecutiveSystemic = 0;
        } else if (err?.code === "rate_limited" || Number(err?.httpStatus) === 429) {
          await touchJob(jobId, {
            status: "paused",
            lastError: sanitizeGiniText(err.message || "Paused after a Gini rate-limit response."),
          });
          await recountJob(jobId);
          return;
        } else if (isGiniEdgeBlocked(err)) {
          const uncertain = await GiniFullSyncItem.countDocuments({
            jobId: String(jobId),
            status: { $in: ["reconciliation_required", "partial_failure"] },
          });
          await persistJobRateLimitObservation(jobId, "", err.retryAfter || "");
          await touchJob(jobId, {
            status: uncertain ? "interrupted" : "paused",
            lastError: sanitizeGiniText(
              uncertain
                ? "Uncertain write requires reconciliation before the campaign can continue."
                : err.message || "Paused after a Gini edge-block response."
            ),
          });
          await recountJob(jobId);
          return;
        } else if (err?.code === "lost_lock_ownership" || err?.code === "lost_worker_ownership") {
          await finishJob(jobId, "interrupted", sanitizeGiniText(err.message || "Lock ownership was lost."));
          return;
        } else {
          consecutiveSystemic += 1;
          if (systemicError(err) || consecutiveSystemic >= SYSTEMIC_FAILURE_LIMIT) {
            await finishJob(jobId, "failed", sanitizeGiniText(err.message));
            return;
          }
        }
      }
      await recountJob(jobId);
      await sleep(50);
    }
  } catch (err) {
    if (err?.code === "lost_lock_ownership" || err?.code === "lost_worker_ownership") {
      await finishJob(jobId, "interrupted", sanitizeGiniText(err.message || "Lock ownership was lost."));
    } else {
      await finishJob(jobId, "failed", sanitizeGiniText(err?.message || "Full Sync failed."));
    }
  } finally {
    clearUnresolvedCreateEvidenceCache();
    if (merchantId) await releaseWorkerLock(merchantId, workerId);
    worker = null;
    workerMerchantId = "";
  }
}

function startWorker(jobId, merchantId) {
  if (worker) return;
  workerMerchantId = merchantId;
  worker = runJob(jobId);
}

export async function resumeAuthorizedGiniFullSyncJob(jobId) {
  assertGiniBulkExecutionAllowed();
  await assertGiniSafetyIndexes();
  const job = await GiniFullSyncJob.findById(jobId);
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (job.source !== "changed_campaign") fail("This job is not a campaign-authorized batch.", 409, "wrong_source");
  await assertCampaignJobWriteAllowed(job);
  if (!["paused", "interrupted"].includes(job.status)) fail("This campaign batch is not paused.", 409, "not_paused");
  const uncertain = await GiniFullSyncItem.countDocuments({
    jobId: String(job._id),
    status: { $in: ["reconciliation_required", "partial_failure"] },
  });
  if (uncertain) fail("Uncertain writes require reconciliation before this batch can resume.", 409, "reconciliation_required");
  if (worker) fail("Another Full Sync worker already owns this merchant.", 409, "worker_owned");
  job.status = "queued";
  job.pauseRequested = false;
  job.cancelRequested = false;
  await job.save();
  startWorker(String(job._id), job.merchantId);
  return { jobId: String(job._id), started: true };
}

export async function reconcileAuthorizedGiniFullSyncJob(jobId, merchant) {
  const job = await GiniFullSyncJob.findById(jobId);
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (job.source !== "changed_campaign") fail("This job is not a campaign-authorized batch.", 409, "wrong_source");
  await reconcileInterruptedItems(job, merchant);
  await recountJob(String(job._id));
  return GiniFullSyncJob.findById(jobId).lean();
}

export async function startAuthorizedGiniFullSyncJob(jobId) {
  assertGiniBulkExecutionAllowed();
  await assertGiniSafetyIndexes();
  const job = await GiniFullSyncJob.findById(jobId);
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (job.source !== "changed_campaign") fail("This job is not a campaign-authorized batch.", 409, "wrong_source");
  await assertCampaignJobWriteAllowed(job);
  if (job.status !== "queued") fail("This campaign batch is not queued for execution.", 409, "not_queued");
  if (!job.campaignId || !job.approvalEvidence?.campaignConfirmationId) {
    fail("Campaign batch execution requires the original campaign confirmation.", 409, "confirmation_required");
  }
  if (Number(job.frozenConcurrency || 1) !== 1) fail("Write concurrency must remain 1.", 409, "invalid_concurrency");
  if (Number(job.selectedCount || 0) > HARD_MAX_BATCH_LIMIT || Number(job.selectedCount || 0) > Number(job.batchLimit || 0)) {
    fail("Internal campaign batches cannot exceed the frozen batch limit.", 409, "batch_limit");
  }
  const backup = await evaluateGiniBackupPreflight(job.merchantId);
  if (!backup.ok) fail(backup.message, 409, backup.blocker);
  if (worker) fail("Another Full Sync worker already owns this merchant.", 409, "worker_owned");
  startWorker(String(job._id), job.merchantId);
  return { jobId: String(job._id), started: true };
}

export async function markInterruptedGiniFullSyncs() {
  await completeRegisteringUnresolvedWriteLocks();
  await GiniFullSyncJob.updateMany(
    { status: { $in: ["queued", "running", "cancel_requested"] } },
    {
      $set: {
        status: "interrupted",
        lastError: "Full Sync interrupted before completion.",
        workerId: "",
      },
    }
  );
  await GiniFullSyncItem.updateMany(
    { status: { $in: PROCESSING_STATUSES } },
    { $set: { status: "reconciliation_required", reason: "interrupted_before_verification" } }
  );
}

export async function getGiniFullSyncStatus(jobId = "") {
  const merchant = await currentMerchant().catch(() => null);
  if (!merchant?.merchantId) return publicJob(null, { merchantId: "" });
  const job = jobId
    ? await GiniFullSyncJob.findOne({ _id: jobId, merchantId: merchant.merchantId }).lean()
    : await GiniFullSyncJob.findOne({ merchantId: merchant.merchantId, source: { $nin: ["changed", "changed_campaign"] } }).sort({ createdAt: -1 }).lean();
  if (!job) return publicJob(null, { merchantId: merchant.merchantId, merchantName: merchant.merchantName });
  const counts = await computeJobCounts(String(job._id));
  const preflight = await getGiniFullSyncPreflight();
  return publicJob(
    { ...job, ...counts },
    {
      merchantName: merchant.merchantName,
      preflight,
      activeProcessingMs: await activeProcessingMs(job),
    }
  );
}

export async function listGiniFullSyncItems(query = {}) {
  const merchant = await currentMerchant();
  const job = query.jobId
    ? await GiniFullSyncJob.findOne({ _id: query.jobId, merchantId: merchant.merchantId }).lean()
    : await GiniFullSyncJob.findOne({ merchantId: merchant.merchantId, source: { $nin: ["changed", "changed_campaign"] } }).sort({ createdAt: -1 }).lean();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(query.limit) || 25));
  if (!job) return { items: [], pagination: { page, limit, total: 0, pages: 0 } };
  const filter = { merchantId: merchant.merchantId, jobId: String(job._id) };
  if (query.status) filter.status = String(query.status);
  const [total, rows] = await Promise.all([
    GiniFullSyncItem.countDocuments(filter),
    GiniFullSyncItem.find(filter)
      .sort({ skuNormalized: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);
  return {
    items: rows.map(publicItem),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    job: publicJob(job),
  };
}

function syncSourceFilter(source, previewJobId = "", campaignId = "") {
  if (source === "changed_campaign") {
    const filter = { source: "changed_campaign" };
    if (campaignId) filter.campaignId = String(campaignId);
    return filter;
  }
  const filter = source === "changed" ? { source: "changed" } : { source: { $nin: ["changed", "changed_campaign"] } };
  if (source === "changed" && previewJobId) filter.previewJobId = String(previewJobId);
  return filter;
}

export async function pauseGiniFullSync(options = {}) {
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ["queued", "running"] },
    ...syncSourceFilter(options.source, options.previewJobId, options.campaignId),
  });
  if (!job) {
    const latest = await GiniFullSyncJob.findOne({
      merchantId: merchant.merchantId,
      ...syncSourceFilter(options.source, options.previewJobId, options.campaignId),
    })
      .sort({ createdAt: -1 })
      .lean();
    if (latest && isTerminalJobStatus(latest.status)) {
      fail("A completed or cancelled Full Sync job cannot be paused.", 409, "terminal_job");
    }
    return getGiniFullSyncStatus();
  }
  job.pauseRequested = true;
  await job.save();
  return getGiniFullSyncStatus(String(job._id));
}

export async function cancelGiniFullSync(options = {}) {
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ["queued", "running", "paused", "interrupted", "awaiting_confirmation"] },
    ...syncSourceFilter(options.source, options.previewJobId, options.campaignId),
  });
  if (!job) {
    const latest = await GiniFullSyncJob.findOne({
      merchantId: merchant.merchantId,
      ...syncSourceFilter(options.source, options.previewJobId, options.campaignId),
    })
      .sort({ createdAt: -1 })
      .lean();
    if (latest && isTerminalJobStatus(latest.status)) {
      fail("A completed or cancelled Full Sync job cannot be cancelled again.", 409, "terminal_job");
    }
    return getGiniFullSyncStatus();
  }
  if (isTerminalJobStatus(job.status)) {
    fail("A completed or cancelled Full Sync job cannot be cancelled again.", 409, "terminal_job");
  }
  if (job.status === "awaiting_confirmation") {
    job.status = "cancelled";
    job.finishedAt = new Date();
    await job.save();
    await GiniFullSyncItem.updateMany({ jobId: String(job._id), status: "pending" }, { $set: { status: "skipped", reason: "cancelled" } });
    return getGiniFullSyncStatus(String(job._id));
  }
  job.cancelRequested = true;
  job.status = job.status === "paused" || job.status === "interrupted" ? "cancelled" : "cancel_requested";
  if (job.status === "cancelled") {
    job.finishedAt = new Date();
    await GiniFullSyncItem.updateMany({ jobId: String(job._id), status: "pending" }, { $set: { status: "skipped", reason: "cancelled" } });
  }
  await job.save();
  return getGiniFullSyncStatus(String(job._id));
}

export async function resumeGiniFullSync(administrator = {}, options = {}) {
  if (options.source === "changed_campaign") assertGiniBulkExecutionAllowed();
  else assertLegacyGiniBulkWriteAllowed();
  await assertGiniSafetyIndexes();
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ["paused", "interrupted"] },
    ...syncSourceFilter(options.source, options.previewJobId, options.campaignId),
  });
  if (!job) fail("There is no paused or interrupted Full Sync to resume.", 409, "nothing_to_resume");
  if (isTerminalJobStatus(job.status)) {
    fail("A completed or cancelled Full Sync job cannot be resumed.", 409, "terminal_job");
  }
  const uncertain = await GiniFullSyncItem.countDocuments({
    jobId: String(job._id),
    status: { $in: ["reconciliation_required", "partial_failure"] },
  });
  if (uncertain) {
    await reconcileInterruptedItems(job, merchant);
  }
  const stillUncertain = await GiniFullSyncItem.countDocuments({
    jobId: String(job._id),
    status: { $in: ["reconciliation_required", "partial_failure"] },
  });
  if (stillUncertain) {
    job.status = "interrupted";
    job.lastError = "Interrupted operations still require reconciliation before Full Sync can resume.";
    await job.save();
    fail(
      "Interrupted operations still require reconciliation before Full Sync can resume.",
      409,
      "reconciliation_required"
    );
  }
  job.status = "queued";
  job.pauseRequested = false;
  job.cancelRequested = false;
  job.administratorId = String(administrator.id || job.administratorId || "");
  job.administratorEmail = String(administrator.email || job.administratorEmail || "");
  await job.save();
  startWorker(String(job._id), merchant.merchantId);
  return getGiniFullSyncStatus(String(job._id));
}

export async function reconcileGiniFullSync(input = {}, administrator = {}) {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to reconcile uncertain products.", 400, "confirmation_required");
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findOne({ _id: input.jobId, merchantId: merchant.merchantId });
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (isTerminalJobStatus(job.status)) {
    fail("A completed or cancelled Full Sync job cannot be reconciled for further writes.", 409, "terminal_job");
  }
  await reconcileInterruptedItems(job, merchant);
  await recountJob(String(job._id));
  job.lastActivityAt = new Date();
  job.administratorId = String(administrator.id || job.administratorId || "");
  job.administratorEmail = String(administrator.email || job.administratorEmail || "");
  await job.save();
  return getGiniFullSyncStatus(String(job._id));
}

export async function recoverGiniFullSync(input = {}, administrator = {}) {
  assertLegacyGiniBulkWriteAllowed();
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to recover Full Sync.", 400, "confirmation_required");
  await assertGiniSafetyIndexes();
  if (input.approveRecovery !== true) {
    fail("Administrator acknowledgement alone cannot recover or continue this Full Sync job.", 409, "recovery_approval_required");
  }
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findOne({ _id: input.jobId, merchantId: merchant.merchantId });
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (isTerminalJobStatus(job.status)) {
    fail("A completed or cancelled Full Sync job cannot be recovered or restarted.", 409, "terminal_job");
  }
  if (["queued", "running", "cancel_requested"].includes(job.status)) {
    fail("This Full Sync job is already active.", 409, "sync_running");
  }
  await reconcileInterruptedItems(job, merchant);
  const unresolved = await GiniFullSyncItem.find({
    jobId: String(job._id),
    status: { $in: ["reconciliation_required", "partial_failure"] },
  });
  const blockedReview = unresolved.filter(
    (item) =>
      !["verified_absent_awaiting_retry_approval", "verified_absent_insufficient_retry_evidence"].includes(item.reason)
  );
  if (blockedReview.length) {
    fail("Unresolved products still require administrator review before recovery.", 409, "reconciliation_required");
  }
  if (unresolved.length) {
    fail(
      "An absent remote SKU is not sufficient authorization to retry an uncertain create. Reconcile the unresolved create before any further write.",
      409,
      "uncertain_create_requires_reconciliation"
    );
  }
  const pending = await GiniFullSyncItem.countDocuments({ jobId: String(job._id), status: "pending" });
  if (!pending) {
    await recountJob(String(job._id));
    return getGiniFullSyncStatus(String(job._id));
  }
  job.status = "queued";
  job.pauseRequested = false;
  job.cancelRequested = false;
  job.administratorId = String(administrator.id || job.administratorId || "");
  job.administratorEmail = String(administrator.email || job.administratorEmail || "");
  await job.save();
  startWorker(String(job._id), merchant.merchantId);
  return getGiniFullSyncStatus(String(job._id));
}

export async function retryFailedGiniFullSync(input = {}, administrator = {}) {
  assertLegacyGiniBulkWriteAllowed();
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to retry failed products.", 400, "confirmation_required");
  await assertGiniSafetyIndexes();
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findOne({ _id: input.jobId, merchantId: merchant.merchantId });
  if (!job) fail("Full Sync job was not found.", 404, "missing_job");
  if (isTerminalJobStatus(job.status) && job.status !== "completed_with_issues") {
    fail("A completed or cancelled Full Sync job cannot retry writes.", 409, "terminal_job");
  }
  const blocked = await GiniFullSyncItem.countDocuments({
    jobId: String(job._id),
    status: { $in: ["reconciliation_required", "partial_failure"] },
  });
  if (blocked) {
    fail("Administrator acknowledgement alone cannot retry unresolved creates. Reconcile first, then approve recovery.", 409, "reconciliation_required");
  }
  const failed = await GiniFullSyncItem.countDocuments({ jobId: String(job._id), status: "failed" });
  if (!failed) fail("There are no failed products eligible for retry.", 409, "nothing_to_retry");
  await GiniFullSyncItem.updateMany(
    { jobId: String(job._id), status: { $in: ["failed"] } },
    { $set: { status: "pending", reason: "", errorMessage: "", finishedAt: null } }
  );
  job.status = "queued";
  job.administratorId = String(administrator.id || job.administratorId || "");
  job.administratorEmail = String(administrator.email || job.administratorEmail || "");
  await job.save();
  startWorker(String(job._id), merchant.merchantId);
  return getGiniFullSyncStatus(String(job._id));
}

export async function recoverGiniFullSyncVariantItem(input = {}, administrator = {}) {
  assertLegacyGiniBulkWriteAllowed();
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to resume variant recovery.", 400, "confirmation_required");
  await assertGiniSafetyIndexes();
  const merchant = await currentMerchant();
  const item = await GiniFullSyncItem.findOne({ _id: input.itemId, merchantId: merchant.merchantId });
  if (!item) fail("Full Sync item was not found.", 404, "missing_item");
  if (!["partial_failure", "reconciliation_required"].includes(item.status)) {
    fail("This item is not waiting for approved variant recovery.", 409, "resume_not_allowed");
  }
  const parentJob = await GiniFullSyncJob.findOne({ _id: item.jobId, merchantId: merchant.merchantId }).lean();
  if (parentJob && isTerminalJobStatus(parentJob.status)) {
    fail("A completed or cancelled Full Sync job cannot recover variants.", 409, "terminal_job");
  }
  const result = await resumeGiniSyncOneCreateVariants(
    {
      attemptId: item.syncOneAttemptId,
      confirm: true,
      acknowledgeResumeSameParent: true,
    },
    administrator,
    { lockOwner: `full_sync:${item.jobId}`, jobId: item.jobId }
  );
  const mapped = mapSyncOneResult(item, { result });
  item.status = mapped.status;
  item.reason = mapped.reason;
  item.verifiedRemoteId = mapped.verifiedRemoteId || item.verifiedRemoteId;
  item.verifiedVariantIds = mapped.verifiedVariantIds || item.verifiedVariantIds;
  item.updatedVariantIds = mapped.updatedVariantIds || item.updatedVariantIds;
  item.unchangedVariantIds = mapped.unchangedVariantIds || item.unchangedVariantIds;
  item.finishedAt = new Date();
  await item.save();
  await recountJob(item.jobId);
  return publicItem(item);
}

export async function listGiniFullSyncHistory(query = {}) {
  const merchant = await currentMerchant();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(query.limit) || 20));
  const filter = { merchantId: merchant.merchantId, source: { $nin: ["changed", "changed_campaign"] } };
  const [total, rows] = await Promise.all([
    GiniFullSyncJob.countDocuments(filter),
    GiniFullSyncJob.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);
  return {
    jobs: rows.map((job) => ({
      ...publicJob(job),
      confirmationActive: job.status === "awaiting_confirmation" && !job.confirmationConsumedAt,
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
  };
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export async function streamGiniFullSyncCsv(query = {}, writable) {
  const merchant = await currentMerchant();
  const job = query.jobId
    ? await GiniFullSyncJob.findOne({ _id: query.jobId, merchantId: merchant.merchantId }).lean()
    : await GiniFullSyncJob.findOne({ merchantId: merchant.merchantId, source: { $nin: ["changed", "changed_campaign"] } }).sort({ createdAt: -1 }).lean();
  if (!job) fail("No Full Sync job is available to export.", 404, "missing_job");
  const header = [
    "jobId",
    "sku",
    "brownstoreProductId",
    "requestedAction",
    "status",
    "reason",
    "approvedPrice",
    "approvedStock",
    "verifiedRemoteId",
    "updatedVariantIds",
    "unchangedVariantIds",
    "attempts",
    "errorMessage",
  ];
  writable.write(`${header.join(",")}\n`);
  const cursor = GiniFullSyncItem.find({ merchantId: merchant.merchantId, jobId: String(job._id) })
    .sort({ skuNormalized: 1 })
    .lean()
    .cursor();
  for await (const row of cursor) {
    writable.write(
      `${[
        job._id,
        row.sku,
        row.brownstoreProductId,
        row.requestedAction,
        row.status,
        row.reason,
        row.approvedPrice,
        row.approvedStock,
        row.verifiedRemoteId,
        (row.updatedVariantIds || []).join("|"),
        (row.unchangedVariantIds || []).join("|"),
        row.attempts,
        row.errorMessage,
      ]
        .map(csvEscape)
        .join(",")}\n`
    );
  }
}

export { BACKUP_ADMIN_STEPS };
