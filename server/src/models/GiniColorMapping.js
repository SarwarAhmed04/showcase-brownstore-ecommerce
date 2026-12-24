import mongoose from "mongoose";

const giniColorMappingSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    platform: { type: String, required: true, default: "gini" },
    colorKey: { type: String, required: true },
    sourceColorId: { type: String, default: "" },
    labels: {
      ku: { type: String, default: "" },
      en: { type: String, default: "" },
      ar: { type: String, default: "" },
    },
    giniAttributeId: { type: String, default: "" },
    giniColorValue: { type: String, default: "" },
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

giniColorMappingSchema.index({ merchantId: 1, platform: 1, colorKey: 1 }, { unique: true });
giniColorMappingSchema.index({ merchantId: 1, status: 1 });

export const GiniColorMapping = mongoose.model("GiniColorMapping", giniColorMappingSchema);
