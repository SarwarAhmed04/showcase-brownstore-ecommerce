/**
 * Single-SKU preview for the read-only incremental planner.
 *
 * This phase does not call Gini. Proving that a SKU is absent, or that a
 * stored Gini id still matches the live product, needs one direct GET.
 * That read is a separate operator authorization and is not performed here.
 * No preview job, snapshot, send-state hash, ownership row, or product is written.
 */
import { Commission } from "../models/Commission.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniProductUpdateLock } from "../models/GiniProductUpdateLock.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { Product } from "../models/Product.js";
import { holdCatalogStock } from "../utils/catalogBlocks.js";
import { confirmedFieldsForSend } from "../utils/giniConfirmedFields.js";
import { planIncrementalSimpleSync, SUPPORTED_UPDATE_FIELDS } from "../utils/giniIncrementalSyncPlan.js";
import { buildGiniPlanFromParts } from "../utils/giniSyncEvaluate.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { partnerPricePreview } from "../utils/partnerCatalog.js";
import { loadEligibilityContext, taxonomyValuesForProduct } from "../utils/platformTaxonomy.js";
import { toResolvedProduct } from "../utils/productView.js";
import { listGiniSkuOwnerIds } from "./giniSyncOne.js";

export const INCREMENTAL_REMOTE_READ_DEPENDENCY =
  "A later operator-approved pilot may perform one direct GET for this SKU. This preview does not call Gini, and a missing response is not treated as absence.";

const OPEN_UNCERTAIN = new Set(["pending", "uncertain", "rate_limited", "pending_verification"]);
const SUPPORTED = new Set(SUPPORTED_UPDATE_FIELDS);

function unique(values) {
  return [...new Set((values || []).filter(Boolean))];
}

function numericId(value) {
  const text = String(value ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text);
  return text;
}

function savedMapping(saved) {
  const categoryId = String(saved?.categoryId || "").trim();
  const subcategoryId = String(saved?.subcategoryId || "").trim();
  if (!categoryId || !subcategoryId) return { blockers: ["missing_mapping"], category: null, subcategory: null };
  return {
    blockers: [],
    category: { id: numericId(categoryId), name: "" },
    subcategory: { id: numericId(subcategoryId), name: "" },
    liveTreeVerified: false,
  };
}

function identityStatus(result, remoteReadAuthorized) {
  if (result?.code === "ownership_conflict") return "ownership_conflict";
  if (remoteReadAuthorized !== true) return "remote_read_not_authorized";
  if (result?.code === "confirmed_send_id_mismatch" || result?.code === "confirmed_send_sku_mismatch" || result?.code === "confirmed_sku_mismatch") {
    return "mismatched";
  }
  if (result?.code === "update_uncertain" || result?.code === "update_in_progress") {
    return result?.identity?.confirmedGiniProductId ? "verified" : "unverified";
  }
  if (
    result?.code === "confirmed_send_unverified"
    || result?.code === "confirmed_send_missing"
    || result?.code === "lookup_uncertain"
    || result?.code === "confirmed_hash_missing"
    || result?.code === "confirmed_fields_missing"
  ) {
    return "unverified";
  }
  if (!result?.identity?.confirmedGiniProductId && result?.classification === "NEW") return "verified_absent";
  if (!result?.identity?.confirmedGiniProductId) return "missing_confirmed_id";
  if (result?.classification === "UNCHANGED" || result?.classification === "CHANGED") return "verified";
  return "unverified";
}

function readinessBlockers(result) {
  if (result?.fullySynchronized === true) return [];
  const quiet = new Set(["", "ready_create", "supported_field_change", "local_payload_hash_matches"]);
  const blockers = unique(result?.reasons).filter((code) => !quiet.has(code) && !String(code).startsWith("unresolved_"));
  if (!blockers.length) blockers.push("sync_not_confirmed");
  return blockers;
}

/** Public preview. Payloads, prices, image URLs, and remote ids stay out. */
export function presentIncrementalPreview(result, { remoteReadAuthorized = false, categoryMappingVerified = false } = {}) {
  const proposed = result?.proposedPartialUpdate && typeof result.proposedPartialUpdate === "object"
    ? Object.keys(result.proposedPartialUpdate)
    : [];
  const changedFields = unique([
    ...(result?.detectedChanges || []).map((change) => change?.field),
    ...(result?.unresolvedFields || []),
  ]);
  const authorized = remoteReadAuthorized === true;
  return {
    readOnly: true,
    dryRun: true,
    sentToGini: 0,
    giniRequests: 0,
    writes: [],
    persisted: false,
    productId: String(result?.productId || ""),
    sku: String(result?.sku || ""),
    classification: result?.classification || "UNCERTAIN",
    changeType: result?.changeKind || "",
    changedFields,
    supportedUpdateFields: proposed.filter((field) => SUPPORTED.has(field)),
    unresolvedFields: result?.unresolvedFields || [],
    identityStatus: identityStatus(result, authorized),
    confirmedIdentityPresent: Boolean(result?.identity?.confirmedGiniProductId),
    readinessBlockers: readinessBlockers(result),
    completeSynchronizationConfirmed: result?.fullySynchronized === true && authorized,
    remoteReadAuthorized: authorized,
    remoteReadPerformed: false,
    remoteReadDependency: INCREMENTAL_REMOTE_READ_DEPENDENCY,
    categoryMappingVerified: categoryMappingVerified === true,
    productionWritesEnabled: false,
  };
}

