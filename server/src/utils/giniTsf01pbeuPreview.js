/**
 * Read-only price preview for TSF01PBEU.
 * Local proof comes first. Then one product GET and, only if that product matches,
 * one category-tree GET. Nothing is stored and nothing is authorized.
 * The active allowlist is TSF01PBEU. This preview still does not authorize a send.
 */
import { giniMappingStatus, giniCategoryNextQuery, normalizeGiniCategories } from "./giniCategoryTree.js";
import {
  TSF01_LIVE_TARGET,
  assessTsf01LiveLocal,
  tsf01TargetAllowed,
} from "./giniTsf01pbeuLive.js";
import { GINI_CATEGORIES_PATH } from "./giniSigner.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import {
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
} from "./giniProductUpdateContract.js";

export const TSF01_PREVIEW_TARGET = Object.freeze({
  sku: "TSF01PBEU",
  productId: "6ad7963ddd26f959d462f8bd",
  giniProductId: "599058",
  confirmedPrice: 303250,
  plannedPrice: 381000,
  quantity: 10,
  categoryId: "9",
  subcategoryId: "21",
});

const REFUSED = Object.freeze([
  Object.freeze({ sku: "NJ---138", productId: "6ac1f5e7d59261fbdd381673", giniProductId: "577951" }),
  Object.freeze({ sku: "GCP511", productId: "6aae476f023c0be610d483b8", giniProductId: "576254" }),
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_BLOCKED_PILOT_UPDATE,
]);

export const TSF01_PREVIEW_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "giniProductRequests",
  "giniCategoryRequests",
  "previewCreated",
  "sendAuthorized",
  "updateAuthorization",
  "sku",
  "productId",
  "giniProductId",
  "confirmedPrice",
  "plannedPrice",
  "livePrice",
  "quantity",
  "liveQuantity",
  "savedCategoryId",
  "savedSubcategoryId",
  "liveCategoryId",
  "liveSubcategoryId",
  "confirmFullHash",
  "historicalChainVerified",
  "identityMatched",
  "categoryMatched",
  "priceMatched",
  "quantityMatched",
  "priceOnly",
  "previewPassed",
  "reason",
  "reasonCodes",
]);

export function tsf01PreviewTargetAllowed() {
  const target = TSF01_PREVIEW_TARGET;
  const pilot = GINI_PILOT_UPDATE;
  return tsf01TargetAllowed()
    && target.sku === TSF01_LIVE_TARGET.sku
    && target.productId === TSF01_LIVE_TARGET.productId
    && target.giniProductId === TSF01_LIVE_TARGET.giniProductId
    && target.confirmedPrice === TSF01_LIVE_TARGET.confirmedPrice
    && target.plannedPrice === TSF01_LIVE_TARGET.plannedPrice
    && target.quantity === TSF01_LIVE_TARGET.quantity
    && target.categoryId === "9"
    && target.subcategoryId === "21"
    && GINI_PILOT_ALLOWLIST.length === 1
    && pilot.sku === target.sku
    && pilot.productId === target.productId
    && pilot.giniProductId === target.giniProductId
    && pilot.body === '{"price":381000}'
    && REFUSED.every((item) => (
      item.sku !== target.sku
      && String(item.productId) !== target.productId
      && String(item.giniProductId) !== target.giniProductId
    ));
}

export function parseTsf01PreviewArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  const target = TSF01_PREVIEW_TARGET;
  const refusedSkus = new Set(REFUSED.map((item) => item.sku));
  const refusedProducts = new Set(REFUSED.map((item) => String(item.productId)));
  const refusedGiniIds = new Set(REFUSED.map((item) => String(item.giniProductId)));
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = result.error || "execute_refused";
    else if (arg.startsWith("--sku=")) {
      const sku = arg.slice("--sku=".length).trim();
      if (sku !== target.sku || refusedSkus.has(sku)) result.error = result.error || "sku_not_allowed";
    } else if (arg.startsWith("--product-id=")) {
      const productId = arg.slice("--product-id=".length).trim();
      if (productId !== target.productId || refusedProducts.has(productId)) result.error = result.error || "product_not_allowed";
    } else if (arg.startsWith("--gini-product-id=")) {
      const giniProductId = arg.slice("--gini-product-id=".length).trim();
      if (giniProductId !== target.giniProductId || refusedGiniIds.has(giniProductId)) result.error = result.error || "gini_product_not_allowed";
    } else result.error = result.error || "unknown_argument";
  }
  return result;
}

