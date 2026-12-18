/**
 * Pure price and stock eligibility.
 * Callers pass evidence they already have. This function does not look up Gini,
 * write a database, retry, or authorize a send.
 */
import { applyCommissionRate, PLATFORM_PRICE_STEP, roundUpPlatformPrice } from "./commission.js";
import { isGiniHistoricalHoldSku } from "./giniHistoricalHold.js";
import { OWNERSHIP_CONFLICT_SKU, unresolvedPayloadFields } from "./giniIncrementalSyncPlan.js";
import {
  explainGiniPriceQuantityChange,
  giniPartialUpdateBody,
  giniPilotReplayRefusal,
  giniVisibilityToken,
  GINI_APPROVED_PRICE_QUANTITY_PIN,
  GINI_APPROVED_UPDATE_PIN,
  GINI_PILOT_ALLOWLIST,
} from "./giniProductUpdateContract.js";
import { blockerMessage, giniPayloadHash, isUnresolvedHistoricalGiniSku, mappingFromTree } from "./giniSyncEvaluate.js";
import { giniSkuKey, normalizeGiniItemCode } from "./giniSyncOnePlan.js";
import { partnerPricePreview } from "./partnerCatalog.js";
import { isBlockedCreatePilot } from "../services/giniSkuCreate.js";

export const PRICE_STOCK_CLASSES = Object.freeze([
  "VERIFIED_LINKED_UNCHANGED",
  "PRICE_DELTA",
  "QUANTITY_DELTA",
  "PRICE_AND_QUANTITY_DELTA",
  "REQUIRES_CREATE",
  "MISSING_MAPPING",
  "OWNERSHIP_CONFLICT",
  "UNCERTAIN",
  "BLOCKED",
]);

/** Completed SKU 8096 operation latches. Their presence is not a new approval. */
export const SKU_8096_OPERATION_LATCHES = Object.freeze([
  "sku-8096-price-once.issued",
  "sku-8096-price-4000-once.issued",
  "sku-8096-price-4000-recover.issued",
  "sku-8096-price-restore-3750.issued",
  "sku-8096-stock-14-once.issued",
  "sku-8096-stock-restore-13.issued",
]);

const OWNERSHIP_CODES = new Set([
  "duplicate_brownstore_sku",
  "duplicate_parent_sku",
  "other_vendor_owns_parent",
  "ownership_unverified",
  "ownership_conflict",
  "variant_parent_protected",
]);

const FROZEN_PINS = Object.freeze([GINI_APPROVED_UPDATE_PIN, GINI_APPROVED_PRICE_QUANTITY_PIN, ...GINI_PILOT_ALLOWLIST]);

const SAFETY = Object.freeze({
  readOnly: true,
  authorizesWrite: false,
  authorizesCreate: false,
  authorizesUpdate: false,
  authorizesVariantSend: false,
  authorizesOwnershipSave: false,
  authorizesPublish: false,
  automaticRetry: false,
  latchesAuthorizeWrite: false,
  createPinAuthorizesWrite: false,
  previewBypassesUnresolvedClaim: false,
  sentToGini: 0,
  persistsIdentity: false,
  overwritesConfirmedGiniId: false,
});

function unique(values) {
  return [...new Set((values || []).filter(Boolean))];
}

function plainCopy(value) {
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(plainCopy);
  const copy = {};
  for (const [key, nested] of Object.entries(value)) {
    if (typeof nested === "function") continue;
    copy[key] = plainCopy(nested);
  }
  return copy;
}

function finish(fields) {
  const proposal = fields.proposedPartialUpdate || null;
  return Object.freeze({
    readOnly: true,
    classification: fields.classification,
    code: fields.code || "",
    reason: blockerMessage(fields.code || ""),
    reasons: Object.freeze(unique(fields.reasons || [fields.code])),
    sku: fields.sku || "",
    skuKey: giniSkuKey(fields.sku || ""),
    productId: fields.productId || "",
    giniProductId: fields.giniProductId || "",
    observedGiniProductId: fields.observedGiniProductId || "",
    changeKind: fields.changeKind || "",
    proposedPartialUpdate: proposal ? Object.freeze({ ...proposal }) : null,
    proposedRawBody: fields.proposedRawBody || "",
    confirmFullHash: fields.confirmFullHash === true,
    unresolvedFields: Object.freeze([...(fields.unresolvedFields || [])]),
    automaticRetry: false,
    authorizesWrite: false,
    authorizesCreate: false,
    authorizesUpdate: false,
    latchesAuthorizeWrite: false,
    createPinAuthorizesWrite: false,
    safety: SAFETY,
    writes: Object.freeze([]),
  });
}

