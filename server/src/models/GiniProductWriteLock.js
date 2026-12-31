import mongoose from "mongoose";

const giniProductWriteLockSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true },
    brownstoreProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "" },
    owner: { type: String, required: true },
    jobId: { type: String, default: "" },
    status: { type: String, default: "held" },
    expiresAt: { type: Date, required: true, index: true },
  },
  { timestamps: true }
);

giniProductWriteLockSchema.index({ merchantId: 1, brownstoreProductId: 1 }, { unique: true });
giniProductWriteLockSchema.index({ merchantId: 1, sku: 1 });
giniProductWriteLockSchema.index(
  { merchantId: 1, skuNormalized: 1 },
  { unique: true, partialFilterExpression: { skuNormalized: { $type: "string", $gt: "" } } }
);

export const GiniProductWriteLock = mongoose.model("GiniProductWriteLock", giniProductWriteLockSchema);
