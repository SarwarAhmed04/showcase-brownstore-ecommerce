#!/usr/bin/env node
/**
 * Read-only candidate audit for the first GINI price/quantity update.
 *
 * From the deployed brownstore-server directory, inside the existing SSH session:
 *
 *   node src/scripts/giniChangedSyncCandidateAudit.js --job-id 6b0d5e0c6e37eb3e8e495b58 --confirm-production
 *
 * Reads one completed Unified Preview and the confirmed-send collections.
 * It does not call GINI, start a preview, scan the catalog, write to MongoDB,
 * or enable a write gate. Payload hashes and connection strings are not printed.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { describeMongoTarget, sanitizeText } from "./giniProductionReadOnlyAudit.js";
import { isGiniHistoricalHoldSku } from "../utils/giniHistoricalHold.js";
import { isUnresolvedHistoricalGiniSku } from "../utils/giniSyncEvaluate.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";

export const PRODUCTION_UNIFIED_PREVIEW_JOB_ID = "6b0d5e0c6e37eb3e8e495b58";
const JOB_ID = PRODUCTION_UNIFIED_PREVIEW_JOB_ID;
export const READ_ONLY_COLLECTION_METHODS = Object.freeze(["find", "findOne", "countDocuments", "aggregate"]);
const REPORTED_COUNTS = Object.freeze({ create: 0, update: 3602, unchanged: 22099, blocked: 23833 });
const CANDIDATE_LIMIT = 3;
const QUERY_MS = 120000;
const CREATE_CLASSIFICATIONS = new Set(["CREATED", "ALREADY_EXISTS"]);
const CONFIRMED_FIELD_STATUSES = new Set(["updated", "reconciled_applied"]);
const OPEN_IMAGE_STATUSES = Object.freeze(["pending_verification", "uncertain", "rate_limited"]);
const RECONCILIATION_SKU_KEYS = new Set(["6", "10"]);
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
const NO_CANDIDATE = "Changed Sync has NO eligible first-update candidate.";

export function parseCandidateAuditArgs(argv) {
  const result = { confirmProduction: false, jobId: "", help: false, error: "" };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = "execute_refused";
    else if (arg.startsWith("--job-id=")) result.jobId = arg.slice("--job-id=".length).trim();
    else result.error = result.error || "unknown_argument";
  }
  if (!result.help && !result.error && !result.jobId) result.jobId = JOB_ID;
  if (!result.help && !result.error && !/^[a-f0-9]{24}$/i.test(result.jobId)) result.error = "invalid_job_id";
  if (!result.help && !result.error && result.jobId.toLowerCase() !== JOB_ID) result.error = "job_not_allowed";
  return result;
}

function integerField(value, minimum) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) return null;
  return number;
}

function sameProduct(row, send) {
  if (String(row?.giniProductId || "") !== String(send?.giniProductId || "")) return false;
  const rowKey = String(row?.skuKey || "");
  const sendKey = String(send?.skuKey || "");
  if (rowKey && sendKey && rowKey !== sendKey) return false;
  return true;
}

function earliest(rows) {
  return [...rows].sort((left, right) => new Date(left.createdAt || 0).getTime() - new Date(right.createdAt || 0).getTime())[0] || null;
}

function fieldUpdates(audit) {
  const updates = {};
  const changes = Array.isArray(audit?.changes) ? audit.changes : [];
  for (const change of changes) {
    if (change?.field === "price") updates.price = change.new;
    if (change?.field === "quantity") updates.quantity = change.new;
  }
  const body = audit?.body && typeof audit.body === "object" && !Array.isArray(audit.body) ? audit.body : {};
  if (updates.price === undefined && body.price !== undefined) updates.price = body.price;
  if (updates.quantity === undefined && body.quantity !== undefined) updates.quantity = body.quantity;
  return updates;
}

function confirmedFieldAudit(audit) {
  if (!audit?.requestSent) return false;
  if (audit.kind === "image_replacement" || audit.method === "POST") return false;
  if (!CONFIRMED_FIELD_STATUSES.has(String(audit.status || ""))) return false;
  if (!audit.previousPayloadHash) return false;
  if (audit.confirmsPayloadHash === false) return true;
  if (!audit.nextPayloadHash) return false;
  return true;
}

/**
 * Same confirmed price and quantity rule as utils/giniConfirmedFields.js.
 * A matching current hash keeps only field-level audits. An older create row
 * can be moved forward by a chained confirmed audit.
 */