function blocked(ctx, code, extra = {}) {
  return finish({ ...ctx, classification: "BLOCKED", code, proposedPartialUpdate: null, proposedRawBody: "", confirmFullHash: false, ...extra, changeKind: "" });
}

function uncertain(ctx, code, extra = {}) {
  return finish({ ...ctx, classification: "UNCERTAIN", code, proposedPartialUpdate: null, proposedRawBody: "", confirmFullHash: false, ...extra, changeKind: "" });
}

function whole(value, minimum) {
  if (typeof value === "boolean" || value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) return null;
  return number;
}

function stableGiniPrice(value) {
  const price = whole(value, 1);
  if (price == null || price < PLATFORM_PRICE_STEP) return null;
  if (price !== roundUpPlatformPrice(price)) return null;
  return price;
}

function idToken(value) {
  if (value == null || value === "" || typeof value === "object") return "";
  const text = String(value).trim();
  return /^\d+$/.test(text) ? text : "";
}

function sameId(left, right) {
  const a = idToken(left);
  const b = idToken(right);
  return Boolean(a) && a === b;
}

function identifiers(source, sku, productId) {
  return {
    sku,
    productId,
    giniProductId: String(source.confirmed?.giniProductId || "").trim(),
  };
}

function frozenPinCode(source, sku, productId) {
  const identity = identifiers(source, sku, productId);
  const replay = giniPilotReplayRefusal(identity);
  if (replay) return replay;
  const skuKey = giniSkuKey(sku);
  const matched = FROZEN_PINS.some((pin) => {
    const pinSku = giniSkuKey(pin?.sku);
    const pinProduct = String(pin?.productId || "");
    const pinGini = String(pin?.giniProductId || "");
    return (skuKey && pinSku && skuKey === pinSku)
      || (productId && pinProduct && productId === pinProduct)
      || (identity.giniProductId && pinGini && identity.giniProductId === pinGini);
  });
  return matched ? "frozen_pin_refused" : "";
}

function blockerSet(source) {
  return new Set([...(source.blockers || []), ...(source.plan?.blockers || [])]);
}

function ownershipCode(source, sku, productId) {
  if (giniSkuKey(sku) === giniSkuKey(OWNERSHIP_CONFLICT_SKU)) return "ownership_conflict";
  if (source.ownershipConflict === true || source.ownership?.conflict === true) return "ownership_conflict";
  const blockers = blockerSet(source);
  for (const code of OWNERSHIP_CODES) {
    if (blockers.has(code)) return code;
  }
  const ids = source.duplicateProductIds || source.plan?.duplicateProductIds;
  if (Array.isArray(ids)) {
    const uniqueIds = unique(ids.map(String));
    if (uniqueIds.length !== 1 || !productId || uniqueIds[0] !== productId) return "duplicate_brownstore_sku";
  }
  return "";
}

function resolvedMapping(source) {
  if (source.savedMapping && source.categories) return mappingFromTree(plainCopy(source.savedMapping), plainCopy(source.categories));
  if (source.mapping && typeof source.mapping === "object") return source.mapping;
  return null;
}

function mappingProblem(mapping) {
  const blockers = mapping?.blockers || [];
  if (blockers.includes("missing_mapping")) return "missing_mapping";
  if (blockers.includes("invalid_mapping")) return "invalid_mapping";
  if (blockers.includes("inactive_mapping")) return "inactive_mapping";
  return "";
}

function commissionedPrice(source) {
  let fromProduct = null;
  if (source.product && Array.isArray(source.commissionRules)) {
    const priced = partnerPricePreview(plainCopy(source.product), plainCopy(source.commissionRules));
    if (priced.priceReview) return { ok: false, code: "price_needs_review" };
    const recomputed = applyCommissionRate(priced.storePrice, priced.rate);
    if (recomputed !== priced.price) return { ok: false, code: "invalid_price" };
    fromProduct = recomputed;
  }
  if (source.priced && typeof source.priced === "object") {
    if (source.priced.priceReview === true) return { ok: false, code: "price_needs_review" };
    const recomputed = applyCommissionRate(source.priced.storePrice, source.priced.rate);
    if (recomputed !== Number(source.priced.price)) return { ok: false, code: "invalid_price" };
    if (fromProduct != null && fromProduct !== recomputed) return { ok: false, code: "invalid_price" };
    return { ok: true, price: recomputed };
  }
  if (fromProduct != null) return { ok: true, price: fromProduct };
  return { ok: true, price: null };
}

