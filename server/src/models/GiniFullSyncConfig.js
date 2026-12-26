import mongoose from "mongoose";

const giniFullSyncConfigSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, unique: true },
    maxParentProducts: { type: Number, default: 5 },
    concurrency: { type: Number, default: 1 },
    revision: { type: Number, default: 1 },
    lastLimitChangeAt: { type: Date, default: null },
    lastLimitChangedBy: { type: String, default: "" },
    lastLimitChangeReason: { type: String, default: "" },
  },
  { timestamps: true }
);

export const GiniFullSyncConfig = mongoose.model("GiniFullSyncConfig", giniFullSyncConfigSchema);