export function confirmedPriceQuantity(send, rows, audits) {
  if (!send?.giniProductId || !send?.payloadHash) return null;
  const currentHash = String(send.payloadHash);
  const matching = (rows || []).filter((row) => sameProduct(row, send) && CREATE_CLASSIFICATIONS.has(row.classification) && String(row.payloadHash || "") === currentHash);
  const exact = earliest(matching);
  const creates = (rows || []).filter((row) => sameProduct(row, send) && CREATE_CLASSIFICATIONS.has(row.classification));
  const createHash = String(send.createPayloadHash || "");
  const preferred = createHash ? creates.filter((row) => String(row.payloadHash || "") === createHash) : [];
  const baseline = exact || earliest(preferred.length ? preferred : creates);
  if (!baseline) return null;
  const price = integerField(baseline.giniPrice, 1);
  const quantity = integerField(baseline.quantity, 0);
  if (price == null || quantity == null) return null;
  const snapshot = { price, quantity };
  let hash = String(baseline.payloadHash || "");
  const related = (audits || []).filter((audit) => String(audit.giniProductId || "") === String(send.giniProductId) && String(audit.skuKey || "") === String(send.skuKey || ""));
  const applicable = exact ? related.filter((audit) => audit.confirmsPayloadHash === false) : related;
  for (const audit of applicable.filter(confirmedFieldAudit).sort((left, right) => new Date(left.createdAt || 0).getTime() - new Date(right.createdAt || 0).getTime())) {
    if (String(audit.previousPayloadHash) !== hash) continue;
    const updates = fieldUpdates(audit);
    const nextPrice = updates.price === undefined ? snapshot.price : integerField(updates.price, 1);
    const nextQuantity = updates.quantity === undefined ? snapshot.quantity : integerField(updates.quantity, 0);
    if (nextPrice == null || nextQuantity == null) continue;
    snapshot.price = nextPrice;
    snapshot.quantity = nextQuantity;
    if (audit.confirmsPayloadHash !== false && audit.nextPayloadHash) hash = String(audit.nextPayloadHash);
  }
  return snapshot;
}

export function summarizeConfirmedSends(sends) {
  const rows = Array.isArray(sends) ? sends : [];
  let held = 0;
  let unheld = 0;
  let missingSku = 0;
  for (const send of rows) {
    const sku = normalizeGiniItemCode(send?.sku);
    if (!sku) {
      missingSku += 1;
      continue;
    }
    if (isGiniHistoricalHoldSku(sku)) held += 1;
    else unheld += 1;
  }
  return {
    total: rows.length,
    held,
    unheld,
    missingSku,
    allHistoricallyHeld: rows.length > 0 && unheld === 0 && missingSku === 0,
  };
}

function sendFor(item, sendsBySku, sendsByProduct) {
  const bySku = sendsBySku.get(item.skuKey) || null;
  const byProduct = sendsByProduct.get(item.productId) || null;
  if (bySku && byProduct && bySku !== byProduct) return { send: null, reason: "send_identity_conflict" };
  return { send: bySku || byProduct || null, reason: "" };
}

function changeKind(previousPrice, nextPrice, previousQuantity, nextQuantity) {
  const priceChanged = previousPrice !== nextPrice;
  const quantityChanged = previousQuantity !== nextQuantity;
  if (priceChanged && !quantityChanged) return "price_only";
  if (!priceChanged && quantityChanged) return "quantity_only";
  return "price_and_quantity";
}

