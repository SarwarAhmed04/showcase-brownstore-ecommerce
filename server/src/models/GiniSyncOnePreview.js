import crypto from "node:crypto";
import mongoose from "mongoose";

const giniSyncOnePreviewSchema = new mongoose.Schema(
  {
    token: { type: String, unique: true },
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

export function createGiniSyncOnePreviewToken() {
  return crypto.randomBytes(24).toString("base64url");
}

giniSyncOnePreviewSchema.pre("validate", function assignPreviewToken() {
  if (!String(this.token || "").trim()) {
    this.token = createGiniSyncOnePreviewToken();
  }
});

export const GiniSyncOnePreview = mongoose.model("GiniSyncOnePreview", giniSyncOnePreviewSchema);
