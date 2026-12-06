#!/usr/bin/env node
/**
 * Read-only search for one alternative GINI price-only pilot.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniAlternativePricePilot.js --confirm-production
 *
 * Pages confirmed sends by 250. Rebuilds each local price payload, restores the
 * confirmed price and quantity, and keeps a row only when confirmFullHash is
 * true. Unique ownership comes from one item-code projection. The blocked
 * WK101AI pilot is excluded. No GINI request, preview, sync, or MongoDB write.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniVariantParentOwner } from "../models/GiniVariantParentOwner.js";
import { Product } from "../models/Product.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { PREFLIGHT_BATCH_SIZE, runChangedUpdatePreflight } from "../utils/giniChangedUpdatePreflight.js";
import {
  assertOwnerScanComplete,
  createOwnerIndex,
  observeNormalizedOwner,
  parentOwnerIndex,
} from "../utils/giniChangedUpdateOwnershipVerification.js";
import {
  classifyAlternativePriceCandidate,
  excludedPilotMatchesAllowlist,
  selectAlternativePricePilot,
  slimAlternativePriceRow,
} from "../utils/giniAlternativePricePilot.js";
import { createPreflightReaders } from "./giniChangedUpdatePreflight.js";

export function parseAlternativePricePilotArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else result.error = result.error || "unknown_argument";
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

function refusal(reason, exitCode) {
  process.stdout.write(`${JSON.stringify({
    found: false,
    readOnly: true,
    writesIssued: 0,
    giniRequests: 0,
    updateAuthorization: false,
    reason,
  })}\n`);
  process.exitCode = exitCode;
}

async function main() {
  const parsed = parseAlternativePricePilotArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only alternative price pilot search. No GINI request and no update authorization. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    refusal(parsed.error || "confirm_required", parsed.error ? 2 : 4);
    return;
  }
  if (!excludedPilotMatchesAllowlist()) {
    refusal("pilot_target_mismatch", 2);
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
    const [rules, eligibility, protectedVariantSkuKeys] = await Promise.all([
      Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
      loadEligibilityContext("gini"),
      loadProtectedVariantSkuKeys(),
    ]);
    const retained = [];
    await runChangedUpdatePreflight({
      ...createPreflightReaders(),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      batchSize: PREFLIGHT_BATCH_SIZE,
      classify: classifyAlternativePriceCandidate,
      onRow: (row) => {
        const slim = slimAlternativePriceRow(row);
        if (slim) retained.push(slim);
      },
    });
    const index = await streamOwnerIndex(retained.map((row) => row.skuKey));
    const parents = parentOwnerIndex(await GiniVariantParentOwner.find({})
      .select("skuKey parentSku productId vendorId status")
      .lean());
    const report = selectAlternativePricePilot(retained, {
      ownersBySku: index.owners,
      parents,
      unreadable: index.unreadable,
      ownerScanComplete: index.complete === true,
    });
    retained.length = 0;
    process.stdout.write(`${sanitizeText(JSON.stringify(report))}\n`);
  } catch (err) {
    if (err?.code === "owner_scan_incomplete") {
      refusal("owner_scan_incomplete", 2);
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
