import crypto from "node:crypto";
import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniFullSyncPreviewResult } from "../models/GiniFullSyncPreviewResult.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { GiniBaselineAdoption } from "../models/GiniBaselineAdoption.js";
import { GiniBulkBaselineAdoption } from "../models/GiniBulkBaselineAdoption.js";
import { GiniBulkBaselineAdoptionItem } from "../models/GiniBulkBaselineAdoptionItem.js";
import { GiniClientError } from "./giniClient.js";
import { loadPreviewContext, refreshAdoptionInspectionContext } from "./giniFullSyncReadiness.js";
import { completedChangedPreviewForCatalog } from "./giniChangedSyncCampaign.js";
import {
  inspectGiniBaselineAdoption,
  latestAdoptedBaseline,
  persistInspectedBaselineAdoption,
} from "./giniBaselineAdoption.js";
import { ADOPTION_EVIDENCE_VERSION } from "./giniScopedAdoptionEvidence.js";
import { isOperationallyExcludedSku } from "./giniOperationalExclusions.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { evaluateGiniBackupPreflight } from "./giniBackupEvidence.js";
import {
  assertGiniBaselineAdoptionAllowed,
  giniBulkExecutionGateStatus,
} from "./giniBulkExecutionGate.js";
import { effectiveParentSku } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";

