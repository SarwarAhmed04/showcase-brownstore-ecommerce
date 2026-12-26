import mongoose from "mongoose";

const giniFullSyncPreviewJobSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    strategy: { type: String, enum: ["full", "changed"], default: "full", index: true },
    status: {
      type: String,
      enum: ["preparing", "running", "paused", "cancelled", "interrupted", "failed", "local_completed", "completed"],
      default: "preparing",
      index: true,
    },
    stage: {
      type: String,
      default: "preparing",
      index: true,
    },
    scope: {
      entireCatalog: { type: Boolean, default: true },
      vendorIds: { type: [String], default: [] },
      categoryIds: { type: [String], default: [] },
      subcategoryIds: { type: [String], default: [] },
      collectionIds: { type: [String], default: [] },
      productTypes: { type: String, default: "all" },
    },
    totalCount: { type: Number, default: 0 },
    processedCount: { type: Number, default: 0 },
    pendingCount: { type: Number, default: 0 },
    localProcessedCount: { type: Number, default: 0 },
    remoteProcessedCount: { type: Number, default: 0 },
    remoteEligibleCount: { type: Number, default: 0 },
    failedEvaluations: { type: Number, default: 0 },
    failedRequests: { type: Number, default: 0 },
    actionCounts: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    blockerCounts: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    lastLocalProductId: { type: String, default: "" },
    lastRemoteProductId: { type: String, default: "" },
    pauseRequested: { type: Boolean, default: false },
    cancelRequested: { type: Boolean, default: false },
    complete: { type: Boolean, default: false },
    incomplete: { type: Boolean, default: true },
    stale: { type: Boolean, default: false },
    lastError: { type: String, default: "" },
    heartbeatAt: { type: Date, default: null },
    lastActivityAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    mappingRevisionStamp: { type: String, default: "" },
    commissionRevisionStamp: { type: String, default: "" },
    localComplete: { type: Boolean, default: false },
    remoteApproved: { type: Boolean, default: false },
    changedCount: { type: Number, default: 0 },
    newCount: { type: Number, default: 0 },
    locallyUnchangedCount: { type: Number, default: 0 },
    upToDateCount: { type: Number, default: 0 },
    zeroStockCount: { type: Number, default: 0 },
    missingSourceCount: { type: Number, default: 0 },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
  },
  { timestamps: true }
);

giniFullSyncPreviewJobSchema.index({ merchantId: 1, createdAt: -1 });
giniFullSyncPreviewJobSchema.index({ merchantId: 1, status: 1, createdAt: -1 });
giniFullSyncPreviewJobSchema.index({ merchantId: 1, strategy: 1, createdAt: -1 });

export const GiniFullSyncPreviewJob = mongoose.model("GiniFullSyncPreviewJob", giniFullSyncPreviewJobSchema);
