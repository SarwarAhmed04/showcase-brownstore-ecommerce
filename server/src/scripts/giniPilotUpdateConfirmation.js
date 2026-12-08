#!/usr/bin/env node
/**
 * Read-only confirmation check for the completed NJ---138 price update.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniPilotUpdateConfirmation.js --confirm-production
 *
 * Compares the current local GINI plan with the saved confirmation. The raw
 * catalog price is reported and is not required to equal the GINI price.
 * It does not call GINI, print hashes, or write MongoDB.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniChangedPreviewSnapshot } from "../models/GiniChangedPreviewSnapshot.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniProductUpdateJob } from "../models/GiniProductUpdateJob.js";
import { GiniProductUpdateLock } from "../models/GiniProductUpdateLock.js";
import { GiniSyncProductResult } from "../models/GiniSyncProductResult.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { Product } from "../models/Product.js";
import { partnerPricePreview } from "../utils/partnerCatalog.js";
import { confirmedFieldsForSend } from "../utils/giniConfirmedFields.js";
import { GINI_COMPLETED_PILOT_UPDATE } from "../utils/giniProductUpdateContract.js";
import { giniPayloadHash } from "../utils/giniSyncEvaluate.js";
import { loadEligibilityContext } from "../utils/platformTaxonomy.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";
import { currentPilotPayload } from "./giniPilotHashDiagnostic.js";

const OPEN_AUDIT = new Set(["pending", "uncertain", "rate_limited"]);
const INCOMPLETE_JOB = new Set(["running", "paused"]);

export const PILOT_CONFIRMATION_REPORT_KEYS = Object.freeze([
  "readOnly",
  "giniRequests",
  "writesIssued",
  "databaseIsBrownstore",
  "confirmationComplete",
  "identityMatched",
  "uniqueOwner",
  "sku",
  "productId",
  "giniProductId",
  "sendCount",
  "rawProductPrice",
  "sellingPrice",
  "commissionRate",
  "preRoundingPrice",
  "localPlanPrice",
  "localPlanQuantity",
  "localCategoryId",
  "localSubcategoryId",
  "planPriceMatchesCommission",
  "confirmedPrice",
  "confirmedQuantity",
  "createResultCount",
  "createResultPrice",
  "createResultQuantity",
  "savedConfirmationPresent",
  "currentHashMatchesSavedConfirmation",
  "auditStatus",
  "auditRequestSent",
  "auditConfirmsPayloadHash",
  "auditHttpStatus",
  "auditResponseIdMatched",
  "auditHashStoredOnSend",
  "priceChangeOnly",
  "jobStatus",
  "jobRequestSent",
  "jobSentToGini",
  "jobErrorCode",
  "previewClaimed",
  "claimedPreviewCount",
  "unresolvedAudits",
  "activeUpdateLocks",
  "incompleteUpdateJobs",
]);

function whole(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return number;
}

function priceOnly(audit, target) {
  const changes = Array.isArray(audit?.changes) ? audit.changes : [];
  const body = audit?.body && typeof audit.body === "object" && !Array.isArray(audit.body) ? audit.body : {};
  const price = changes.find((change) => change?.field === "price");
  return changes.length === 1
    && price?.field === "price"
    && Number(price.old) === target.confirmedPrice
    && Number(price.new) === target.plannedPrice
    && !changes.some((change) => change?.field === "quantity")
    && Object.keys(body).length === 1
    && Number(body.price) === target.plannedPrice;
}

export function assessPilotUpdateConfirmation({
  product = null,
  priced = null,
  payload = null,
  send = null,
  sendCount = 0,
  confirmed = null,
  ownerIds = [],
  createRows = [],
  latestAudit = null,
  job = null,
  claimedPreviewCount = 0,
  unresolvedAudits = 0,
  activeUpdateLocks = 0,
  incompleteUpdateJobs = 0,
  currentHash = "",
  savedHash = "",
} = {}) {
  const target = GINI_COMPLETED_PILOT_UPDATE;
  const owners = ownerIds.map(String);
  const identityMatched = Boolean(product)
    && String(product._id || product.id || "") === target.productId
    && giniSkuKey(product.itemCode) === giniSkuKey(target.sku)
    && sendCount === 1
    && send
    && String(send.productId || "") === target.productId
    && String(send.giniProductId || "") === target.giniProductId
    && giniSkuKey(send.sku) === giniSkuKey(target.sku);
  const saved = String(savedHash || "");
  const current = String(currentHash || "");
  const localPlanPrice = whole(payload?.price);
  const commissionPrice = priced?.priceReview ? null : whole(priced?.price);
  const auditHashStoredOnSend = Boolean(latestAudit)
    && latestAudit.status === "updated"
    && latestAudit.confirmsPayloadHash === true
    && latestAudit.requestSent === true
    && String(latestAudit.nextPayloadHash || "") === saved
    && saved !== ""
    && String(latestAudit.previousPayloadHash || "") !== ""
    && String(latestAudit.previousPayloadHash || "") !== saved;
  const report = {
    readOnly: true,
    giniRequests: 0,
    writesIssued: 0,
    databaseIsBrownstore: true,
    confirmationComplete: false,
    identityMatched,
    uniqueOwner: owners.length === 1 && owners[0] === target.productId,
    sku: target.sku,
    productId: target.productId,
    giniProductId: target.giniProductId,
    sendCount,
    rawProductPrice: whole(product?.price),
    sellingPrice: priced?.priceReview ? null : whole(priced?.storePrice),
    commissionRate: whole(priced?.rate),
    preRoundingPrice: priced?.priceReview ? null : whole(priced?.rawPrice),
    localPlanPrice,
    localPlanQuantity: whole(payload?.quantity),
    localCategoryId: payload?.category_id ?? null,
    localSubcategoryId: payload?.subcategory_id ?? null,
    planPriceMatchesCommission: commissionPrice != null && localPlanPrice === commissionPrice,
    confirmedPrice: whole(confirmed?.giniPrice),
    confirmedQuantity: whole(confirmed?.quantity),
    createResultCount: createRows.length,
    createResultPrice: whole(createRows[0]?.giniPrice),
    createResultQuantity: whole(createRows[0]?.quantity),
    savedConfirmationPresent: saved !== "",
    currentHashMatchesSavedConfirmation: saved !== "" && current === saved,
    auditStatus: latestAudit?.status || "",
    auditRequestSent: latestAudit?.requestSent === true,
    auditConfirmsPayloadHash: latestAudit?.confirmsPayloadHash === true,
    auditHttpStatus: Number(latestAudit?.httpStatus) || 0,
    auditResponseIdMatched: String(latestAudit?.responseGiniProductId || "") === target.giniProductId,
    auditHashStoredOnSend,
    priceChangeOnly: priceOnly(latestAudit, target),
    jobStatus: job?.status || "",
    jobRequestSent: job?.requestSent === true,
    jobSentToGini: Number(job?.sentToGini) || 0,
    jobErrorCode: job?.errorCode || "",
    previewClaimed: claimedPreviewCount === 1,
    claimedPreviewCount,
    unresolvedAudits,
    activeUpdateLocks,
    incompleteUpdateJobs,
  };
  report.confirmationComplete = report.identityMatched
    && report.uniqueOwner
    && report.planPriceMatchesCommission
    && report.localPlanPrice === target.plannedPrice
    && report.localPlanQuantity === target.quantity
    && report.confirmedPrice === target.plannedPrice
    && report.confirmedQuantity === target.quantity
    && report.currentHashMatchesSavedConfirmation
    && report.auditStatus === "updated"
    && report.auditHashStoredOnSend
    && report.priceChangeOnly
    && report.jobStatus === "completed"
    && report.jobSentToGini === 1
    && report.previewClaimed
    && unresolvedAudits === 0
    && activeUpdateLocks === 0
    && incompleteUpdateJobs === 0;
  return report;
}

export function parsePilotConfirmationArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  const target = GINI_COMPLETED_PILOT_UPDATE;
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

async function loadConfirmation() {
  const target = GINI_COMPLETED_PILOT_UPDATE;
  const skuKey = giniSkuKey(target.sku);
  const [product, sends, createRows, rules, eligibility, audits, jobs, locks, snapshots] = await Promise.all([
    Product.findById(target.productId).lean(),
    GiniSyncSendState.find({
      partner: "gini",
      $or: [{ skuKey }, { productId: target.productId }, { giniProductId: target.giniProductId }],
    }).lean(),
    GiniSyncProductResult.find({
      partner: "gini",
      productId: target.productId,
      giniProductId: target.giniProductId,
      classification: { $in: ["CREATED", "ALREADY_EXISTS"] },
    }).select("giniPrice quantity createdAt").sort({ createdAt: 1 }).lean(),
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
    GiniProductUpdateAudit.find({
      partner: "gini",
      skuKey,
      giniProductId: target.giniProductId,
      kind: { $ne: "image_replacement" },
    }).sort({ createdAt: -1 }).lean(),
    GiniProductUpdateJob.find({ partner: "gini", skuKey }).sort({ createdAt: -1 }).lean(),
    GiniProductUpdateLock.find({ skuKey }).select("skuKey").lean(),
    GiniChangedPreviewSnapshot.find({ partner: "gini", "rows.sku": target.sku }).select("pilotUpdateClaimedAt").lean(),
  ]);
  const ownerIds = [];
  for await (const row of Product.find({ itemCode: { $type: "string", $ne: "" } }).select("_id itemCode").lean().cursor()) {
    if (giniSkuKey(row.itemCode) === skuKey) ownerIds.push(String(row._id));
  }
  const send = sends.length === 1 ? sends[0] : null;
  const priced = product ? partnerPricePreview(product, rules) : null;
  const payload = product ? currentPilotPayload({ product, rules, eligibility, ownerIds }) : null;
  const sentAudits = audits.filter((audit) => audit.requestSent === true);
  const savedHash = String(send?.payloadHash || "");
  return assessPilotUpdateConfirmation({
    product,
    priced,
    payload,
    send,
    sendCount: sends.length,
    confirmed: send ? await confirmedFieldsForSend(send) : null,
    ownerIds,
    createRows,
    latestAudit: sentAudits[0] || null,
    job: jobs[0] || null,
    claimedPreviewCount: snapshots.filter((row) => row.pilotUpdateClaimedAt).length,
    unresolvedAudits: sentAudits.filter((audit) => OPEN_AUDIT.has(audit.status)).length,
    activeUpdateLocks: locks.length,
    incompleteUpdateJobs: jobs.filter((row) => INCOMPLETE_JOB.has(row.status)).length,
    currentHash: payload ? giniPayloadHash(payload) : "",
    savedHash,
  });
}

function publicReport(report) {
  const output = {};
  for (const key of PILOT_CONFIRMATION_REPORT_KEYS) output[key] = report[key];
  return output;
}

async function main() {
  const parsed = parsePilotConfirmationArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only confirmation check for NJ---138. No GINI request. Pass --confirm-production.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    process.stdout.write(`${JSON.stringify({ readOnly: true, giniRequests: 0, writesIssued: 0, confirmationComplete: false, reason: parsed.error || "confirm_required" })}\n`);
    process.exitCode = parsed.error ? 2 : 4;
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  dotenv.config({ path: path.join(root, ".env") });
  const uri = process.env.MONGO_URL || process.env.MONGODB_URI || "";
  const target = describeMongoTarget(uri);
  if (!uri || target.database !== "brownstore") {
    process.stdout.write(`${JSON.stringify({ readOnly: true, giniRequests: 0, writesIssued: 0, databaseIsBrownstore: false, confirmationComplete: false })}\n`);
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
    const report = publicReport(await loadConfirmation());
    process.stdout.write(`${sanitizeText(JSON.stringify(report, null, 2))}\n`);
    if (!report.confirmationComplete) process.exitCode = 2;
  } catch (err) {
    console.error(sanitizeText(err?.message || err));
    process.exitCode = 3;
  } finally {
    await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
