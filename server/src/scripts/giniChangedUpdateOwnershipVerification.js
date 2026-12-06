#!/usr/bin/env node
/**
 * Read-only BrownStore SKU ownership check for local update candidates.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniChangedUpdateOwnershipVerification.js --confirm-production
 *
 * Reuses the 250-row preflight. One product stream keeps id, itemCode, and vendor
 * for candidate keys only. It does not call GINI, write MongoDB, or authorize an update.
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
import {
  accumulateCandidateBreakdown,
  candidateBreakdownReport,
  emptyCandidateBreakdown,
  isLocalUpdateCandidate,
} from "../utils/giniChangedUpdateCandidateBreakdown.js";
import {
  accumulateOwnershipVerification,
  assertOwnerScanComplete,
  classifyOwnershipCandidate,
  createOwnerIndex,
  emptyOwnershipVerification,
  newlyDiscoveredSameVendorDuplicate,
  observeNormalizedOwner,
  ownershipVerificationReport,
  parentOwnerIndex,
  sameVendorDuplicateDiagnostic,
} from "../utils/giniChangedUpdateOwnershipVerification.js";
import { createPreflightReaders } from "./giniChangedUpdatePreflight.js";

export function parseOwnershipVerificationArgs(argv) {
  const result = { confirmProduction: false, help: false, sameVendorDuplicate: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--same-vendor-duplicate") result.sameVendorDuplicate = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

async function streamOwnerIndex(wantedKeys, { keepItemCodes = false } = {}) {
  const index = createOwnerIndex(wantedKeys, (id) => mongoose.isValidObjectId(id));
  index.keepItemCodes = keepItemCodes === true;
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

async function main() {
  const parsed = parseOwnershipVerificationArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only ownership verification. No GINI request and no update authorization. Pass --confirm-production.");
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
    const breakdown = emptyCandidateBreakdown();
    const candidates = [];
    const preflight = await runChangedUpdatePreflight({
      ...createPreflightReaders(),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      batchSize: PREFLIGHT_BATCH_SIZE,
      classify: classifyOwnershipCandidate,
      onRow: (row) => {
        accumulateCandidateBreakdown(breakdown, row);
        if (!isLocalUpdateCandidate(row)) return;
        candidates.push({
          candidate: row.candidate,
          productId: row.productId,
          skuKey: row.skuKey,
          locallyBlocked: row.locallyBlocked === true,
          duplicateOwnership: row.duplicateOwnership,
          multiColor: row.multiColor === true,
          blockers: row.blockers || [],
        });
      },
    });
    const index = await streamOwnerIndex(candidates.map((row) => row.skuKey), {
      keepItemCodes: parsed.sameVendorDuplicate,
    });
    const parents = parentOwnerIndex(await GiniVariantParentOwner.find({})
      .select("skuKey parentSku productId vendorId status")
      .lean());
    const ownership = emptyOwnershipVerification();
    const sameVendorMatches = [];
    for (const row of candidates) {
      const owners = index.owners.get(row.skuKey) || [];
      const parentOwner = parents.get(row.skuKey) || null;
      const options = { unreadable: index.unreadable.has(row.skuKey) };
      accumulateOwnershipVerification(ownership, row, owners, parentOwner, options);
      if (parsed.sameVendorDuplicate) {
        const match = newlyDiscoveredSameVendorDuplicate(row, owners, parentOwner, options);
        if (match) sameVendorMatches.push(match);
      }
    }
    candidates.length = 0;
    if (parsed.sameVendorDuplicate) {
      const diagnostic = sameVendorDuplicateDiagnostic(sameVendorMatches);
      if (!diagnostic.ok) {
        process.stdout.write(`${sanitizeText(JSON.stringify({
          readOnly: true,
          writesIssued: 0,
          giniRequests: 0,
          updateAuthorization: false,
          reason: diagnostic.reason,
          matches: diagnostic.matches,
        }, null, 2))}\n`);
        process.exitCode = 2;
        return;
      }
      process.stdout.write(`${sanitizeText(JSON.stringify({
        normalizedSku: diagnostic.normalizedSku,
        itemCodes: diagnostic.itemCodes,
        productIds: diagnostic.productIds,
        sameVendor: diagnostic.sameVendor,
      }, null, 2))}\n`);
      return;
    }
    process.stdout.write(`${sanitizeText(JSON.stringify({
      ...ownershipVerificationReport(ownership),
      writesIssued: 0,
      giniRequests: 0,
      batchSize: preflight.batchSize,
      batches: preflight.batches,
      ownerScanBatchSize: PREFLIGHT_BATCH_SIZE,
      breakdown: candidateBreakdownReport(breakdown).mutuallyExclusive,
      preflight: preflight.counts,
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
