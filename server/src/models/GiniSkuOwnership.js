import mongoose from "mongoose";

const candidateSchema = new mongoose.Schema(
  {
    productId: { type: String, required: true },
    vendorId: { type: String, required: true },
    giniProductId: { type: String, default: "" },
  },
  { _id: false }
);

const giniSkuOwnershipSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true },
    skuKey: { type: String, required: true },
    relationship: {
      type: String,
      required: true,
      enum: ["duplicate_listing", "distinct_products", "variant_family"],
    },
    status: {
      type: String,
      required: true,
      enum: ["unresolved", "selected", "conflict", "variant_deferred"],
      validate: {
        validator() {
          if (this.status !== "selected") return true;
          return this.relationship === "duplicate_listing" && Boolean(this.ownerProductId) && Boolean(this.ownerVendorId);
        },
        message: "selected ownership requires duplicate_listing and exact product and vendor ids",
      },
    },
    ownerProductId: { type: String, default: "" },
    ownerVendorId: { type: String, default: "" },
    version: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isInteger, message: "version must be an integer" },
    },
    candidateFingerprint: {
      type: String,
      required: true,
      validate: { validator: (value) => /^[a-f0-9]{64}$/.test(String(value || "")), message: "fingerprint must be sha256" },
    },
    candidates: {
      type: [candidateSchema],
      required: true,
      validate: { validator: (value) => Array.isArray(value) && value.length >= 2, message: "a group needs every candidate" },
    },
    selectedBy: { type: String, default: "" },
    selectedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: "giniskuownerships",
    autoIndex: false,
    autoCreate: false,
  }
);

giniSkuOwnershipSchema.index(
  { merchantId: 1, skuKey: 1 },
  { unique: true, name: "merchant_sku_unique" }
);

giniSkuOwnershipSchema.index(
  { merchantId: 1, ownerProductId: 1 },
  {
    unique: true,
    name: "merchant_owner_product_unique",
    partialFilterExpression: { status: "selected", relationship: "duplicate_listing" },
  }
);

export const GINI_SKU_OWNERSHIP_COLLECTION = "giniskuownerships";

export const GiniSkuOwnership = mongoose.model("GiniSkuOwnership", giniSkuOwnershipSchema);
