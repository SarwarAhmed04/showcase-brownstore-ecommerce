/**
 * GET-only live verification for the three Phase 1 small-batch products.
 * Identities are pinned from that selection. A result does not authorize an update.
 */
import { candidateWriteGatesOff, isLiveTimeout } from "./giniCandidateLiveIdentity.js";
import { passesLocalSampleGates } from "./giniChangedUpdateLiveSample.js";
import { normalizedOwnershipDecision } from "./giniChangedUpdateOwnershipVerification.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import { smallBatchIdentityExcluded } from "./giniSmallBatchPhase1.js";

export const SMALL_BATCH_PHASE2_GET_LIMIT = 3;

export const SMALL_BATCH_PHASE2_TARGETS = Object.freeze([
  Object.freeze({ sku: "KLF03PGEU", confirmedPrice: 328500, plannedPrice: 412500, quantity: 4 }),
  Object.freeze({ sku: "KLF03CHMEU", confirmedPrice: 252750, plannedPrice: 317500, quantity: 1 }),
  Object.freeze({ sku: "HMF01RDEU", confirmedPrice: 328500, plannedPrice: 412500, quantity: 2 }),
]);

export const SMALL_BATCH_PHASE2_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "giniProductRequests",
  "updateAuthorization",
  "liveVerification",
  "writeGatesOff",
  "verified",
  "reason",
  "sku",
  "selectedCount",
  "results",
]);

export const SMALL_BATCH_PHASE2_RESULT_KEYS = Object.freeze([
  "sku",
  "productId",
  "giniProductId",
  "confirmedPrice",
  "plannedPrice",
  "quantity",
  "livePrice",
  "liveQuantity",
  "liveSku",
  "liveGiniProductId",
  "savedCategoryId",
  "savedSubcategoryId",
  "liveCategoryId",
  "liveSubcategoryId",
  "identityMatched",
  "categoryMatched",
  "priceMatched",
  "quantityMatched",
  "verified",
  "reason",
  "updateAuthorization",
]);

const TRANSPORT_STOP = new Set(["auth", "rate_limited", "server_error", "uncertain", "timeout", "error", "edge"]);

export function smallBatchPhase2TargetsReady() {
  const [first, second, third] = SMALL_BATCH_PHASE2_TARGETS;
  return SMALL_BATCH_PHASE2_TARGETS.length === 3
    && first?.sku === "KLF03PGEU"
    && first.confirmedPrice === 328500
    && first.plannedPrice === 412500
    && first.quantity === 4
    && second?.sku === "KLF03CHMEU"
    && second.confirmedPrice === 252750
    && second.plannedPrice === 317500
    && second.quantity === 1
    && third?.sku === "HMF01RDEU"
    && third.confirmedPrice === 328500
    && third.plannedPrice === 412500
    && third.quantity === 2
    && new Set(SMALL_BATCH_PHASE2_TARGETS.map((target) => target.sku)).size === 3
    && SMALL_BATCH_PHASE2_TARGETS.every((target) => target.plannedPrice !== target.confirmedPrice && target.quantity > 0);
}

export function smallBatchPhase2Report(partial = {}) {
  const requests = Number.isInteger(partial.giniProductRequests) ? partial.giniProductRequests : 0;
  const verified = partial.verified === true && requests === SMALL_BATCH_PHASE2_TARGETS.length;
  const report = {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: requests > 0 ? requests : 0,
    updateAuthorization: false,
    liveVerification: verified ? "verified" : (requests > 0 ? "failed" : "pending"),
    writeGatesOff: partial.writeGatesOff === true,
    verified,
    reason: verified ? "" : String(partial.reason || ""),
    sku: String(partial.sku || ""),
    selectedCount: Number.isInteger(partial.selectedCount) && partial.selectedCount > 0 ? partial.selectedCount : 0,
    results: Array.isArray(partial.results) ? partial.results.map(publicResult) : [],
  };
  const output = {};
  for (const key of SMALL_BATCH_PHASE2_REPORT_KEYS) output[key] = report[key];
  return output;
}