export function classifyLaneItem(item, context) {
  const sku = normalizeGiniItemCode(item?.sku);
  const skuKey = giniSkuKey(sku);
  const productId = String(item?.productId || "");
  const giniProductId = String(item?.giniProductId || "");
  if (item?.counted === false) return { eligible: false, reason: "excluded_copy" };
  if (Array.isArray(item?.children) && item.children.length > 0) return { eligible: false, reason: "simple_row_has_children" };
  if (!sku || !skuKey) return { eligible: false, reason: "invalid_sku" };
  if (isGiniHistoricalHoldSku(sku)) return { eligible: false, reason: "historical_hold" };
  if (isUnresolvedHistoricalGiniSku(sku) || RECONCILIATION_SKU_KEYS.has(skuKey)) return { eligible: false, reason: "historical_unresolved" };
  if (!giniProductId) return { eligible: false, reason: "missing_gini_id" };
  const found = sendFor({ skuKey, productId }, context.sendsBySku, context.sendsByProduct);
  if (found.reason) return { eligible: false, reason: found.reason };
  const send = found.send;
  if (!send) return { eligible: false, reason: "no_confirmed_send" };
  if (String(send.productId || "") !== productId) return { eligible: false, reason: "send_product_mismatch" };
  if (giniSkuKey(send.sku) !== skuKey) return { eligible: false, reason: "send_sku_mismatch" };
  if (String(send.giniProductId || "") !== giniProductId) return { eligible: false, reason: "send_id_mismatch" };
  if (!String(send.payloadHash || "")) return { eligible: false, reason: "missing_payload_hash" };
  if (context.protectedSkuKeys?.has(skuKey)) return { eligible: false, reason: "variant_parent_protected" };
  const owners = context.ownersBySku?.get(skuKey) || [];
  if (owners.length === 0 || !owners.includes(productId)) return { eligible: false, reason: "owner_missing" };
  if (owners.length !== 1) return { eligible: false, reason: "duplicate_owner" };
  if (context.pendingImageSkuKeys?.has(skuKey)) return { eligible: false, reason: "image_replacement_pending" };
  const confirmed = context.confirmedFor?.(send) ?? null;
  if (!confirmed) return { eligible: false, reason: "confirmed_fields_missing" };
  const nextPrice = integerField(item?.price, 1);
  const nextQuantity = integerField(item?.quantity, 0);
  if (nextPrice == null) return { eligible: false, reason: "invalid_planned_price" };
  if (nextQuantity == null) return { eligible: false, reason: "invalid_planned_quantity" };
  if (nextQuantity < 1) return { eligible: false, reason: "quantity_below_one" };
  if (nextPrice === confirmed.price && nextQuantity === confirmed.quantity) return { eligible: false, reason: "local_fields_unchanged" };
  const kind = changeKind(confirmed.price, nextPrice, confirmed.quantity, nextQuantity);
  return {
    eligible: true,
    reason: "",
    sku,
    skuKey,
    productId,
    giniProductId,
    change: kind,
    previousPrice: confirmed.price,
    nextPrice,
    previousQuantity: confirmed.quantity,
    nextQuantity,
    ownerCount: 1,
    countedFieldStored: item?.counted === true,
    payloadHashPresent: true,
    sendAuthorized: false,
  };
}

function candidateSort(left, right) {
  const rank = { price_only: 0, quantity_only: 1, price_and_quantity: 2 };
  const byKind = (rank[left.change] ?? 9) - (rank[right.change] ?? 9);
  if (byKind) return byKind;
  const leftDelta = left.change === "quantity_only" ? Math.abs(left.nextQuantity - left.previousQuantity) : Math.abs(left.nextPrice - left.previousPrice);
  const rightDelta = right.change === "quantity_only" ? Math.abs(right.nextQuantity - right.previousQuantity) : Math.abs(right.nextPrice - right.previousPrice);
  if (leftDelta !== rightDelta) return leftDelta - rightDelta;
  return left.sku.localeCompare(right.sku);
}

export function chooseCandidates(eligible, limit = CANDIDATE_LIMIT) {
  return [...eligible].sort(candidateSort).slice(0, limit).map((row, index) => ({
    rank: index + 1,
    sku: row.sku,
    productId: row.productId,
    giniProductId: row.giniProductId,
    change: row.change,
    previousPrice: row.previousPrice,
    nextPrice: row.nextPrice,
    previousQuantity: row.previousQuantity,
    nextQuantity: row.nextQuantity,
    ownerCount: row.ownerCount,
    payloadHashPresent: true,
    confirmedFieldsPresent: true,
    historicalHold: false,
    variantParentProtected: false,
    imageReplacementPending: false,
    sendAuthorized: false,
    hashExplanation: "not_computed_without_gini",
    nextCheck: "fresh_changed_preview",
  }));
}

