import crypto from "node:crypto";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniFullSyncJob } from "../models/GiniFullSyncJob.js";
import { GiniFullSyncItem } from "../models/GiniFullSyncItem.js";
import { GiniFullSyncConfig } from "../models/GiniFullSyncConfig.js";
import { GiniFullSyncWorkerLock } from "../models/GiniFullSyncWorkerLock.js";
import { GiniChangedSyncCampaign } from "../models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignConfirmation } from "../models/GiniChangedSyncCampaignConfirmation.js";
import { GiniClientError } from "./giniClient.js";
import { evaluateGiniBackupPreflight } from "./giniBackupEvidence.js";
import {
  reconcileAuthorizedGiniFullSyncJob,
  resumeAuthorizedGiniFullSyncJob,
  startAuthorizedGiniFullSyncJob,
  waitForGiniFullSyncWorker,
} from "./giniFullSync.js";
import {
  assertCampaignAuthorizationCurrent,
  freezeManifest,
  getGiniChangedSyncCampaignStatus,
  loadBoundedStampContext,
  recountCampaign,
  resumeGiniChangedSyncCampaignPreparation,
} from "./giniChangedSyncCampaign.js";
import { HARD_MAX_BATCH_LIMIT, normalizeBatchLimit } from "../utils/giniBatchLimits.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { rateLimitCooldownMs } from "./giniRateLimit.js";
import {
  assertGiniBulkExecutionAllowed,
  assertGiniCampaignScopeExecutionAllowed,
  isGiniChangedCampaignExecutionEnabled,
} from "./giniBulkExecutionGate.js";
import { assertGiniSafetyIndexes } from "./giniSafetyIndexes.js";
import { assertFrozenPilotScope, isCatalogCampaignScope, isCreatePilotScope } from "./giniCampaignPilotScope.js";
import { isCatalogCanaryScope, isCatalogScope } from "./giniCatalogCampaignScope.js";
import {
  assertBulkCatalogItemsExcludeCanaryCreates,
  assertSuccessfulMixedCanaryForBulk,
  recordSuccessfulCanaryProvenance,
} from "./giniCatalogCanaryAuthorization.js";
import { assertGiniCreatePilotAllowed } from "./giniBulkExecutionGate.js";
import { loadCatalogPreviewContext, revalidateCatalogCampaignItem } from "./giniCatalogCampaignRevalidation.js";
import { ensureFreshCampaignCatalogSnapshot } from "./giniCatalogSnapshotRefresh.js";
import { Product } from "../models/Product.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { PRODUCT_SELECT } from "./giniFullSyncReadiness.js";

export { isGiniChangedCampaignExecutionEnabled };

const TERMINAL_BATCH_STATUSES = ["completed", "completed_with_issues"];
const STOP_BATCH_STATUSES = ["paused", "interrupted", "failed", "cancelled"];
const TERMINAL_CAMPAIGN_ITEM_STATUSES = ["verified", "skipped", "cancelled"];
const ACTIVE_EXECUTION_STATUSES = ["queued", "running", "pausing"];
const RESUMABLE_STATUSES = ["paused", "interrupted"];
const CANCELLABLE_STATUSES = [
  "prepared",
  "confirmed",
  "queued",
  "running",
  "pausing",
  "paused",
  "interrupted",
  "reconciliation_required",
];
const CAMPAIGN_TRANSITIONS = {
  confirmed: ["queued", "cancelled"],
  queued: ["running", "pausing", "paused", "interrupted", "reconciliation_required", "cancelled", "failed"],
  running: ["pausing", "paused", "interrupted", "reconciliation_required", "cancelled", "completed", "completed_with_issues", "failed"],
  pausing: ["paused", "interrupted", "reconciliation_required", "cancelled", "failed"],
  paused: ["queued", "running", "cancelled", "interrupted", "reconciliation_required"],
  interrupted: ["queued", "running", "paused", "cancelled", "reconciliation_required"],
  reconciliation_required: ["paused", "interrupted", "cancelled"],
  cancelled: [],
  completed: [],
  completed_with_issues: [],
  failed: [],
};

let executionWorker = null;
let executionGate = null;
let executionSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let controlAction = "";
let executionStats = emptyExecutionStats();

function emptyExecutionStats() {
  return {
    batchesStarted: 0,
    maxBatchSize: 0,
    maxItemsLoaded: 0,
    concurrency: 1,
    loadedFullCampaign: false,
    averageItemDurationMs: 0,
  };
}

export function setGiniChangedCampaignExecutionGate(fn) {
  executionGate = typeof fn === "function" ? fn : null;
}

export function setGiniChangedCampaignExecutionSleep(fn) {
  executionSleep = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function getGiniChangedCampaignExecutionStats() {
  return { ...executionStats };
}

export function waitForGiniChangedCampaignExecution() {
  return executionWorker || Promise.resolve();
}

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function assertExecutionAllowed(scope = {}) {
  assertGiniCampaignScopeExecutionAllowed(scope);
}

async function assertCatalogCanaryBeforeBulk(campaign) {
  if (!isCatalogScope(campaign?.approvalScope)) return;
  const valid = await assertSuccessfulMixedCanaryForBulk(campaign.merchantId);
  await assertBulkCatalogItemsExcludeCanaryCreates(campaign, valid.provenance);
}

function conservativeCooldownMs(retryAfter) {
  return rateLimitCooldownMs(retryAfter);
}

function jobHasRateLimitEvidence(job) {
  return (
    Number(job?.telemetry?.rateLimitCount || 0) > 0 ||
    (job?.telemetry?.retryAfterEvents || []).length > 0 ||
    /rate[- ]limit/i.test(job?.lastError || "")
  );
}

async function persistRateLimitCooldown(campaignId, job) {
  const events = job?.telemetry?.retryAfterEvents || [];
  const lastEvent = events[events.length - 1] || {};
  const retryAfter = String(lastEvent.retryAfter || job?.telemetry?.lastRetryAfter || "");
  const waitMs = conservativeCooldownMs(retryAfter);
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    {
      $set: {
        rateLimitCooldownUntil: new Date(Date.now() + waitMs),
        rateLimitRetryAfter: retryAfter,
      },
    }
  );
}

async function persistCooldownIfRateLimited(campaignId, job) {
  if (jobHasRateLimitEvidence(job)) await persistRateLimitCooldown(campaignId, job);
}