export const ADOPTION_PILOT_MAX_PARENT_PRODUCTS = 5;
export const RECOVERY_INVENTORY_CONCURRENCY = 2;
const PAGE_SIZE = 25;
const ACTIVE_STATUSES = ["previewing", "running", "pausing"];
const OPEN_STATUSES = [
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

let worker = null;
let sleepImpl = async () => {};

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function bumpReason(map, reason) {
  const key = String(reason || "unknown");
  map[key] = (map[key] || 0) + 1;
}

export function setGiniBulkBaselineAdoptionSleep(fn) {
  sleepImpl = typeof fn === "function" ? fn : async () => {};
}

export function waitForGiniBulkBaselineAdoption() {
  return worker || Promise.resolve();
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before baseline adoption.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

function publicJob(job) {
  if (!job) {
    return {
      status: "idle",
      phase: "preview",
      scannedCount: 0,
      eligibleCount: 0,
      remoteWrites: 0,
      noRemoteWrite: true,
    };
  }
  return {
    id: String(job._id),
    merchantId: job.merchantId,
    previewJobId: job.previewJobId || "",
    catalogSnapshotId: job.catalogSnapshotId || "",
    sourceAdoptionJobId: job.sourceAdoptionJobId || "",
    predecessorPilotJobId: job.predecessorPilotJobId || "",
    evidenceVersion: job.evidenceVersion || 1,
    phase: job.phase || "preview",
    status: job.status,
    approvalScope: job.approvalScope || {},
    scopeFingerprint: job.scopeFingerprint || "",
    scannedCount: job.scannedCount || 0,
    eligibleCount: job.eligibleCount || 0,
    identityAndSnapshotCount: job.identityAndSnapshotCount || 0,
    identityOnlyCount: job.identityOnlyCount || 0,
    blockedCount: job.blockedCount || 0,
    manualReviewCount: job.manualReviewCount || 0,
    alreadyOwnedCount: job.alreadyOwnedCount || 0,
    adoptedCount: job.adoptedCount || 0,
    rejectedCount: job.rejectedCount || 0,
    remainingCount: job.remainingCount || 0,
    snapshotPersistedCount: job.snapshotPersistedCount || 0,
    identityPersistedCount: job.identityPersistedCount || 0,
    rejectionReasons: job.rejectionReasons || {},
    lastError: job.lastError || "",
    pauseReason: job.pauseReason || "",
    performance: job.performance || {},
    remoteWrites: 0,
    noRemoteWrite: true,
    catalogAuditUsed: false,
    pilotCompletedAt: job.pilotCompletedAt,
    confirmedAt: job.confirmedAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    lastActivityAt: job.lastActivityAt,
    audit: job.audit || [],
    createdAt: job.createdAt,
  };
}

function publicItem(row) {
  return {
    id: String(row._id),
    brownstoreProductId: row.brownstoreProductId,
    sku: row.sku,
    giniProductId: row.giniProductId,
    remoteSku: row.remoteSku,
    localApprovedPrice: row.localApprovedPrice,
    localApprovedStock: row.localApprovedStock,
    remotePrice: row.remotePrice,
    remoteStock: row.remoteStock,
    remoteVisibility: row.remoteVisibility,
    result: row.result,
    blockers: row.blockers || [],
    status: row.status,
    rejectionReason: row.rejectionReason || "",
    identityPersisted: row.identityPersisted === true,
    snapshotPersisted: row.snapshotPersisted === true,
    verifiedAt: row.verifiedAt,
    fingerprint: row.fingerprint,
    evidenceVersion: row.evidenceVersion || 1,
    scopedMappingStamp: row.scopedMappingStamp || "",
    scopedCommissionStamp: row.scopedCommissionStamp || "",
    evidenceDrift: row.evidenceDrift || {},
    evidence: row.evidence || {},
    remoteWrites: 0,
  };
}

async function latestJob(merchantId) {
  return GiniBulkBaselineAdoption.findOne({ merchantId: String(merchantId) }).sort({ createdAt: -1 }).lean();
}

async function appendAudit(jobId, action, administrator = {}, details = {}) {
  await GiniBulkBaselineAdoption.updateOne(
    { _id: jobId },
    {
      $push: {
        audit: {
          at: new Date(),
          action,
          administratorId: String(administrator.id || ""),
          administratorEmail: String(administrator.email || ""),
          details,
        },
      },
      $set: { lastActivityAt: new Date() },
    }
  );
}

function adoptionScopeFingerprint(scope = {}) {
  const pairs = (scope.pairs || [])
    .map((pair) => ({
      productId: String(pair.productId || ""),
      skuNormalized: normalizeGiniSku(pair.skuNormalized || pair.sku),
      fingerprint: String(pair.fingerprint || ""),
      result: String(pair.result || ""),
    }))
    .sort((left, right) => left.productId.localeCompare(right.productId));
  return fingerprintOf({
    mode: scope.mode || "",
    previewJobId: String(scope.previewJobId || ""),
    catalogSnapshotId: String(scope.catalogSnapshotId || ""),
    sourceAdoptionJobId: String(scope.sourceAdoptionJobId || ""),
    evidenceVersion: Number(scope.evidenceVersion || ADOPTION_EVIDENCE_VERSION),
    maxParentProducts: Number(scope.maxParentProducts || 0),
    pairs,
    noRemoteWrite: true,
  });
}

function inspectionItemFields(inspection, live, productId, fallbackSku) {
  return {
    jobId: String(live._id),
    merchantId: live.merchantId,
    previewJobId: live.previewJobId,
    brownstoreProductId: productId,
    sku: inspection.sku || String(fallbackSku || ""),
    skuNormalized: normalizeGiniSku(inspection.sku || fallbackSku),
    giniProductId: inspection.giniProductId || "",
    remoteSku: inspection.remoteSku || "",
    localApprovedPrice: inspection.localApprovedPrice ?? null,
    localApprovedStock: inspection.localApprovedStock ?? null,
    remotePrice: inspection.remotePrice ?? null,
    remoteStock: inspection.remoteStock ?? null,
    remoteVisibility: inspection.remoteVisibility ?? null,
    result: inspection.result || "blocked",
    blockers: inspection.blockers || [],
    fingerprint: inspection.fingerprint || "",
    evidenceVersion: inspection.evidenceVersion || ADOPTION_EVIDENCE_VERSION,
    scopedMappingStamp: inspection.scopedMappingStamp || "",
    scopedCommissionStamp: inspection.scopedCommissionStamp || "",
    sourceFingerprint: inspection.sourceFingerprint || "",
    mappingRevisionStamp: inspection.mappingRevisionStamp || "",
    commissionRevisionStamp: inspection.commissionRevisionStamp || "",
    verifiedAt: inspection.verifiedAt || new Date(),
    evidence: {
      ...(inspection.evidence || {}),
      catalogAuditUsed: false,
      remoteWrites: 0,
    },
    remoteWrites: 0,
  };
}

function cursorFilter(jobId, cursor = {}) {
  const sku = String(cursor.lastSkuNormalized || "");
  const productId = String(cursor.lastBrownstoreProductId || "");
  const base = {
    jobId: String(jobId),
    previewJobId: { $exists: true },
  };
  if (!sku && !productId) return { jobId: String(jobId) };
  return {
    jobId: String(jobId),
    $or: [{ skuNormalized: { $gt: sku } }, { skuNormalized: sku, brownstoreProductId: { $gt: productId } }],
  };
}

async function loadIdentities(merchantId) {
  return GiniProductIdentity.find({ merchantId }).select("brownstoreProductId giniProductId sku").lean();
}

function itemStatusForInspection(inspection) {
  if (inspection.result === "blocked") {
    const manual = (inspection.blockers || []).some((reason) =>
      [
        "ambiguous_remote_match",
        "normalization_collision",
        "identity_owned_by_product",
        "identity_owned_by_remote",
        "duplicate_sku_identity",
        "failed_remote_lookup",
        "remote_sku_mismatch",
        "merchant_mismatch",
      ].includes(reason)
    );
    return manual ? "manual_review" : "blocked";
  }
  return "eligible";
}

async function inspectCandidate(productId, { previewContext, identities, contextHolder }) {
  const inspection = await inspectGiniBaselineAdoption(productId, { previewContext, identities, contextHolder });
  return inspection;
}

async function inspectRecoveryCandidate(productId, { previewContext, contextHolder }) {
  return inspectGiniBaselineAdoption(productId, { previewContext, contextHolder });
}

function emptyInventoryPerformance() {
  return {
    concurrency: RECOVERY_INVENTORY_CONCURRENCY,
    processedCount: 0,
    getRequestCount: 0,
    totalDurationMs: 0,
    rateLimitCount: 0,
    productsPerMinute: 0,
    getRequestsPerProduct: 0,
    averageDurationMs: 0,
    remainingCount: 0,
    estimatedRemainingMs: 0,
    updatedAt: null,
  };
}

function summarizeInventoryPerformance(stats, remainingCount) {
  const processedCount = Number(stats.processedCount || 0);
  const totalDurationMs = Number(stats.totalDurationMs || 0);
  const elapsedMs = Math.max(1, Date.now() - Number(stats.startedAtMs || Date.now()));
  const productsPerMinute = processedCount > 0 ? (processedCount * 60000) / elapsedMs : 0;
  const averageDurationMs = processedCount > 0 ? totalDurationMs / processedCount : 0;
  const remaining = Math.max(0, Number(remainingCount || 0));
  return {
    concurrency: RECOVERY_INVENTORY_CONCURRENCY,
    processedCount,
    getRequestCount: Number(stats.getRequestCount || 0),
    totalDurationMs,
    rateLimitCount: Number(stats.rateLimitCount || 0),
    productsPerMinute: Number(productsPerMinute.toFixed(2)),
    getRequestsPerProduct: processedCount > 0 ? Number((Number(stats.getRequestCount || 0) / processedCount).toFixed(2)) : 0,
    averageDurationMs: Number(averageDurationMs.toFixed(2)),
    remainingCount: remaining,
    estimatedRemainingMs: productsPerMinute > 0 ? Math.round((remaining * 60000) / productsPerMinute) : 0,
    updatedAt: new Date(),
  };
}

async function persistInventoryPerformance(jobId, stats, remainingCount) {
  const performance = summarizeInventoryPerformance(stats, remainingCount);
  await GiniBulkBaselineAdoption.updateOne({ _id: jobId }, { $set: { performance, remainingCount: performance.remainingCount } });
  return performance;
}

async function mapWithConcurrency(items, concurrency, workerFn, shouldStop) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let stopped = false;
  async function run() {
    while (true) {
      if (stopped || (typeof shouldStop === "function" && (await shouldStop()))) {
        stopped = true;
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await workerFn(items[index], index);
      if (results[index]?.stop) stopped = true;
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
  await Promise.all(workers);
  return { results, stopped };
}

async function runPreview(jobId) {
  const merchantId = (await GiniBulkBaselineAdoption.findById(jobId).lean())?.merchantId;
  const previewContext = await refreshAdoptionInspectionContext(
    merchantId,
    await loadPreviewContext(merchantId, { liveDuplicateGroups: true })
  );
  let identities = null;
  while (true) {
    const live = await GiniBulkBaselineAdoption.findById(jobId).lean();
    if (!live) return;
    if (live.cancelRequested) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        { $set: { status: "cancelled", finishedAt: new Date(), lastError: "Adoption preview was cancelled." } }
      );
      return;
    }
    if (live.pauseRequested) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        { $set: { status: "preview_paused", pauseReason: "Adoption preview was paused.", pauseRequested: false } }
      );
      return;
    }
    const rows = await GiniFullSyncPreviewResult.find({
      merchantId: live.merchantId,
      jobId: live.previewJobId,
      remoteComplete: true,
      evaluationFailed: { $ne: true },
      productType: "simple",
      proposedAction: { $nin: ["READY_TO_CREATE_SIMPLE"] },
      ...(live.lastSkuNormalized || live.lastBrownstoreProductId
        ? {
            $or: [
              { skuNormalized: { $gt: live.lastSkuNormalized || "" } },
              {
                skuNormalized: live.lastSkuNormalized || "",
                brownstoreProductId: { $gt: live.lastBrownstoreProductId || "" },
              },
            ],
          }
        : {}),
    })
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .limit(PAGE_SIZE)
      .lean();
    if (!rows.length) {
      const counts = await recountJob(jobId);
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "previewed",
            finishedAt: new Date(),
            lastError: "",
            remainingCount: 0,
            ...counts,
          },
        }
      );
      return;
    }
    if (!identities) identities = await loadIdentities(live.merchantId);
    const rejectionReasons = { ...(live.rejectionReasons || {}) };
    let scanned = 0;
    let eligible = 0;
    let identityAndSnapshot = 0;
    let identityOnly = 0;
    let blocked = 0;
    let manualReview = 0;
    let alreadyOwned = 0;
    for (const row of rows) {
      scanned += 1;
      const productId = String(row.brownstoreProductId);
      const identity = identities.find((entry) => String(entry.brownstoreProductId) === productId) || null;
      const snapshot = await GiniSyncSnapshot.findOne({
        merchantId: live.merchantId,
        brownstoreProductId: productId,
        status: "verified",
      }).lean();
      if (identity?.giniProductId && snapshot && String(snapshot.giniProductId) === String(identity.giniProductId)) {
        alreadyOwned += 1;
        await GiniBulkBaselineAdoptionItem.updateOne(
          { jobId: String(jobId), brownstoreProductId: productId },
          {
            $set: {
              jobId: String(jobId),
              merchantId: live.merchantId,
              previewJobId: live.previewJobId,
              brownstoreProductId: productId,
              sku: String(row.sku || ""),
              skuNormalized: normalizeGiniSku(row.sku),
              giniProductId: identity.giniProductId,
              result: "already_owned",
              status: "already_owned",
              remoteWrites: 0,
            },
          },
          { upsert: true }
        );
        continue;
      }
      let inspection;
      try {
        inspection = await inspectCandidate(productId, { previewContext, identities });
      } catch (err) {
        inspection = {
          merchantId: live.merchantId,
          brownstoreProductId: productId,
          sku: String(row.sku || ""),
          result: "blocked",
          blockers: [err.code || "inspection_failed"],
          fingerprint: "",
          evidence: { lookupFailed: err.code === "lookup_failed" },
        };
      }
      if (inspection.evidence?.remoteReason === "rate_limited" || (inspection.blockers || []).includes("rate_limited")) {
        await GiniBulkBaselineAdoption.updateOne(
          { _id: jobId },
          {
            $set: {
              status: "preview_paused",
              pauseReason: "Gini rate-limited the read-only adoption preview.",
              pauseRequested: false,
              lastError: "",
            },
          }
        );
        return;
      }
      const status = itemStatusForInspection(inspection);
      if (status === "eligible") {
        eligible += 1;
        if (inspection.result === "identity_and_snapshot") identityAndSnapshot += 1;
        if (inspection.result === "identity_only") identityOnly += 1;
      } else if (status === "manual_review") {
        manualReview += 1;
        blocked += 1;
        bumpReason(rejectionReasons, inspection.blockers?.[0] || "manual_review");
      } else {
        blocked += 1;
        bumpReason(rejectionReasons, inspection.blockers?.[0] || "blocked");
      }
      await GiniBulkBaselineAdoptionItem.updateOne(
        { jobId: String(jobId), brownstoreProductId: productId },
        {
          $set: {
            jobId: String(jobId),
            merchantId: live.merchantId,
            previewJobId: live.previewJobId,
            brownstoreProductId: productId,
            sku: inspection.sku || String(row.sku || ""),
            skuNormalized: normalizeGiniSku(inspection.sku || row.sku),
            giniProductId: inspection.giniProductId || "",
            remoteSku: inspection.remoteSku || "",
            localApprovedPrice: inspection.localApprovedPrice ?? null,
            localApprovedStock: inspection.localApprovedStock ?? null,
            remotePrice: inspection.remotePrice ?? null,
            remoteStock: inspection.remoteStock ?? null,
            remoteVisibility: inspection.remoteVisibility ?? null,
            result: inspection.result || "blocked",
            blockers: inspection.blockers || [],
            fingerprint: inspection.fingerprint || "",
            evidenceVersion: inspection.evidenceVersion || ADOPTION_EVIDENCE_VERSION,
            scopedMappingStamp: inspection.scopedMappingStamp || "",
            scopedCommissionStamp: inspection.scopedCommissionStamp || "",
            sourceFingerprint: inspection.sourceFingerprint || "",
            mappingRevisionStamp: inspection.mappingRevisionStamp || "",
            commissionRevisionStamp: inspection.commissionRevisionStamp || "",
            verifiedAt: inspection.verifiedAt || new Date(),
            status,
            rejectionReason: status === "eligible" ? "" : inspection.blockers?.[0] || status,
            evidence: {
              ...(inspection.evidence || {}),
              catalogAuditUsed: false,
              remoteWrites: 0,
            },
            remoteWrites: 0,
          },
        },
        { upsert: true }
      );
    }
    const last = rows[rows.length - 1];
    await GiniBulkBaselineAdoption.updateOne(
      { _id: jobId },
      {
        $inc: {
          scannedCount: scanned,
          eligibleCount: eligible,
          identityAndSnapshotCount: identityAndSnapshot,
          identityOnlyCount: identityOnly,
          blockedCount: blocked,
          manualReviewCount: manualReview,
          alreadyOwnedCount: alreadyOwned,
        },
        $set: {
          lastSkuNormalized: last.skuNormalized || "",
          lastBrownstoreProductId: String(last.brownstoreProductId),
          rejectionReasons,
          heartbeatAt: new Date(),
          lastActivityAt: new Date(),
        },
      }
    );
    await sleepImpl();
  }
}

