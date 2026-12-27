import mongoose from "mongoose";

const giniChangedSyncCampaignSkuSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    campaignId: { type: String, required: true, index: true },
    skuNormalized: { type: String, required: true },
    rawSku: { type: String, default: "" },
    brownstoreProductId: { type: String, required: true },
    kind: { type: String, enum: ["parent", "variant"], default: "parent" },
  },
  { timestamps: true }
);

giniChangedSyncCampaignSkuSchema.index({ campaignId: 1, skuNormalized: 1 }, { unique: true });

export const GiniChangedSyncCampaignSku = mongoose.model(
  "GiniChangedSyncCampaignSku",
  giniChangedSyncCampaignSkuSchema
);
