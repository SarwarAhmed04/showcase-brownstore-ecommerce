/**
 * Read-only selection of up to three in-stock GINI price-only candidates.
 * A result does not authorize an update, a preview, or a GINI request.
 */
import { CANDIDATE_LIVE_TARGETS, candidateWriteGatesOff } from "./giniCandidateLiveIdentity.js";
import { classifyAlternativePriceCandidate } from "./giniAlternativePricePilot.js";
import { passesLocalSampleGates } from "./giniChangedUpdateLiveSample.js";
import { normalizedOwnershipDecision } from "./giniChangedUpdateOwnershipVerification.js";
import {
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_COMPLETED_PILOT_UPDATES,
  GINI_HISTORICAL_PILOT_UPDATE,
  giniPilotReplayRefusal,
} from "./giniProductUpdateContract.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const SMALL_BATCH_LIMIT = 3;
export const SMALL_BATCH_READ_LIMIT = 200;

const CREATE_CLASSIFICATIONS = new Set(["CREATED", "ALREADY_EXISTS"]);
const CONFIRMED_AUDIT_STATUSES = new Set(["updated", "reconciled_applied"]);

export const SMALL_BATCH_CANDIDATE_KEYS = Object.freeze([
  "sku",
  "productId",
  "giniProductId",
  "confirmedPrice",
  "plannedPrice",
  "quantity",
  "categoryId",
  "subcategoryId",
  "confirmFullHash",
  "updateAuthorization",
]);

export const SMALL_BATCH_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "giniProductRequests",
  "updateAuthorization",
  "liveVerification",
  "writeGatesOff",
  "selectedCount",
  "candidates",
  "reason",
]);

function gcp511Target() {
  return CANDIDATE_LIVE_TARGETS.find((item) => item.sku === "GCP511") || null;
}

export function smallBatchExclusionsReady() {
  const gcp = gcp511Target();
  return Boolean(gcp)
    && gcp.productId === "6aae476f023c0be610d483b8"
    && gcp.giniProductId === "576254"
    && GINI_COMPLETED_PILOT_UPDATES.some((item) => item.sku === "NJ---138" && item.productId === "6ac1f5e7d59261fbdd381673" && item.giniProductId === "577951")
    && GINI_COMPLETED_PILOT_UPDATES.some((item) => item.sku === "TSF01PBEU" && item.productId === "6ad7963ddd26f959d462f8bd" && item.giniProductId === "599058")
    && GINI_HISTORICAL_PILOT_UPDATE.sku === "1035-BLUE"
    && GINI_HISTORICAL_PILOT_UPDATE.productId === "6adcf9b39dedbaa3dd56914a"
    && GINI_HISTORICAL_PILOT_UPDATE.giniProductId === "602394"
    && GINI_BLOCKED_PILOT_UPDATE.sku === "WK101AI---WK1100GR"
    && GINI_BLOCKED_PILOT_UPDATE.productId === "6aae476f023c0be610d48027"
    && GINI_BLOCKED_PILOT_UPDATE.giniProductId === "575912";
}

function exclusionRecords() {
  return [
    ...GINI_COMPLETED_PILOT_UPDATES,
    GINI_HISTORICAL_PILOT_UPDATE,
    GINI_BLOCKED_PILOT_UPDATE,
    gcp511Target(),
  ].filter(Boolean);
}

export function smallBatchIdentityExcluded(row = {}) {
  const sku = giniSkuKey(row.sku || row.skuKey);
  const productId = String(row.productId || "");
  const giniProductId = String(row.giniProductId || "");
  if (giniPilotReplayRefusal({ sku: row.sku || row.skuKey, productId, giniProductId })) return true;
  return exclusionRecords().some((item) => {
    const skuMatch = Boolean(sku) && sku === giniSkuKey(item.sku);
    const productMatch = Boolean(productId) && productId === String(item.productId || "");
    const giniMatch = Boolean(giniProductId) && giniProductId === String(item.giniProductId || "");
    return skuMatch || productMatch || giniMatch;
  });
}

