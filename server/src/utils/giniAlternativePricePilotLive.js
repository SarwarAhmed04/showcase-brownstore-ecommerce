/**
 * Read-only live check for the one selected GINI price-only alternative.
 * Local ownership, blockers, price-only classification, and confirmFullHash
 * are required before the single product GET. This does not authorize an update.
 */
import { giniMappingStatus } from "./giniCategoryTree.js";
import { EXCLUDED_PRICE_PILOT, isExcludedPricePilot } from "./giniAlternativePricePilot.js";
import { compareSampleLive, passesLocalSampleGates } from "./giniChangedUpdateLiveSample.js";
import { normalizedOwnershipDecision } from "./giniChangedUpdateOwnershipVerification.js";
import { GINI_COMPLETED_PILOT_UPDATE } from "./giniProductUpdateContract.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const ALTERNATIVE_LIVE_TARGET = Object.freeze({
  sku: "NJ---138",
  productId: "6ac1f5e7d59261fbdd381673",
  giniProductId: "577951",
  confirmedPrice: 9500,
  currentPrice: 10000,
  confirmedQuantity: 10,
  currentQuantity: 10,
});

export const ALTERNATIVE_LIVE_REPORT_KEYS = Object.freeze([
  "matched",
  "localRevalidated",
  "readOnly",
  "updateAuthorization",
  "writesIssued",
  "giniProductRequests",
  "reason",
  "productId",
  "sku",
  "giniProductId",
  "confirmedPrice",
  "currentPrice",
  "livePrice",
  "confirmedQuantity",
  "currentQuantity",
  "liveQuantity",
  "liveGiniProductId",
  "liveSku",
  "savedCategoryId",
  "savedSubcategoryId",
  "liveCategoryId",
  "liveSubcategoryId",
  "mappingStatus",
  "identityMatched",
  "categoryMatched",
  "priceMatched",
  "quantityMatched",
  "mismatches",
]);

export function alternativeLiveTargetAllowed() {
  const target = ALTERNATIVE_LIVE_TARGET;
  return target.sku === "NJ---138"
    && target.productId === "6ac1f5e7d59261fbdd381673"
    && target.giniProductId === "577951"
    && target.confirmedPrice === 9500
    && target.currentPrice === 10000
    && target.confirmedQuantity === 10
    && target.currentQuantity === 10
    && giniSkuKey(target.sku) === "nj---138"
    && target.sku === GINI_COMPLETED_PILOT_UPDATE.sku
    && target.productId === GINI_COMPLETED_PILOT_UPDATE.productId
    && target.giniProductId === GINI_COMPLETED_PILOT_UPDATE.giniProductId
    && target.confirmedPrice === GINI_COMPLETED_PILOT_UPDATE.confirmedPrice
    && target.currentPrice === GINI_COMPLETED_PILOT_UPDATE.plannedPrice
    && target.confirmedQuantity === GINI_COMPLETED_PILOT_UPDATE.quantity
    && target.currentQuantity === GINI_COMPLETED_PILOT_UPDATE.quantity
    && target.sku !== EXCLUDED_PRICE_PILOT.sku
    && target.productId !== EXCLUDED_PRICE_PILOT.productId;
}

function emptyLiveReport(extra = {}) {
  return {
    matched: false,
    localRevalidated: false,
    readOnly: true,
    updateAuthorization: false,
    writesIssued: 0,
    giniProductRequests: 0,
    reason: "",
    productId: ALTERNATIVE_LIVE_TARGET.productId,
    sku: ALTERNATIVE_LIVE_TARGET.sku,
    giniProductId: ALTERNATIVE_LIVE_TARGET.giniProductId,
    confirmedPrice: null,
    currentPrice: null,
    livePrice: null,
    confirmedQuantity: null,
    currentQuantity: null,
    liveQuantity: null,
    liveGiniProductId: "",
    liveSku: "",
    savedCategoryId: "",
    savedSubcategoryId: "",
    liveCategoryId: "",
    liveSubcategoryId: "",
    mappingStatus: "",
    identityMatched: false,
    categoryMatched: false,
    priceMatched: false,
    quantityMatched: false,
    mismatches: [],
    ...extra,
    updateAuthorization: false,
    readOnly: true,
    writesIssued: 0,
  };
}

export function alternativeLiveReport(partial = {}) {
  const report = emptyLiveReport(partial);
  report.mismatches = Array.isArray(report.mismatches) ? [...report.mismatches] : [];
  const output = {};
  for (const key of ALTERNATIVE_LIVE_REPORT_KEYS) output[key] = report[key];
  return output;
}

