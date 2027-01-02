import mongoose from "mongoose";

export const GINI_FULL_SYNC_ITEM_STATUSES = [
  "pending",
  "validating",
  "creating",
  "updating",
  "creating_variants",
  "verifying",
  "verified_success",
  "skipped",
  "blocked",
  "requires_revalidation",
  "failed",
  "partial_failure",
  "reconciliation_required",
  "quarantined",
];

const giniFullSyncItemSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    jobId: { type: String, required: true, index: true },
    previewJobId: { type: String, default: "" },
    campaignId: { type: String, default: "", index: true },
    campaignItemId: { type: String, default: "" },
    previewResultId: { type: String, default: "" },
    brownstoreProductId: { type: String, required: true },
    ibsherId: { type: String, default: "" },
    name: { type: String, default: "" },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "", index: true },
    productType: { type: String, default: "simple" },
    requestedAction: { type: String, required: true, index: true },
    approvedPrice: { type: Number, default: null },
    approvedStock: { type: Number, default: null },
    currentPrice: { type: Number, default: null },
    currentStock: { type: Number, default: null },
    remoteGiniId: { type: String, default: "" },
    remoteVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    proposedVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    commissionPercentage: { type: Number, default: 0 },
    noRuleApplies: { type: Boolean, default: false },
    variantCount: { type: Number, default: 0 },
    variantSkus: { type: [String], default: [] },
    sourceFingerprint: { type: String, default: "" },
    payloadFingerprint: { type: String, default: "" },
    status: {
      type: String,
      enum: GINI_FULL_SYNC_ITEM_STATUSES,
      default: "pending",
      index: true,
    },
    reason: { type: String, default: "" },
    attempts: { type: Number, default: 0 },
    checkpoints: { type: [mongoose.Schema.Types.Mixed], default: [] },
    idempotencyKey: { type: String, default: "" },
    syncOnePreviewId: { type: String, default: "" },
    syncOneAttemptId: { type: String, default: "" },
    verifiedRemoteId: { type: String, default: "" },
    verifiedVariantIds: { type: [String], default: [] },
    updatedVariantIds: { type: [String], default: undefined },
    unchangedVariantIds: { type: [String], default: undefined },
    verificationEvidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    errorMessage: { type: String, default: "" },
    telemetry: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

giniFullSyncItemSchema.index({ merchantId: 1, jobId: 1, brownstoreProductId: 1 }, { unique: true });
giniFullSyncItemSchema.index({ merchantId: 1, jobId: 1, status: 1 });
giniFullSyncItemSchema.index({ merchantId: 1, jobId: 1, skuNormalized: 1 });
giniFullSyncItemSchema.index({ merchantId: 1, brownstoreProductId: 1, status: 1 });
giniFullSyncItemSchema.index({ merchantId: 1, previewJobId: 1, brownstoreProductId: 1, status: 1 });

export const GiniFullSyncItem = mongoose.model("GiniFullSyncItem", giniFullSyncItemSchema);
