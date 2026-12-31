import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniFullSyncPreviewJob } from "../models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "../models/GiniFullSyncPreviewResult.js";
import { GiniFullSyncJob } from "../models/GiniFullSyncJob.js";
import { GiniFullSyncConfig } from "../models/GiniFullSyncConfig.js";
import { GiniFullSyncConfirmation } from "../models/GiniFullSyncConfirmation.js";
import { GiniFullSyncItem } from "../models/GiniFullSyncItem.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { GiniRemoteCatalogSnapshot } from "../models/GiniRemoteCatalogSnapshot.js";
import { GiniClientError } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import {
  PRODUCT_SELECT,
  currentFreshness,
  evaluateLocalReadiness,
  loadPreviewContext,
  verifyRemoteIdentity,
} from "./giniFullSyncReadiness.js";
import {
  cancelGiniFullSync,
  confirmGiniFullSync,
  getGiniFullSyncPreflight,
  getGiniFullSyncStatus,
  listGiniFullSyncItems,
  pauseGiniFullSync,
  prepareGiniFullSync,
  restoreGiniFullSyncConfirmation,
  resumeGiniFullSync,
} from "./giniFullSync.js";
import { loadSnapshotMap, recordVerifiedGiniSnapshot } from "./giniSyncSnapshot.js";
import {
  CHANGED_ELIGIBLE_ACTIONS,
  LOCALLY_UNCHANGED,
  classifyLocalChange,
  classifyRemoteChange,
  isChangedEligibleRow,
  outboundFingerprint,
} from "../utils/giniChangeDetection.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { assertLegacyGiniBulkWriteAllowed } from "./giniBulkExecutionGate.js";
import { waitForGiniRetry } from "../utils/giniRetry.js";
import { DEFAULT_BATCH_LIMIT as SHARED_DEFAULT_BATCH_LIMIT, normalizeBatchLimit } from "../utils/giniBatchLimits.js";
import { assertPreviewStampsCurrent } from "./giniPreviewFreshness.js";
import {
  classifyAgainstCatalogSnapshot,
  fetchCatalogSnapshot,
  loadCatalogSnapshotIndex,
  setGiniCatalogSnapshotSleep,
} from "./giniRemoteCatalogSnapshot.js";

const LOCAL_BATCH = 40;
const RESULT_BATCH = 20;
const REMOTE_CONCURRENCY = 2;
const REMOTE_PAGE = 20;
const MAX_RETRIES = 4;
const STALE_HEARTBEAT_MS = 120000;
const PAGE_LIMIT_MAX = 50;
const DEFAULT_BATCH_LIMIT = SHARED_DEFAULT_BATCH_LIMIT;

let worker = null;
let workerMerchantId = "";
let sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function setGiniChangedPreviewSleep(fn) {
  sleepImpl = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  setGiniCatalogSnapshotSleep(sleepImpl);
}

export function waitForGiniChangedPreviewWorker() {
  return worker || Promise.resolve();
}

function sleep(ms) {
  return sleepImpl(ms);
}

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before running a Changed Preview.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

function stageElapsedMs(job) {
  if (!job?.stageStartedAt) return elapsedMs(job);
  const running = ["preparing", "running"].includes(job.status);
  const end = running ? Date.now() : new Date(job.lastActivityAt || job.updatedAt || job.stageStartedAt).getTime();
  return Math.max(0, end - new Date(job.stageStartedAt).getTime());
}

function estimatedRemainingMs(job) {
  const elapsed = stageElapsedMs(job);
  if (!job || !["preparing", "running"].includes(job.status) || elapsed <= 0) return 0;
  const baseline = Number(job.stageProgressBaseline) || 0;
  if (job.stage === "fetching_catalog") {
    const done = Math.max(0, (Number(job.catalogPage) || 0) - baseline);
    const total = Math.max(0, (Number(job.catalogLastPage) || 0) - baseline);
    if (!done || !total || done >= total) return 0;
    return Math.round((elapsed / done) * (total - done));
  }
  if (job.stage === "comparing_products" || job.stage === "local_evaluation") {
    const done = Math.max(0, (Number(job.localProcessedCount) || 0) - baseline);
    const total = Math.max(0, (Number(job.totalCount) || 0) - baseline);
    if (!done || !total || done >= total) return 0;
    return Math.round((elapsed / done) * (total - done));
  }
  if (job.stage === "verifying_exceptions" || job.stage === "remote_verification_running") {
    const done = Math.max(0, (Number(job.exceptionProcessedCount || job.remoteProcessedCount) || 0) - baseline);
    const total = Math.max(0, (Number(job.exceptionEligibleCount || job.remoteEligibleCount) || 0) - baseline);
    if (!done || !total || done >= total) return 0;
    return Math.round((elapsed / done) * (total - done));
  }
  return 0;
}

function elapsedMs(job) {
  if (!job?.startedAt) return 0;
  const running = ["preparing", "running"].includes(job.status);
  const end = job.finishedAt
    ? new Date(job.finishedAt).getTime()
    : running
      ? Date.now()
      : new Date(job.lastActivityAt || job.updatedAt || job.startedAt).getTime();
  return Math.max(0, end - new Date(job.startedAt).getTime());
}

function emptyActionCounts() {
  return {
    READY_TO_CREATE_SIMPLE: 0,
    READY_TO_UPDATE_SIMPLE: 0,
    READY_TO_CREATE_COLOR_VARIANTS: 0,
    READY_TO_UPDATE_COLOR_VARIANTS: 0,
    READY_TO_CREATE_SIZE_VARIANTS: 0,
    READY_TO_UPDATE_SIZE_VARIANTS: 0,
    READY_TO_CREATE_COLOR_SIZE_VARIANTS: 0,
    READY_TO_UPDATE_COLOR_SIZE_VARIANTS: 0,
    UP_TO_DATE: 0,
    LOCALLY_UNCHANGED: 0,
    BLOCKED: 0,
    REMOTE_VERIFICATION_REQUIRED: 0,
    UNSUPPORTED_OPERATION: 0,
  };
}

function emptyBlockerCounts() {
  return {
    missing_collection_mapping: 0,
    unresolved_duplicate_sku: 0,
    missing_color_mapping: 0,
    missing_size_mapping: 0,
    unapproved_variant_sku: 0,
    invalid_price: 0,
    invalid_stock: 0,
    invalid_image: 0,
    ambiguous_remote_identity: 0,
    failed_remote_lookup: 0,
    structural_change_requires_review: 0,
    missing_source_product: 0,
  };
}

function blockerBucket(code) {
  if (["unmapped_collection", "stale_collection_mapping", "missing_collection", "brown_collection_unavailable", "collection_mapping_unverified", "mixed_hierarchy_review_required"].includes(code)) {
    return "missing_collection_mapping";
  }
  if (["unresolved_duplicate", "stale_mapping", "blocked_for_gini", "local_identity_sku"].includes(code)) return "unresolved_duplicate_sku";
  if (["unmapped_color", "stale_color_mapping", "mapped_color_not_on_gini"].includes(code)) return "missing_color_mapping";
  if (["unmapped_size", "stale_size_mapping", "mapped_size_not_on_gini", "size_attribute_missing"].includes(code)) {
    return "missing_size_mapping";
  }
  if (code === "variant_sku_not_approved") return "unapproved_variant_sku";
  if (["invalid_price", "price_review", "ambiguous_commission", "missing_regular_price", "ambiguous_regular_price"].includes(code)) {
    return "invalid_price";
  }
  if (["invalid_stock", "invalid_variant_stock"].includes(code)) return "invalid_stock";
  if (["missing_image", "invalid_image_format", "image_too_large", "invalid_variant_image"].includes(code)) {
    return "invalid_image";
  }
  if (["ambiguous_remote_identity", "normalization_collision", "stale_identity", "remote_sku_mismatch"].includes(code)) {
    return "ambiguous_remote_identity";
  }
  if (code === "failed_remote_lookup") return "failed_remote_lookup";
  if (code === "structural_change_requires_review") return "structural_change_requires_review";
  if (code === "missing_source_product") return "missing_source_product";
  return "";
}

