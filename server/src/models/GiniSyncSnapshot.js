import mongoose from "mongoose";

const giniSyncSnapshotSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true },
    ibsherId: { type: String, default: "" },
    sku: { type: String, default: "" },
    giniProductId: { type: String, default: "" },
    productType: { type: String, default: "simple" },
    outboundFingerprint: { type: String, default: "" },
    proposedPrice: { type: Number, default: null },
    proposedStock: { type: Number, default: null },
    commissionPercentage: { type: Number, default: 0 },
    variantSkus: { type: [String], default: [] },
    variantFingerprint: { type: String, default: "" },
    mappingRevisionStamp: { type: String, default: "" },
    commissionRevisionStamp: { type: String, default: "" },
    status: { type: String, enum: ["verified", "pending", "failed"], default: "pending", index: true },
    verifiedAt: { type: Date, default: null },
    lastAction: { type: String, default: "" },
    lastJobId: { type: String, default: "" },
    lastAttemptId: { type: String, default: "" },
  },
  { timestamps: true }
);

giniSyncSnapshotSchema.index({ merchantId: 1, brownstoreProductId: 1 }, { unique: true });
giniSyncSnapshotSchema.index({ merchantId: 1, sku: 1 });
giniSyncSnapshotSchema.index({ merchantId: 1, status: 1 });

export const GiniSyncSnapshot = mongoose.model("GiniSyncSnapshot", giniSyncSnapshotSchema);