function campaignPausedForRateLimit(campaign, job) {
  if (!campaign || campaign.pauseRequested) return false;
  if (/Paused by administrator/i.test(campaign.pauseReason || "")) return false;
  return (
    jobHasRateLimitEvidence(job) ||
    /rate[- ]limit/i.test(`${campaign.lastError || ""} ${campaign.pauseReason || ""}`)
  );
}

async function campaignHasReconciliation(campaignId) {
  return (
    (await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: String(campaignId),
      status: "reconciliation_required",
    })) > 0
  );
}

async function autoContinueBulkAfterRateLimit(campaignId, job = null) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!campaign || !isCatalogScope(campaign.approvalScope)) return false;
  if (campaign.status !== "paused") return false;
  if (campaign.pauseRequested || campaign.cancelRequested) return false;
  if (!campaignPausedForRateLimit(campaign, job)) return false;
  if (await campaignHasReconciliation(campaignId)) return false;
  const until = campaign.rateLimitCooldownUntil
    ? new Date(campaign.rateLimitCooldownUntil).getTime()
    : Date.now() + rateLimitCooldownMs(campaign.rateLimitRetryAfter);
  const waitMs = Math.max(0, until - Date.now());
  if (waitMs) await executionSleep(waitMs);
  const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!live || live.cancelRequested || live.pauseRequested) return false;
  if (live.status !== "paused") return false;
  if (await campaignHasReconciliation(campaignId)) return false;
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId, status: "paused" },
    { $set: { rateLimitCooldownUntil: null } }
  );
  try {
    const merchant = await currentMerchant();
    const guarded = await GiniChangedSyncCampaign.findById(campaignId);
    await assertResumeGuards(guarded, merchant);
    await revalidateRemainingCatalogItems(guarded);
  } catch {
    return false;
  }
  const afterGuards = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!afterGuards || afterGuards.status !== "paused") return false;
  if (afterGuards.cancelRequested || afterGuards.pauseRequested) return false;
  if (await campaignHasReconciliation(campaignId)) return false;
  const updated = await GiniChangedSyncCampaign.findOneAndUpdate(
    {
      _id: campaignId,
      status: "paused",
      pauseRequested: { $ne: true },
      cancelRequested: { $ne: true },
    },
    {
      $set: {
        status: "running",
        pauseReason: "",
        lastError: "",
        rateLimitCooldownUntil: null,
        heartbeatAt: new Date(),
        lastActivityAt: new Date(),
      },
    },
    { new: true }
  );
  return Boolean(updated);
}

async function settleFailedAutoContinue(campaignId) {
  const live = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!live) return;
  if (live.cancelRequested) {
    await finishCancel(campaignId);
    return;
  }
  if (live.status === "reconciliation_required" || (await campaignHasReconciliation(campaignId))) {
    await stopForUncertain(campaignId);
  }
}

