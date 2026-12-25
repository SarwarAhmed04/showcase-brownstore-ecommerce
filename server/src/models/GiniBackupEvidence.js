import mongoose from "mongoose";

const giniBackupEvidenceSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    backupPath: { type: String, required: true },
    sha256: { type: String, required: true },
    byteSize: { type: Number, default: 0 },
    verifiedAt: { type: Date, required: true },
    verifiedById: { type: String, default: "" },
    verifiedByEmail: { type: String, default: "" },
    notes: { type: String, default: "" },
    status: { type: String, default: "verified", index: true },
  },
  { timestamps: true }
);

giniBackupEvidenceSchema.index({ merchantId: 1, verifiedAt: -1 });

export const GiniBackupEvidence = mongoose.model("GiniBackupEvidence", giniBackupEvidenceSchema);
