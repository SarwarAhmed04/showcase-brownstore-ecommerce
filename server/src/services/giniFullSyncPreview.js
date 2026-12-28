import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniFullSyncPreviewJob } from "../models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "../models/GiniFullSyncPreviewResult.js";
import { GiniClientError } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import {
  PRODUCT_SELECT,
  currentFreshness,
  evaluateLocalReadiness,
  loadPreviewContext,
  normalizeScope,
  productMatchesScope,
  verifyRemoteIdentity,
} from "./giniFullSyncReadiness.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { waitForGiniRetry } from "../utils/giniRetry.js";
import { vendorFromProduct } from "../utils/giniSkuMatch.js";

const LOCAL_BATCH = 40;
const RESULT_BATCH = 20;
const REMOTE_CONCURRENCY = 2;
const REMOTE_PAGE = 20;
const MAX_RETRIES = 4;
const STALE_HEARTBEAT_MS = 120000;
const PAGE_LIMIT_MAX = 50;

let worker = null;
let workerMerchantId = "";
let sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function setGiniFullSyncPreviewSleep(fn) {
  sleepImpl = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function waitForGiniFullSyncPreviewWorker() {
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
  if (!merchantId) fail("Test the Gini connection before generating a Full Sync Preview.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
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

function estimatedRemainingMs(job) {
  const processed = Number(job?.processedCount) || 0;
  const total = Number(job?.totalCount) || 0;
  const elapsed = elapsedMs(job);
  if (!["preparing", "running"].includes(job?.status) || processed < 5 || elapsed < 1000 || !total) return null;
  const rate = processed / (elapsed / 1000);
  if (!rate) return null;
  return Math.round(((total - processed) / rate) * 1000);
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
  return "";
}

async function recount(jobId, merchantId) {
  const match = { merchantId, jobId: String(jobId) };
  const [processed, failedEvaluations, actionRows, blockerRows, staleCount] = await Promise.all([
    GiniFullSyncPreviewResult.countDocuments({ ...match, localComplete: true }),
    GiniFullSyncPreviewResult.countDocuments({ ...match, evaluationFailed: true }),
    GiniFullSyncPreviewResult.aggregate([{ $match: match }, { $group: { _id: "$proposedAction", count: { $sum: 1 } } }]),
    GiniFullSyncPreviewResult.aggregate([
      { $match: match },
      { $unwind: "$blockers" },
      { $group: { _id: "$blockers", count: { $sum: 1 } } },
    ]),
    GiniFullSyncPreviewResult.countDocuments({ ...match, stale: true }),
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
  return { processedCount: processed, failedEvaluations, actionCounts, blockerCounts, stale: staleCount > 0 };
}

function publicJob(job, extras = {}) {
  if (!job) {
    return {
      status: "idle",
      stage: "idle",
      complete: false,
      incomplete: true,
      ...extras,
    };
  }
  const processed = Number(job.processedCount) || 0;
  const total = Number(job.totalCount) || 0;
  return {
    id: String(job._id),
    merchantId: job.merchantId,
    strategy: job.strategy || "full",
    status: job.status,
    stage: job.stage,
    scope: job.scope,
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
    percentage: total ? Math.min(100, Math.round((processed / total) * 1000) / 10) : 0,
    elapsedMs: elapsedMs(job),
    estimatedRemainingMs: estimatedRemainingMs(job),
    lastActivityAt: job.lastActivityAt,
    heartbeatAt: job.heartbeatAt,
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

function fullPreviewJobFilter(merchantId, extra = {}) {
  return { merchantId, strategy: { $ne: "changed" }, ...extra };
}

async function latestJob(merchantId) {
  return GiniFullSyncPreviewJob.findOne(fullPreviewJobFilter(merchantId)).sort({ createdAt: -1 }).lean();
}

async function touchJob(jobId, patch = {}) {
  const now = new Date();
  await GiniFullSyncPreviewJob.updateOne({ _id: jobId }, { $set: { heartbeatAt: now, lastActivityAt: now, ...patch } });
}

async function markStaleJobs(merchantId) {
  const cutoff = new Date(Date.now() - STALE_HEARTBEAT_MS);
  await GiniFullSyncPreviewJob.updateMany(
    {
      merchantId,
      status: { $in: ["preparing", "running"] },
      $or: [{ heartbeatAt: { $lt: cutoff } }, { heartbeatAt: null, updatedAt: { $lt: cutoff } }],
    },
    {
      $set: {
        status: "interrupted",
        stage: "interrupted",
        complete: false,
        incomplete: true,
        lastError: "Preview heartbeat went stale before completion.",
      },
    }
  );
}

export async function markInterruptedGiniFullSyncPreviews() {
  await GiniFullSyncPreviewJob.updateMany(
    { status: { $in: ["preparing", "running"] } },
    {
      $set: {
        status: "interrupted",
        stage: "interrupted",
        complete: false,
        incomplete: true,
        lastError: "Preview interrupted before completion.",
      },
    }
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
      const retryable =
        err?.code === "rate_limited" ||
        err?.code === "timeout" ||
        err?.code === "network_error" ||
        err?.code === "server_error";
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

async function collectScopeProducts(scope) {
  const filter = {};
  if (scope.vendorIds.length) filter["createdBy._id"] = { $in: scope.vendorIds };
  if (scope.categoryIds.length) filter["category._id"] = { $in: scope.categoryIds };
  if (scope.subcategoryIds.length) filter["subCategory._id"] = { $in: scope.subcategoryIds };
  if (scope.collectionIds.length) filter["collectionName._id"] = { $in: scope.collectionIds };
  const ids = [];
  const cursor = Product.find(filter).select("_id variants overrides createdBy category subCategory collectionName").lean().cursor();
  for await (const product of cursor) {
    if (productMatchesScope(product, scope)) ids.push(String(product._id));
  }
  return ids;
}

async function runLocalEvaluation(job, context) {
  const jobId = String(job._id);
  const merchantId = job.merchantId;
  await touchJob(jobId, { status: "running", stage: "local_evaluation" });
  const ids = await collectScopeProducts(job.scope || normalizeScope());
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
        if (!product) throw new Error("Product was not found during preview.");
        const evaluated = evaluateLocalReadiness(product, context);
        const { identity, audit, pricing, ...stored } = evaluated;
        writes.push({
          merchantId,
          jobId,
          ...stored,
          remoteComplete: evaluated.localEligible ? false : true,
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
          localComplete: true,
          remoteComplete: true,
          remoteVerificationState: "remote_verification_pending",
        });
      }
      if (writes.length >= RESULT_BATCH) {
        await persistResults(writes.splice(0, writes.length));
      }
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
    });
    await sleep(0);
  }

  const remoteEligibleCount = await GiniFullSyncPreviewResult.countDocuments({
    merchantId,
    jobId,
    localEligible: true,
    evaluationFailed: { $ne: true },
  });
  await touchJob(jobId, {
    stage: "local_readiness_completed",
    remoteEligibleCount,
  });
  return { stopped: "" };
}

async function runRemoteVerification(job, context, credentials, productIds = []) {
  const jobId = String(job._id);
  const merchantId = job.merchantId;
  await touchJob(jobId, { stage: "remote_verification_running", status: "running", remoteApproved: true });

  await GiniFullSyncPreviewResult.updateMany(
    { merchantId, jobId, localEligible: { $ne: true }, remoteComplete: { $ne: true } },
    {
      $set: {
        remoteComplete: true,
        remoteVerificationState: "remote_verification_pending",
      },
    }
  );

  const remoteFilter = {
    merchantId,
    jobId,
    localEligible: true,
    remoteComplete: { $ne: true },
    evaluationFailed: { $ne: true },
  };
  if (productIds.length) remoteFilter.brownstoreProductId = { $in: productIds };
  while (true) {
    const gate = await controlState(jobId);
    if (gate?.cancelRequested || gate?.pauseRequested) break;
    const pending = await GiniFullSyncPreviewResult.find(remoteFilter)
      .sort({ brownstoreProductId: 1 })
      .limit(REMOTE_PAGE)
      .lean();
    if (!pending.length) break;

    await mapPool(pending, REMOTE_CONCURRENCY, async (row) => {
    const current = await controlState(jobId);
    if (current?.cancelRequested || current?.pauseRequested) return;
    try {
      const verified = await requestWithRetry(
        () => verifyRemoteIdentity({ result: row, credentials, context }),
        jobId
      );
      const freshness = {
        ...(row.freshness || {}),
        remoteVerificationTimestamp: verified.remoteVerifiedAt || new Date(),
      };
      await GiniFullSyncPreviewResult.updateOne(
        { _id: row._id },
        {
          $set: {
            ...verified,
            freshness,
            remoteComplete: true,
          },
        }
      );
    } catch (err) {
      await GiniFullSyncPreviewResult.updateOne(
        { _id: row._id },
        {
          $set: {
            remoteVerificationState: "remote_lookup_failed",
            proposedAction:
              row.proposedAction === "UNSUPPORTED_OPERATION" ? "UNSUPPORTED_OPERATION" : "REMOTE_VERIFICATION_REQUIRED",
            blockers: [...new Set([...(row.blockers || []), "failed_remote_lookup"])],
            primaryBlocker: row.primaryBlocker || "failed_remote_lookup",
            remoteComplete: true,
            evaluationError: sanitizeGiniText(err?.message || "Remote lookup failed."),
          },
        }
      );
      await GiniFullSyncPreviewJob.updateOne({ _id: jobId }, { $inc: { failedRequests: 1 } });
    }
    const counts = await recount(jobId, merchantId);
    const remoteProcessedCount = await GiniFullSyncPreviewResult.countDocuments({
      merchantId,
      jobId,
      localEligible: true,
      remoteComplete: true,
    });
    await touchJob(jobId, {
      lastRemoteProductId: row.brownstoreProductId,
      remoteProcessedCount,
      processedCount: counts.processedCount,
      actionCounts: counts.actionCounts,
      blockerCounts: counts.blockerCounts,
      failedEvaluations: counts.failedEvaluations,
    });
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
  const total = (await GiniFullSyncPreviewJob.findById(jobId).lean())?.totalCount || 0;
  const actionSum = Object.values(counts.actionCounts).reduce((sum, value) => sum + Number(value || 0), 0);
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
    lastError:
      complete && actionSum !== counts.processedCount
        ? "Primary action counts did not reconcile with processed products."
        : "",
  });
}

async function runLocalPreview(jobId) {
  try {
    const job = await GiniFullSyncPreviewJob.findById(jobId);
    if (!job) return;
    await touchJob(jobId, { status: "preparing", stage: "preparing", lastError: "" });
    const context = await loadPreviewContext(job.merchantId, { liveDuplicateGroups: true });
    await touchJob(jobId, {
      mappingRevisionStamp: context.mappingRevisionStamp,
      commissionRevisionStamp: context.commissionRevisionStamp,
    });
    const local = await runLocalEvaluation(job, context);
    if (local.stopped) return;
    await finishPreview(jobId, job.merchantId, "local_completed", "local_readiness_completed", false);
  } catch (err) {
    await touchJob(jobId, {
      status: "failed",
      stage: "failed",
      complete: false,
      incomplete: true,
      lastError: sanitizeGiniText(err?.message || "Full Sync Preview failed."),
      finishedAt: new Date(),
    });
  } finally {
    worker = null;
    workerMerchantId = "";
  }
}

async function runRemotePreview(jobId, productIds = []) {
  let secrets = [];
  try {
    const job = await GiniFullSyncPreviewJob.findById(jobId);
    if (!job) return;
    const credentials = await resolveGiniCredentials();
    secrets = [credentials.clientId, credentials.clientSecret];
    const context = await loadPreviewContext(job.merchantId, { liveDuplicateGroups: true });
    await touchJob(jobId, { stage: "remote_verification_pending", status: "running", remoteApproved: true });
    const remote = await runRemoteVerification(await GiniFullSyncPreviewJob.findById(jobId).lean(), context, credentials, productIds);
    if (remote.stopped) return;
    await touchJob(jobId, { stage: "finalizing" });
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
      lastError: sanitizeGiniText(err?.message || "Full Sync Preview failed.", secrets),
      finishedAt: new Date(),
    });
  } finally {
    worker = null;
    workerMerchantId = "";
  }
}

async function assertNoConcurrentWorker(merchantId) {
  if (worker && workerMerchantId === merchantId) {
    fail("A Full Sync Preview is already running for this Gini merchant.", 409, "preview_running");
  }
  const running = await GiniFullSyncPreviewJob.findOne({
    merchantId,
    status: { $in: ["preparing", "running"] },
  }).lean();
  if (running && worker) {
    fail("A Full Sync Preview is already running for this Gini merchant.", 409, "preview_running");
  }
}

export async function getGiniFullSyncPreviewStatus() {
  const merchant = await currentMerchant().catch(() => null);
  if (!merchant?.merchantId) return publicJob(null, { merchantId: "" });
  if (!worker) await markStaleJobs(merchant.merchantId);
  const job = await latestJob(merchant.merchantId);
  if (!job) return publicJob(null, { merchantId: merchant.merchantId });
  const counts = await recount(String(job._id), merchant.merchantId);
  return publicJob(
    { ...job, ...counts, stale: Boolean(job.stale) || Boolean(counts.stale) },
    { merchantId: merchant.merchantId }
  );
}

export async function startGiniFullSyncPreview(scopeInput = {}, administrator = {}) {
  const merchant = await currentMerchant();
  await markStaleJobs(merchant.merchantId);
  await assertNoConcurrentWorker(merchant.merchantId);
  const running = await GiniFullSyncPreviewJob.findOne({
    merchantId: merchant.merchantId,
    status: { $in: ["preparing", "running"] },
  }).lean();
  if (running) fail("A Full Sync Preview is already running for this Gini merchant.", 409, "preview_running");

  const scope = normalizeScope(scopeInput);
  const job = await GiniFullSyncPreviewJob.create({
    merchantId: merchant.merchantId,
    strategy: "full",
    status: "preparing",
    stage: "preparing",
    scope,
    complete: false,
    incomplete: true,
    localComplete: false,
    remoteApproved: false,
    startedAt: new Date(),
    heartbeatAt: new Date(),
    lastActivityAt: new Date(),
    administratorId: administrator.id || "",
    administratorEmail: administrator.email || "",
  });
  workerMerchantId = merchant.merchantId;
  worker = runLocalPreview(job._id);
  return getGiniFullSyncPreviewStatus();
}

export async function startGiniRemoteVerification(input = {}) {
  if (input.confirm !== true) {
    fail("Remote verification requires explicit administrator confirmation.", 409, "confirmation_required");
  }
  const merchant = await currentMerchant();
  if (!merchant.connected) fail("Test the Gini connection before remote verification.", 409, "not_connected");
  await resolveGiniCredentials();
  await markStaleJobs(merchant.merchantId);
  await assertNoConcurrentWorker(merchant.merchantId);
  const latest = await latestJob(merchant.merchantId);
  if (!latest || !latest.localComplete || !["local_completed", "paused", "interrupted", "failed"].includes(latest.status)) {
    fail("Generate a local preview before starting remote verification.", 409, "local_preview_required");
  }
  const job = await GiniFullSyncPreviewJob.findById(latest._id);
  if (!job) fail("Generate a local preview before starting remote verification.", 409, "local_preview_required");
  const productIds = [...new Set((input.productIds || []).map((item) => String(item || "").trim()).filter(Boolean))];
  job.status = "running";
  job.stage = "remote_verification_pending";
  job.remoteApproved = true;
  job.pauseRequested = false;
  job.cancelRequested = false;
  job.complete = false;
  job.incomplete = true;
  job.lastError = "";
  job.finishedAt = null;
  job.heartbeatAt = new Date();
  job.lastActivityAt = new Date();
  await job.save();
  workerMerchantId = merchant.merchantId;
  worker = runRemotePreview(job._id, productIds);
  return getGiniFullSyncPreviewStatus();
}

export async function pauseGiniFullSyncPreview() {
  const merchant = await currentMerchant();
  const job = await GiniFullSyncPreviewJob.findOne(
    fullPreviewJobFilter(merchant.merchantId, { status: { $in: ["preparing", "running"] } })
  );
  if (!job) return getGiniFullSyncPreviewStatus();
  job.pauseRequested = true;
  await job.save();
  return getGiniFullSyncPreviewStatus();
}

export async function cancelGiniFullSyncPreview() {
  const merchant = await currentMerchant();
  const job = await GiniFullSyncPreviewJob.findOne(
    fullPreviewJobFilter(merchant.merchantId, { status: { $in: ["preparing", "running", "paused", "interrupted"] } })
  ).sort({ createdAt: -1 });
  if (!job) return getGiniFullSyncPreviewStatus();
  job.cancelRequested = true;
  if (["paused", "interrupted"].includes(job.status)) {
    job.status = "cancelled";
    job.stage = "cancelled";
    job.complete = false;
    job.incomplete = true;
    job.finishedAt = new Date();
  }
  await job.save();
  return getGiniFullSyncPreviewStatus();
}

export async function resumeGiniFullSyncPreview() {
  const merchant = await currentMerchant();
  await markStaleJobs(merchant.merchantId);
  await assertNoConcurrentWorker(merchant.merchantId);
  const job = await GiniFullSyncPreviewJob.findOne(
    fullPreviewJobFilter(merchant.merchantId, {
      status: { $in: ["paused", "interrupted", "failed"] },
      complete: false,
    })
  ).sort({ createdAt: -1 });
  if (!job) fail("There is no paused or interrupted Full Sync Preview to resume.", 409, "nothing_to_resume");
  const continueRemote = Boolean(job.remoteApproved) && job.localComplete;
  job.status = "running";
  job.stage = continueRemote ? "remote_verification_pending" : "local_evaluation";
  job.pauseRequested = false;
  job.cancelRequested = false;
  job.lastError = "";
  job.finishedAt = null;
  job.heartbeatAt = new Date();
  job.lastActivityAt = new Date();
  await job.save();
  workerMerchantId = merchant.merchantId;
  worker = continueRemote ? runRemotePreview(job._id) : runLocalPreview(job._id);
  return getGiniFullSyncPreviewStatus();
}

function resultFilter(job, query = {}) {
  const filter = { merchantId: job.merchantId, jobId: String(job._id) };
  const q = String(query.q || query.sku || query.name || "").trim();
  if (q) filter.searchText = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
  if (query.sku && !query.q) filter.skuNormalized = String(query.sku).trim().toLowerCase();
  if (query.vendor) filter.$or = [{ vendorId: String(query.vendor) }, { vendorName: new RegExp(String(query.vendor).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") }];
  if (query.category) filter.categoryId = String(query.category);
  if (query.subcategory) filter.subcategoryId = String(query.subcategory);
  if (query.collection) filter.collectionId = String(query.collection);
  if (query.productType) filter.productType = String(query.productType);
  if (query.proposedAction) filter.proposedAction = String(query.proposedAction);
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
    vendorId: row.vendorId,
    vendorName: row.vendorName,
    collectionId: row.collectionId,
    collectionName: row.collectionName,
    categoryId: row.categoryId,
    subcategoryId: row.subcategoryId,
    productType: row.productType,
    image: row.image,
    sourceStock: row.sourceStock,
    sourcePrice: row.sourcePrice,
    discountPrice: row.discountPrice,
    sellingPrice: row.sellingPrice,
    commissionRule: row.commissionRule,
    commissionPercentage: row.commissionPercentage,
    proposedPrice: row.proposedPrice,
    remotePrice: row.remotePrice,
    priceDifference: row.priceDifference,
    remoteStock: row.remoteStock,
    proposedStock: row.proposedStock,
    remoteGiniId: row.remoteGiniId,
    remoteSku: row.remoteSku,
    remoteVisibility: row.remoteVisibility,
    proposedVisibility:
      row.proposedVisibility != null
        ? row.proposedVisibility
        : row.remoteVisibility != null
          ? row.remoteVisibility
          : String(row.proposedAction || "").startsWith("READY_TO_CREATE")
            ? 0
            : null,
    visibilityPolicy: row.visibilityPolicy || (row.remoteVisibility != null ? "preserve_existing" : "new_products_hidden"),
    visibilityChangeProposed: false,
    protectionStatus: row.protectionStatus === "protected" ? "protected" : "unknown",
    localEligible: Boolean(row.localEligible),
    localComplete: Boolean(row.localComplete),
    remoteComplete: Boolean(row.remoteComplete),
    remoteVerificationState: row.remoteVerificationState,
    remoteVerifiedAt: row.remoteVerifiedAt,
    proposedAction: row.stale && String(row.proposedAction || "").startsWith("READY_") ? "REMOTE_VERIFICATION_REQUIRED" : row.proposedAction,
    primaryBlocker: row.stale ? row.primaryBlocker || "stale_preview" : row.primaryBlocker,
    blockers: row.stale ? [...new Set([...(row.blockers || []), "stale_preview"])] : row.blockers || [],
    checks: row.checks || [],
    mappingStatus: row.mappingStatus || {},
    remoteCategoryId: row.remoteCategoryId || "",
    remoteSubcategoryId: row.remoteSubcategoryId || "",
    remoteCategoryCheck: row.remoteCategoryCheck || { state: "unavailable", mismatch: false },
    variantPreview: row.variantPreview,
    stale: Boolean(row.stale),
    evaluationFailed: Boolean(row.evaluationFailed),
    freshness: row.freshness || {},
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

export async function refreshGiniFullSyncPreviewResults() {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job) return getGiniFullSyncPreviewStatus();
  const context = await loadPreviewContext(merchant.merchantId);
  const cursor = GiniFullSyncPreviewResult.find({ merchantId: merchant.merchantId, jobId: String(job._id) })
    .select("brownstoreProductId freshness stale")
    .lean()
    .cursor();
  let batch = [];
  for await (const row of cursor) {
    batch.push(row);
    if (batch.length >= LOCAL_BATCH) {
      await revalidateVisibleFreshness(job, batch, context);
      batch = [];
    }
  }
  if (batch.length) await revalidateVisibleFreshness(job, batch, context);
  return getGiniFullSyncPreviewStatus();
}

export async function listGiniFullSyncPreviewResults(query = {}) {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(PAGE_LIMIT_MAX, Math.max(1, Number(query.limit) || 25));
  if (!job) {
    return { products: [], pagination: { page, limit, total: 0, pages: 0 }, job: publicJob(null) };
  }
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

export async function getGiniFullSyncPreviewResult(id) {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job) fail("No Full Sync Preview results are available.", 404, "preview_missing");
  const row = await GiniFullSyncPreviewResult.findOne({
    _id: id,
    merchantId: merchant.merchantId,
    jobId: String(job._id),
  }).lean();
  if (!row) fail("Preview product was not found.", 404, "preview_product_missing");
  await revalidateVisibleFreshness(job, [row]);
  const published = publicResult(row);
  if (!(published.variantPreview?.remoteVariants || []).length) {
    const identity = await GiniProductIdentity.findOne({
      merchantId: merchant.merchantId,
      brownstoreProductId: row.brownstoreProductId,
    }).lean();
    if (identity?.variants?.length) {
      published.variantPreview = {
        ...(published.variantPreview || {}),
        remoteVariants: identity.variants.map((item) => ({
          id: String(item.giniVariantId || ""),
          sku: item.sku || "",
          quantity: null,
        })),
      };
    }
  }
  return { product: published, incomplete: !job.complete, stale: Boolean(row.stale || job.stale) };
}

function csvEscape(value) {
  const text = value == null ? "" : String(value);
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export async function streamGiniFullSyncPreviewCsv(query = {}, writable) {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job) fail("No Full Sync Preview results are available to export.", 404, "preview_missing");
  const filter = resultFilter(job, query);
  if (!job.complete || job.status !== "completed") {
    writable.write(`# incomplete preview job ${job._id} status=${job.status} stage=${job.stage}\n`);
    writable.write("# provisional local results are not ready for remote execution\n");
  }
  if (job.stale) writable.write("# stale preview results require revalidation\n");
  const header = [
    "brownstoreProductId",
    "ibsherId",
    "sku",
    "name",
    "vendor",
    "collection",
    "productType",
    "proposedAction",
    "mappingStatus",
    "remoteVerificationState",
    "remoteGiniId",
    "sourcePrice",
    "proposedPrice",
    "remotePrice",
    "priceDifference",
    "sourceStock",
    "proposedStock",
    "remoteStock",
    "remoteVisibility",
    "proposedVisibility",
    "visibilityChangeProposed",
    "blockers",
    "stale",
    "incompleteJob",
  ];
  writable.write(`${header.join(",")}\n`);
  const cursor = GiniFullSyncPreviewResult.find(filter).sort({ skuNormalized: 1 }).lean().cursor();
  for await (const row of cursor) {
    const published = publicResult(row);
    writable.write(
      `${[
        published.brownstoreProductId,
        published.ibsherId,
        published.sku,
        published.name,
        published.vendorName,
        published.collectionName,
        published.productType,
        published.proposedAction,
        JSON.stringify(published.mappingStatus || {}),
        published.remoteVerificationState,
        published.remoteGiniId,
        published.sourcePrice,
        published.proposedPrice,
        published.remotePrice,
        published.priceDifference,
        published.sourceStock,
        published.proposedStock,
        published.remoteStock,
        published.remoteVisibility,
        published.proposedVisibility,
        published.visibilityChangeProposed ? "yes" : "no",
        (published.blockers || []).join("|"),
        published.stale ? "stale" : "fresh",
        job.status === "completed" ? "complete" : "incomplete",
      ]
        .map(csvEscape)
        .join(",")}\n`
    );
  }
}

export async function exportGiniFullSyncPreviewCsv(query = {}) {
  const chunks = [];
  await streamGiniFullSyncPreviewCsv(query, {
    write(chunk) {
      chunks.push(chunk);
    },
  });
  return chunks.join("");
}

export async function getGiniFullSyncPreviewFilters() {
  const merchant = await currentMerchant();
  const vendors = new Map();
  const categories = new Map();
  const subcategories = new Map();
  const collections = new Map();
  const cursor = Product.find()
    .select("createdBy category subCategory collectionName")
    .lean()
    .cursor();
  for await (const product of cursor) {
    const vendor = vendorFromProduct(product);
    if (vendor.vendorId) vendors.set(vendor.vendorId, vendor.vendorName || vendor.vendorId);
    const categoryId = String(product?.category?._id || "");
    if (categoryId) categories.set(categoryId, product?.category?.name?.en || product?.category?.name || categoryId);
    const subcategoryId = String(product?.subCategory?._id || "");
    if (subcategoryId) {
      subcategories.set(subcategoryId, {
        id: subcategoryId,
        name: String(product?.subCategory?.name?.en || product?.subCategory?.name || subcategoryId),
        categoryId,
      });
    }
    const collectionId = String(product?.collectionName?._id || "");
    if (collectionId) {
      collections.set(collectionId, {
        id: collectionId,
        name: String(product?.collectionName?.name?.en || product?.collectionName?.name || collectionId),
        categoryId,
        subcategoryId,
      });
    }
  }
  const toList = (map) =>
    [...map.entries()].map(([id, value]) =>
      typeof value === "string" ? { id, name: value } : value
    ).sort((a, b) => a.name.localeCompare(b.name));
  return {
    merchantId: merchant.merchantId,
    vendors: toList(vendors),
    categories: toList(categories),
    subcategories: toList(subcategories),
    collections: toList(collections),
  };
}