function assertAdministrator(administrator = {}) {
  if (!String(administrator?.id || "").trim()) {
    fail("Administrator authorization is required.", 403, "admin_required");
  }
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before starting a Changed Sync campaign.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

function campaignItemPayload(item) {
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

function mapBatchStatus(status, reason = "") {
  if (status === "verified_success") return "verified";
  if (status === "skipped" && reason === "cancelled") return "cancelled";
  if (status === "skipped") return "skipped";
  if (status === "requires_revalidation" || status === "blocked") return "requires_revalidation";
  if (status === "reconciliation_required" || status === "partial_failure") return "reconciliation_required";
  if (status === "failed" && ["server_error", "timeout", "network_error"].includes(reason)) return "reconciliation_required";
  if (status === "failed") return "failed";
  if (status === "pending") return "pending";
  if (["validating", "creating", "updating", "creating_variants", "verifying"].includes(status)) return "processing";
  return "failed";
}

function assertTransition(from, to) {
  const allowed = CAMPAIGN_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    fail(`Campaign cannot move from ${from} to ${to}.`, 409, "invalid_transition");
  }
}

async function withControl(action, fn) {
  if (controlAction) fail("Another campaign control action is already in progress.", 409, "concurrent_control");
  controlAction = action;
  try {
    return await fn();
  } finally {
    controlAction = "";
  }
}

async function transitionCampaign(campaign, to, patch = {}) {
  assertTransition(campaign.status, to);
  const updated = await GiniChangedSyncCampaign.findOneAndUpdate(
    { _id: campaign._id, merchantId: campaign.merchantId, status: campaign.status },
    { $set: { status: to, lastActivityAt: new Date(), controlAction: "", ...patch } },
    { new: true }
  );
  if (!updated) fail("Campaign state changed before this action could be applied.", 409, "concurrent_control");
  return updated;
}

async function assertCampaignAuthorization(campaign, confirmation) {
  if (!confirmation) fail("Campaign confirmation was not found.", 409, "missing_confirmation");
  if (confirmation.merchantId !== campaign.merchantId) fail("Merchant isolation check failed.", 409, "merchant_mismatch");
  if (String(confirmation.campaignId) !== String(campaign._id)) fail("This confirmation does not belong to the campaign.", 409, "wrong_campaign");
  if (confirmation.manifestFingerprint !== campaign.manifestFingerprint) {
    fail("The frozen campaign manifest changed after confirmation.", 409, "manifest_changed");
  }
  if (Number(confirmation.approvedCount) !== Number(campaign.approvedCount)) {
    fail("Approved campaign values changed after confirmation.", 409, "approved_values_changed");
  }
  const frozen = await freezeManifest(campaign._id);
  if (frozen.fingerprint !== campaign.manifestFingerprint || frozen.count !== campaign.approvedCount) {
    fail("The frozen campaign manifest changed after confirmation.", 409, "manifest_changed");
  }
  if (confirmation.approvedValuesFingerprint !== frozen.fingerprint) {
    fail("Approved campaign values changed after confirmation.", 409, "approved_values_changed");
  }
  if (campaign.scopeFingerprint && confirmation.scopeFingerprint && confirmation.scopeFingerprint !== campaign.scopeFingerprint) {
    fail("The frozen campaign scope changed after confirmation.", 409, "pilot_scope_changed");
  }
}

async function assertResumeGuards(campaign, merchant) {
  if (!merchant.connected) fail("Reconnect and test the Gini merchant connection before campaign execution.", 409, "not_connected");
  if (Number(campaign.frozenConcurrency || 1) !== 1) fail("Write concurrency must remain 1.", 409, "invalid_concurrency");
  const config = await GiniFullSyncConfig.findOne({ merchantId: merchant.merchantId }).lean();
  const batchLimit = normalizeBatchLimit(config?.maxParentProducts, campaign.batchLimit);
  if (batchLimit > HARD_MAX_BATCH_LIMIT || Number(campaign.batchLimit || 0) > HARD_MAX_BATCH_LIMIT) {
    fail("Internal campaign batches cannot exceed 10 parents.", 409, "batch_limit");
  }
  if (Number(config?.concurrency || 1) !== 1) fail("Write concurrency must remain 1.", 409, "invalid_concurrency");
  await assertCampaignAuthorizationCurrent(campaign, merchant.merchantId);
  assertExecutionAllowed(campaign.approvalScope);
  await assertCatalogCanaryBeforeBulk(campaign);
  const { assertCampaignItemsExcludeRejectedAdoption } = await import("./giniAdoptionCompletionReview.js");
  await assertCampaignItemsExcludeRejectedAdoption(campaign);
  if (isCreatePilotScope(campaign.approvalScope)) assertGiniCreatePilotAllowed();
  await assertFrozenPilotScope(campaign, { liveRemoteCheck: isCreatePilotScope(campaign.approvalScope) });
  await assertGiniSafetyIndexes();
  const confirmation = await GiniChangedSyncCampaignConfirmation.findOne({
    _id: campaign.confirmationId,
    merchantId: merchant.merchantId,
    campaignId: String(campaign._id),
  });
  await assertCampaignAuthorization(campaign, confirmation);
  const backup = await evaluateGiniBackupPreflight(merchant.merchantId);
  if (!backup.ok) fail(backup.message, 409, backup.blocker);
  const lock = await GiniFullSyncWorkerLock.findOne({ merchantId: merchant.merchantId }).lean();
  if (lock && lock.expiresAt > new Date() && String(lock.jobId) !== String(campaign.currentBatchJobId || "")) {
    fail("Another Full Sync worker already owns this merchant.", 409, "worker_owned");
  }
  if (campaign.rateLimitCooldownUntil && campaign.rateLimitCooldownUntil.getTime() > Date.now()) {
    fail("Gini rate-limit cooldown is still active. Resume after Retry-After expires.", 409, "rate_limit_cooldown");
  }
  return confirmation;
}

async function revalidateRemainingCatalogItems(campaign) {
  if (!isCatalogCampaignScope(campaign.approvalScope)) return;
  const context = await loadBoundedStampContext(campaign.merchantId);
  const previewContext = await loadCatalogPreviewContext(campaign.merchantId);
  let lastId = "";
  while (true) {
    const items = await GiniChangedSyncCampaignItem.find({
      campaignId: String(campaign._id),
      status: "pending",
      ...(lastId ? { _id: { $gt: lastId } } : {}),
    })
      .sort({ _id: 1 })
      .limit(50)
      .lean();
    if (!items.length) break;
    const productIds = items.map((item) => String(item.brownstoreProductId));
    const [products, identities, snapshots] = await Promise.all([
      Product.find({ _id: { $in: productIds } }).select(PRODUCT_SELECT).lean(),
      GiniProductIdentity.find({ merchantId: campaign.merchantId, brownstoreProductId: { $in: productIds } }).lean(),
      GiniSyncSnapshot.find({ merchantId: campaign.merchantId, brownstoreProductId: { $in: productIds } }).lean(),
    ]);
    const productsById = new Map(products.map((row) => [String(row._id), row]));
    const identitiesById = new Map(identities.map((row) => [String(row.brownstoreProductId), row]));
    const snapshotsById = new Map(snapshots.map((row) => [String(row.brownstoreProductId), row]));
    for (const item of items) {
      const productId = String(item.brownstoreProductId);
      const checked = await revalidateCatalogCampaignItem(item, {
        merchantId: campaign.merchantId,
        mappingDocumentStamp: context.mappingDocumentStamp,
        previewContext,
        product: productsById.get(productId) || null,
        identity: identitiesById.get(productId) || null,
        snapshot: snapshotsById.get(productId) || null,
      });
      if (checked.campaignStop) {
        fail(
          checked.reason === "commission_changed"
            ? "Commission changed during campaign preparation."
            : "Mapping changed during campaign preparation.",
          409,
          "stale_preview"
        );
      }
      if (!checked.ok) {
        await GiniChangedSyncCampaignItem.updateOne(
          { _id: item._id, status: "pending" },
          { $set: { status: "requires_revalidation", reason: checked.reason || "requires_revalidation", finishedAt: new Date() } }
        );
      }
    }
    lastId = String(items[items.length - 1]._id);
  }
  await recountCampaign(campaign._id);
}

async function nextPendingItems(campaign) {
  const limit = Math.min(HARD_MAX_BATCH_LIMIT, Number(campaign.batchLimit) || HARD_MAX_BATCH_LIMIT, 10);
  const items = await GiniChangedSyncCampaignItem.find({
    merchantId: campaign.merchantId,
    campaignId: String(campaign._id),
    status: "pending",
  })
    .sort({ skuNormalized: 1, brownstoreProductId: 1 })
    .limit(limit)
    .lean();
  executionStats.maxItemsLoaded = Math.max(executionStats.maxItemsLoaded, items.length);
  executionStats.maxBatchSize = Math.max(executionStats.maxBatchSize, items.length);
  return items;
}

async function createAuthorizedBatch(campaign, confirmation, items) {
  assertExecutionAllowed(campaign.approvalScope);
  await assertGiniSafetyIndexes();
  if (!items.length) return null;
  if (items.length > 10) fail("Internal campaign batches cannot exceed 10 parents.", 409, "batch_limit");
  for (const item of items) {
    if (campaignItemPayload(item) !== item.payloadFingerprint) {
      fail("Approved campaign values changed after confirmation.", 409, "approved_values_changed");
    }
  }
  const manifest = items.map((item) => ({
    brownstoreProductId: item.brownstoreProductId,
    previewResultId: item.previewResultId,
    sku: item.sku,
    requestedAction: item.requestedAction,
    approvedPrice: item.approvedPrice,
    approvedStock: item.approvedStock,
    remoteGiniId: item.remoteGiniId || item.expectedRemoteProductId || "",
    remoteVisibility: item.remoteVisibility,
    proposedVisibility: item.proposedVisibility,
    commissionPercentage: item.commissionPercentage || 0,
    variantSkus: item.variantSkus || [],
    sourceFingerprint: item.sourceFingerprint,
    payloadFingerprint: item.payloadFingerprint,
  }));
  const job = await GiniFullSyncJob.create({
    merchantId: campaign.merchantId,
    merchantName: campaign.merchantName,
    previewJobId: campaign.previewJobId,
    campaignId: String(campaign._id),
    source: "changed_campaign",
    status: "queued",
    selectionMode: "changed_campaign",
    manifest,
    manifestFingerprint: fingerprintOf(manifest.map((row) => row.payloadFingerprint)),
    selectedCount: manifest.length,
    createCount: manifest.filter((row) => String(row.requestedAction).startsWith("READY_TO_CREATE")).length,
    updateCount: manifest.filter((row) => String(row.requestedAction).startsWith("READY_TO_UPDATE")).length,
    pendingCount: manifest.length,
    batchLimit: Math.min(10, Number(campaign.batchLimit) || 10),
    frozenConcurrency: 1,
    mappingRevisionStamp: campaign.mappingRevisionStamp,
    commissionRevisionStamp: campaign.commissionRevisionStamp,
    administratorId: campaign.administratorId,
    administratorEmail: campaign.administratorEmail,
    confirmationConsumedAt: confirmation.consumedAt,
    approvalEvidence: {
      campaignId: String(campaign._id),
      campaignConfirmationId: String(confirmation._id),
      manifestFingerprint: campaign.manifestFingerprint,
      approvedCount: campaign.approvedCount,
      administratorId: campaign.administratorId,
      administratorEmail: campaign.administratorEmail,
      confirmedAt: campaign.confirmedAt,
    },
    warnings: manifest.some((row) => Number(row.approvedStock) === 0) ? ["zero_stock_products"] : [],
    limitations: ["visibility_never_changed"],
  });
  await GiniFullSyncItem.insertMany(
    items.map((item) => ({
      merchantId: campaign.merchantId,
      jobId: String(job._id),
      campaignId: String(campaign._id),
      campaignItemId: String(item._id),
      previewJobId: campaign.previewJobId,
      previewResultId: item.previewResultId,
      brownstoreProductId: item.brownstoreProductId,
      sku: item.sku,
      skuNormalized: item.skuNormalized || normalizeGiniSku(item.sku),
      productType: item.productType,
      requestedAction: item.requestedAction,
      approvedPrice: item.approvedPrice,
      approvedStock: item.approvedStock,
      remoteGiniId: item.remoteGiniId || item.expectedRemoteProductId || "",
      remoteVisibility: item.remoteVisibility,
      proposedVisibility: item.proposedVisibility,
      commissionPercentage: item.commissionPercentage || 0,
      noRuleApplies: Number(item.commissionPercentage || 0) === 0,
      variantSkus: item.variantSkus || [],
      sourceFingerprint: item.sourceFingerprint,
      payloadFingerprint: item.payloadFingerprint,
      verificationEvidence: item.verificationEvidence || {},
      status: "pending",
    }))
  );
  await GiniChangedSyncCampaignItem.updateMany(
    { _id: { $in: items.map((item) => item._id) }, status: "pending" },
    { $set: { status: "processing", jobId: String(job._id) } }
  );
  return job;
}

async function applyBatchOutcomes(campaignId, jobId) {
  const rows = await GiniFullSyncItem.find({ jobId: String(jobId) }).lean();
  for (const row of rows) {
    const mapped = mapBatchStatus(row.status, row.reason);
    const terminal = TERMINAL_CAMPAIGN_ITEM_STATUSES.includes(mapped);
    await GiniChangedSyncCampaignItem.updateOne(
      {
        campaignId: String(campaignId),
        brownstoreProductId: row.brownstoreProductId,
        status: { $nin: TERMINAL_CAMPAIGN_ITEM_STATUSES },
      },
      {
        $set: {
          status: mapped,
          reason: row.reason || "",
          jobId: String(jobId),
          syncOneAttemptId: row.syncOneAttemptId || "",
          verifiedRemoteId: row.verifiedRemoteId || "",
          verificationEvidence: row.verificationEvidence || {},
          finishedAt: terminal || ["failed", "requires_revalidation", "reconciliation_required"].includes(mapped)
            ? row.finishedAt || new Date()
            : null,
        },
      }
    );
  }
  const job = await GiniFullSyncJob.findById(jobId).lean();
  const average = Number(job?.telemetry?.averageItemDurationMs || 0);
  if (average > 0) executionStats.averageItemDurationMs = average;
  const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
  const alreadyApplied = campaign?.lastAppliedBatchJobId === String(jobId);
  const batchFinished = job && [...TERMINAL_BATCH_STATUSES, "paused", "interrupted", "failed", "cancelled"].includes(job.status);
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    {
      $set: {
        lastAppliedBatchJobId: batchFinished ? String(jobId) : campaign?.lastAppliedBatchJobId || "",
        executionStats: { ...executionStats },
        lastActivityAt: new Date(),
      },
      ...(batchFinished && !alreadyApplied && TERMINAL_BATCH_STATUSES.includes(job.status)
        ? { $inc: { completedBatchCount: 1 } }
        : {}),
    }
  );
  return recountCampaign(campaignId);
}