function remoteEvidence(found) {
  if (found == null) return { kind: "missing" };
  if (typeof found !== "object" || found.error || found.state === "uncertain") return { kind: "uncertain" };
  const absent = found.exists === false || found.state === "absent";
  const present = found.exists === true || found.state === "present";
  if (absent && present) return { kind: "uncertain" };
  if (present) {
    return {
      kind: "present",
      id: String(found.giniProductId || found.id || "").trim(),
      sku: found.sku == null ? "" : String(found.sku),
    };
  }
  if (absent) return { kind: "absent" };
  return { kind: "uncertain" };
}

function nonTargetDrift(saved, current) {
  if (!saved || !current) return "confirmed_fields_missing";
  const savedVisibility = giniVisibilityToken(saved.is_visible);
  const currentVisibility = giniVisibilityToken(current.is_visible);
  if (!savedVisibility || !currentVisibility) return "visibility_unreadable";
  if (savedVisibility !== currentVisibility) return "visibility_changed";
  const savedCategory = idToken(saved.category_id);
  const currentCategory = idToken(current.category_id);
  if (!savedCategory || !currentCategory) return "category_unreadable";
  if (savedCategory !== currentCategory) return "category_mismatch";
  const savedSubcategory = idToken(saved.subcategory_id);
  const currentSubcategory = idToken(current.subcategory_id);
  if (!savedSubcategory || !currentSubcategory) return "subcategory_unreadable";
  if (savedSubcategory !== currentSubcategory) return "subcategory_mismatch";
  if (unresolvedPayloadFields(plainCopy(saved), plainCopy(current)).includes("images")) return "unresolved_images";
  return "";
}

function liveDrift(found, confirmedPayload) {
  if (!found || typeof found !== "object" || !confirmedPayload) return "";
  if (Object.prototype.hasOwnProperty.call(found, "isVisible") || Object.prototype.hasOwnProperty.call(found, "is_visible")) {
    const live = giniVisibilityToken(found.isVisible ?? found.is_visible);
    const saved = giniVisibilityToken(confirmedPayload.is_visible);
    if (!live || !saved || live !== saved) return "visibility_changed";
  }
  if (Object.prototype.hasOwnProperty.call(found, "categoryId") || Object.prototype.hasOwnProperty.call(found, "category_id")) {
    if (!sameId(found.categoryId ?? found.category_id, confirmedPayload.category_id)) return "category_mismatch";
  }
  if (Object.prototype.hasOwnProperty.call(found, "subcategoryId") || Object.prototype.hasOwnProperty.call(found, "subcategory_id")) {
    if (!sameId(found.subcategoryId ?? found.subcategory_id, confirmedPayload.subcategory_id)) return "subcategory_mismatch";
  }
  if (Array.isArray(found.images) && unresolvedPayloadFields(plainCopy(confirmedPayload), { ...plainCopy(confirmedPayload), images: plainCopy(found.images) }).includes("images")) {
    return "unresolved_images";
  }
  if (Object.prototype.hasOwnProperty.call(found, "imageCount")) {
    const count = whole(found.imageCount, 0);
    const savedCount = Array.isArray(confirmedPayload.images) ? confirmedPayload.images.length : null;
    if (count == null || savedCount == null || count !== savedCount) return "unresolved_images";
  }
  return "";
}

function liveBaseline(found, confirmed) {
  if (!found || typeof found !== "object") return "";
  if (found.priceKnown === false || found.quantityKnown === false) return "confirmed_send_unverified";
  if (Object.prototype.hasOwnProperty.call(found, "price") && found.price != null && found.price !== "") {
    if (Number(found.price) !== Number(confirmed.price)) return "remote_baseline_mismatch";
  }
  if (Object.prototype.hasOwnProperty.call(found, "quantity") && found.quantity != null && found.quantity !== "") {
    if (Number(found.quantity) !== Number(confirmed.quantity)) return "remote_baseline_mismatch";
  }
  return "";
}

function mappingAgrees(mapping, payload) {
  if (!mapping || mappingProblem(mapping)) return "";
  if (!mapping.category || !mapping.subcategory) return "";
  if (!sameId(mapping.category.id, payload?.category_id)) return "category_mismatch";
  if (!sameId(mapping.subcategory.id, payload?.subcategory_id)) return "subcategory_mismatch";
  return "";
}

function deltaClass(changes) {
  const fields = new Set(changes.map((change) => change.field));
  if (fields.has("price") && fields.has("quantity")) return "PRICE_AND_QUANTITY_DELTA";
  if (fields.has("price")) return "PRICE_DELTA";
  if (fields.has("quantity")) return "QUANTITY_DELTA";
  return "";
}

