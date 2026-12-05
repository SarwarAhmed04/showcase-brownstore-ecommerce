#!/usr/bin/env node
/**
 * Read-only verification for one GINI price update.
 *
 * From the deployed brownstore-server directory:
 *
 *   node src/scripts/giniSingleSkuVerification.js --confirm-production
 *
 * One signed GET of SKU 1035-BLUE, plus local reads of that product,
 * its confirmed send, and Unified Preview job 6b0d5e0c6e37eb3e8e495b58.
 * No search pagination, no preview, and no MongoDB or GINI write.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { classifyLaneItem, confirmedPriceQuantity } from "./giniChangedSyncCandidateAudit.js";
import { isGiniHistoricalHoldSku } from "../utils/giniHistoricalHold.js";
import { isUnresolvedHistoricalGiniSku } from "../utils/giniSyncEvaluate.js";
import { assessSimpleProduct, giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";
import { giniProductUpdatePath } from "../utils/giniProductUpdateContract.js";
import { toResolvedProduct } from "../utils/productView.js";
import { partnerPricePreview } from "../utils/partnerCatalog.js";

export const SINGLE_SKU_TARGET = Object.freeze({
  sku: "1035-BLUE",
  productId: "6adcf9b39dedbaa3dd56914a",
  giniProductId: "602394",
  jobId: "6b0d5e0c6e37eb3e8e495b58",
  confirmedPrice: 2250,
  plannedPrice: 2500,
  quantity: 20,
});

/** Fields resolveBrownStorePrice and winningCommission read. sellingPrice is derived and is not a source. */
export const PRODUCT_READ_PROJECTION = Object.freeze({
  itemCode: 1,
  isActive: 1,
  price: 1,
  discountPrice: 1,
  ibsherDiscountPrice: 1,
  overrides: 1,
  variants: 1,
  brand: 1,
  category: 1,
  subCategory: 1,
  collectionName: 1,
  createdBy: 1,
  name: 1,
  description: 1,
});

function integerPrice(value) {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value;
}

/** Same partner price as Unified Preview. A missing price stays null and is never reported as 0. */
export function recomputedGiniPrice(product, rules) {
  if (!product) return null;
  return integerPrice(partnerPricePreview(product, rules)?.price);
}

const WRITE_GATES = Object.freeze([
  "GINI_BULK_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_BULK_WRITES",
  "GINI_UPDATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UPDATE_WRITES",
  "GINI_IMAGE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_IMAGE_WRITES",
  "GINI_RESYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_RESYNC_WRITES",
  "GINI_SKU_CREATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SKU_CREATE",
  "GINI_SYNC_ONE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SYNC_ONE_WRITES",
  "GINI_UNIFIED_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UNIFIED_SYNC",
  "GINI_VARIANT_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_SYNC",
]);
const ACTIVE_CREATE = Object.freeze(["preview_running", "running", "paused", "auth_failed", "rate_limited", "edge_blocked"]);
const OPEN_IMAGE_STATUSES = Object.freeze(["pending_verification", "uncertain", "rate_limited"]);
const QUERY_MS = 120000;

const REMAINING_REQUIREMENTS = Object.freeze([
  "Run a fresh Changed Preview and keep it inside the 30-minute window. This SKU must be CHANGED, updateEligible, and identityMatched.",
  "The preview change must be exactly price 2250 to 2500. Quantity stays 20 and must not be sent.",
  "Start Changed Sync with confirm true, this one SKU, and that exact expected change. Do not pass scope, skus, or all.",
  "Turn on only GINI_UPDATE_WRITES_ENABLED and GINI_ALLOW_LIVE_UPDATE_WRITES for that start. Leave every other write gate off.",
  "No GINI create sync may be active, and this SKU must have no pending image replacement.",
  "The GET immediately before the PUT must still return GINI id 602394, SKU 1035-BLUE, price 2250, and quantity 20.",
  "The PUT body is only {\"price\":2500}. Do not send quantity, is_visible, images, or any other field.",
  "Read the product back before storing a confirmed send. Do not send a second PUT.",
  "Turn both update gates off after this one product. Do not start Unified Sync or Full Sync.",
]);