async function recount(jobId, merchantId) {
  const match = { merchantId, jobId: String(jobId) };
  const [processed, failedEvaluations, actionRows, blockerRows, staleCount, changedCount, newCount, locallyUnchangedCount, upToDateCount, zeroStockCount, missingSourceCount] =
    await Promise.all([
      GiniFullSyncPreviewResult.countDocuments({ ...match, localComplete: true }),
      GiniFullSyncPreviewResult.countDocuments({ ...match, evaluationFailed: true }),
      GiniFullSyncPreviewResult.aggregate([{ $match: match }, { $group: { _id: "$proposedAction", count: { $sum: 1 } } }]),
      GiniFullSyncPreviewResult.aggregate([
        { $match: match },
        { $unwind: "$blockers" },
        { $group: { _id: "$blockers", count: { $sum: 1 } } },
      ]),
      GiniFullSyncPreviewResult.countDocuments({ ...match, stale: true }),
      GiniFullSyncPreviewResult.countDocuments({
        ...match,
        proposedAction: { $in: [
          "READY_TO_CREATE_SIMPLE",
          "READY_TO_UPDATE_SIMPLE",
          "READY_TO_CREATE_COLOR_VARIANTS",
          "READY_TO_UPDATE_COLOR_VARIANTS",
          "READY_TO_CREATE_SIZE_VARIANTS",
          "READY_TO_UPDATE_SIZE_VARIANTS",
          "READY_TO_CREATE_COLOR_SIZE_VARIANTS",
          "READY_TO_UPDATE_COLOR_SIZE_VARIANTS",
        ] },
        remoteComplete: true,
        stale: { $ne: true },
      }),
      GiniFullSyncPreviewResult.countDocuments({ ...match, changeType: "new", remoteComplete: true }),
      GiniFullSyncPreviewResult.countDocuments({ ...match, proposedAction: LOCALLY_UNCHANGED }),
      GiniFullSyncPreviewResult.countDocuments({ ...match, proposedAction: "UP_TO_DATE" }),
      GiniFullSyncPreviewResult.countDocuments({
        ...match,
        proposedStock: 0,
        proposedAction: { $regex: "^READY_TO_" },
      }),
      GiniFullSyncPreviewResult.countDocuments({ ...match, changeType: "missing_source" }),
    ]);
  const actionCounts = emptyActionCounts();
  for (const row of actionRows) {
    if (row._id && actionCounts[row._id] != null) actionCounts[row._id] = row.count;
  }
  const blockerCounts = emptyBlockerCounts();
  for (const row of blockerRows) {
    const bucket = blockerBucket(row._id);
    if (bucket) blockerCounts[bucket] += row.count;
  }
  return {
    processedCount: processed,
    failedEvaluations,
    actionCounts,
    blockerCounts,
    stale: staleCount > 0,
    changedCount,
    newCount,
    locallyUnchangedCount,
    upToDateCount,
    zeroStockCount,
    missingSourceCount,
  };
}

function publicJob(job, extras = {}) {
  if (!job) {
    return { status: "idle", stage: "idle", complete: false, incomplete: true, strategy: "changed", ...extras };
  }
  const processed = Number(job.processedCount) || 0;
  const total = Number(job.totalCount) || 0;
  return {
    id: String(job._id),
    merchantId: job.merchantId,
    strategy: "changed",
    status: job.status,
    stage: job.stage,
    totalCount: total,
    processedCount: processed,
    pendingCount: Math.max(0, total - processed),
    localProcessedCount: job.localProcessedCount || 0,
    remoteProcessedCount: job.remoteProcessedCount || 0,
    remoteEligibleCount: job.remoteEligibleCount || 0,
    failedEvaluations: job.failedEvaluations || 0,
    failedRequests: job.failedRequests || 0,
    actionCounts: { ...emptyActionCounts(), ...(job.actionCounts || {}) },
    blockerCounts: { ...emptyBlockerCounts(), ...(job.blockerCounts || {}) },
    changedCount: job.changedCount || 0,
    newCount: job.newCount || 0,
    locallyUnchangedCount: job.locallyUnchangedCount || 0,
    upToDateCount: job.upToDateCount || 0,
    zeroStockCount: job.zeroStockCount || 0,
    missingSourceCount: job.missingSourceCount || 0,
    catalogSnapshotId: job.catalogSnapshotId || "",
    catalogPage: job.catalogPage || 0,
    catalogLastPage: job.catalogLastPage || 0,
    catalogRemoteTotal: job.catalogRemoteTotal || 0,
    catalogUniqueCount: job.catalogUniqueCount || 0,
    catalogComplete: Boolean(job.catalogComplete),
    catalogFailedPages: job.catalogFailedPages || [],
    catalogFailedPage: job.catalogFailedPage || 0,
    catalogHttpStatus: job.catalogHttpStatus || 0,
    catalogErrorClassification: job.catalogErrorClassification || "",
    catalogRetryCount: job.catalogRetryCount || 0,
    catalogRateLimitRemaining: job.catalogRateLimitRemaining || "",
    catalogRetryAfter: job.catalogRetryAfter || "",
    catalogNeedsFreshFetch: Boolean(job.catalogNeedsFreshFetch),
    catalogConsistencyReasons: job.catalogConsistencyReasons || [],
    exceptionEligibleCount: job.exceptionEligibleCount || 0,
    exceptionProcessedCount: job.exceptionProcessedCount || 0,
    estimatedRemainingMs: estimatedRemainingMs(job),
    percentage: total ? Math.min(100, Math.round((processed / total) * 1000) / 10) : 0,
    elapsedMs: elapsedMs(job),
    lastActivityAt: job.lastActivityAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    complete: Boolean(job.complete),
    incomplete: job.status === "completed" ? false : true,
    localComplete: Boolean(job.localComplete),
    remoteApproved: Boolean(job.remoteApproved),
    stale: Boolean(job.stale),
    lastError: job.lastError || "",
    pauseRequested: Boolean(job.pauseRequested),
    cancelRequested: Boolean(job.cancelRequested),
    ...extras,
  };
}

async function latestChangedPreview(merchantId) {
  return GiniFullSyncPreviewJob.findOne({ merchantId, strategy: "changed" }).sort({ createdAt: -1 }).lean();
}

async function touchJob(jobId, patch = {}) {
  const now = new Date();
  const update = { heartbeatAt: now, lastActivityAt: now, ...patch };
  if (patch.stage) {
    const current = await GiniFullSyncPreviewJob.findById(jobId).select("stage catalogPage localProcessedCount exceptionProcessedCount remoteProcessedCount").lean();
    if (!current || current.stage !== patch.stage) {
      update.stageStartedAt = now;
      if (patch.stage === "fetching_catalog") update.stageProgressBaseline = Number(current?.catalogPage) || 0;
      else if (patch.stage === "comparing_products" || patch.stage === "local_evaluation") {
        update.stageProgressBaseline = Number(current?.localProcessedCount) || 0;
      } else if (patch.stage === "verifying_exceptions" || patch.stage === "remote_verification_running") {
        update.stageProgressBaseline = Number(current?.exceptionProcessedCount || current?.remoteProcessedCount) || 0;
      } else {
        update.stageProgressBaseline = 0;
      }
    }
  }
  await GiniFullSyncPreviewJob.updateOne({ _id: jobId }, { $set: update });
}

function catalogJobPatch(snapshot = {}) {
  return {
    catalogSnapshotId: String(snapshot._id || snapshot.id || ""),
    catalogPage: snapshot.page || 0,
    catalogLastPage: snapshot.lastPage || 0,
    catalogRemoteTotal: snapshot.expectedTotal || 0,
    catalogUniqueCount: snapshot.uniqueCount || 0,
    catalogComplete: Boolean(snapshot.complete),
    catalogFailedPages: snapshot.failedPages || [],
    catalogFailedPage: snapshot.failedPage || 0,
    catalogHttpStatus: snapshot.httpStatus || 0,
    catalogErrorClassification: snapshot.errorClassification || "",
    catalogRetryCount: snapshot.retryCount || 0,
    catalogRateLimitRemaining: snapshot.rateLimitRemaining || "",
    catalogRetryAfter: snapshot.retryAfter || "",
    catalogNeedsFreshFetch: Boolean(snapshot.needsFreshFetch),
    catalogConsistencyReasons: snapshot.consistencyReasons || [],
  };
}

async function markStaleJobs(merchantId) {
  const cutoff = new Date(Date.now() - STALE_HEARTBEAT_MS);
  await GiniFullSyncPreviewJob.updateMany(
    {
      merchantId,
      strategy: "changed",
      status: { $in: ["preparing", "running"] },
      $or: [{ heartbeatAt: { $lt: cutoff } }, { heartbeatAt: null, updatedAt: { $lt: cutoff } }],
    },
    {
      $set: {
        status: "interrupted",
        stage: "interrupted",
        complete: false,
        incomplete: true,
        lastError: "Changed Preview heartbeat went stale before completion.",
      },
    }
  );
}

async function persistResults(rows) {
  if (!rows.length) return;
  await GiniFullSyncPreviewResult.bulkWrite(
    rows.map((row) => ({
      updateOne: {
        filter: { merchantId: row.merchantId, jobId: row.jobId, brownstoreProductId: row.brownstoreProductId },
        update: { $set: row },
        upsert: true,
      },
    })),
    { ordered: false }
  );
}

