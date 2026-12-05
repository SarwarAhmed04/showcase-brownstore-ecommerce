#!/usr/bin/env node
/**
 * Read-only payload-hash diagnostic for one GINI product.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniPayloadHashDiagnostic.js --confirm-production
 *
 * Reads one product, its confirmed send, its create result, and its update
 * audits. Rebuilds the current payload with the production plan. Sends one GET
 * for SKU 1035-BLUE. The category tree is not loaded, so mapping validation is
 * not_checked. Saved category ids are still used for the payload hash.
 * No preview, no catalog scan, and no MongoDB or GINI write.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText, writeGateSnapshot } from "./giniProductionReadOnlyAudit.js";
import { Commission } from "../models/Commission.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniSyncProductResult } from "../models/GiniSyncProductResult.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { Product } from "../models/Product.js";
import { holdCatalogStock } from "../utils/catalogBlocks.js";
import { partnerPricePreview } from "../utils/partnerCatalog.js";
import { loadEligibilityContext, taxonomyValuesForProduct } from "../utils/platformTaxonomy.js";
import { toResolvedProduct } from "../utils/productView.js";
import { giniProductUpdatePath } from "../utils/giniProductUpdateContract.js";
import { explainGiniPriceQuantityChange } from "../utils/giniProductUpdateContract.js";
import { buildGiniPlanFromParts, giniPayloadHash } from "../utils/giniSyncEvaluate.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";
import { createGetOnlyPerform } from "./giniSingleSkuVerification.js";

export const HASH_DIAGNOSTIC_TARGET = Object.freeze({
  sku: "1035-BLUE",
  productId: "6adcf9b39dedbaa3dd56914a",
  giniProductId: "602394",
  restoredPrice: 2250,
  confirmedPrice: 2500,
  quantity: 20,
});

const COMPARED_FIELDS = Object.freeze([
  "name",
  "description",
  "security_stock",
  "category_id",
  "subcategory_id",
  "is_visible",
  "images",
]);

function numericId(value) {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text);
  return text;
}

/**
 * The diagnostic does not load the live category tree, so it cannot decide
 * invalid_mapping. Saved ids stay in the payload exactly as the empty-tree
 * result would have copied them, without that blocker.
 */
export function mappingWithoutCategoryTree(saved) {
  const categoryId = String(saved?.categoryId || "").trim();
  const subcategoryId = String(saved?.subcategoryId || "").trim();
  if (!categoryId && !subcategoryId) {
    return { status: "not_checked", blockers: [], category: null, subcategory: null };
  }
  return {
    status: "not_checked",
    blockers: [],
    category: { id: numericId(categoryId), name: "" },
    subcategory: { id: numericId(subcategoryId), name: "" },
  };
}

export function parseHashDiagnosticArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else if (arg.startsWith("--sku=") && normalizeGiniItemCode(arg.slice("--sku=".length)) !== HASH_DIAGNOSTIC_TARGET.sku) result.error = "sku_not_allowed";
    else if (arg.startsWith("--product-id=") && arg.slice("--product-id=".length).trim() !== HASH_DIAGNOSTIC_TARGET.productId) result.error = "product_not_allowed";
    else if (arg.startsWith("--gini-product-id=") && arg.slice("--gini-product-id=".length).trim() !== HASH_DIAGNOSTIC_TARGET.giniProductId) result.error = "gini_product_not_allowed";
    else if (arg.startsWith("--sku=") || arg.startsWith("--product-id=") || arg.startsWith("--gini-product-id=")) continue;
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

export function hashedPayloadFields(payload) {
  return {
    name: payload?.name || "",
    description: payload?.description || "",
    sku: payload?.sku || "",
    security_stock: payload?.security_stock ?? null,
    category_id: payload?.category_id ?? null,
    subcategory_id: payload?.subcategory_id ?? null,
    is_visible: payload?.is_visible ?? null,
    images: (payload?.images || []).map((image) => (typeof image === "string" ? image : image?.url || "")).filter(Boolean),
  };
}