export function parseSingleSkuArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else if (arg.startsWith("--sku=") && normalizeGiniItemCode(arg.slice("--sku=".length)) !== SINGLE_SKU_TARGET.sku) result.error = "sku_not_allowed";
    else if (arg.startsWith("--product-id=") && arg.slice("--product-id=".length).trim() !== SINGLE_SKU_TARGET.productId) result.error = "product_not_allowed";
    else if (arg.startsWith("--gini-product-id=") && arg.slice("--gini-product-id=".length).trim() !== SINGLE_SKU_TARGET.giniProductId) result.error = "gini_product_not_allowed";
    else if (arg.startsWith("--job-id=") && arg.slice("--job-id=".length).trim().toLowerCase() !== SINGLE_SKU_TARGET.jobId) result.error = "job_not_allowed";
    else if (arg.startsWith("--sku=") || arg.startsWith("--product-id=") || arg.startsWith("--gini-product-id=") || arg.startsWith("--job-id=")) continue;
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

export function createGetOnlyPerform(perform, sku) {
  const allowedPath = giniProductUpdatePath(sku);
  let calls = 0;
  return async (request = {}) => {
    const method = String(request.method || "").trim().toUpperCase();
    if (method !== "GET") throw Object.assign(new Error("write_method_refused"), { code: "write_method_refused" });
    if (request.path !== allowedPath || request.query) throw Object.assign(new Error("path_refused"), { code: "path_refused" });
    if (request.form || request.body || request.rawBody) throw Object.assign(new Error("body_refused"), { code: "body_refused" });
    calls += 1;
    if (calls > 1) throw Object.assign(new Error("gini_read_limit"), { code: "gini_read_limit" });
    return perform({ method: "GET", path: allowedPath });
  };
}

function publicLive(data, status) {
  const price = Number(data?.price);
  const quantity = Number(data?.quantity);
  return {
    state: "found",
    status,
    giniProductId: data?.id == null ? "" : String(data.id).trim(),
    sku: data?.sku == null ? "" : String(data.sku),
    price: Number.isFinite(price) ? price : null,
    quantity: Number.isFinite(quantity) ? quantity : null,
    priceKnown: data?.price != null && data.price !== "" && Number.isFinite(price),
    quantityKnown: data?.quantity != null && data.quantity !== "" && Number.isFinite(quantity),
  };
}

export async function readSingleGiniProduct(sku, perform) {
  const guarded = createGetOnlyPerform(perform, sku);
  let response;
  try {
    response = await guarded({ method: "GET", path: giniProductUpdatePath(sku) });
  } catch (err) {
    return {
      state: err?.code || "error",
      status: Number(err?.status) || 0,
      giniProductId: "",
      sku: "",
      price: null,
      quantity: null,
      priceKnown: false,
      quantityKnown: false,
    };
  }
  if (response?.edgeBlocked) return { state: "edge", status: Number(response.status) || 0, giniProductId: "", sku: "", price: null, quantity: null, priceKnown: false, quantityKnown: false };
  if (response?.status === 401 || response?.status === 403) {
    return { state: "auth", status: response.status, giniProductId: "", sku: "", price: null, quantity: null, priceKnown: false, quantityKnown: false };
  }
  if (response?.status === 429) {
    return { state: "rate_limited", status: 429, giniProductId: "", sku: "", price: null, quantity: null, priceKnown: false, quantityKnown: false };
  }
  if (response?.status === 404) {
    return { state: "missing", status: 404, giniProductId: "", sku: "", price: null, quantity: null, priceKnown: false, quantityKnown: false };
  }
  const data = response?.json?.data;
  if (response?.status !== 200 || !data || typeof data !== "object" || Array.isArray(data)) {
    return { state: "uncertain", status: Number(response?.status) || 0, giniProductId: "", sku: "", price: null, quantity: null, priceKnown: false, quantityKnown: false };
  }
  return publicLive(data, 200);
}

function block(blockers, reason) {
  if (reason && !blockers.includes(reason)) blockers.push(reason);
}

