import mongoose from "mongoose";

const giniFullSyncWorkerLockSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, unique: true },
    jobId: { type: String, required: true },
    workerId: { type: String, required: true },
    heartbeatAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, index: true },
  },
  { timestamps: true }
);

export const GiniFullSyncWorkerLock = mongoose.model("GiniFullSyncWorkerLock", giniFullSyncWorkerLockSchema);