function fieldUpdates(audit) {
  const updates = {};
  for (const change of audit?.changes || []) {
    if (change?.field === "price") updates.price = change.new;
    if (change?.field === "quantity") updates.quantity = change.new;
  }
  const body = audit?.body && typeof audit.body === "object" && !Array.isArray(audit.body) ? audit.body : {};
  if (updates.price === undefined && body.price !== undefined) updates.price = body.price;
  if (updates.quantity === undefined && body.quantity !== undefined) updates.quantity = body.quantity;
  return updates;
}

function relatedTo(row, skuKey, giniProductId) {
  return String(row?.giniProductId || "") === giniProductId
    && giniSkuKey(row?.skuKey || row?.sku) === skuKey;
}

/** Blank createPayloadHash keeps the single create row as the origin. */
export function assessSmallBatchChain(send, creates, audits, row = {}) {
  const skuKey = giniSkuKey(row.skuKey || row.sku || send?.skuKey || send?.sku);
  const giniProductId = String(row.giniProductId || send?.giniProductId || "");
  const confirmedPrice = Number(row.confirmedPrice);
  const confirmedQuantity = Number(row.confirmedQuantity);
  if (!skuKey || !giniProductId || !Number.isInteger(confirmedPrice) || !Number.isInteger(confirmedQuantity)) {
    return "confirmation_unverified";
  }
  const relatedCreates = (creates || []).filter((item) => (
    CREATE_CLASSIFICATIONS.has(item?.classification) && relatedTo(item, skuKey, giniProductId)
  ));
  if (relatedCreates.length !== 1) return "confirmation_inconsistent";
  const create = relatedCreates[0];
  const createHash = String(create.payloadHash || "");
  const sendHash = String(send?.payloadHash || "");
  const originHash = String(send?.createPayloadHash || "");
  if (!createHash || !sendHash) return "confirmation_unverified";
  if (Number(create.giniPrice) !== confirmedPrice || Number(create.quantity) !== confirmedQuantity) return "confirmation_unverified";
  if (originHash && originHash !== createHash) return "audit_chain_broken";
  const confirmed = (audits || []).filter((audit) => (
    audit?.requestSent === true
    && audit.kind !== "image_replacement"
    && audit.method !== "POST"
    && CONFIRMED_AUDIT_STATUSES.has(String(audit.status || ""))
    && relatedTo(audit, skuKey, giniProductId)
  )).sort((left, right) => new Date(left.createdAt || 0).getTime() - new Date(right.createdAt || 0).getTime());
  let hash = createHash;
  for (const audit of confirmed) {
    if (String(audit.previousPayloadHash || "") !== hash) return "audit_chain_broken";
    const updates = fieldUpdates(audit);
    if (updates.price !== undefined && Number(updates.price) !== confirmedPrice) return "audit_chain_broken";
    if (updates.quantity !== undefined && Number(updates.quantity) !== confirmedQuantity) return "audit_chain_broken";
    if (audit.confirmsPayloadHash === false) {
      if (audit.nextPayloadHash) return "audit_chain_broken";
      continue;
    }
    if (!audit.nextPayloadHash) return "audit_chain_broken";
    hash = String(audit.nextPayloadHash);
  }
  if (hash !== sendHash) return "audit_chain_broken";
  return "";
}

export function classifySmallBatchCandidate(input = {}) {
  const row = classifyAlternativePriceCandidate(input);
  return {
    ...row,
    chainOk: assessSmallBatchChain(input.send, input.creates, input.audits, row) === "",
    openWork: null,
  };
}

export function smallBatchClosedReport(reason, writeGatesOff = false) {
  return {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: 0,
    updateAuthorization: false,
    liveVerification: "pending",
    writeGatesOff: writeGatesOff === true,
    selectedCount: 0,
    candidates: [],
    reason,
  };
}

function publicCandidate(row) {
  return {
    sku: String(row.sku || ""),
    productId: String(row.productId),
    giniProductId: String(row.giniProductId),
    confirmedPrice: row.confirmedPrice,
    plannedPrice: row.currentPrice,
    quantity: row.currentQuantity,
    categoryId: String(row.categoryId),
    subcategoryId: String(row.subcategoryId),
    confirmFullHash: true,
    updateAuthorization: false,
  };
}

