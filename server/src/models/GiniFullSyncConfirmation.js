import mongoose from "mongoose";

const giniFullSyncConfirmationSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    jobId: { type: String, required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    manifestFingerprint: { type: String, required: true },
    selectedCount: { type: Number, default: 0 },
    approvedPrices: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    approvedStocks: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    expiresAt: { type: Date, required: true, index: true },
    consumedAt: { type: Date, default: null },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
  },
  { timestamps: true }
);

giniFullSyncConfirmationSchema.index({ merchantId: 1, jobId: 1, createdAt: -1 });

export const GiniFullSyncConfirmation = mongoose.model("GiniFullSyncConfirmation", giniFullSyncConfirmationSchema);