export async function recoverGiniChangedSyncCampaignOutcomes() {
  const campaigns = await GiniChangedSyncCampaign.find({
    status: { $in: ["queued", "running", "pausing", "paused", "interrupted", "reconciliation_required", "failed"] },
  }).lean();
  for (const campaign of campaigns) {
    const jobIds = new Set(
      [
        campaign.currentBatchJobId,
        ...(await GiniChangedSyncCampaignItem.distinct("jobId", {
          campaignId: String(campaign._id),
          jobId: { $nin: ["", null] },
        })),
      ].filter(Boolean)
    );
    for (const jobId of jobIds) {
      await applyBatchOutcomes(campaign._id, jobId);
    }
    await recountCampaign(campaign._id);
  }
}

async function requestCurrentBatchPause(campaign) {
  if (!campaign.currentBatchJobId) return;
  await GiniFullSyncJob.updateOne(
    {
      _id: campaign.currentBatchJobId,
      merchantId: campaign.merchantId,
      source: "changed_campaign",
      status: { $in: ["queued", "running"] },
    },
    { $set: { pauseRequested: true } }
  );
}

async function requestCurrentBatchCancel(campaign) {
  if (!campaign.currentBatchJobId) return;
  const job = await GiniFullSyncJob.findOne({
    _id: campaign.currentBatchJobId,
    merchantId: campaign.merchantId,
    source: "changed_campaign",
  });
  if (!job) return;
  if (["completed", "completed_with_issues", "failed", "cancelled"].includes(job.status)) return;
  job.cancelRequested = true;
  if (job.status === "paused" || job.status === "interrupted") {
    job.status = "cancelled";
    job.finishedAt = new Date();
    await GiniFullSyncItem.updateMany(
      { jobId: String(job._id), status: "pending" },
      { $set: { status: "skipped", reason: "cancelled", finishedAt: new Date() } }
    );
  } else if (job.status !== "cancel_requested") {
    job.status = "cancel_requested";
  }
  await job.save();
}