export function resolveAlternativeLiveSend(sends) {
  const target = ALTERNATIVE_LIVE_TARGET;
  const rows = Array.isArray(sends) ? sends : [];
  const matches = rows.filter((send) => (
    String(send?.productId || "") === target.productId
    || giniSkuKey(send?.sku || send?.skuKey) === giniSkuKey(target.sku)
    || String(send?.giniProductId || "") === target.giniProductId
  ));
  if (matches.length !== 1) return { send: null, reason: "confirmation_inconsistent" };
  const send = matches[0];
  const identity = String(send?.productId || "") === target.productId
    && giniSkuKey(send?.sku || send?.skuKey) === giniSkuKey(target.sku)
    && String(send?.giniProductId || "") === target.giniProductId
    && Boolean(String(send?.payloadHash || ""));
  if (!identity) return { send: null, reason: "confirmation_inconsistent" };
  return { send, reason: "" };
}

function sameIdentity(row) {
  const target = ALTERNATIVE_LIVE_TARGET;
  return String(row?.productId || "") === target.productId
    && giniSkuKey(row?.sku || row?.skuKey) === giniSkuKey(target.sku)
    && String(row?.giniProductId || "").trim() === target.giniProductId;
}

function sameSelection(row) {
  const target = ALTERNATIVE_LIVE_TARGET;
  return row?.confirmedPrice === target.confirmedPrice
    && row?.currentPrice === target.currentPrice
    && row?.confirmedQuantity === target.confirmedQuantity
    && row?.currentQuantity === target.currentQuantity;
}

function savedConfirmationReady(row) {
  return row?.validConfirmedRecord === true
    && row?.missingConfirmedFields !== true
    && row?.missingPayloadHash !== true
    && String(row?.categoryId || "").trim() !== ""
    && String(row?.subcategoryId || "").trim() !== "";
}

function localSnapshot(row) {
  return {
    confirmedPrice: row?.confirmedPrice ?? null,
    currentPrice: row?.currentPrice ?? null,
    confirmedQuantity: row?.confirmedQuantity ?? null,
    currentQuantity: row?.currentQuantity ?? null,
    savedCategoryId: String(row?.categoryId || ""),
    savedSubcategoryId: String(row?.subcategoryId || ""),
  };
}

/**
 * Local gates for the locked product. A failure reason means no GINI product GET.
 * An unfinished owner stream fails closed.
 */
export function assessAlternativeLiveLocal(row, {
  owners = [],
  parentOwner = null,
  unreadable = false,
  ownerScanComplete = false,
} = {}) {
  const snapshot = row ? localSnapshot(row) : {};
  const refuse = (reason) => ({ ok: false, report: alternativeLiveReport({ ...snapshot, reason, localRevalidated: false }) });
  if (ownerScanComplete !== true) return refuse("owner_scan_incomplete");
  if (!row) return refuse("product_missing");
  if (isExcludedPricePilot(row)) return refuse("blocked_pilot");
  if (!sameIdentity(row)) return refuse("identity_mismatch");
  if (row.candidate !== "local_price") return refuse("not_price_only");
  if ((row.blockers || []).includes("variant_parent_protected")) return refuse("protected_variant_parent");
  if (row.locallyBlocked === true) return refuse("locally_blocked");
  if (row.multiColor === true || row.oneColor !== true) return refuse("multi_color");
  if (row.confirmFullHash !== true || row.restoredHashMatchesSavedPayloadHash !== true) return refuse("full_hash_unconfirmed");
  if (!sameSelection(row)) return refuse("selection_mismatch");
  if (!savedConfirmationReady(row)) return refuse("confirmation_inconsistent");
  const decision = normalizedOwnershipDecision(row, owners, parentOwner, { unreadable: unreadable === true });
  if (decision === "duplicate") return refuse("duplicate_ownership");
  if (decision !== "unique") return refuse("unresolved_ownership");
  if (!passesLocalSampleGates(row, owners, parentOwner, unreadable === true)) return refuse("local_gates_failed");
  return {
    ok: true,
    report: alternativeLiveReport({
      ...snapshot,
      localRevalidated: true,
    }),
  };
}

function sampleFrom(row) {
  return {
    candidate: "local_price",
    productId: ALTERNATIVE_LIVE_TARGET.productId,
    normalizedSku: giniSkuKey(ALTERNATIVE_LIVE_TARGET.sku),
    giniProductId: ALTERNATIVE_LIVE_TARGET.giniProductId,
    confirmedPrice: row.confirmedPrice,
    currentPrice: row.currentPrice,
    confirmedQuantity: row.confirmedQuantity,
    currentQuantity: row.currentQuantity,
    categoryId: String(row.categoryId),
    subcategoryId: String(row.subcategoryId),
  };
}

