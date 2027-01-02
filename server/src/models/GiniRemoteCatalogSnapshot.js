import mongoose from "mongoose";

const giniRemoteCatalogSnapshotSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    previewJobId: { type: String, required: true, unique: true },
    campaignId: { type: String, default: "", index: true },
    purpose: { type: String, default: "preview" },
    sourcePreviewJobId: { type: String, default: "" },
    status: {
      type: String,
      enum: ["fetching", "complete", "incomplete", "failed", "stale"],
      default: "fetching",
      index: true,
    },
    complete: { type: Boolean, default: false },
    page: { type: Number, default: 0 },
    lastPage: { type: Number, default: 0 },
    perPage: { type: Number, default: 100 },
    expectedTotal: { type: Number, default: 0 },
    uniqueCount: { type: Number, default: 0 },
    fetchedCount: { type: Number, default: 0 },
    duplicateRemoteIds: { type: Number, default: 0 },
    missingIdentityCount: { type: Number, default: 0 },
    failedPages: { type: [Number], default: [] },
    failedPage: { type: Number, default: 0 },
    httpStatus: { type: Number, default: 0 },
    errorClassification: { type: String, default: "" },
    retryCount: { type: Number, default: 0 },
    rateLimitRemaining: { type: String, default: "" },
    retryAfter: { type: String, default: "" },
    consistencyReasons: { type: [String], default: [] },
    needsFreshFetch: { type: Boolean, default: false },
    hiddenCount: { type: Number, default: 0 },
    zeroStockCount: { type: Number, default: 0 },
    includesHidden: { type: Boolean, default: true },
    includesZeroStock: { type: Boolean, default: true },
    catalogScope: { type: String, default: "entire_merchant_catalog" },
    fetchedAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
  },
  { timestamps: true }
);

giniRemoteCatalogSnapshotSchema.index({ merchantId: 1, createdAt: -1 });

export const GiniRemoteCatalogSnapshot = mongoose.model(
  "GiniRemoteCatalogSnapshot",
  giniRemoteCatalogSnapshotSchema
);
