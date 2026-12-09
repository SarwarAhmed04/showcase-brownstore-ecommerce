/**
 * Read-only confirmation for the completed TSF01PBEU price change.
 * Local job, audit, hash, and chain proof come first.
 * At most one direct product GET follows. Nothing here authorizes another update.
 */
import { buildLocalPreflightPlan, mappingForPreflight } from "./giniChangedUpdatePreflight.js";
import { normalizedOwnershipDecision } from "./giniChangedUpdateOwnershipVerification.js";
import { confirmedFieldsFromRecords } from "./giniConfirmedFields.js";
import { giniPayloadHash } from "./giniSyncEvaluate.js";
import { taxonomyValuesForProduct } from "./platformTaxonomy.js";
import {
  giniPilotLiveCategoryViolation,
  GINI_PILOT_UPDATE_BODY,
} from "./giniProductUpdateContract.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import {
  tsf01TargetAllowed,
  tsf01WriteGatesOff,
  TSF01_LIVE_TARGET,
  TSF01_WRITE_GATES,
} from "./giniTsf01pbeuLive.js";

export const TSF01_CONFIRMATION_TARGET = Object.freeze({
  sku: TSF01_LIVE_TARGET.sku,
  productId: TSF01_LIVE_TARGET.productId,
  giniProductId: TSF01_LIVE_TARGET.giniProductId,
  previousPrice: TSF01_LIVE_TARGET.confirmedPrice,
  confirmedPrice: TSF01_LIVE_TARGET.plannedPrice,
  quantity: TSF01_LIVE_TARGET.quantity,
  categoryId: "9",
  subcategoryId: "21",
  body: GINI_PILOT_UPDATE_BODY,
});

export const TSF01_CONFIRMATION_GATES = TSF01_WRITE_GATES;

export const TSF01_CONFIRMATION_REPORT_KEYS = Object.freeze([
  "readOnly",
  "writesIssued",
  "giniProductRequests",
  "identityMatched",
  "confirmedPrice",
  "confirmedQuantity",
  "categoryMatched",
  "sendCount",
  "auditStatus",
  "jobStatus",
  "savedConfirmationPresent",
  "currentHashMatchesSavedConfirmation",
  "confirmationComplete",
  "reasonCodes",
]);

const CREATE_CLASSIFICATIONS = new Set(["CREATED", "ALREADY_EXISTS"]);
const INCOMPLETE_JOB = new Set(["running", "paused", "auth_failed", "rate_limited", "edge_blocked"]);
const CLOSED_UNSENT_JOB = new Set(["failed", "stopped"]);

export function tsf01ConfirmationAllowed() {
  const target = TSF01_CONFIRMATION_TARGET;
  return tsf01TargetAllowed()
    && TSF01_CONFIRMATION_GATES.length === 16
    && target.previousPrice === 303250
    && target.confirmedPrice === 381000
    && target.quantity === 10
    && target.categoryId === "9"
    && target.subcategoryId === "21"
    && target.body === '{"price":381000}';
}