async function requestWithRetry(fn, jobId) {
  let attempt = 0;
  while (true) {
    try {
      const result = await fn();
      const remaining = Number(result?.rateLimitRemaining);
      if (Number.isFinite(remaining) && remaining <= 2) await sleep(1500);
      return result;
    } catch (err) {
      attempt += 1;
      if (jobId) await GiniFullSyncPreviewJob.updateOne({ _id: jobId }, { $inc: { failedRequests: 1 } });
      const retryable = ["rate_limited", "timeout", "network_error", "server_error"].includes(err?.code);
      if (!retryable || attempt > MAX_RETRIES) throw err;
      const waited = await waitForGiniRetry(err, attempt, sleep);
      if (!waited) throw err;
    }
  }
}

async function mapPool(items, concurrency, workerFn) {
  let index = 0;
  const runners = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      await workerFn(items[current], current);
    }
  });
  await Promise.all(runners);
}

async function controlState(jobId) {
  return GiniFullSyncPreviewJob.findById(jobId).lean();
}

function applyLocalClassification(evaluated, classification) {
  const stored = { ...evaluated };
  delete stored.identity;
  delete stored.audit;
  delete stored.pricing;
  stored.outboundFingerprint = classification.outboundFingerprint;
  stored.snapshotFingerprint = classification.snapshotFingerprint;
  stored.baselineState = classification.baselineState;
  stored.changeType = classification.changeType;
  if (classification.locallyUnchanged) {
    stored.proposedAction = LOCALLY_UNCHANGED;
    stored.remoteComplete = true;
    stored.remoteVerificationState = "remote_verification_pending";
    stored.primaryBlocker = "";
  } else if (classification.block) {
    stored.proposedAction = "BLOCKED";
    stored.blockers = [...new Set([...(stored.blockers || []), classification.blocker])];
    stored.primaryBlocker = classification.blocker;
    stored.remoteComplete = true;
    stored.localEligible = false;
  } else if (classification.skipRemote) {
    stored.remoteComplete = true;
  } else {
    stored.remoteComplete = false;
    stored.proposedAction = stored.proposedAction === "UNSUPPORTED_OPERATION" ? "UNSUPPORTED_OPERATION" : "REMOTE_VERIFICATION_REQUIRED";
  }
  return stored;
}

async function reportMissingSourceProducts(job, catalogIds) {
  const snapshots = await GiniSyncSnapshot.find({ merchantId: job.merchantId, status: "verified" }).lean();
  const missing = snapshots.filter((row) => !catalogIds.has(String(row.brownstoreProductId)));
  if (!missing.length) return 0;
  await persistResults(
    missing.map((row) => ({
      merchantId: job.merchantId,
      jobId: String(job._id),
      brownstoreProductId: row.brownstoreProductId,
      ibsherId: row.ibsherId || "",
      name: row.sku || row.brownstoreProductId,
      searchText: `${row.sku || ""} ${row.brownstoreProductId}`.toLowerCase(),
      sku: row.sku || "",
      skuNormalized: String(row.sku || "").toLowerCase(),
      productType: row.productType || "simple",
      proposedPrice: row.proposedPrice,
      proposedStock: row.proposedStock,
      remoteGiniId: row.giniProductId || "",
      proposedAction: "BLOCKED",
      primaryBlocker: "missing_source_product",
      blockers: ["missing_source_product"],
      changeType: "missing_source",
      baselineState: "verified_snapshot",
      outboundFingerprint: row.outboundFingerprint || "",
      snapshotFingerprint: row.outboundFingerprint || "",
      localEligible: false,
      localComplete: true,
      remoteComplete: true,
      remoteVerificationState: "remote_verification_pending",
    }))
  );
  return missing.length;
}

async function runLocalEvaluation(job, context) {
  const jobId = String(job._id);
  const merchantId = job.merchantId;
  await touchJob(jobId, { status: "running", stage: "comparing_products" });
  const ids = [];
  const cursor = Product.find().select("_id").lean().cursor();
  for await (const product of cursor) ids.push(String(product._id));
  const catalogIds = new Set(ids);
  await touchJob(jobId, { totalCount: ids.length, pendingCount: ids.length });

  let startIndex = 0;
  if (job.lastLocalProductId) {
    const found = ids.indexOf(job.lastLocalProductId);
    if (found >= 0) startIndex = found + 1;
  }

  for (let offset = startIndex; offset < ids.length; offset += LOCAL_BATCH) {
    const current = await controlState(jobId);
    if (current?.cancelRequested) {
      await touchJob(jobId, { status: "cancelled", stage: "cancelled", complete: false, incomplete: true, finishedAt: new Date() });
      return { stopped: "cancelled" };
    }
    if (current?.pauseRequested) {
      await touchJob(jobId, { status: "paused", stage: "paused", complete: false, incomplete: true });
      return { stopped: "paused" };
    }
    const batchIds = ids.slice(offset, offset + LOCAL_BATCH);
    const products = await Product.find({ _id: { $in: batchIds } }).select(PRODUCT_SELECT).lean();
    const byId = new Map(products.map((row) => [String(row._id), row]));
    const snapshots = await loadSnapshotMap(merchantId, batchIds);
    const existingRows = await GiniFullSyncPreviewResult.find({
      merchantId,
      jobId,
      brownstoreProductId: { $in: batchIds },
      localComplete: true,
    })
      .select("brownstoreProductId")
      .lean();
    const alreadyDone = new Set(existingRows.map((row) => String(row.brownstoreProductId)));
    const writes = [];
    for (const productId of batchIds) {
      if (alreadyDone.has(productId)) continue;
      const product = byId.get(productId);
      try {
        if (!product) throw new Error("Product was not found during Changed Preview.");
        const evaluated = evaluateLocalReadiness(product, context);
        const fingerprint = outboundFingerprint(evaluated, context);
        const classification = classifyLocalChange({
          result: evaluated,
          snapshot: snapshots.get(productId) || null,
          fingerprint,
          identity: evaluated.identity,
          audit: evaluated.audit,
        });
        writes.push({
          merchantId,
          jobId,
          ...applyLocalClassification(evaluated, classification),
        });
      } catch (err) {
        writes.push({
          merchantId,
          jobId,
          brownstoreProductId: productId,
          name: product ? String(product.ibsherId || productId) : productId,
          proposedAction: "BLOCKED",
          blockers: ["evaluation_failed"],
          primaryBlocker: "evaluation_failed",
          evaluationFailed: true,
          evaluationError: sanitizeGiniText(err?.message || "Evaluation failed."),
          changeType: "failed_evaluation",
          localComplete: true,
          remoteComplete: true,
          remoteVerificationState: "remote_verification_pending",
        });
      }
      if (writes.length >= RESULT_BATCH) await persistResults(writes.splice(0, writes.length));
    }
    if (writes.length) await persistResults(writes);
    const counts = await recount(jobId, merchantId);
    await touchJob(jobId, {
      lastLocalProductId: batchIds[batchIds.length - 1],
      localProcessedCount: Math.min(ids.length, offset + batchIds.length),
      processedCount: counts.processedCount,
      pendingCount: Math.max(0, ids.length - counts.processedCount),
      failedEvaluations: counts.failedEvaluations,
      actionCounts: counts.actionCounts,
      blockerCounts: counts.blockerCounts,
      changedCount: counts.changedCount,
      newCount: counts.newCount,
      locallyUnchangedCount: counts.locallyUnchangedCount,
      upToDateCount: counts.upToDateCount,
      zeroStockCount: counts.zeroStockCount,
    });
    await sleep(0);
  }

  const missingCount = await reportMissingSourceProducts(job, catalogIds);
  const remoteEligibleCount = await GiniFullSyncPreviewResult.countDocuments({
    merchantId,
    jobId,
    localEligible: true,
    remoteComplete: { $ne: true },
    evaluationFailed: { $ne: true },
  });
  await touchJob(jobId, {
    stage: "local_readiness_completed",
    localComplete: true,
    remoteEligibleCount,
    missingSourceCount: missingCount,
    totalCount: ids.length + missingCount,
  });
  return { stopped: "" };
}