function emptyResult(target, extra = {}) {
  return publicResult({
    sku: target?.sku || "",
    productId: target?.productId || "",
    giniProductId: target?.giniProductId || "",
    confirmedPrice: target?.confirmedPrice ?? null,
    plannedPrice: target?.plannedPrice ?? null,
    quantity: target?.quantity ?? null,
    livePrice: null,
    liveQuantity: null,
    liveSku: "",
    liveGiniProductId: "",
    savedCategoryId: String(target?.categoryId || ""),
    savedSubcategoryId: String(target?.subcategoryId || ""),
    liveCategoryId: "",
    liveSubcategoryId: "",
    identityMatched: false,
    categoryMatched: false,
    priceMatched: false,
    quantityMatched: false,
    verified: false,
    reason: "",
    ...extra,
  });
}

function publicResult(result) {
  const output = {};
  for (const key of SMALL_BATCH_PHASE2_RESULT_KEYS) output[key] = result[key];
  output.updateAuthorization = false;
  return output;
}

function refused(reason, sku = "") {
  return {
    ok: false,
    reason,
    sku,
    targets: [],
  };
}

/**
 * Freeze the three BrownStore and GINI ids from a Phase 1 report.
 * Any extra SKU, missing identity, or commercial mismatch is refused.
 */
export function pinSmallBatchPhase2(report) {
  if (!smallBatchPhase2TargetsReady()) return refused("target_registry_incomplete");
  if (
    report?.readOnly !== true
    || report?.writesIssued !== 0
    || report?.giniProductRequests !== 0
    || report?.updateAuthorization !== false
    || report?.liveVerification !== "pending"
    || report?.writeGatesOff !== true
  ) return refused("selection_unverified");
  const candidates = Array.isArray(report.candidates) ? report.candidates : [];
  if (report.selectedCount !== SMALL_BATCH_PHASE2_TARGETS.length || candidates.length !== SMALL_BATCH_PHASE2_TARGETS.length) {
    return refused("selection_count");
  }
  const targets = [];
  for (const expected of SMALL_BATCH_PHASE2_TARGETS) {
    const matches = candidates.filter((candidate) => giniSkuKey(candidate?.sku) === giniSkuKey(expected.sku));
    if (matches.length !== 1) return refused("selection_mismatch");
    const candidate = matches[0];
    if (candidate.confirmFullHash !== true || candidate.updateAuthorization !== false) return refused("selection_unverified");
    if (
      Number(candidate.confirmedPrice) !== expected.confirmedPrice
      || Number(candidate.plannedPrice) !== expected.plannedPrice
      || Number(candidate.quantity) !== expected.quantity
    ) return refused("selection_mismatch");
    const productId = String(candidate.productId || "").trim();
    const giniProductId = String(candidate.giniProductId || "").trim();
    const categoryId = String(candidate.categoryId || "").trim();
    const subcategoryId = String(candidate.subcategoryId || "").trim();
    if (!productId || !giniProductId || !categoryId || !subcategoryId) return refused("identity_unresolved");
    if (smallBatchIdentityExcluded({ sku: expected.sku, productId, giniProductId })) return refused("identity_excluded");
    targets.push(Object.freeze({
      sku: expected.sku,
      productId,
      giniProductId,
      confirmedPrice: expected.confirmedPrice,
      plannedPrice: expected.plannedPrice,
      quantity: expected.quantity,
      categoryId,
      subcategoryId,
    }));
  }
  const productIds = new Set(targets.map((target) => target.productId));
  const giniIds = new Set(targets.map((target) => target.giniProductId));
  if (productIds.size !== targets.length || giniIds.size !== targets.length) return refused("identity_conflict");
  return { ok: true, reason: "", sku: "", targets: Object.freeze(targets) };
}

function integerMatch(value, expected) {
  return Number.isInteger(Number(value)) && Number(value) === expected;
}