async function markRemainingCancelled(campaignId) {
  await GiniChangedSyncCampaignItem.updateMany(
    { campaignId: String(campaignId), status: { $in: ["pending", "requires_revalidation"] } },
    { $set: { status: "cancelled", reason: "cancelled", finishedAt: new Date() } }
  );
}

async function finishCancel(campaignId) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId);
  if (!campaign) return;
  await requestCurrentBatchCancel(campaign);
  await waitForGiniFullSyncWorker();
  if (campaign.currentBatchJobId) await applyBatchOutcomes(campaignId, campaign.currentBatchJobId);
  await markRemainingCancelled(campaignId);
  await recountCampaign(campaignId);
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    {
      $set: {
        status: "cancelled",
        cancelRequested: false,
        pauseRequested: false,
        finishedAt: new Date(),
        lastError: "Campaign execution was cancelled.",
        currentBatchJobId: campaign.currentBatchJobId || "",
        controlAction: "",
      },
    }
  );
}

async function finishPause(campaignId, reason) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId).lean();
  if (!campaign) return;
  if (campaign.currentBatchJobId) await applyBatchOutcomes(campaignId, campaign.currentBatchJobId);
  const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
    campaignId: String(campaignId),
    status: "reconciliation_required",
  });
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    {
      $set: {
        status: uncertain ? "reconciliation_required" : "paused",
        pauseRequested: false,
        pauseReason: reason || campaign.pauseReason || "Campaign execution was paused.",
        lastError: uncertain ? "Uncertain writes require reconciliation before the campaign can continue." : "",
        controlAction: "",
      },
    }
  );
}

async function stopForUncertain(campaignId) {
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    {
      $set: {
        status: "reconciliation_required",
        lastError: "Uncertain writes require reconciliation before the campaign can continue.",
        pauseReason: "",
        controlAction: "",
      },
    }
  );
}

async function continueCurrentBatch(campaign, confirmation) {
  if (!campaign.currentBatchJobId) return null;
  const job = await GiniFullSyncJob.findById(campaign.currentBatchJobId).lean();
  if (!job) return null;
  await applyBatchOutcomes(campaign._id, job._id);
  const uncertain = await GiniFullSyncItem.countDocuments({
    jobId: String(job._id),
    status: { $in: ["reconciliation_required", "partial_failure"] },
  });
  if (uncertain) {
    await persistCooldownIfRateLimited(campaign._id, job);
    await stopForUncertain(campaign._id);
    return "stopped";
  }
  if (TERMINAL_BATCH_STATUSES.includes(job.status) || job.status === "cancelled") {
    await GiniChangedSyncCampaign.updateOne({ _id: campaign._id }, { $set: { currentBatchJobId: job.status === "cancelled" ? String(job._id) : "" } });
    return job.status;
  }
  if (job.status === "queued") {
    await startAuthorizedGiniFullSyncJob(String(job._id));
  } else if (["paused", "interrupted"].includes(job.status)) {
    const pending = await GiniFullSyncItem.countDocuments({ jobId: String(job._id), status: "pending" });
    if (!pending) {
      await GiniChangedSyncCampaign.updateOne({ _id: campaign._id }, { $set: { currentBatchJobId: "" } });
      return job.status;
    }
    await resumeAuthorizedGiniFullSyncJob(String(job._id));
  } else if (job.status === "running") {
    fail("Another Full Sync worker already owns this merchant.", 409, "worker_owned");
  } else {
    return job.status;
  }
  await waitForGiniFullSyncWorker();
  const finished = await GiniFullSyncJob.findById(job._id).lean();
  await applyBatchOutcomes(campaign._id, job._id);
  return finished?.status || "interrupted";
}