async function runRemoteVerification(job, context, credentials) {
  const jobId = String(job._id);
  const merchantId = job.merchantId;
  await touchJob(jobId, { stage: "verifying_exceptions", status: "running", remoteApproved: true });
  while (true) {
    const gate = await controlState(jobId);
    if (gate?.cancelRequested || gate?.pauseRequested) break;
    const pending = await GiniFullSyncPreviewResult.find({
      merchantId,
      jobId,
      localEligible: true,
      remoteComplete: { $ne: true },
      evaluationFailed: { $ne: true },
    })
      .sort({ brownstoreProductId: 1 })
      .limit(REMOTE_PAGE)
      .lean();
    if (!pending.length) break;

    await mapPool(pending, REMOTE_CONCURRENCY, async (row) => {
    const current = await controlState(jobId);
    if (current?.cancelRequested || current?.pauseRequested) return;
    try {
      const verified = await requestWithRetry(() => verifyRemoteIdentity({ result: row, credentials, context }), jobId);
      const merged = { ...row, ...verified };
      const changeType = classifyRemoteChange(merged);
      await GiniFullSyncPreviewResult.updateOne(
        { _id: row._id },
        {
          $set: {
            ...verified,
            changeType,
            remoteComplete: true,
            provisional: false,
            verificationBasis: "live_remote",
            freshness: { ...(row.freshness || {}), remoteVerificationTimestamp: verified.remoteVerifiedAt || new Date() },
          },
        }
      );
      if (verified.proposedAction === "UP_TO_DATE" && verified.provisional !== true) {
        await recordVerifiedGiniSnapshot({
          merchantId,
          local: merged,
          remoteGiniId: verified.remoteGiniId,
          action: "UP_TO_DATE",
          jobId,
          context,
        });
      }
    } catch (err) {
      await GiniFullSyncPreviewResult.updateOne(
        { _id: row._id },
        {
          $set: {
            remoteVerificationState: "remote_lookup_failed",
            proposedAction: "REMOTE_VERIFICATION_REQUIRED",
            changeType: "remote_verification_required",
            blockers: [...new Set([...(row.blockers || []), "failed_remote_lookup"])],
            primaryBlocker: row.primaryBlocker || "failed_remote_lookup",
            remoteComplete: true,
            evaluationError: sanitizeGiniText(err?.message || "Remote lookup failed."),
          },
        }
      );
      await GiniFullSyncPreviewJob.updateOne({ _id: jobId }, { $inc: { failedRequests: 1 } });
    }
    });
    const counts = await recount(jobId, merchantId);
    const remoteProcessedCount = await GiniFullSyncPreviewResult.countDocuments({
      merchantId,
      jobId,
      localEligible: true,
      remoteComplete: true,
    });
    const exceptionProcessedCount = await GiniFullSyncPreviewResult.countDocuments({
      merchantId,
      jobId,
      localEligible: true,
      remoteComplete: true,
      verificationBasis: { $nin: ["catalog_snapshot", "complete_snapshot_absence"] },
    });
    await touchJob(jobId, {
      lastRemoteProductId: pending[pending.length - 1]?.brownstoreProductId || "",
      remoteProcessedCount,
      exceptionProcessedCount,
      processedCount: counts.processedCount,
      actionCounts: counts.actionCounts,
      blockerCounts: counts.blockerCounts,
      failedEvaluations: counts.failedEvaluations,
      changedCount: counts.changedCount,
      newCount: counts.newCount,
      locallyUnchangedCount: counts.locallyUnchangedCount,
      upToDateCount: counts.upToDateCount,
      zeroStockCount: counts.zeroStockCount,
    });
  }

  const current = await controlState(jobId);
  if (current?.cancelRequested) {
    await touchJob(jobId, { status: "cancelled", stage: "cancelled", complete: false, incomplete: true, finishedAt: new Date() });
    return { stopped: "cancelled" };
  }
  if (current?.pauseRequested) {
    await touchJob(jobId, { status: "paused", stage: "paused", complete: false, incomplete: true });
    return { stopped: "paused" };
  }
  return { stopped: "" };
}

async function finishPreview(jobId, merchantId, status, stage, complete) {
  const counts = await recount(jobId, merchantId);
  const current = await GiniFullSyncPreviewJob.findById(jobId).lean();
  const total = current?.totalCount || 0;
  await touchJob(jobId, {
    status,
    stage,
    complete,
    incomplete: !complete,
    localComplete: true,
    finishedAt: complete ? new Date() : null,
    processedCount: counts.processedCount,
    pendingCount: Math.max(0, total - counts.processedCount),
    failedEvaluations: counts.failedEvaluations,
    actionCounts: counts.actionCounts,
    blockerCounts: counts.blockerCounts,
    stale: Boolean(current?.stale) || counts.stale,
    changedCount: counts.changedCount,
    newCount: counts.newCount,
    locallyUnchangedCount: counts.locallyUnchangedCount,
    upToDateCount: counts.upToDateCount,
    zeroStockCount: counts.zeroStockCount,
    missingSourceCount: counts.missingSourceCount,
  });
}

async function runSnapshotComparison(job, context, snapshot) {
  const jobId = String(job._id);
  const merchantId = job.merchantId;
  await touchJob(jobId, { stage: "comparing_products", status: "running" });
  if (!snapshot?.complete) return { stopped: "" };
  const index = await loadCatalogSnapshotIndex(snapshot._id || snapshot.id);
  while (true) {
    const gate = await controlState(jobId);
    if (gate?.cancelRequested || gate?.pauseRequested) {
      if (gate.cancelRequested) {
        await touchJob(jobId, { status: "cancelled", stage: "cancelled", complete: false, incomplete: true, finishedAt: new Date() });
        return { stopped: "cancelled" };
      }
      await touchJob(jobId, { status: "paused", stage: "paused", complete: false, incomplete: true });
      return { stopped: "paused" };
    }
    const pending = await GiniFullSyncPreviewResult.find({
      merchantId,
      jobId,
      localEligible: true,
      remoteComplete: { $ne: true },
      evaluationFailed: { $ne: true },
      $or: [
        { verificationBasis: { $in: ["", "incomplete_snapshot", "stale_snapshot"] } },
        { verificationBasis: { $exists: false } },
        { verificationBasis: null },
      ],
    })
      .sort({ brownstoreProductId: 1 })
      .limit(100)
      .lean();
    if (!pending.length) break;
    const writes = pending.map((row) => {
      const identity = context.identityByProduct.get(String(row.brownstoreProductId)) || null;
      const classified = classifyAgainstCatalogSnapshot({ result: row, snapshot, index, identity });
      const merged = { ...row, ...classified };
      return {
        updateOne: {
          filter: { _id: row._id },
          update: {
            $set: {
              ...classified,
              changeType: classifyRemoteChange(merged),
            },
          },
        },
      };
    });
    if (writes.length) await GiniFullSyncPreviewResult.bulkWrite(writes, { ordered: false });
    const counts = await recount(jobId, merchantId);
    await touchJob(jobId, {
      lastRemoteProductId: pending[pending.length - 1].brownstoreProductId,
      processedCount: counts.processedCount,
      actionCounts: counts.actionCounts,
      blockerCounts: counts.blockerCounts,
      changedCount: counts.changedCount,
      newCount: counts.newCount,
      upToDateCount: counts.upToDateCount,
      locallyUnchangedCount: counts.locallyUnchangedCount,
    });
  }
  return { stopped: "" };
}

async function applyRejectedAdoptionPreviewExclusions(merchantId, jobId) {
  const { loadRejectedAdoptionExclusions } = await import("./giniAdoptionCompletionReview.js");
  const exclusions = await loadRejectedAdoptionExclusions(merchantId);
  if (!exclusions.items.length) return;
  const clauses = [];
  if (exclusions.productIds.size) clauses.push({ brownstoreProductId: { $in: [...exclusions.productIds] } });
  if (exclusions.skus.size) clauses.push({ skuNormalized: { $in: [...exclusions.skus] } });
  if (exclusions.remoteIds.size) clauses.push({ remoteGiniId: { $in: [...exclusions.remoteIds] } });
  if (!clauses.length) return;
  await GiniFullSyncPreviewResult.updateMany(
    { merchantId, jobId: String(jobId), $or: clauses },
    {
      $set: {
        proposedAction: "BLOCKED",
        primaryBlocker: "adoption_rejected_excluded",
        localEligible: false,
        remoteComplete: true,
        changeType: "adoption_rejected_excluded",
      },
      $addToSet: { blockers: "adoption_rejected_excluded" },
    }
  );
}

