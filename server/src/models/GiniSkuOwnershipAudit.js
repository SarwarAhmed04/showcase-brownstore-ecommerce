import mongoose from "mongoose";

const candidateSchema = new mongoose.Schema(
  {
    productId: { type: String, required: true },
    vendorId: { type: String, required: true },
    giniProductId: { type: String, default: "" },
  },
  { _id: false }
);

const remoteLinkSchema = new mongoose.Schema(
  {
    productId: { type: String, required: true },
    giniProductId: { type: String, default: "" },
  },
  { _id: false }
);

export function rejectGiniSkuOwnershipAuditMutation() {
  const error = new Error("Audit records are append-only.");
  error.code = "audit_append_only";
  throw error;
}

function rejectLoadedAuditSave() {
  if (this.isNew === false) rejectGiniSkuOwnershipAuditMutation();
}

const giniSkuOwnershipAuditSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, immutable: true },
    skuKey: { type: String, required: true, immutable: true },
    version: {
      type: Number,
      required: true,
      min: 1,
      immutable: true,
      validate: { validator: Number.isInteger, message: "version must be an integer" },
    },
    action: {
      type: String,
      required: true,
      immutable: true,
      enum: ["classify", "select", "conflict", "clear"],
    },
    relationship: {
      type: String,
      required: true,
      immutable: true,
      enum: ["duplicate_listing", "distinct_products", "variant_family"],
    },
    status: { type: String, required: true, immutable: true, enum: ["recorded"] },
    ownerProductId: { type: String, default: "", immutable: true },
    ownerVendorId: { type: String, default: "", immutable: true },
    previousOwnerProductId: { type: String, default: "", immutable: true },
    previousVersion: { type: Number, default: 0, immutable: true },
    candidateFingerprint: {
      type: String,
      required: true,
      immutable: true,
      validate: { validator: (value) => /^[a-f0-9]{64}$/.test(String(value || "")), message: "fingerprint must be sha256" },
    },
    candidates: {
      type: [candidateSchema],
      required: true,
      immutable: true,
      validate: { validator: (value) => Array.isArray(value) && value.length >= 2, message: "a group needs every candidate" },
    },
    preservedRemoteIds: { type: [remoteLinkSchema], default: () => [], immutable: true },
    administratorId: { type: String, required: true, immutable: true },
    reasonCode: { type: String, default: "", immutable: true },
  },
  {
    timestamps: true,
    collection: "giniskuownershipaudits",
    autoIndex: false,
    autoCreate: false,
  }
);

giniSkuOwnershipAuditSchema.index(
  { merchantId: 1, skuKey: 1, version: 1 },
  { unique: true, name: "merchant_sku_version_unique" }
);

giniSkuOwnershipAuditSchema.pre("save", rejectLoadedAuditSave);
for (const operation of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "findOneAndReplace",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
]) {
  giniSkuOwnershipAuditSchema.pre(operation, rejectGiniSkuOwnershipAuditMutation);
}

export const GINI_SKU_OWNERSHIP_AUDIT_COLLECTION = "giniskuownershipaudits";

export const GiniSkuOwnershipAudit = mongoose.model("GiniSkuOwnershipAudit", giniSkuOwnershipAuditSchema);