export function restorePriceQuantity(payload, price, quantity) {
  return { ...payload, price, quantity };
}

function exactBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  return Object.keys(body).length === 1 && Object.prototype.hasOwnProperty.call(body, "price") && Number(body.price) === HASH_DIAGNOSTIC_TARGET.confirmedPrice;
}

function successfulPriceAudit(audits, preservedHash) {
  return (audits || []).filter((audit) => (
    audit?.requestSent === true
    && audit?.confirmsPayloadHash === false
    && String(audit?.nextPayloadHash || "") === ""
    && String(audit?.previousPayloadHash || "") === String(preservedHash || "")
    && exactBody(audit?.body)
    && String(audit?.errorCode || "") === "fields_confirmed_hash_kept"
    && String(audit?.giniProductId || "") === HASH_DIAGNOSTIC_TARGET.giniProductId
  ));
}

function normalizeText(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function imageIdentity(url) {
  const text = String(url || "").trim();
  if (!text) return "";
  try {
    const parsed = new URL(text);
    return decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() || "");
  } catch {
    return decodeURIComponent(text.split("?")[0].split("/").filter(Boolean).pop() || "");
  }
}

function compareImages(localUrls, remoteUrls) {
  if (remoteUrls == null) return { status: "remote_field_missing", local: localUrls, remote: null };
  const local = localUrls || [];
  const remote = remoteUrls || [];
  if (local.length === remote.length && local.every((url, index) => url === remote[index])) {
    return { status: "equal", local, remote };
  }
  const localNames = local.map(imageIdentity);
  const remoteNames = remote.map(imageIdentity);
  if (local.length === remote.length && localNames.every((name, index) => name && name === remoteNames[index])) {
    return { status: "possible_remote_copy", local, remote, note: "The file names match and the hosts differ. This is not proof the bytes match." };
  }
  return { status: "confirmed_difference", local, remote };
}

function compareScalar(field, localValue, remoteValue) {
  if (remoteValue == null || remoteValue === "") return { field, status: "remote_field_missing", local: localValue, remote: remoteValue ?? null };
  if (Object.is(localValue, remoteValue)) return { field, status: "equal", local: localValue, remote: remoteValue };
  if (field === "name" || field === "description") {
    if (normalizeText(localValue) === normalizeText(remoteValue)) {
      return { field, status: "possible_normalization", local: localValue, remote: remoteValue, note: "The text matches after trimming and collapsing whitespace." };
    }
    return { field, status: "confirmed_difference", local: localValue, remote: remoteValue };
  }
  const localNumber = Number(localValue);
  const remoteNumber = typeof remoteValue === "boolean" ? (remoteValue ? 1 : 0) : Number(remoteValue);
  if (Number.isFinite(localNumber) && Number.isFinite(remoteNumber) && localNumber === remoteNumber) {
    return { field, status: "possible_normalization", local: localValue, remote: remoteValue, note: "The values match after number conversion." };
  }
  return { field, status: "confirmed_difference", local: localValue, remote: remoteValue };
}

export function compareNonPriceFields(payload, live) {
  const local = hashedPayloadFields(payload);
  const remote = live?.fields || null;
  if (!remote) {
    return COMPARED_FIELDS.map((field) => ({ field, status: "not_compared", local: local[field], remote: null }));
  }
  return COMPARED_FIELDS.map((field) => (
    field === "images" ? { field, ...compareImages(local.images, remote.images) } : compareScalar(field, local[field], remote[field])
  ));
}