async function runCampaignExecution(campaignId) {
  executionStats = emptyExecutionStats();
  try {
    const campaign = await GiniChangedSyncCampaign.findById(campaignId);
    if (!campaign) return;
    const confirmation = await GiniChangedSyncCampaignConfirmation.findById(campaign.confirmationId);
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      {
        $set: {
          status: "running",
          startedAt: campaign.startedAt || new Date(),
          lastError: "",
          pauseReason: "",
          pauseRequested: false,
          heartbeatAt: new Date(),
        },
      }
    );

    while (true) {
      let live = await GiniChangedSyncCampaign.findById(campaignId).lean();
      if (!live) return;
      if (live.cancelRequested) {
        await finishCancel(campaignId);
        return;
      }
      if (live.status === "reconciliation_required") {
        await stopForUncertain(campaignId);
        return;
      }
      if (live.pauseRequested || live.status === "pausing") {
        await requestCurrentBatchPause(live);
        await waitForGiniFullSyncWorker();
        await finishPause(campaignId, live.pauseReason || "Campaign execution was paused.");
        return;
      }
      if (typeof executionGate === "function") {
        const gate = await executionGate(live);
        if (gate === "interrupt") {
          await GiniChangedSyncCampaign.updateOne(
            { _id: campaignId },
            { $set: { status: "interrupted", lastError: "Campaign execution was interrupted." } }
          );
          return;
        }
        const afterGate = await GiniChangedSyncCampaign.findById(campaignId).lean();
        if (afterGate?.cancelRequested || afterGate?.pauseRequested || afterGate?.status === "pausing") continue;
      }

      try {
        assertExecutionAllowed(live.approvalScope);
      } catch (err) {
        await GiniChangedSyncCampaign.updateOne(
          { _id: campaignId },
          {
            $set: {
              status: "paused",
              lastError: "",
              pauseReason: "Live campaign execution was disabled before the next write.",
            },
          }
        );
        return;
      }

      try {
        const refreshed = await ensureFreshCampaignCatalogSnapshot(live, { automatic: true });
        if (refreshed?.cancelRequested || refreshed?.status === "cancelled") {
          await finishCancel(campaignId);
          return;
        }
        if (refreshed?.pauseRequested || refreshed?.status === "pausing" || refreshed?.status === "paused") {
          await finishPause(campaignId, refreshed.pauseReason || "Campaign execution was paused.");
          return;
        }
        live = refreshed || live;
        await assertCampaignAuthorizationCurrent(live, live.merchantId);
        assertExecutionAllowed(live.approvalScope);
        await assertCatalogCanaryBeforeBulk(live);
        if (isCreatePilotScope(live.approvalScope)) assertGiniCreatePilotAllowed();
        await assertFrozenPilotScope(live, { liveRemoteCheck: isCreatePilotScope(live.approvalScope) });
      } catch (err) {
        await GiniChangedSyncCampaign.updateOne(
          { _id: campaignId },
          {
            $set: {
              status: "interrupted",
              lastError: sanitizeGiniText(err.message || "Mapping or commission changed during campaign execution."),
              finishedAt: new Date(),
            },
          }
        );
        return;
      }

      if (live.currentBatchJobId) {
        const continued = await continueCurrentBatch(live, confirmation);
        if (continued === "stopped") {
          const stoppedJob = await GiniFullSyncJob.findById(live.currentBatchJobId).lean();
          await persistCooldownIfRateLimited(campaignId, stoppedJob);
          return;
        }
        const afterBatch = await GiniChangedSyncCampaign.findById(campaignId).lean();
        if (!afterBatch) return;
        if (afterBatch.cancelRequested) {
          await finishCancel(campaignId);
          return;
        }
        if (afterBatch.pauseRequested || afterBatch.status === "pausing") {
          await finishPause(campaignId, afterBatch.pauseReason || "Campaign execution was paused.");
          return;
        }
        if (continued && STOP_BATCH_STATUSES.includes(continued)) {
          const job = await GiniFullSyncJob.findById(live.currentBatchJobId).lean();
          await persistCooldownIfRateLimited(campaignId, job);
          await GiniChangedSyncCampaign.updateOne(
            { _id: campaignId },
            {
              $set: {
                status: continued === "paused" ? "paused" : continued === "failed" ? "failed" : "interrupted",
                lastError: job?.lastError || "Campaign execution stopped before the next internal batch.",
                pauseReason: continued === "paused" ? job?.lastError || "Campaign execution was paused." : "",
                finishedAt: continued === "paused" ? null : new Date(),
              },
            }
          );
          if (continued === "paused" && (await autoContinueBulkAfterRateLimit(campaignId, job))) continue;
          if (continued === "paused") await settleFailedAutoContinue(campaignId);
          return;
        }
        const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
          campaignId: String(campaignId),
          status: "reconciliation_required",
        });
        if (uncertain) {
          const job = await GiniFullSyncJob.findById(live.currentBatchJobId).lean();
          await persistCooldownIfRateLimited(campaignId, job);
          await stopForUncertain(campaignId);
          return;
        }
        continue;
      }

      const items = await nextPendingItems(live);
      if (!items.length) break;
      const job = await createAuthorizedBatch(live, confirmation, items);
      executionStats.batchesStarted += 1;
      await GiniChangedSyncCampaign.updateOne(
        { _id: campaignId },
        { $set: { currentBatchJobId: String(job._id), lastActivityAt: new Date() } }
      );
      const afterCreate = await GiniChangedSyncCampaign.findById(campaignId).lean();
      if (afterCreate?.cancelRequested) {
        await finishCancel(campaignId);
        return;
      }
      if (afterCreate?.pauseRequested) {
        await requestCurrentBatchPause(afterCreate);
      }
      await startAuthorizedGiniFullSyncJob(String(job._id));
      await waitForGiniFullSyncWorker();
      const finished = await GiniFullSyncJob.findById(job._id).lean();
      await applyBatchOutcomes(campaignId, job._id);

      const afterRun = await GiniChangedSyncCampaign.findById(campaignId).lean();
      if (afterRun?.cancelRequested) {
        await finishCancel(campaignId);
        return;
      }
      if (afterRun?.pauseRequested || afterRun?.status === "pausing" || finished?.status === "paused") {
        await persistCooldownIfRateLimited(campaignId, finished);
        await finishPause(campaignId, finished?.lastError || afterRun?.pauseReason || "Campaign execution was paused.");
        if (!afterRun?.pauseRequested && afterRun?.status !== "pausing" && (await autoContinueBulkAfterRateLimit(campaignId, finished))) {
          continue;
        }
        if (!afterRun?.pauseRequested && afterRun?.status !== "pausing") await settleFailedAutoContinue(campaignId);
        return;
      }
      if (!finished || STOP_BATCH_STATUSES.includes(finished.status)) {
        await persistCooldownIfRateLimited(campaignId, finished);
        await GiniChangedSyncCampaign.updateOne(
          { _id: campaignId },
          {
            $set: {
              status: finished?.status === "failed" ? "failed" : "interrupted",
              lastError: finished?.lastError || "Campaign execution stopped before the next internal batch.",
              finishedAt: new Date(),
            },
          }
        );
        return;
      }
      const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
        campaignId: String(campaignId),
        status: "reconciliation_required",
      });
      if (uncertain) {
        await persistCooldownIfRateLimited(campaignId, finished);
        await stopForUncertain(campaignId);
        return;
      }
      if (!TERMINAL_BATCH_STATUSES.includes(finished.status)) {
        await GiniChangedSyncCampaign.updateOne(
          { _id: campaignId },
          { $set: { status: "interrupted", lastError: "Campaign batch ended in an unexpected state.", finishedAt: new Date() } }
        );
        return;
      }
      await GiniChangedSyncCampaign.updateOne({ _id: campaignId }, { $set: { currentBatchJobId: "" } });
    }

    const counts = await recountCampaign(campaignId);
    const issues =
      (counts?.failedCount || 0) + (counts?.requiresRevalidationCount || 0) + (counts?.reconciliationRequiredCount || 0);
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      {
        $set: {
          status: issues ? "completed_with_issues" : "completed",
          finishedAt: new Date(),
          currentBatchJobId: "",
          lastError: "",
          executionStats: { ...executionStats },
        },
      }
    );
    if (isCatalogCanaryScope((await GiniChangedSyncCampaign.findById(campaignId).lean())?.approvalScope)) {
      await recordSuccessfulCanaryProvenance(campaignId);
    }
  } catch (err) {
    const lostOwnership = /ownership was lost/i.test(err?.message || "") || ["lost_lock_ownership", "lost_worker_ownership"].includes(err?.code);
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaignId },
      {
        $set: {
          status: lostOwnership ? "interrupted" : "failed",
          lastError: sanitizeGiniText(err?.message || "Campaign execution failed."),
          finishedAt: new Date(),
          executionStats: { ...executionStats },
        },
      }
    );
  } finally {
    executionWorker = null;
  }
}