async function runChangedPreview(jobId) {
  let secrets = [];
  try {
    const job = await GiniFullSyncPreviewJob.findById(jobId);
    if (!job) return;
    const previousMappingStamp = String(job.mappingRevisionStamp || "");
    const previousCommissionStamp = String(job.commissionRevisionStamp || "");
    await touchJob(jobId, { status: "preparing", stage: job.catalogComplete ? job.stage || "comparing_products" : "fetching_catalog", lastError: "" });
    const context = await loadPreviewContext(job.merchantId, { liveDuplicateGroups: true });
    const stampsCurrent =
      (!previousMappingStamp || previousMappingStamp === String(context.mappingRevisionStamp || "")) &&
      (!previousCommissionStamp || previousCommissionStamp === String(context.commissionRevisionStamp || ""));
    await touchJob(jobId, {
      mappingRevisionStamp: context.mappingRevisionStamp,
      commissionRevisionStamp: context.commissionRevisionStamp,
    });
    const credentials = await resolveGiniCredentials();
    secrets = [credentials.clientId, credentials.clientSecret];
    const catalog = await fetchCatalogSnapshot({
      merchantId: job.merchantId,
      previewJobId: String(jobId),
      credentials,
      shouldStop: async () => {
        const gate = await controlState(jobId);
        if (gate?.cancelRequested) return "cancelled";
        if (gate?.pauseRequested) return "paused";
        return "";
      },
      onProgress: async (snapshot) => {
        await touchJob(jobId, {
          ...catalogJobPatch(snapshot),
          stage: "fetching_catalog",
          status: "running",
          lastError: snapshot.lastError || "",
        });
      },
    });
    if (catalog.stopped === "cancelled") {
      await touchJob(jobId, { status: "cancelled", stage: "cancelled", complete: false, incomplete: true, finishedAt: new Date() });
      return;
    }
    if (catalog.stopped === "paused") {
      await touchJob(jobId, { status: "paused", stage: "paused", complete: false, incomplete: true });
      return;
    }
    if (catalog.failed || !catalog.snapshot?.complete) {
      await GiniFullSyncPreviewJob.updateOne(
        { _id: jobId },
        { $inc: { failedRequests: Math.max(1, Number(catalog.snapshot?.retryCount) || 1) } }
      );
      await touchJob(jobId, {
        ...catalogJobPatch(catalog.snapshot || {}),
        status: "paused",
        stage: "paused",
        complete: false,
        incomplete: true,
        lastError: catalog.snapshot?.lastError || "Gini catalog snapshot is incomplete.",
      });
      return;
    }
    if (!stampsCurrent) {
      await GiniFullSyncPreviewResult.deleteMany({ merchantId: job.merchantId, jobId: String(jobId) });
      await touchJob(jobId, { localComplete: false, lastLocalProductId: "", localProcessedCount: 0 });
    }
    const latestForLocal = await GiniFullSyncPreviewJob.findById(jobId);
    if (!latestForLocal.localComplete) {
      await touchJob(jobId, { stage: "comparing_products", status: "running" });
      const local = await runLocalEvaluation(latestForLocal, context);
      if (local.stopped) return;
    }
    await touchJob(jobId, { stage: "comparing_products", status: "running" });
    const compared = await runSnapshotComparison(
      await GiniFullSyncPreviewJob.findById(jobId).lean(),
      context,
      catalog.snapshot
    );
    if (compared.stopped) return;
    const exceptionEligibleCount = await GiniFullSyncPreviewResult.countDocuments({
      merchantId: job.merchantId,
      jobId: String(jobId),
      localEligible: true,
      remoteComplete: { $ne: true },
      evaluationFailed: { $ne: true },
    });
    await touchJob(jobId, { exceptionEligibleCount, exceptionProcessedCount: 0 });
    const remote = await runRemoteVerification(await GiniFullSyncPreviewJob.findById(jobId).lean(), context, credentials);
    if (remote.stopped) return;
    await applyRejectedAdoptionPreviewExclusions(job.merchantId, jobId);
    const remaining = await GiniFullSyncPreviewResult.countDocuments({
      merchantId: job.merchantId,
      jobId: String(jobId),
      localEligible: true,
      remoteComplete: { $ne: true },
    });
    if (remaining) await finishPreview(jobId, job.merchantId, "local_completed", "remote_verification_pending", false);
    else await finishPreview(jobId, job.merchantId, "completed", "completed", true);
  } catch (err) {
    await touchJob(jobId, {
      status: "failed",
      stage: "failed",
      complete: false,
      incomplete: true,
      lastError: sanitizeGiniText(err?.message || "Changed Preview failed.", secrets),
      finishedAt: new Date(),
    });
  } finally {
    worker = null;
    workerMerchantId = "";
  }
}

async function assertNoConcurrentPreview(merchantId) {
  if (worker && workerMerchantId === merchantId) {
    fail("A Changed Preview is already running for this Gini merchant.", 409, "preview_running");
  }
  const running = await GiniFullSyncPreviewJob.findOne({
    merchantId,
    status: { $in: ["preparing", "running"] },
  }).lean();
  if (running) fail("A Gini preview is already running for this merchant.", 409, "preview_running");
}

export async function getGiniChangedPreviewStatus() {
  const merchant = await currentMerchant().catch(() => null);
  if (!merchant?.merchantId) return publicJob(null, { merchantId: "" });
  if (!worker) await markStaleJobs(merchant.merchantId);
  const job = await latestChangedPreview(merchant.merchantId);
  if (!job) return publicJob(null, { merchantId: merchant.merchantId });
  const counts = await recount(String(job._id), merchant.merchantId);
  const snapshot = job.catalogSnapshotId
    ? await GiniRemoteCatalogSnapshot.findById(job.catalogSnapshotId).lean()
    : await GiniRemoteCatalogSnapshot.findOne({ previewJobId: String(job._id) }).lean();
  const overlay = {};
  if (snapshot && !job.catalogComplete) {
    overlay.catalogFailedPages = (job.catalogFailedPages || []).length ? job.catalogFailedPages : snapshot.failedPages || [];
    overlay.catalogFailedPage = job.catalogFailedPage || snapshot.failedPage || snapshot.failedPages?.[0] || 0;
    overlay.catalogHttpStatus = job.catalogHttpStatus || snapshot.httpStatus || 0;
    overlay.catalogErrorClassification = job.catalogErrorClassification || snapshot.errorClassification || "";
    overlay.catalogRetryCount = job.catalogRetryCount || snapshot.retryCount || 0;
    overlay.catalogRateLimitRemaining = job.catalogRateLimitRemaining || snapshot.rateLimitRemaining || "";
    overlay.catalogRetryAfter = job.catalogRetryAfter || snapshot.retryAfter || "";
    overlay.catalogNeedsFreshFetch = Boolean(job.catalogNeedsFreshFetch || snapshot.needsFreshFetch);
    overlay.catalogConsistencyReasons = (job.catalogConsistencyReasons || []).length
      ? job.catalogConsistencyReasons
      : snapshot.consistencyReasons || [];
    overlay.lastError = job.lastError || snapshot.lastError || "";
  }
  return publicJob(
    {
      ...job,
      ...counts,
      ...overlay,
      stale: Boolean(job.stale) || Boolean(counts.stale),
    },
    { merchantId: merchant.merchantId }
  );
}

export async function startGiniChangedPreview(administrator = {}) {
  const merchant = await currentMerchant();
  if (!merchant.connected) fail("Test the Gini connection before running a Changed Preview.", 409, "not_connected");
  await resolveGiniCredentials();
  await markStaleJobs(merchant.merchantId);
  await assertNoConcurrentPreview(merchant.merchantId);
  const job = await GiniFullSyncPreviewJob.create({
    merchantId: merchant.merchantId,
    strategy: "changed",
    status: "preparing",
    stage: "fetching_catalog",
    complete: false,
    incomplete: true,
    localComplete: false,
    remoteApproved: true,
    startedAt: new Date(),
    heartbeatAt: new Date(),
    lastActivityAt: new Date(),
    administratorId: administrator.id || "",
    administratorEmail: administrator.email || "",
  });
  workerMerchantId = merchant.merchantId;
  worker = runChangedPreview(job._id);
  return getGiniChangedPreviewStatus();
}

export async function pauseGiniChangedPreview() {
  const merchant = await currentMerchant();
  const job = await latestChangedPreview(merchant.merchantId);
  if (!job || !["preparing", "running"].includes(job.status)) return getGiniChangedPreviewStatus();
  await GiniFullSyncPreviewJob.updateOne({ _id: job._id }, { $set: { pauseRequested: true } });
  return getGiniChangedPreviewStatus();
}

export async function cancelGiniChangedPreview() {
  const merchant = await currentMerchant();
  const latest = await latestChangedPreview(merchant.merchantId);
  if (!latest || !["preparing", "running", "paused", "interrupted"].includes(latest.status)) {
    return getGiniChangedPreviewStatus();
  }
  const job = await GiniFullSyncPreviewJob.findById(latest._id);
  if (!job) return getGiniChangedPreviewStatus();
  job.cancelRequested = true;
  if (["paused", "interrupted"].includes(job.status)) {
    job.status = "cancelled";
    job.stage = "cancelled";
    job.complete = false;
    job.incomplete = true;
    job.finishedAt = new Date();
  }
  await job.save();
  return getGiniChangedPreviewStatus();
}

export async function resumeGiniChangedPreview() {
  const merchant = await currentMerchant();
  await markStaleJobs(merchant.merchantId);
  await assertNoConcurrentPreview(merchant.merchantId);
  const latest = await latestChangedPreview(merchant.merchantId);
  if (!latest || !["paused", "interrupted", "failed"].includes(latest.status) || latest.complete) {
    fail("There is no paused or interrupted Changed Preview to resume.", 409, "nothing_to_resume");
  }
  const job = await GiniFullSyncPreviewJob.findById(latest._id);
  if (!job) fail("There is no paused or interrupted Changed Preview to resume.", 409, "nothing_to_resume");
  job.status = "running";
  job.stage = job.catalogComplete ? (job.localComplete ? "verifying_exceptions" : "comparing_products") : "fetching_catalog";
  job.pauseRequested = false;
  job.cancelRequested = false;
  job.lastError = "";
  job.finishedAt = null;
  job.heartbeatAt = new Date();
  job.lastActivityAt = new Date();
  await job.save();
  workerMerchantId = merchant.merchantId;
  worker = runChangedPreview(job._id);
  return getGiniChangedPreviewStatus();
}