export function diagnosePayloadHash({ send, creates, audits, currentPayload, live }) {
  const target = HASH_DIAGNOSTIC_TARGET;
  const preservedHash = String(send?.payloadHash || "");
  const matches = successfulPriceAudit(audits, preservedHash);
  const currentHash = giniPayloadHash(currentPayload);
  const restoredPayload = restorePriceQuantity(currentPayload, target.restoredPrice, target.quantity);
  const restoredHash = giniPayloadHash(restoredPayload);
  const explained = explainGiniPriceQuantityChange({
    savedHash: preservedHash,
    currentPayload,
    savedPrice: target.confirmedPrice,
    savedQuantity: target.quantity,
  });
  const create = (creates || []).find((row) => String(row?.payloadHash || "") === preservedHash) || null;
  return {
    recordsMatch: Boolean(send)
      && String(send.productId || "") === target.productId
      && String(send.giniProductId || "") === target.giniProductId
      && giniSkuKey(send.sku) === giniSkuKey(target.sku)
      && matches.length === 1,
    confirmsPayloadHash: matches.length === 1 ? false : null,
    nextPayloadHashEmpty: matches.length === 1 ? true : null,
    preservedHashMatchesPrevious: matches.length === 1,
    updateBody: matches.length === 1 ? { price: target.confirmedPrice } : null,
    createHashMatchesPreserved: Boolean(create),
    createPrice: create?.giniPrice ?? null,
    createQuantity: create?.quantity ?? null,
    hashes: {
      preserved: preservedHash,
      current: currentHash,
      restoredPrice2250Quantity20: restoredHash,
      restoredMatchesPreserved: Boolean(preservedHash) && restoredHash === preservedHash,
      currentMatchesPreserved: Boolean(preservedHash) && currentHash === preservedHash,
    },
    fields: compareNonPriceFields(currentPayload, live),
    future: {
      classification: currentHash === preservedHash ? "UNCHANGED" : "CHANGED",
      updateEligible: explained.ok === true,
      code: explained.code || "",
      changes: explained.ok ? explained.changes : [],
      confirmFullHash: explained.confirmFullHash === true,
    },
  };
}

function liveFields(data) {
  const images = Array.isArray(data?.images) ? data.images : [];
  return {
    name: data?.name ?? null,
    description: data?.description ?? null,
    security_stock: data?.security_stock ?? null,
    category_id: data?.category_id ?? data?.category?.id ?? null,
    subcategory_id: data?.subcategory_id ?? data?.subcategory?.id ?? null,
    is_visible: data?.is_visible ?? null,
    images: images.map((image) => (typeof image === "string" ? image : image?.url || "")).filter(Boolean),
  };
}

export function liveIdentityMatches(live) {
  return live?.state === "found"
    && String(live.giniProductId || "") === HASH_DIAGNOSTIC_TARGET.giniProductId
    && giniSkuKey(live.sku) === giniSkuKey(HASH_DIAGNOSTIC_TARGET.sku);
}

export async function readDiagnosticProduct(sku, perform) {
  const guarded = createGetOnlyPerform(perform, sku);
  let response;
  try {
    response = await guarded({ method: "GET", path: giniProductUpdatePath(sku) });
  } catch (err) {
    return { state: err?.code || "error", status: Number(err?.status) || 0, fields: null, giniProductId: "", sku: "", price: null, quantity: null };
  }
  const data = response?.json?.data;
  if (response?.status !== 200 || !data || typeof data !== "object" || Array.isArray(data)) {
    return { state: "uncertain", status: Number(response?.status) || 0, fields: null, giniProductId: "", sku: "", price: null, quantity: null };
  }
  const price = Number(data.price);
  const quantity = Number(data.quantity);
  return {
    state: "found",
    status: 200,
    giniProductId: data.id == null ? "" : String(data.id).trim(),
    sku: data.sku == null ? "" : String(data.sku),
    price: Number.isFinite(price) ? price : null,
    quantity: Number.isFinite(quantity) ? quantity : null,
    fields: liveFields(data),
  };
}

