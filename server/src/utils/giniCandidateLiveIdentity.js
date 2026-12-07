/**
 * Read-only identity check for two reviewed GINI price candidates.
 * Local proof comes first. At most one direct GET is allowed per SKU.
 * A passing result does not authorize an update.
 */
import { confirmedFieldsFromRecords } from "./giniConfirmedFields.js";
import { isLocalUpdateCandidate } from "./giniChangedUpdateCandidateBreakdown.js";
import {
  buildLocalPreflightPlan,
  classifyLocalChangedUpdate,
  mappingForPreflight,
} from "./giniChangedUpdatePreflight.js";
import {
  isMultiColorVariant,
  normalizedOwnershipDecision,
} from "./giniChangedUpdateOwnershipVerification.js";
import { GINI_PILOT_UPDATE } from "./giniProductUpdateContract.js";
import { giniPayloadHash } from "./giniSyncEvaluate.js";
import { giniSkuKey, normalizeGiniItemCode } from "./giniSyncOnePlan.js";
import { taxonomyValuesForProduct } from "./platformTaxonomy.js";

export const CANDIDATE_LIVE_TARGETS = Object.freeze([
  Object.freeze({
    sku: "CHP62.400SI",
    productId: "6aae476f023c0be610d48045",
    giniProductId: "575922",
    confirmedPrice: 97250,
    plannedPrice: 114500,
    quantity: 5,
  }),
  Object.freeze({
    sku: "GCP511",
    productId: "6aae476f023c0be610d483b8",
    giniProductId: "576254",
    confirmedPrice: 45750,
    plannedPrice: 45000,
    quantity: 3,
  }),
]);

