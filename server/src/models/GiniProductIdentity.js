import mongoose from "mongoose";

const giniProductIdentitySchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true },
    giniProductId: { type: String, required: true },
    sku: { type: String, required: true },
    createdByAttemptId: { type: String, default: "" },
  },
  { timestamps: true }
);

giniProductIdentitySchema.index({ merchantId: 1, brownstoreProductId: 1 }, { unique: true });
giniProductIdentitySchema.index({ merchantId: 1, giniProductId: 1 }, { unique: true });
giniProductIdentitySchema.index({ merchantId: 1, sku: 1 });

export const GiniProductIdentity = mongoose.model("GiniProductIdentity", giniProductIdentitySchema);
