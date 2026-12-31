import crypto from "node:crypto";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniBulkBaselineAdoption } from "../models/GiniBulkBaselineAdoption.js";
import { GiniBulkBaselineAdoptionItem } from "../models/GiniBulkBaselineAdoptionItem.js";
import { GiniAdoptionCompletionReview } from "../models/GiniAdoptionCompletionReview.js";
import { GiniAdoptionRejectedRecovery } from "../models/GiniAdoptionRejectedRecovery.js";
import { GiniAdoptionRejectedRepair } from "../models/GiniAdoptionRejectedRepair.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { GiniClientError } from "./giniClient.js";
import { inspectGiniBaselineAdoption, persistInspectedBaselineAdoption } from "./giniBaselineAdoption.js";
import { persistIdentityIfSafe } from "./giniVerifiedPersistence.js";
import { persistVerifiedSyncOneUpdate } from "./giniVerifiedPersistence.js";
import { assertGiniBaselineAdoptionAllowed } from "./giniBulkExecutionGate.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";

const OPEN_ADOPTION_STATUSES = [
  "previewing",
  "preview_paused",
  "previewed",
  "prepared",
  "confirmed",
  "running",
  "pausing",
  "paused",
  "interrupted",
];
const READ_ONLY_ADOPTION_PHASES = new Set(["preview", "recovery_preview", "recovery_inventory"]);
const ITEM_SCAN_PROJECTION =
  "brownstoreProductId sku skuNormalized giniProductId status rejectionReason evidenceDrift identityPersisted snapshotPersisted result remoteWrites";
const IDENTITY_PROJECTION = "brownstoreProductId giniProductId sku";
const SNAPSHOT_PROJECTION = "brownstoreProductId giniProductId status";
const LOOKUP_BATCH = 1000;

export const adoptionQueryMetrics = {
  validationRuns: 0,
  fullItemLoads: 0,
  exclusionContextLoads: 0,
  liveExclusionChecks: 0,
  identityBatchQueries: 0,
  snapshotBatchQueries: 0,
  coalescedReadinessWaits: 0,
};

const readinessInflight = new Map();

let recoveryCrashAt = "";
let recoveryAuditFail = false;

export function resetAdoptionQueryMetrics() {
  adoptionQueryMetrics.validationRuns = 0;
  adoptionQueryMetrics.fullItemLoads = 0;
  adoptionQueryMetrics.exclusionContextLoads = 0;
  adoptionQueryMetrics.liveExclusionChecks = 0;
  adoptionQueryMetrics.identityBatchQueries = 0;
  adoptionQueryMetrics.snapshotBatchQueries = 0;
  adoptionQueryMetrics.coalescedReadinessWaits = 0;
}

export function setRejectedAdoptionRecoveryCrashAt(stage = "") {
  if (process.env.NODE_TEST_CONTEXT == null) return;
  recoveryCrashAt = String(stage || "");
}

export function setRejectedAdoptionRecoveryAuditFail(value = false) {
  if (process.env.NODE_TEST_CONTEXT == null) return;
  recoveryAuditFail = value === true;
}

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function maybeCrash(stage) {
  if (recoveryCrashAt && recoveryCrashAt === stage) {
    recoveryCrashAt = "";
    fail(`Simulated recovery interruption after ${stage}.`, 500, "recovery_interrupted");
  }
}

