#!/usr/bin/env node
/**
 * Read-only price preview for TSF01PBEU.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniTsf01pbeuPreview.js --confirm-production
 *
 * Local ownership, confirmation, hash, price, and gates are proven before any
 * network call. Then one direct product GET and, only when that product matches,
 * one category-tree GET. A failed GET is not retried. No snapshot, audit, job,
 * lock, or update is created. The allowlist is TSF01PBEU. This script
 * still does not authorize a send. NJ---138 stays permanently blocked.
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
import { isLiveTimeout } from "../utils/giniCandidateLiveIdentity.js";
import {
  TSF01_INCOMPLETE_JOB_STATUSES,
  TSF01_OPEN_AUDIT_STATUSES,
  tsf01WriteGatesOff,
} from "../utils/giniTsf01pbeuLive.js";
import {
  TSF01_PREVIEW_TARGET,
  assessTsf01PreviewLocal,
  createTsf01CategoryReader,
  parseTsf01PreviewArgs,
  tsf01PreviewReport,
  tsf01PreviewTargetAllowed,
  verifyTsf01Preview,
} from "../utils/giniTsf01pbeuPreview.js";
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
  const target = TSF01_PREVIEW_TARGET;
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
      status: { $in: [...TSF01_OPEN_AUDIT_STATUSES] },
    }).select("skuKey status kind").limit(RELATED_READ_LIMIT).lean(),
    GiniProductUpdateJob.find({
      partner: "gini",
      status: { $in: [...TSF01_INCOMPLETE_JOB_STATUSES] },
      $or: [{ skuKey }, { skuKey: "" }, { skuKey: null }, { skuKey: { $exists: false } }],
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
    gatesOff: tsf01WriteGatesOff(process.env),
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

function guardedPerform(requestPerform) {
  return async (request) => {
    try {
      return await requestPerform(request);
    } catch (err) {
      if (isLiveTimeout(err)) throw Object.assign(new Error("live_timeout"), { code: "timeout", status: 504 });
      throw err;
    }
  };
}

async function main() {
  const parsed = parseTsf01PreviewArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only price preview for TSF01PBEU. One product GET and one category GET. No update is authorized. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    writeReport(tsf01PreviewReport({ reason: parsed.error || "confirm_required" }), parsed.error ? 2 : 4);
    return;
  }
  if (!tsf01PreviewTargetAllowed() || !tsf01WriteGatesOff(process.env)) {
    writeReport(tsf01PreviewReport({ reason: tsf01PreviewTargetAllowed() ? "gates_enabled" : "allowlist_mismatch" }), 2);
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
    const local = assessTsf01PreviewLocal(loaded);
    if (!local.ok || !tsf01WriteGatesOff(process.env)) {
      writeReport(local.ok ? tsf01PreviewReport({ reason: "gates_enabled" }) : local.report, 2);
      return;
    }
    const { getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      writeReport(tsf01PreviewReport({ ...local.report, reason: "connection_required" }), 2);
      return;
    }
    const perform = guardedPerform(performGiniRequest);
    const report = await verifyTsf01Preview(local, {
      readProduct: (sku) => readSampleProduct(sku, createGetOnlyPerform(perform, sku)),
      readCategoryTree: createTsf01CategoryReader(perform),
    });
    writeReport(report, report.previewPassed ? 0 : 2);
  } catch (err) {
    if (err?.code === "owner_scan_incomplete") {
      writeReport(tsf01PreviewReport({ reason: "owner_scan_incomplete" }), 2);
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