function resultFilter(job, query = {}) {
  const filter = { merchantId: job.merchantId, jobId: String(job._id) };
  const q = String(query.q || query.sku || query.name || "").trim();
  if (q) filter.searchText = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  if (query.productType) filter.productType = String(query.productType);
  if (query.proposedAction) filter.proposedAction = String(query.proposedAction);
  if (query.changeType) filter.changeType = String(query.changeType);
  if (query.blocker) filter.blockers = String(query.blocker);
  if (query.remoteVerificationState) filter.remoteVerificationState = String(query.remoteVerificationState);
  return filter;
}

function publicResult(row) {
  if (!row) return null;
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
    sourcePrice: row.sourcePrice,
    proposedPrice: row.proposedPrice,
    remotePrice: row.remotePrice,
    priceDifference: row.priceDifference,
    remoteStock: row.remoteStock,
    proposedStock: row.proposedStock,
    remoteGiniId: row.remoteGiniId,
    remoteVisibility: row.remoteVisibility,
    proposedVisibility: row.proposedVisibility,
    proposedAction: row.stale && String(row.proposedAction || "").startsWith("READY_") ? "REMOTE_VERIFICATION_REQUIRED" : row.proposedAction,
    changeType: row.changeType || "",
    baselineState: row.baselineState || "",
    outboundFingerprint: row.outboundFingerprint || "",
    snapshotFingerprint: row.snapshotFingerprint || "",
    primaryBlocker: row.stale ? row.primaryBlocker || "stale_preview" : row.primaryBlocker,
    blockers: row.stale ? [...new Set([...(row.blockers || []), "stale_preview"])] : row.blockers || [],
    remoteVerificationState: row.remoteVerificationState,
    verificationBasis: row.verificationBasis || "",
    provisional: Boolean(row.provisional),
    remoteComplete: Boolean(row.remoteComplete),
    localEligible: Boolean(row.localEligible),
    stale: Boolean(row.stale),
    evaluationFailed: Boolean(row.evaluationFailed),
    variantPreview: row.variantPreview,
    commissionPercentage: row.commissionPercentage,
    commissionRule: row.commissionRule,
    remoteCategoryId: row.remoteCategoryId || "",
    remoteSubcategoryId: row.remoteSubcategoryId || "",
    remoteCategoryCheck: row.remoteCategoryCheck || { state: "unavailable", mismatch: false },
  };
}

async function revalidateVisibleFreshness(job, rows, context = null) {
  if (!rows.length) return rows;
  const previewContext = context || (await loadPreviewContext(job.merchantId));
  const products = await Product.find({ _id: { $in: rows.map((row) => row.brownstoreProductId) } })
    .select(PRODUCT_SELECT)
    .lean();
  const byId = new Map(products.map((row) => [String(row._id), row]));
  const staleIds = [];
  for (const row of rows) {
    if (row.changeType === "missing_source") continue;
    const product = byId.get(row.brownstoreProductId);
    if (!product) {
      row.stale = true;
      staleIds.push(row._id);
      continue;
    }
    const next = currentFreshness(product, previewContext, row.freshness || {});
    if (next.stale) {
      row.stale = true;
      staleIds.push(row._id);
    }
  }
  if (staleIds.length) {
    await GiniFullSyncPreviewResult.updateMany({ _id: { $in: staleIds } }, { $set: { stale: true } });
    await GiniFullSyncPreviewJob.updateOne({ _id: job._id }, { $set: { stale: true } });
  }
  return rows;
}

export async function listGiniChangedPreviewResults(query = {}) {
  const merchant = await currentMerchant();
  const job = await latestChangedPreview(merchant.merchantId);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(query.limit) || 25));
  if (!job) return { products: [], pagination: { page, limit, total: 0, pages: 0 }, job: publicJob(null) };
  const filter = resultFilter(job, query);
  const [total, rows] = await Promise.all([
    GiniFullSyncPreviewResult.countDocuments(filter),
    GiniFullSyncPreviewResult.find(filter)
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
  ]);
  await revalidateVisibleFreshness(job, rows);
  return {
    products: rows.map(publicResult),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    job: publicJob(job),
    incomplete: !job.complete,
    stale: Boolean(job.stale) || rows.some((row) => row.stale),
  };
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export async function streamGiniChangedPreviewCsv(query = {}, writable) {
  const merchant = await currentMerchant();
  const job = await latestChangedPreview(merchant.merchantId);
  if (!job) fail("No Changed Preview results are available to export.", 404, "preview_missing");
  const filter = resultFilter(job, query);
  if (!job.complete || job.status !== "completed") {
    writable.write(`# incomplete changed preview job ${job._id} status=${job.status}\n`);
  }
  const header = [
    "brownstoreProductId",
    "sku",
    "name",
    "productType",
    "proposedAction",
    "changeType",
    "baselineState",
    "proposedPrice",
    "remotePrice",
    "proposedStock",
    "remoteStock",
    "blockers",
    "stale",
  ];
  writable.write(`${header.join(",")}\n`);
  const cursor = GiniFullSyncPreviewResult.find(filter).sort({ skuNormalized: 1 }).lean().cursor();
  for await (const row of cursor) {
    const published = publicResult(row);
    writable.write(
      `${[
        published.brownstoreProductId,
        published.sku,
        published.name,
        published.productType,
        published.proposedAction,
        published.changeType,
        published.baselineState,
        published.proposedPrice,
        published.remotePrice,
        published.proposedStock,
        published.remoteStock,
        (published.blockers || []).join("|"),
        published.stale ? "stale" : "fresh",
      ]
        .map(csvEscape)
        .join(",")}\n`
    );
  }
}

async function loadBatchLimit(merchantId) {
  const config = await GiniFullSyncConfig.findOne({ merchantId }).lean();
  return normalizeBatchLimit(config?.maxParentProducts, DEFAULT_BATCH_LIMIT);
}

async function latestChangedSyncJobForPreview(merchantId, previewJobId) {
  if (!merchantId || !previewJobId) return null;
  return GiniFullSyncJob.findOne({
    merchantId,
    source: "changed",
    previewJobId: String(previewJobId),
  })
    .sort({ createdAt: -1 })
    .lean();
}

async function currentPreviewCampaignScope(merchantId) {
  const preview = await latestChangedPreview(merchantId);
  return {
    preview,
    previewJobId: preview ? String(preview._id) : "",
  };
}

async function completedChangedPreview(merchantId) {
  const job = await latestChangedPreview(merchantId);
  if (!job) fail("Run a completed Changed Preview before starting Changed Sync.", 409, "preview_missing");
  if (job.stale === true) fail("This Changed Preview is stale. Run a fresh Changed Preview before execution.", 409, "stale_preview");
  if (!(job.status === "completed" || job.complete === true)) {
    fail("The Changed Preview is incomplete. Incomplete results cannot start Changed Sync.", 409, "preview_incomplete");
  }
  const context = await loadPreviewContext(merchantId, { liveDuplicateGroups: true });
  assertPreviewStampsCurrent(job, context);
  return job;
}

async function verifiedChangedProductIds(merchantId, previewJobId) {
  const jobs = await GiniFullSyncJob.find({
    merchantId,
    source: "changed",
    previewJobId: String(previewJobId),
    status: { $in: ["completed", "completed_with_issues"] },
  })
    .select("_id")
    .lean();
  if (!jobs.length) return [];
  const items = await GiniFullSyncItem.find({
    merchantId,
    jobId: { $in: jobs.map((job) => String(job._id)) },
    status: { $in: ["verified_success", "skipped"] },
  })
    .select("brownstoreProductId")
    .lean();
  return [...new Set(items.map((row) => String(row.brownstoreProductId)))];
}

function remainingEligibleFilter(merchantId, previewJobId, verifiedIds = []) {
  const filter = {
    merchantId,
    jobId: String(previewJobId),
    proposedAction: { $in: CHANGED_ELIGIBLE_ACTIONS },
    remoteComplete: true,
    stale: { $ne: true },
    evaluationFailed: { $ne: true },
  };
  if (verifiedIds.length) filter.brownstoreProductId = { $nin: verifiedIds };
  return filter;
}

async function markChangedCandidate(row, patch) {
  await GiniFullSyncPreviewResult.updateOne(
    { _id: row._id },
    {
      $set: {
        ...patch,
        remoteComplete: true,
      },
    }
  );
}

