import mongoose from "mongoose";
import { SKU_COORDINATION_COLLECTION } from "../utils/giniSkuCoordination.js";

const giniSkuCoordinationSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true },
    skuKey: { type: String, required: true },
    epoch: { type: Number, required: true, min: 0, default: 0 },
    holder: { type: String, required: true, enum: ["", "ownership_mutation", "send"], default: "" },
    holderToken: { type: String, default: "" },
    ownershipVersion: { type: Number, required: true, min: 0, default: 0 },
  },
  {
    timestamps: true,
    collection: SKU_COORDINATION_COLLECTION,
    autoIndex: false,
    autoCreate: false,
  }
);

giniSkuCoordinationSchema.index(
  { merchantId: 1, skuKey: 1 },
  { unique: true, name: "merchant_sku_coordination_unique" }
);

export const GiniSkuCoordination = mongoose.model("GiniSkuCoordination", giniSkuCoordinationSchema);
