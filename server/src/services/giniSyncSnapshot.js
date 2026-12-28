import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { outboundFingerprint, snapshotVariantSkus } from "../utils/giniChangeDetection.js";

export async function loadSnapshotMap(merchantId, productIds = []) {
  const filter = { merchantId };
  if (productIds.length) filter.brownstoreProductId = { $in: productIds };
  const rows = await GiniSyncSnapshot.find(filter).lean();
  return new Map(rows.map((row) => [String(row.brownstoreProductId), row]));
}

export async function recordVerifiedGiniSnapshot({
  merchantId,
  local,
  remoteGiniId = "",
  action = "",
  jobId = "",
  attemptId = "",
  context = {},
} = {}) {
  if (!merchantId || !local?.brownstoreProductId) return null;
  const verifiedRemoteId = String(remoteGiniId || local.remoteGiniId || "").trim();
  if (!verifiedRemoteId) return null;
  const fingerprint = outboundFingerprint(local, context);
  const now = new Date();
  return GiniSyncSnapshot.findOneAndUpdate(
    { merchantId, brownstoreProductId: String(local.brownstoreProductId) },
    {
      $set: {
        merchantId,
        brownstoreProductId: String(local.brownstoreProductId),
        ibsherId: String(local.ibsherId || ""),
        sku: String(local.sku || ""),
        giniProductId: verifiedRemoteId,
        productType: String(local.productType || "simple"),
        outboundFingerprint: fingerprint,
        proposedPrice: local.proposedPrice ?? null,
        proposedStock: local.proposedStock ?? null,
        commissionPercentage: Number(local.commissionPercentage || 0),
        variantSkus: snapshotVariantSkus(local),
        variantFingerprint: fingerprint,
        mappingRevisionStamp: String(context.mappingRevisionStamp || local.freshness?.vendorMappingRevision || ""),
        commissionRevisionStamp: String(context.commissionRevisionStamp || local.freshness?.commissionRuleState || ""),
        status: "verified",
        verifiedAt: now,
        lastAction: String(action || ""),
        lastJobId: String(jobId || ""),
        lastAttemptId: String(attemptId || ""),
      },
    },
    { upsert: true, new: true }
  );
}

export async function markGiniSnapshotAttemptPending({
  merchantId,
  productId,
  sku = "",
  jobId = "",
  attemptId = "",
} = {}) {
  if (!merchantId || !productId) return null;
  const existing = await GiniSyncSnapshot.findOne({ merchantId, brownstoreProductId: String(productId) }).lean();
  if (existing?.status === "verified") return existing;
  return GiniSyncSnapshot.findOneAndUpdate(
    { merchantId, brownstoreProductId: String(productId) },
    {
      $set: {
        merchantId,
        brownstoreProductId: String(productId),
        sku: String(sku || existing?.sku || ""),
        status: "pending",
        lastJobId: String(jobId || ""),
        lastAttemptId: String(attemptId || ""),
      },
      $setOnInsert: {
        giniProductId: "",
      },
    },
    { upsert: true, new: true }
  );
}

export async function markGiniSnapshotAttemptPendingIfWriteAttempted({
  merchantId,
  productId,
  sku = "",
  jobId = "",
  attemptId = "",
} = {}) {
  if (!String(attemptId || "").trim()) {
    return GiniSyncSnapshot.findOne({ merchantId, brownstoreProductId: String(productId) }).lean();
  }
  return markGiniSnapshotAttemptPending({ merchantId, productId, sku, jobId, attemptId });
}
