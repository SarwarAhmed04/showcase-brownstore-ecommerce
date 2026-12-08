/**
 * Read-only selection of one alternative GINI price-only pilot.
 * The restored payload must reproduce the saved hash through explainGiniPriceQuantityChange.
 * Nothing here authorizes an update or changes the active allowlist.
 */
import { explainGiniPriceQuantityChange, GINI_COMPLETED_PILOT_UPDATE, GINI_PILOT_ALLOWLIST, GINI_PILOT_UPDATE } from "./giniProductUpdateContract.js";
import { classifySampleCandidate, passesLocalSampleGates } from "./giniChangedUpdateLiveSample.js";
import { normalizedOwnershipDecision } from "./giniChangedUpdateOwnershipVerification.js";
import {
  buildLocalPreflightPlan,
  indexedOwnership,
  mappingForPreflight,
} from "./giniChangedUpdatePreflight.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import { taxonomyValuesForProduct } from "./platformTaxonomy.js";

/** The blocked price-only pilot. It stays excluded even when every other local check would pass. */
export const EXCLUDED_PRICE_PILOT = Object.freeze({
  sku: "WK101AI---WK1100GR",
  productId: "6aae476f023c0be610d48027",
});

export const ALTERNATIVE_PRICE_PILOT_REPORT_KEYS = Object.freeze([
  "found",
  "productId",
  "sku",
  "giniProductId",
  "confirmedPrice",
  "currentPrice",
  "confirmedQuantity",
  "currentQuantity",
  "restoredHashMatchesSavedPayloadHash",
  "confirmFullHash",
  "updateAuthorization",
  "readOnly",
  "writesIssued",
  "giniRequests",
]);

const SLIM_KEYS = Object.freeze([
  "candidate",
  "productId",
  "sku",
  "skuKey",
  "giniProductId",
  "categoryId",
  "subcategoryId",
  "confirmedPrice",
  "confirmedQuantity",
  "currentPrice",
  "currentQuantity",
  "duplicateOwnership",
  "validConfirmedRecord",
  "missingConfirmedFields",
  "missingPayloadHash",
]);

export function excludedPilotMatchesAllowlist() {
  return EXCLUDED_PRICE_PILOT.sku === "WK101AI---WK1100GR"
    && EXCLUDED_PRICE_PILOT.productId === "6aae476f023c0be610d48027"
    && GINI_PILOT_ALLOWLIST.length === 1
    && GINI_PILOT_UPDATE.sku === "TSF01PBEU"
    && GINI_PILOT_UPDATE.productId === "6ad7963ddd26f959d462f8bd"
    && GINI_PILOT_UPDATE.giniProductId === "599058"
    && GINI_COMPLETED_PILOT_UPDATE.sku === "NJ---138"
    && GINI_COMPLETED_PILOT_UPDATE.productId === "6ac1f5e7d59261fbdd381673"
    && GINI_COMPLETED_PILOT_UPDATE.giniProductId === "577951"
    && GINI_PILOT_UPDATE.sku !== EXCLUDED_PRICE_PILOT.sku
    && GINI_PILOT_UPDATE.productId !== EXCLUDED_PRICE_PILOT.productId
    && GINI_PILOT_UPDATE.sku !== GINI_COMPLETED_PILOT_UPDATE.sku;
}

export function isExcludedPricePilot(row) {
  const productId = String(row?.productId || "");
  const sku = giniSkuKey(row?.sku || row?.skuKey);
  return productId === EXCLUDED_PRICE_PILOT.productId || sku === giniSkuKey(EXCLUDED_PRICE_PILOT.sku);
}

function wholeNumber(value, minimum) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) return null;
  return number;
}

function protectedParent(row) {
  return (row?.blockers || []).includes("variant_parent_protected");
}

function savedConfirmationReady(row) {
  return row?.validConfirmedRecord === true
    && row?.missingConfirmedFields !== true
    && row?.missingPayloadHash !== true
    && String(row?.giniProductId || "").trim() !== "";
}

/**
 * Structural price-only shape available before the owner stream.
 * Ownership stays unresolved until that stream finishes.
 */
export function readyForRestoredHash(row) {
  if (row?.candidate !== "local_price" || row?.oneColor !== true || row?.multiColor === true) return false;
  if (row?.locallyBlocked === true || protectedParent(row) || !savedConfirmationReady(row)) return false;
  if (!row.productId || !row.skuKey || !row.categoryId || !row.subcategoryId) return false;
  const confirmedPrice = wholeNumber(row.confirmedPrice, 1);
  const confirmedQuantity = wholeNumber(row.confirmedQuantity, 0);
  const currentPrice = wholeNumber(row.currentPrice, 1);
  const currentQuantity = wholeNumber(row.currentQuantity, 0);
  if (confirmedPrice == null || confirmedQuantity == null || currentPrice == null || currentQuantity == null) return false;
  return currentPrice !== confirmedPrice && currentQuantity === confirmedQuantity;
}