function matchingSends(sends) {
  const target = SINGLE_SKU_TARGET;
  return (sends || []).filter((send) => {
    const skuMatch = giniSkuKey(send?.sku) === giniSkuKey(target.sku);
    const productMatch = String(send?.productId || "") === target.productId;
    const idMatch = String(send?.giniProductId || "") === target.giniProductId;
    return skuMatch || productMatch || idMatch;
  });
}

function laneContext(sends, owners, variantProtected, pendingImage, confirmed) {
  const context = {
    sendsBySku: new Map(),
    sendsByProduct: new Map(),
    ownersBySku: new Map([[giniSkuKey(SINGLE_SKU_TARGET.sku), owners]]),
    protectedSkuKeys: variantProtected ? new Set([giniSkuKey(SINGLE_SKU_TARGET.sku)]) : new Set(),
    pendingImageSkuKeys: pendingImage ? new Set([giniSkuKey(SINGLE_SKU_TARGET.sku)]) : new Set(),
    confirmedFor: () => confirmed,
  };
  if (sends.length === 1) {
    const send = sends[0];
    const key = giniSkuKey(send.sku);
    if (key) context.sendsBySku.set(key, send);
    if (send.productId) context.sendsByProduct.set(String(send.productId), send);
  }
  return context;
}

export function assessSingleSkuVerification({
  previewItem = null,
  sends = [],
  owners = [],
  variantProtected = false,
  pendingImage = false,
  confirmed = null,
  product = null,
  live = null,
  recomputed = null,
  activeCreate = false,
  freshChangedPreview = null,
} = {}) {
  const target = SINGLE_SKU_TARGET;
  const blockers = [];
  if (isGiniHistoricalHoldSku(target.sku)) block(blockers, "historical_hold");
  if (isUnresolvedHistoricalGiniSku(target.sku)) block(blockers, "historical_unresolved");
  if (!product) block(blockers, "product_not_found");
  else {
    if (String(product._id || product.id || "") !== target.productId) block(blockers, "product_id_mismatch");
    if (giniSkuKey(product.itemCode) !== giniSkuKey(target.sku)) block(blockers, "sku_mismatch");
    if (product.isActive === false || recomputed?.inactive === true) block(blockers, "product_inactive");
    const simple = assessSimpleProduct(product);
    if (!simple.simple || recomputed?.simple === false) block(blockers, "gini_variant_mapping_required");
  }
  if (owners.length === 0) block(blockers, "owner_missing");
  if (owners.length > 1) block(blockers, "duplicate_owner");
  if (owners.length === 1 && owners[0] !== target.productId) block(blockers, "owner_product_mismatch");
  if (variantProtected) block(blockers, "variant_parent_protected");
  if (pendingImage) block(blockers, "image_replacement_pending");

  const relatedSends = matchingSends(sends);
  if (relatedSends.length > 1) block(blockers, "send_identity_conflict");
  if (!previewItem) block(blockers, "preview_row_missing");
  else {
    if (String(previewItem.productId || "") !== target.productId) block(blockers, "preview_product_mismatch");
    if (giniSkuKey(previewItem.sku) !== giniSkuKey(target.sku)) block(blockers, "preview_sku_mismatch");
    if (String(previewItem.giniProductId || "") !== target.giniProductId) block(blockers, "preview_id_mismatch");
    if (previewItem.action !== "UPDATE" || previewItem.flow !== "simple" || previewItem.group !== "regular") {
      block(blockers, "preview_not_regular_update");
    }
  }

  const lane = previewItem && relatedSends.length <= 1
    ? classifyLaneItem(previewItem, laneContext(relatedSends, owners, variantProtected, pendingImage, confirmed))
    : null;
  if (previewItem && lane && !lane.eligible) block(blockers, lane.reason);
  if (lane?.eligible) {
    if (lane.change !== "price_only") block(blockers, "not_price_only");
    if (lane.previousPrice !== target.confirmedPrice || lane.nextPrice !== target.plannedPrice) block(blockers, "price_values_mismatch");
    if (lane.previousQuantity !== target.quantity || lane.nextQuantity !== target.quantity) block(blockers, "quantity_values_mismatch");
  }
  if (recomputed && recomputed.price == null) block(blockers, "recomputed_price_unavailable");
  if (recomputed?.price != null && recomputed.price !== target.plannedPrice) block(blockers, "recomputed_price_mismatch");
  if (recomputed?.quantity != null && recomputed.quantity !== target.quantity) block(blockers, "recomputed_quantity_mismatch");

  const productIdEstablished = Boolean(product)
    && String(product._id || product.id || "") === target.productId
    && giniSkuKey(product.itemCode) === giniSkuKey(target.sku);
  const ownershipEstablished = productIdEstablished && owners.length === 1 && owners[0] === target.productId;
  const regularSimpleUpdate = Boolean(previewItem)
    && previewItem.action === "UPDATE"
    && previewItem.flow === "simple"
    && previewItem.group === "regular"
    && previewItem.counted !== false
    && String(previewItem.productId || "") === target.productId
    && giniSkuKey(previewItem.sku) === giniSkuKey(target.sku)
    && String(previewItem.giniProductId || "") === target.giniProductId
    && Number(previewItem.price) === target.plannedPrice
    && Number(previewItem.quantity) === target.quantity
    && (!Array.isArray(previewItem.children) || previewItem.children.length === 0);
  const confirmedSend = relatedSends.length === 1
    && String(relatedSends[0].productId || "") === target.productId
    && giniSkuKey(relatedSends[0].sku) === giniSkuKey(target.sku)
    && String(relatedSends[0].giniProductId || "") === target.giniProductId
    && Boolean(relatedSends[0].payloadHash)
    && confirmed?.price === target.confirmedPrice
    && confirmed?.quantity === target.quantity;
  if (!confirmedSend && relatedSends.length === 0) block(blockers, "no_confirmed_send");
  if (!confirmedSend && relatedSends.length === 1 && !blockers.includes("no_confirmed_send")) block(blockers, "confirmed_send_not_established");

  const liveState = live?.state || "not_read";
  const liveIdentityMatches = liveState === "found"
    && live.giniProductId === target.giniProductId
    && giniSkuKey(live.sku) === giniSkuKey(target.sku)
    && live.priceKnown === true
    && live.price === target.confirmedPrice
    && live.quantityKnown === true
    && live.quantity === target.quantity;
  const giniReadAllowed = productIdEstablished && ownershipEstablished;
  if (!giniReadAllowed) {
    // Production identity is the saved product plus the live GINI product. Do not call GINI until both the product id and its single owner are established.
  } else if (liveState !== "found") block(blockers, liveState === "not_read" ? "live_not_read" : `live_${liveState}`);
  else if (!liveIdentityMatches) {
    if (live.giniProductId !== target.giniProductId) block(blockers, "live_id_mismatch");
    if (giniSkuKey(live.sku) !== giniSkuKey(target.sku)) block(blockers, "live_sku_mismatch");
    if (!live.priceKnown || live.price !== target.confirmedPrice) block(blockers, "live_price_differs_from_confirmed");
    if (!live.quantityKnown || live.quantity !== target.quantity) block(blockers, "live_quantity_differs");
  }
  const giniIdentityEstablished = giniReadAllowed && liveIdentityMatches;
  if (giniReadAllowed && !giniIdentityEstablished && liveState === "found" && !blockers.some((reason) => reason.startsWith("live_"))) {
    block(blockers, "gini_identity_not_established");
  }

  const previewReady = freshChangedPreview?.fresh === true
    && freshChangedPreview.classification === "CHANGED"
    && freshChangedPreview.updateEligible === true
    && freshChangedPreview.identityMatched === true
    && freshChangedPreview.priceOnly === true;
  const requirements = {
    productId: productIdEstablished,
    uniqueOwnership: ownershipEstablished,
    regularSimpleUpdate,
    confirmedSend,
    giniIdentity: giniIdentityEstablished,
  };
  const canQualify = blockers.length === 0 && Object.values(requirements).every(Boolean);
  return {
    ok: canQualify,
    refused: !canQualify,
    reason: canQualify ? "" : blockers[0] || "verification_refused",
    readOnly: true,
    writesIssued: 0,
    sendAuthorized: false,
    target: { ...target },
    held: blockers.includes("historical_hold"),
    duplicated: blockers.includes("duplicate_owner") || blockers.includes("send_identity_conflict"),
    variantProtected: blockers.includes("variant_parent_protected"),
    ownership: {
      count: owners.length,
      matchesTarget: owners.length === 1 && owners[0] === target.productId,
      productIds: owners,
    },
    blockers,
    laneEligible: lane?.eligible === true,
    laneReason: lane?.reason || "",
    change: lane?.change || "",
    requirements,
    giniReadAllowed,
    localReady: productIdEstablished && ownershipEstablished && regularSimpleUpdate && confirmedSend,
    identityReady: giniIdentityEstablished,
    canQualifyForFreshChangedPreview: canQualify,
    changedPreviewReady: previewReady,
    hashExplanation: "not_computed_without_category_plan",
    activeCreate: activeCreate === true,
    expectedChange: { field: "price", old: target.confirmedPrice, new: target.plannedPrice },
    quantityUnchanged: target.quantity,
    putSent: false,
    remainingRequirements: [...REMAINING_REQUIREMENTS],
  };
}

