import { GiniClientError } from "./giniClient.js";
import { GiniUnresolvedWriteLock } from "../models/GiniUnresolvedWriteLock.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniFullSyncItem } from "../models/GiniFullSyncItem.js";
import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { assertGiniUnresolvedWriteLockIndex } from "./giniSafetyIndexes.js";

const HELD_STATUSES = ["registering", "active"];

function fail(message, status = 409, code = "") {
  throw new GiniClientError(message, { status, code });
}

export function unresolvedWriteLockHeldStatuses() {
  return [...HELD_STATUSES];
}

export async function findHeldUnresolvedWriteLock(merchantId, sku) {
  const merchant = String(merchantId || "").trim();
  const skuNormalized = normalizeGiniSku(sku);
  if (!merchant || !skuNormalized) return null;
  return GiniUnresolvedWriteLock.findOne({
    merchantId: merchant,
    skuNormalized,
    status: { $in: HELD_STATUSES },
  }).lean();
}

export async function assertGiniSkuWriteAllowed(merchantId, sku) {
  await assertGiniUnresolvedWriteLockIndex();
  const lock = await findHeldUnresolvedWriteLock(merchantId, sku);
  if (!lock) return null;
  fail(
    `SKU ${lock.sku || sku} has an unresolved Gini write lock. Writes stay blocked until authoritative reconciliation evidence releases it.`,
    409,
    "unresolved_write_lock"
  );
}

export async function assertGiniSkuWritesAllowed(merchantId, skus = []) {
  for (const sku of skus || []) {
    if (!sku) continue;
    await assertGiniSkuWriteAllowed(merchantId, sku);
  }
}

export async function registerUnresolvedWriteLock(input = {}) {
  const merchantId = String(input.merchantId || "").trim();
  const sku = String(input.sku || "").trim();
  const skuNormalized = normalizeGiniSku(sku);
  if (!merchantId || !skuNormalized) {
    fail("An unresolved write lock requires a merchant and exact SKU.", 400, "invalid_lock");
  }
  await assertGiniUnresolvedWriteLockIndex();
  const existing = await findHeldUnresolvedWriteLock(merchantId, sku);
  if (existing) {
    if (
      String(existing.campaignItemId || "") === String(input.campaignItemId || "") &&
      String(existing.campaignId || "") === String(input.campaignId || "")
    ) {
      return existing;
    }
    fail("This merchant SKU already has an unresolved write lock.", 409, "unresolved_write_lock");
  }
  try {
    const created = await GiniUnresolvedWriteLock.create({
      merchantId,
      sku,
      skuNormalized,
      brownstoreProductId: String(input.brownstoreProductId || ""),
      campaignId: String(input.campaignId || ""),
      campaignItemId: String(input.campaignItemId || ""),
      jobId: String(input.jobId || ""),
      fullSyncItemId: String(input.fullSyncItemId || ""),
      syncOneAttemptId: String(input.syncOneAttemptId || ""),
      originalItemStatus: String(input.originalItemStatus || ""),
      originalReason: String(input.originalReason || ""),
      originalRequestStatus: String(input.originalRequestStatus || ""),
      originalVerificationResult: String(input.originalVerificationResult || ""),
      writeRequestCount: Number(input.writeRequestCount || 0),
      status: "registering",
      administratorId: String(input.administratorId || ""),
      administratorEmail: String(input.administratorEmail || ""),
    });
    return created.toObject();
  } catch (err) {
    if (err?.code === 11000) {
      const raced = await findHeldUnresolvedWriteLock(merchantId, sku);
      if (
        raced &&
        String(raced.campaignItemId || "") === String(input.campaignItemId || "") &&
        String(raced.campaignId || "") === String(input.campaignId || "")
      ) {
        return raced;
      }
      fail("This merchant SKU already has an unresolved write lock.", 409, "unresolved_write_lock");
    }
    throw err;
  }
}

export async function activateUnresolvedWriteLock(lockId) {
  const updated = await GiniUnresolvedWriteLock.findOneAndUpdate(
    { _id: lockId, status: { $in: HELD_STATUSES } },
    { $set: { status: "active", quarantinedAt: new Date() } },
    { new: true }
  ).lean();
  if (!updated) fail("The unresolved write lock could not be activated.", 409, "unresolved_write_lock");
  return updated;
}