async function recountJob(jobId) {
  const match = { jobId: String(jobId) };
  const [eligibleCount, identityAndSnapshotCount, identityOnlyCount, blockedCount, manualReviewCount, alreadyOwnedCount, adoptedCount, rejectedCount] =
    await Promise.all([
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, status: "eligible" }),
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, result: "identity_and_snapshot", status: { $in: ["eligible", "pending", "adopted"] } }),
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, result: "identity_only", status: { $in: ["eligible", "pending", "adopted"] } }),
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, status: { $in: ["blocked", "manual_review"] } }),
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, status: "manual_review" }),
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, status: "already_owned" }),
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, status: "adopted" }),
      GiniBulkBaselineAdoptionItem.countDocuments({ ...match, status: "rejected" }),
    ]);
  return {
    eligibleCount,
    identityAndSnapshotCount,
    identityOnlyCount,
    blockedCount,
    manualReviewCount,
    alreadyOwnedCount,
    adoptedCount,
    rejectedCount,
  };
}

async function adoptOneItem(job, item, administrator) {
  const owner = `bulk_baseline_adopt:${item.brownstoreProductId}`;
  const claimed = await GiniBulkBaselineAdoptionItem.findOneAndUpdate(
    { _id: item._id, status: { $in: ["pending", "processing"] } },
    { $set: { status: "processing" } },
    { new: true }
  );
  if (!claimed) return { ok: false, skipped: true, reason: "adoption_item_not_pending" };
  await acquireGiniProductWriteLock({
    merchantId: job.merchantId,
    brownstoreProductId: claimed.brownstoreProductId,
    sku: claimed.sku,
    owner,
  });
  try {
    const previewContext = await refreshAdoptionInspectionContext(
      job.merchantId,
      await loadPreviewContext(job.merchantId, { liveDuplicateGroups: true })
    );
    const identities = await loadIdentities(job.merchantId);
    const persisted = await persistInspectedBaselineAdoption({
      expected: claimed,
      administrator,
      createdAt: job.createdAt,
      inspectOptions: { previewContext, identities },
      persistAdoptionRecord: true,
    });
    await GiniBulkBaselineAdoptionItem.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: "adopted",
          identityPersisted: true,
          snapshotPersisted: persisted.snapshotPersisted === true,
          baselineAdoptionId: String(persisted.adoptionRecord?._id || ""),
          verifiedAt: persisted.live.verifiedAt,
          remotePrice: persisted.live.remotePrice,
          remoteStock: persisted.live.remoteStock,
          remoteVisibility: persisted.live.remoteVisibility,
          remoteWrites: 0,
          rejectionReason: "",
        },
      }
    );
    return { ok: true, snapshotPersisted: persisted.snapshotPersisted === true };
  } catch (err) {
    if (err.code === "rate_limited") {
      await GiniBulkBaselineAdoptionItem.updateOne(
        { _id: claimed._id },
        { $set: { status: "pending", rejectionReason: "", remoteWrites: 0 } }
      );
      return { ok: false, rateLimited: true, reason: "rate_limited" };
    }
    await GiniBulkBaselineAdoptionItem.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: "rejected",
          rejectionReason: err.code || "adoption_failed",
          evidenceDrift: err.details && typeof err.details === "object" ? err.details : {},
          remoteWrites: 0,
        },
      }
    );
    return { ok: false, reason: err.code || "adoption_failed" };
  } finally {
    await releaseGiniProductWriteLock({
      merchantId: job.merchantId,
      brownstoreProductId: claimed.brownstoreProductId,
      owner,
    });
  }
}

async function runAdoption(jobId) {
  while (true) {
    const live = await GiniBulkBaselineAdoption.findById(jobId).lean();
    if (!live) return;
    if (live.cancelRequested) {
      await GiniBulkBaselineAdoptionItem.updateMany(
        { jobId: String(jobId), status: { $in: ["pending", "processing"] } },
        { $set: { status: "skipped", rejectionReason: "cancelled" } }
      );
      const counts = await recountJob(jobId);
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "cancelled",
            finishedAt: new Date(),
            lastError: "Baseline adoption was cancelled.",
            remainingCount: 0,
            ...counts,
          },
        }
      );
      return;
    }
    if (live.pauseRequested) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        { $set: { status: "paused", pauseReason: "Baseline adoption was paused.", pauseRequested: false } }
      );
      return;
    }
    const item = await GiniBulkBaselineAdoptionItem.findOne({
      jobId: String(jobId),
      status: { $in: ["pending", "processing"] },
    }).sort({ skuNormalized: 1, brownstoreProductId: 1 });
    if (!item) {
      const counts = await recountJob(jobId);
      const issues = (counts.rejectedCount || 0) > 0;
      const nextStatus = issues ? "completed_with_issues" : "completed";
      const updates = {
        status: live.phase === "adoption_pilot" && !issues ? "completed" : nextStatus,
        finishedAt: new Date(),
        remainingCount: 0,
        lastError: "",
        ...counts,
      };
      if (live.phase === "adoption_pilot" && !issues) {
        updates.pilotCompletedAt = new Date();
        updates.status = "completed";
      }
      if (live.phase === "adoption_pilot" && issues) {
        updates.status = "completed_with_issues";
      }
      await GiniBulkBaselineAdoption.updateOne({ _id: jobId }, { $set: updates });
      return;
    }
    const result = await adoptOneItem(live, item, {
      id: live.administratorId,
      email: live.administratorEmail,
    });
    if (result.rateLimited) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "paused",
            pauseReason: "Gini rate-limited baseline adoption. Resume after Retry-After expires.",
            pauseRequested: false,
            lastError: "",
          },
        }
      );
      return;
    }
    if (result.skipped) continue;
    const rejectionReasons = { ...(live.rejectionReasons || {}) };
    if (!result.ok) bumpReason(rejectionReasons, result.reason);
    await GiniBulkBaselineAdoption.updateOne(
      { _id: jobId },
      {
        $inc: {
          adoptedCount: result.ok ? 1 : 0,
          rejectedCount: result.ok ? 0 : 1,
          remainingCount: -1,
          identityPersistedCount: result.ok ? 1 : 0,
          snapshotPersistedCount: result.ok && result.snapshotPersisted ? 1 : 0,
        },
        $set: {
          rejectionReasons,
          heartbeatAt: new Date(),
          lastActivityAt: new Date(),
        },
      }
    );
    await sleepImpl();
  }
}

function startWorker(jobId, runner) {
  if (worker) fail("A baseline adoption job is already running.", 409, "adoption_job_running");
  worker = runner(jobId)
    .catch(async (err) => {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "failed",
            lastError: sanitizeGiniText(err?.message || "Baseline adoption failed."),
            finishedAt: new Date(),
          },
        }
      );
    })
    .finally(() => {
      worker = null;
    });
}

async function listCollectionIndexes(model) {
  try {
    return await model.collection.indexes();
  } catch (err) {
    if (err?.code === 26 || err?.codeName === "NamespaceNotFound") return [];
    throw err;
  }
}

function sameIndexKeys(actual = {}, expected = {}) {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key, index) => actualKeys[index] === key && Number(actual[key]) === Number(expected[key]));
}