function inStockPriceOnly(row) {
  const confirmedPrice = Number(row?.confirmedPrice);
  const currentPrice = Number(row?.currentPrice);
  const confirmedQuantity = Number(row?.confirmedQuantity);
  const currentQuantity = Number(row?.currentQuantity);
  return row?.candidate === "local_price"
    && row.confirmFullHash === true
    && row.restoredHashMatchesSavedPayloadHash === true
    && row.chainOk === true
    && row.openWork === 0
    && row.oneColor === true
    && row.multiColor !== true
    && row.locallyBlocked !== true
    && String(row.categoryId || "") !== ""
    && String(row.subcategoryId || "") !== ""
    && Number.isInteger(confirmedPrice)
    && confirmedPrice >= 1
    && Number.isInteger(currentPrice)
    && currentPrice >= 1
    && currentPrice !== confirmedPrice
    && Number.isInteger(confirmedQuantity)
    && Number.isInteger(currentQuantity)
    && confirmedQuantity > 0
    && currentQuantity === confirmedQuantity;
}

function accepts(row, owners, parentOwner, unreadable) {
  if (!inStockPriceOnly(row) || smallBatchIdentityExcluded(row)) return false;
  if (normalizedOwnershipDecision(row, owners, parentOwner, { unreadable }) !== "unique") return false;
  return passesLocalSampleGates(row, owners, parentOwner, unreadable);
}

function uniquePassing(rows) {
  const groups = [
    ["productId", (row) => String(row.productId || "")],
    ["skuKey", (row) => String(row.skuKey || "")],
    ["giniProductId", (row) => String(row.giniProductId || "")],
  ];
  let kept = rows.filter((row) => String(row?.productId || "") && String(row?.skuKey || "") && String(row?.giniProductId || ""));
  for (const [, valueOf] of groups) {
    const counts = new Map();
    for (const row of kept) {
      const value = valueOf(row);
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    kept = kept.filter((row) => counts.get(valueOf(row)) === 1);
  }
  return kept;
}

/**
 * Lowest product ids among distinct in-stock price-only rows.
 * An unfinished owner scan or a truncated read throws. No partial list is returned.
 */
export function selectSmallBatchPhase1(candidates, {
  ownersBySku = new Map(),
  parents = new Map(),
  unreadable = new Set(),
  ownerScanComplete = false,
  readsComplete = false,
  writeGatesOff = false,
  limit = SMALL_BATCH_LIMIT,
} = {}) {
  if (!smallBatchExclusionsReady()) {
    const error = new Error("exclusion_registry_incomplete");
    error.code = "exclusion_registry_incomplete";
    throw error;
  }
  if (writeGatesOff !== true || candidateWriteGatesOff() !== true) return smallBatchClosedReport("write_gates_enabled", false);
  if (ownerScanComplete !== true) {
    const error = new Error("owner_scan_incomplete");
    error.code = "owner_scan_incomplete";
    throw error;
  }
  if (readsComplete !== true) {
    const error = new Error("read_incomplete");
    error.code = "read_incomplete";
    throw error;
  }
  const cap = Number.isInteger(limit) && limit > 0 && limit <= SMALL_BATCH_LIMIT ? limit : SMALL_BATCH_LIMIT;
  const passing = [];
  for (const row of Array.isArray(candidates) ? candidates : []) {
    const owners = ownersBySku.get(row?.skuKey) || [];
    const parentOwner = parents.get(row?.skuKey) || null;
    if (!accepts(row, owners, parentOwner, unreadable.has(row?.skuKey))) continue;
    passing.push(row);
  }
  const distinct = uniquePassing(passing).sort((left, right) => (
    String(left.productId).localeCompare(String(right.productId))
    || String(left.skuKey).localeCompare(String(right.skuKey))
  ));
  const chosen = distinct.slice(0, cap).map(publicCandidate);
  return {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: 0,
    updateAuthorization: false,
    liveVerification: "pending",
    writeGatesOff: true,
    selectedCount: chosen.length,
    candidates: chosen,
    reason: "",
  };
}