/**
 * Classify one simple product from caller-supplied parts.
 * A remote result is used only when remoteReadAuthorized is exactly true.
 * Otherwise the lookup stays uncertain and cannot become NEW.
 */
export function previewIncrementalSimpleSku({
  remoteReadAuthorized = false,
  found,
  categoryMappingVerified = false,
  ...input
} = {}) {
  const authorized = remoteReadAuthorized === true && found && typeof found === "object";
  const plan = { ...(input.plan || {}) };
  if (!authorized) {
    plan.lookupState = "skipped";
    plan.existingGiniProductId = "";
  }
  const result = planIncrementalSimpleSync({
    ...input,
    plan,
    found: authorized ? found : { error: true, state: "uncertain" },
  });
  return presentIncrementalPreview(result, { remoteReadAuthorized: authorized, categoryMappingVerified });
}

/**
 * Local-only source for one product. existing is null, so Gini is not queried.
 * The saved category ids are not checked against the live Gini tree.
 */
export async function loadLocalIncrementalSource(productId) {
  const id = String(productId || "");
  const doc = id && /^[a-f0-9]{24}$/i.test(id) ? await Product.findById(id).lean() : null;
  if (!doc) return { missing: true, productId: id };
  const eligibility = await loadEligibilityContext("gini");
  const resolved = toResolvedProduct(holdCatalogStock(doc, eligibility.catalogBlocks));
  const rules = await Commission.find({ partner: "gini", isActive: { $ne: false } }).lean();
  const priced = partnerPricePreview(doc, rules);
  const sku = normalizeGiniItemCode(doc.itemCode);
  const duplicateProductIds = sku ? await listGiniSkuOwnerIds(giniSkuKey(sku)) : [];
  const mapping = savedMapping(taxonomyValuesForProduct(doc, eligibility));
  const protectedKeys = await loadProtectedVariantSkuKeys();
  const plan = buildGiniPlanFromParts({
    doc,
    resolved,
    priced,
    duplicateProductIds,
    mapping,
    existing: null,
    protectedVariantSku: protectedKeys.has(giniSkuKey(sku)),
  });
  const send = await GiniSyncSendState.findOne({ partner: "gini", productId: String(doc._id) }).lean();
  let confirmed = null;
  if (send?.giniProductId && send.payloadHash) {
    const fields = await confirmedFieldsForSend(send);
    confirmed = {
      giniProductId: String(send.giniProductId),
      sku: send.sku || plan.sku,
      productId: String(send.productId || doc._id),
      payloadHash: String(send.payloadHash),
      price: fields?.giniPrice,
      quantity: fields?.quantity,
    };
  }
  const skuKey = giniSkuKey(plan.sku);
  const openAudit = skuKey
    ? await GiniProductUpdateAudit.findOne({ partner: "gini", skuKey, status: { $in: [...OPEN_UNCERTAIN] } }).select("status requestSent").lean()
    : null;
  const lock = skuKey ? await GiniProductUpdateLock.findOne({ skuKey }).select("_id").lean() : null;
  return {
    plan,
    confirmed,
    confirmedPayload: null,
    openUncertainWrite: Boolean(openAudit && openAudit.requestSent === true && OPEN_UNCERTAIN.has(String(openAudit.status || ""))),
    updateInProgress: Boolean(lock) || Boolean(openAudit && openAudit.requestSent !== true),
    inactive: doc.isActive === false,
    flow: plan.giniMode === "SIMPLE_PRODUCT" ? "simple" : "variant",
    categoryMappingVerified: false,
  };
}

/** Route entry. Ignores any caller-supplied remote result and does not call Gini. */
export async function previewStoredIncrementalSku({ productId } = {}, deps = {}) {
  const loadSource = deps.loadSource || loadLocalIncrementalSource;
  const source = await loadSource(productId);
  if (!source || source.missing) {
    const missing = planIncrementalSimpleSync({
      plan: { productId: String(productId || ""), sku: "", blockers: ["product_not_found"], lookupState: "skipped" },
    });
    return presentIncrementalPreview(missing, { remoteReadAuthorized: false });
  }
  return previewIncrementalSimpleSku({
    plan: source.plan,
    confirmed: source.confirmed,
    confirmedPayload: source.confirmedPayload,
    currentPayload: source.currentPayload,
    openUncertainWrite: source.openUncertainWrite === true,
    updateInProgress: source.updateInProgress === true,
    inactive: source.inactive === true,
    flow: source.flow,
    duplicateProductIds: source.duplicateProductIds,
    categoryMappingVerified: false,
    remoteReadAuthorized: false,
  });
}
