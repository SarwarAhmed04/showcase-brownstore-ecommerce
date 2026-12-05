#!/usr/bin/env node
/**
 * Read-only local preflight for GINI Changed Update candidates.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniChangedUpdatePreflight.js --confirm-production
 *
 * Counts saved BrownStore records in _id batches. It does not call GINI, start a
 * preview or sync, write MongoDB, or authorize an update.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText, writeGateSnapshot } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniSyncProductResult } from "../models/GiniSyncProductResult.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { Product } from "../models/Product.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import {
  PREFLIGHT_BATCH_MAX,
  PREFLIGHT_BATCH_MIN,
  PREFLIGHT_BATCH_SIZE,
  runChangedUpdatePreflight,
} from "../utils/giniChangedUpdatePreflight.js";

const PRODUCT_FIELDS = "itemCode price discountPrice ibsherDiscountPrice isActive name description brand category subCategory collectionName createdBy variants overrides";
const SEND_FIELDS = "productId sku skuKey giniProductId payloadHash createPayloadHash";
const CREATE_FIELDS = "productId sku skuKey giniProductId payloadHash giniPrice quantity imageCount classification createdAt";
const AUDIT_FIELDS = "skuKey giniProductId kind method status requestSent previousPayloadHash nextPayloadHash confirmsPayloadHash changes body createdAt";

export function parsePreflightArgs(argv) {
  const result = { confirmProduction: false, help: false, batchSize: PREFLIGHT_BATCH_SIZE, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else if (arg.startsWith("--batch-size=")) {
      const size = Number(arg.slice("--batch-size=".length));
      if (!Number.isInteger(size) || size < PREFLIGHT_BATCH_MIN || size > PREFLIGHT_BATCH_MAX) result.error = "batch_size_refused";
      else result.batchSize = size;
    } else result.error = result.error || "unknown_argument";
  }
  return result;
}

function objectIds(ids) {
  return ids.filter((id) => mongoose.isValidObjectId(id));
}

export function createPreflightReaders() {
  return {
    async readSendBatch({ afterId, limit }) {
      const query = { partner: "gini" };
      if (afterId) query._id = { $gt: afterId };
      return GiniSyncSendState.find(query).sort({ _id: 1 }).limit(limit).select(SEND_FIELDS).lean();
    },
    async readProducts(ids) {
      const valid = objectIds(ids);
      if (!valid.length) return [];
      return Product.find({ _id: { $in: valid } }).select(PRODUCT_FIELDS).lean();
    },
    async readCreates(sends) {
      const ids = objectIds(sends.map((send) => String(send?.productId || "")));
      if (!ids.length) return [];
      return GiniSyncProductResult.find({
        partner: "gini",
        productId: { $in: ids },
        classification: { $in: ["CREATED", "ALREADY_EXISTS"] },
      }).select(CREATE_FIELDS).lean();
    },
    async readAudits(sends) {
      const skuKeys = [...new Set(sends.map((send) => String(send?.skuKey || "")).filter(Boolean))];
      if (!skuKeys.length) return [];
      return GiniProductUpdateAudit.find({
        partner: "gini",
        skuKey: { $in: skuKeys },
        requestSent: true,
        kind: { $ne: "image_replacement" },
        status: { $in: ["updated", "reconciled_applied"] },
      }).select(AUDIT_FIELDS).lean();
    },
    async readOwners(itemCodes) {
      const codes = [...new Set(itemCodes.map((code) => String(code || "")).filter(Boolean))];
      if (!codes.length) return [];
      return Product.find({ itemCode: { $in: codes } }).select("_id itemCode").lean();
    },
  };
}

async function main() {
  const parsed = parsePreflightArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only local counts. No GINI request and no update authorization. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    process.stdout.write(`${JSON.stringify({
      readOnly: true,
      writesIssued: 0,
      giniRequests: 0,
      localCandidateOnly: true,
      counts: null,
      reason: parsed.error || "confirm_required",
    }, null, 2)}\n`);
    process.exitCode = parsed.error ? 2 : 4;
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  dotenv.config({ path: path.join(root, ".env") });
  const uri = process.env.MONGO_URL || process.env.MONGODB_URI || "";
  const target = describeMongoTarget(uri);
  if (!uri || !target.available || target.database !== "brownstore") {
    console.error("MONGO_URL is missing or is not the brownstore database. No database was opened.");
    process.exitCode = 2;
    return;
  }
  mongoose.set("autoIndex", false);
  mongoose.set("autoCreate", false);
  mongoose.set("strictQuery", true);
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000, autoIndex: false, maxPoolSize: 1, readPreference: "primary" });
    const [rules, eligibility, protectedVariantSkuKeys] = await Promise.all([
      Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
      loadEligibilityContext("gini"),
      loadProtectedVariantSkuKeys(),
    ]);
    const summary = await runChangedUpdatePreflight({
      ...createPreflightReaders(),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      batchSize: parsed.batchSize,
    });
    process.stdout.write(`${sanitizeText(JSON.stringify({
      ...summary,
      gates: writeGateSnapshot(process.env),
      database: target.database,
      loopback: target.loopback === true,
    }, null, 2))}\n`);
  } catch (err) {
    console.error(sanitizeText(err?.message || err));
    process.exitCode = 3;
  } finally {
    await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