function linkedDecision(ctx, source, mapping) {
  const confirmed = source.confirmed || {};
  const storedId = String(confirmed.giniProductId || "").trim();
  const remote = remoteEvidence(source.found);
  const observed = remote.kind === "present" ? remote.id : "";
  const base = { ...ctx, giniProductId: storedId, observedGiniProductId: observed };
  if (!storedId) return null;
  if (remote.kind === "missing" || remote.kind === "uncertain") return uncertain(base, "confirmed_send_unverified");
  if (remote.kind === "absent") return uncertain(base, "confirmed_send_missing");
  if (!remote.id || !giniSkuKey(remote.sku)) return uncertain(base, "confirmed_send_unverified");
  if (remote.id !== storedId) return uncertain(base, "confirmed_send_id_mismatch");
  if (giniSkuKey(remote.sku) !== giniSkuKey(ctx.sku)) return uncertain(base, "confirmed_send_sku_mismatch");
  if (confirmed.productId && ctx.productId && String(confirmed.productId) !== ctx.productId) {
    return uncertain(base, "confirmed_sku_mismatch");
  }
  if (confirmed.sku && giniSkuKey(confirmed.sku) !== giniSkuKey(ctx.sku)) return uncertain(base, "confirmed_sku_mismatch");

  const saved = source.confirmedPayload;
  const current = source.currentPayload;
  if (!saved || !current) return uncertain(base, "confirmed_fields_missing");
  const savedHash = String(confirmed.payloadHash || "");
  if (!savedHash || savedHash !== giniPayloadHash(saved)) return uncertain(base, "confirmed_hash_missing");

  const savedPrice = stableGiniPrice(confirmed.price);
  const payloadPrice = stableGiniPrice(saved.price);
  const currentPrice = stableGiniPrice(current.price);
  const savedQuantity = whole(confirmed.quantity, 0);
  const payloadQuantity = whole(saved.quantity, 0);
  const currentQuantity = whole(current.quantity, 0);
  if (savedPrice == null || payloadPrice == null || currentPrice == null) return blocked(base, "invalid_price");
  if (savedQuantity == null || payloadQuantity == null || currentQuantity == null) return blocked(base, "invalid_quantity");
  if (payloadPrice !== savedPrice || payloadQuantity !== savedQuantity) return uncertain(base, "confirmed_fields_missing");

  const priced = commissionedPrice(source);
  if (!priced.ok) return blocked(base, priced.code);
  if (priced.price != null && currentPrice !== priced.price) return blocked(base, "invalid_price");

  const drift = nonTargetDrift(saved, current) || liveDrift(source.found, saved);
  if (drift) return blocked(base, drift);
  const mapped = mappingAgrees(mapping, current);
  if (mapped) return blocked(base, mapped);
  const mapCode = mappingProblem(mapping);
  if (mapCode === "missing_mapping") return finish({ ...base, classification: "MISSING_MAPPING", code: mapCode });
  if (mapCode) return blocked(base, mapCode);

  const baseline = liveBaseline(source.found, confirmed);
  if (baseline) return uncertain(base, baseline);

  const explained = explainGiniPriceQuantityChange({
    savedHash,
    currentPayload: plainCopy(current),
    savedPrice,
    savedQuantity,
  });
  if (explained.code === "invalid_price" || explained.code === "invalid_quantity") return blocked(base, explained.code);
  if (explained.code === "unchanged") {
    return finish({
      ...base,
      classification: "VERIFIED_LINKED_UNCHANGED",
      code: "local_payload_hash_matches",
      confirmFullHash: true,
    });
  }
  if (!explained.ok || !explained.changes?.length) {
    return blocked(base, explained.code || "unsupported_field_change", {
      unresolvedFields: unresolvedPayloadFields(plainCopy(saved), plainCopy(current)).filter((field) => field !== "payload"),
    });
  }
  const classification = deltaClass(explained.changes);
  if (!classification) return blocked(base, "unsupported_field_change");
  const unresolvedFields = explained.confirmFullHash === true
    ? []
    : unresolvedPayloadFields(plainCopy(saved), plainCopy(current)).filter((field) => !["price", "quantity", "payload"].includes(field));
  return finish({
    ...base,
    classification,
    code: explained.confirmFullHash === true ? classification.toLowerCase() : "unsynced_fields_remain",
    changeKind: classification === "PRICE_AND_QUANTITY_DELTA" ? "price_and_quantity" : classification === "PRICE_DELTA" ? "price" : "quantity",
    proposedPartialUpdate: Object.fromEntries(explained.changes.map((change) => [change.field, Number(change.new)])),
    proposedRawBody: giniPartialUpdateBody(explained.changes),
    confirmFullHash: explained.confirmFullHash === true,
    unresolvedFields,
  });
}

