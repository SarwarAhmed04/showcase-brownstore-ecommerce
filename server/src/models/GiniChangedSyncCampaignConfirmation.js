import mongoose from "mongoose";

const giniChangedSyncCampaignConfirmationSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    campaignId: { type: String, required: true, index: true },
    previewJobId: { type: String, required: true },
    manifestFingerprint: { type: String, required: true },
    approvedCount: { type: Number, default: 0 },
    approvedValuesFingerprint: { type: String, required: true },
    scopeFingerprint: { type: String, default: "" },
    consumedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
  },
  { timestamps: true }
);

giniChangedSyncCampaignConfirmationSchema.index({ merchantId: 1, campaignId: 1, createdAt: -1 });

export const GiniChangedSyncCampaignConfirmation = mongoose.model(
  "GiniChangedSyncCampaignConfirmation",
  giniChangedSyncCampaignConfirmationSchema
);
