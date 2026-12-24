import mongoose from "mongoose";

const giniAttributeSchema = new mongoose.Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    type: { type: String, default: "" },
    values: { type: [String], default: [] },
  },
  { _id: false }
);

const giniAttributeSnapshotSchema = new mongoose.Schema(
  {
    merchantId: { type: String, required: true, unique: true },
    attributes: { type: [giniAttributeSchema], default: [] },
    colorAttributeId: { type: String, default: "" },
    sizeAttributeId: { type: String, default: "" },
    colorConfigurationRequired: { type: Boolean, default: true },
    sizeConfigurationRequired: { type: Boolean, default: true },
    refreshedAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
  },
  { timestamps: true }
);

export const GiniAttributeSnapshot = mongoose.model("GiniAttributeSnapshot", giniAttributeSnapshotSchema);
