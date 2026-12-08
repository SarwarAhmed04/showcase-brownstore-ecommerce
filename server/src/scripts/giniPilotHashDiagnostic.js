#!/usr/bin/env node
/**
 * Read-only payload-hash diagnostic for the active single-SKU pilot.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniPilotHashDiagnostic.js --confirm-production
 *
 * Rebuilds the current local payload with the production plan, restores the
 * confirmed price and quantity, and compares that hash with the saved hashes.
 * It does not call GINI, print the hashes, or write MongoDB.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText, writeGateSnapshot } from "./giniProductionReadOnlyAudit.js";
import { mappingWithoutCategoryTree } from "./giniPayloadHashDiagnostic.js";
import { Commission } from "../models/Commission.js";
import { GiniSyncProductResult } from "../models/GiniSyncProductResult.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { Product } from "../models/Product.js";
import { holdCatalogStock } from "../utils/catalogBlocks.js";
import { partnerPricePreview } from "../utils/partnerCatalog.js";
import { loadEligibilityContext, taxonomyValuesForProduct } from "../utils/platformTaxonomy.js";
import { toResolvedProduct } from "../utils/productView.js";
import { GINI_COMPLETED_PILOT_UPDATE } from "../utils/giniProductUpdateContract.js";
import { buildGiniPlanFromParts, giniPayloadHash } from "../utils/giniSyncEvaluate.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";

export const PILOT_HASH_TARGET = Object.freeze({
  sku: "NJ---138",
  productId: "6ac1f5e7d59261fbdd381673",
  giniProductId: "577951",
  confirmedPrice: 9500,
  quantity: 10,
});

const CREATE_CLASSIFICATIONS = new Set(["CREATED", "ALREADY_EXISTS"]);

export const PILOT_HASH_REPORT_KEYS = Object.freeze([
  "ok",
  "readOnly",
  "writesIssued",
  "giniRequests",
  "sku",
  "productId",
  "giniProductId",
  "savedConfirmationPresent",
  "createResultPresent",
  "restoredHashMatchesSavedPayloadHash",
  "restoredHashMatchesCreatePayloadHash",
  "savedImageCount",
  "currentImageCount",
  "imageCountChanged",
  "exactSkuMatchesSaved",
  "currentCategoryId",
  "currentSubcategoryId",
  "currentVisibility",
  "currentSecurityStock",
  "currentNameLength",
  "currentDescriptionLength",
  "changedFieldIdentifiable",
  "changedFieldEvidence",
  "categoryMappingSource",
]);

function storedCount(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) return null;
  return number;
}

function sendMatchesTarget(send) {
  return Boolean(send)
    && String(send.productId || "") === PILOT_HASH_TARGET.productId
    && String(send.giniProductId || "") === PILOT_HASH_TARGET.giniProductId
    && giniSkuKey(send.sku) === giniSkuKey(PILOT_HASH_TARGET.sku)
    && Boolean(String(send.payloadHash || ""));
}

export function parsePilotHashArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  const target = PILOT_HASH_TARGET;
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

function consistentCreate(rows) {
  if (!rows.length) return null;
  const counts = new Set(rows.map((row) => String(storedCount(row.imageCount))));
  const hashes = new Set(rows.map((row) => String(row.payloadHash || "")));
  if (counts.size !== 1 || hashes.size !== 1) return null;
  return [...rows].sort((left, right) => new Date(left.createdAt || 0).getTime() - new Date(right.createdAt || 0).getTime())[0];
}

export function selectPilotCreateResult(send, rows) {
  const target = PILOT_HASH_TARGET;
  const list = (rows || []).filter((row) => (
    CREATE_CLASSIFICATIONS.has(row?.classification)
    && String(row?.productId || "") === target.productId
    && String(row?.giniProductId || "") === target.giniProductId
  ));
  const wanted = String(send?.createPayloadHash || "");
  if (wanted) return consistentCreate(list.filter((row) => String(row.payloadHash || "") === wanted));
  return consistentCreate(list);
}

/** A missing hash or more than one send stops the diagnostic. */
export function resolvePilotSend(sends) {
  const rows = sends || [];
  if (!rows.length) return { send: null, reason: "saved_confirmation_missing" };
  const matched = matchingPilotSend(rows);
  if (!matched.unique) return { send: null, reason: "product_or_send_not_unique" };
  if (!sendMatchesTarget(matched.send)) return { send: null, reason: "saved_confirmation_missing" };
  return { send: matched.send, reason: "" };
}

