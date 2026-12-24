import mongoose from "mongoose";

const giniSkuGroupIndexSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, unique: true },
    groupCount: { type: Number, default: 0 },
    productsInGroups: { type: Number, default: 0 },
    rebuiltAt: { type: Date, default: null },
  },
  { timestamps: true }
);

export const GiniSkuGroupIndex = mongoose.model("GiniSkuGroupIndex", giniSkuGroupIndexSchema);