export function tsf01PreviewReport(partial = {}) {
  const reason = String(partial.reason || "");
  const report = {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: Number(partial.giniProductRequests) > 0 ? Number(partial.giniProductRequests) : 0,
    giniCategoryRequests: Number(partial.giniCategoryRequests) > 0 ? Number(partial.giniCategoryRequests) : 0,
    previewCreated: false,
    sendAuthorized: false,
    updateAuthorization: false,
    sku: TSF01_PREVIEW_TARGET.sku,
    productId: TSF01_PREVIEW_TARGET.productId,
    giniProductId: TSF01_PREVIEW_TARGET.giniProductId,
    confirmedPrice: TSF01_PREVIEW_TARGET.confirmedPrice,
    plannedPrice: TSF01_PREVIEW_TARGET.plannedPrice,
    livePrice: Number.isInteger(partial.livePrice) ? partial.livePrice : null,
    quantity: TSF01_PREVIEW_TARGET.quantity,
    liveQuantity: Number.isInteger(partial.liveQuantity) ? partial.liveQuantity : null,
    savedCategoryId: String(partial.savedCategoryId || ""),
    savedSubcategoryId: String(partial.savedSubcategoryId || ""),
    liveCategoryId: String(partial.liveCategoryId || ""),
    liveSubcategoryId: String(partial.liveSubcategoryId || ""),
    confirmFullHash: partial.confirmFullHash === true,
    historicalChainVerified: partial.historicalChainVerified === true,
    identityMatched: partial.identityMatched === true,
    categoryMatched: partial.categoryMatched === true,
    priceMatched: partial.priceMatched === true,
    quantityMatched: partial.quantityMatched === true,
    priceOnly: partial.priceOnly === true,
    previewPassed: partial.previewPassed === true,
    reason,
    reasonCodes: reason ? [reason] : [],
  };
  report.readOnly = true;
  report.writesIssued = 0;
  report.previewCreated = false;
  report.sendAuthorized = false;
  report.updateAuthorization = false;
  const output = {};
  for (const key of TSF01_PREVIEW_REPORT_KEYS) output[key] = report[key];
  return output;
}

function failed(reason, extra = {}) {
  return {
    ok: false,
    report: tsf01PreviewReport({ ...extra, reason, previewPassed: false, giniProductRequests: 0, giniCategoryRequests: 0 }),
  };
}

export function assessTsf01PreviewLocal(input = {}) {
  if (!tsf01PreviewTargetAllowed()) return failed("allowlist_mismatch");
  const local = assessTsf01LiveLocal(input);
  if (!local.ok) {
    return failed(local.report?.reason || "local_failed", {
      savedCategoryId: local.report?.savedCategoryId,
      savedSubcategoryId: local.report?.savedSubcategoryId,
      confirmFullHash: local.report?.confirmFullHash === true,
      historicalChainVerified: local.report?.chainAccepted === true,
      priceOnly: local.report?.priceOnly === true,
    });
  }
  const savedCategoryId = String(local.report.savedCategoryId || "");
  const savedSubcategoryId = String(local.report.savedSubcategoryId || "");
  if (savedCategoryId !== TSF01_PREVIEW_TARGET.categoryId || savedSubcategoryId !== TSF01_PREVIEW_TARGET.subcategoryId) {
    return failed("saved_category_mismatch", {
      savedCategoryId,
      savedSubcategoryId,
      confirmFullHash: true,
      historicalChainVerified: true,
      priceOnly: true,
    });
  }
  return {
    ok: true,
    report: tsf01PreviewReport({
      savedCategoryId,
      savedSubcategoryId,
      confirmFullHash: true,
      historicalChainVerified: true,
      priceOnly: true,
      previewPassed: false,
    }),
  };
}

function transportReason(err) {
  const code = String(err?.code || "");
  if (code === "gini_read_limit" || code === "write_method_refused" || code === "path_refused" || code === "body_refused") return "retry_refused";
  if (code === "timeout") return "live_timeout";
  return "live_error";
}

function liveFailure(state) {
  if (state === "missing") return "product_missing";
  if (state === "auth") return "live_auth";
  if (state === "rate_limited") return "live_rate_limited";
  if (state === "server_error") return "live_server_error";
  if (state === "uncertain") return "live_uncertain";
  if (state === "timeout") return "live_timeout";
  if (state === "edge") return "live_edge";
  if (state === "gini_read_limit") return "retry_refused";
  return "live_error";
}