async function revalidateChangedCandidate(row, { merchantId, previewJobId, context, credentials, snapshot }) {
  const product = await Product.findById(row.brownstoreProductId).select(PRODUCT_SELECT).lean();
  if (!product) {
    await markChangedCandidate(row, {
      stale: true,
      proposedAction: "BLOCKED",
      primaryBlocker: "missing_source_product",
      blockers: [...new Set([...(row.blockers || []), "missing_source_product"])],
      localEligible: false,
    });
    return null;
  }
  const local = evaluateLocalReadiness(product, context);
  const fingerprint = outboundFingerprint(local, context);
  const classification = classifyLocalChange({
    result: local,
    snapshot: snapshot || null,
    fingerprint,
    identity: local.identity,
    audit: local.audit,
  });
  if (classification.locallyUnchanged) {
    await markChangedCandidate(row, {
      proposedAction: LOCALLY_UNCHANGED,
      changeType: "locally_unchanged",
      outboundFingerprint: classification.outboundFingerprint,
      snapshotFingerprint: classification.snapshotFingerprint,
      baselineState: classification.baselineState,
      stale: false,
    });
    return null;
  }
  if (classification.block) {
    await markChangedCandidate(row, {
      proposedAction: "BLOCKED",
      primaryBlocker: classification.blocker,
      blockers: [...new Set([...(local.blockers || []), classification.blocker])],
      changeType: classification.changeType,
      localEligible: false,
      stale: false,
    });
    return null;
  }
  const freshness = currentFreshness(product, context, row.freshness || {});
  if (
    freshness.stale ||
    Number(local.proposedPrice) !== Number(row.proposedPrice) ||
    Number(local.proposedStock) !== Number(row.proposedStock)
  ) {
    await markChangedCandidate(row, {
      stale: true,
      primaryBlocker: row.primaryBlocker || "stale_preview",
      blockers: [...new Set([...(row.blockers || []), "stale_preview"])],
    });
    return null;
  }
  const remote = await requestWithRetry(
    () => verifyRemoteIdentity({ result: { ...row, ...local, outboundFingerprint: fingerprint }, credentials, context }),
    previewJobId
  );
  if (remote.lookupFailed) {
    fail("Live Gini identity could not be revalidated. Retry the batch preparation.", 409, "failed_remote_lookup");
  }
  const merged = { ...row, ...local, ...remote, stale: false, remoteComplete: true };
  if (String(merged.proposedAction) !== String(row.proposedAction) || !isChangedEligibleRow(merged)) {
    await markChangedCandidate(row, {
      ...remote,
      proposedAction: remote.proposedAction || "BLOCKED",
      primaryBlocker: remote.primaryBlocker || remote.proposedAction || "stale_preview",
      stale: true,
      localEligible: false,
    });
    return null;
  }
  if (row.remoteGiniId && remote.remoteGiniId && String(row.remoteGiniId) !== String(remote.remoteGiniId)) {
    await markChangedCandidate(row, {
      stale: true,
      primaryBlocker: "remote_identity_changed",
      blockers: [...new Set([...(row.blockers || []), "remote_identity_changed"])],
    });
    return null;
  }
  await markChangedCandidate(row, {
    ...remote,
    proposedPrice: local.proposedPrice,
    proposedStock: local.proposedStock,
    outboundFingerprint: fingerprint,
    stale: false,
    freshness: freshness.freshness,
  });
  return { ...merged, merchantId, jobId: String(previewJobId) };
}

async function selectRevalidatedChangedBatch(merchant, previewJob, batchLimit) {
  const verifiedIds = await verifiedChangedProductIds(merchant.merchantId, previewJob._id);
  const context = await loadPreviewContext(merchant.merchantId, { liveDuplicateGroups: true });
  const credentials = await resolveGiniCredentials();
  const selected = [];
  const attempted = new Set(verifiedIds);
  while (selected.length < batchLimit) {
    const candidates = await GiniFullSyncPreviewResult.find(
      remainingEligibleFilter(merchant.merchantId, previewJob._id, [...attempted])
    )
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .limit(batchLimit)
      .lean();
    if (!candidates.length) break;
    const snapshots = await loadSnapshotMap(
      merchant.merchantId,
      candidates.map((row) => String(row.brownstoreProductId))
    );
    for (const row of candidates) {
      attempted.add(String(row.brownstoreProductId));
      const checked = await revalidateChangedCandidate(row, {
        merchantId: merchant.merchantId,
        previewJobId: String(previewJob._id),
        context,
        credentials,
        snapshot: snapshots.get(String(row.brownstoreProductId)) || null,
      });
      if (checked) selected.push(checked);
      if (selected.length >= batchLimit) break;
    }
  }
  const remainingEligible = await GiniFullSyncPreviewResult.countDocuments(
    remainingEligibleFilter(merchant.merchantId, previewJob._id, verifiedIds)
  );
  return { selected, verifiedIds, remainingEligible, context };
}

async function changedSyncSummary(job, previewJobId, merchantId) {
  if (!job || !previewJobId) return null;
  const jobFilter = { merchantId, jobId: String(previewJobId) };
  const eligibleFilter = {
    ...jobFilter,
    proposedAction: { $in: CHANGED_ELIGIBLE_ACTIONS },
    remoteComplete: true,
    stale: { $ne: true },
    evaluationFailed: { $ne: true },
  };
  const verifiedIds = await verifiedChangedProductIds(merchantId, previewJobId);
  const remainingFilter = remainingEligibleFilter(merchantId, previewJobId, verifiedIds);
  const [readyCount, remainingEligible, blockedProducts, resultCount, completedBatches] = await Promise.all([
    GiniFullSyncPreviewResult.countDocuments(eligibleFilter),
    GiniFullSyncPreviewResult.countDocuments(remainingFilter),
    GiniFullSyncPreviewResult.countDocuments({ ...jobFilter, proposedAction: "BLOCKED" }),
    GiniFullSyncPreviewResult.countDocuments(jobFilter),
    GiniFullSyncJob.countDocuments({
      merchantId,
      source: "changed",
      previewJobId: String(previewJobId),
      status: { $in: ["completed", "completed_with_issues"] },
    }),
  ]);
  const selectedCount = Number(job.selectedCount || 0);
  return {
    productsToCreate: job.createCount || 0,
    productsToUpdate: job.updateCount || 0,
    variantParents: (job.variantParentCount || 0) + (job.variantParentUpdateCount || 0),
    changedChildVariants: job.variantChildCount || 0,
    zeroStockProducts: (job.warnings || []).includes("zero_stock_products") ? undefined : 0,
    productsWithoutPricingRules: job.zeroCommissionCount || 0,
    blockedProducts,
    excludedProducts: Math.max(0, resultCount - selectedCount),
    deferredByBatchLimit: Math.max(0, remainingEligible - selectedCount),
    remainingEligible,
    verifiedCount: verifiedIds.length,
    completedBatches,
    batchLimit: job.batchLimit || DEFAULT_BATCH_LIMIT,
    selectedCount,
    eligibleChangedCount: readyCount,
  };
}

export async function getGiniChangedSyncStatus() {
  const preview = await getGiniChangedPreviewStatus();
  const merchant = await currentMerchant().catch(() => null);
  const job =
    merchant?.merchantId && preview?.id
      ? await latestChangedSyncJobForPreview(merchant.merchantId, preview.id)
      : null;
  const execution = job ? await getGiniFullSyncStatus(String(job._id)) : { status: "idle" };
  const preflight = merchant?.merchantId ? await getGiniFullSyncPreflight().catch(() => null) : null;
  const items = job
    ? await listGiniFullSyncItems({ jobId: String(job._id), page: 1, limit: 25 })
    : { items: [], pagination: { page: 1, limit: 25, total: 0, pages: 0 } };
  let pendingConfirmation = null;
  if (job?.status === "awaiting_confirmation" && !job.confirmationConsumedAt) {
    const confirmation = await GiniFullSyncConfirmation.findOne({ jobId: String(job._id), consumedAt: null })
      .sort({ createdAt: -1 })
      .lean();
    pendingConfirmation = {
      active: Boolean(confirmation && confirmation.expiresAt && new Date(confirmation.expiresAt).getTime() > Date.now()),
      expiresAt: confirmation?.expiresAt || null,
      jobId: String(job._id),
    };
  }
  const summary = job && merchant?.merchantId ? await changedSyncSummary(job, preview.id, merchant.merchantId) : null;
  if (summary && job) {
    const zeroStock = (items.items || []).filter((row) => Number(row.approvedStock) === 0).length;
    summary.zeroStockProducts = zeroStock;
  }
  let batchProgress = null;
  if (preview?.id && merchant?.merchantId && preview.status === "completed" && preview.complete === true && preview.stale !== true) {
    const verifiedIds = await verifiedChangedProductIds(merchant.merchantId, preview.id);
    const remainingEligible = await GiniFullSyncPreviewResult.countDocuments(
      remainingEligibleFilter(merchant.merchantId, preview.id, verifiedIds)
    );
    const completedBatches = await GiniFullSyncJob.countDocuments({
      merchantId: merchant.merchantId,
      source: "changed",
      previewJobId: String(preview.id),
      status: { $in: ["completed", "completed_with_issues"] },
    });
    batchProgress = {
      remainingEligible,
      verifiedCount: verifiedIds.length,
      completedBatches,
      nextBatchSize: Math.min(preflight?.batchLimit || DEFAULT_BATCH_LIMIT, remainingEligible),
      canStartNextBatch: false,
    };
  } else if (summary) {
    batchProgress = {
      remainingEligible: summary.remainingEligible || 0,
      verifiedCount: summary.verifiedCount || 0,
      completedBatches: summary.completedBatches || 0,
      nextBatchSize: Math.min(preflight?.batchLimit || DEFAULT_BATCH_LIMIT, summary.remainingEligible || 0),
      canStartNextBatch: false,
    };
  }
  if (batchProgress) {
    const active = ["awaiting_confirmation", "queued", "running", "paused", "cancel_requested", "interrupted"].includes(job?.status);
    const previewReady = preview.status === "completed" && preview.complete === true && preview.stale !== true;
    batchProgress.canStartNextBatch =
      previewReady && batchProgress.completedBatches > 0 && batchProgress.remainingEligible > 0 && !active;
  }
  return {
    preview,
    job: job ? execution : { status: "idle" },
    items: items.items || [],
    itemPagination: items.pagination || { page: 1, pages: 0 },
    pendingConfirmation,
    summary,
    batchProgress,
    preflight,
    batchLimit: preflight?.batchLimit || DEFAULT_BATCH_LIMIT,
    concurrency: 1,
  };
}