export async function evaluateGiniBulkAdoptionIndexPreflight() {
  const required = [
    { model: GiniBulkBaselineAdoption, keys: { merchantId: 1, createdAt: -1 }, unique: false },
    { model: GiniBulkBaselineAdoptionItem, keys: { jobId: 1, brownstoreProductId: 1 }, unique: true },
    { model: GiniProductIdentity, keys: { merchantId: 1, brownstoreProductId: 1 }, unique: true },
    { model: GiniProductIdentity, keys: { merchantId: 1, giniProductId: 1 }, unique: true },
    { model: GiniSyncSnapshot, keys: { merchantId: 1, brownstoreProductId: 1 }, unique: true },
    { model: GiniBaselineAdoption, keys: { merchantId: 1, brownstoreProductId: 1, createdAt: -1 }, unique: false },
  ];
  const missing = [];
  for (const row of required) {
    const indexes = await listCollectionIndexes(row.model);
    const match = indexes.find((index) => sameIndexKeys(index.key, row.keys));
    if (!match || Boolean(match.unique) !== Boolean(row.unique)) {
      missing.push({
        collection: row.model.collection.collectionName,
        keys: row.keys,
        unique: row.unique,
      });
    }
  }
  if (missing.length) {
    return {
      ok: false,
      blocker: "required_index_missing",
      message: "A required baseline-adoption safety index is missing. Persistence stays blocked.",
      missing,
    };
  }
  return { ok: true, blocker: "", message: "Required baseline-adoption safety indexes are present.", missing: [] };
}

async function assertAdoptionPersistenceReady(merchantId) {
  assertGiniBaselineAdoptionAllowed();
  const backup = await evaluateGiniBackupPreflight(merchantId);
  if (!backup.ok) fail(backup.message, 409, backup.blocker);
  const indexes = await evaluateGiniBulkAdoptionIndexPreflight();
  if (!indexes.ok) fail(indexes.message, 409, indexes.blocker);
  return { backup, indexes };
}

export async function getGiniBulkBaselineAdoptionStatus() {
  const merchant = await currentMerchant().catch(() => null);
  const gate = giniBulkExecutionGateStatus();
  if (!merchant?.merchantId) return { job: publicJob(null), gate, backup: null };
  let job = await GiniBulkBaselineAdoption.findOne({ merchantId: String(merchant.merchantId) })
    .select("-approvalScope.pairs")
    .sort({ createdAt: -1 })
    .lean();
  const scopeSize = Math.max(
    Number(job?.remainingCount || 0),
    Number(job?.eligibleCount || 0),
    Number(job?.adoptedCount || 0) + Number(job?.rejectedCount || 0),
    Number(job?.scannedCount || 0)
  );
  if (job && (job.phase !== "adoption_bulk" || scopeSize <= 20)) {
    job = await latestJob(merchant.merchantId);
  }
  const backup = await evaluateGiniBackupPreflight(merchant.merchantId);
  const { getAdoptionCompletionReviewStatus, loadRejectedAdoptionExclusions } = await import("./giniAdoptionCompletionReview.js");
  const { catalogReadinessStatus } = await import("./giniCatalogCanaryAuthorization.js");
  const review = await getAdoptionCompletionReviewStatus(merchant.merchantId);
  const exclusions = await loadRejectedAdoptionExclusions(merchant.merchantId);
  const catalogReadiness = await catalogReadinessStatus(merchant.merchantId, review);
  const validationOk = review.validation?.ok === true;
  return {
    job: publicJob(job),
    gate,
    backup,
    review: {
      adoptionReadinessState: review.adoptionReadinessState,
      changedSyncReadinessState: catalogReadiness.adoptionReadinessState || review.adoptionReadinessState,
      reviewRequired: review.reviewRequired === true,
      reviewId: review.review?._id ? String(review.review._id) : "",
      reviewedAt: review.review?.reviewedAt || null,
      reviewReason: review.review?.reviewReason || "",
      approvedCount: validationOk ? review.validation?.approvedCount || 0 : null,
      adoptedCount: validationOk ? review.validation?.adoptedCount || 0 : null,
      rejectedCount: validationOk ? review.validation?.rejectedCount || 0 : null,
      remainingCount: validationOk ? review.validation?.remainingCount || 0 : null,
      unverifiedApprovedCount: job?.approvalScope?.pairs?.length || job?.eligibleCount || 0,
      unverifiedAdoptedCount: job?.adoptedCount || 0,
      unverifiedRejectedCount: job?.rejectedCount || 0,
      unverifiedRemainingCount: job?.remainingCount || 0,
      countersVerified: validationOk,
      rejectedByReason: review.rejectedByReason || {},
      excludedSkus: [...exclusions.skus],
      validationOk,
      validationReason: review.validation?.reason || "",
      repairRequired: review.repairRequired === true || review.validation?.reason === "adoption_partial_persistence",
      blockingReason: review.validation?.ok === true ? review.adoptionReadinessState : review.validation?.reason || review.adoptionReadinessState,
      scopeFingerprint: review.job?.scopeFingerprint || review.job?.approvalScope?.scopeFingerprint || "",
      adoptionJobId: review.job?._id ? String(review.job._id) : "",
    },
  };
}

export async function listGiniBulkBaselineAdoptionItems(query = {}) {
  const merchant = await currentMerchant();
  const job = query.jobId
    ? await GiniBulkBaselineAdoption.findOne({ _id: query.jobId, merchantId: merchant.merchantId }).lean()
    : await latestJob(merchant.merchantId);
  if (!job) return { items: [], pagination: { page: 1, limit: 25, total: 0, pages: 0 } };
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 25));
  const filter = { jobId: String(job._id) };
  if (query.status) filter.status = String(query.status);
  if (query.q) {
    filter.$or = [{ sku: new RegExp(String(query.q).trim(), "i") }, { brownstoreProductId: String(query.q).trim() }];
  }
  const total = await GiniBulkBaselineAdoptionItem.countDocuments(filter);
  const rows = await GiniBulkBaselineAdoptionItem.find(filter)
    .sort({ skuNormalized: 1, brownstoreProductId: 1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();
  return {
    items: rows.map(publicItem),
    pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit) || 1) },
  };
}

export async function startGiniBulkBaselineAdoptionPreview(administrator = {}) {
  const merchant = await currentMerchant();
  if (!merchant.connected) fail("Test the Gini connection before baseline adoption.", 409, "not_connected");
  const open = await GiniBulkBaselineAdoption.findOne({
    merchantId: merchant.merchantId,
    status: { $in: OPEN_STATUSES },
  }).lean();
  if (open && ACTIVE_STATUSES.includes(open.status)) {
    fail("A baseline adoption job is already running.", 409, "adoption_job_running");
  }
  const { preview, snapshot } = await completedChangedPreviewForCatalog(merchant.merchantId);
  if (open && ["previewed", "prepared", "confirmed", "paused", "interrupted", "preview_paused"].includes(open.status)) {
    await GiniBulkBaselineAdoption.updateOne(
      { _id: open._id },
      { $set: { status: "cancelled", lastError: "Superseded by a new adoption preview.", finishedAt: new Date() } }
    );
  }
  const created = await GiniBulkBaselineAdoption.create({
    merchantId: merchant.merchantId,
    merchantName: merchant.merchantName,
    previewJobId: String(preview._id),
    catalogSnapshotId: String(snapshot._id),
    phase: "preview",
    status: "previewing",
    evidenceVersion: ADOPTION_EVIDENCE_VERSION,
    remoteWrites: 0,
    noRemoteWrite: true,
    catalogAuditUsed: false,
    startedAt: new Date(),
    heartbeatAt: new Date(),
    lastActivityAt: new Date(),
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    audit: [
      {
        at: new Date(),
        action: "preview_started",
        administratorId: String(administrator.id || ""),
        administratorEmail: String(administrator.email || ""),
        details: { previewJobId: String(preview._id), catalogSnapshotId: String(snapshot._id) },
      },
    ],
  });
  startWorker(created._id, runPreview);
  return { job: publicJob(created.toObject()) };
}

export async function pauseGiniBulkBaselineAdoption() {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job || !ACTIVE_STATUSES.includes(job.status)) fail("No running adoption job can be paused.", 409, "adoption_not_running");
  await GiniBulkBaselineAdoption.updateOne({ _id: job._id }, { $set: { pauseRequested: true, status: job.status === "previewing" ? "previewing" : "pausing" } });
  await appendAudit(job._id, "pause_requested");
  return getGiniBulkBaselineAdoptionStatus();
}

