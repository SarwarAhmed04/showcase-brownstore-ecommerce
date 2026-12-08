/**
 * Read-only live verification for TSF01PBEU.
 * Local proof comes first. At most one direct product GET follows.
 * The active allowlist is TSF01PBEU. Nothing here authorizes an update.
 */
import { CANDIDATE_WRITE_GATES } from "./giniCandidateLiveIdentity.js";
import { classifyOwnershipCandidate, isMultiColorVariant, normalizedOwnershipDecision, productColorKeys } from "./giniChangedUpdateOwnershipVerification.js";
import { buildLocalPreflightPlan, mappingForPreflight } from "./giniChangedUpdatePreflight.js";
import { confirmedFieldsFromRecords } from "./giniConfirmedFields.js";
import { partnerPricePreview } from "./partnerCatalog.js";
import { taxonomyValuesForProduct } from "./platformTaxonomy.js";
import {
  explainGiniPriceQuantityChange,
  giniPilotLiveCategoryViolation,
  GINI_BLOCKED_PILOT_UPDATE,
  GINI_COMPLETED_PILOT_UPDATE,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_PILOT_ALLOWLIST,
  GINI_PILOT_UPDATE,
  sameUpdateChanges,
} from "./giniProductUpdateContract.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const TSF01_LIVE_TARGET = Object.freeze({
  sku: "TSF01PBEU",
  productId: "6ad7963ddd26f959d462f8bd",
  giniProductId: "599058",
  confirmedPrice: 303250,
  plannedPrice: 381000,
  quantity: 10,
});

export const TSF01_PRICE_CHANGE = Object.freeze({
  field: "price",
  old: TSF01_LIVE_TARGET.confirmedPrice,
  new: TSF01_LIVE_TARGET.plannedPrice,
});

export const TSF01_WRITE_GATES = CANDIDATE_WRITE_GATES;

export const TSF01_OPEN_AUDIT_STATUSES = Object.freeze([
  "pending",
  "uncertain",
  "rate_limited",
  "pending_verification",
]);

export const TSF01_INCOMPLETE_JOB_STATUSES = Object.freeze(["running", "paused"]);

const CREATE_CLASSIFICATIONS = new Set(["CREATED", "ALREADY_EXISTS"]);
const CONFIRMED_AUDIT_STATUSES = new Set(["updated", "reconciled_applied"]);
const OPEN_AUDIT_STATUSES = new Set(TSF01_OPEN_AUDIT_STATUSES);
const EXCLUDED = Object.freeze([
  Object.freeze({ sku: "GCP511", productId: "6aae476f023c0be610d483b8", giniProductId: "576254" }),
  GINI_COMPLETED_PILOT_UPDATE,
  GINI_HISTORICAL_PILOT_UPDATE,
  GINI_BLOCKED_PILOT_UPDATE,
]);

export const TSF01_LIVE_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "giniProductRequests",
  "updateAuthorization",
  "liveIdentity",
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
  "chainAccepted",
  "ownershipUnique",
  "mappingPresent",
  "openWorkClear",
  "quantityUnchanged",
  "priceOnly",
  "identityMatched",
  "categoryMatched",
  "priceMatched",
  "quantityMatched",
  "liveVerified",
  "reason",
  "reasonCodes",
]);

export function tsf01TargetAllowed() {
  const target = TSF01_LIVE_TARGET;
  const pilot = GINI_PILOT_UPDATE;
  return TSF01_WRITE_GATES.length === 16
    && target.sku === "TSF01PBEU"
    && target.productId === "6ad7963ddd26f959d462f8bd"
    && target.giniProductId === "599058"
    && target.confirmedPrice === 303250
    && target.plannedPrice === 381000
    && target.quantity === 10
    && target.quantity > 0
    && GINI_PILOT_ALLOWLIST.length === 1
    && pilot.sku === target.sku
    && pilot.productId === target.productId
    && pilot.giniProductId === target.giniProductId
    && pilot.confirmedPrice === target.confirmedPrice
    && pilot.plannedPrice === target.plannedPrice
    && pilot.quantity === target.quantity
    && pilot.body === '{"price":381000}'
    && GINI_COMPLETED_PILOT_UPDATE.sku === "NJ---138"
    && GINI_COMPLETED_PILOT_UPDATE.productId === "6ac1f5e7d59261fbdd381673"
    && GINI_COMPLETED_PILOT_UPDATE.giniProductId === "577951"
    && GINI_HISTORICAL_PILOT_UPDATE.sku === "1035-BLUE"
    && GINI_BLOCKED_PILOT_UPDATE.sku === "WK101AI---WK1100GR"
    && EXCLUDED.every((item) => (
      item.sku !== target.sku
      && item.productId !== target.productId
      && item.giniProductId !== target.giniProductId
    ));
}

