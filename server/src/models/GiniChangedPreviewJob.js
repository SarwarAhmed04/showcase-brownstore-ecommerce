import mongoose from "mongoose";

const giniChangedPreviewJobSchema = new mongoose.Schema(
  {
    partner: { type: String, required: true, default: "gini", index: true },
    status: {
      type: String,
      enum: ["running", "rate_limited", "preview", "failed"],
      default: "running",
      index: true,
    },
    readOnly: { type: Boolean, default: true },
    dryRun: { type: Boolean, default: true },
    sentToGini: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    checked: { type: Number, default: 0 },
    changed: { type: Number, default: 0 },
    unchanged: { type: Number, default: 0 },
    reconciliationNeeded: { type: Number, default: 0 },
    blocked: { type: Number, default: 0 },
    imageVerificationNeeded: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
    errorCode: { type: String, default: "" },
    retryAt: { type: Date, default: null },
    previewId: { type: String, default: "" },
    previewSignature: { type: String, default: "" },
    expiresAt: { type: Date, default: null },
    message: { type: String, default: "" },
    writesEnabled: { type: Boolean, default: false },
  },
  { timestamps: true, collection: "ginichangedpreviewjobs" }
);

giniChangedPreviewJobSchema.index({ partner: 1, createdAt: -1 });

const giniChangedPreviewProgressSchema = new mongoose.Schema(
  {
    jobId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    ordinal: { type: Number, required: true },
    sku: { type: String, default: "" },
    classification: { type: String, default: "" },
    row: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  { timestamps: false, collection: "ginichangedpreviewprogress" }
);

giniChangedPreviewProgressSchema.index({ jobId: 1, ordinal: 1 }, { unique: true });

export const GiniChangedPreviewJob = mongoose.model("GiniChangedPreviewJob", giniChangedPreviewJobSchema);
export const GiniChangedPreviewProgress = mongoose.model("GiniChangedPreviewProgress", giniChangedPreviewProgressSchema);
