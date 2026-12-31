import mongoose from "mongoose";

const giniAdoptionRejectedRepairSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    connectionMerchantId: { type: String, required: true },
    sourceJobId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "" },
    giniProductId: { type: String, default: "" },
    identityFound: { type: Boolean, default: false },
    snapshotFound: { type: Boolean, default: false },
    liveVerified: { type: Boolean, default: false },
    status: { type: String, enum: ["verified", "failed"], default: "failed", index: true },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    repairReason: { type: String, default: "" },
    repairedAt: { type: Date, default: null },
    remoteWrites: { type: Number, default: 0 },
  },
  { timestamps: true }
);

giniAdoptionRejectedRepairSchema.index({ merchantId: 1, sourceJobId: 1, createdAt: -1 });
giniAdoptionRejectedRepairSchema.index(
  { merchantId: 1, sourceJobId: 1, brownstoreProductId: 1 },
  { unique: true }
);

export const GiniAdoptionRejectedRepair = mongoose.model(
  "GiniAdoptionRejectedRepair",
  giniAdoptionRejectedRepairSchema
);