export function matchingPilotSend(sends) {
  const rows = sends || [];
  const matches = rows.filter((row) => (
    String(row?.productId || "") === PILOT_HASH_TARGET.productId
    && String(row?.giniProductId || "") === PILOT_HASH_TARGET.giniProductId
    && giniSkuKey(row?.sku) === giniSkuKey(PILOT_HASH_TARGET.sku)
  ));
  if (rows.length !== 1 || matches.length !== 1) return { send: null, unique: false };
  return { send: matches[0], unique: true };
}

/** Current payload from the production plan. Category ids come from the saved mapping. */
export function currentPilotPayload({ product, rules = [], eligibility, ownerIds = [] } = {}) {
  if (!product) return null;
  const resolved = toResolvedProduct(holdCatalogStock(product, eligibility?.catalogBlocks));
  if (!resolved) return null;
  const mapping = mappingWithoutCategoryTree(taxonomyValuesForProduct(product, eligibility));
  const owners = ownerIds.length ? ownerIds.map(String) : [String(product._id)];
  const plan = buildGiniPlanFromParts({
    doc: product,
    resolved,
    priced: partnerPricePreview(product, rules),
    duplicateProductIds: owners,
    mapping,
    existing: null,
  });
  return plan?.payloadPreview || null;
}

function reportShell(extra) {
  const report = {
    ok: false,
    readOnly: true,
    writesIssued: 0,
    giniRequests: 0,
    sku: PILOT_HASH_TARGET.sku,
    productId: PILOT_HASH_TARGET.productId,
    giniProductId: PILOT_HASH_TARGET.giniProductId,
    savedConfirmationPresent: false,
    createResultPresent: false,
    restoredHashMatchesSavedPayloadHash: null,
    restoredHashMatchesCreatePayloadHash: null,
    savedImageCount: null,
    currentImageCount: null,
    imageCountChanged: null,
    exactSkuMatchesSaved: null,
    currentCategoryId: null,
    currentSubcategoryId: null,
    currentVisibility: null,
    currentSecurityStock: null,
    currentNameLength: null,
    currentDescriptionLength: null,
    changedFieldIdentifiable: false,
    changedFieldEvidence: "saved_confirmation_missing",
    categoryMappingSource: "saved",
    ...extra,
  };
  const output = {};
  for (const key of PILOT_HASH_REPORT_KEYS) output[key] = report[key];
  return output;
}

/**
 * Compare the restored payload with the saved hashes.
 * The saved confirmation does not store the hashed field values, so a mismatch
 * is never attributed to one field.
 */
export function diagnosePilotPayloadHash({ send, createResult, currentPayload } = {}) {
  const confirmed = sendMatchesTarget(send);
  const create = createResult
    && String(createResult.productId || "") === PILOT_HASH_TARGET.productId
    && String(createResult.giniProductId || "") === PILOT_HASH_TARGET.giniProductId
    && CREATE_CLASSIFICATIONS.has(createResult.classification)
    ? createResult
    : null;
  const payload = currentPayload && typeof currentPayload === "object" ? currentPayload : null;
  const restoredHash = payload
    ? giniPayloadHash({ ...payload, price: PILOT_HASH_TARGET.confirmedPrice, quantity: PILOT_HASH_TARGET.quantity })
    : "";
  const savedHash = confirmed ? String(send.payloadHash) : "";
  const createHash = create ? String(create.payloadHash || "") : "";
  const savedImageCount = create ? storedCount(create.imageCount) : null;
  const currentImageCount = payload && Array.isArray(payload.images) ? payload.images.length : null;
  const savedSku = confirmed ? normalizeGiniItemCode(send.sku) : "";
  const currentSku = payload ? String(payload.sku || "") : "";
  let changedFieldEvidence = "saved_confirmation_missing";
  if (confirmed && savedHash && restoredHash === savedHash) changedFieldEvidence = "no_hash_mismatch";
  else if (confirmed) changedFieldEvidence = "saved_confirmation_has_no_field_values";
  return reportShell({
    ok: Boolean(confirmed && restoredHash),
    savedConfirmationPresent: confirmed,
    createResultPresent: Boolean(create),
    restoredHashMatchesSavedPayloadHash: savedHash && restoredHash ? restoredHash === savedHash : null,
    restoredHashMatchesCreatePayloadHash: createHash && restoredHash ? restoredHash === createHash : null,
    savedImageCount,
    currentImageCount,
    imageCountChanged: savedImageCount == null || currentImageCount == null ? null : savedImageCount !== currentImageCount,
    exactSkuMatchesSaved: savedSku && currentSku ? currentSku === savedSku : null,
    currentCategoryId: payload ? payload.category_id ?? null : null,
    currentSubcategoryId: payload ? payload.subcategory_id ?? null : null,
    currentVisibility: payload ? payload.is_visible ?? null : null,
    currentSecurityStock: payload ? payload.security_stock ?? null : null,
    currentNameLength: payload ? String(payload.name || "").length : null,
    currentDescriptionLength: payload ? String(payload.description || "").length : null,
    changedFieldIdentifiable: false,
    changedFieldEvidence,
  });
}

