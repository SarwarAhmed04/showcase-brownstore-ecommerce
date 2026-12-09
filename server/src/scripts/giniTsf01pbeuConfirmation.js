#!/usr/bin/env node
/**
 * Read-only confirmation for the completed TSF01PBEU price change.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniTsf01pbeuConfirmation.js --confirm-production
 *
 * The completed job, audit, saved hash, and confirmation chain are proven
 * before any network call. Then one direct product GET. A failed GET is not
 * retried. No preview, MongoDB write, or further update is authorized.
 * The allowlist stays TSF01PBEU. NJ---138 stays permanently blocked.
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
import { createGetOnlyPerform } from "./giniSingleSkuVerification.js";
import { readSampleProduct } from "../utils/giniChangedUpdateLiveSample.js";
import { giniSkuKey } from "../utils/giniSyncOnePlan.js";
import { TSF01_OPEN_AUDIT_STATUSES, tsf01WriteGatesOff } from "../utils/giniTsf01pbeuLive.js";
import {
  TSF01_CONFIRMATION_TARGET,
  assessTsf01Confirmation,
  parseTsf01ConfirmationArgs,
  tsf01ConfirmationAllowed,
  tsf01ConfirmationReport,
  verifyTsf01ConfirmationRead,
} from "../utils/giniTsf01pbeuConfirmation.js";

const PRODUCT_FIELDS = "itemCode price discountPrice ibsherDiscountPrice isActive name description brand category subCategory collectionName createdBy variants overrides";
const SEND_FIELDS = "productId sku skuKey giniProductId payloadHash createPayloadHash";
const CREATE_FIELDS = "productId sku skuKey giniProductId payloadHash giniPrice quantity imageCount classification createdAt";
const AUDIT_FIELDS = "sku skuKey giniProductId kind method status requestSent previousPayloadHash nextPayloadHash confirmsPayloadHash changes body httpStatus responseGiniProductId responseSku errorCode createdAt";
const JOB_FIELDS = "sku skuKey productId giniProductId status requestSent sentToGini httpStatus errorCode";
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
  const target = TSF01_CONFIRMATION_TARGET;
  const skuKey = giniSkuKey(target.sku);
  const [product, sends, rules, eligibility, protectedVariantSkuKeys, openAudits, jobs, openLocks, imageHolds, parents, creates, audits] = await Promise.all([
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
      skuKey,
    }).select(JOB_FIELDS).limit(RELATED_READ_LIMIT).lean(),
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
    || jobs.length >= RELATED_READ_LIMIT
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
    jobs,
    rules,
    eligibility,
    protectedVariantSkuKeys,
    owners: index.owners.get(skuKey) || [],
    parentOwner: parentOwnerIndex(parents).get(skuKey) || null,
    unreadable: index.unreadable.has(skuKey),
    openAudits: openAudits.length,
    openLocks: openLocks.length,
    imageHolds: imageHolds.length,
  };
}

async function main() {
  const parsed = parseTsf01ConfirmationArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only confirmation for the completed TSF01PBEU price change. One direct product GET. No further update is authorized. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    writeReport(tsf01ConfirmationReport({ reasonCodes: [parsed.error || "confirm_required"] }), parsed.error ? 2 : 4);
    return;
  }
  if (!tsf01ConfirmationAllowed() || !tsf01WriteGatesOff(process.env)) {
    writeReport(tsf01ConfirmationReport({ reasonCodes: [tsf01ConfirmationAllowed() ? "gates_enabled" : "allowlist_mismatch"] }), 2);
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
    const local = assessTsf01Confirmation(loaded);
    if (!local.ok || !tsf01WriteGatesOff(process.env)) {
      writeReport(local.ok ? tsf01ConfirmationReport({ reasonCodes: ["gates_enabled"] }) : local.report, 2);
      return;
    }
    const { getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      writeReport(tsf01ConfirmationReport({
        ...local.report,
        reasonCodes: ["connection_required"],
        giniProductRequests: 0,
        confirmationComplete: false,
      }), 2);
      return;
    }
    const guarded = createGetOnlyPerform(async (request) => {
      try {
        return await performGiniRequest(request);
      } catch (err) {
        if (isLiveTimeout(err)) throw Object.assign(new Error("live_timeout"), { code: "timeout", status: 504 });
        throw err;
      }
    }, TSF01_CONFIRMATION_TARGET.sku);
    const report = await verifyTsf01ConfirmationRead(local, (sku) => readSampleProduct(sku, guarded));
    writeReport(report, report.confirmationComplete ? 0 : 2);
  } catch (err) {
    if (err?.code === "owner_scan_incomplete") {
      writeReport(tsf01ConfirmationReport({ reasonCodes: ["owner_scan_incomplete"] }), 2);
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
