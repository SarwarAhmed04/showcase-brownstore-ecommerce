import mongoose from "mongoose";

const giniSyncOneAttemptSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true, index: true },
    remoteProductId: { type: String, default: "" },
    sku: { type: String, default: "" },
    previewId: { type: String, default: "" },
    operation: { type: String, default: "update_existing", index: true },
    idempotencyKey: { type: String, default: "" },
    previewTimestamp: { type: Date, default: null },
    approvedFields: { type: [String], default: [] },
    before: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    after: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    requestStatus: {
      type: String,
      enum: [
        "preview_only",
        "ready_for_confirmation",
        "sending",
        "creating",
        "accepted_or_queued",
        "verified_success",
        "failed",
        "duplicate_sku_conflict",
        "uncertain_outcome",
        "creating_parent",
        "parent_verified",
        "creating_variants",
        "verifying_variants",
        "partial_failure",
        "reconciliation_required",
      ],
      default: "preview_only",
      index: true,
    },
    stage: { type: String, default: "" },
    stages: { type: [mongoose.Schema.Types.Mixed], default: [] },
    verificationEvidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    verificationResult: { type: String, default: "" },
    errorMessage: { type: String, default: "" },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    startedAt: { type: Date, default: Date.now },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

giniSyncOneAttemptSchema.index({ merchantId: 1, createdAt: -1 });
giniSyncOneAttemptSchema.index({ merchantId: 1, brownstoreProductId: 1, requestStatus: 1 });

export const GiniSyncOneAttempt = mongoose.model("GiniSyncOneAttempt", giniSyncOneAttemptSchema);