export function buildCandidateReport({
  job,
  laneItems = [],
  sends = [],
  ownersBySku = new Map(),
  protectedSkuKeys = new Set(),
  pendingImageSkuKeys = new Set(),
  confirmedFor = () => null,
  laneDiagnostics = {},
  changedPreview = null,
} = {}) {
  const rejectionCounts = {};
  const eligible = [];
  const context = { sendsBySku: new Map(), sendsByProduct: new Map(), ownersBySku, protectedSkuKeys, pendingImageSkuKeys, confirmedFor };
  for (const send of sends) {
    const key = giniSkuKey(send?.sku);
    if (key && !context.sendsBySku.has(key)) context.sendsBySku.set(key, send);
    const productId = String(send?.productId || "");
    if (productId && !context.sendsByProduct.has(productId)) context.sendsByProduct.set(productId, send);
  }
  for (const item of laneItems) {
    const decision = classifyLaneItem(item, context);
    if (!decision.eligible) {
      rejectionCounts[decision.reason] = (rejectionCounts[decision.reason] || 0) + 1;
      continue;
    }
    eligible.push(decision);
  }
  const pool = { priceOnly: 0, quantityOnly: 0, priceAndQuantity: 0 };
  for (const row of eligible) {
    if (row.change === "price_only") pool.priceOnly += 1;
    else if (row.change === "quantity_only") pool.quantityOnly += 1;
    else pool.priceAndQuantity += 1;
  }
  const candidates = chooseCandidates(eligible);
  const sendsSummary = summarizeConfirmedSends(sends);
  const noCandidate = candidates.length === 0;
  const counts = {
    create: Number(job?.create) || 0,
    update: Number(job?.update) || 0,
    unchanged: Number(job?.unchanged) || 0,
    blocked: Number(job?.blocked) || 0,
  };
  return {
    ok: true,
    readOnly: true,
    writesIssued: 0,
    giniApiCalls: 0,
    previewsStarted: 0,
    databaseWrites: false,
    job: {
      id: String(job?._id || job?.id || ""),
      status: job?.status || "",
      mode: job?.mode || "",
      counts,
      countsMatchReported: counts.create === REPORTED_COUNTS.create
        && counts.update === REPORTED_COUNTS.update
        && counts.unchanged === REPORTED_COUNTS.unchanged
        && counts.blocked === REPORTED_COUNTS.blocked,
      writesEnabled: job?.writesEnabled === true,
      productionWritesEnabled: job?.productionWritesEnabled === true,
    },
    lane: {
      audited: laneItems.length,
      filter: { action: "UPDATE", flow: "simple", group: "regular" },
      ...laneDiagnostics,
    },
    confirmedSends: sendsSummary,
    rejected: rejectionCounts,
    eligiblePool: pool,
    candidates,
    changedSync: {
      eligibleFirstUpdateCandidate: !noCandidate,
      sendAuthorized: false,
      allConfirmedSendsHistoricallyHeld: sendsSummary.allHistoricallyHeld,
      message: noCandidate
        ? NO_CANDIDATE
        : "Structural candidates still need a fresh Changed Preview. This audit does not authorize a PUT.",
      freshChangedPreview: changedPreview?.fresh === true,
    },
    proposalRequired: noCandidate,
  };
}

function readCollection(db, name) {
  const collection = db.collection(name);
  const reads = {
    find: (filter, options) => collection.find(filter, options),
    findOne: (filter, options) => collection.findOne(filter, options),
    countDocuments: (filter, options) => collection.countDocuments(filter, options),
    aggregate: (pipeline, options) => collection.aggregate(pipeline, options),
  };
  return Object.freeze(reads);
}

function scriptIsMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  const left = path.resolve(fileURLToPath(import.meta.url));
  const right = path.resolve(entry);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function serverRoot() {
  let dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (let depth = 0; depth < 4; depth += 1) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg.name === "brownstore-server") return dir;
      } catch {
        // A package file that cannot be parsed is not the server root.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "";
}