export async function completeRegisteringUnresolvedWriteLocks(merchantId = "") {
  const filter = { status: "registering" };
  if (merchantId) filter.merchantId = String(merchantId);
  const locks = await GiniUnresolvedWriteLock.find(filter);
  const completed = [];
  for (const lock of locks) {
    if (lock.campaignItemId) {
      await GiniChangedSyncCampaignItem.updateOne(
        {
          _id: lock.campaignItemId,
          status: { $in: ["reconciliation_required", "quarantined"] },
        },
        {
          $set: {
            status: "quarantined",
            reason: lock.originalReason || "quarantined_unresolved_write",
            finishedAt: new Date(),
          },
        }
      );
    }
    if (lock.fullSyncItemId) {
      await GiniFullSyncItem.updateOne(
        {
          _id: lock.fullSyncItemId,
          status: { $in: ["reconciliation_required", "partial_failure", "quarantined"] },
        },
        {
          $set: {
            status: "quarantined",
            reason: lock.originalReason || "quarantined_unresolved_write",
            finishedAt: new Date(),
          },
        }
      );
    } else if (lock.jobId && lock.brownstoreProductId) {
      await GiniFullSyncItem.updateOne(
        {
          jobId: String(lock.jobId),
          brownstoreProductId: String(lock.brownstoreProductId),
          status: { $in: ["reconciliation_required", "partial_failure", "quarantined"] },
        },
        {
          $set: {
            status: "quarantined",
            reason: lock.originalReason || "quarantined_unresolved_write",
            finishedAt: new Date(),
          },
        }
      );
    }
    if (lock.campaignItemId) {
      const campaignItem = await GiniChangedSyncCampaignItem.findById(lock.campaignItemId).lean();
      if (!campaignItem || campaignItem.status !== "quarantined") continue;
    }
    if (lock.fullSyncItemId) {
      const fullSyncItem = await GiniFullSyncItem.findById(lock.fullSyncItemId).lean();
      if (fullSyncItem && fullSyncItem.status !== "quarantined") continue;
    }
    lock.status = "active";
    lock.quarantinedAt = lock.quarantinedAt || new Date();
    await lock.save();
    completed.push(lock.toObject());
  }
  return completed;
}

export async function releaseUnresolvedWriteLock(input = {}) {
  const merchantId = String(input.merchantId || "").trim();
  const sku = String(input.sku || "").trim();
  const lock = await findHeldUnresolvedWriteLock(merchantId, sku);
  if (!lock) fail("There is no unresolved write lock to release for this SKU.", 409, "missing_lock");
  const evidence = input.evidence || {};
  if (evidence.authoritative !== true || evidence.exactIdentityVerified !== true) {
    fail(
      "Authoritative reconciliation evidence is required before the merchant SKU lock can be released.",
      409,
      "authoritative_evidence_required"
    );
  }
  if (evidence.absenceOnly === true) {
    fail("SKU absence alone cannot release an unresolved write lock.", 409, "absence_insufficient");
  }
  const updated = await GiniUnresolvedWriteLock.findOneAndUpdate(
    { _id: lock._id, status: { $in: HELD_STATUSES } },
    {
      $set: {
        status: "released",
        releasedAt: new Date(),
        releaseEvidence: evidence,
      },
    },
    { new: true }
  ).lean();
  if (!updated) fail("The unresolved write lock changed before it could be released.", 409, "concurrent_control");
  return updated;
}

export async function preserveAttemptEvidence(attemptId) {
  if (!attemptId) return null;
  return GiniSyncOneAttempt.findById(attemptId).lean();
}

export async function listHeldUnresolvedWriteLocks(merchantId, campaignId = "") {
  const filter = {
    merchantId: String(merchantId || ""),
    status: { $in: HELD_STATUSES },
  };
  if (campaignId) filter.campaignId = String(campaignId);
  return GiniUnresolvedWriteLock.find(filter).sort({ createdAt: 1 }).lean();
}
