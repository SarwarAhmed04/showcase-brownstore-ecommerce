#!/usr/bin/env node
/**
 * Read-only sample of three GINI update candidates.
 *
 * Stage A, local selection only:
 *
 *   node src/scripts/giniChangedUpdateLiveSample.js --confirm-production
 *
 * Stage B, after those three identities are reviewed:
 *
 *   node src/scripts/giniChangedUpdateLiveSample.js --confirm-production --live \
 *     --reviewed=local_price|PRODUCT_ID|SKU|GINI_ID \
 *     --reviewed=local_quantity|PRODUCT_ID|SKU|GINI_ID \
 *     --reviewed=local_price_and_quantity|PRODUCT_ID|SKU|GINI_ID
 *
 * Stage B loads the category tree once and allows three direct product GETs.
 * It does not search, write MongoDB, or authorize an update.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText, writeGateSnapshot } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniVariantParentOwner } from "../models/GiniVariantParentOwner.js";
import { Product } from "../models/Product.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { PREFLIGHT_BATCH_SIZE, runChangedUpdatePreflight } from "../utils/giniChangedUpdatePreflight.js";
import { isLocalUpdateCandidate } from "../utils/giniChangedUpdateCandidateBreakdown.js";
import {
  assertOwnerScanComplete,
  createOwnerIndex,
  observeNormalizedOwner,
  parentOwnerIndex,
} from "../utils/giniChangedUpdateOwnershipVerification.js";
import {
  SAMPLE_GET_LIMIT,
  classifySampleCandidate,
  createBoundedGetPerform,
  readSampleProduct,
  reviewedSelectionMatches,
  selectLiveSamples,
  verifySelectedSamples,
} from "../utils/giniChangedUpdateLiveSample.js";
import { createPreflightReaders } from "./giniChangedUpdatePreflight.js";

const SAMPLE_TYPES = new Set(["local_price", "local_quantity", "local_price_and_quantity"]);

export function parseLiveSampleArgs(argv) {
  const result = { confirmProduction: false, help: false, live: false, reviewed: [], error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--live") result.live = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else if (arg.startsWith("--reviewed=")) {
      const parts = arg.slice("--reviewed=".length).split("|");
      if (parts.length !== 4 || !SAMPLE_TYPES.has(parts[0]) || !parts[1] || !parts[2] || !parts[3]) {
        result.error = result.error || "reviewed_refused";
      } else {
        result.reviewed.push({ candidate: parts[0], productId: parts[1], sku: parts[2], giniProductId: parts[3] });
      }
    } else result.error = result.error || "unknown_argument";
  }
  if (result.live && !result.error) {
    const counts = new Map();
    for (const row of result.reviewed) counts.set(row.candidate, (counts.get(row.candidate) || 0) + 1);
    if (result.reviewed.length !== 3 || [...SAMPLE_TYPES].some((type) => counts.get(type) !== 1)) {
      result.error = "reviewed_required";
    }
  }
  return result;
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

function sampleRow(row) {
  return {
    candidate: row.candidate,
    productId: row.productId,
    sku: row.sku,
    skuKey: row.skuKey,
    giniProductId: row.giniProductId,
    locallyBlocked: row.locallyBlocked === true,
    duplicateOwnership: row.duplicateOwnership,
    multiColor: row.multiColor === true,
    oneColor: row.oneColor === true,
    confirmedPrice: row.confirmedPrice,
    confirmedQuantity: row.confirmedQuantity,
    currentPrice: row.currentPrice,
    currentQuantity: row.currentQuantity,
    categoryId: row.categoryId,
    subcategoryId: row.subcategoryId,
  };
}

async function main() {
  const parsed = parseLiveSampleArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Stage A selects three candidates locally. Stage B reads them after --live and the reviewed identities. No update is authorized.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    process.stdout.write(`${JSON.stringify({
      readOnly: true,
      writesIssued: 0,
      giniRequests: 0,
      updateAuthorization: false,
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
    const candidates = [];
    await runChangedUpdatePreflight({
      ...createPreflightReaders(),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      batchSize: PREFLIGHT_BATCH_SIZE,
      classify: classifySampleCandidate,
      onRow: (row) => {
        if (isLocalUpdateCandidate(row)) candidates.push(sampleRow(row));
      },
    });
    const index = await streamOwnerIndex(candidates.map((row) => row.skuKey));
    const parents = parentOwnerIndex(await GiniVariantParentOwner.find({})
      .select("skuKey parentSku productId vendorId status")
      .lean());
    const selected = selectLiveSamples(candidates, {
      ownersBySku: index.owners,
      parents,
      unreadable: index.unreadable,
    });
    candidates.length = 0;
    if (!selected.ok) {
      process.stdout.write(`${sanitizeText(JSON.stringify({
        readOnly: true,
        stage: "local_selection",
        writesIssued: 0,
        giniRequests: 0,
        updateAuthorization: false,
        reason: selected.reason,
        missing: selected.missing,
      }, null, 2))}\n`);
      process.exitCode = 2;
      return;
    }
    if (!parsed.live) {
      process.stdout.write(`${sanitizeText(JSON.stringify({
        readOnly: true,
        stage: "local_selection",
        writesIssued: 0,
        giniRequests: 0,
        updateAuthorization: false,
        samples: selected.samples,
        gates: writeGateSnapshot(process.env),
        database: target.database,
        loopback: target.loopback === true,
      }, null, 2))}\n`);
      return;
    }
    if (!reviewedSelectionMatches(selected.samples, parsed.reviewed)) {
      process.stdout.write(`${sanitizeText(JSON.stringify({
        readOnly: true,
        stage: "live_verification",
        writesIssued: 0,
        giniRequests: 0,
        updateAuthorization: false,
        reason: "selection_not_reviewed",
      }, null, 2))}\n`);
      process.exitCode = 2;
      return;
    }
    const { fetchGiniCategoryTree, getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      process.stdout.write(`${sanitizeText(JSON.stringify({
        readOnly: true,
        stage: "live_verification",
        writesIssued: 0,
        giniRequests: 0,
        updateAuthorization: false,
        reason: "connection_required",
      }, null, 2))}\n`);
      process.exitCode = 2;
      return;
    }
    const tree = await fetchGiniCategoryTree();
    const budget = createBoundedGetPerform(performGiniRequest, SAMPLE_GET_LIMIT);
    const live = await verifySelectedSamples({
      samples: selected.samples,
      reviewed: parsed.reviewed,
      categories: tree?.categories,
      readProduct: (sample) => readSampleProduct(sample.sku, budget),
    });
    process.stdout.write(`${sanitizeText(JSON.stringify({
      readOnly: true,
      stage: "live_verification",
      ...live,
      gates: writeGateSnapshot(process.env),
      database: target.database,
      loopback: target.loopback === true,
    }, null, 2))}\n`);
    if (!live.ok) process.exitCode = 2;
  } catch (err) {
    console.error(sanitizeText(err?.message || err));
    process.exitCode = 3;
  } finally {
    await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