export async function resumeGiniBulkBaselineAdoption(administrator = {}) {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job) fail("No adoption job is available to resume.", 404, "missing_adoption_job");
  if (
    job.status === "preview_paused" ||
    (job.status === "interrupted" && ["preview", "recovery_preview", "recovery_inventory"].includes(job.phase))
  ) {
    await GiniBulkBaselineAdoption.updateOne(
      { _id: job._id },
      { $set: { status: "previewing", pauseRequested: false, pauseReason: "", lastError: "" } }
    );
    await appendAudit(job._id, "preview_resumed", administrator);
    const runner =
      job.phase === "recovery_preview"
        ? runRecoveryPreview
        : job.phase === "recovery_inventory"
          ? runRecoveryInventory
          : runPreview;
    startWorker(job._id, runner);
    return getGiniBulkBaselineAdoptionStatus();
  }
  if (!["paused", "interrupted"].includes(job.status)) fail("This adoption job cannot be resumed.", 409, "adoption_not_paused");
  if (!job.approvalScope?.scopeFingerprint || job.scopeFingerprint !== adoptionScopeFingerprint(job.approvalScope)) {
    fail("The frozen adoption scope changed after approval.", 409, "adoption_scope_changed");
  }
  await assertAdoptionPersistenceReady(merchant.merchantId);
  await GiniBulkBaselineAdoptionItem.updateMany(
    { jobId: String(job._id), status: "processing" },
    { $set: { status: "pending" } }
  );
  await GiniBulkBaselineAdoption.updateOne(
    { _id: job._id },
    { $set: { status: "running", pauseRequested: false, pauseReason: "", lastError: "" } }
  );
  await appendAudit(job._id, "adoption_resumed", administrator);
  startWorker(job._id, runAdoption);
  return getGiniBulkBaselineAdoptionStatus();
}

export async function cancelGiniBulkBaselineAdoption(administrator = {}) {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job) fail("No adoption job is available to cancel.", 404, "missing_adoption_job");
  if (ACTIVE_STATUSES.includes(job.status) || job.status === "pausing") {
    await GiniBulkBaselineAdoption.updateOne({ _id: job._id }, { $set: { cancelRequested: true } });
    await appendAudit(job._id, "cancel_requested", administrator);
    return getGiniBulkBaselineAdoptionStatus();
  }
  if (["previewed", "prepared", "confirmed", "paused", "preview_paused", "interrupted"].includes(job.status)) {
    await GiniBulkBaselineAdoption.updateOne(
      { _id: job._id },
      { $set: { status: "cancelled", finishedAt: new Date(), lastError: "Baseline adoption was cancelled." } }
    );
    await appendAudit(job._id, "cancelled", administrator);
    return getGiniBulkBaselineAdoptionStatus();
  }
  fail("This adoption job cannot be cancelled.", 409, "adoption_not_cancellable");
}

async function requirePreviewedJob(merchantId) {
  const job = await latestJob(merchantId);
  if (!job || job.status !== "previewed") {
    fail("Run a completed read-only adoption preview before approving a scope.", 409, "adoption_preview_required");
  }
  return job;
}

function listedStrings(values = []) {
  return (values || []).map((value) => String(value || "").trim()).filter(Boolean);
}

async function freezeScope(job, { mode, productIds, skus, maxParentProducts }) {
  if (productIds.length !== skus.length) {
    fail("Each approved product ID must have a matching SKU.", 400, "adoption_scope_mismatch");
  }
  if (!productIds.length) fail("Select at least one eligible product.", 400, "adoption_scope_required");
  if (productIds.length > maxParentProducts) {
    fail(`This adoption scope cannot exceed ${maxParentProducts} products.`, 409, "adoption_scope_limit");
  }
  if (new Set(productIds).size !== productIds.length) fail("The frozen adoption scope cannot contain duplicate product IDs.", 409, "adoption_duplicate_product");
  const skuNormalized = skus.map((sku) => normalizeGiniSku(sku));
  if (skuNormalized.some((sku) => !sku) || new Set(skuNormalized).size !== skuNormalized.length) {
    fail("The frozen adoption scope cannot contain duplicate normalized SKUs.", 409, "adoption_duplicate_sku");
  }
  const pairs = [];
  for (let index = 0; index < productIds.length; index += 1) {
    const productId = productIds[index];
    const sku = skus[index];
    if (isOperationallyExcludedSku(sku)) fail(`SKU ${sku} is excluded from baseline adoption.`, 409, "operational_sku_excluded");
    const product = await Product.findById(productId).lean();
    if (!product) fail("An approved adoption product is missing.", 409, "adoption_product_missing");
    if (normalizeGiniSku(effectiveParentSku(product)) !== skuNormalized[index]) {
      fail("Each approved product ID must match its actual normalized SKU.", 409, "adoption_pair_mismatch");
    }
    const item = await GiniBulkBaselineAdoptionItem.findOne({
      jobId: String(job._id),
      brownstoreProductId: productId,
    }).lean();
    if (!item || item.status !== "eligible") {
      fail("An approved product is not eligible in the current adoption preview.", 409, "adoption_candidate_ineligible");
    }
    if (normalizeGiniSku(item.sku) !== skuNormalized[index]) {
      fail("Each approved product ID must match its preview SKU.", 409, "adoption_pair_mismatch");
    }
    pairs.push({
      productId,
      sku,
      skuNormalized: skuNormalized[index],
      fingerprint: item.fingerprint,
      result: item.result,
      giniProductId: item.giniProductId,
    });
  }
  const scope = {
    mode,
    previewJobId: job.previewJobId,
    catalogSnapshotId: job.catalogSnapshotId,
    productIds,
    skus,
    skuNormalized,
    pairs,
    maxParentProducts,
    sourceAdoptionJobId: String(job.sourceAdoptionJobId || ""),
    evidenceVersion: Number(job.evidenceVersion || ADOPTION_EVIDENCE_VERSION),
    noRemoteWrite: true,
    requireLiveRevalidation: true,
    catalogAuditUsed: false,
  };
  scope.scopeFingerprint = adoptionScopeFingerprint(scope);
  return scope;
}

export async function prepareGiniBulkBaselineAdoptionPilot(input = {}, administrator = {}) {
  const merchant = await currentMerchant();
  const job = await requirePreviewedJob(merchant.merchantId);
  const productIds = listedStrings(input.productIds);
  const skus = listedStrings(input.skus);
  const scope = await freezeScope(job, {
    mode: "adoption_pilot",
    productIds,
    skus,
    maxParentProducts: ADOPTION_PILOT_MAX_PARENT_PRODUCTS,
  });
  await GiniBulkBaselineAdoptionItem.updateMany({ jobId: String(job._id), status: "eligible" }, { $set: { status: "eligible" } });
  await GiniBulkBaselineAdoption.updateOne(
    { _id: job._id },
    {
      $set: {
        phase: "adoption_pilot",
        status: "prepared",
        approvalScope: scope,
        scopeFingerprint: scope.scopeFingerprint,
        remainingCount: scope.pairs.length,
        lastError: "",
      },
    }
  );
  await appendAudit(job._id, "pilot_prepared", administrator, { count: scope.pairs.length, scopeFingerprint: scope.scopeFingerprint });
  return getGiniBulkBaselineAdoptionStatus();
}

export async function prepareGiniBulkBaselineAdoptionBulk(input = {}, administrator = {}) {
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job) fail("Run a completed read-only adoption preview before bulk adoption.", 409, "adoption_preview_required");
  const previousPilot = await latestCompletedAdoptionPilot(merchant.merchantId);
  const samePreviewPilot = previousPilot && String(previousPilot.previewJobId) === String(job.previewJobId);
  if (!samePreviewPilot) {
    fail("A separately approved adoption pilot of at most 5 products must complete before bulk adoption.", 409, "adoption_pilot_required");
  }
  if (
    previousPilot.sourceAdoptionJobId &&
    !(job.phase === "recovery_inventory" && job.status === "previewed" && String(job.sourceAdoptionJobId) === String(previousPilot.sourceAdoptionJobId))
  ) {
    fail(
      "Revalidate the preserved candidate inventory with fresh scoped evidence before bulk recovery.",
      409,
      "recovery_inventory_required"
    );
  }
  const working = previousPilot.sourceAdoptionJobId ? job : previousPilot;
  await assertPilotSuccessfullyVerified(previousPilot);
  const eligible = await GiniBulkBaselineAdoptionItem.find({
    jobId: String(working._id),
    status: "eligible",
  })
    .sort({ skuNormalized: 1, brownstoreProductId: 1 })
    .lean();
  const requestedIds = listedStrings(input.productIds);
  let selected = requestedIds.length
    ? eligible.filter((item) => requestedIds.includes(String(item.brownstoreProductId)))
    : eligible;
  if (previousPilot.sourceAdoptionJobId) {
    const kept = [];
    for (const item of selected) {
      const existing = await classifyExistingMerchantAdoption(merchant.merchantId, item.brownstoreProductId, item.sku);
      if (existing.conflict) {
        fail(
          "A previously adopted product has conflicting identity ownership. Bulk recovery stays blocked.",
          409,
          "recovery_identity_conflict"
        );
      }
      if (existing.adopted) continue;
      kept.push(item);
    }
    selected = kept;
  }
  if (!selected.length) fail("No eligible legacy products remain for bulk adoption.", 409, "no_eligible_adoption_products");
  const scope = await freezeScope(working, {
    mode: "adoption_bulk",
    productIds: selected.map((item) => String(item.brownstoreProductId)),
    skus: selected.map((item) => String(item.sku || "")),
    maxParentProducts: Math.max(selected.length, 1),
  });
  await GiniBulkBaselineAdoption.updateOne(
    { _id: working._id },
    {
      $set: {
        phase: "adoption_bulk",
        status: "prepared",
        approvalScope: scope,
        scopeFingerprint: scope.scopeFingerprint,
        remainingCount: scope.pairs.length,
        rejectedCount: 0,
        lastError: "",
        finishedAt: null,
      },
    }
  );
  await appendAudit(working._id, "bulk_prepared", administrator, {
    count: scope.pairs.length,
    scopeFingerprint: scope.scopeFingerprint,
  });
  return getGiniBulkBaselineAdoptionStatus();
}