async function countLane(items, jobId) {
  const simple = { jobId, action: "UPDATE", flow: "simple" };
  const [updateSimple, regular, missingGroup, variantUpdates, vendorUpdates] = await Promise.all([
    items.countDocuments(simple, { maxTimeMS: QUERY_MS }),
    items.countDocuments({ ...simple, group: "regular" }, { maxTimeMS: QUERY_MS }),
    items.countDocuments({ ...simple, $or: [{ group: { $exists: false } }, { group: null }, { group: "" }] }, { maxTimeMS: QUERY_MS }),
    items.countDocuments({ jobId, action: "UPDATE", flow: "variant" }, { maxTimeMS: QUERY_MS }),
    items.countDocuments({ jobId, action: "UPDATE", group: "vendors" }, { maxTimeMS: QUERY_MS }),
  ]);
  return {
    updateSimple,
    updateSimpleRegular: regular,
    updateSimpleMissingGroup: missingGroup,
    updateVariant: variantUpdates,
    updateVendors: vendorUpdates,
    missingGroupExcluded: missingGroup > 0,
  };
}

async function loadOwners(products, skuKeys) {
  const owners = new Map();
  if (!skuKeys.size) return owners;
  const cursor = products.find(
    { itemCode: { $type: "string", $ne: "" } },
    { projection: { _id: 1, itemCode: 1 }, maxTimeMS: QUERY_MS }
  );
  for await (const doc of cursor) {
    const key = giniSkuKey(doc.itemCode);
    if (!skuKeys.has(key)) continue;
    const ids = owners.get(key) || [];
    ids.push(String(doc._id));
    owners.set(key, ids);
  }
  return owners;
}

async function loadConfirmed(results, audits, sends) {
  const ids = [...new Set(sends.map((send) => String(send.giniProductId || "")).filter(Boolean))];
  const keys = [...new Set(sends.map((send) => String(send.skuKey || giniSkuKey(send.sku))).filter(Boolean))];
  const rows = [];
  const updates = [];
  const chunk = 400;
  for (let index = 0; index < ids.length; index += chunk) {
    const slice = ids.slice(index, index + chunk);
    const found = await results.find(
      { partner: "gini", giniProductId: { $in: slice }, classification: { $in: [...CREATE_CLASSIFICATIONS] } },
      { projection: { skuKey: 1, giniProductId: 1, payloadHash: 1, giniPrice: 1, quantity: 1, classification: 1, createdAt: 1 }, maxTimeMS: QUERY_MS }
    ).toArray();
    rows.push(...found);
  }
  for (let index = 0; index < keys.length; index += chunk) {
    const slice = keys.slice(index, index + chunk);
    const found = await audits.find(
      {
        partner: "gini",
        skuKey: { $in: slice },
        requestSent: true,
        kind: { $ne: "image_replacement" },
        status: { $in: [...CONFIRMED_FIELD_STATUSES] },
      },
      {
        projection: {
          skuKey: 1,
          giniProductId: 1,
          kind: 1,
          method: 1,
          status: 1,
          requestSent: 1,
          previousPayloadHash: 1,
          nextPayloadHash: 1,
          confirmsPayloadHash: 1,
          changes: 1,
          body: 1,
          createdAt: 1,
        },
        maxTimeMS: QUERY_MS,
      }
    ).toArray();
    updates.push(...found);
  }
  return (send) => confirmedPriceQuantity(send, rows, updates);
}

async function readChangedPreview(db) {
  const jobs = readCollection(db, "ginichangedpreviewjobs");
  const latest = await jobs.find({}, { projection: { status: 1, expiresAt: 1, previewId: 1, changed: 1, checked: 1 }, maxTimeMS: QUERY_MS }).sort({ createdAt: -1 }).limit(1).next();
  if (!latest) return { present: false, fresh: false, status: "", expiresAt: null, previewId: "" };
  const expiresAt = latest.expiresAt ? new Date(latest.expiresAt) : null;
  const fresh = latest.status === "preview" && expiresAt instanceof Date && !Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() > Date.now();
  return {
    present: true,
    fresh,
    status: latest.status || "",
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    previewId: String(latest.previewId || ""),
    changed: Number(latest.changed) || 0,
    checked: Number(latest.checked) || 0,
  };
}

