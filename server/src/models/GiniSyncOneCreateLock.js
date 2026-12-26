import mongoose from "mongoose";

const giniSyncOneCreateLockSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true },
    sku: { type: String, required: true },
    previewId: { type: String, default: "" },
    idempotencyKey: { type: String, default: "" },
    owner: { type: String, default: "" },
    status: { type: String, default: "creating" },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

giniSyncOneCreateLockSchema.index({ merchantId: 1, sku: 1 }, { unique: true });

export const GiniSyncOneCreateLock = mongoose.model("GiniSyncOneCreateLock", giniSyncOneCreateLockSchema);
