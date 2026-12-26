import { GiniConnection } from "../models/GiniConnection.js";
import { GiniFullSyncPreviewJob } from "../models/GiniFullSyncPreviewJob.js";
import { GiniClientError } from "./giniClient.js";

export async function invalidateGiniPreviewContext(reason = "mapping_or_commission_changed") {
  const { resetPreviewContextCache } = await import("./giniFullSyncReadiness.js");
  resetPreviewContextCache();
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) return { matched: 0 };
  return markGiniPreviewsStale(merchantId, reason);
}

export async function markGiniPreviewsStale(merchantId, reason = "mapping_or_commission_changed") {
  const id = String(merchantId || "").trim();
  if (!id) return { matched: 0 };
  const result = await GiniFullSyncPreviewJob.updateMany(
    {
      merchantId: id,
      status: { $in: ["local_completed", "completed", "paused", "interrupted"] },
    },
    { $set: { stale: true, lastError: reason } }
  );
  return { matched: result.modifiedCount || 0 };
}

export function previewStampMismatch(previewJob, context) {
  if (!previewJob || !context) return true;
  if (previewJob.stale === true) return true;
  if (previewJob.mappingRevisionStamp && previewJob.mappingRevisionStamp !== context.mappingRevisionStamp) {
    return true;
  }
  if (previewJob.commissionRevisionStamp && previewJob.commissionRevisionStamp !== context.commissionRevisionStamp) {
    return true;
  }
  return false;
}

export function assertPreviewStampsCurrent(previewJob, context) {
  if (previewStampMismatch(previewJob, context)) {
    throw new GiniClientError("This preview is stale. Generate a fresh preview before execution.", {
      status: 409,
      code: "stale_preview",
    });
  }
}
