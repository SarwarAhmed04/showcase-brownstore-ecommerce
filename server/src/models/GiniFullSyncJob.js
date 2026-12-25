import mongoose from "mongoose";

export const GINI_FULL_SYNC_JOB_STATUSES = [
  "awaiting_confirmation",
  "queued",
  "running",
  "paused",
  "cancel_requested",
  "cancelled",
  "interrupted",
  "completed",
  "completed_with_issues",
  "failed",
];

const giniFullSyncJobSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    merchantName: { type: String, default: "" },
    previewJobId: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: GINI_FULL_SYNC_JOB_STATUSES,
      default: "awaiting_confirmation",
      index: true,
    },
    selectionMode: { type: String, default: "selected" },
    selectionFilters: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    manifest: { type: [mongoose.Schema.Types.Mixed], default: [] },
    manifestFingerprint: { type: String, default: "", index: true },
    selectedCount: { type: Number, default: 0 },
    createCount: { type: Number, default: 0 },
    updateCount: { type: Number, default: 0 },
    variantParentCount: { type: Number, default: 0 },
    variantChildCount: { type: Number, default: 0 },
    excludedCount: { type: Number, default: 0 },
    blockedCount: { type: Number, default: 0 },
    unsupportedCount: { type: Number, default: 0 },
    staleCount: { type: Number, default: 0 },
    zeroCommissionCount: { type: Number, default: 0 },
    pendingCount: { type: Number, default: 0 },
    processingCount: { type: Number, default: 0 },
    createdSuccessCount: { type: Number, default: 0 },
    updatedSuccessCount: { type: Number, default: 0 },
    variantParentsCreatedCount: { type: Number, default: 0 },
    childVariantsCreatedCount: { type: Number, default: 0 },
    alreadyUpToDateCount: { type: Number, default: 0 },
    skippedCount: { type: Number, default: 0 },
    blockedItemCount: { type: Number, default: 0 },
    failedCount: { type: Number, default: 0 },
    partialFailureCount: { type: Number, default: 0 },
    reconciliationRequiredCount: { type: Number, default: 0 },
    requiresRevalidationCount: { type: Number, default: 0 },
    verifiedSuccessCount: { type: Number, default: 0 },
    failedRequests: { type: Number, default: 0 },
    currentProductId: { type: String, default: "" },
    currentSku: { type: String, default: "" },
    pauseRequested: { type: Boolean, default: false },
    cancelRequested: { type: Boolean, default: false },
    workerId: { type: String, default: "" },
    workerHeartbeatAt: { type: Date, default: null },
    lastActivityAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
    confirmationId: { type: String, default: "" },
    confirmationConsumedAt: { type: Date, default: null },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    approvalEvidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    backupEvidenceId: { type: String, default: "" },
    batchLimit: { type: Number, default: 5 },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    warnings: { type: [String], default: [] },
    limitations: { type: [String], default: [] },
  },
  { timestamps: true }
);

giniFullSyncJobSchema.index({ merchantId: 1, createdAt: -1 });
giniFullSyncJobSchema.index({ merchantId: 1, status: 1, createdAt: -1 });
giniFullSyncJobSchema.index({ merchantId: 1, previewJobId: 1, createdAt: -1 });

export const GiniFullSyncJob = mongoose.model("GiniFullSyncJob", giniFullSyncJobSchema);