/** Production preflight plan for one already loaded product. Category ids come from the saved mapping. */
export function alternativePricePlan(input = {}) {
  const saved = taxonomyValuesForProduct(input.product, input.eligibility);
  const mapping = mappingForPreflight(saved);
  const ownership = indexedOwnership(input.product, input.send, input.ownerRows);
  return buildLocalPreflightPlan({
    product: input.product,
    rules: input.rules,
    eligibility: input.eligibility,
    ownerIds: ownership.ownerIds,
    mapping,
    protectedVariantSkuKeys: input.protectedVariantSkuKeys,
  });
}

/**
 * Classify with the sample candidate, then ask explainGiniPriceQuantityChange
 * whether restoring confirmed price and quantity reproduces the saved hash.
 */
export function classifyAlternativePriceCandidate(input = {}) {
  const row = classifySampleCandidate(input);
  const base = {
    ...row,
    confirmFullHash: false,
    restoredHashMatchesSavedPayloadHash: false,
  };
  if (!readyForRestoredHash(row)) return base;
  const plan = alternativePricePlan(input);
  const explained = explainGiniPriceQuantityChange({
    savedHash: input.send?.payloadHash,
    currentPayload: plan?.payloadPreview,
    savedPrice: row.confirmedPrice,
    savedQuantity: row.confirmedQuantity,
  });
  const match = explained.confirmFullHash === true;
  return {
    ...base,
    confirmFullHash: match,
    restoredHashMatchesSavedPayloadHash: match,
  };
}

/** Keep the fields the selector needs. Payloads and hash strings are discarded. */
export function slimAlternativePriceRow(row) {
  if (row?.candidate !== "local_price") return null;
  const slim = {};
  for (const key of SLIM_KEYS) slim[key] = row[key];
  slim.locallyBlocked = row.locallyBlocked === true;
  slim.oneColor = row.oneColor === true;
  slim.multiColor = row.multiColor === true;
  slim.confirmFullHash = row.confirmFullHash === true;
  slim.restoredHashMatchesSavedPayloadHash = row.restoredHashMatchesSavedPayloadHash === true;
  slim.blockers = protectedParent(row) ? ["variant_parent_protected"] : [];
  return slim;
}

function emptyReport() {
  return {
    found: false,
    productId: "",
    sku: "",
    giniProductId: "",
    confirmedPrice: null,
    currentPrice: null,
    confirmedQuantity: null,
    currentQuantity: null,
    restoredHashMatchesSavedPayloadHash: false,
    confirmFullHash: false,
    updateAuthorization: false,
    readOnly: true,
    writesIssued: 0,
    giniRequests: 0,
  };
}

export function alternativePricePilotReport(selection) {
  const report = selection?.found === true
    ? {
      found: true,
      productId: String(selection.productId),
      sku: String(selection.sku || ""),
      giniProductId: String(selection.giniProductId || ""),
      confirmedPrice: selection.confirmedPrice,
      currentPrice: selection.currentPrice,
      confirmedQuantity: selection.confirmedQuantity,
      currentQuantity: selection.currentQuantity,
      restoredHashMatchesSavedPayloadHash: true,
      confirmFullHash: true,
      updateAuthorization: false,
      readOnly: true,
      writesIssued: 0,
      giniRequests: 0,
    }
    : emptyReport();
  const output = {};
  for (const key of ALTERNATIVE_PRICE_PILOT_REPORT_KEYS) output[key] = report[key];
  return output;
}

function acceptsAlternative(row, owners, parentOwner, unreadable) {
  if (!row || row.candidate !== "local_price" || isExcludedPricePilot(row)) return false;
  if (row.confirmFullHash !== true || row.restoredHashMatchesSavedPayloadHash !== true) return false;
  if (protectedParent(row) || !savedConfirmationReady(row)) return false;
  if (normalizedOwnershipDecision(row, owners, parentOwner, { unreadable }) !== "unique") return false;
  return passesLocalSampleGates(row, owners, parentOwner, unreadable);
}

/**
 * Lowest product id among price-only rows that pass every local check and the restored hash.
 * An unfinished owner stream throws. No other candidate is substituted.
 */
export function selectAlternativePricePilot(candidates, {
  ownersBySku = new Map(),
  parents = new Map(),
  unreadable = new Set(),
  ownerScanComplete = false,
} = {}) {
  if (ownerScanComplete !== true) {
    const error = new Error("owner_scan_incomplete");
    error.code = "owner_scan_incomplete";
    throw error;
  }
  const rows = Array.isArray(candidates) ? candidates : [];
  const copies = new Map();
  for (const row of rows) {
    const id = String(row?.productId || "");
    if (!id) continue;
    copies.set(id, (copies.get(id) || 0) + 1);
  }
  const passing = [];
  for (const row of rows) {
    const id = String(row?.productId || "");
    if (!id || copies.get(id) !== 1) continue;
    const owners = ownersBySku.get(row.skuKey) || [];
    const parentOwner = parents.get(row.skuKey) || null;
    if (!acceptsAlternative(row, owners, parentOwner, unreadable.has(row.skuKey))) continue;
    passing.push(row);
  }
  passing.sort((left, right) => (
    String(left.productId).localeCompare(String(right.productId))
    || String(left.skuKey).localeCompare(String(right.skuKey))
  ));
  const chosen = passing[0] || null;
  if (!chosen) return alternativePricePilotReport({ found: false });
  return alternativePricePilotReport({ found: true, ...chosen });
}