export async function startGiniChangedSyncCampaignExecution(input = {}, administrator = {}) {
  assertAdministrator(administrator);
  assertGiniBulkExecutionAllowed();
  const merchant = await currentMerchant();
  if (!merchant.connected) fail("Reconnect and test the Gini merchant connection before campaign execution.", 409, "not_connected");
  let campaign = await GiniChangedSyncCampaign.findOne({
    _id: input.campaignId,
    merchantId: merchant.merchantId,
  });
  if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
  if (campaign.status === "running" || campaign.status === "queued") {
    fail("This campaign is already executing.", 409, "campaign_running");
  }
  if (campaign.status === "cancelled") fail("A cancelled campaign cannot be started or resumed.", 409, "cancelled_campaign");
  if (campaign.status !== "confirmed" || campaign.manifestFrozen !== true) {
    fail("Only a confirmed frozen campaign can start execution.", 409, "not_confirmed");
  }
  if (Number(campaign.frozenConcurrency || 1) !== 1) fail("Write concurrency must remain 1.", 409, "invalid_concurrency");
  assertExecutionAllowed(campaign.approvalScope);
  await assertCatalogCanaryBeforeBulk(campaign);
  const { assertCampaignItemsExcludeRejectedAdoption } = await import("./giniAdoptionCompletionReview.js");
  await assertCampaignItemsExcludeRejectedAdoption(campaign);
  const refreshedStart = await ensureFreshCampaignCatalogSnapshot(campaign, { automatic: true });
  if (refreshedStart) campaign = refreshedStart;
  await assertCampaignAuthorizationCurrent(campaign, merchant.merchantId);
  if (isCreatePilotScope(campaign.approvalScope)) assertGiniCreatePilotAllowed();
  await assertFrozenPilotScope(campaign, { liveRemoteCheck: isCreatePilotScope(campaign.approvalScope) });
  await assertGiniSafetyIndexes();
  const confirmation = await GiniChangedSyncCampaignConfirmation.findOne({
    _id: campaign.confirmationId,
    merchantId: merchant.merchantId,
    campaignId: String(campaign._id),
  });
  await assertCampaignAuthorization(campaign, confirmation);
  if (confirmation.consumedAt) fail("This campaign confirmation was already used.", 409, "consumed_confirmation");
  if (confirmation.expiresAt && confirmation.expiresAt.getTime() <= Date.now()) {
    fail("This campaign confirmation has expired. Prepare and confirm a fresh campaign.", 409, "expired_confirmation");
  }
  const { GiniFullSyncJob: LegacyJob } = await import("../models/GiniFullSyncJob.js");
  const legacy = await LegacyJob.findOne({
    merchantId: merchant.merchantId,
    source: "changed",
    status: { $in: ["awaiting_confirmation", "queued", "running", "paused", "cancel_requested", "interrupted"] },
  }).lean();
  if (legacy) fail("A legacy Changed Sync batch is already active for this merchant.", 409, "legacy_sync_running");
  const backup = await evaluateGiniBackupPreflight(merchant.merchantId);
  if (!backup.ok) fail(backup.message, 409, backup.blocker);
  if (executionWorker) fail("A Changed Sync campaign is already executing.", 409, "campaign_running");

  const consumed = await GiniChangedSyncCampaignConfirmation.findOneAndUpdate(
    { _id: confirmation._id, consumedAt: null },
    { $set: { consumedAt: new Date() } },
    { new: true }
  );
  if (!consumed) fail("This campaign confirmation was already used.", 409, "consumed_confirmation");

  campaign.status = "queued";
  campaign.confirmationConsumedAt = consumed.consumedAt;
  campaign.administratorId = String(administrator.id || campaign.administratorId || "");
  campaign.administratorEmail = String(administrator.email || campaign.administratorEmail || "");
  campaign.startedAt = null;
  await campaign.save();
  executionWorker = runCampaignExecution(String(campaign._id));
  return {
    campaignId: String(campaign._id),
    status: "queued",
    executionStarted: true,
    confirmationConsumed: true,
  };
}

export async function pauseGiniChangedSyncCampaign(administrator = {}) {
  assertAdministrator(administrator);
  return withControl("pause", async () => {
    const merchant = await currentMerchant();
    const campaign = await GiniChangedSyncCampaign.findOne({
      merchantId: merchant.merchantId,
      status: { $in: ACTIVE_EXECUTION_STATUSES },
    }).sort({ createdAt: -1 });
    if (!campaign) fail("There is no running campaign to pause.", 409, "nothing_to_pause");
    if (campaign.cancelRequested) fail("Campaign cancel is already in progress.", 409, "cancel_in_progress");
    await transitionCampaign(campaign, "pausing", {
      pauseRequested: true,
      pauseReason: "Paused by administrator.",
      administratorId: String(administrator.id || campaign.administratorId || ""),
      administratorEmail: String(administrator.email || campaign.administratorEmail || ""),
    });
    await requestCurrentBatchPause(campaign);
    return getGiniChangedSyncCampaignStatus();
  });
}

export async function resumeGiniChangedSyncCampaign(input = {}, administrator = {}) {
  assertAdministrator(administrator);
  assertGiniBulkExecutionAllowed();
  return withControl("resume", async () => {
    const merchant = await currentMerchant();
    const campaign = await GiniChangedSyncCampaign.findOne({
      _id: input.campaignId,
      merchantId: merchant.merchantId,
    });
    if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
    if (campaign.status === "cancelled") fail("A cancelled campaign cannot be resumed.", 409, "cancelled_campaign");
    if (campaign.status === "reconciliation_required") {
      fail("Uncertain writes require reconciliation before this campaign can resume.", 409, "reconciliation_required");
    }
    if (!RESUMABLE_STATUSES.includes(campaign.status)) {
      fail("Only a paused or interrupted campaign can be resumed.", 409, "not_paused");
    }
    if (executionWorker) fail("A Changed Sync campaign is already executing.", 409, "campaign_running");
    await recoverGiniChangedSyncCampaignOutcomes();
    let live = await GiniChangedSyncCampaign.findById(campaign._id);
    const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: String(campaign._id),
      status: "reconciliation_required",
    });
    if (uncertain) fail("Uncertain writes require reconciliation before this campaign can resume.", 409, "reconciliation_required");
    const refreshedResume = await ensureFreshCampaignCatalogSnapshot(live, { automatic: true });
    if (refreshedResume) live = refreshedResume;
    await assertResumeGuards(live, merchant);
    await revalidateRemainingCatalogItems(live);
    await transitionCampaign(live, "queued", {
      pauseRequested: false,
      cancelRequested: false,
      lastError: "",
      pauseReason: "",
      administratorId: String(administrator.id || live.administratorId || ""),
      administratorEmail: String(administrator.email || live.administratorEmail || ""),
    });
    executionWorker = runCampaignExecution(String(live._id));
    return {
      campaignId: String(live._id),
      status: "queued",
      executionStarted: true,
    };
  });
}

