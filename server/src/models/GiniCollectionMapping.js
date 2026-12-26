import mongoose from "mongoose";

const giniCollectionMappingSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    platform: { type: String, required: true, default: "gini" },
    brownCategoryId: { type: String, default: "" },
    brownSubcategoryId: { type: String, default: "" },
    brownCollectionId: { type: String, required: true },
    giniCategoryId: { type: String, default: "" },
    giniSubcategoryId: { type: String, default: "" },
    giniCategoryName: { type: String, default: "" },
    giniSubcategoryName: { type: String, default: "" },
    giniCategorySlug: { type: String, default: "" },
    giniSubcategorySlug: { type: String, default: "" },
    mixedHierarchyReviewed: { type: Boolean, default: false },
    reviewedHierarchyKeys: { type: [String], default: [] },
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

giniCollectionMappingSchema.index({ merchantId: 1, platform: 1, brownCollectionId: 1 }, { unique: true });
giniCollectionMappingSchema.index({ merchantId: 1, status: 1 });
giniCollectionMappingSchema.index({ merchantId: 1, brownCategoryId: 1, brownSubcategoryId: 1 });

export const GiniCollectionMapping = mongoose.model("GiniCollectionMapping", giniCollectionMappingSchema);