function productMatches(live) {
  const target = TSF01_PREVIEW_TARGET;
  const found = live?.state === "found";
  const livePrice = found && Number.isInteger(live?.price) ? live.price : null;
  const liveQuantity = found && Number.isInteger(live?.quantity) ? live.quantity : null;
  const liveCategoryId = found ? String(live?.categoryId || "") : "";
  const liveSubcategoryId = found ? String(live?.subcategoryId || "") : "";
  const identityMatched = found
    && String(live?.giniProductId || "") === target.giniProductId
    && giniSkuKey(live?.sku) === giniSkuKey(target.sku);
  const categoryMatched = liveCategoryId === target.categoryId && liveSubcategoryId === target.subcategoryId;
  const priceMatched = livePrice === target.confirmedPrice;
  const quantityMatched = liveQuantity === target.quantity;
  let reason = "";
  if (!found) reason = liveFailure(live?.state);
  else if (!identityMatched) reason = "identity_mismatch";
  else if (!categoryMatched) reason = liveCategoryId !== target.categoryId ? "pilot_live_category_mismatch" : "pilot_live_subcategory_mismatch";
  else if (!priceMatched) reason = "live_price_mismatch";
  else if (!quantityMatched) reason = "live_quantity_mismatch";
  return {
    reason,
    identityMatched,
    categoryMatched,
    priceMatched,
    quantityMatched,
    livePrice,
    liveQuantity,
    liveCategoryId,
    liveSubcategoryId,
  };
}

function categoryStatusReason(status) {
  if (status === 401 || status === 403) return "live_auth";
  if (status === 429) return "live_rate_limited";
  if (status >= 500) return "live_server_error";
  if (status === 404) return "category_tree_unavailable";
  return "category_tree_unavailable";
}

/**
 * One category-tree GET. A second call does not reach the network.
 * A next page fails closed instead of being followed.
 */
export function createTsf01CategoryReader(perform) {
  let calls = 0;
  return async () => {
    if (calls > 0) return { ok: false, categories: null, reason: "retry_refused" };
    calls += 1;
    if (typeof perform !== "function") return { ok: false, categories: null, reason: "category_reader_missing" };
    let response;
    try {
      response = await perform({ method: "GET", path: GINI_CATEGORIES_PATH });
    } catch (err) {
      return { ok: false, categories: null, reason: transportReason(err) };
    }
    const method = String(response?.method || "GET").toUpperCase();
    if (method !== "GET") return { ok: false, categories: null, reason: "retry_refused" };
    if (response?.edgeBlocked) return { ok: false, categories: null, reason: "live_edge" };
    const status = Number(response?.status) || 0;
    if (status !== 200) return { ok: false, categories: null, reason: categoryStatusReason(status) };
    if (giniCategoryNextQuery(response.json, 1)) return { ok: false, categories: null, reason: "category_tree_incomplete" };
    const normalized = normalizeGiniCategories(response.json);
    if (!normalized.ok) return { ok: false, categories: null, reason: "category_tree_unavailable" };
    return { ok: true, categories: normalized.categories, reason: "" };
  };
}

/**
 * One product GET, then one category GET when the product still matches.
 * The caller supplies readers that reject a second call and every non-GET.
 */
export async function verifyTsf01Preview(local, { readProduct, readCategoryTree } = {}) {
  if (!local?.ok) {
    return tsf01PreviewReport({ ...(local?.report || {}), previewPassed: false, giniProductRequests: 0, giniCategoryRequests: 0 });
  }
  if (typeof readProduct !== "function") {
    return tsf01PreviewReport({ ...local.report, reason: "live_reader_missing", previewPassed: false });
  }
  let live = null;
  try {
    live = await readProduct(TSF01_PREVIEW_TARGET.sku);
  } catch (err) {
    return tsf01PreviewReport({
      ...local.report,
      reason: transportReason(err),
      giniProductRequests: 1,
      previewPassed: false,
    });
  }
  const compared = productMatches(live);
  if (compared.reason) {
    return tsf01PreviewReport({
      ...local.report,
      ...compared,
      giniProductRequests: 1,
      giniCategoryRequests: 0,
      previewPassed: false,
    });
  }
  if (typeof readCategoryTree !== "function") {
    return tsf01PreviewReport({
      ...local.report,
      ...compared,
      giniProductRequests: 1,
      reason: "category_reader_missing",
      previewPassed: false,
    });
  }
  let tree = null;
  try {
    tree = await readCategoryTree();
  } catch (err) {
    return tsf01PreviewReport({
      ...local.report,
      ...compared,
      giniProductRequests: 1,
      giniCategoryRequests: 1,
      reason: transportReason(err),
      previewPassed: false,
    });
  }
  const mappingStatus = tree?.ok === true
    ? giniMappingStatus({
      categoryId: TSF01_PREVIEW_TARGET.categoryId,
      subcategoryId: TSF01_PREVIEW_TARGET.subcategoryId,
    }, tree.categories)
    : "";
  const treeReason = tree?.ok === true
    ? (mappingStatus === "configured" ? "" : "mapping_blocked")
    : (tree?.reason || "category_tree_unavailable");
  const previewPassed = treeReason === "" && compared.reason === "" && local.report.confirmFullHash === true;
  return tsf01PreviewReport({
    ...local.report,
    ...compared,
    categoryMatched: previewPassed,
    giniProductRequests: 1,
    giniCategoryRequests: 1,
    reason: treeReason,
    previewPassed,
  });
}