export function tsf01WriteGatesOff(env = process.env) {
  return TSF01_WRITE_GATES.every((name) => env?.[name] !== "true");
}

export function parseTsf01LiveArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  const target = TSF01_LIVE_TARGET;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") result.help = true;
    else if (arg === "--confirm-production") result.confirmProduction = true;
    else if (arg === "--execute" || arg.startsWith("--execute=")) result.error = result.error || "execute_refused";
    else if (arg.startsWith("--sku=") && arg.slice("--sku=".length).trim() !== target.sku) result.error = result.error || "sku_not_allowed";
    else if (arg.startsWith("--product-id=") && arg.slice("--product-id=".length).trim() !== target.productId) result.error = result.error || "product_not_allowed";
    else if (arg.startsWith("--gini-product-id=") && arg.slice("--gini-product-id=".length).trim() !== target.giniProductId) result.error = result.error || "gini_product_not_allowed";
    else if (arg.startsWith("--sku=") || arg.startsWith("--product-id=") || arg.startsWith("--gini-product-id=")) continue;
    else result.error = result.error || "unknown_argument";
  }
  return result;
}

function numericId(value) {
  const text = String(value ?? "").trim();
  return /^\d+$/.test(text) ? text : "";
}

export function tsf01LiveReport(partial = {}) {
  const reason = String(partial.reason || "");
  const report = {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: Number(partial.giniProductRequests) > 0 ? Number(partial.giniProductRequests) : 0,
    updateAuthorization: false,
    liveIdentity: partial.liveIdentity === "verified" || partial.liveIdentity === "rejected" ? partial.liveIdentity : "pending",
    sku: TSF01_LIVE_TARGET.sku,
    productId: TSF01_LIVE_TARGET.productId,
    giniProductId: TSF01_LIVE_TARGET.giniProductId,
    confirmedPrice: TSF01_LIVE_TARGET.confirmedPrice,
    plannedPrice: TSF01_LIVE_TARGET.plannedPrice,
    livePrice: Number.isInteger(partial.livePrice) ? partial.livePrice : null,
    quantity: TSF01_LIVE_TARGET.quantity,
    liveQuantity: Number.isInteger(partial.liveQuantity) ? partial.liveQuantity : null,
    savedCategoryId: String(partial.savedCategoryId || ""),
    savedSubcategoryId: String(partial.savedSubcategoryId || ""),
    liveCategoryId: String(partial.liveCategoryId || ""),
    liveSubcategoryId: String(partial.liveSubcategoryId || ""),
    confirmFullHash: partial.confirmFullHash === true,
    chainAccepted: partial.chainAccepted === true,
    ownershipUnique: partial.ownershipUnique === true,
    mappingPresent: partial.mappingPresent === true,
    openWorkClear: partial.openWorkClear === true,
    quantityUnchanged: partial.quantityUnchanged === true,
    priceOnly: partial.priceOnly === true,
    identityMatched: partial.identityMatched === true,
    categoryMatched: partial.categoryMatched === true,
    priceMatched: partial.priceMatched === true,
    quantityMatched: partial.quantityMatched === true,
    liveVerified: partial.liveVerified === true,
    reason,
    reasonCodes: reason ? [reason] : [],
  };
  report.readOnly = true;
  report.writesIssued = 0;
  report.updateAuthorization = false;
  const output = {};
  for (const key of TSF01_LIVE_REPORT_KEYS) output[key] = report[key];
  return output;
}

function failed(reason, extra = {}) {
  return {
    ok: false,
    report: tsf01LiveReport({ ...extra, reason, liveVerified: false, liveIdentity: "pending", giniProductRequests: 0 }),
  };
}

