#!/usr/bin/env node
/**
 * Read-only live verification for the selected GINI price-only alternative.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniAlternativePricePilotLive.js --confirm-production
 *
 * Revalidates NJ---138 locally, loads the GINI category tree, then makes one
 * direct product GET. A 404 does not search, and a failed GET is not retried.
 * No preview, sync, MongoDB write, or update authorization.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniSyncProductResult } from "../models/GiniSyncProductResult.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { GiniVariantParentOwner } from "../models/GiniVariantParentOwner.js";
import { Product } from "../models/Product.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { PREFLIGHT_BATCH_SIZE } from "../utils/giniChangedUpdatePreflight.js";
import {
  assertOwnerScanComplete,
  createOwnerIndex,
  observeNormalizedOwner,
  parentOwnerIndex,
} from "../utils/giniChangedUpdateOwnershipVerification.js";
import {
  classifyAlternativePriceCandidate,
  excludedPilotMatchesAllowlist,
} from "../utils/giniAlternativePricePilot.js";
import {
  ALTERNATIVE_LIVE_TARGET,
  alternativeLiveReport,
  alternativeLiveTargetAllowed,
  assessAlternativeLiveLocal,
  resolveAlternativeLiveSend,
  verifyAlternativeLiveProduct,
} from "../utils/giniAlternativePricePilotLive.js";
import { createGetOnlyPerform } from "./giniSingleSkuVerification.js";
import { readSampleProduct } from "../utils/giniChangedUpdateLiveSample.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";

const PRODUCT_FIELDS = "itemCode price discountPrice ibsherDiscountPrice isActive name description brand category subCategory collectionName createdBy variants overrides";
const SEND_FIELDS = "productId sku skuKey giniProductId payloadHash createPayloadHash";
const CREATE_FIELDS = "productId sku skuKey giniProductId payloadHash giniPrice quantity imageCount classification createdAt";
const AUDIT_FIELDS = "skuKey giniProductId kind method status requestSent previousPayloadHash nextPayloadHash confirmsPayloadHash changes body createdAt";

export function parseAlternativeLiveArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  const target = ALTERNATIVE_LIVE_TARGET;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else if (arg.startsWith("--sku=") && normalizeGiniItemCode(arg.slice("--sku=".length)) !== target.sku) result.error = "sku_not_allowed";
    else if (arg.startsWith("--product-id=") && arg.slice("--product-id=".length).trim() !== target.productId) result.error = "product_not_allowed";
    else if (arg.startsWith("--gini-product-id=") && arg.slice("--gini-product-id=".length).trim() !== target.giniProductId) result.error = "gini_product_not_allowed";
    else if (arg.startsWith("--sku=") || arg.startsWith("--product-id=") || arg.startsWith("--gini-product-id=")) continue;
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

function writeReport(report, exitCode = 0) {
  process.stdout.write(`${sanitizeText(JSON.stringify(report))}\n`);
  if (exitCode) process.exitCode = exitCode;
}

async function streamOwnerIndex(wantedKeys) {
  const index = createOwnerIndex(wantedKeys, (id) => mongoose.isValidObjectId(id));
  if (!index.wanted.size) {
    index.complete = true;
    return index;
  }
  const cursor = Product.find({ itemCode: { $type: "string", $ne: "" } })
    .select("_id itemCode createdBy")
    .lean()
    .cursor({ batchSize: PREFLIGHT_BATCH_SIZE });
  try {
    for await (const doc of cursor) observeNormalizedOwner(index, doc);
    index.complete = true;
  } finally {
    await cursor.close();
  }
  assertOwnerScanComplete(index);
  return index;
}

async function loadLocalRow() {
  const target = ALTERNATIVE_LIVE_TARGET;
  const skuKey = giniSkuKey(target.sku);
  const [product, sends, rules, eligibility, protectedVariantSkuKeys] = await Promise.all([
    Product.findById(target.productId).select(PRODUCT_FIELDS).lean(),
    GiniSyncSendState.find({
      partner: "gini",
      $or: [{ productId: target.productId }, { skuKey }, { giniProductId: target.giniProductId }],
    }).select(SEND_FIELDS).lean(),
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
    loadProtectedVariantSkuKeys(),
  ]);
  const resolved = resolveAlternativeLiveSend(sends);
  if (!product || String(product._id) !== target.productId || giniSkuKey(product.itemCode) !== skuKey) {
    return { row: null, reason: product ? "identity_mismatch" : "product_missing" };
  }
  if (resolved.reason) return { row: null, reason: resolved.reason };
  const send = resolved.send;
  const [creates, audits] = await Promise.all([
    GiniSyncProductResult.find({
      partner: "gini",
      productId: target.productId,
      giniProductId: target.giniProductId,
      classification: { $in: ["CREATED", "ALREADY_EXISTS"] },
    }).select(CREATE_FIELDS).lean(),
    GiniProductUpdateAudit.find({
      partner: "gini",
      skuKey,
      giniProductId: target.giniProductId,
      requestSent: true,
      kind: { $ne: "image_replacement" },
      status: { $in: ["updated", "reconciled_applied"] },
    }).select(AUDIT_FIELDS).lean(),
  ]);
  const row = classifyAlternativePriceCandidate({
    send,
    product,
    creates,
    audits,
    rules,
    eligibility,
    ownerRows: [{ _id: product._id, itemCode: product.itemCode }],
    protectedVariantSkuKeys,
  });
  return { row, reason: "" };
}

async function main() {
  const parsed = parseAlternativeLiveArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only live check for NJ---138. One direct product GET. No update is authorized. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    writeReport(alternativeLiveReport({ reason: parsed.error || "confirm_required" }), parsed.error ? 2 : 4);
    return;
  }
  if (!alternativeLiveTargetAllowed() || !excludedPilotMatchesAllowlist()) {
    writeReport(alternativeLiveReport({ reason: "pilot_target_mismatch" }), 2);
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
    await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 15000,
      autoIndex: false,
      autoCreate: false,
      maxPoolSize: 1,
      readPreference: "primary",
    });
    const loaded = await loadLocalRow();
    if (loaded.reason) {
      writeReport(alternativeLiveReport({ reason: loaded.reason }), 2);
      return;
    }
    const skuKey = giniSkuKey(ALTERNATIVE_LIVE_TARGET.sku);
    const index = await streamOwnerIndex([skuKey]);
    const parents = parentOwnerIndex(await GiniVariantParentOwner.find({})
      .select("skuKey parentSku productId vendorId status")
      .lean());
    const ownership = {
      owners: index.owners.get(skuKey) || [],
      parentOwner: parents.get(skuKey) || null,
      unreadable: index.unreadable.has(skuKey),
      ownerScanComplete: index.complete === true,
    };
    const local = assessAlternativeLiveLocal(loaded.row, ownership);
    if (!local.ok) {
      writeReport(local.report, 2);
      return;
    }
    const { fetchGiniCategoryTree, getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      writeReport(alternativeLiveReport({ ...local.report, reason: "connection_required", giniProductRequests: 0 }), 2);
      return;
    }
    let categories = null;
    try {
      const tree = await fetchGiniCategoryTree();
      if (tree?.connectionRequired) {
        writeReport(alternativeLiveReport({ ...local.report, reason: "connection_required", giniProductRequests: 0 }), 2);
        return;
      }
      categories = tree?.categories;
    } catch {
      writeReport(alternativeLiveReport({
        ...local.report,
        reason: "category_tree_unavailable",
        giniProductRequests: 0,
      }), 2);
      return;
    }
    const guarded = createGetOnlyPerform(performGiniRequest, ALTERNATIVE_LIVE_TARGET.sku);
    const report = await verifyAlternativeLiveProduct({
      row: loaded.row,
      ...ownership,
      categories,
      readProduct: (sku) => readSampleProduct(sku, guarded),
    });
    writeReport(report, 0);
  } catch (err) {
    if (err?.code === "owner_scan_incomplete") {
      writeReport(alternativeLiveReport({ reason: "owner_scan_incomplete" }), 2);
      return;
    }
    console.error(sanitizeText(err?.message || err));
    process.exitCode = 3;
  } finally {
    await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
