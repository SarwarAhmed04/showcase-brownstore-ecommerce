import mongoose from "mongoose";

const giniRemoteCatalogProductSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    snapshotId: { type: String, required: true, index: true },
    previewJobId: { type: String, required: true, index: true },
    giniProductId: { type: String, required: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "", index: true },
    price: { type: Number, default: null },
    quantity: { type: Number, default: null },
    visibility: { type: mongoose.Schema.Types.Mixed, default: null },
    hasPrice: { type: Boolean, default: false },
    hasStock: { type: Boolean, default: false },
    hasVisibility: { type: Boolean, default: false },
    categoryId: { type: String, default: "" },
    subcategoryId: { type: String, default: "" },
    categoryAvailable: { type: Boolean, default: false },
    subcategoryAvailable: { type: Boolean, default: false },
    productType: { type: String, default: "" },
    variantCount: { type: Number, default: null },
    variantsAvailable: { type: Boolean, default: false },
    variantSkus: { type: [String], default: [] },
    duplicateRemoteId: { type: Boolean, default: false },
    listPage: { type: Number, default: 0 },
    fetchedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

giniRemoteCatalogProductSchema.index({ snapshotId: 1, giniProductId: 1 }, { unique: true });
giniRemoteCatalogProductSchema.index({ snapshotId: 1, sku: 1 });
giniRemoteCatalogProductSchema.index({ snapshotId: 1, skuNormalized: 1 });

export const GiniRemoteCatalogProduct = mongoose.model(
  "GiniRemoteCatalogProduct",
  giniRemoteCatalogProductSchema
);