function localFailure(row, target, owners, parentOwner, unreadable) {
  if (smallBatchIdentityExcluded(row)) return "identity_excluded";
  if (row?.candidate !== "local_price") return "not_price_only";
  if (row.confirmFullHash !== true || row.restoredHashMatchesSavedPayloadHash !== true) return "full_hash_unconfirmed";
  if (row.chainOk !== true) return "confirmation_unverified";
  if (row.openWork !== 0) return "open_work";
  if (String(row.categoryId || "").trim() === "" || String(row.subcategoryId || "").trim() === "") return "category_mapping_missing";
  if (String(row.categoryId) !== target.categoryId || String(row.subcategoryId) !== target.subcategoryId) return "category_mapping_mismatch";
  if (!integerMatch(row.confirmedPrice, target.confirmedPrice) || !integerMatch(row.currentPrice, target.plannedPrice)) return "price_mismatch";
  if (
    !integerMatch(row.confirmedQuantity, target.quantity)
    || !integerMatch(row.currentQuantity, target.quantity)
    || target.quantity < 1
  ) return "quantity_mismatch";
  if (row.oneColor !== true || row.multiColor === true) return "multi_color";
  if (row.locallyBlocked === true) return "locally_blocked";
  const decision = normalizedOwnershipDecision(row, owners, parentOwner, { unreadable: unreadable === true });
  if (decision === "duplicate") return "duplicate_ownership";
  if (decision !== "unique") return "unresolved_ownership";
  if (!passesLocalSampleGates(row, owners, parentOwner, unreadable === true)) return "local_gates_failed";
  return "";
}

/**
 * Revalidate the pinned rows before any product GET.
 * One local failure blocks every request.
 */
export function assessSmallBatchPhase2Local(pinned, rows, {
  ownersBySku = new Map(),
  parents = new Map(),
  unreadable = new Set(),
  ownerScanComplete = false,
  readsComplete = false,
  writeGatesOff = false,
} = {}) {
  if (!pinned?.ok) return refused(pinned?.reason || "selection_unverified", pinned?.sku || "");
  if (writeGatesOff !== true || candidateWriteGatesOff() !== true) return refused("write_gates_enabled");
  if (ownerScanComplete !== true) return refused("owner_scan_incomplete");
  if (readsComplete !== true) return refused("read_incomplete");
  if (!Array.isArray(pinned.targets) || pinned.targets.length !== SMALL_BATCH_PHASE2_TARGETS.length) return refused("selection_count");
  const prepared = [];
  for (const target of pinned.targets) {
    const matches = (Array.isArray(rows) ? rows : []).filter((row) => (
      String(row?.productId || "") === target.productId
      && giniSkuKey(row?.skuKey || row?.sku) === giniSkuKey(target.sku)
      && String(row?.giniProductId || "") === target.giniProductId
    ));
    if (matches.length !== 1) return refused(matches.length ? "identity_conflict" : "local_row_missing", target.sku);
    const row = matches[0];
    const owners = ownersBySku.get(row.skuKey) || ownersBySku.get(giniSkuKey(target.sku)) || [];
    const parentOwner = parents.get(row.skuKey) || parents.get(giniSkuKey(target.sku)) || null;
    const reason = localFailure(row, target, owners, parentOwner, unreadable.has(row.skuKey) || unreadable.has(giniSkuKey(target.sku)));
    if (reason) return refused(reason, target.sku);
    prepared.push(target);
  }
  return { ok: true, reason: "", sku: "", targets: Object.freeze(prepared) };
}

function liveFailure(state) {
  if (state === "missing") return "product_missing";
  if (state === "auth") return "live_auth";
  if (state === "rate_limited") return "live_rate_limited";
  if (state === "server_error") return "live_server_error";
  if (state === "uncertain") return "live_uncertain";
  if (state === "timeout") return "live_timeout";
  if (state === "edge") return "live_edge";
  if (state === "gini_read_limit" || state === "write_method_refused" || state === "path_refused" || state === "body_refused") return "retry_refused";
  return "live_error";
}

