import mongoose from "mongoose";

export const GINI_UNRESOLVED_WRITE_LOCK_STATUSES = ["registering", "active", "released"];

const giniUnresolvedWriteLockSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    sku: { type: String, required: true },
    skuNormalized: { type: String, required: true },
    brownstoreProductId: { type: String, default: "" },
    campaignId: { type: String, default: "", index: true },
    campaignItemId: { type: String, default: "" },
    jobId: { type: String, default: "" },
    fullSyncItemId: { type: String, default: "" },
    syncOneAttemptId: { type: String, default: "" },
    originalItemStatus: { type: String, default: "" },
    originalReason: { type: String, default: "" },
    originalRequestStatus: { type: String, default: "" },
    originalVerificationResult: { type: String, default: "" },
    writeRequestCount: { type: Number, default: 0 },
    status: {
      type: String,
      enum: GINI_UNRESOLVED_WRITE_LOCK_STATUSES,
      default: "registering",
      index: true,
    },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    quarantinedAt: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
    releaseEvidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  },
  { timestamps: true }
);

giniUnresolvedWriteLockSchema.index(
  { merchantId: 1, skuNormalized: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["registering", "active"] } },
  }
);
giniUnresolvedWriteLockSchema.index({ merchantId: 1, campaignId: 1, status: 1 });

export const GiniUnresolvedWriteLock = mongoose.model("GiniUnresolvedWriteLock", giniUnresolvedWriteLockSchema);