function createDecision(ctx, source, mapping) {
  const remote = remoteEvidence(source.found);
  const observed = remote.kind === "present" ? remote.id : "";
  const base = { ...ctx, giniProductId: "", observedGiniProductId: observed };
  const blockers = blockerSet(source);
  if (source.inactive === true || blockers.has("product_inactive")) return blocked(base, "product_inactive");
  if (blockers.has("price_needs_review")) return blocked(base, "price_needs_review");
  if (blockers.has("gini_variant_mapping_required") || source.flow === "variant") return blocked(base, "variant_sync_not_in_scope");
  const mapCode = mappingProblem(mapping);
  if (mapCode === "missing_mapping") return finish({ ...base, classification: "MISSING_MAPPING", code: mapCode });
  if (mapCode) return blocked(base, mapCode);
  if (!mapping) return uncertain(base, "mapping_unverified");
  const current = source.currentPayload;
  const priced = commissionedPrice(source);
  if (!priced.ok) return blocked(base, priced.code);
  const price = stableGiniPrice(current?.price);
  const quantity = whole(current?.quantity, 0);
  if (price == null) return blocked(base, "invalid_price");
  if (quantity == null) return blocked(base, "invalid_quantity");
  if (priced.price != null && price !== priced.price) return blocked(base, "invalid_price");
  const mapped = mappingAgrees(mapping, current);
  if (mapped) return blocked(base, mapped);
  if (!giniVisibilityToken(current?.is_visible)) return blocked(base, "visibility_unreadable");
  if (!idToken(current?.category_id)) return blocked(base, "category_unreadable");
  if (!idToken(current?.subcategory_id)) return blocked(base, "subcategory_unreadable");
  if (!Array.isArray(current?.images) || current.images.length < 1) return blocked(base, "missing_image");
  const owners = source.duplicateProductIds || source.plan?.duplicateProductIds;
  if (!Array.isArray(owners)) return uncertain(base, "ownership_unverified");
  if (blockers.has("gini_lookup_failed")) return uncertain(base, "lookup_evidence_missing");
  if (remote.kind === "present") return blocked({ ...base, observedGiniProductId: observed }, "existing_gini_product");
  if (remote.kind !== "absent") return uncertain(base, "lookup_evidence_missing");
  return finish({ ...base, classification: "REQUIRES_CREATE", code: "verified_remote_absence", confirmFullHash: false });
}

/**
 * Classify one simple product for a future price/stock sync.
 * SKU 11819 is decided before remote evidence is read.
 * @param {object} [input]
 */
export function classifyGiniPriceStockEligibility(input = {}) {
  const source = input && typeof input === "object" ? input : {};
  const sku = normalizeGiniItemCode(source.sku ?? source.currentPayload?.sku ?? source.plan?.sku ?? source.confirmed?.sku ?? "");
  const productId = String(source.productId ?? source.confirmed?.productId ?? source.plan?.productId ?? "").trim();
  if (isBlockedCreatePilot(sku, productId)) {
    return uncertain({ sku, productId }, "create_pilot_refused");
  }

  const ctx = { sku, productId };
  if (source.unresolvedClaim === true) return uncertain(ctx, "unresolved_claim");
  if (source.openUncertainWrite === true) return uncertain(ctx, "update_uncertain");
  if (source.updateInProgress === true) return uncertain(ctx, "update_in_progress");

  const frozen = frozenPinCode(source, sku, productId);
  if (frozen) return blocked(ctx, frozen);
  if (!sku) return blocked(ctx, "missing_sku");
  if (isUnresolvedHistoricalGiniSku(sku)) return blocked(ctx, "historical_sku_unresolved");
  if (isGiniHistoricalHoldSku(sku)) return blocked(ctx, "historical_sku_hold");

  const owned = ownershipCode(source, sku, productId);
  if (owned) return finish({ ...ctx, classification: "OWNERSHIP_CONFLICT", code: owned });
  if (source.flow === "variant" || blockerSet(source).has("gini_variant_mapping_required")) {
    return blocked(ctx, "variant_sync_not_in_scope");
  }
  if (source.inactive === true || blockerSet(source).has("product_inactive")) return blocked(ctx, "product_inactive");
  if (source.imageHold === true) return blocked(ctx, "image_pending_verification");

  const mapping = resolvedMapping(source);
  const linked = linkedDecision(ctx, source, mapping);
  if (linked) return linked;
  return createDecision(ctx, source, mapping);
}

/** The classifier never turns a gate, latch, pin, or preview into permission to write. */
export function priceStockEligibilityAuthorizesWrites() {
  return false;
}
