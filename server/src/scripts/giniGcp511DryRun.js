#!/usr/bin/env node
/**
 * Read-only dry-run for the GCP511 price change.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniGcp511DryRun.js --confirm-production
 *
 * Local ownership, confirmation, hash, gates, and price are proven before
 * any network call. Then one direct product GET. A failed GET is not retried.
 * No preview, MongoDB write, or update authorization.
 * The active allowlist is TSF01PBEU. This script does not authorize a GCP511 update.
 * NJ---138 stays permanently blocked.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniProductUpdateJob } from "../models/GiniProductUpdateJob.js";
import { GiniProductUpdateLock } from "../models/GiniProductUpdateLock.js";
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
  GCP511_DRY_RUN_TARGET,
  GCP511_INCOMPLETE_JOB_STATUSES,
  GCP511_OPEN_AUDIT_STATUSES,
  assessGcp511DryRunLocal,
  gcp511TargetAllowed,
  gcp511WriteGatesOff,
  parseGcp511DryRunArgs,
  verifyGcp511DryRun,
} from "../utils/giniGcp511DryRun.js";
import { isLiveTimeout } from "../utils/giniCandidateLiveIdentity.js";
import { createGetOnlyPerform } from "./giniSingleSkuVerification.js";
import { readSampleProduct } from "../utils/giniChangedUpdateLiveSample.js";
import { giniSkuKey } from "../utils/giniSyncOnePlan.js";

const PRODUCT_FIELDS = "itemCode price discountPrice ibsherDiscountPrice isActive name description brand category subCategory collectionName createdBy variants overrides";
const SEND_FIELDS = "productId sku skuKey giniProductId payloadHash createPayloadHash";
const CREATE_FIELDS = "productId sku skuKey giniProductId payloadHash giniPrice quantity imageCount classification createdAt";
const AUDIT_FIELDS = "skuKey giniProductId kind method status requestSent previousPayloadHash nextPayloadHash confirmsPayloadHash changes body createdAt";
const SEND_READ_LIMIT = 5;
const RELATED_READ_LIMIT = 20;

function writeReport(report, exitCode = 0) {
  process.stdout.write(`${sanitizeText(JSON.stringify(report))}\n`);
  if (exitCode) process.exitCode = exitCode;
}

function failedReport(reason) {
  return {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: 0,
    previewCreated: false,
    updateAuthorization: false,
    identityMatched: false,
    quantityMatched: false,
    categoryMatched: false,
    confirmFullHash: false,
    dryRunPassed: false,
    wouldBeChanges: [],
    reason,
    sku: GCP511_DRY_RUN_TARGET.sku,
    productId: GCP511_DRY_RUN_TARGET.productId,
    giniProductId: GCP511_DRY_RUN_TARGET.giniProductId,
    confirmedPrice: GCP511_DRY_RUN_TARGET.confirmedPrice,
    plannedPrice: GCP511_DRY_RUN_TARGET.plannedPrice,
    livePrice: null,
    quantity: GCP511_DRY_RUN_TARGET.quantity,
    liveQuantity: null,
    savedCategoryId: "",
    savedSubcategoryId: "",
    liveCategoryId: "",
    liveSubcategoryId: "",
  };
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
  let interrupted = false;
  try {
    for await (const doc of cursor) observeNormalizedOwner(index, doc);
    index.complete = true;
  } catch {
    interrupted = true;
    index.complete = false;
  } finally {
    await cursor.close().catch(() => {});
  }
  if (interrupted || index.complete !== true) {
    throw Object.assign(new Error("owner_scan_incomplete"), { code: "owner_scan_incomplete" });
  }
  assertOwnerScanComplete(index);
  return index;
}

async function loadLocal() {
  const target = GCP511_DRY_RUN_TARGET;
  const skuKey = giniSkuKey(target.sku);
  const [product, sends, rules, eligibility, protectedVariantSkuKeys, openAudits, openJobs, openLocks, imageHolds, parents, creates, audits] = await Promise.all([
    Product.findById(target.productId).select(PRODUCT_FIELDS).lean(),
    GiniSyncSendState.find({
      partner: "gini",
      $or: [{ productId: target.productId }, { skuKey }, { giniProductId: target.giniProductId }],
    }).select(SEND_FIELDS).limit(SEND_READ_LIMIT).lean(),
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
    loadProtectedVariantSkuKeys(),
    GiniProductUpdateAudit.find({
      partner: "gini",
      skuKey,
      status: { $in: [...GCP511_OPEN_AUDIT_STATUSES] },
    }).select("skuKey status kind").limit(RELATED_READ_LIMIT).lean(),
    GiniProductUpdateJob.find({
      partner: "gini",
      skuKey,
      status: { $in: [...GCP511_INCOMPLETE_JOB_STATUSES] },
    }).select("skuKey status").limit(RELATED_READ_LIMIT).lean(),
    GiniProductUpdateLock.find({ skuKey }).select("skuKey").limit(RELATED_READ_LIMIT).lean(),
    GiniProductUpdateAudit.find({
      partner: "gini",
      skuKey,
      kind: "image_replacement",
      requestSent: true,
      status: { $in: ["pending_verification", "uncertain", "rate_limited"] },
    }).select("skuKey status").limit(RELATED_READ_LIMIT).lean(),
    GiniVariantParentOwner.find({ skuKey }).select("skuKey parentSku productId vendorId status").lean(),
    GiniSyncProductResult.find({
      partner: "gini",
      productId: target.productId,
      giniProductId: target.giniProductId,
      classification: { $in: ["CREATED", "ALREADY_EXISTS"] },
    }).select(CREATE_FIELDS).limit(RELATED_READ_LIMIT).lean(),
    GiniProductUpdateAudit.find({
      partner: "gini",
      skuKey,
      giniProductId: target.giniProductId,
      requestSent: true,
      kind: { $ne: "image_replacement" },
    }).select(AUDIT_FIELDS).limit(RELATED_READ_LIMIT).lean(),
  ]);
  const index = await streamOwnerIndex([skuKey]);
  const readLimited = sends.length >= SEND_READ_LIMIT
    || openAudits.length >= RELATED_READ_LIMIT
    || openJobs.length >= RELATED_READ_LIMIT
    || openLocks.length >= RELATED_READ_LIMIT
    || imageHolds.length >= RELATED_READ_LIMIT
    || creates.length >= RELATED_READ_LIMIT
    || audits.length >= RELATED_READ_LIMIT;
  return {
    gatesOff: gcp511WriteGatesOff(process.env),
    ownerScanComplete: index.complete === true,
    readLimited,
    product,
    sends,
    creates,
    audits,
    rules,
    eligibility,
    protectedVariantSkuKeys,
    owners: index.owners.get(skuKey) || [],
    parentOwner: parentOwnerIndex(parents).get(skuKey) || null,
    unreadable: index.unreadable.has(skuKey),
    openAudits: openAudits.length,
    openJobs: openJobs.length,
    openLocks: openLocks.length,
    imageHolds: imageHolds.length,
  };
}

async function main() {
  const parsed = parseGcp511DryRunArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only dry-run for GCP511. One direct product GET. No update is authorized. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    writeReport(failedReport(parsed.error || "confirm_required"), parsed.error ? 2 : 4);
    return;
  }
  if (!gcp511TargetAllowed() || !gcp511WriteGatesOff(process.env)) {
    writeReport(failedReport(gcp511TargetAllowed() ? "gates_enabled" : "allowlist_mismatch"), 2);
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  dotenv.config({ path: path.join(root, ".env") });
  const uri = process.env.MONGO_URL || process.env.MONGODB_URI || "";
  const database = describeMongoTarget(uri);
  if (!uri || !database.available || database.database !== "brownstore") {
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
    const loaded = await loadLocal();
    const local = assessGcp511DryRunLocal(loaded);
    if (!local.ok || !gcp511WriteGatesOff(process.env)) {
      writeReport(local.ok ? failedReport("gates_enabled") : local.report, 2);
      return;
    }
    const { getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      writeReport({ ...local.report, reason: "connection_required", giniProductRequests: 0, dryRunPassed: false }, 2);
      return;
    }
    const report = await verifyGcp511DryRun(local, (sku) => (
      readSampleProduct(sku, createGetOnlyPerform(async (request) => {
        try {
          return await performGiniRequest(request);
        } catch (err) {
          if (isLiveTimeout(err)) throw Object.assign(new Error("live_timeout"), { code: "timeout", status: 504 });
          throw err;
        }
      }, sku))
    ));
    writeReport(report, report.dryRunPassed ? 0 : 2);
  } catch (err) {
    if (err?.code === "owner_scan_incomplete") {
      writeReport(failedReport("owner_scan_incomplete"), 2);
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
