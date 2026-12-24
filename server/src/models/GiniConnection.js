import mongoose from "mongoose";

const giniConnectionSchema = new mongoose.Schema(
  {
    singletonKey: { type: String, required: true, unique: true, default: "default" },
    baseUrl: { type: String, default: "https://merchant.gini.iq" },
    clientIdEnc: { type: String, default: "", select: false },
    clientSecretEnc: { type: String, default: "", select: false },
    clientIdPrefix: { type: String, default: "" },
    hasClientId: { type: Boolean, default: false },
    hasClientSecret: { type: Boolean, default: false },
    signatureVersion: { type: Number, default: 2 },
    lastStatus: { type: String, default: "not_configured" },
    lastHttpStatus: { type: Number, default: 0 },
    lastEndpoint: { type: String, default: "" },
    lastError: { type: String, default: "" },
    lastAuthOk: { type: Boolean, default: false },
    lastTestedAt: { type: Date, default: null },
    lastSuccessAt: { type: Date, default: null },
    merchantId: { type: String, default: "" },
    merchantName: { type: String, default: "" },
  },
  { timestamps: true }
);

export const GiniConnection = mongoose.model("GiniConnection", giniConnectionSchema);