function matchingSends(sends) {
  const target = TSF01_LIVE_TARGET;
  const skuKey = giniSkuKey(target.sku);
  return (sends || []).filter((send) => (
    String(send?.productId || "") === target.productId
    || giniSkuKey(send?.sku || send?.skuKey) === skuKey
    || String(send?.giniProductId || "") === target.giniProductId
  ));
}

function sameSend(send) {
  const target = TSF01_LIVE_TARGET;
  return String(send?.productId || "") === target.productId
    && giniSkuKey(send?.sku || send?.skuKey) === giniSkuKey(target.sku)
    && String(send?.giniProductId || "") === target.giniProductId
    && Boolean(String(send?.payloadHash || ""));
}

function fieldUpdates(audit) {
  const updates = {};
  for (const change of Array.isArray(audit?.changes) ? audit.changes : []) {
    if (change?.field === "price") updates.price = change.new;
    if (change?.field === "quantity") updates.quantity = change.new;
  }
  const body = audit?.body && typeof audit.body === "object" && !Array.isArray(audit.body) ? audit.body : {};
  if (updates.price === undefined && body.price !== undefined) updates.price = body.price;
  if (updates.quantity === undefined && body.quantity !== undefined) updates.quantity = body.quantity;
  return updates;
}

function confirmedAudit(audit) {
  return audit?.requestSent === true
    && audit.kind !== "image_replacement"
    && audit.method !== "POST"
    && CONFIRMED_AUDIT_STATUSES.has(String(audit.status || ""))
    && String(audit.giniProductId || "") === TSF01_LIVE_TARGET.giniProductId
    && giniSkuKey(audit.skuKey || audit.sku) === giniSkuKey(TSF01_LIVE_TARGET.sku);
}

/**
 * The create row is the historical confirmation.
 * A stored createPayloadHash must equal that create hash.
 * A blank createPayloadHash leaves the create row hash as the origin.
 * A later confirmed audit must continue that hash, and it must not move price or quantity.
 */