function assertAdoptionConfirmations(input = {}) {
  if (input.confirm !== true) fail("Administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeNoRemoteWrite !== true) {
    fail("Confirm that no remote Gini product update will occur.", 400, "no_remote_write_acknowledgment_required");
  }
  if (input.acknowledgeLocalPersistenceOnly !== true) {
    fail("Confirm that this action persists local identity evidence only.", 400, "local_persistence_acknowledgment_required");
  }
  if (input.acknowledgeApprovedScope !== true) {
    fail("Confirm the immutable approved adoption scope.", 400, "approved_scope_acknowledgment_required");
  }
}

export async function confirmGiniBulkBaselineAdoption(input = {}, administrator = {}) {
  assertAdoptionConfirmations(input);
  const merchant = await currentMerchant();
  const job = await latestJob(merchant.merchantId);
  if (!job || job.status !== "prepared") fail("Prepare an adoption scope before confirmation.", 409, "adoption_not_prepared");
  if (!job.approvalScope?.scopeFingerprint || job.scopeFingerprint !== adoptionScopeFingerprint(job.approvalScope)) {
    fail("The frozen adoption scope changed after preparation.", 409, "adoption_scope_changed");
  }
  if (!input.scopeFingerprint || String(input.scopeFingerprint) !== String(job.scopeFingerprint)) {
    fail("The approved adoption scope fingerprint does not match.", 409, "adoption_scope_changed");
  }
  const pairs = job.approvalScope.pairs || [];
  await GiniBulkBaselineAdoptionItem.updateMany(
    { jobId: String(job._id), brownstoreProductId: { $in: pairs.map((pair) => pair.productId) } },
    { $set: { status: "pending" } }
  );
  await GiniBulkBaselineAdoption.updateOne(
    { _id: job._id },
    {
      $set: {
        status: "confirmed",
        confirmedAt: new Date(),
        remainingCount: pairs.length,
        administratorId: String(administrator.id || job.administratorId || ""),
        administratorEmail: String(administrator.email || job.administratorEmail || ""),
      },
    }
  );
  await appendAudit(job._id, "scope_confirmed", administrator, {
    mode: job.approvalScope.mode,
    count: pairs.length,
    scopeFingerprint: job.scopeFingerprint,
  });
  return getGiniBulkBaselineAdoptionStatus();
}

export async function startGiniBulkBaselineAdoption(input = {}, administrator = {}) {
  const merchant = await currentMerchant();
  const job = input.jobId
    ? await GiniBulkBaselineAdoption.findOne({ _id: input.jobId, merchantId: merchant.merchantId }).lean()
    : await latestJob(merchant.merchantId);
  if (!job || job.status !== "confirmed") fail("Confirm the immutable adoption scope before starting.", 409, "adoption_not_confirmed");
  if (input.confirm !== true) fail("Administrator confirmation is required before Start.", 400, "confirmation_required");
  if (job.scopeFingerprint !== adoptionScopeFingerprint(job.approvalScope || {})) {
    fail("The frozen adoption scope changed after confirmation.", 409, "adoption_scope_changed");
  }
  await assertAdoptionPersistenceReady(merchant.merchantId);
  await GiniBulkBaselineAdoption.updateOne(
    { _id: job._id },
    { $set: { status: "running", startedAt: new Date(), lastError: "", cancelRequested: false, pauseRequested: false } }
  );
  await appendAudit(job._id, "adoption_started", administrator, { mode: job.approvalScope?.mode, remoteWrites: 0 });
  startWorker(job._id, runAdoption);
  return getGiniBulkBaselineAdoptionStatus();
}

export async function markInterruptedGiniBulkBaselineAdoptions() {
  const running = await GiniBulkBaselineAdoption.find({ status: { $in: ["previewing", "running", "pausing"] } })
    .select("_id")
    .lean();
  await GiniBulkBaselineAdoption.updateMany(
    { status: { $in: ["previewing", "running", "pausing"] } },
    { $set: { status: "interrupted", lastError: "Baseline adoption was interrupted.", pauseRequested: false } }
  );
  if (running.length) {
    await GiniBulkBaselineAdoptionItem.updateMany(
      { jobId: { $in: running.map((row) => String(row._id)) }, status: "processing" },
      { $set: { status: "pending" } }
    );
  }
}

export async function latestCompletedAdoptionPilot(merchantId) {
  return GiniBulkBaselineAdoption.findOne({
    merchantId: String(merchantId),
    phase: "adoption_pilot",
    status: "completed",
    pilotCompletedAt: { $ne: null },
    rejectedCount: 0,
  })
    .sort({ createdAt: -1 })
    .lean();
}

async function assertPilotSuccessfullyVerified(pilot) {
  if (!pilot || pilot.status !== "completed" || !pilot.pilotCompletedAt || (pilot.rejectedCount || 0) > 0) {
    fail("Bulk adoption requires a successfully verified 5-product adoption pilot.", 409, "adoption_pilot_required");
  }
  if (pilot.sourceAdoptionJobId && ((pilot.adoptedCount || 0) !== 5 || (pilot.remoteWrites || 0) !== 0)) {
    fail("Bulk recovery requires a successful replacement 5-product pilot.", 409, "adoption_pilot_required");
  }
  const pairs = pilot.approvalScope?.pairs || [];
  if (!pairs.length || pairs.length > ADOPTION_PILOT_MAX_PARENT_PRODUCTS) {
    fail("Bulk adoption requires a successfully verified 5-product adoption pilot.", 409, "adoption_pilot_required");
  }
  if ((pilot.adoptedCount || 0) !== pairs.length) {
    fail("The adoption pilot is not fully verified.", 409, "adoption_pilot_unverified");
  }
  for (const pair of pairs) {
    const identity = await GiniProductIdentity.findOne({
      merchantId: pilot.merchantId,
      brownstoreProductId: String(pair.productId),
    }).lean();
    if (!identity || String(identity.giniProductId) !== String(pair.giniProductId || identity.giniProductId)) {
      fail("The adoption pilot identity evidence is incomplete.", 409, "adoption_pilot_unverified");
    }
    const adopted = await GiniBaselineAdoption.findOne({
      merchantId: pilot.merchantId,
      brownstoreProductId: String(pair.productId),
      status: "adopted",
    })
      .sort({ adoptedAt: -1 })
      .lean();
    if (!adopted || String(adopted.giniProductId) !== String(identity.giniProductId)) {
      fail("The adoption pilot baseline evidence is incomplete.", 409, "adoption_pilot_unverified");
    }
    if (pair.result === "identity_and_snapshot") {
      const snapshot = await GiniSyncSnapshot.findOne({
        merchantId: pilot.merchantId,
        brownstoreProductId: String(pair.productId),
        status: "verified",
      }).lean();
      if (!snapshot || String(snapshot.giniProductId) !== String(identity.giniProductId)) {
        fail("The adoption pilot verified snapshot is missing.", 409, "adoption_pilot_unverified");
      }
    }
  }
}

async function assertNoActiveAdoptionJob(merchantId, { allowJobId = "" } = {}) {
  const open = await GiniBulkBaselineAdoption.findOne({
    merchantId,
    status: { $in: OPEN_STATUSES },
  }).lean();
  if (open && ACTIVE_STATUSES.includes(open.status)) {
    fail("A baseline adoption job is already running.", 409, "adoption_job_running");
  }
  if (
    open &&
    String(open._id) !== String(allowJobId || "") &&
    ["previewed", "prepared", "confirmed", "paused", "interrupted", "preview_paused"].includes(open.status)
  ) {
    await GiniBulkBaselineAdoption.updateOne(
      { _id: open._id },
      { $set: { status: "cancelled", lastError: "Superseded by a new adoption recovery job.", finishedAt: new Date() } }
    );
  }
}

function failedPilotScopeIds(job) {
  const fromPairs = (job?.approvalScope?.pairs || []).map((pair) => String(pair.productId || ""));
  const fromIds = (job?.approvalScope?.productIds || []).map((id) => String(id || ""));
  return new Set([...fromPairs, ...fromIds].filter(Boolean));
}