export async function restoreGiniChangedSync(administrator = {}) {
  const merchant = await currentMerchant();
  const { previewJobId } = await currentPreviewCampaignScope(merchant.merchantId);
  const job = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    source: "changed",
    previewJobId,
    status: "awaiting_confirmation",
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!job) fail("No Changed Sync confirmation is waiting.", 409, "not_awaiting_confirmation");
  const restored = await restoreGiniFullSyncConfirmation(String(job._id), administrator);
  const summary = await changedSyncSummary(job, previewJobId, merchant.merchantId);
  if (summary) {
    summary.zeroStockProducts = (job.manifest || []).filter((row) => Number(row.approvedStock) === 0).length;
  }
  return {
    ...restored,
    job: { ...restored.job, source: "changed", selectionMode: "changed" },
    summary,
  };
}

export async function listGiniChangedSyncItems(query = {}) {
  const merchant = await currentMerchant();
  const { previewJobId } = await currentPreviewCampaignScope(merchant.merchantId);
  const job = query.jobId
    ? await GiniFullSyncJob.findOne({
        _id: query.jobId,
        merchantId: merchant.merchantId,
        source: "changed",
        previewJobId,
      }).lean()
    : await latestChangedSyncJobForPreview(merchant.merchantId, previewJobId);
  if (!job) return { items: [], pagination: { page: 1, limit: 25, total: 0, pages: 0 } };
  return listGiniFullSyncItems({ ...query, jobId: String(job._id) });
}

export async function prepareGiniChangedSync(administrator = {}) {
  const merchant = await currentMerchant();
  const active = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    source: "changed",
    status: { $in: ["awaiting_confirmation", "queued", "running", "paused", "cancel_requested", "interrupted"] },
  }).lean();
  if (active) fail("A Changed Sync job is already active for this merchant.", 409, "sync_running");
  const { GiniChangedSyncCampaign } = await import("../models/GiniChangedSyncCampaign.js");
  const openCampaign = await GiniChangedSyncCampaign.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ["preparing", "prepared", "confirmed", "queued", "running", "pausing", "paused", "interrupted", "reconciliation_required"] },
  }).lean();
  if (openCampaign) fail("A bulk Changed Sync campaign is already open for this merchant.", 409, "campaign_exists");
  const previewJob = await completedChangedPreview(merchant.merchantId);
  const batchLimit = await loadBatchLimit(merchant.merchantId);
  const jobFilter = { merchantId: merchant.merchantId, jobId: String(previewJob._id) };
  const { selected: selectedRows, verifiedIds, remainingEligible } = await selectRevalidatedChangedBatch(
    merchant,
    previewJob,
    batchLimit
  );
  if (!selectedRows.length) fail("The current Changed Preview has no eligible changed products.", 409, "no_eligible_products");
  const [blockedProducts, resultCount, completedBatches] = await Promise.all([
    GiniFullSyncPreviewResult.countDocuments({ ...jobFilter, proposedAction: "BLOCKED" }),
    GiniFullSyncPreviewResult.countDocuments(jobFilter),
    GiniFullSyncJob.countDocuments({
      merchantId: merchant.merchantId,
      source: "changed",
      previewJobId: String(previewJob._id),
      status: { $in: ["completed", "completed_with_issues"] },
    }),
  ]);
  const prepared = await prepareGiniFullSync(
    {
      previewJobId: String(previewJob._id),
      selectionMode: "selected",
      productIds: selectedRows.map((row) => row.brownstoreProductId),
    },
    administrator
  );
  await GiniFullSyncJob.updateOne({ _id: prepared.job.id }, { $set: { source: "changed", selectionMode: "changed" } });
  const deferred = Math.max(0, remainingEligible - selectedRows.length);
  return {
    ...prepared,
    job: { ...prepared.job, source: "changed", selectionMode: "changed" },
    summary: {
      productsToCreate: selectedRows.filter((row) => String(row.proposedAction).startsWith("READY_TO_CREATE")).length,
      productsToUpdate: selectedRows.filter((row) => String(row.proposedAction).startsWith("READY_TO_UPDATE")).length,
      variantParents: selectedRows.filter((row) => row.productType !== "simple").length,
      changedChildVariants: selectedRows.reduce((sum, row) => sum + Number(row.variantPreview?.variantCount || 0), 0),
      zeroStockProducts: selectedRows.filter((row) => Number(row.proposedStock) === 0).length,
      productsWithoutPricingRules: selectedRows.filter((row) => !row.commissionRule).length,
      blockedProducts,
      excludedProducts: Math.max(0, resultCount - selectedRows.length),
      deferredByBatchLimit: deferred,
      remainingEligible: deferred,
      verifiedCount: verifiedIds.length,
      completedBatches,
      batchLimit,
      selectedCount: selectedRows.length,
      eligibleChangedCount: remainingEligible,
    },
  };
}

export async function prepareNextGiniChangedSync(administrator = {}) {
  const merchant = await currentMerchant();
  const previewJob = await completedChangedPreview(merchant.merchantId);
  const completed = await GiniFullSyncJob.findOne({
    merchantId: merchant.merchantId,
    source: "changed",
    previewJobId: String(previewJob._id),
    status: { $in: ["completed", "completed_with_issues"] },
  }).lean();
  if (!completed) fail("Complete the current Changed Sync batch before starting the next batch.", 409, "next_batch_unavailable");
  if (String(completed.previewJobId) !== String(previewJob._id)) {
    fail("Start Next Batch cannot continue a previous or stale Changed Preview.", 409, "stale_preview");
  }
  return prepareGiniChangedSync(administrator);
}

export async function confirmGiniChangedSync(input = {}, administrator = {}) {
  assertLegacyGiniBulkWriteAllowed();
  const merchant = await currentMerchant();
  const job = await GiniFullSyncJob.findOne({ _id: input.jobId, merchantId: merchant.merchantId }).lean();
  if (!job) fail("Changed Sync job was not found.", 404, "missing_job");
  if (job.source !== "changed") fail("This confirmation does not belong to Changed Sync.", 409, "wrong_source");
  const previewJob = await completedChangedPreview(merchant.merchantId);
  if (String(job.previewJobId) !== String(previewJob._id)) {
    fail("This confirmation belongs to a previous Changed Preview.", 409, "stale_preview");
  }
  return confirmGiniFullSync(input, administrator);
}

export async function pauseGiniChangedSync() {
  const merchant = await currentMerchant();
  const { previewJobId } = await currentPreviewCampaignScope(merchant.merchantId);
  return pauseGiniFullSync({ source: "changed", previewJobId });
}

export async function resumeGiniChangedSync(administrator = {}) {
  const merchant = await currentMerchant();
  const { previewJobId } = await currentPreviewCampaignScope(merchant.merchantId);
  return resumeGiniFullSync(administrator, { source: "changed", previewJobId });
}

export async function cancelGiniChangedSync() {
  const merchant = await currentMerchant();
  const { previewJobId } = await currentPreviewCampaignScope(merchant.merchantId);
  return cancelGiniFullSync({ source: "changed", previewJobId });
}