export const CANDIDATE_WRITE_GATES = Object.freeze([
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

export const CANDIDATE_OPEN_AUDIT_STATUSES = Object.freeze([
  "pending",
  "uncertain",
  "rate_limited",
  "pending_verification",
]);

export const CANDIDATE_INCOMPLETE_JOB_STATUSES = Object.freeze(["running", "paused"]);

const RESULT_KEYS = Object.freeze([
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
  "priceClass",
  "identityMatched",
  "categoryMatched",
  "quantityMatched",
  "plannedHashDiffers",
  "expectedOutstandingChange",
  "historicalConfirmationVerified",
  "verified",
  "reason",
  "updateAuthorization",
]);

const STOP_STATES = new Set(["auth", "rate_limited", "server_error", "uncertain", "edge", "error", "missing", "timeout"]);

export function candidateTargetsAllowed() {
  const [first, second] = CANDIDATE_LIVE_TARGETS;
  return CANDIDATE_LIVE_TARGETS.length === 2
    && first?.sku === "CHP62.400SI"
    && first.productId === "6aae476f023c0be610d48045"
    && first.giniProductId === "575922"
    && first.confirmedPrice === 97250
    && first.plannedPrice === 114500
    && first.quantity === 5
    && second?.sku === "GCP511"
    && second.productId === "6aae476f023c0be610d483b8"
    && second.giniProductId === "576254"
    && second.confirmedPrice === 45750
    && second.plannedPrice === 45000
    && second.quantity === 3
    && CANDIDATE_LIVE_TARGETS.every((target) => (
      target.sku !== "NJ---138"
      && target.productId !== GINI_PILOT_UPDATE.productId
      && target.giniProductId !== GINI_PILOT_UPDATE.giniProductId
    ));
}

export function candidateWriteGatesOff(env = process.env) {
  return CANDIDATE_WRITE_GATES.every((name) => env?.[name] !== "true");
}

export function parseCandidateLiveArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  const allowedSkus = new Set(CANDIDATE_LIVE_TARGETS.map((target) => target.sku));
  const allowedProducts = new Set(CANDIDATE_LIVE_TARGETS.map((target) => target.productId));
  const allowedGiniIds = new Set(CANDIDATE_LIVE_TARGETS.map((target) => target.giniProductId));
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = result.error || "execute_refused";
    else if (arg.startsWith("--sku=") && !allowedSkus.has(arg.slice("--sku=".length).trim())) result.error = result.error || "sku_not_allowed";
    else if (arg.startsWith("--product-id=") && !allowedProducts.has(arg.slice("--product-id=".length).trim())) result.error = result.error || "product_not_allowed";
    else if (arg.startsWith("--gini-product-id=") && !allowedGiniIds.has(arg.slice("--gini-product-id=".length).trim())) result.error = result.error || "gini_product_not_allowed";
    else if (arg.startsWith("--sku=") || arg.startsWith("--product-id=") || arg.startsWith("--gini-product-id=")) continue;
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

export function classifyLivePrice(livePrice, target) {
  if (livePrice === target?.confirmedPrice) return "confirmed";
  if (livePrice === target?.plannedPrice) return "planned";
  return "drifted";
}

function emptyResult(target, extra = {}) {
  return {
    sku: target?.sku || "",
    productId: target?.productId || "",
    giniProductId: target?.giniProductId || "",
    confirmedPrice: target?.confirmedPrice ?? null,
    plannedPrice: target?.plannedPrice ?? null,
    livePrice: null,
    quantity: target?.quantity ?? null,
    liveQuantity: null,
    savedCategoryId: "",
    savedSubcategoryId: "",
    liveCategoryId: "",
    liveSubcategoryId: "",
    priceClass: "",
    identityMatched: false,
    categoryMatched: false,
    quantityMatched: false,
    plannedHashDiffers: false,
    expectedOutstandingChange: false,
    historicalConfirmationVerified: false,
    verified: false,
    reason: "",
    updateAuthorization: false,
    ...extra,
    updateAuthorization: false,
  };
}

function publicResult(result) {
  const output = {};
  for (const key of RESULT_KEYS) output[key] = result[key];
  return output;
}

function refusal(reason, sku = "") {
  return {
    ok: false,
    reason,
    sku,
    updateAuthorization: false,
    giniProductRequests: 0,
    verified: false,
    results: [],
  };
}

function sameSend(send, target) {
  return String(send?.productId || "") === target.productId
    && giniSkuKey(send?.sku || send?.skuKey) === giniSkuKey(target.sku)
    && String(send?.giniProductId || "") === target.giniProductId
    && Boolean(String(send?.payloadHash || ""));
}

export function isLiveTimeout(err) {
  const code = String(err?.code || "");
  const name = String(err?.name || "");
  return name === "AbortError"
    || name === "TimeoutError"
    || code === "ETIMEDOUT"
    || code === "ABORT_ERR"
    || code === "UND_ERR_CONNECT_TIMEOUT"
    || code === "UND_ERR_HEADERS_TIMEOUT"
    || code === "UND_ERR_BODY_TIMEOUT";
}

function assessOne(target, input) {
  if (input?.readLimited === true) return { reason: "read_limit_reached" };
  const product = input?.product || null;
  if (!product || String(product._id || "") !== target.productId || giniSkuKey(product.itemCode) !== giniSkuKey(target.sku)) {
    return { reason: product ? "identity_mismatch" : "product_missing" };
  }
  const sends = (input?.sends || (input?.send ? [input.send] : [])).filter((send) => (
    String(send?.productId || "") === target.productId
    || giniSkuKey(send?.sku || send?.skuKey) === giniSkuKey(target.sku)
    || String(send?.giniProductId || "") === target.giniProductId
  ));
  if (sends.length !== 1 || !sameSend(sends[0], target)) return { reason: "confirmation_inconsistent" };
  const send = sends[0];
  const owners = input?.owners || [];
  const decision = normalizedOwnershipDecision(
    { productId: target.productId, skuKey: giniSkuKey(target.sku) },
    owners,
    input?.parentOwner || null,
    { unreadable: input?.unreadable === true },
  );
  if (decision === "duplicate") return { reason: "duplicate_ownership" };
  if (decision !== "unique") return { reason: "unresolved_ownership" };
  if (product.isActive === false) return { reason: "product_inactive" };
  if (isMultiColorVariant(product)) return { reason: "multi_color" };
  const saved = taxonomyValuesForProduct(product, input?.eligibility);
  const mapping = mappingForPreflight(saved);
  const protectedKeys = input?.protectedVariantSkuKeys instanceof Set ? input.protectedVariantSkuKeys : new Set();
  const plan = buildLocalPreflightPlan({
    product,
    rules: input?.rules || [],
    eligibility: input?.eligibility,
    ownerIds: [target.productId],
    mapping,
    protectedVariantSkuKeys: protectedKeys,
  });
  const classified = classifyLocalChangedUpdate({
    send,
    product,
    creates: input?.creates || [],
    audits: input?.audits || [],
    rules: input?.rules || [],
    eligibility: input?.eligibility,
    ownerRows: [{ _id: target.productId, itemCode: product.itemCode }],
    protectedVariantSkuKeys: protectedKeys,
  });
  if ((classified.blockers || []).includes("variant_parent_protected")) return { reason: "protected_variant" };
  if ((classified.blockers || []).includes("product_inactive")) return { reason: "product_inactive" };
  if (classified.missingMapping || (classified.blockers || []).includes("missing_mapping")) return { reason: "missing_mapping" };
  if (classified.locallyBlocked === true) return { reason: "locally_blocked" };
  if (plan.giniPrice !== target.plannedPrice || classified.currentPrice !== target.plannedPrice) return { reason: "price_mismatch" };
  if (plan.quantity !== target.quantity || classified.currentQuantity !== target.quantity) return { reason: "quantity_mismatch" };
  const confirmed = confirmedFieldsFromRecords(send, input?.creates || [], input?.audits || []);
  if (!confirmed || confirmed.giniPrice !== target.confirmedPrice || confirmed.quantity !== target.quantity) {
    return { reason: "confirmation_unverified" };
  }
  if (classified.candidate !== "local_price" || !isLocalUpdateCandidate(classified)) return { reason: "not_price_only" };
  if ((Number(input?.openAudits) || 0) > 0 || (Number(input?.openJobs) || 0) > 0 || (Number(input?.openLocks) || 0) > 0) {
    return { reason: "unresolved_audit_or_job" };
  }
  const savedHash = String(send.payloadHash || "");
  const plannedHashDiffers = giniPayloadHash(plan.payloadPreview) !== savedHash;
  return {
    row: {
      ...emptyResult(target, {
        savedCategoryId: String(mapping.category?.id ?? ""),
        savedSubcategoryId: String(mapping.subcategory?.id ?? ""),
        plannedHashDiffers,
        expectedOutstandingChange: plannedHashDiffers === true && target.confirmedPrice !== target.plannedPrice,
        historicalConfirmationVerified: true,
      }),
    },
  };
}

/**
 * Local gates for both hardcoded SKUs. Any failure returns before a GINI GET.
 * Hash inequality is reported and is not itself a failure.
 */
export function assessCandidateLiveLocal({
  gatesOff = false,
  ownerScanComplete = false,
  candidates = [],
} = {}) {
  if (!candidateTargetsAllowed()) return refusal("allowlist_mismatch");
  if (gatesOff !== true) return refusal("gates_enabled");
  if (ownerScanComplete !== true) return refusal("owner_scan_incomplete");
  const bySku = new Map((candidates || []).map((candidate) => [normalizeGiniItemCode(candidate?.sku || candidate?.product?.itemCode), candidate]));
  if (bySku.size !== CANDIDATE_LIVE_TARGETS.length) return refusal("candidate_count");
  const rows = [];
  for (const target of CANDIDATE_LIVE_TARGETS) {
    const assessed = assessOne(target, bySku.get(target.sku));
    if (assessed.reason) return refusal(assessed.reason, target.sku);
    rows.push(assessed.row);
  }
  return {
    ok: true,
    reason: "",
    sku: "",
    updateAuthorization: false,
    giniProductRequests: 0,
    verified: false,
    results: rows.map(publicResult),
    rows,
  };
}

function liveFailure(state) {
  if (state === "missing") return "product_missing";
  if (state === "auth") return "live_auth";
  if (state === "rate_limited") return "live_rate_limited";
  if (state === "server_error") return "live_server_error";
  if (state === "uncertain") return "live_uncertain";
  if (state === "edge") return "live_edge";
  if (state === "timeout") return "live_timeout";
  return "live_error";
}

function compareLive(row, live) {
  const found = live?.state === "found";
  const livePrice = found && Number.isInteger(live?.price) ? live.price : null;
  const liveQuantity = found && Number.isInteger(live?.quantity) ? live.quantity : null;
  const identityMatched = found
    && String(live?.giniProductId || "") === row.giniProductId
    && giniSkuKey(live?.sku) === giniSkuKey(row.sku);
  const categoryMatched = found
    && String(live?.categoryId || "") === row.savedCategoryId
    && String(live?.subcategoryId || "") === row.savedSubcategoryId;
  const quantityMatched = found && liveQuantity === row.quantity;
  const priceClass = found && livePrice != null ? classifyLivePrice(livePrice, row) : "";
  let reason = "";
  if (!found) reason = liveFailure(live?.state);
  else if (!identityMatched) reason = "identity_mismatch";
  else if (!categoryMatched) reason = "category_mismatch";
  else if (!quantityMatched) reason = "quantity_mismatch";
  const verified = reason === "";
  return publicResult({
    ...row,
    livePrice,
    liveQuantity,
    liveCategoryId: String(live?.categoryId || ""),
    liveSubcategoryId: String(live?.subcategoryId || ""),
    priceClass,
    identityMatched,
    categoryMatched,
    quantityMatched,
    verified,
    reason,
  });
}

/**
 * One GET per prepared SKU. Transport errors and identity mismatches stop the rest.
 * The reader must already be wrapped to reject a second call and every non-GET.
 */
export async function verifyCandidateLiveReads(local, readProduct) {
  if (!local?.ok) {
    return {
      readOnly: true,
      updateAuthorization: false,
      writesIssued: 0,
      giniProductRequests: 0,
      verified: false,
      reason: local?.reason || "local_failed",
      sku: local?.sku || "",
      results: [],
    };
  }
  if (typeof readProduct !== "function") {
    return {
      readOnly: true,
      updateAuthorization: false,
      writesIssued: 0,
      giniProductRequests: 0,
      verified: false,
      reason: "live_reader_missing",
      sku: "",
      results: [],
    };
  }
  const results = [];
  let requests = 0;
  let stop = false;
  let stopReason = "";
  for (const row of local.rows || []) {
    if (stop) {
      results.push(publicResult({ ...row, reason: "not_read" }));
      continue;
    }
    let live = null;
    try {
      live = await readProduct(row.sku);
      requests += 1;
    } catch (err) {
      if (err?.code === "gini_read_limit" || err?.code === "write_method_refused" || err?.code === "path_refused" || err?.code === "body_refused") {
        results.push(publicResult({ ...row, reason: "retry_refused" }));
        stop = true;
        stopReason = "retry_refused";
        continue;
      }
      results.push(publicResult({ ...row, reason: "live_error" }));
      stop = true;
      stopReason = "live_error";
      continue;
    }
    const compared = compareLive(row, live);
    results.push(compared);
    const transportStop = live?.stop === true || STOP_STATES.has(live?.state);
    if (transportStop || compared.reason === "identity_mismatch") {
      stop = true;
      stopReason = compared.reason || liveFailure(live?.state);
    }
  }
  const verified = !stop && results.length === CANDIDATE_LIVE_TARGETS.length && results.every((result) => result.verified === true);
  return {
    readOnly: true,
    updateAuthorization: false,
    writesIssued: 0,
    giniProductRequests: requests,
    verified,
    reason: verified ? "" : (stopReason || results.find((result) => result.reason)?.reason || "live_mismatch"),
    sku: "",
    results,
  };
}