async function attachPreviewVerification(db, changedPreview, candidates) {
  if (!changedPreview?.fresh || !candidates.length || !/^[a-f0-9]{24}$/i.test(changedPreview.previewId)) {
    return candidates.map((row) => ({ ...row, changedPreviewCanVerify: false }));
  }
  const keys = candidates.map((row) => giniSkuKey(row.sku));
  const snapshots = readCollection(db, "ginichangedpreviewsnapshots");
  const [doc] = await snapshots.aggregate([
    { $match: { _id: new mongoose.Types.ObjectId(changedPreview.previewId) } },
    {
      $project: {
        matches: {
          $map: {
            input: {
              $filter: {
                input: { $ifNull: ["$rows", []] },
                as: "row",
                cond: { $in: ["$$row.skuKey", keys] },
              },
            },
            as: "row",
            in: {
              skuKey: "$$row.skuKey",
              classification: "$$row.classification",
              updateEligible: "$$row.updateEligible",
              identityMatched: "$$row.identityMatched",
            },
          },
        },
      },
    },
  ], { maxTimeMS: QUERY_MS }).toArray();
  const byKey = new Map((doc?.matches || []).map((row) => [String(row.skuKey || ""), row]));
  return candidates.map((row) => {
    const match = byKey.get(giniSkuKey(row.sku));
    const canVerify = match?.classification === "CHANGED" && match?.updateEligible === true && match?.identityMatched === true;
    return {
      ...row,
      changedPreviewCanVerify: canVerify,
      changedPreviewClassification: match?.classification || "",
    };
  });
}

export async function auditCandidateJob(db, jobId) {
  if (String(jobId || "").toLowerCase() !== JOB_ID) {
    return {
      ok: false,
      readOnly: true,
      writesIssued: 0,
      giniApiCalls: 0,
      previewsStarted: 0,
      databaseWrites: false,
      reason: "job_not_allowed",
      jobId: String(jobId || ""),
    };
  }
  const jobs = readCollection(db, "giniunifiedsyncjobs");
  const items = readCollection(db, "giniunifiedsyncitems");
  const id = new mongoose.Types.ObjectId(jobId);
  const job = await jobs.findOne(
    { _id: id },
    { projection: { limitations: 0 }, maxTimeMS: QUERY_MS }
  );
  if (!job) return { ok: false, readOnly: true, writesIssued: 0, giniApiCalls: 0, previewsStarted: 0, reason: "job_not_found", jobId };
  if (job.partner && job.partner !== "gini") {
    return { ok: false, readOnly: true, writesIssued: 0, giniApiCalls: 0, previewsStarted: 0, reason: "job_partner_mismatch", jobId };
  }
  if (job.mode !== "preview" || job.status !== "preview") {
    return {
      ok: false,
      readOnly: true,
      writesIssued: 0,
      giniApiCalls: 0,
      previewsStarted: 0,
      reason: "job_not_finished",
      jobId,
      status: job.status || "",
      mode: job.mode || "",
    };
  }
  const diagnostics = await countLane(items, id);
  const laneItems = await items.find(
    { jobId: id, action: "UPDATE", flow: "simple", group: "regular" },
    {
      projection: { productId: 1, sku: 1, skuKey: 1, flow: 1, group: 1, counted: 1, action: 1, giniProductId: 1, price: 1, quantity: 1, children: 1 },
      maxTimeMS: QUERY_MS,
    }
  ).toArray();
  const sends = await readCollection(db, "ginisyncsendstates").find(
    { $or: [{ partner: "gini" }, { partner: { $exists: false } }] },
    { projection: { productId: 1, sku: 1, skuKey: 1, giniProductId: 1, payloadHash: 1, createPayloadHash: 1, jobId: 1 }, maxTimeMS: QUERY_MS }
  ).toArray();
  const skuKeys = new Set(laneItems.map((row) => giniSkuKey(row.sku)).filter(Boolean));
  const productIds = new Set(laneItems.map((row) => String(row.productId || "")).filter(Boolean));
  const matchedSends = sends.filter((send) => skuKeys.has(giniSkuKey(send.sku)) || productIds.has(String(send.productId || "")));
  const [ownersBySku, protectedRows, imageRows, confirmedFor, changedPreview] = await Promise.all([
    loadOwners(readCollection(db, "products"), skuKeys),
    readCollection(db, "ginivariantparentowners").find(
      { status: "verified_remote" },
      { projection: { skuKey: 1, parentSku: 1 }, maxTimeMS: QUERY_MS }
    ).toArray(),
    readCollection(db, "giniproductupdateaudits").find(
      { partner: "gini", kind: "image_replacement", requestSent: true, status: { $in: [...OPEN_IMAGE_STATUSES] } },
      { projection: { skuKey: 1, sku: 1, status: 1 }, maxTimeMS: QUERY_MS }
    ).toArray(),
    matchedSends.length
      ? loadConfirmed(readCollection(db, "ginisyncproductresults"), readCollection(db, "giniproductupdateaudits"), matchedSends)
      : Promise.resolve(() => null),
    readChangedPreview(db),
  ]);
  const protectedSkuKeys = new Set();
  for (const row of protectedRows) {
    const key = giniSkuKey(row.skuKey || row.parentSku);
    if (key) protectedSkuKeys.add(key);
  }
  const pendingImageSkuKeys = new Set(imageRows.map((row) => giniSkuKey(row.skuKey || row.sku)).filter(Boolean));
  const report = buildCandidateReport({
    job,
    laneItems,
    sends,
    ownersBySku,
    protectedSkuKeys,
    pendingImageSkuKeys,
    confirmedFor,
    laneDiagnostics: diagnostics,
    changedPreview,
  });
  report.candidates = await attachPreviewVerification(db, changedPreview, report.candidates);
  report.changedPreview = {
    present: changedPreview.present,
    fresh: changedPreview.fresh,
    status: changedPreview.status,
    expiresAt: changedPreview.expiresAt,
  };
  if (diagnostics.missingGroupExcluded) {
    report.lane.warning = "UPDATE simple rows without a stored group were not treated as regular.";
  }
  return report;
}

