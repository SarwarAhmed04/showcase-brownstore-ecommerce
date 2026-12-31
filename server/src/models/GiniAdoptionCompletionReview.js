import mongoose from "mongoose";

const rejectedItemSchema = new mongoose.Schema(
  {
    brownstoreProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "" },
    giniProductId: { type: String, default: "" },
    rejectionReason: { type: String, default: "" },
    evidenceDrift: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  },
  { _id: false }
);

const giniAdoptionCompletionReviewSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    connectionMerchantId: { type: String, required: true, index: true },
    adoptionJobId: { type: String, required: true, index: true },
    scopeFingerprint: { type: String, default: "" },
    evidenceVersion: { type: Number, default: 1 },
    rejectedItems: { type: [rejectedItemSchema], default: () => [] },
    rejectionEvidenceFingerprint: { type: String, required: true, index: true },
    repairEvidenceFingerprint: { type: String, default: "" },
    approvedCount: { type: Number, default: 0 },
    adoptedCount: { type: Number, default: 0 },
    rejectedCount: { type: Number, default: 0 },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    reviewReason: { type: String, default: "" },
    reviewedAt: { type: Date, default: null },
    status: { type: String, enum: ["verified", "invalid"], default: "verified", index: true },
    remoteWrites: { type: Number, default: 0 },
  },
  { timestamps: true }
);

giniAdoptionCompletionReviewSchema.index({ merchantId: 1, adoptionJobId: 1, createdAt: -1 });
giniAdoptionCompletionReviewSchema.index(
  { merchantId: 1, adoptionJobId: 1, rejectionEvidenceFingerprint: 1, repairEvidenceFingerprint: 1 },
  { unique: true }
);

export const GiniAdoptionCompletionReview = mongoose.model(
  "GiniAdoptionCompletionReview",
  giniAdoptionCompletionReviewSchema
);
