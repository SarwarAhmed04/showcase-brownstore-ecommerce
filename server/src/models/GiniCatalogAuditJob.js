import mongoose from "mongoose";

const giniCatalogAuditJobSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: ["running", "complete", "incomplete", "cancelled", "failed"],
      default: "running",
      index: true,
    },
    phase: { type: String, default: "products" },
    page: { type: Number, default: 0 },
    lastPage: { type: Number, default: 0 },
    perPage: { type: Number, default: 100 },
    remoteTotal: { type: Number, default: 0 },
    fetchedCount: { type: Number, default: 0 },
    uniqueCount: { type: Number, default: 0 },
    duplicateRemoteIds: { type: Number, default: 0 },
    matched: { type: Number, default: 0 },
    unmatched: { type: Number, default: 0 },
    ambiguous: { type: Number, default: 0 },
    protectedCount: { type: Number, default: 0 },
    unknownProtection: { type: Number, default: 0 },
    orderPage: { type: Number, default: 0 },
    orderLastPage: { type: Number, default: 0 },
    ordersScanned: { type: Number, default: 0 },
    orderScanComplete: { type: Boolean, default: false },
    catalogComplete: { type: Boolean, default: false },
    matchingComplete: { type: Boolean, default: false },
    catalogReady: { type: Boolean, default: false },
    variantStatus: { type: String, default: "pending" },
    orderStatus: { type: String, default: "pending" },
    variantsChecked: { type: Number, default: 0 },
    variantsDiscovered: { type: Number, default: 0 },
    variantRequests: { type: Number, default: 0 },
    variantFailed: { type: Number, default: 0 },
    ordersChecked: { type: Number, default: 0 },
    orderRequests: { type: Number, default: 0 },
    failedRequests: { type: Number, default: 0 },
    heartbeatAt: { type: Date, default: null },
    lastActivityAt: { type: Date, default: null },
    stageStartedAt: { type: Date, default: null },
    stageCheckedStart: { type: Number, default: 0 },
    reviewState: { type: String, default: "incomplete" },
    cancelRequested: { type: Boolean, default: false },
    complete: { type: Boolean, default: false },
    lastError: { type: String, default: "" },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    lastSuccessfulAuditId: { type: String, default: "" },
  },
  { timestamps: true }
);

giniCatalogAuditJobSchema.index({ merchantId: 1, createdAt: -1 });

export const GiniCatalogAuditJob = mongoose.model("GiniCatalogAuditJob", giniCatalogAuditJobSchema);