function writeGateSnapshot(env) {
  const gates = {};
  for (const name of WRITE_GATES) gates[name] = env[name] === "true";
  return { anyEnabled: WRITE_GATES.some((name) => gates[name]), gates };
}

async function main() {
  const parsed = parseCandidateAuditArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log("Read-only. Pass --confirm-production --job-id 6b0d5e0c6e37eb3e8e495b58 from the production server directory.");
    return;
  }
  if (parsed.error) {
    process.stdout.write(`${JSON.stringify({ ok: false, readOnly: true, writesIssued: 0, giniApiCalls: 0, reason: parsed.error }, null, 2)}\n`);
    process.exitCode = parsed.error === "execute_refused" ? 4 : 2;
    return;
  }
  if (!parsed.confirmProduction) {
    console.error("Refusing to connect. Re-run with --confirm-production from the production server directory.");
    process.exitCode = 4;
    return;
  }
  const root = serverRoot();
  const envBefore = Boolean(process.env.MONGO_URL || process.env.MONGODB_URI);
  if (root) dotenv.config({ path: path.join(root, ".env") });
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
    const report = await auditCandidateJob(mongoose.connection.db, parsed.jobId);
    const output = {
      ...report,
      connectionSource: envBefore ? "process environment" : "server .env file",
      database: { protocol: target.protocol, host: target.host, name: target.database, loopback: target.loopback },
      writeGates: writeGateSnapshot(process.env),
    };
    if (target.loopback) console.error("Database host is loopback. Keep this result only when this shell is the production server.");
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (report.ok === false) process.exitCode = 2;
  } catch (err) {
    console.error(`Database read failed: ${sanitizeText(err?.message || err)}`);
    process.exitCode = 3;
  } finally {
    if (mongoose.connection.readyState) await mongoose.disconnect().catch(() => {});
  }
}

if (scriptIsMain()) {
  main().catch((err) => {
    console.error(`Database read failed: ${sanitizeText(err?.message || err)}`);
    if (!process.exitCode) process.exitCode = 3;
  });
}