async function loadEvidence() {
  const target = HASH_DIAGNOSTIC_TARGET;
  const skuKey = giniSkuKey(target.sku);
  const [product, sends, creates, audits, rules, eligibility, owners] = await Promise.all([
    Product.findById(target.productId).lean(),
    GiniSyncSendState.find({
      partner: "gini",
      $or: [{ skuKey }, { productId: target.productId }, { giniProductId: target.giniProductId }],
    }).select("productId sku skuKey giniProductId payloadHash createPayloadHash lastUpdateAuditId").lean(),
    GiniSyncProductResult.find({
      partner: "gini",
      productId: target.productId,
      giniProductId: target.giniProductId,
      classification: { $in: ["CREATED", "ALREADY_EXISTS"] },
    }).select("classification giniPrice quantity imageCount payloadHash").lean(),
    GiniProductUpdateAudit.find({
      partner: "gini",
      skuKey,
      giniProductId: target.giniProductId,
    }).select("requestSent status errorCode confirmsPayloadHash previousPayloadHash nextPayloadHash body changes giniProductId").lean(),
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
    Product.find({ itemCode: target.sku }).select("_id itemCode").lean(),
  ]);
  const ownerIds = owners.filter((row) => giniSkuKey(row.itemCode) === skuKey).map((row) => String(row._id));
  const resolved = product ? toResolvedProduct(holdCatalogStock(product, eligibility.catalogBlocks)) : null;
  const mapping = mappingWithoutCategoryTree(taxonomyValuesForProduct(product, eligibility));
  const plan = product ? buildGiniPlanFromParts({
    doc: product,
    resolved,
    priced: partnerPricePreview(product, rules),
    duplicateProductIds: ownerIds.length ? ownerIds : [String(product._id)],
    mapping,
    existing: null,
  }) : null;
  return { product, sends, creates, audits, plan, mappingValidation: mapping.status };
}

async function main() {
  const parsed = parseHashDiagnosticArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only. One GET for SKU 1035-BLUE. Pass --confirm-production from the production server directory.");
    return;
  }
  if (parsed.error || !parsed.confirmProduction) {
    process.stdout.write(`${JSON.stringify({ ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: parsed.error || "confirm_required" }, null, 2)}\n`);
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
    const evidence = await loadEvidence();
    const send = (evidence.sends || []).find((row) => (
      String(row.productId) === HASH_DIAGNOSTIC_TARGET.productId
      && String(row.giniProductId) === HASH_DIAGNOSTIC_TARGET.giniProductId
      && giniSkuKey(row.sku) === giniSkuKey(HASH_DIAGNOSTIC_TARGET.sku)
    ));
    if (!evidence.product || giniSkuKey(evidence.product.itemCode) !== giniSkuKey(HASH_DIAGNOSTIC_TARGET.sku) || evidence.sends.length !== 1 || !send) {
      process.stdout.write(`${JSON.stringify({ ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: "product_or_send_not_unique", sends: evidence.sends.length }, null, 2)}\n`);
      process.exitCode = 2;
      return;
    }
    const { getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    const connection = await getGiniConnectionPublic();
    if (connection.secretUnreadable || connection.status !== "connected") {
      process.stdout.write(`${JSON.stringify({ ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, reason: "connection_required" }, null, 2)}\n`);
      process.exitCode = 2;
      return;
    }
    const live = await readDiagnosticProduct(HASH_DIAGNOSTIC_TARGET.sku, performGiniRequest);
    const identityOk = liveIdentityMatches(live);
    const diagnosis = diagnosePayloadHash({
      send,
      creates: evidence.creates,
      audits: evidence.audits,
      currentPayload: evidence.plan?.payloadPreview,
      live: identityOk ? live : { state: live.state, fields: null },
    });
    const output = {
      ok: diagnosis.recordsMatch && identityOk,
      readOnly: true,
      writesIssued: 0,
      giniRequests: live.state === "error" ? 0 : 1,
      sku: HASH_DIAGNOSTIC_TARGET.sku,
      productId: HASH_DIAGNOSTIC_TARGET.productId,
      giniProductId: HASH_DIAGNOSTIC_TARGET.giniProductId,
      live: { state: live.state, giniProductId: live.giniProductId, sku: live.sku, price: live.price, quantity: live.quantity },
      gates: writeGateSnapshot(process.env),
      mappingValidation: evidence.mappingValidation,
      planBlockers: (evidence.plan?.blockers || []).filter((code) => code !== "invalid_mapping"),
      ...diagnosis,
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