function compareLive(target, live) {
  const found = live?.state === "found";
  if (!found) return emptyResult(target, { reason: liveFailure(live?.state) });
  const identityMatched = String(live?.giniProductId || "") === target.giniProductId
    && giniSkuKey(live?.sku) === giniSkuKey(target.sku);
  const categoryMatched = String(live?.categoryId || "") === target.categoryId
    && String(live?.subcategoryId || "") === target.subcategoryId;
  const priceMatched = live?.price === target.confirmedPrice;
  const quantityMatched = live?.quantity === target.quantity;
  let reason = "";
  if (!identityMatched) reason = "identity_mismatch";
  else if (!categoryMatched) reason = "category_mismatch";
  else if (!priceMatched) reason = "price_mismatch";
  else if (!quantityMatched) reason = "quantity_mismatch";
  return publicResult({
    sku: target.sku,
    productId: target.productId,
    giniProductId: target.giniProductId,
    confirmedPrice: target.confirmedPrice,
    plannedPrice: target.plannedPrice,
    quantity: target.quantity,
    livePrice: Number.isInteger(live?.price) ? live.price : null,
    liveQuantity: Number.isInteger(live?.quantity) ? live.quantity : null,
    liveSku: live?.sku == null ? "" : String(live.sku),
    liveGiniProductId: live?.giniProductId == null ? "" : String(live.giniProductId),
    savedCategoryId: target.categoryId,
    savedSubcategoryId: target.subcategoryId,
    liveCategoryId: String(live?.categoryId || ""),
    liveSubcategoryId: String(live?.subcategoryId || ""),
    identityMatched,
    categoryMatched,
    priceMatched,
    quantityMatched,
    verified: reason === "",
    reason,
  });
}

function requestWasSent(live) {
  const state = live?.state;
  return state !== "gini_read_limit"
    && state !== "write_method_refused"
    && state !== "path_refused"
    && state !== "body_refused";
}

function transportStop(live, compared) {
  if (compared.reason === "identity_mismatch") return true;
  if (TRANSPORT_STOP.has(live?.state)) return true;
  return live?.stop === true && live?.state !== "found" && live?.state !== "missing";
}

/**
 * One direct GET per pinned product, three total, with no retry.
 * Auth, rate limit, server error, and identity mismatch stop the remaining reads.
 */
export async function verifySmallBatchPhase2Live(local, readProduct) {
  const gatesOff = candidateWriteGatesOff();
  if (!local?.ok) {
    return smallBatchPhase2Report({
      reason: local?.reason || "local_failed",
      sku: local?.sku || "",
      writeGatesOff: gatesOff,
    });
  }
  if (!gatesOff) return smallBatchPhase2Report({ reason: "write_gates_enabled", writeGatesOff: false });
  if (typeof readProduct !== "function") return smallBatchPhase2Report({ reason: "live_reader_missing", writeGatesOff: true });
  const targets = local.targets || [];
  if (targets.length !== SMALL_BATCH_PHASE2_TARGETS.length) {
    return smallBatchPhase2Report({ reason: "selection_count", writeGatesOff: true });
  }
  const results = [];
  const seen = new Set();
  let requests = 0;
  let stop = false;
  let stopReason = "";
  for (const target of targets) {
    if (stop) {
      results.push(emptyResult(target, { reason: "not_read" }));
      continue;
    }
    if (seen.has(target.sku) || requests >= SMALL_BATCH_PHASE2_GET_LIMIT) {
      results.push(emptyResult(target, { reason: "retry_refused" }));
      stop = true;
      stopReason = "retry_refused";
      continue;
    }
    seen.add(target.sku);
    let live = null;
    try {
      live = await readProduct(target);
      if (requestWasSent(live)) requests += 1;
    } catch (err) {
      const refusedRetry = err?.code === "gini_read_limit"
        || err?.code === "write_method_refused"
        || err?.code === "path_refused"
        || err?.code === "body_refused"
        || isLiveTimeout(err);
      results.push(emptyResult(target, { reason: refusedRetry && !isLiveTimeout(err) ? "retry_refused" : (isLiveTimeout(err) ? "live_timeout" : "live_error") }));
      stop = true;
      stopReason = results[results.length - 1].reason;
      continue;
    }
    const compared = compareLive(target, live);
    results.push(compared);
    if (transportStop(live, compared)) {
      stop = true;
      stopReason = compared.reason;
    }
  }
  const verified = !stop && results.length === targets.length && results.every((result) => result.verified === true) && requests === targets.length;
  return smallBatchPhase2Report({
    giniProductRequests: requests,
    verified,
    reason: verified ? "" : (stopReason || results.find((result) => result.reason)?.reason || "live_mismatch"),
    writeGatesOff: true,
    selectedCount: targets.length,
    results,
  });
}