async function classifyExistingMerchantAdoption(merchantId, productId, sku) {
  const adoption = await latestAdoptedBaseline(merchantId, productId);
  if (!adoption) return { adopted: false, conflict: false, reason: "" };
  if (!["identity_only", "identity_and_snapshot"].includes(adoption.result)) {
    return { adopted: true, conflict: true, reason: "adopted_result_invalid" };
  }
  const identity = await GiniProductIdentity.findOne({
    merchantId: String(merchantId),
    brownstoreProductId: String(productId),
  }).lean();
  if (!identity?.giniProductId) {
    return { adopted: true, conflict: true, reason: "adopted_identity_missing" };
  }
  if (String(identity.giniProductId) !== String(adoption.giniProductId || "")) {
    return { adopted: true, conflict: true, reason: "adopted_identity_mismatch" };
  }
  if (normalizeGiniSku(identity.sku) !== normalizeGiniSku(adoption.sku || sku || "")) {
    return { adopted: true, conflict: true, reason: "adopted_sku_mismatch" };
  }
  const remoteOwner = await GiniProductIdentity.findOne({
    merchantId: String(merchantId),
    giniProductId: String(identity.giniProductId),
  }).lean();
  if (!remoteOwner || String(remoteOwner.brownstoreProductId) !== String(productId)) {
    return { adopted: true, conflict: true, reason: "identity_owned_by_remote" };
  }
  if (adoption.result === "identity_and_snapshot") {
    const snapshot = await GiniSyncSnapshot.findOne({
      merchantId: String(merchantId),
      brownstoreProductId: String(productId),
      status: "verified",
    }).lean();
    if (!snapshot || String(snapshot.giniProductId) !== String(identity.giniProductId)) {
      return { adopted: true, conflict: true, reason: "adopted_snapshot_missing" };
    }
  }
  return {
    adopted: true,
    conflict: false,
    reason: "",
    result: adoption.result,
    giniProductId: String(identity.giniProductId),
  };
}

async function writeRecoveredOwnership(job, row, verdict) {
  const conflict = verdict.conflict === true;
  await GiniBulkBaselineAdoptionItem.updateOne(
    { jobId: String(job._id), brownstoreProductId: String(row.brownstoreProductId) },
    {
      $set: {
        jobId: String(job._id),
        merchantId: job.merchantId,
        previewJobId: job.previewJobId,
        brownstoreProductId: String(row.brownstoreProductId),
        sku: String(row.sku || ""),
        skuNormalized: normalizeGiniSku(row.sku),
        giniProductId: verdict.giniProductId || "",
        result: conflict ? "blocked" : "already_owned",
        status: conflict ? "manual_review" : "already_owned",
        blockers: conflict ? [verdict.reason] : [],
        rejectionReason: conflict ? verdict.reason : "",
        evidence: {
          alreadyAdopted: verdict.adopted === true,
          adoptionResult: verdict.result || "",
          identityConflict: conflict,
          remoteWrites: 0,
        },
        remoteWrites: 0,
      },
    },
    { upsert: true }
  );
}

async function writeRecoveredInspection(job, productId, fallbackSku, inspection) {
  const status = itemStatusForInspection(inspection);
  await GiniBulkBaselineAdoptionItem.updateOne(
    { jobId: String(job._id), brownstoreProductId: productId },
    {
      $set: {
        ...inspectionItemFields(inspection, job, productId, fallbackSku),
        status,
        rejectionReason: status === "eligible" ? "" : inspection.blockers?.[0] || status,
      },
    },
    { upsert: true }
  );
  return status;
}

async function runRecoveryPreview(jobId) {
  const job = await GiniBulkBaselineAdoption.findById(jobId).lean();
  if (!job) return;
  const previewContext = await refreshAdoptionInspectionContext(
    job.merchantId,
    await loadPreviewContext(job.merchantId, { liveDuplicateGroups: true })
  );
  const identities = await loadIdentities(job.merchantId);
  const selected = job.recoverySelection?.pairs || [];
  for (const pair of selected) {
    const live = await GiniBulkBaselineAdoption.findById(jobId).lean();
    if (!live) return;
    if (live.cancelRequested) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        { $set: { status: "cancelled", finishedAt: new Date(), lastError: "Adoption recovery preview was cancelled." } }
      );
      return;
    }
    if (live.pauseRequested) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        { $set: { status: "preview_paused", pauseReason: "Adoption recovery preview was paused.", pauseRequested: false } }
      );
      return;
    }
    const productId = String(pair.productId);
    let inspection;
    try {
      inspection = await inspectCandidate(productId, { previewContext, identities });
    } catch (err) {
      inspection = {
        merchantId: live.merchantId,
        brownstoreProductId: productId,
        sku: String(pair.sku || ""),
        result: "blocked",
        blockers: [err.code || "inspection_failed"],
        fingerprint: "",
        evidence: { lookupFailed: err.code === "lookup_failed" },
      };
    }
    if (inspection.evidence?.remoteReason === "rate_limited" || (inspection.blockers || []).includes("rate_limited")) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "preview_paused",
            pauseReason: "Gini rate-limited the read-only adoption recovery preview.",
            pauseRequested: false,
            lastError: "",
          },
        }
      );
      return;
    }
    await writeRecoveredInspection(live, productId, pair.sku, inspection);
    await GiniBulkBaselineAdoption.updateOne(
      { _id: jobId },
      {
        $set: {
          lastSkuNormalized: normalizeGiniSku(pair.sku),
          lastBrownstoreProductId: productId,
          heartbeatAt: new Date(),
          lastActivityAt: new Date(),
        },
      }
    );
    await sleepImpl();
  }
  const counts = await recountJob(jobId);
  await GiniBulkBaselineAdoption.updateOne(
    { _id: jobId },
    {
      $set: {
        status: "previewed",
        finishedAt: new Date(),
        lastError: "",
        remainingCount: 0,
        scannedCount: selected.length,
        ...counts,
      },
    }
  );
}

async function sourceEligibleCount(sourceJobId) {
  return GiniBulkBaselineAdoptionItem.countDocuments({
    jobId: String(sourceJobId),
    status: "eligible",
  });
}

async function inventoryStopState(jobId) {
  const live = await GiniBulkBaselineAdoption.findById(jobId).lean();
  if (!live) return { live: null, stop: true, cancel: false, pause: false };
  return {
    live,
    stop: live.cancelRequested === true || live.pauseRequested === true,
    cancel: live.cancelRequested === true,
    pause: live.pauseRequested === true,
  };
}

