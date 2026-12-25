import mongoose from "mongoose";

const giniSizeMappingSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    platform: { type: String, required: true, default: "gini" },
    sizeKey: { type: String, required: true },
    sourceSize: { type: String, default: "" },
    labels: {
      en: { type: String, default: "" },
      ku: { type: String, default: "" },
      ar: { type: String, default: "" },
    },
    sourceSizeIds: { type: [String], default: [] },
    giniAttributeId: { type: String, default: "" },
    giniSizeValue: { type: String, default: "" },
    status: {
      type: String,
      enum: ["active", "stale", "cleared"],
      default: "active",
      index: true,
    },
    staleReasons: { type: [String], default: [] },
    revision: { type: Number, default: 1 },
  },
  { timestamps: true }
);

giniSizeMappingSchema.index({ merchantId: 1, platform: 1, sizeKey: 1 }, { unique: true });
giniSizeMappingSchema.index({ merchantId: 1, status: 1 });

export const GiniSizeMapping = mongoose.model("GiniSizeMapping", giniSizeMappingSchema);