function liveFailure(state) {
  if (state === "missing") return "product_missing";
  if (state === "auth") return "live_auth";
  if (state === "rate_limited") return "live_rate_limited";
  if (state === "server_error") return "live_server_error";
  if (state === "uncertain") return "live_uncertain";
  return "live_error";
}

function reportFromLive(row, live, mappingStatus) {
  const compared = compareSampleLive(sampleFrom(row), live);
  const mismatches = [];
  const found = live?.state === "found";
  const livePrice = found ? compared.price?.live ?? null : null;
  const liveQuantity = found ? compared.quantity?.live ?? null : null;
  if (!found) mismatches.push(liveFailure(live?.state));
  if (found && !compared.identityMatched) {
    if (String(live?.giniProductId || "") !== ALTERNATIVE_LIVE_TARGET.giniProductId) mismatches.push("giniProductId");
    if (giniSkuKey(live?.sku) !== giniSkuKey(ALTERNATIVE_LIVE_TARGET.sku)) mismatches.push("sku");
  }
  if (found && !compared.categoryMatched) {
    if (String(live?.categoryId || "") !== String(row.categoryId)) mismatches.push("category");
    if (String(live?.subcategoryId || "") !== String(row.subcategoryId)) mismatches.push("subcategory");
  }
  if (found && livePrice !== ALTERNATIVE_LIVE_TARGET.confirmedPrice) mismatches.push("price");
  if (found && liveQuantity !== ALTERNATIVE_LIVE_TARGET.confirmedQuantity) mismatches.push("quantity");
  const matched = found
    && compared.outcome === "at_confirmed"
    && compared.identityMatched === true
    && compared.categoryMatched === true
    && mappingStatus === "configured"
    && mismatches.length === 0;
  return alternativeLiveReport({
    ...localSnapshot(row),
    matched,
    localRevalidated: true,
    giniProductRequests: 1,
    reason: matched ? "" : (found ? "live_mismatch" : liveFailure(live?.state)),
    livePrice,
    liveQuantity,
    liveGiniProductId: String(live?.giniProductId || ""),
    liveSku: giniSkuKey(live?.sku),
    savedCategoryId: String(row.categoryId || ""),
    savedSubcategoryId: String(row.subcategoryId || ""),
    liveCategoryId: String(live?.categoryId || ""),
    liveSubcategoryId: String(live?.subcategoryId || ""),
    mappingStatus,
    identityMatched: compared.identityMatched === true,
    categoryMatched: compared.categoryMatched === true,
    priceMatched: livePrice === ALTERNATIVE_LIVE_TARGET.confirmedPrice,
    quantityMatched: liveQuantity === ALTERNATIVE_LIVE_TARGET.confirmedQuantity,
    mismatches,
  });
}

/**
 * One product read, and only after the local gates and the saved mapping both pass.
 * The caller must supply a perform wrapper that rejects a second call and every non-GET.
 */
export async function verifyAlternativeLiveProduct({
  row,
  owners = [],
  parentOwner = null,
  unreadable = false,
  ownerScanComplete = false,
  categories = null,
  readProduct,
} = {}) {
  const local = assessAlternativeLiveLocal(row, { owners, parentOwner, unreadable, ownerScanComplete });
  if (!local.ok) return local.report;
  if (!Array.isArray(categories)) {
    return alternativeLiveReport({
      ...local.report,
      localRevalidated: true,
      reason: "category_tree_unavailable",
      giniProductRequests: 0,
    });
  }
  const mappingStatus = giniMappingStatus(
    { categoryId: row.categoryId, subcategoryId: row.subcategoryId },
    categories,
  );
  if (mappingStatus !== "configured") {
    return alternativeLiveReport({
      ...local.report,
      localRevalidated: true,
      mappingStatus,
      savedCategoryId: String(row.categoryId || ""),
      savedSubcategoryId: String(row.subcategoryId || ""),
      reason: "mapping_blocked",
      giniProductRequests: 0,
    });
  }
  if (typeof readProduct !== "function") {
    return alternativeLiveReport({
      ...local.report,
      localRevalidated: true,
      mappingStatus,
      reason: "live_reader_missing",
      giniProductRequests: 0,
    });
  }
  const live = await readProduct(ALTERNATIVE_LIVE_TARGET.sku);
  return reportFromLive(row, live, mappingStatus);
}
