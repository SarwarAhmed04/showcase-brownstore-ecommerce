import mongoose from "mongoose";

const giniDuplicateSkuGroupSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    groupKey: { type: String, required: true },
    displaySku: { type: String, default: "" },
    kinds: { type: [String], default: [] },
    candidateProductIds: { type: [String], default: [] },
    candidateCount: { type: Number, default: 0 },
    vendorCount: { type: Number, default: 0 },
    searchText: { type: String, default: "" },
    fingerprint: { type: String, default: "" },
    giniProductIds: { type: [String], default: [] },
    rebuiltAt: { type: Date, default: null },
  },
  { timestamps: true }
);

giniDuplicateSkuGroupSchema.index({ merchantId: 1, groupKey: 1 }, { unique: true });
giniDuplicateSkuGroupSchema.index({ merchantId: 1, displaySku: 1 });
giniDuplicateSkuGroupSchema.index({ merchantId: 1, searchText: 1 });

export const GiniDuplicateSkuGroup = mongoose.model("GiniDuplicateSkuGroup", giniDuplicateSkuGroupSchema);
