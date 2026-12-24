import mongoose from "mongoose";

const giniCatalogAuditProductSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    auditId: { type: String, required: true, index: true },
    giniProductId: { type: String, required: true },
    name: { type: String, default: "" },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "", index: true },
    slug: { type: String, default: "" },
    price: { type: Number, default: 0 },
    quantity: { type: Number, default: 0 },
    visibility: { type: String, default: "" },
    image: { type: String, default: "" },
    variantSkus: { type: [String], default: [] },
    variantStatus: { type: String, default: "pending", index: true },
    variantCheckedAt: { type: Date, default: null },
    matchStatus: { type: String, default: "unmatched", index: true },
    protectionStatus: { type: String, default: "unknown", index: true },
    brownstoreProductId: { type: String, default: "" },
    brownstoreIbsherId: { type: String, default: "" },
    brownstoreSku: { type: String, default: "" },
    brownstoreName: { type: String, default: "" },
    vendorId: { type: String, default: "" },
    vendorName: { type: String, default: "" },
    matchCandidates: { type: Array, default: [] },
    recommendedAction: { type: String, default: "" },
    duplicateRemoteId: { type: Boolean, default: false },
  },
  { timestamps: true }
);

giniCatalogAuditProductSchema.index({ merchantId: 1, auditId: 1, giniProductId: 1 }, { unique: true });
giniCatalogAuditProductSchema.index({ merchantId: 1, auditId: 1, matchStatus: 1 });
giniCatalogAuditProductSchema.index({ merchantId: 1, auditId: 1, protectionStatus: 1 });
giniCatalogAuditProductSchema.index({ merchantId: 1, auditId: 1, visibility: 1 });
giniCatalogAuditProductSchema.index({ merchantId: 1, auditId: 1, variantStatus: 1 });

export const GiniCatalogAuditProduct = mongoose.model(
  "GiniCatalogAuditProduct",
  giniCatalogAuditProductSchema
);
