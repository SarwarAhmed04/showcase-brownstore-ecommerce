import mongoose from "mongoose";

const giniProductIdentitySchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true },
    giniProductId: { type: String, required: true },
    sku: { type: String, required: true },
    ibsherProductId: { type: String, default: "" },
    createdByAttemptId: { type: String, default: "" },
    variants: {
      type: [
        {
          brownstoreVariantId: { type: String, default: "" },
          brownstoreSizeId: { type: String, default: "" },
          giniVariantId: { type: String, default: "" },
          sku: { type: String, default: "" },
          colorKey: { type: String, default: "" },
          mappedColor: { type: String, default: "" },
          sizeKey: { type: String, default: "" },
          mappedSize: { type: String, default: "" },
        },
      ],
      default: [],
    },
  },
  { timestamps: true }
);

giniProductIdentitySchema.index({ merchantId: 1, brownstoreProductId: 1 }, { unique: true });
giniProductIdentitySchema.index({ merchantId: 1, giniProductId: 1 }, { unique: true });
giniProductIdentitySchema.index({ merchantId: 1, sku: 1 });

export const GiniProductIdentity = mongoose.model("GiniProductIdentity", giniProductIdentitySchema);