export function parseTsf01ConfirmationArgs(argv) {
  const result = { confirmProduction: false, help: false, error: "" };
  const target = TSF01_CONFIRMATION_TARGET;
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

function whole(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function numericId(value) {
  const text = String(value ?? "").trim();
  return /^\d+$/.test(text) ? text : "";
}

export function tsf01ConfirmationReport(partial = {}) {
  const codes = Array.isArray(partial.reasonCodes)
    ? partial.reasonCodes.map((code) => String(code || "")).filter(Boolean)
    : [];
  const report = {
    readOnly: true,
    writesIssued: 0,
    giniProductRequests: Number(partial.giniProductRequests) > 0 ? Number(partial.giniProductRequests) : 0,
    identityMatched: partial.identityMatched === true,
    confirmedPrice: whole(partial.confirmedPrice),
    confirmedQuantity: whole(partial.confirmedQuantity),
    categoryMatched: partial.categoryMatched === true,
    sendCount: Number.isInteger(partial.sendCount) && partial.sendCount >= 0 ? partial.sendCount : 0,
    auditStatus: String(partial.auditStatus || ""),
    jobStatus: String(partial.jobStatus || ""),
    savedConfirmationPresent: partial.savedConfirmationPresent === true,
    currentHashMatchesSavedConfirmation: partial.currentHashMatchesSavedConfirmation === true,
    confirmationComplete: false,
    reasonCodes: codes,
  };
  report.readOnly = true;
  report.writesIssued = 0;
  report.confirmationComplete = partial.confirmationComplete === true && codes.length === 0 && report.giniProductRequests === 1;
  const output = {};
  for (const key of TSF01_CONFIRMATION_REPORT_KEYS) output[key] = report[key];
  return output;
}

function blocked(reason, extra = {}) {
  return {
    ok: false,
    report: tsf01ConfirmationReport({
      ...extra,
      confirmationComplete: false,
      giniProductRequests: 0,
      reasonCodes: [reason],
    }),
  };
}

function matchingSends(sends) {
  const target = TSF01_CONFIRMATION_TARGET;
  const skuKey = giniSkuKey(target.sku);
  return (sends || []).filter((send) => (
    String(send?.productId || "") === target.productId
    || giniSkuKey(send?.sku || send?.skuKey) === skuKey
    || String(send?.giniProductId || "") === target.giniProductId
  ));
}

function sameSend(send) {
  const target = TSF01_CONFIRMATION_TARGET;
  return String(send?.productId || "") === target.productId
    && giniSkuKey(send?.sku || send?.skuKey) === giniSkuKey(target.sku)
    && String(send?.giniProductId || "") === target.giniProductId
    && Boolean(String(send?.payloadHash || ""));
}

function relatedCreates(creates) {
  const target = TSF01_CONFIRMATION_TARGET;
  const skuKey = giniSkuKey(target.sku);
  return (creates || []).filter((row) => (
    CREATE_CLASSIFICATIONS.has(row?.classification)
    && String(row?.giniProductId || "") === target.giniProductId
    && giniSkuKey(row?.skuKey || row?.sku) === skuKey
  ));
}

function sentUpdates(audits) {
  const target = TSF01_CONFIRMATION_TARGET;
  const skuKey = giniSkuKey(target.sku);
  return (audits || []).filter((audit) => (
    audit?.requestSent === true
    && audit?.kind !== "image_replacement"
    && audit?.method !== "POST"
    && String(audit?.giniProductId || "") === target.giniProductId
    && giniSkuKey(audit?.skuKey || audit?.sku) === skuKey
  ));
}

function exactPriceBody(body) {
  if (typeof body === "string") return body === TSF01_CONFIRMATION_TARGET.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === "price" && Number(body.price) === TSF01_CONFIRMATION_TARGET.confirmedPrice;
}

function exactPriceChange(audit) {
  const target = TSF01_CONFIRMATION_TARGET;
  const changes = Array.isArray(audit?.changes) ? audit.changes : [];
  const price = changes.find((change) => change?.field === "price");
  return changes.length === 1
    && price?.field === "price"
    && Number(price.old) === target.previousPrice
    && Number(price.new) === target.confirmedPrice
    && !changes.some((change) => change?.field && change.field !== "price");
}

function sentJobs(jobs) {
  return (jobs || []).filter((job) => job?.requestSent === true);
}

function auditShape(audit, createHash, savedHash) {
  const target = TSF01_CONFIRMATION_TARGET;
  if (!audit) return "update_request_missing";
  if (audit.status !== "updated") return "audit_not_updated";
  if (audit.requestSent !== true || audit.method !== "PUT" || (audit.kind && audit.kind !== "json_put")) return "audit_not_updated";
  if (Number(audit.httpStatus) !== 200) return "audit_response_rejected";
  if (String(audit.responseGiniProductId || "") !== target.giniProductId) return "audit_response_rejected";
  if (giniSkuKey(audit.responseSku) !== giniSkuKey(target.sku)) return "audit_response_rejected";
  if (String(audit.errorCode || "") !== "") return "audit_response_rejected";
  if (audit.confirmsPayloadHash !== true) return "audit_chain_broken";
  if (!exactPriceBody(audit.body)) return "audit_body_rejected";
  if (!exactPriceChange(audit)) return "audit_change_rejected";
  const previous = String(audit.previousPayloadHash || "");
  const next = String(audit.nextPayloadHash || "");
  if (!previous || !next || !createHash || !savedHash) return "audit_chain_broken";
  if (previous !== createHash || next !== savedHash || previous === next) return "audit_chain_broken";
  return "";
}

function jobShape(job) {
  if (!job) return "job_missing";
  if (INCOMPLETE_JOB.has(String(job.status || ""))) return "job_incomplete";
  if (job.requestSent !== true || Number(job.sentToGini) !== 1) return "job_conflict";
  if (job.status !== "completed") return "job_incomplete";
  if (Number(job.httpStatus) !== 200 || String(job.errorCode || "") !== "") return "job_conflict";
  return "";
}

/**
 * Local proof for the completed TSF01PBEU price change.
 * A failure returns before any GINI read.
 */
export function assessTsf01Confirmation(input = {}) {
  const target = TSF01_CONFIRMATION_TARGET;
  if (!tsf01ConfirmationAllowed()) return blocked("allowlist_mismatch");
  if (input.gatesOff !== true || !tsf01WriteGatesOff(input.env || process.env)) return blocked("gates_enabled");
  if (input.ownerScanComplete !== true) return blocked("owner_scan_incomplete");
  if (input.readLimited === true) return blocked("read_incomplete");
  const product = input.product || null;
  if (!product) return blocked("product_missing");
  const savedIdentity = String(product._id || "") === target.productId
    && giniSkuKey(product.itemCode) === giniSkuKey(target.sku);
  if (!savedIdentity) return blocked("identity_mismatch");
  const owners = input.owners || [];
  const parentOwner = input.parentOwner || null;
  const parentId = String(parentOwner?.productId || "");
  if (parentOwner?.conflict === true || (parentId && parentId !== target.productId)) {
    return blocked("duplicate_ownership", { identityMatched: true });
  }
  const decision = normalizedOwnershipDecision(
    { productId: target.productId, skuKey: giniSkuKey(target.sku) },
    owners,
    parentOwner,
    { unreadable: input.unreadable === true },
  );
  if (decision === "duplicate") return blocked("duplicate_ownership", { identityMatched: true });
  if (decision !== "unique") return blocked("unresolved_ownership", { identityMatched: true });

  const sends = matchingSends(input.sends || (input.send ? [input.send] : []));
  if (sends.length !== 1 || !sameSend(sends[0])) {
    return blocked("confirmation_inconsistent", { identityMatched: true, sendCount: sentUpdates(input.audits).length });
  }
  const send = sends[0];
  const creates = relatedCreates(input.creates);
  if (creates.length !== 1) return blocked("confirmation_inconsistent", { identityMatched: true });
  const create = creates[0];
  const createHash = String(create.payloadHash || "");
  const originHash = String(send.createPayloadHash || "");
  const savedHash = String(send.payloadHash || "");
  if (!createHash || !savedHash || Number(create.giniPrice) !== target.previousPrice || Number(create.quantity) !== target.quantity) {
    return blocked("confirmation_unverified", { identityMatched: true });
  }
  if (originHash && originHash !== createHash) return blocked("audit_chain_broken", { identityMatched: true });

  const updates = sentUpdates(input.audits);
  const base = {
    identityMatched: true,
    sendCount: updates.length,
    auditStatus: updates.length === 1 ? String(updates[0].status || "") : "",
    jobStatus: "",
  };
  if (updates.length === 0) return blocked("update_request_missing", base);
  if (updates.length !== 1) return blocked("conflicting_update_requests", base);
  const audit = updates[0];
  const shape = auditShape(audit, createHash, savedHash);
  if (shape) return blocked(shape, { ...base, auditStatus: String(audit.status || "") });

  const jobs = Array.isArray(input.jobs) ? input.jobs : [];
  const sent = sentJobs(jobs);
  const incomplete = jobs.filter((job) => INCOMPLETE_JOB.has(String(job.status || "")));
  if (incomplete.length > 0) return blocked("job_incomplete", { ...base, jobStatus: String(incomplete[0].status || "") });
  if (sent.length === 0) return blocked("job_missing", base);
  if (sent.length !== 1) return blocked("job_conflict", { ...base, jobStatus: "" });
  const jobCode = jobShape(sent[0]);
  if (jobCode) return blocked(jobCode, { ...base, jobStatus: String(sent[0].status || "") });
  const extraOpen = jobs.some((job) => job?.requestSent !== true && !CLOSED_UNSENT_JOB.has(String(job.status || "")));
  if (extraOpen) return blocked("job_conflict", { ...base, jobStatus: String(sent[0].status || "") });

  const openAudits = Number(input.openAudits) || 0;
  const openLocks = Number(input.openLocks) || 0;
  const imageHolds = Number(input.imageHolds) || 0;
  if (openAudits > 0 || openLocks > 0 || imageHolds > 0) {
    return blocked("unresolved_work", { ...base, jobStatus: "completed" });
  }

  const saved = taxonomyValuesForProduct(product, input.eligibility);
  const savedCategoryId = numericId(saved?.categoryId);
  const savedSubcategoryId = numericId(saved?.subcategoryId);
  if (savedCategoryId !== target.categoryId || savedSubcategoryId !== target.subcategoryId) {
    return blocked("missing_mapping", { ...base, jobStatus: "completed" });
  }
  const plan = buildLocalPreflightPlan({
    product,
    rules: input.rules || [],
    eligibility: input.eligibility,
    ownerIds: [target.productId],
    mapping: mappingForPreflight({ categoryId: savedCategoryId, subcategoryId: savedSubcategoryId }),
    protectedVariantSkuKeys: input.protectedVariantSkuKeys instanceof Set ? input.protectedVariantSkuKeys : new Set(),
  });
  if (!Number.isInteger(plan?.giniPrice) || plan.giniPrice !== target.confirmedPrice) {
    return blocked("price_mismatch", { ...base, jobStatus: "completed" });
  }
  if (!Number.isInteger(plan?.quantity) || plan.quantity !== target.quantity) {
    return blocked("quantity_mismatch", { ...base, jobStatus: "completed" });
  }
  const currentHash = plan.payloadPreview ? giniPayloadHash(plan.payloadPreview) : "";
  const hashMatched = currentHash !== "" && currentHash === savedHash;
  const confirmed = confirmedFieldsFromRecords(send, creates, [audit]);
  const confirmedPrice = whole(confirmed?.giniPrice);
  const confirmedQuantity = whole(confirmed?.quantity);
  const fieldsConfirmed = confirmedPrice === target.confirmedPrice && confirmedQuantity === target.quantity;
  const observed = {
    ...base,
    jobStatus: "completed",
    confirmedPrice: fieldsConfirmed ? confirmedPrice : null,
    confirmedQuantity: fieldsConfirmed ? confirmedQuantity : null,
    savedConfirmationPresent: savedHash !== "" && String(audit.nextPayloadHash || "") === savedHash,
    currentHashMatchesSavedConfirmation: hashMatched,
  };
  if (!fieldsConfirmed) return blocked("confirmation_unverified", observed);
  if (!hashMatched) return blocked("hash_mismatch", observed);
  return {
    ok: true,
    savedCategoryId,
    savedSubcategoryId,
    report: tsf01ConfirmationReport({
      ...observed,
      categoryMatched: false,
      confirmationComplete: false,
      giniProductRequests: 0,
      reasonCodes: [],
    }),
  };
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

function compareLive(local, live) {
  const target = TSF01_CONFIRMATION_TARGET;
  const found = live?.state === "found";
  const liveIdentity = found
    && String(live?.giniProductId || "") === target.giniProductId
    && giniSkuKey(live?.sku) === giniSkuKey(target.sku);
  const categoryId = numericId(live?.categoryId);
  const subcategoryId = numericId(live?.subcategoryId);
  const categoryViolation = found
    ? giniPilotLiveCategoryViolation(
      {
        categoryId,
        subcategoryId,
        categoryKnown: Boolean(categoryId),
        subcategoryKnown: Boolean(subcategoryId),
      },
      { categoryId: local.savedCategoryId, subcategoryId: local.savedSubcategoryId },
    )
    : "category_mismatch";
  const categoryMatched = found && categoryViolation === "";
  const livePrice = found ? whole(live?.price) : null;
  const liveQuantity = found ? whole(live?.quantity) : null;
  const priceMatched = livePrice === target.confirmedPrice;
  const quantityMatched = liveQuantity === target.quantity;
  let reason = "";
  if (!found) reason = liveFailure(live?.state);
  else if (!liveIdentity) reason = "identity_mismatch";
  else if (!categoryMatched) reason = categoryViolation || "category_mismatch";
  else if (!priceMatched) reason = "live_price_mismatch";
  else if (!quantityMatched) reason = "live_quantity_mismatch";
  const complete = reason === ""
    && liveIdentity
    && categoryMatched
    && priceMatched
    && quantityMatched
    && local.report.savedConfirmationPresent === true
    && local.report.currentHashMatchesSavedConfirmation === true
    && local.report.sendCount === 1
    && local.report.auditStatus === "updated"
    && local.report.jobStatus === "completed";
  return tsf01ConfirmationReport({
    ...local.report,
    giniProductRequests: 1,
    identityMatched: liveIdentity,
    categoryMatched,
    confirmationComplete: complete,
    reasonCodes: reason ? [reason] : [],
  });
}

/**
 * One direct GET, and only after assessTsf01Confirmation passed.
 * The caller supplies a reader that rejects a second call and every non-GET.
 */
export async function verifyTsf01ConfirmationRead(local, readProduct) {
  if (!local?.ok) {
    return tsf01ConfirmationReport({
      ...(local?.report || {}),
      giniProductRequests: 0,
      confirmationComplete: false,
    });
  }
  if (typeof readProduct !== "function") {
    return tsf01ConfirmationReport({
      ...local.report,
      reasonCodes: ["live_reader_missing"],
      giniProductRequests: 0,
      confirmationComplete: false,
    });
  }
  let live = null;
  try {
    live = await readProduct(TSF01_CONFIRMATION_TARGET.sku);
  } catch (err) {
    const code = String(err?.code || "");
    const refused = code === "gini_read_limit" || code === "write_method_refused" || code === "path_refused" || code === "body_refused";
    return tsf01ConfirmationReport({
      ...local.report,
      reasonCodes: [refused ? "retry_refused" : "live_error"],
      giniProductRequests: 1,
      identityMatched: false,
      categoryMatched: false,
      confirmationComplete: false,
    });
  }
  return compareLive(local, live);
}