export async function cancelGiniChangedSyncCampaign(input = {}, administrator = {}) {
  assertAdministrator(administrator);
  return withControl("cancel", async () => {
    const merchant = await currentMerchant();
    const campaign = await GiniChangedSyncCampaign.findOne({
      ...(input.campaignId ? { _id: input.campaignId } : {}),
      merchantId: merchant.merchantId,
      status: { $in: CANCELLABLE_STATUSES },
    }).sort({ createdAt: -1 });
    if (!campaign) fail("There is no campaign that can be cancelled.", 409, "nothing_to_cancel");
    if (campaign.status === "prepared" || campaign.status === "confirmed" || ["paused", "interrupted", "reconciliation_required"].includes(campaign.status)) {
      await requestCurrentBatchCancel(campaign);
      if (campaign.currentBatchJobId) await applyBatchOutcomes(campaign._id, campaign.currentBatchJobId);
      await markRemainingCancelled(campaign._id);
      await recountCampaign(campaign._id);
      await transitionCampaign(campaign, "cancelled", {
        cancelRequested: false,
        pauseRequested: false,
        finishedAt: new Date(),
        lastError: "Campaign execution was cancelled.",
      });
      return getGiniChangedSyncCampaignStatus();
    }
    await GiniChangedSyncCampaign.updateOne(
      { _id: campaign._id, merchantId: merchant.merchantId },
      {
        $set: {
          cancelRequested: true,
          pauseRequested: false,
          lastError: "Campaign cancel requested.",
          administratorId: String(administrator.id || campaign.administratorId || ""),
          administratorEmail: String(administrator.email || campaign.administratorEmail || ""),
        },
      }
    );
    await requestCurrentBatchCancel(campaign);
    return getGiniChangedSyncCampaignStatus();
  });
}

export async function reconcileGiniChangedSyncCampaign(input = {}, administrator = {}) {
  assertAdministrator(administrator);
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to reconcile uncertain products.", 400, "confirmation_required");
  return withControl("reconcile", async () => {
    const merchant = await currentMerchant();
    const campaign = await GiniChangedSyncCampaign.findOne({
      _id: input.campaignId,
      merchantId: merchant.merchantId,
    });
    if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
    if (["cancelled", "completed", "completed_with_issues", "failed"].includes(campaign.status)) {
      fail("A completed or cancelled campaign cannot be reconciled for further writes.", 409, "terminal_campaign");
    }
    const jobIds = [
      ...new Set(
        [
          campaign.currentBatchJobId,
          ...(
            await GiniChangedSyncCampaignItem.find({
              campaignId: String(campaign._id),
              status: { $in: ["processing", "reconciliation_required"] },
            })
              .select("jobId")
              .lean()
          ).map((row) => row.jobId),
        ].filter(Boolean)
      ),
    ];
    for (const jobId of jobIds) {
      await reconcileAuthorizedGiniFullSyncJob(jobId, merchant);
      await applyBatchOutcomes(campaign._id, jobId);
    }
    await recountCampaign(campaign._id);
    const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: String(campaign._id),
      status: "reconciliation_required",
    });
    const nextStatus = uncertain ? "reconciliation_required" : campaign.startedAt ? "paused" : campaign.status;
    if (nextStatus !== campaign.status) {
      const live = await GiniChangedSyncCampaign.findById(campaign._id);
      if ((CAMPAIGN_TRANSITIONS[live.status] || []).includes(nextStatus)) {
        await transitionCampaign(live, nextStatus, {
          lastError: uncertain ? "Uncertain writes still require administrator review." : "",
          pauseReason: uncertain ? "" : "Reconciled. Manual resume is required before any further writes.",
        });
      } else {
        await GiniChangedSyncCampaign.updateOne(
          { _id: campaign._id },
          {
            $set: {
              status: nextStatus,
              lastError: uncertain ? "Uncertain writes still require administrator review." : "",
              pauseReason: uncertain ? "" : "Reconciled. Manual resume is required before any further writes.",
            },
          }
        );
      }
    }
    return getGiniChangedSyncCampaignStatus();
  });
}

export async function recoverGiniChangedSyncCampaign(input = {}, administrator = {}) {
  assertAdministrator(administrator);
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to recover a campaign.", 400, "confirmation_required");
  if (input.approveRecovery !== true) {
    fail("Administrator acknowledgement alone cannot recover or continue this campaign.", 409, "recovery_approval_required");
  }
  return withControl("recover", async () => {
    const merchant = await currentMerchant();
    const campaign = await GiniChangedSyncCampaign.findOne({
      _id: input.campaignId,
      merchantId: merchant.merchantId,
    });
    if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
    if (campaign.status === "cancelled") fail("A cancelled campaign cannot be recovered or resumed.", 409, "cancelled_campaign");
    await recoverGiniChangedSyncCampaignOutcomes();
    const uncertain = await GiniChangedSyncCampaignItem.countDocuments({
      campaignId: String(campaign._id),
      status: "reconciliation_required",
    });
    if (uncertain) {
      await GiniChangedSyncCampaign.updateOne(
        { _id: campaign._id },
        {
          $set: {
            status: "reconciliation_required",
            lastError: "Unresolved products still require administrator review before recovery.",
          },
        }
      );
      fail("Unresolved products still require administrator review before recovery.", 409, "reconciliation_required");
    }
    const live = await GiniChangedSyncCampaign.findById(campaign._id);
    if (
      !live.manifestFrozen &&
      !live.startedAt &&
      ["failed", "interrupted"].includes(live.status) &&
      (live.status === "interrupted" ||
        Boolean(String(live.lastError || "").trim() || live.lastSkuNormalized || live.lastBrownstoreProductId))
    ) {
      return resumeGiniChangedSyncCampaignPreparation(administrator);
    }
    if (live.status !== "paused" && (CAMPAIGN_TRANSITIONS[live.status] || []).includes("paused")) {
      await transitionCampaign(live, "paused", {
        lastError: "",
        pauseReason: "Recovered. Manual resume is required before any further writes.",
      });
    }
    return getGiniChangedSyncCampaignStatus();
  });
}
