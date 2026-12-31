import mongoose from "mongoose";

const recoveredItemSchema = new mongoose.Schema(
  {
    brownstoreProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "" },
    giniProductId: { type: String, default: "" },
    verified: { type: Boolean, default: false },
    identityPersisted: { type: Boolean, default: false },
    snapshotPersisted: { type: Boolean, default: false },
  },
  { _id: false }
);

const giniAdoptionRejectedRecoverySchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    connectionMerchantId: { type: String, required: true },
    sourceJobId: { type: String, required: true, index: true },
    reviewId: { type: String, default: "" },
    brownstoreProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "" },
    giniProductId: { type: String, default: "" },
    items: { type: [recoveredItemSchema], default: () => [] },
    status: {
      type: String,
      enum: ["intent", "interrupted", "verified", "failed"],
      default: "intent",
      index: true,
    },
    stage: {
      type: String,
      enum: ["intent_created", "identity_persisted", "snapshot_persisted", "independently_verified", "audit_recorded"],
      default: "intent_created",
    },
    identityPersisted: { type: Boolean, default: false },
    snapshotPersisted: { type: Boolean, default: false },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    recoveryReason: { type: String, default: "" },
    recoveredAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
    remoteWrites: { type: Number, default: 0 },
  },
  { timestamps: true }
);

giniAdoptionRejectedRecoverySchema.index({ merchantId: 1, sourceJobId: 1, createdAt: -1 });
giniAdoptionRejectedRecoverySchema.index(
  { merchantId: 1, sourceJobId: 1, brownstoreProductId: 1 },
  { unique: true }
);
giniAdoptionRejectedRecoverySchema.index({ merchantId: 1, sourceJobId: 1, status: 1 });

export const GiniAdoptionRejectedRecovery = mongoose.model(
  "GiniAdoptionRejectedRecovery",
  giniAdoptionRejectedRecoverySchema
);