export function assessTsf01AuditChain(send, creates, audits) {
  const target = TSF01_LIVE_TARGET;
  const skuKey = giniSkuKey(target.sku);
  const relatedCreates = (creates || []).filter((row) => (
    CREATE_CLASSIFICATIONS.has(row?.classification)
    && String(row?.giniProductId || "") === target.giniProductId
    && giniSkuKey(row?.skuKey || row?.sku) === skuKey
  ));
  if (relatedCreates.length !== 1) return "confirmation_inconsistent";
  const create = relatedCreates[0];
  const createHash = String(create.payloadHash || "");
  const sendHash = String(send?.payloadHash || "");
  const originHash = String(send?.createPayloadHash || "");
  if (!createHash || !sendHash) return "confirmation_unverified";
  if (Number(create.giniPrice) !== target.confirmedPrice || Number(create.quantity) !== target.quantity) {
    return "confirmation_unverified";
  }
  if (originHash && originHash !== createHash) return "audit_chain_broken";
  const confirmed = (audits || []).filter(confirmedAudit).sort((left, right) => (
    new Date(left.createdAt || 0).getTime() - new Date(right.createdAt || 0).getTime()
  ));
  let hash = createHash;
  for (const audit of confirmed) {
    if (String(audit.previousPayloadHash || "") !== hash) return "audit_chain_broken";
    const updates = fieldUpdates(audit);
    if (updates.price !== undefined && Number(updates.price) !== target.confirmedPrice) return "audit_chain_broken";
    if (updates.quantity !== undefined && Number(updates.quantity) !== target.quantity) return "audit_chain_broken";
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

function unresolvedWork(input, audits) {
  if ((Number(input?.openAudits) || 0) > 0) return true;
  if ((Number(input?.openJobs) || 0) > 0) return true;
  if ((Number(input?.openLocks) || 0) > 0) return true;
  if ((Number(input?.imageHolds) || 0) > 0) return true;
  return (audits || []).some((audit) => {
    const status = String(audit?.status || "");
    if (!OPEN_AUDIT_STATUSES.has(status)) return false;
    if (audit?.kind === "image_replacement") return true;
    return audit?.requestSent === true || status === "pending" || status === "uncertain";
  });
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

function liveCategoryState(live) {
  const categoryId = numericId(live?.categoryId);
  const subcategoryId = numericId(live?.subcategoryId);
  return {
    categoryId,
    subcategoryId,
    categoryKnown: Boolean(categoryId),
    subcategoryKnown: Boolean(subcategoryId),
  };
}

/**
 * Local gates for TSF01PBEU. Any failure returns before a GINI GET.
 */
export function assessTsf01LiveLocal(input = {}) {
  const target = TSF01_LIVE_TARGET;
  if (!tsf01TargetAllowed()) return failed("allowlist_mismatch");
  if (input.gatesOff !== true) return failed("gates_enabled");
  if (input.ownerScanComplete !== true) return failed("owner_scan_incomplete");
  if (input.readLimited === true) return failed("read_incomplete");
  const product = input.product || null;
  if (!product) return failed("product_missing");
  if (String(product._id || "") !== target.productId || giniSkuKey(product.itemCode) !== giniSkuKey(target.sku)) {
    return failed("identity_mismatch");
  }
  const sends = matchingSends(input.sends || (input.send ? [input.send] : []));
  if (sends.length !== 1 || !sameSend(sends[0])) return failed("confirmation_inconsistent");
  const send = sends[0];
  const owners = input.owners || [];
  const parentOwner = input.parentOwner || null;
  const parentId = String(parentOwner?.productId || "");
  if (parentOwner?.conflict === true || (parentId && parentId !== target.productId)) return failed("parent_owner_conflict");
  const decision = normalizedOwnershipDecision(
    { productId: target.productId, skuKey: giniSkuKey(target.sku) },
    owners,
    parentOwner,
    { unreadable: input.unreadable === true },
  );
  if (decision === "duplicate") return failed("duplicate_ownership");
  if (decision !== "unique") return failed("unresolved_ownership");
  if (product.isActive === false) return failed("product_inactive");
  if (isMultiColorVariant(product) || productColorKeys(product).size !== 1) return failed("multi_color");
  const creates = input.creates || [];
  const audits = input.audits || [];
  const chainReason = assessTsf01AuditChain(send, creates, audits);
  if (chainReason) return failed(chainReason);
  const confirmed = confirmedFieldsFromRecords(send, creates, audits);
  if (!confirmed || confirmed.giniPrice !== target.confirmedPrice || confirmed.quantity !== target.quantity) {
    return failed("confirmation_unverified");
  }
  const saved = taxonomyValuesForProduct(product, input.eligibility);
  const savedCategoryId = numericId(saved?.categoryId);
  const savedSubcategoryId = numericId(saved?.subcategoryId);
  if (!savedCategoryId || !savedSubcategoryId) return failed("missing_mapping");
  const protectedKeys = input.protectedVariantSkuKeys instanceof Set ? input.protectedVariantSkuKeys : new Set();
  const ownerRows = [{ _id: target.productId, itemCode: product.itemCode }];
  const classified = classifyOwnershipCandidate({
    send,
    product,
    creates,
    audits,
    rules: input.rules || [],
    eligibility: input.eligibility,
    ownerRows,
    protectedVariantSkuKeys: protectedKeys,
  });
  if ((classified.blockers || []).includes("variant_parent_protected") || protectedKeys.has(giniSkuKey(target.sku))) {
    return failed("protected_variant");
  }
  if (classified.missingMapping || (classified.blockers || []).includes("missing_mapping")) return failed("missing_mapping");
  if ((classified.blockers || []).includes("product_inactive") || classified.locallyBlocked === true) {
    return failed(product.isActive === false ? "product_inactive" : "locally_blocked");
  }
  const priced = partnerPricePreview(product, input.rules || []);
  if (priced.priceReview === true || priced.price !== target.plannedPrice) return failed("price_mismatch");
  const plan = buildLocalPreflightPlan({
    product,
    rules: input.rules || [],
    eligibility: input.eligibility,
    ownerIds: [target.productId],
    mapping: mappingForPreflight(saved),
    protectedVariantSkuKeys: protectedKeys,
  });
  if (plan.giniPrice !== target.plannedPrice || classified.currentPrice !== target.plannedPrice) return failed("price_mismatch");
  if (plan.quantity !== target.quantity || classified.currentQuantity !== target.quantity) return failed("quantity_mismatch");
  if (classified.candidate !== "local_price") return failed("not_price_only");
  if (unresolvedWork(input, audits)) return failed("unresolved_audit_or_job");
  const explained = explainGiniPriceQuantityChange({
    savedHash: send.payloadHash,
    currentPayload: plan.payloadPreview,
    savedPrice: target.confirmedPrice,
    savedQuantity: target.quantity,
  });
  const priceOnly = sameUpdateChanges(explained.changes, [TSF01_PRICE_CHANGE])
    && (explained.changes || []).every((change) => change?.field === "price");
  if (explained.confirmFullHash !== true) return failed("full_hash_unconfirmed");
  if (!priceOnly) return failed("not_price_only");
  return {
    ok: true,
    report: tsf01LiveReport({
      savedCategoryId,
      savedSubcategoryId,
      confirmFullHash: true,
      chainAccepted: true,
      ownershipUnique: true,
      mappingPresent: true,
      openWorkClear: true,
      quantityUnchanged: true,
      priceOnly: true,
      liveVerified: false,
      liveIdentity: "pending",
    }),
  };
}

function compareLive(report, live) {
  const target = TSF01_LIVE_TARGET;
  const found = live?.state === "found";
  const identityMatched = found
    && String(live?.giniProductId || "") === target.giniProductId
    && giniSkuKey(live?.sku) === giniSkuKey(target.sku);
  const category = liveCategoryState(live);
  const categoryViolation = found
    ? giniPilotLiveCategoryViolation(category, {
      categoryId: report.savedCategoryId,
      subcategoryId: report.savedSubcategoryId,
    })
    : "category_mismatch";
  const categoryMatched = found && categoryViolation === "";
  const livePrice = found && Number.isInteger(live?.price) ? live.price : null;
  const liveQuantity = found && Number.isInteger(live?.quantity) ? live.quantity : null;
  const priceMatched = livePrice === target.confirmedPrice;
  const quantityMatched = liveQuantity === target.quantity;
  let reason = "";
  if (!found) reason = liveFailure(live?.state);
  else if (!identityMatched) reason = "identity_mismatch";
  else if (!categoryMatched) reason = categoryViolation || "category_mismatch";
  else if (!priceMatched) reason = "live_price_mismatch";
  else if (!quantityMatched) reason = "live_quantity_mismatch";
  const liveVerified = reason === ""
    && report.confirmFullHash === true
    && identityMatched
    && categoryMatched
    && priceMatched
    && quantityMatched;
  return tsf01LiveReport({
    ...report,
    giniProductRequests: 1,
    identityMatched,
    categoryMatched,
    quantityMatched,
    priceMatched,
    confirmFullHash: report.confirmFullHash === true,
    liveVerified,
    liveIdentity: liveVerified ? "verified" : "rejected",
    livePrice,
    liveQuantity,
    liveCategoryId: category.categoryId,
    liveSubcategoryId: category.subcategoryId,
    reason,
  });
}

/**
 * One direct GET, and only after assessTsf01LiveLocal passed.
 * The caller supplies a reader that rejects a second call and every non-GET.
 */
export async function verifyTsf01LiveRead(local, readProduct) {
  if (!local?.ok) {
    return tsf01LiveReport({ ...(local?.report || {}), giniProductRequests: 0, liveVerified: false, liveIdentity: "pending" });
  }
  if (typeof readProduct !== "function") {
    return tsf01LiveReport({
      ...local.report,
      reason: "live_reader_missing",
      liveVerified: false,
      liveIdentity: "pending",
      giniProductRequests: 0,
    });
  }
  let live = null;
  try {
    live = await readProduct(TSF01_LIVE_TARGET.sku);
  } catch (err) {
    const code = String(err?.code || "");
    const refused = code === "gini_read_limit" || code === "write_method_refused" || code === "path_refused" || code === "body_refused";
    return tsf01LiveReport({
      ...local.report,
      reason: refused ? "retry_refused" : "live_error",
      giniProductRequests: 1,
      liveVerified: false,
      liveIdentity: "rejected",
    });
  }
  return compareLive(local.report, live);
}
