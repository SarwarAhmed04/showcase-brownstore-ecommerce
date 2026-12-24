import mongoose from "mongoose";

const giniVariantSkuSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    platform: { type: String, required: true, default: "gini" },
    productId: { type: String, required: true },
    variantId: { type: String, required: true },
    sizeId: { type: String, default: "" },
    candidateSku: { type: String, default: "" },
    approvedSku: { type: String, default: "" },
    assignedColorKey: { type: String, default: "" },
    assignedImageUrl: { type: String, default: "" },
    status: {
      type: String,
      enum: ["planned", "approved", "conflict"],
      default: "planned",
    },
    revision: { type: Number, default: 1 },
  },
  { timestamps: true }
);

giniVariantSkuSchema.index(
  { merchantId: 1, platform: 1, productId: 1, variantId: 1, sizeId: 1 },
  { unique: true }
);
giniVariantSkuSchema.index({ merchantId: 1, candidateSku: 1 });
giniVariantSkuSchema.index(
  { merchantId: 1, approvedSku: 1 },
  { unique: true, partialFilterExpression: { approvedSku: { $gt: "" } } }
);

export const GiniVariantSku = mongoose.model("GiniVariantSku", giniVariantSkuSchema);
