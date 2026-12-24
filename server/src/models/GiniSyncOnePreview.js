import mongoose from "mongoose";

const giniSyncOnePreviewSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true, index: true },
    remoteProductId: { type: String, default: "" },
    sku: { type: String, default: "" },
    fingerprint: { type: String, required: true },
    status: { type: String, default: "ready_for_confirmation", index: true },
    payload: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    comparison: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    localValidation: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    remoteIdentity: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    operation: { type: String, default: "update_existing", index: true },
    idempotencyKey: { type: String, default: "" },
    securityStock: { type: Number, default: 1 },
    createPayload: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    expiresAt: { type: Date, required: true, index: true },
    consumedAt: { type: Date, default: null },
    createdBy: { type: String, default: "" },
  },
  { timestamps: true }
);

giniSyncOnePreviewSchema.index({ merchantId: 1, brownstoreProductId: 1, createdAt: -1 });

export const GiniSyncOnePreview = mongoose.model("GiniSyncOnePreview", giniSyncOnePreviewSchema);