async function currentConnection() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  return {
    merchantId: String(stored?.merchantId || "").trim(),
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

function approvedPairs(job) {
  const pairs = Array.isArray(job?.approvalScope?.pairs) ? job.approvalScope.pairs : [];
  if (pairs.length) {
    return pairs.map((pair) => ({
      productId: String(pair.productId || pair.brownstoreProductId || ""),
      sku: String(pair.sku || ""),
      skuNormalized: normalizeGiniSku(pair.sku || ""),
    }));
  }
  const productIds = Array.isArray(job?.approvalScope?.productIds) ? job.approvalScope.productIds : [];
  const skus = Array.isArray(job?.approvalScope?.skus) ? job.approvalScope.skus : [];
  return productIds.map((productId, index) => ({
    productId: String(productId || ""),
    sku: String(skus[index] || ""),
    skuNormalized: normalizeGiniSku(skus[index] || ""),
  }));
}

export function rejectionEvidenceFingerprint(items = []) {
  return fingerprintOf(
    [...items]
      .map((item) => ({
        brownstoreProductId: String(item.brownstoreProductId || ""),
        skuNormalized: normalizeGiniSku(item.skuNormalized || item.sku || ""),
        giniProductId: String(item.giniProductId || ""),
        rejectionReason: String(item.rejectionReason || ""),
        evidenceDrift: item.evidenceDrift || {},
      }))
      .sort((left, right) =>
        `${left.skuNormalized}:${left.brownstoreProductId}`.localeCompare(`${right.skuNormalized}:${right.brownstoreProductId}`)
      )
  );
}

export function repairEvidenceFingerprint(repairs = []) {
  return fingerprintOf(
    [...repairs]
      .map((row) => ({
        brownstoreProductId: String(row.brownstoreProductId || ""),
        skuNormalized: normalizeGiniSku(row.skuNormalized || row.sku || ""),
        giniProductId: String(row.giniProductId || ""),
        status: String(row.status || ""),
      }))
      .sort((left, right) => left.brownstoreProductId.localeCompare(right.brownstoreProductId))
  );
}

async function scanJobOutcomes(jobId) {
  adoptionQueryMetrics.fullItemLoads += 1;
  const byProduct = new Map();
  const adopted = [];
  const rejected = [];
  const pending = [];
  const cursor = GiniBulkBaselineAdoptionItem.find({ jobId: String(jobId) })
    .select(ITEM_SCAN_PROJECTION)
    .lean()
    .cursor({ batchSize: LOOKUP_BATCH });
  for await (const item of cursor) {
    const productId = String(item.brownstoreProductId || "");
    byProduct.set(productId, true);
    if (Number(item.remoteWrites || 0) !== 0) {
      return { remoteWritesDetected: true, byProduct, adopted, rejected, pending };
    }
    if (["pending", "processing", "eligible"].includes(item.status)) pending.push(productId);
    else if (item.status === "adopted") {
      adopted.push({
        brownstoreProductId: productId,
        giniProductId: String(item.giniProductId || ""),
        identityPersisted: item.identityPersisted === true,
        snapshotPersisted: item.snapshotPersisted === true,
        result: item.result || "",
      });
    } else if (item.status === "rejected") {
      rejected.push({
        brownstoreProductId: productId,
        sku: String(item.sku || ""),
        skuNormalized: normalizeGiniSku(item.skuNormalized || item.sku),
        giniProductId: String(item.giniProductId || ""),
        rejectionReason: String(item.rejectionReason || ""),
        evidenceDrift: item.evidenceDrift || {},
        identityPersisted: item.identityPersisted === true,
        snapshotPersisted: item.snapshotPersisted === true,
      });
    }
  }
  return { remoteWritesDetected: false, byProduct, adopted, rejected, pending };
}

async function loadMappedByProductIds(model, merchantId, productIds, projection, metricKey) {
  const map = new Map();
  for (let index = 0; index < productIds.length; index += LOOKUP_BATCH) {
    const chunk = productIds.slice(index, index + LOOKUP_BATCH);
    if (!chunk.length) continue;
    adoptionQueryMetrics[metricKey] += 1;
    const rows = await model
      .find({ merchantId: String(merchantId), brownstoreProductId: { $in: chunk } })
      .select(projection)
      .lean();
    for (const row of rows) map.set(String(row.brownstoreProductId), row);
  }
  return map;
}

async function verifiedRepairMap(merchantId, sourceJobId) {
  const repairs = await GiniAdoptionRejectedRepair.find({
    merchantId: String(merchantId),
    sourceJobId: String(sourceJobId),
    status: "verified",
  })
    .select("brownstoreProductId sku skuNormalized giniProductId status")
    .lean();
  return {
    repairs,
    productIds: new Set(repairs.map((row) => String(row.brownstoreProductId))),
  };
}

async function unresolvedRecoveryOrRepair(merchantId, sourceJobId) {
  const recovery = await GiniAdoptionRejectedRecovery.findOne({
    merchantId: String(merchantId),
    sourceJobId: String(sourceJobId),
    status: { $in: ["intent", "interrupted"] },
  })
    .select("_id status brownstoreProductId")
    .lean();
  if (recovery) return { blocked: true, reason: "adoption_recovery_unresolved" };
  return { blocked: false, reason: "" };
}

export async function validateAdoptionJobOutcomes(job) {
  adoptionQueryMetrics.validationRuns += 1;
  if (!job) return { ok: false, reason: "missing_adoption_job" };
  if (OPEN_ADOPTION_STATUSES.includes(job.status) || ["failed", "cancelled"].includes(job.status)) {
    return { ok: false, reason: "adoption_incomplete", status: job.status };
  }
  if (!["completed", "completed_with_issues"].includes(job.status) || job.phase !== "adoption_bulk") {
    return { ok: false, reason: "adoption_incomplete", status: job.status };
  }
  if (Number(job.remoteWrites || 0) !== 0 || job.noRemoteWrite === false) {
    return { ok: false, reason: "adoption_remote_writes_detected" };
  }
  const pairs = approvedPairs(job);
  if (!pairs.length) return { ok: false, reason: "adoption_scope_missing" };
  const pairIds = new Set(pairs.map((pair) => pair.productId).filter(Boolean));
  const scanned = await scanJobOutcomes(job._id);
  if (pairs.some((pair) => !pair.productId || !scanned.byProduct.has(pair.productId))) {
    scanned.byProduct.clear();
    return { ok: false, reason: "adoption_scope_outcome_missing" };
  }
  scanned.byProduct.clear();
  const adopted = scanned.adopted.filter((item) => pairIds.has(item.brownstoreProductId));
  const rejected = scanned.rejected.filter((item) => pairIds.has(item.brownstoreProductId));
  const unresolved = scanned.pending.some((productId) => pairIds.has(productId));
  scanned.adopted.length = 0;
  scanned.rejected.length = 0;
  scanned.pending.length = 0;
  if (unresolved) return { ok: false, reason: "adoption_unresolved_items" };
  if (adopted.length + rejected.length !== pairs.length) {
    return { ok: false, reason: "adoption_outcome_count_mismatch" };
  }
  if (scanned.remoteWritesDetected) {
    return { ok: false, reason: "adoption_remote_writes_detected" };
  }
  if (Number(job.adoptedCount || 0) !== adopted.length || Number(job.rejectedCount || 0) !== rejected.length) {
    return { ok: false, reason: "adoption_counter_mismatch" };
  }
  if (Number(job.remainingCount || 0) !== 0) {
    return { ok: false, reason: "adoption_remaining_count_mismatch" };
  }
  const adoptedIds = adopted.map((item) => String(item.brownstoreProductId));
  const identities = await loadMappedByProductIds(
    GiniProductIdentity,
    job.merchantId,
    adoptedIds,
    IDENTITY_PROJECTION,
    "identityBatchQueries"
  );
  const snapshots = await loadMappedByProductIds(
    GiniSyncSnapshot,
    job.merchantId,
    adoptedIds,
    SNAPSHOT_PROJECTION,
    "snapshotBatchQueries"
  );
  for (const item of adopted) {
    if (item.identityPersisted !== true) return { ok: false, reason: "adoption_identity_missing" };
    const identity = identities.get(String(item.brownstoreProductId));
    if (!identity?.giniProductId) return { ok: false, reason: "adoption_identity_missing" };
    if (item.giniProductId && String(identity.giniProductId) !== String(item.giniProductId)) {
      return { ok: false, reason: "adoption_identity_mismatch" };
    }
    const needsSnapshot = item.snapshotPersisted === true || item.result === "identity_and_snapshot";
    if (needsSnapshot) {
      const snapshot = snapshots.get(String(item.brownstoreProductId));
      if (!snapshot || snapshot.status !== "verified") return { ok: false, reason: "adoption_snapshot_missing" };
    }
  }
  identities.clear();
  snapshots.clear();
  const adoptedCount = adopted.length;
  adopted.length = 0;
  const recovered = await verifiedRecoveredKeys(job.merchantId, job._id);
  const repairs = await verifiedRepairMap(job.merchantId, job._id);
  const rejectedIds = rejected.map((item) => String(item.brownstoreProductId));
  const rejectedIdentities = rejectedIds.length
    ? await loadMappedByProductIds(GiniProductIdentity, job.merchantId, rejectedIds, IDENTITY_PROJECTION, "identityBatchQueries")
    : new Map();
  const rejectedSnapshots = rejectedIds.length
    ? await loadMappedByProductIds(GiniSyncSnapshot, job.merchantId, rejectedIds, SNAPSHOT_PROJECTION, "snapshotBatchQueries")
    : new Map();
  for (const item of rejected) {
    if (!String(item.rejectionReason || "").trim()) return { ok: false, reason: "adoption_rejection_reason_missing" };
    const productId = String(item.brownstoreProductId);
    if (recovered.productIds.has(productId)) continue;
    const leftover =
      item.identityPersisted === true ||
      item.snapshotPersisted === true ||
      Boolean(rejectedIdentities.get(productId)?.giniProductId) ||
      rejectedSnapshots.get(productId)?.status === "verified";
    if (leftover && !repairs.productIds.has(productId)) {
      return { ok: false, reason: "adoption_partial_persistence", rejected };
    }
  }
  if (job.status === "completed" && rejected.length) {
    return { ok: false, reason: "adoption_completed_status_mismatch" };
  }
  if (job.status === "completed_with_issues" && !rejected.length) {
    return { ok: false, reason: "adoption_issues_without_rejections" };
  }
  return {
    ok: true,
    approvedCount: pairs.length,
    adoptedCount,
    rejectedCount: rejected.length,
    remainingCount: 0,
    rejected,
    rejectionEvidenceFingerprint: rejectionEvidenceFingerprint(rejected),
    repairEvidenceFingerprint: repairEvidenceFingerprint(repairs.repairs),
    scopeFingerprint: String(job.scopeFingerprint || job.approvalScope?.scopeFingerprint || ""),
  };
}

const JOB_VALIDATION_SELECT =
  "merchantId phase status remoteWrites noRemoteWrite adoptedCount rejectedCount remainingCount evidenceVersion scopeFingerprint approvalScope finishedAt createdAt";

async function latestBulkAdoptionJob(merchantId, { forValidation = false } = {}) {
  const query = GiniBulkBaselineAdoption.findOne({
    merchantId: String(merchantId),
    phase: "adoption_bulk",
  }).sort({ createdAt: -1 });
  query.select(forValidation ? JOB_VALIDATION_SELECT : "-approvalScope.pairs -audit");
  return query.lean();
}

function slimValidation(validation = {}) {
  return {
    ok: validation.ok === true,
    reason: validation.reason || "",
    status: validation.status || "",
    approvedCount: validation.approvedCount || 0,
    adoptedCount: validation.adoptedCount || 0,
    rejectedCount: validation.rejectedCount || 0,
    remainingCount: validation.remainingCount || 0,
    rejectionEvidenceFingerprint: validation.rejectionEvidenceFingerprint || "",
    repairEvidenceFingerprint: validation.repairEvidenceFingerprint || "",
    scopeFingerprint: validation.scopeFingerprint || "",
  };
}

function slimJob(job) {
  if (!job) return null;
  return {
    _id: job._id,
    merchantId: job.merchantId,
    phase: job.phase,
    status: job.status,
    evidenceVersion: job.evidenceVersion || 1,
    scopeFingerprint: job.scopeFingerprint || job.approvalScope?.scopeFingerprint || "",
    finishedAt: job.finishedAt || null,
    adoptedCount: job.adoptedCount || 0,
    rejectedCount: job.rejectedCount || 0,
    remainingCount: job.remainingCount || 0,
  };
}

function latestJobBlocksReadiness(job) {
  if (!job) return false;
  if (READ_ONLY_ADOPTION_PHASES.has(String(job.phase || ""))) return false;
  return OPEN_ADOPTION_STATUSES.includes(job.status) || ["failed", "cancelled"].includes(job.status);
}

export async function loadValidAdoptionReview(merchantId, job, validation) {
  if (!job || !validation?.ok) return { ok: false, reason: "adoption_review_required", review: null };
  const connection = await currentConnection();
  const review = await GiniAdoptionCompletionReview.findOne({
    merchantId: String(merchantId),
    adoptionJobId: String(job._id),
  })
    .sort({ createdAt: -1 })
    .lean();
  if (!review) return { ok: false, reason: "adoption_review_required", review: null };
  if (review.status !== "verified") return { ok: false, reason: "adoption_review_invalid", review };
  if (String(review.connectionMerchantId || "") !== connection.merchantId) {
    return { ok: false, reason: "adoption_review_invalid", review };
  }
  if (String(review.merchantId || "") !== String(merchantId)) {
    return { ok: false, reason: "adoption_review_invalid", review };
  }
  if (String(review.scopeFingerprint || "") !== String(validation.scopeFingerprint || "")) {
    return { ok: false, reason: "adoption_review_invalid", review };
  }
  if (Number(review.evidenceVersion || 0) !== Number(job.evidenceVersion || 1)) {
    return { ok: false, reason: "adoption_review_invalid", review };
  }
  if (String(review.rejectionEvidenceFingerprint || "") !== String(validation.rejectionEvidenceFingerprint || "")) {
    return { ok: false, reason: "adoption_review_invalid", review };
  }
  const storedRepairFingerprint = String(review.repairEvidenceFingerprint || "");
  const currentRepairFingerprint = String(validation.repairEvidenceFingerprint || repairEvidenceFingerprint([]));
  if (storedRepairFingerprint) {
    if (storedRepairFingerprint !== currentRepairFingerprint) {
      return { ok: false, reason: "adoption_review_invalid", review };
    }
  } else if (currentRepairFingerprint !== repairEvidenceFingerprint([])) {
    return { ok: false, reason: "adoption_review_invalid", review };
  }
  if (
    Number(review.adoptedCount || 0) !== validation.adoptedCount ||
    Number(review.rejectedCount || 0) !== validation.rejectedCount ||
    Number(review.approvedCount || 0) !== validation.approvedCount
  ) {
    return { ok: false, reason: "adoption_review_invalid", review };
  }
  return { ok: true, reason: "", review };
}

async function verifiedRecoveredKeys(merchantId, sourceJobId) {
  const recoveries = await GiniAdoptionRejectedRecovery.find({
    merchantId: String(merchantId),
    sourceJobId: String(sourceJobId),
    status: "verified",
  })
    .select("brownstoreProductId skuNormalized giniProductId items")
    .lean();
  const productIds = new Set();
  const skus = new Set();
  const remoteIds = new Set();
  for (const recovery of recoveries) {
    if (recovery.brownstoreProductId) productIds.add(String(recovery.brownstoreProductId));
    if (recovery.skuNormalized) skus.add(String(recovery.skuNormalized));
    if (recovery.giniProductId) remoteIds.add(String(recovery.giniProductId));
    for (const item of recovery.items || []) {
      if (item.verified !== true) continue;
      if (item.brownstoreProductId) productIds.add(String(item.brownstoreProductId));
      if (item.skuNormalized) skus.add(String(item.skuNormalized));
      if (item.giniProductId) remoteIds.add(String(item.giniProductId));
    }
  }
  return { productIds, skus, remoteIds };
}

function emptyExclusions() {
  return { job: null, productIds: new Set(), skus: new Set(), remoteIds: new Set(), items: [] };
}

export async function loadRejectedAdoptionExclusionContext(merchantId) {
  adoptionQueryMetrics.exclusionContextLoads += 1;
  const job = await latestBulkAdoptionJob(merchantId);
  if (!job || job.status !== "completed_with_issues") return emptyExclusions();
  const rejected = await GiniBulkBaselineAdoptionItem.find({ jobId: String(job._id), status: "rejected" })
    .select("brownstoreProductId sku skuNormalized giniProductId")
    .lean();
  const recovered = await verifiedRecoveredKeys(merchantId, job._id);
  const items = rejected.filter((item) => !recovered.productIds.has(String(item.brownstoreProductId)));
  return {
    job,
    items,
    productIds: new Set(items.map((item) => String(item.brownstoreProductId))),
    skus: new Set(items.map((item) => normalizeGiniSku(item.skuNormalized || item.sku)).filter(Boolean)),
    remoteIds: new Set(items.map((item) => String(item.giniProductId || "")).filter(Boolean)),
  };
}

export async function loadRejectedAdoptionExclusions(merchantId) {
  return loadRejectedAdoptionExclusionContext(merchantId);
}

export function matchRejectedAdoptionExclusion(exclusions, { productId = "", sku = "", remoteGiniId = "" } = {}) {
  const normalized = normalizeGiniSku(sku);
  if (productId && exclusions?.productIds?.has(String(productId))) return { excluded: true, reason: "adoption_rejected_excluded" };
  if (normalized && exclusions?.skus?.has(normalized)) return { excluded: true, reason: "adoption_rejected_excluded" };
  if (remoteGiniId && exclusions?.remoteIds?.has(String(remoteGiniId))) {
    return { excluded: true, reason: "adoption_rejected_excluded" };
  }
  return { excluded: false, reason: "" };
}

export async function liveRejectedAdoptionExclusionMatch(merchantId, { productId = "", sku = "", remoteGiniId = "" } = {}) {
  adoptionQueryMetrics.liveExclusionChecks += 1;
  const job = await latestBulkAdoptionJob(merchantId);
  if (!job || job.status !== "completed_with_issues") return { excluded: false, reason: "" };
  const normalized = normalizeGiniSku(sku);
  const clauses = [];
  if (productId) clauses.push({ brownstoreProductId: String(productId) });
  if (normalized) clauses.push({ skuNormalized: normalized });
  if (remoteGiniId) clauses.push({ giniProductId: String(remoteGiniId) });
  if (!clauses.length) return { excluded: false, reason: "" };
  const rejected = await GiniBulkBaselineAdoptionItem.findOne({
    jobId: String(job._id),
    status: "rejected",
    $or: clauses,
  })
    .select("brownstoreProductId sku skuNormalized giniProductId")
    .lean();
  if (!rejected) return { excluded: false, reason: "" };
  const recovered = await GiniAdoptionRejectedRecovery.findOne({
    merchantId: String(merchantId),
    sourceJobId: String(job._id),
    brownstoreProductId: String(rejected.brownstoreProductId),
    status: "verified",
  })
    .select("_id")
    .lean();
  if (recovered) return { excluded: false, reason: "" };
  return { excluded: true, reason: "adoption_rejected_excluded", item: rejected };
}

export async function rejectedAdoptionExclusionMatch(
  merchantId,
  keys = {},
  context = null
) {
  if (context) return matchRejectedAdoptionExclusion(context, keys);
  return liveRejectedAdoptionExclusionMatch(merchantId, keys);
}

export async function assertRejectedAdoptionWriteAllowed(merchantId, keys = {}, context = null) {
  const match = await rejectedAdoptionExclusionMatch(merchantId, keys, context);
  if (match.excluded) {
    fail(
      `SKU ${keys.sku || keys.productId || ""} remains excluded after baseline adoption rejection.`,
      409,
      "adoption_rejected_excluded"
    );
  }
  return match;
}

export async function assertCampaignItemsExcludeRejectedAdoption(campaign) {
  if (!campaign?._id) return;
  const { GiniChangedSyncCampaignItem } = await import("../models/GiniChangedSyncCampaignItem.js");
  const context = await loadRejectedAdoptionExclusionContext(campaign.merchantId);
  if (!context.items.length) return;
  const items = await GiniChangedSyncCampaignItem.find({ campaignId: String(campaign._id) })
    .select("brownstoreProductId sku remoteGiniId")
    .lean();
  for (const item of items) {
    const match = matchRejectedAdoptionExclusion(context, {
      productId: item.brownstoreProductId,
      sku: item.sku,
      remoteGiniId: item.remoteGiniId,
    });
    if (match.excluded) {
      fail(
        `SKU ${item.sku || item.brownstoreProductId} remains excluded after baseline adoption rejection.`,
        409,
        "adoption_rejected_excluded"
      );
    }
  }
}

function groupedRejectionReasons(items = []) {
  const groups = {};
  for (const item of items) {
    const reason = String(item.rejectionReason || "unspecified");
    if (!groups[reason]) groups[reason] = [];
    groups[reason].push({
      brownstoreProductId: String(item.brownstoreProductId),
      sku: String(item.sku || ""),
      skuNormalized: normalizeGiniSku(item.skuNormalized || item.sku),
      giniProductId: String(item.giniProductId || ""),
      evidenceDrift: item.evidenceDrift || {},
    });
  }
  return groups;
}

async function computeAdoptionCompletionReviewStatus(merchantId) {
  const latest = await GiniBulkBaselineAdoption.findOne({ merchantId: String(merchantId) })
    .select("-approvalScope.pairs -audit")
    .sort({ createdAt: -1 })
    .lean();
  const bulk = await latestBulkAdoptionJob(merchantId, { forValidation: true });
  if (!latest && !bulk) {
    return {
      adoptionReadinessState: "",
      reviewRequired: false,
      review: null,
      job: null,
      validation: { ok: true },
    };
  }
  if (latestJobBlocksReadiness(latest)) {
    return {
      adoptionReadinessState: "adoption_incomplete",
      reviewRequired: false,
      review: null,
      job: slimJob(latest),
      validation: { ok: false, reason: "adoption_incomplete" },
    };
  }
  if (!bulk) {
    return {
      adoptionReadinessState: "adoption_incomplete",
      reviewRequired: false,
      review: null,
      job: slimJob(latest),
      validation: { ok: false, reason: "adoption_incomplete" },
    };
  }
  const outstanding = await unresolvedRecoveryOrRepair(merchantId, bulk._id);
  if (outstanding.blocked) {
    return {
      adoptionReadinessState: "adoption_incomplete",
      reviewRequired: bulk.status === "completed_with_issues",
      review: null,
      job: slimJob(bulk),
      validation: { ok: false, reason: outstanding.reason },
    };
  }
  const validation = await validateAdoptionJobOutcomes(bulk);
  if (!validation.ok) {
    return {
      adoptionReadinessState: "adoption_incomplete",
      reviewRequired: bulk.status === "completed_with_issues",
      review: null,
      job: slimJob(bulk),
      validation: slimValidation(validation),
      rejectedByReason: groupedRejectionReasons(validation.rejected || []),
      repairRequired: validation.reason === "adoption_partial_persistence",
    };
  }
  if (bulk.status === "completed") {
    return {
      adoptionReadinessState: "adoption_review_verified",
      reviewRequired: false,
      review: null,
      job: slimJob(bulk),
      validation: slimValidation(validation),
      rejectedByReason: {},
    };
  }
  const reviewState = await loadValidAdoptionReview(merchantId, bulk, validation);
  return {
    adoptionReadinessState: reviewState.ok
      ? "adoption_review_verified"
      : reviewState.reason === "adoption_review_invalid"
        ? "adoption_review_invalid"
        : "adoption_review_required",
    reviewRequired: !reviewState.ok,
    review: reviewState.review,
    job: slimJob(bulk),
    validation: slimValidation(validation),
    rejectedByReason: groupedRejectionReasons(validation.rejected || []),
    repairRequired: false,
  };
}

export async function getAdoptionCompletionReviewStatus(merchantId) {
  const key = String(merchantId || "");
  if (readinessInflight.has(key)) {
    adoptionQueryMetrics.coalescedReadinessWaits += 1;
    return readinessInflight.get(key);
  }
  const pending = computeAdoptionCompletionReviewStatus(merchantId).finally(() => {
    readinessInflight.delete(key);
  });
  readinessInflight.set(key, pending);
  return pending;
}

export async function submitAdoptionCompletionReview(input = {}, administrator = {}) {
  if (input.confirm !== true) fail("Administrator confirmation is required.", 400, "confirmation_required");
  const reason = String(input.reason || input.reviewReason || "").trim();
  if (!reason) fail("A review reason is required.", 400, "review_reason_required");
  const connection = await currentConnection();
  if (!connection.merchantId || !connection.connected) {
    fail("Test the Gini connection before reviewing baseline adoption.", 409, "not_connected");
  }
  const jobId = String(input.jobId || input.adoptionJobId || "").trim();
  const job = jobId
    ? await GiniBulkBaselineAdoption.findOne({ _id: jobId, merchantId: connection.merchantId }).lean()
    : await latestBulkAdoptionJob(connection.merchantId, { forValidation: true });
  if (!job) fail("The adoption job was not found.", 404, "missing_adoption_job");
  if (job.status !== "completed_with_issues" || job.phase !== "adoption_bulk") {
    fail("Only a fully processed bulk adoption with rejected products can be reviewed.", 409, "adoption_review_unavailable");
  }
  const outstanding = await unresolvedRecoveryOrRepair(connection.merchantId, job._id);
  if (outstanding.blocked) fail("Unresolved recovery work must finish before review.", 409, outstanding.reason);
  const validation = await validateAdoptionJobOutcomes(job);
  if (!validation.ok) {
    fail("Adoption outcomes could not be independently verified. Review stays blocked.", 409, validation.reason || "adoption_incomplete");
  }
  const current = await loadValidAdoptionReview(connection.merchantId, job, validation);
  if (current.ok) return { review: current.review, idempotent: true, remoteWrites: 0 };
  const review = await GiniAdoptionCompletionReview.findOneAndUpdate(
    {
      merchantId: connection.merchantId,
      adoptionJobId: String(job._id),
      rejectionEvidenceFingerprint: validation.rejectionEvidenceFingerprint,
      repairEvidenceFingerprint: validation.repairEvidenceFingerprint,
    },
    {
      $setOnInsert: {
        merchantId: connection.merchantId,
        connectionMerchantId: connection.merchantId,
        adoptionJobId: String(job._id),
        scopeFingerprint: validation.scopeFingerprint,
        evidenceVersion: Number(job.evidenceVersion || 1),
        rejectedItems: (validation.rejected || []).map((item) => ({
          brownstoreProductId: String(item.brownstoreProductId),
          sku: String(item.sku || ""),
          skuNormalized: normalizeGiniSku(item.skuNormalized || item.sku),
          giniProductId: String(item.giniProductId || ""),
          rejectionReason: String(item.rejectionReason || ""),
          evidenceDrift: item.evidenceDrift || {},
        })),
        rejectionEvidenceFingerprint: validation.rejectionEvidenceFingerprint,
        repairEvidenceFingerprint: validation.repairEvidenceFingerprint,
        approvedCount: validation.approvedCount,
        adoptedCount: validation.adoptedCount,
        rejectedCount: validation.rejectedCount,
        administratorId: String(administrator.id || ""),
        administratorEmail: String(administrator.email || ""),
        reviewReason: reason,
        reviewedAt: new Date(),
        status: "verified",
        remoteWrites: 0,
      },
    },
    { upsert: true, new: true }
  ).lean();
  return { review, idempotent: false, remoteWrites: 0 };
}

async function withProductWriteLock({ merchantId, productId, sku, owner, jobId }, work) {
  await acquireGiniProductWriteLock({ merchantId, brownstoreProductId: productId, sku, owner, jobId });
  try {
    return await work();
  } finally {
    await releaseGiniProductWriteLock({ merchantId, brownstoreProductId: productId, owner });
  }
}

async function independentlyVerifyLocalPersistence(merchantId, productId, expectedRemoteId = "") {
  const identity = await GiniProductIdentity.findOne({
    merchantId: String(merchantId),
    brownstoreProductId: String(productId),
  }).lean();
  if (!identity?.giniProductId) {
    fail("Recovery identity persistence could not be independently verified.", 409, "recovery_verification_failed");
  }
  if (expectedRemoteId && String(identity.giniProductId) !== String(expectedRemoteId)) {
    fail("Persisted identity does not match the live remote product.", 409, "recovery_ownership_unverified");
  }
  const snapshot = await GiniSyncSnapshot.findOne({
    merchantId: String(merchantId),
    brownstoreProductId: String(productId),
  }).lean();
  return { identity, snapshot };
}

async function persistOrReconcileRejectedProduct({ item, live, administrator, intent }) {
  const merchantId = String(live.merchantId);
  const productId = String(item.brownstoreProductId);
  const existingIdentity = await GiniProductIdentity.findOne({ merchantId, brownstoreProductId: productId }).lean();
  const existingSnapshot = await GiniSyncSnapshot.findOne({ merchantId, brownstoreProductId: productId }).lean();
  const interrupted = Boolean(existingIdentity || existingSnapshot || intent?.identityPersisted || intent?.snapshotPersisted);
  if (interrupted) {
    if (live.result === "blocked") {
      fail("Fresh live evidence did not verify ownership for this rejected product.", 409, "recovery_ownership_unverified");
    }
    if (existingIdentity?.giniProductId && String(existingIdentity.giniProductId) !== String(live.giniProductId || "")) {
      fail("Persisted identity does not match live ownership.", 409, "recovery_ownership_unverified");
    }
  }
  if (!existingIdentity?.giniProductId) {
    const persisted = await persistInspectedBaselineAdoption({
      expected: live,
      administrator,
      persistAdoptionRecord: true,
    });
    await GiniAdoptionRejectedRecovery.updateOne(
      { _id: intent._id },
      { $set: { identityPersisted: true, snapshotPersisted: persisted.snapshotPersisted === true, stage: persisted.snapshotPersisted ? "snapshot_persisted" : "identity_persisted" } }
    );
    maybeCrash("identity");
    if (persisted.snapshotPersisted) maybeCrash("snapshot");
    return persisted;
  }
  await GiniAdoptionRejectedRecovery.updateOne(
    { _id: intent._id },
    { $set: { identityPersisted: true, stage: "identity_persisted" } }
  );
  maybeCrash("identity");
  let snapshotPersisted = existingSnapshot?.status === "verified";
  if (live.result === "identity_and_snapshot" && !snapshotPersisted) {
    const persisted = await persistVerifiedSyncOneUpdate({
      merchantId,
      productId,
      remoteGiniId: live.giniProductId,
      sku: live.sku,
      attemptId: "",
      action: "baseline_adopt",
    });
    if (!persisted.persisted) fail("Verified snapshot persistence failed.", 409, persisted.reason || "snapshot_persist_failed");
    snapshotPersisted = true;
  }
  if (!existingIdentity) {
    const identity = await persistIdentityIfSafe(merchantId, productId, live.giniProductId, live.sku, "");
    if (!identity.ok) fail("Identity ownership checks blocked recovery.", 409, identity.reason || "identity_persist_failed");
  }
  await GiniAdoptionRejectedRecovery.updateOne(
    { _id: intent._id },
    { $set: { snapshotPersisted, stage: snapshotPersisted ? "snapshot_persisted" : "identity_persisted" } }
  );
  maybeCrash("snapshot");
  return { live, snapshotPersisted };
}

export async function recoverRejectedAdoptionProducts(input = {}, administrator = {}) {
  if (input.confirm !== true) fail("Administrator confirmation is required.", 400, "confirmation_required");
  const reason = String(input.reason || input.recoveryReason || "").trim();
  if (!reason) fail("A recovery reason is required.", 400, "recovery_reason_required");
  assertGiniBaselineAdoptionAllowed();
  const connection = await currentConnection();
  if (!connection.merchantId || !connection.connected) {
    fail("Test the Gini connection before recovering rejected adoption products.", 409, "not_connected");
  }
  const job = await latestBulkAdoptionJob(connection.merchantId, { forValidation: true });
  if (!job || job.status !== "completed_with_issues") {
    fail("Rejected-product recovery requires the preserved completed adoption job.", 409, "recovery_source_unavailable");
  }
  const productIds = Array.isArray(input.productIds) ? input.productIds.map((id) => String(id || "").trim()).filter(Boolean) : [];
  const skus = Array.isArray(input.skus) ? input.skus.map((sku) => String(sku || "").trim()) : [];
  if (!productIds.length || productIds.length !== skus.length) {
    fail("Select the recovery candidates explicitly.", 400, "adoption_scope_required");
  }
  if (productIds.length > 5) fail("A rejected-product recovery cannot exceed 5 products.", 409, "adoption_scope_limit");
  const interrupted = await GiniAdoptionRejectedRecovery.find({
    merchantId: connection.merchantId,
    sourceJobId: String(job._id),
    brownstoreProductId: { $in: productIds },
    status: { $in: ["intent", "interrupted"] },
  })
    .select("brownstoreProductId")
    .lean();
  const reconciling = interrupted.length === productIds.length;
  const validation = await validateAdoptionJobOutcomes(job);
  if (!validation.ok && !reconciling) {
    fail("Adoption outcomes could not be independently verified.", 409, validation.reason || "adoption_incomplete");
  }
  const reviewState = validation.ok
    ? await loadValidAdoptionReview(connection.merchantId, job, validation)
    : { ok: Boolean(await GiniAdoptionCompletionReview.findOne({ merchantId: connection.merchantId, adoptionJobId: String(job._id), status: "verified" }).lean()), reason: "adoption_review_required", review: await GiniAdoptionCompletionReview.findOne({ merchantId: connection.merchantId, adoptionJobId: String(job._id) }).sort({ createdAt: -1 }).lean() };
  if (!reviewState.ok) fail("Review the rejected adoption products before recovery.", 409, reviewState.reason);
  const recovered = [];
  for (let index = 0; index < productIds.length; index += 1) {
    const item = await GiniBulkBaselineAdoptionItem.findOne({
      jobId: String(job._id),
      brownstoreProductId: productIds[index],
    }).lean();
    if (!item || item.status !== "rejected") {
      fail("Recovery accepts only rejected items from the preserved adoption job.", 409, "recovery_candidate_not_rejected");
    }
    if (normalizeGiniSku(item.sku) !== normalizeGiniSku(skus[index])) {
      fail("Each recovery product ID must match its preserved SKU.", 409, "adoption_pair_mismatch");
    }
    const existing = await GiniAdoptionRejectedRecovery.findOne({
      merchantId: connection.merchantId,
      sourceJobId: String(job._id),
      brownstoreProductId: String(item.brownstoreProductId),
    }).lean();
    if (existing?.status === "verified") {
      fail("This rejected product was already recovered and verified.", 409, "recovery_already_verified");
    }
    const owner = `rejected_recovery:${job._id}:${item.brownstoreProductId}:${crypto.randomBytes(6).toString("hex")}`;
    const recoveredItem = await withProductWriteLock(
      {
        merchantId: connection.merchantId,
        productId: String(item.brownstoreProductId),
        sku: String(item.sku || ""),
        owner,
        jobId: String(job._id),
      },
      async () => {
        const latest = await GiniAdoptionRejectedRecovery.findOne({
          merchantId: connection.merchantId,
          sourceJobId: String(job._id),
          brownstoreProductId: String(item.brownstoreProductId),
        }).lean();
        if (latest?.status === "verified") {
          fail("This rejected product was already recovered and verified.", 409, "recovery_already_verified");
        }
        let intent = latest || existing;
        if (!intent) {
          try {
            intent = (
              await GiniAdoptionRejectedRecovery.create({
                merchantId: connection.merchantId,
                connectionMerchantId: connection.merchantId,
                sourceJobId: String(job._id),
                reviewId: String(reviewState.review?._id || ""),
                brownstoreProductId: String(item.brownstoreProductId),
                sku: String(item.sku || ""),
                skuNormalized: normalizeGiniSku(item.sku),
                items: [],
                status: "intent",
                stage: "intent_created",
                administratorId: String(administrator.id || ""),
                administratorEmail: String(administrator.email || ""),
                recoveryReason: reason,
                remoteWrites: 0,
              })
            ).toObject();
          } catch (err) {
            if (err?.code === 11000) {
              intent = await GiniAdoptionRejectedRecovery.findOne({
                merchantId: connection.merchantId,
                sourceJobId: String(job._id),
                brownstoreProductId: String(item.brownstoreProductId),
              }).lean();
              if (intent?.status === "verified") {
                fail("This rejected product was already recovered and verified.", 409, "recovery_already_verified");
              }
            } else {
              throw err;
            }
          }
        }
        const live = await inspectGiniBaselineAdoption(item.brownstoreProductId);
        if (live.evidence?.lookupFailed) {
          fail("Remote lookup failed. Failed lookup is never treated as absence.", 409, "failed_remote_lookup");
        }
        if (live.result === "blocked") {
          fail("Fresh live evidence did not verify ownership for this rejected product.", 409, "recovery_ownership_unverified");
        }
        try {
          const persisted = await persistOrReconcileRejectedProduct({ item, live, administrator, intent });
          const verified = await independentlyVerifyLocalPersistence(
            connection.merchantId,
            item.brownstoreProductId,
            live.giniProductId
          );
          maybeCrash("verification");
          const record = {
            brownstoreProductId: String(item.brownstoreProductId),
            sku: String(item.sku || ""),
            skuNormalized: normalizeGiniSku(item.sku),
            giniProductId: String(verified.identity.giniProductId),
            verified: true,
            identityPersisted: true,
            snapshotPersisted: persisted.snapshotPersisted === true || verified.snapshot?.status === "verified",
          };
          if (recoveryAuditFail) {
            recoveryAuditFail = false;
            await GiniAdoptionRejectedRecovery.updateOne(
              { _id: intent._id },
              { $set: { status: "interrupted", lastError: "recovery_audit_failed", stage: "independently_verified" } }
            );
            fail("Recovery audit recording failed after local persistence.", 500, "recovery_audit_failed");
          }
          await GiniAdoptionRejectedRecovery.updateOne(
            { _id: intent._id },
            {
              $set: {
                status: "verified",
                stage: "audit_recorded",
                giniProductId: record.giniProductId,
                items: [record],
                identityPersisted: true,
                snapshotPersisted: record.snapshotPersisted,
                recoveredAt: new Date(),
                lastError: "",
                remoteWrites: 0,
              },
            }
          );
          maybeCrash("audit");
          return record;
        } catch (err) {
          await GiniAdoptionRejectedRecovery.updateOne(
            { _id: intent._id, status: { $ne: "verified" } },
            { $set: { status: "interrupted", lastError: String(err.code || err.message || "recovery_interrupted") } }
          );
          throw err;
        }
      }
    );
    recovered.push(recoveredItem);
  }
  const original = await GiniBulkBaselineAdoption.findById(job._id).lean();
  if (original.status !== "completed_with_issues") {
    fail("The original adoption job changed during recovery.", 409, "adoption_review_invalid");
  }
  return {
    recovery: {
      merchantId: connection.merchantId,
      sourceJobId: String(job._id),
      items: recovered,
      status: "verified",
      remoteWrites: 0,
    },
    remoteWrites: 0,
  };
}

export async function repairPartialRejectedAdoptionPersistence(input = {}, administrator = {}) {
  if (input.confirm !== true) fail("Administrator confirmation is required.", 400, "confirmation_required");
  const reason = String(input.reason || input.repairReason || "").trim();
  if (!reason) fail("A repair reason is required.", 400, "repair_reason_required");
  assertGiniBaselineAdoptionAllowed();
  const connection = await currentConnection();
  if (!connection.merchantId || !connection.connected) {
    fail("Test the Gini connection before repairing rejected adoption persistence.", 409, "not_connected");
  }
  const job = await latestBulkAdoptionJob(connection.merchantId);
  if (!job || job.status !== "completed_with_issues") {
    fail("Partial-persistence repair requires the preserved completed adoption job.", 409, "repair_source_unavailable");
  }
  const productIds = Array.isArray(input.productIds) ? input.productIds.map((id) => String(id || "").trim()).filter(Boolean) : [];
  const skus = Array.isArray(input.skus) ? input.skus.map((sku) => String(sku || "").trim()) : [];
  if (!productIds.length || productIds.length !== skus.length) {
    fail("Select the repair candidates explicitly.", 400, "adoption_scope_required");
  }
  if (productIds.length > 5) fail("A rejected-product repair cannot exceed 5 products.", 409, "adoption_scope_limit");
  const repaired = [];
  for (let index = 0; index < productIds.length; index += 1) {
    const item = await GiniBulkBaselineAdoptionItem.findOne({
      jobId: String(job._id),
      brownstoreProductId: productIds[index],
    }).lean();
    if (!item || item.status !== "rejected") {
      fail("Repair accepts only rejected items from the preserved adoption job.", 409, "repair_candidate_not_rejected");
    }
    if (normalizeGiniSku(item.sku) !== normalizeGiniSku(skus[index])) {
      fail("Each repair product ID must match its preserved SKU.", 409, "adoption_pair_mismatch");
    }
    const owner = `rejected_repair:${job._id}:${item.brownstoreProductId}:${crypto.randomBytes(6).toString("hex")}`;
    const record = await withProductWriteLock(
      {
        merchantId: connection.merchantId,
        productId: String(item.brownstoreProductId),
        sku: String(item.sku || ""),
        owner,
        jobId: String(job._id),
      },
      async () => {
        const live = await inspectGiniBaselineAdoption(item.brownstoreProductId);
        if (live.evidence?.lookupFailed) {
          fail("Remote lookup failed. Failed lookup is never treated as absence.", 409, "failed_remote_lookup");
        }
        if (live.result === "blocked") {
          fail("Fresh live evidence did not verify ownership for this rejected product.", 409, "repair_ownership_unverified");
        }
        const identity = await GiniProductIdentity.findOne({
          merchantId: connection.merchantId,
          brownstoreProductId: String(item.brownstoreProductId),
        }).lean();
        const snapshot = await GiniSyncSnapshot.findOne({
          merchantId: connection.merchantId,
          brownstoreProductId: String(item.brownstoreProductId),
        }).lean();
        if (identity?.giniProductId && live.giniProductId && String(identity.giniProductId) !== String(live.giniProductId)) {
          fail("Persisted identity does not match live ownership.", 409, "repair_ownership_unverified");
        }
        if (snapshot?.giniProductId && live.giniProductId && String(snapshot.giniProductId) !== String(live.giniProductId)) {
          fail("Persisted snapshot does not match live ownership.", 409, "repair_ownership_unverified");
        }
        const repair = await GiniAdoptionRejectedRepair.findOneAndUpdate(
          {
            merchantId: connection.merchantId,
            sourceJobId: String(job._id),
            brownstoreProductId: String(item.brownstoreProductId),
          },
          {
            $set: {
              connectionMerchantId: connection.merchantId,
              sku: String(item.sku || ""),
              skuNormalized: normalizeGiniSku(item.sku),
              giniProductId: String(live.giniProductId || identity?.giniProductId || ""),
              identityFound: Boolean(identity?.giniProductId),
              snapshotFound: snapshot?.status === "verified",
              liveVerified: true,
              status: "verified",
              administratorId: String(administrator.id || ""),
              administratorEmail: String(administrator.email || ""),
              repairReason: reason,
              repairedAt: new Date(),
              remoteWrites: 0,
            },
          },
          { upsert: true, new: true }
        ).lean();
        return repair;
      }
    );
    repaired.push(record);
  }
  const originalItem = await GiniBulkBaselineAdoptionItem.findOne({
    jobId: String(job._id),
    brownstoreProductId: productIds[0],
  }).lean();
  if (originalItem?.status !== "rejected") {
    fail("Repair must not rewrite historical rejection status.", 409, "adoption_review_invalid");
  }
  const originalJob = await GiniBulkBaselineAdoption.findById(job._id).lean();
  if (originalJob.scopeFingerprint !== job.scopeFingerprint || originalJob.status !== "completed_with_issues") {
    fail("Repair must not rewrite historical adoption fingerprints.", 409, "adoption_review_invalid");
  }
  return { repairs: repaired, remoteWrites: 0, reviewRequired: true };
}

export async function resolveAdoptionReadiness(merchantId, preview, snapshot, precomputed = null) {
  const latest = await GiniBulkBaselineAdoption.findOne({ merchantId: String(merchantId) }).sort({ createdAt: -1 }).lean();
  if (!latest) return { required: false, state: "", finishedAt: null };
  const reviewStatus = precomputed || (await getAdoptionCompletionReviewStatus(merchantId));
  if (reviewStatus.adoptionReadinessState === "adoption_incomplete") {
    fail(
      "Baseline adoption must finish before a live catalog Changed Sync campaign can be prepared.",
      409,
      reviewStatus.validation?.reason === "adoption_recovery_unresolved"
        ? "adoption_recovery_unresolved"
        : reviewStatus.validation?.reason === "adoption_partial_persistence"
          ? "adoption_partial_persistence"
          : "adoption_incomplete"
    );
  }
  if (reviewStatus.adoptionReadinessState === "adoption_review_required") {
    fail(
      "Baseline adoption finished with rejected products. Review those rejected items before a live catalog Changed Sync campaign can be prepared. Rejected products are not adopted automatically.",
      409,
      "adoption_review_required"
    );
  }
  if (reviewStatus.adoptionReadinessState === "adoption_review_invalid") {
    fail(
      "The stored adoption review is no longer valid. Review the current rejected products again before Changed Sync.",
      409,
      "adoption_review_invalid"
    );
  }
  const job = reviewStatus.job;
  const reviewTime = reviewStatus.review?.reviewedAt ? new Date(reviewStatus.review.reviewedAt).getTime() : 0;
  const adoptionFinishedAt = job?.finishedAt ? new Date(job.finishedAt).getTime() : 0;
  const freshnessAfter = Math.max(adoptionFinishedAt, reviewTime);
  const previewFinishedAt = preview?.finishedAt ? new Date(preview.finishedAt).getTime() : preview?.createdAt ? new Date(preview.createdAt).getTime() : 0;
  if (!previewFinishedAt || previewFinishedAt < freshnessAfter) {
    fail(
      "A fresh Changed Sync Preview is required after baseline adoption. Pre-adoption preview evidence cannot authorize catalog execution.",
      409,
      "stale_pre_adoption_preview"
    );
  }
  const snapshotTime = snapshot?.fetchedAt
    ? new Date(snapshot.fetchedAt).getTime()
    : snapshot?.createdAt
      ? new Date(snapshot.createdAt).getTime()
      : 0;
  if (!snapshotTime || snapshotTime < freshnessAfter) {
    fail(
      "Fresh catalog evidence is required after baseline adoption. Pre-adoption catalog snapshots cannot authorize catalog execution.",
      409,
      "stale_pre_adoption_catalog"
    );
  }
  return {
    required: true,
    state: "adoption_review_verified",
    adoptionJobId: String(job._id),
    adoptionFinishedAt: job.finishedAt,
    reviewId: reviewStatus.review?._id ? String(reviewStatus.review._id) : "",
  };
}