export function assemblePilotHashReport({ product, send, createRows, rules, eligibility, ownerIds } = {}) {
  if (!product || String(product._id || "") !== PILOT_HASH_TARGET.productId || giniSkuKey(product.itemCode) !== giniSkuKey(PILOT_HASH_TARGET.sku)) {
    return { ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: "product_not_allowed" };
  }
  const currentPayload = currentPilotPayload({ product, rules, eligibility, ownerIds });
  return diagnosePilotPayloadHash({
    send,
    createResult: selectPilotCreateResult(send, createRows),
    currentPayload,
  });
}

function targetProduct(product) {
  return Boolean(product)
    && String(product._id || "") === PILOT_HASH_TARGET.productId
    && giniSkuKey(product.itemCode) === giniSkuKey(PILOT_HASH_TARGET.sku);
}

async function loadReport() {
  const target = PILOT_HASH_TARGET;
  const skuKey = giniSkuKey(target.sku);
  const [product, sends, createRows, rules, eligibility, owners] = await Promise.all([
    Product.findById(target.productId).lean(),
    GiniSyncSendState.find({
      partner: "gini",
      $or: [{ skuKey }, { productId: target.productId }, { giniProductId: target.giniProductId }],
    }).select("productId sku skuKey giniProductId payloadHash createPayloadHash").lean(),
    GiniSyncProductResult.find({
      partner: "gini",
      productId: target.productId,
      giniProductId: target.giniProductId,
      classification: { $in: [...CREATE_CLASSIFICATIONS] },
    }).select("classification productId giniProductId payloadHash imageCount createdAt").lean(),
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
    Product.find({ itemCode: target.sku }).select("_id itemCode").lean(),
  ]);
  if (!targetProduct(product)) return { ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: "product_not_allowed" };
  const resolved = resolvePilotSend(sends);
  if (resolved.reason === "product_or_send_not_unique") {
    return { ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: resolved.reason };
  }
  const ownerIds = owners.filter((row) => giniSkuKey(row.itemCode) === skuKey).map((row) => String(row._id));
  return assemblePilotHashReport({
    product,
    send: resolved.send,
    createRows,
    rules,
    eligibility,
    ownerIds,
  });
}

async function main() {
  const parsed = parsePilotHashArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only. No GINI request. Pass --confirm-production from the production server directory.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    process.stdout.write(`${JSON.stringify({ ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: parsed.error || "confirm_required" })}\n`);
    process.exitCode = parsed.error ? 2 : 4;
    return;
  }
  if (
    PILOT_HASH_TARGET.sku !== GINI_COMPLETED_PILOT_UPDATE.sku
    || PILOT_HASH_TARGET.productId !== GINI_COMPLETED_PILOT_UPDATE.productId
    || PILOT_HASH_TARGET.giniProductId !== GINI_COMPLETED_PILOT_UPDATE.giniProductId
    || PILOT_HASH_TARGET.confirmedPrice !== GINI_COMPLETED_PILOT_UPDATE.confirmedPrice
    || PILOT_HASH_TARGET.quantity !== GINI_COMPLETED_PILOT_UPDATE.quantity
  ) {
    process.stdout.write(`${JSON.stringify({ ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: "pilot_target_mismatch" })}\n`);
    process.exitCode = 2;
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
    const report = await loadReport();
    const output = {
      ...report,
      database: target.database,
      loopback: target.loopback === true,
      gates: writeGateSnapshot(process.env),
    };
    process.stdout.write(`${sanitizeText(JSON.stringify(output, null, 2))}\n`);
    if (!output.ok) process.exitCode = 2;
  } catch (err) {
    console.error(sanitizeText(err?.message || err));
    process.exitCode = 3;
  } finally {
    await mongoose.disconnect();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
