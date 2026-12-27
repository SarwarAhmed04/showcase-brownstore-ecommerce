import mongoose from "mongoose";

const giniFullSyncPreviewResultSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    jobId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true },
    ibsherId: { type: String, default: "" },
    name: { type: String, default: "" },
    searchText: { type: String, default: "" },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "", index: true },
    vendorId: { type: String, default: "" },
    vendorName: { type: String, default: "" },
    categoryId: { type: String, default: "" },
    subcategoryId: { type: String, default: "" },
    collectionId: { type: String, default: "" },
    collectionName: { type: String, default: "" },
    productType: { type: String, default: "simple", index: true },
    image: { type: String, default: "" },
    sourceStock: { type: Number, default: null },
    sourcePrice: { type: Number, default: null },
    discountPrice: { type: Number, default: 0 },
    sellingPrice: { type: Number, default: null },
    commissionRule: { type: mongoose.Schema.Types.Mixed, default: null },
    commissionPercentage: { type: Number, default: 0 },
    proposedPrice: { type: Number, default: null },
    remotePrice: { type: Number, default: null },
    priceDifference: { type: Number, default: null },
    remoteStock: { type: Number, default: null },
    proposedStock: { type: Number, default: null },
    remoteGiniId: { type: String, default: "" },
    remoteSku: { type: String, default: "" },
    remoteVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    proposedVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    visibilityPolicy: { type: String, default: "preserve_existing" },
    visibilityChangeProposed: { type: Boolean, default: false },
    protectionStatus: { type: String, default: "unknown" },
    remoteVerificationState: { type: String, default: "remote_verification_pending", index: true },
    verificationBasis: { type: String, default: "" },
    provisional: { type: Boolean, default: false },
    remoteVerifiedAt: { type: Date, default: null },
    proposedAction: { type: String, default: "BLOCKED", index: true },
    primaryBlocker: { type: String, default: "" },
    blockers: { type: [String], default: [] },
    checks: { type: Array, default: [] },
    mappingStatus: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    remoteCategoryId: { type: String, default: "" },
    remoteSubcategoryId: { type: String, default: "" },
    remoteCategoryCheck: { type: mongoose.Schema.Types.Mixed, default: () => ({ state: "unavailable", mismatch: false }) },
    variantPreview: { type: mongoose.Schema.Types.Mixed, default: null },
    localEligible: { type: Boolean, default: false },
    localComplete: { type: Boolean, default: false },
    remoteComplete: { type: Boolean, default: false },
    evaluationFailed: { type: Boolean, default: false },
    evaluationError: { type: String, default: "" },
    stale: { type: Boolean, default: false },
    freshness: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    sourceFingerprint: { type: String, default: "" },
    changeType: { type: String, default: "", index: true },
    outboundFingerprint: { type: String, default: "" },
    snapshotFingerprint: { type: String, default: "" },
    baselineState: { type: String, default: "" },
    snapshotVerifiedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, brownstoreProductId: 1 }, { unique: true });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, proposedAction: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, productType: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, remoteVerificationState: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, vendorId: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, collectionId: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, categoryId: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, subcategoryId: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, blockers: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, skuNormalized: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, skuNormalized: 1, brownstoreProductId: 1 });
giniFullSyncPreviewResultSchema.index({
  merchantId: 1,
  jobId: 1,
  proposedAction: 1,
  remoteComplete: 1,
  stale: 1,
  skuNormalized: 1,
  brownstoreProductId: 1,
});
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, localComplete: 1, localEligible: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, remoteComplete: 1 });
giniFullSyncPreviewResultSchema.index({ merchantId: 1, jobId: 1, changeType: 1 });

export const GiniFullSyncPreviewResult = mongoose.model(
  "GiniFullSyncPreviewResult",
  giniFullSyncPreviewResultSchema
);