async function runRecoveryInventory(jobId) {
  const started = await GiniBulkBaselineAdoption.findById(jobId).lean();
  if (!started) return;
  const contextHolder = {
    previewContext: await refreshAdoptionInspectionContext(
      started.merchantId,
      await loadPreviewContext(started.merchantId, { liveDuplicateGroups: true })
    ),
  };
  const totalCandidates = await sourceEligibleCount(started.sourceAdoptionJobId);
  const stats = {
    ...emptyInventoryPerformance(),
    startedAtMs: Date.now(),
    processedCount: Number(started.performance?.processedCount || 0),
    getRequestCount: Number(started.performance?.getRequestCount || 0),
    totalDurationMs: Number(started.performance?.totalDurationMs || 0),
    rateLimitCount: Number(started.performance?.rateLimitCount || 0),
  };
  while (true) {
    const stopState = await inventoryStopState(jobId);
    const live = stopState.live;
    if (!live) return;
    if (stopState.cancel) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        { $set: { status: "cancelled", finishedAt: new Date(), lastError: "Adoption recovery inventory was cancelled." } }
      );
      return;
    }
    if (stopState.pause) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        { $set: { status: "preview_paused", pauseReason: "Adoption recovery inventory was paused.", pauseRequested: false } }
      );
      return;
    }
    const rows = await GiniBulkBaselineAdoptionItem.find({
      jobId: String(live.sourceAdoptionJobId),
      status: "eligible",
      ...(live.lastSkuNormalized || live.lastBrownstoreProductId
        ? {
            $or: [
              { skuNormalized: { $gt: live.lastSkuNormalized || "" } },
              {
                skuNormalized: live.lastSkuNormalized || "",
                brownstoreProductId: { $gt: live.lastBrownstoreProductId || "" },
              },
            ],
          }
        : {}),
    })
      .sort({ skuNormalized: 1, brownstoreProductId: 1 })
      .limit(PAGE_SIZE)
      .lean();
    if (!rows.length) {
      const counts = await recountJob(jobId);
      const performance = summarizeInventoryPerformance(stats, 0);
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "previewed",
            finishedAt: new Date(),
            lastError: "",
            remainingCount: 0,
            performance,
            ...counts,
          },
        }
      );
      return;
    }
    contextHolder.previewContext = await refreshAdoptionInspectionContext(live.merchantId, contextHolder.previewContext);
    const page = await mapWithConcurrency(
      rows,
      RECOVERY_INVENTORY_CONCURRENCY,
      async (row) => {
        const productId = String(row.brownstoreProductId);
        const startedAt = Date.now();
        const existing = await classifyExistingMerchantAdoption(live.merchantId, productId, row.sku);
        if (existing.adopted) {
          return {
            row,
            kind: "ownership",
            existing,
            durationMs: Date.now() - startedAt,
            getRequestCount: 0,
          };
        }
        let inspection;
        try {
          inspection = await inspectRecoveryCandidate(productId, {
            previewContext: contextHolder.previewContext,
            contextHolder,
          });
        } catch (err) {
          inspection = {
            merchantId: live.merchantId,
            brownstoreProductId: productId,
            sku: String(row.sku || ""),
            result: "blocked",
            blockers: [err.code || "inspection_failed"],
            fingerprint: "",
            evidence: { lookupFailed: err.code === "lookup_failed" },
          };
        }
        const rateLimited =
          inspection.evidence?.remoteReason === "rate_limited" || (inspection.blockers || []).includes("rate_limited");
        return {
          row,
          kind: "inspection",
          inspection,
          rateLimited,
          stop: rateLimited,
          durationMs: Date.now() - startedAt,
          getRequestCount: Number(inspection.evidence?.remoteGetCount || 0),
        };
      },
      async () => {
        const current = await inventoryStopState(jobId);
        return current.stop;
      }
    );

    let rateLimited = false;
    let completed = 0;
    for (const result of page.results) {
      if (!result) continue;
      if (result.rateLimited) {
        rateLimited = true;
        stats.rateLimitCount += 1;
        continue;
      }
      if (result.kind === "ownership") {
        await writeRecoveredOwnership(live, result.row, result.existing);
      } else {
        await writeRecoveredInspection(live, String(result.row.brownstoreProductId), result.row.sku, result.inspection);
      }
      completed += 1;
      stats.processedCount += 1;
      stats.getRequestCount += Number(result.getRequestCount || 0);
      stats.totalDurationMs += Number(result.durationMs || 0);
    }

    const writtenCount = await GiniBulkBaselineAdoptionItem.countDocuments({ jobId: String(jobId) });
    await persistInventoryPerformance(jobId, stats, Math.max(0, totalCandidates - writtenCount));

    if (rateLimited) {
      await GiniBulkBaselineAdoption.updateOne(
        { _id: jobId },
        {
          $set: {
            status: "preview_paused",
            pauseReason: "Gini rate-limited the read-only adoption recovery inventory.",
            pauseRequested: false,
            lastError: "",
          },
        }
      );
      return;
    }

    const after = await inventoryStopState(jobId);
    if (after.cancel || after.pause || completed !== rows.length) {
      if (after.cancel) {
        await GiniBulkBaselineAdoption.updateOne(
          { _id: jobId },
          { $set: { status: "cancelled", finishedAt: new Date(), lastError: "Adoption recovery inventory was cancelled." } }
        );
      } else {
        await GiniBulkBaselineAdoption.updateOne(
          { _id: jobId },
          { $set: { status: "preview_paused", pauseReason: "Adoption recovery inventory was paused.", pauseRequested: false } }
        );
      }
      return;
    }

    const last = rows[rows.length - 1];
    await GiniBulkBaselineAdoption.updateOne(
      { _id: jobId },
      {
        $inc: { scannedCount: rows.length },
        $set: {
          lastSkuNormalized: last.skuNormalized || "",
          lastBrownstoreProductId: String(last.brownstoreProductId),
          heartbeatAt: new Date(),
          lastActivityAt: new Date(),
        },
      }
    );
    await sleepImpl();
  }
}

export async function startGiniBulkBaselineAdoptionRecoveryPreview(input = {}, administrator = {}) {
  if (input.confirm !== true) fail("Administrator confirmation is required.", 400, "confirmation_required");
  const merchant = await currentMerchant();
  if (!merchant.connected) fail("Test the Gini connection before baseline adoption.", 409, "not_connected");
  const sourceJobId = String(input.sourceJobId || "").trim();
  if (!sourceJobId) fail("Select the preserved adoption preview to recover.", 400, "recovery_source_required");
  const source = await GiniBulkBaselineAdoption.findOne({ _id: sourceJobId, merchantId: merchant.merchantId }).lean();
  if (!source) fail("The preserved adoption preview was not found.", 404, "missing_adoption_job");
  if (source.status !== "completed_with_issues" || source.phase !== "adoption_pilot") {
    fail("Failed-pilot recovery requires the preserved failed adoption job.", 409, "recovery_source_unavailable");
  }
  const approvedIds = failedPilotScopeIds(source);
  if (!approvedIds.size) {
    fail("The failed pilot has no approved recovery scope.", 409, "recovery_scope_required");
  }
  const productIds = listedStrings(input.productIds);
  const skus = listedStrings(input.skus);
  if (!productIds.length || productIds.length !== skus.length) {
    fail("Select the recovery candidates explicitly.", 400, "adoption_scope_required");
  }
  if (productIds.length > ADOPTION_PILOT_MAX_PARENT_PRODUCTS) {
    fail("A recovery preview cannot exceed 5 products.", 409, "adoption_scope_limit");
  }
  const pairs = [];
  for (let index = 0; index < productIds.length; index += 1) {
    const item = await GiniBulkBaselineAdoptionItem.findOne({
      jobId: String(source._id),
      brownstoreProductId: productIds[index],
    }).lean();
    if (!approvedIds.has(productIds[index])) {
      fail("Recovery candidates must belong to the failed pilot approved scope.", 409, "recovery_candidate_outside_scope");
    }
    if (!item || item.status !== "rejected") {
      fail("Failed-pilot recovery accepts only rejected items from the approved pilot scope.", 409, "recovery_candidate_not_rejected");
    }
    if (normalizeGiniSku(item.sku) !== normalizeGiniSku(skus[index])) {
      fail("Each recovery product ID must match its preserved preview SKU.", 409, "adoption_pair_mismatch");
    }
    pairs.push({ productId: productIds[index], sku: String(item.sku || skus[index]) });
  }
  await assertNoActiveAdoptionJob(merchant.merchantId, { allowJobId: source._id });
  const created = await GiniBulkBaselineAdoption.create({
    merchantId: merchant.merchantId,
    merchantName: merchant.merchantName,
    previewJobId: source.previewJobId,
    catalogSnapshotId: source.catalogSnapshotId,
    sourceAdoptionJobId: String(source._id),
    evidenceVersion: ADOPTION_EVIDENCE_VERSION,
    recoverySelection: { pairs },
    phase: "recovery_preview",
    status: "previewing",
    remoteWrites: 0,
    noRemoteWrite: true,
    catalogAuditUsed: false,
    startedAt: new Date(),
    heartbeatAt: new Date(),
    lastActivityAt: new Date(),
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    audit: [
      {
        at: new Date(),
        action: "recovery_preview_started",
        administratorId: String(administrator.id || ""),
        administratorEmail: String(administrator.email || ""),
        details: {
          sourceAdoptionJobId: String(source._id),
          count: pairs.length,
          evidenceVersion: ADOPTION_EVIDENCE_VERSION,
        },
      },
    ],
  });
  startWorker(created._id, runRecoveryPreview);
  return { job: publicJob(created.toObject()) };
}

export async function startGiniBulkBaselineAdoptionRecoveryInventory(input = {}, administrator = {}) {
  if (input.confirm !== true) fail("Administrator confirmation is required.", 400, "confirmation_required");
  const merchant = await currentMerchant();
  const pilot = await latestCompletedAdoptionPilot(merchant.merchantId);
  if (!pilot?.sourceAdoptionJobId) {
    fail("A successful replacement adoption pilot is required before inventory revalidation.", 409, "adoption_pilot_required");
  }
  await assertPilotSuccessfullyVerified(pilot);
  const source = await GiniBulkBaselineAdoption.findOne({
    _id: pilot.sourceAdoptionJobId,
    merchantId: merchant.merchantId,
  }).lean();
  if (!source) fail("The preserved adoption preview was not found.", 404, "missing_adoption_job");
  await assertNoActiveAdoptionJob(merchant.merchantId, { allowJobId: source._id });
  const created = await GiniBulkBaselineAdoption.create({
    merchantId: merchant.merchantId,
    merchantName: merchant.merchantName,
    previewJobId: source.previewJobId,
    catalogSnapshotId: source.catalogSnapshotId,
    sourceAdoptionJobId: String(source._id),
    predecessorPilotJobId: String(pilot._id),
    evidenceVersion: ADOPTION_EVIDENCE_VERSION,
    phase: "recovery_inventory",
    status: "previewing",
    remoteWrites: 0,
    noRemoteWrite: true,
    catalogAuditUsed: false,
    startedAt: new Date(),
    heartbeatAt: new Date(),
    lastActivityAt: new Date(),
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    audit: [
      {
        at: new Date(),
        action: "recovery_inventory_started",
        administratorId: String(administrator.id || ""),
        administratorEmail: String(administrator.email || ""),
        details: {
          sourceAdoptionJobId: String(source._id),
          predecessorPilotJobId: String(pilot._id),
          evidenceVersion: ADOPTION_EVIDENCE_VERSION,
        },
      },
    ],
  });
  startWorker(created._id, runRecoveryInventory);
  return { job: publicJob(created.toObject()) };
}
