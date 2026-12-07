#!/usr/bin/env node
/**
 * Read-only live identity check for two reviewed GINI price candidates.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniCandidateLiveIdentity.js --confirm-production
 *
 * Local ownership, confirmation, gates, and prices are proven before any
 * network call. The allowlist is CHP62.400SI and GCP511. Each SKU gets at
 * most one direct product GET. No preview, write, retry, or update is authorized.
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
  CANDIDATE_INCOMPLETE_JOB_STATUSES,
  CANDIDATE_LIVE_TARGETS,
  CANDIDATE_OPEN_AUDIT_STATUSES,
  assessCandidateLiveLocal,
  candidateTargetsAllowed,
  candidateWriteGatesOff,
  isLiveTimeout,
  parseCandidateLiveArgs,
  verifyCandidateLiveReads,
} from "../utils/giniCandidateLiveIdentity.js";
import { createGetOnlyPerform } from "./giniSingleSkuVerification.js";
import { readSampleProduct } from "../utils/giniChangedUpdateLiveSample.js";
import { giniSkuKey } from "../utils/giniSyncOnePlan.js";

const PRODUCT_FIELDS = "itemCode price discountPrice ibsherDiscountPrice isActive name description brand category subCategory collectionName createdBy variants overrides";
const SEND_FIELDS = "productId sku skuKey giniProductId payloadHash createPayloadHash";
const CREATE_FIELDS = "productId sku skuKey giniProductId payloadHash giniPrice quantity imageCount classification createdAt";
const AUDIT_FIELDS = "skuKey giniProductId kind method status requestSent previousPayloadHash nextPayloadHash confirmsPayloadHash changes body createdAt";

function writeReport(report, exitCode = 0) {
  process.stdout.write(`${sanitizeText(JSON.stringify(report))}\n`);
  if (exitCode) process.exitCode = exitCode;
}

function failedReport(reason, sku = "") {
  return {
    readOnly: true,
    updateAuthorization: false,
    writesIssued: 0,
    giniProductRequests: 0,
    verified: false,
    reason,
    sku,
    results: [],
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

async function loadCandidates() {
  const ids = CANDIDATE_LIVE_TARGETS.map((target) => target.productId);
  const keys = CANDIDATE_LIVE_TARGETS.map((target) => giniSkuKey(target.sku));
  const giniIds = CANDIDATE_LIVE_TARGETS.map((target) => target.giniProductId);
  const [products, sends, rules, eligibility, protectedVariantSkuKeys, openAudits, openJobs, openLocks, parents] = await Promise.all([
    Product.find({ _id: { $in: ids } }).select(PRODUCT_FIELDS).lean(),
    GiniSyncSendState.find({
      partner: "gini",
      $or: [
        { productId: { $in: ids } },
        { skuKey: { $in: keys } },
        { giniProductId: { $in: giniIds } },
      ],
    }).select(SEND_FIELDS).limit(10).lean(),
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
    loadProtectedVariantSkuKeys(),
    GiniProductUpdateAudit.find({
      partner: "gini",
      skuKey: { $in: keys },
      status: { $in: [...CANDIDATE_OPEN_AUDIT_STATUSES] },
    }).select("skuKey status").limit(20).lean(),
    GiniProductUpdateJob.find({
      partner: "gini",
      skuKey: { $in: keys },
      status: { $in: [...CANDIDATE_INCOMPLETE_JOB_STATUSES] },
    }).select("skuKey status").limit(20).lean(),
    GiniProductUpdateLock.find({ skuKey: { $in: keys } }).select("skuKey").limit(10).lean(),
    GiniVariantParentOwner.find({ skuKey: { $in: keys } }).select("skuKey parentSku productId vendorId status").lean(),
  ]);
  const index = await streamOwnerIndex(keys);
  const readLimited = sends.length >= 10 || openAudits.length >= 20 || openJobs.length >= 20 || openLocks.length >= 10;
  const parentIndex = parentOwnerIndex(parents);
  const productById = new Map(products.map((product) => [String(product._id), product]));
  const creates = await GiniSyncProductResult.find({
    partner: "gini",
    productId: { $in: ids },
    classification: { $in: ["CREATED", "ALREADY_EXISTS"] },
  }).select(CREATE_FIELDS).lean();
  const audits = await GiniProductUpdateAudit.find({
    partner: "gini",
    skuKey: { $in: keys },
    requestSent: true,
    kind: { $ne: "image_replacement" },
    status: { $in: ["updated", "reconciled_applied"] },
  }).select(AUDIT_FIELDS).lean();
  return {
    ownerScanComplete: index.complete === true,
    candidates: CANDIDATE_LIVE_TARGETS.map((target) => {
    const skuKey = giniSkuKey(target.sku);
    return {
      sku: target.sku,
      product: productById.get(target.productId) || null,
      sends,
      creates: creates.filter((row) => String(row.productId || "") === target.productId),
      audits: audits.filter((row) => row.skuKey === skuKey && String(row.giniProductId || "") === target.giniProductId),
      rules,
      eligibility,
      protectedVariantSkuKeys,
      owners: index.owners.get(skuKey) || [],
      parentOwner: parentIndex.get(skuKey) || null,
      unreadable: index.unreadable.has(skuKey),
      readLimited,
      openAudits: openAudits.filter((row) => giniSkuKey(row.skuKey) === skuKey).length,
      openJobs: openJobs.filter((row) => giniSkuKey(row.skuKey) === skuKey).length,
      openLocks: openLocks.filter((row) => giniSkuKey(row.skuKey) === skuKey).length,
    };
  }),
  };
}

async function main() {
  const parsed = parseCandidateLiveArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only identity check for CHP62.400SI and GCP511. At most two direct GETs. No update is authorized. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    writeReport(failedReport(parsed.error || "confirm_required"), parsed.error ? 2 : 4);
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  dotenv.config({ path: path.join(root, ".env") });
  if (!candidateTargetsAllowed() || !candidateWriteGatesOff(process.env)) {
    writeReport(failedReport(candidateTargetsAllowed() ? "gates_enabled" : "allowlist_mismatch"), 2);
    return;
  }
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
    const loaded = await loadCandidates();
    const local = assessCandidateLiveLocal({
      gatesOff: candidateWriteGatesOff(process.env),
      ownerScanComplete: loaded.ownerScanComplete === true,
      candidates: loaded.candidates,
    });
    if (!local.ok || !candidateWriteGatesOff(process.env)) {
      writeReport(failedReport(local.ok ? "gates_enabled" : local.reason, local.sku), 2);
      return;
    }
    const { getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      writeReport(failedReport("connection_required"), 2);
      return;
    }
    const report = await verifyCandidateLiveReads(local, (sku) => (
      readSampleProduct(sku, createGetOnlyPerform(async (request) => {
        try {
          return await performGiniRequest(request);
        } catch (err) {
          if (isLiveTimeout(err)) throw Object.assign(new Error("live_timeout"), { code: "timeout", status: 504 });
          throw err;
        }
      }, sku))
    ));
    writeReport(report, report.verified ? 0 : 2);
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
