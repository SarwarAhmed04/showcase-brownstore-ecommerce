import mongoose from "mongoose";

export const GINI_BULK_BASELINE_ADOPTION_STATUSES = [
  "previewing",
  "preview_paused",
  "previewed",
  "prepared",
  "confirmed",
  "running",
  "pausing",
  "paused",
  "interrupted",
  "failed",
  "cancelled",
  "completed",
  "completed_with_issues",
];

const giniBulkBaselineAdoptionSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    merchantName: { type: String, default: "" },
    previewJobId: { type: String, default: "", index: true },
    catalogSnapshotId: { type: String, default: "" },
    sourceAdoptionJobId: { type: String, default: "" },
    predecessorPilotJobId: { type: String, default: "" },
    evidenceVersion: { type: Number, default: 1 },
    recoverySelection: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    phase: { type: String, default: "preview", index: true },
    status: {
      type: String,
      enum: GINI_BULK_BASELINE_ADOPTION_STATUSES,
      default: "previewing",
      index: true,
    },
    approvalScope: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    scopeFingerprint: { type: String, default: "" },
    scannedCount: { type: Number, default: 0 },
    eligibleCount: { type: Number, default: 0 },
    identityAndSnapshotCount: { type: Number, default: 0 },
    identityOnlyCount: { type: Number, default: 0 },
    blockedCount: { type: Number, default: 0 },
    manualReviewCount: { type: Number, default: 0 },
    alreadyOwnedCount: { type: Number, default: 0 },
    adoptedCount: { type: Number, default: 0 },
    rejectedCount: { type: Number, default: 0 },
    remainingCount: { type: Number, default: 0 },
    snapshotPersistedCount: { type: Number, default: 0 },
    identityPersistedCount: { type: Number, default: 0 },
    rejectionReasons: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    lastSkuNormalized: { type: String, default: "" },
    lastBrownstoreProductId: { type: String, default: "" },
    performance: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    lastError: { type: String, default: "" },
    pauseReason: { type: String, default: "" },
    pauseRequested: { type: Boolean, default: false },
    cancelRequested: { type: Boolean, default: false },
    remoteWrites: { type: Number, default: 0 },
    noRemoteWrite: { type: Boolean, default: true },
    catalogAuditUsed: { type: Boolean, default: false },
    pilotCompletedAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    heartbeatAt: { type: Date, default: null },
    lastActivityAt: { type: Date, default: null },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    audit: { type: [mongoose.Schema.Types.Mixed], default: () => [] },
  },
  { timestamps: true }
);

giniBulkBaselineAdoptionSchema.index({ merchantId: 1, createdAt: -1 });
giniBulkBaselineAdoptionSchema.index({ merchantId: 1, status: 1, createdAt: -1 });

export const GiniBulkBaselineAdoption = mongoose.model("GiniBulkBaselineAdoption", giniBulkBaselineAdoptionSchema);
