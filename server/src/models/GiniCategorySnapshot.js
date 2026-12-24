import mongoose from "mongoose";

const giniSubcategorySchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    slug: { type: String, default: "" },
    isActive: { type: Boolean, default: true },
  },
  { _id: false }
);

const giniCategorySchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    slug: { type: String, default: "" },
    isActive: { type: Boolean, default: true },
    subcategories: { type: [giniSubcategorySchema], default: [] },
  },
  { _id: false }
);

const giniCategorySnapshotSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, unique: true },
    categories: { type: [giniCategorySchema], default: [] },
    categoryCount: { type: Number, default: 0 },
    subcategoryCount: { type: Number, default: 0 },
    refreshedAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
  },
  { timestamps: true }
);

export const GiniCategorySnapshot = mongoose.model("GiniCategorySnapshot", giniCategorySnapshotSchema);
