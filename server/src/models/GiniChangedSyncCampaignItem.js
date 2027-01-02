import mongoose from "mongoose";

export const GINI_CHANGED_SYNC_CAMPAIGN_ITEM_STATUSES = [
  "pending",
  "processing",
  "verified",
  "skipped",
  "requires_revalidation",
  "failed",
  "reconciliation_required",
  "quarantined",
  "cancelled",
];

const giniChangedSyncCampaignItemSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    campaignId: { type: String, required: true, index: true },
    previewJobId: { type: String, required: true, index: true },
    previewResultId: { type: String, default: "" },
    brownstoreProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "", index: true },
    productType: { type: String, default: "simple" },
    requestedAction: { type: String, required: true, index: true },
    approvedPrice: { type: Number, default: null },
    approvedStock: { type: Number, default: null },
    remoteGiniId: { type: String, default: "" },
    expectedRemoteProductId: { type: String, default: "" },
    expectedVariantIds: { type: [String], default: [] },
    variantSkus: { type: [String], default: [] },
    sourceFingerprint: { type: String, default: "" },
    outboundFingerprint: { type: String, default: "" },
    payloadFingerprint: { type: String, default: "" },
    commissionPercentage: { type: Number, default: 0 },
    commissionRevisionStamp: { type: String, default: "" },
    mappingRevisionStamp: { type: String, default: "" },
    mappingDocumentStamp: { type: String, default: "" },
    commissionRule: { type: mongoose.Schema.Types.Mixed, default: null },
    remoteVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    proposedVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    visibilityPolicy: { type: String, default: "preserve_existing" },
    status: {
      type: String,
      enum: GINI_CHANGED_SYNC_CAMPAIGN_ITEM_STATUSES,
      default: "pending",
      index: true,
    },
    reason: { type: String, default: "" },
    jobId: { type: String, default: "" },
    syncOneAttemptId: { type: String, default: "" },
    verifiedRemoteId: { type: String, default: "" },
    verificationEvidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

giniChangedSyncCampaignItemSchema.index({ campaignId: 1, brownstoreProductId: 1 }, { unique: true });
giniChangedSyncCampaignItemSchema.index({ merchantId: 1, campaignId: 1, skuNormalized: 1, brownstoreProductId: 1 });
giniChangedSyncCampaignItemSchema.index({ merchantId: 1, campaignId: 1, status: 1 });
giniChangedSyncCampaignItemSchema.index({ merchantId: 1, previewJobId: 1, brownstoreProductId: 1 });

export const GiniChangedSyncCampaignItem = mongoose.model(
  "GiniChangedSyncCampaignItem",
  giniChangedSyncCampaignItemSchema
);
