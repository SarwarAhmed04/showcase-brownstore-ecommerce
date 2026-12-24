import mongoose from "mongoose";

const giniVendorMappingSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    platform: { type: String, required: true, default: "gini" },
    groupKey: { type: String, required: true },
    normalizedSku: { type: String, required: true, index: true },
    selectedProductId: { type: String, default: "" },
    selectedIbsherId: { type: String, default: "" },
    selectedVendorId: { type: String, default: "" },
    selectedVendorName: { type: String, default: "" },
    status: {
      type: String,
      enum: ["active", "stale", "cleared"],
      default: "active",
      index: true,
    },
    staleReasons: { type: [String], default: [] },
    candidateFingerprint: { type: String, default: "" },
    previousProductId: { type: String, default: "" },
    previousIbsherId: { type: String, default: "" },
    previousVendorId: { type: String, default: "" },
    previousVendorName: { type: String, default: "" },
    revision: { type: Number, default: 1 },
  },
  { timestamps: true }
);

giniVendorMappingSchema.index({ merchantId: 1, platform: 1, groupKey: 1 }, { unique: true });
giniVendorMappingSchema.index({ merchantId: 1, status: 1 });
giniVendorMappingSchema.index({ merchantId: 1, selectedProductId: 1 });

export const GiniVendorMapping = mongoose.model("GiniVendorMapping", giniVendorMappingSchema);