function readCollection(db, name) {
  const collection = db.collection(name);
  return Object.freeze({
    find: (filter, options) => collection.find(filter, options),
    findOne: (filter, options) => collection.findOne(filter, options),
    countDocuments: (filter, options) => collection.countDocuments(filter, options),
  });
}

function previewRow(row) {
  if (!row) return null;
  return {
    fresh: true,
    classification: row.classification || "",
    updateEligible: row.updateEligible === true,
    identityMatched: row.identityMatched === true,
    priceOnly: Array.isArray(row.updateChanges)
      && row.updateChanges.length === 1
      && row.updateChanges[0]?.field === "price"
      && Number(row.updateChanges[0]?.old) === SINGLE_SKU_TARGET.confirmedPrice
      && Number(row.updateChanges[0]?.new) === SINGLE_SKU_TARGET.plannedPrice,
  };
}

async function loadEvidence(db) {
  const target = SINGLE_SKU_TARGET;
  const jobId = new mongoose.Types.ObjectId(target.jobId);
  const productId = new mongoose.Types.ObjectId(target.productId);
  const skuKey = giniSkuKey(target.sku);
  const products = readCollection(db, "products");
  const items = readCollection(db, "giniunifiedsyncitems");
  const sends = readCollection(db, "ginisyncsendstates");
  const results = readCollection(db, "ginisyncproductresults");
  const audits = readCollection(db, "giniproductupdateaudits");
  const parents = readCollection(db, "ginivariantparentowners");
  const snapshots = readCollection(db, "ginichangedpreviewsnapshots");
  const jobs = readCollection(db, "ginisyncjobs");
  const commissions = readCollection(db, "commissions");
  const [product, previewItem, sendRows, ownerRows, parent, image, createRows, fieldAudits, rules, activeCreate, snapshot] = await Promise.all([
    products.findOne({ _id: productId }, { projection: PRODUCT_READ_PROJECTION, maxTimeMS: QUERY_MS }),
    items.findOne({ jobId, productId: target.productId }, { projection: { productId: 1, sku: 1, skuKey: 1, flow: 1, group: 1, counted: 1, action: 1, giniProductId: 1, price: 1, quantity: 1, children: 1 }, maxTimeMS: QUERY_MS }),
    sends.find({ $or: [{ skuKey }, { productId: target.productId }, { giniProductId: target.giniProductId }] }, { projection: { productId: 1, sku: 1, skuKey: 1, giniProductId: 1, payloadHash: 1, createPayloadHash: 1, jobId: 1 }, maxTimeMS: QUERY_MS }).toArray(),
    products.find({ itemCode: { $regex: `^${target.sku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } }, { projection: { _id: 1, itemCode: 1 }, maxTimeMS: QUERY_MS }).toArray(),
    parents.findOne({ status: "verified_remote", skuKey }, { projection: { _id: 1 }, maxTimeMS: QUERY_MS }),
    audits.findOne({ partner: "gini", kind: "image_replacement", requestSent: true, skuKey, status: { $in: [...OPEN_IMAGE_STATUSES] } }, { projection: { _id: 1 }, maxTimeMS: QUERY_MS }),
    results.find({ $or: [{ skuKey }, { productId: target.productId }, { giniProductId: target.giniProductId }] }, { projection: { productId: 1, sku: 1, skuKey: 1, giniProductId: 1, classification: 1, payloadHash: 1, giniPrice: 1, quantity: 1, imageCount: 1, createdAt: 1 }, maxTimeMS: QUERY_MS }).toArray(),
    audits.find({ partner: "gini", skuKey }, { projection: { skuKey: 1, giniProductId: 1, requestSent: 1, kind: 1, method: 1, status: 1, previousPayloadHash: 1, nextPayloadHash: 1, confirmsPayloadHash: 1, changes: 1, body: 1, createdAt: 1 }, maxTimeMS: QUERY_MS }).toArray(),
    commissions.find({ partner: "gini", isActive: { $ne: false } }, { maxTimeMS: QUERY_MS }).toArray(),
    jobs.findOne({ partner: "gini", status: { $in: [...ACTIVE_CREATE] } }, { projection: { _id: 1 }, maxTimeMS: QUERY_MS }),
    snapshots.findOne({ partner: "gini", expiresAt: { $gt: new Date() } }, { projection: { expiresAt: 1, rows: 1 }, sort: { expiresAt: -1 }, maxTimeMS: QUERY_MS }),
  ]);
  const owners = ownerRows.filter((row) => giniSkuKey(row.itemCode) === skuKey).map((row) => String(row._id));
  const related = matchingSends(sendRows);
  const send = related.length === 1 ? related[0] : null;
  const confirmed = send ? confirmedPriceQuantity(send, createRows, fieldAudits) : null;
  const resolved = product ? toResolvedProduct(product) : null;
  const priced = product ? partnerPricePreview(product, rules) : null;
  const simple = product ? assessSimpleProduct({ ...resolved, itemCode: product.itemCode, sellingPrice: priced?.storePrice }) : null;
  const matchedPreview = (snapshot?.rows || []).find((row) => giniSkuKey(row?.sku) === skuKey) || null;
  return {
    previewItem,
    sends: sendRows,
    owners,
    variantProtected: Boolean(parent),
    pendingImage: Boolean(image),
    confirmed: confirmed ? { price: confirmed.price, quantity: confirmed.quantity } : null,
    product: product ? {
      _id: String(product._id),
      itemCode: product.itemCode,
      isActive: resolved?.isActive !== false,
      sellingPrice: priced?.storePrice,
      variants: product.variants || [],
    } : null,
    recomputed: product ? {
      price: recomputedGiniPrice(product, rules),
      quantity: Number.isInteger(Number(resolved?.stock)) ? Number(resolved.stock) : null,
      simple: simple?.simple === true,
      inactive: resolved?.isActive === false,
    } : null,
    activeCreate: Boolean(activeCreate),
    freshChangedPreview: matchedPreview ? previewRow(matchedPreview) : { fresh: false },
    payloadHashPresent: Boolean(send?.payloadHash),
  };
}

function gateSnapshot() {
  return {
    anyEnabled: WRITE_GATES.some((name) => process.env[name] === "true"),
    gates: Object.fromEntries(WRITE_GATES.map((name) => [name, process.env[name] === "true"])),
  };
}

function localSummary(evidence) {
  return {
    productFound: Boolean(evidence.product),
    previewFound: Boolean(evidence.previewItem),
    plannedPrice: evidence.previewItem?.price ?? null,
    plannedQuantity: evidence.previewItem?.quantity ?? null,
    recomputedPrice: evidence.recomputed?.price ?? null,
    recomputedQuantity: evidence.recomputed?.quantity ?? null,
    confirmedPrice: evidence.confirmed?.price ?? null,
    confirmedQuantity: evidence.confirmed?.quantity ?? null,
    payloadHashPresent: evidence.payloadHashPresent === true,
    simple: evidence.recomputed?.simple === true,
  };
}

function giniHost(baseUrl) {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return "";
  }
}

async function main() {
  const parsed = parseSingleSkuArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only. One GET for SKU 1035-BLUE. Pass --confirm-production from the production server directory.");
    return;
  }
  if (parsed.error) {
    process.stdout.write(`${JSON.stringify({ ok: false, readOnly: true, writesIssued: 0, giniRequests: 0, sendAuthorized: false, reason: parsed.error }, null, 2)}\n`);
    process.exitCode = 2;
    return;
  }
  if (!parsed.confirmProduction) {
    console.error("Refusing to connect. Re-run with --confirm-production. This command only reads.");
    process.exitCode = 4;
    return;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  const envFile = path.join(root, ".env");
  if (fs.existsSync(envFile)) dotenv.config({ path: envFile });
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
    const evidence = await loadEvidence(mongoose.connection.db);
    const gate = assessSingleSkuVerification({ ...evidence, live: { state: "not_read" } });
    let live = { state: "not_read", status: 0, giniProductId: "", sku: "", price: null, quantity: null, priceKnown: false, quantityKnown: false };
    let giniRequests = 0;
    let giniHostName = "";
    let connection = { status: "", secretUnreadable: false, baseUrl: "" };
    if (!gate.giniReadAllowed) {
      const refused = {
        ...gate,
        ok: false,
        refused: true,
        giniRequests: 0,
        database: { protocol: target.protocol, host: target.host, name: target.database, loopback: target.loopback },
        gini: { host: "", status: "", secretUnreadable: false, requests: 0, method: "" },
        live: { state: "not_read", status: 0, giniProductId: "", sku: "", price: null, quantity: null },
        local: localSummary(evidence),
        writeGates: gateSnapshot(),
      };
      if (target.loopback) console.error("Database host is loopback. Verification refused before any GINI request.");
      process.stdout.write(`${JSON.stringify(refused, null, 2)}\n`);
      process.exitCode = 2;
      return;
    }
    const { getGiniConnectionPublic, performGiniRequest } = await import("../services/giniConnection.js");
    connection = await getGiniConnectionPublic();
    giniHostName = giniHost(connection.baseUrl);
    if (!connection.secretUnreadable && connection.status !== "not_configured") {
      live = await readSingleGiniProduct(SINGLE_SKU_TARGET.sku, performGiniRequest);
      giniRequests = 1;
    } else {
      live = { ...live, state: connection.secretUnreadable ? "secret_unreadable" : "not_configured" };
    }
    const report = assessSingleSkuVerification({ ...evidence, live });
    const output = {
      ...report,
      database: { protocol: target.protocol, host: target.host, name: target.database, loopback: target.loopback },
      gini: { host: giniHostName, status: connection.status || "", secretUnreadable: connection.secretUnreadable === true, requests: giniRequests, method: giniRequests ? "GET" : "" },
      live: {
        state: live.state,
        status: live.status || 0,
        giniProductId: live.giniProductId || "",
        sku: live.sku || "",
        price: live.price,
        quantity: live.quantity,
      },
      local: localSummary(evidence),
      writeGates: gateSnapshot(),
    };
    if (target.loopback) console.error("Database host is loopback. Keep this result only when this shell is the production server.");
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (!report.ok) process.exitCode = 2;
  } catch (err) {
    console.error(`Verification read failed: ${sanitizeText(err?.message || err)}`);
    process.exitCode = 3;
  } finally {
    if (mongoose.connection.readyState) await mongoose.disconnect().catch(() => {});
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
const self = path.resolve(fileURLToPath(import.meta.url));
const isMain = process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
if (isMain) {
  main().catch((err) => {
    console.error(`Verification read failed: ${sanitizeText(err?.message || err)}`);
    if (!process.exitCode) process.exitCode = 3;
  });
}
