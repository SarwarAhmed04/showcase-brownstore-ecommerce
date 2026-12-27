import mongoose from "mongoose";
import { GiniChangedSyncCampaign } from "../models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignConfirmation } from "../models/GiniChangedSyncCampaignConfirmation.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignSku } from "../models/GiniChangedSyncCampaignSku.js";
import { GiniFullSyncItem } from "../models/GiniFullSyncItem.js";
import { GiniFullSyncJob } from "../models/GiniFullSyncJob.js";
import { GiniFullSyncWorkerLock } from "../models/GiniFullSyncWorkerLock.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniProductWriteLock } from "../models/GiniProductWriteLock.js";
import { GiniSyncOneCreateLock } from "../models/GiniSyncOneCreateLock.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { GiniBaselineAdoption } from "../models/GiniBaselineAdoption.js";
import { GiniClientError } from "./giniClient.js";

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

const REQUIRED_INDEXES = [
  { model: GiniChangedSyncCampaign, keys: { merchantId: 1, status: 1, createdAt: -1 }, unique: false },
  { model: GiniChangedSyncCampaignItem, keys: { campaignId: 1, brownstoreProductId: 1 }, unique: true },
  { model: GiniChangedSyncCampaignItem, keys: { merchantId: 1, campaignId: 1, skuNormalized: 1, brownstoreProductId: 1 }, unique: false },
  { model: GiniChangedSyncCampaignSku, keys: { campaignId: 1, skuNormalized: 1 }, unique: true },
  { model: GiniChangedSyncCampaignConfirmation, keys: { merchantId: 1, campaignId: 1, createdAt: -1 }, unique: false },
  { model: GiniFullSyncJob, keys: { merchantId: 1, createdAt: -1 }, unique: false },
  { model: GiniFullSyncItem, keys: { merchantId: 1, jobId: 1, brownstoreProductId: 1 }, unique: true },
  { model: GiniFullSyncWorkerLock, keys: { merchantId: 1 }, unique: true },
  { model: GiniProductWriteLock, keys: { merchantId: 1, brownstoreProductId: 1 }, unique: true },
  { model: GiniSyncOneCreateLock, keys: { merchantId: 1, sku: 1 }, unique: true },
  { model: GiniProductIdentity, keys: { merchantId: 1, brownstoreProductId: 1 }, unique: true },
  { model: GiniProductIdentity, keys: { merchantId: 1, giniProductId: 1 }, unique: true },
  { model: GiniSyncSnapshot, keys: { merchantId: 1, brownstoreProductId: 1 }, unique: true },
  { model: GiniBaselineAdoption, keys: { merchantId: 1, brownstoreProductId: 1, createdAt: -1 }, unique: false },
];

function sameKeys(actual = {}, expected = {}) {
  const actualKeys = Object.keys(actual);
  const expectedKeys = Object.keys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key, index) => actualKeys[index] === key && Number(actual[key]) === Number(expected[key]));
}

async function listCollectionIndexes(model) {
  const collection = model.collection;
  if (!collection) return [];
  try {
    return await collection.indexes();
  } catch (err) {
    if (err?.code === 26 || err?.codeName === "NamespaceNotFound") return [];
    throw err;
  }
}

export async function evaluateGiniSafetyIndexPreflight() {
  if (mongoose.connection.readyState !== 1) {
    return {
      ok: false,
      blocker: "required_index_missing",
      message: "Database connection is not ready for read-only index verification.",
      missing: [{ collection: "", keys: {}, unique: false, reason: "not_connected" }],
    };
  }
  const missing = [];
  for (const required of REQUIRED_INDEXES) {
    const indexes = await listCollectionIndexes(required.model);
    const match = indexes.find((index) => sameKeys(index.key, required.keys));
    if (!match) {
      missing.push({
        collection: required.model.collection.collectionName,
        keys: required.keys,
        unique: required.unique,
        reason: "missing",
      });
      continue;
    }
    if (Boolean(match.unique) !== Boolean(required.unique)) {
      missing.push({
        collection: required.model.collection.collectionName,
        keys: required.keys,
        unique: required.unique,
        reason: "incompatible",
      });
    }
  }
  if (missing.length) {
    return {
      ok: false,
      blocker: missing.some((row) => row.reason === "incompatible") ? "required_index_incompatible" : "required_index_missing",
      message: "A required Gini safety index is missing or incompatible. Execution stays blocked.",
      missing,
    };
  }
  return {
    ok: true,
    blocker: "",
    message: "Required Gini safety indexes are present.",
    missing: [],
  };
}

export async function assertGiniSafetyIndexes() {
  const result = await evaluateGiniSafetyIndexPreflight();
  if (!result.ok) fail(result.message, 409, result.blocker);
  return result;
}

export function requiredGiniSafetyIndexes() {
  return REQUIRED_INDEXES.map((row) => ({
    collection: row.model.collection.collectionName,
    keys: row.keys,
    unique: row.unique,
  }));
}
