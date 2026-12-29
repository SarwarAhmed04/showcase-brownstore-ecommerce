import mongoose from "mongoose";

export const GINI_BASELINE_ADOPTION_RESULTS = ["identity_and_snapshot", "identity_only", "blocked"];
export const GINI_BASELINE_ADOPTION_STATUSES = [
  "ready_for_confirmation",
  "confirming",
  "adopted",
  "blocked",
  "aborted",
  "superseded",
];

const giniBaselineAdoptionSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, index: true },
    brownstoreProductId: { type: String, required: true, index: true },
    sku: { type: String, default: "" },
    skuNormalized: { type: String, default: "" },
    giniProductId: { type: String, default: "" },
    remoteSku: { type: String, default: "" },
    localApprovedPrice: { type: Number, default: null },
    localApprovedStock: { type: Number, default: null },
    remotePrice: { type: Number, default: null },
    remoteStock: { type: Number, default: null },
    remoteVisibility: { type: mongoose.Schema.Types.Mixed, default: null },
    proposedPrice: { type: Number, default: null },
    proposedStock: { type: Number, default: null },
    result: { type: String, enum: GINI_BASELINE_ADOPTION_RESULTS, default: "blocked" },
    blockers: { type: [String], default: [] },
    fingerprint: { type: String, default: "" },
    evidenceVersion: { type: Number, default: 1 },
    scopedMappingStamp: { type: String, default: "" },
    scopedCommissionStamp: { type: String, default: "" },
    sourceFingerprint: { type: String, default: "" },
    mappingRevisionStamp: { type: String, default: "" },
    commissionRevisionStamp: { type: String, default: "" },
    verifiedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    consumedAt: { type: Date, default: null },
    adoptedAt: { type: Date, default: null },
    status: {
      type: String,
      enum: GINI_BASELINE_ADOPTION_STATUSES,
      default: "blocked",
      index: true,
    },
    identityPersisted: { type: Boolean, default: false },
    snapshotPersisted: { type: Boolean, default: false },
    remoteWrites: { type: Number, default: 0 },
    administratorId: { type: String, default: "" },
    administratorEmail: { type: String, default: "" },
    evidence: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
  },
  { timestamps: true }
);

giniBaselineAdoptionSchema.index({ merchantId: 1, brownstoreProductId: 1, createdAt: -1 });
giniBaselineAdoptionSchema.index({ merchantId: 1, brownstoreProductId: 1, status: 1, adoptedAt: -1 });

export const GiniBaselineAdoption = mongoose.model("GiniBaselineAdoption", giniBaselineAdoptionSchema);
