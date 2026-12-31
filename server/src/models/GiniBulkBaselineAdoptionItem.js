import mongoose from "mongoose";

export const GINI_BULK_BASELINE_ADOPTION_ITEM_STATUSES = [
  "eligible",
  "blocked",
  "manual_review",
  "already_owned",
  "pending",
  "processing",
  "adopted",
  "rejected",
  "skipped",
];

const giniBulkBaselineAdoptionItemSchema = new mongoose.Schema(
  {
    jobId: { type: String, required: true, index: true },
    merchantId: { type: String, required: true, index: true },
    previewJobId: { type: String, default: "" },
    brownstoreProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "" },
    giniProductId: { type: String, default: "" },
    remoteSku: { type: String, default: "" },
    localApprovedPrice: { type: Number, default: null },
    localApprovedStock: { type: Number, default: null },
    remotePrice: { type: Number, default: null },
    remoteStock: { type: Number, default: null },
    remoteVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    result: { type: String, default: "blocked" },
    blockers: { type: [String], default: [] },
    fingerprint: { type: String, default: "" },
    evidenceVersion: { type: Number, default: 1 },
    scopedMappingStamp: { type: String, default: "" },
    scopedCommissionStamp: { type: String, default: "" },
    sourceFingerprint: { type: String, default: "" },
    mappingRevisionStamp: { type: String, default: "" },
    commissionRevisionStamp: { type: String, default: "" },
    verifiedAt: { type: Date, default: null },
    status: {
      type: String,
      enum: GINI_BULK_BASELINE_ADOPTION_ITEM_STATUSES,
      default: "blocked",
      index: true,
    },
    rejectionReason: { type: String, default: "" },
    evidenceDrift: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    identityPersisted: { type: Boolean, default: false },
    snapshotPersisted: { type: Boolean, default: false },
    baselineAdoptionId: { type: String, default: "" },
    evidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    remoteWrites: { type: Number, default: 0 },
  },
  { timestamps: true }
);

giniBulkBaselineAdoptionItemSchema.index({ jobId: 1, brownstoreProductId: 1 }, { unique: true });
giniBulkBaselineAdoptionItemSchema.index({ jobId: 1, skuNormalized: 1, brownstoreProductId: 1 });
giniBulkBaselineAdoptionItemSchema.index({ jobId: 1, status: 1, skuNormalized: 1 });
giniBulkBaselineAdoptionItemSchema.index({ jobId: 1, status: 1, giniProductId: 1 });

export const GiniBulkBaselineAdoptionItem = mongoose.model(
  "GiniBulkBaselineAdoptionItem",
  giniBulkBaselineAdoptionItemSchema
);
