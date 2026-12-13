import crypto from "crypto";
import { giniPayloadHash } from "./giniSyncEvaluate.js";
import { GINI_PRODUCTS_PATH, giniSkuKey, normalizeGiniItemCode } from "./giniSyncOnePlan.js";

/**
 * Verified from the GINI Merchant API product docs and the official
 * "Gini API v2 - Third Party" Postman collection:
 * PUT /api/v2.0/third-party/products/{sku} is a partial JSON update.
 * Every documented field is optional. {sku} resolves a SKU or a numeric id.
 * JSON requests sign METHOD + PATH + "?" + the exact raw body + TIMESTAMP.
 * Price and quantity stay on a signed JSON PUT.
 * One image replacement is a separate multipart POST signed as version 2:
 * _method=PUT, delete_images[] is the exact live image URL, and images[] is one file.
 * Success for a field update is HTTP 200 with data.id and data.sku. There is no Idempotency-Key.
 */
export const GINI_PRODUCT_UPDATE_METHOD = "PUT";
export const GINI_PRODUCT_UPDATE_CONTENT_TYPE = "application/json";
export const GINI_CHANGED_PREVIEW_TTL_MS = 30 * 60 * 1000;
export const GINI_PUT_DOCUMENTED_FIELDS = Object.freeze([
  "name",
  "sku",
  "description",
  "price",
  "security_stock",
  "quantity",
  "category_id",
  "subcategory_id",
  "is_visible",
  "is_installments",
  "months",
  "is_gini_partner",
  "tags",
  "options",
  "images",
  "delete_images",
]);
export const GINI_CHANGED_SYNC_FIELDS = Object.freeze(["price", "quantity"]);
/** The completed 1035-BLUE pilot. It is not an allowlist entry and cannot be sent again. */
export const GINI_HISTORICAL_PILOT_UPDATE = Object.freeze({
  sku: "1035-BLUE",
  productId: "6adcf9b39dedbaa3dd56914a",
  giniProductId: "602394",
  confirmedPrice: 2250,
  plannedPrice: 2500,
  quantity: 20,
  body: '{"price":2500}',
});
/** WK101AI failed full-hash confirmation. It is not an allowlist entry and cannot be sent. */
export const GINI_BLOCKED_PILOT_UPDATE = Object.freeze({
  sku: "WK101AI---WK1100GR",
  productId: "6aae476f023c0be610d48027",
  giniProductId: "575912",
  confirmedPrice: 78500,
  plannedPrice: 92250,
  quantity: 4,
  body: '{"price":92250}',
});
/**
 * NJ---138 was updated and confirmed. It is not an allowlist entry,
 * and this record permanently refuses another preview or PUT.
 */
export const GINI_COMPLETED_PILOT_UPDATE = Object.freeze({
  sku: "NJ---138",
  productId: "6ac1f5e7d59261fbdd381673",
  giniProductId: "577951",
  confirmedPrice: 9500,
  plannedPrice: 10000,
  quantity: 10,
  body: '{"price":10000}',
});
/**
 * TSF01PBEU was updated and confirmed at 381000.
 * This object is not an allowlist entry. A later allowlist change cannot remove it.
 */
export const GINI_COMPLETED_TSF01_UPDATE = Object.freeze({
  sku: "TSF01PBEU",
  productId: "6ad7963ddd26f959d462f8bd",
  giniProductId: "599058",
  confirmedPrice: 381000,
  quantity: 10,
  body: '{"price":381000}',
});
/** Finished pilots. Neither record is taken from the active allowlist. */
export const GINI_COMPLETED_PILOT_UPDATES = Object.freeze([
  GINI_COMPLETED_PILOT_UPDATE,
  GINI_COMPLETED_TSF01_UPDATE,
]);
/** Exactly one active price-only pilot. Adding another entry is a new approval. */
export const GINI_PILOT_ALLOWLIST = Object.freeze([
  Object.freeze({
    sku: "TSF01PBEU",
    productId: "6ad7963ddd26f959d462f8bd",
    giniProductId: "599058",
    confirmedPrice: 303250,
    plannedPrice: 381000,
    quantity: 10,
    categoryId: "9",
    subcategoryId: "21",
    body: '{"price":381000}',
  }),
]);
export const GINI_PILOT_UPDATE = GINI_PILOT_ALLOWLIST[0];
export const GINI_PILOT_UPDATE_BODY = GINI_PILOT_UPDATE.body;
/**
 * The locked price-only pilot. It is not replaced by the price-and-quantity pilot.
 * This prepares one price change. It does not turn write gates on and does not send.
 * A completed pilot cannot be approved by filling this in: replay protection still refuses it.
 * quantity stays null so the PUT body omits quantity.
 * giniProductId, confirmedPrice, expectedQuantity, and expectedVisibility are read from the signed GET.
 * They are not sent, and another remote id cannot replace giniProductId.
 */
export const GINI_APPROVED_UPDATE_PIN = Object.freeze({
  sku: "(TMODELT364GF01)",
  productId: "6ad097eb9361aa64a9bfe3de",
  giniProductId: "595503",
  confirmedPrice: 29000,
  price: 27000,
  quantity: null,
  expectedQuantity: 1,
  expectedVisibility: 0,
});

let approvedUpdatePinOverride;

export function giniApprovedUpdatePin() {
  return approvedUpdatePinOverride === undefined ? GINI_APPROVED_UPDATE_PIN : approvedUpdatePinOverride;
}

export function setGiniApprovedUpdatePinForTests(pin) {
  approvedUpdatePinOverride = pin == null ? GINI_APPROVED_UPDATE_PIN : pin;
}

export function resetGiniApprovedUpdatePinForTests() {
  approvedUpdatePinOverride = undefined;
}

export function giniVisibilityToken(value) {
  if (value === 0 || value === "0" || value === false) return "0";
  if (value === 1 || value === "1" || value === true) return "1";
  return "";
}

/** One explicit simple-product approval. An empty pin approves nothing. */
export function describeApprovedUpdatePin(pin = giniApprovedUpdatePin()) {
  const sku = normalizeGiniItemCode(pin?.sku || "");
  const productId = String(pin?.productId || "").trim();
  let price = null;
  let quantity = null;
  let invalid = false;
  if (pin?.price != null && pin.price !== "") {
    price = Number(pin.price);
    if (!Number.isInteger(price) || price < 1) invalid = true;
  }
  if (pin?.quantity != null && pin.quantity !== "") {
    quantity = Number(pin.quantity);
    if (!Number.isInteger(quantity) || quantity < 0) invalid = true;
  }
  const approved = Boolean(sku && productId && !invalid && (price != null || quantity != null));
  return {
    sku: approved ? sku : sku,
    productId,
    price: invalid ? null : price,
    quantity: invalid ? null : quantity,
    approved,
  };
}

/**
 * Changes allowed for the approved pin. Old values come from the live product.
 * Category, the historical confirmed price, and the full payload hash are not consulted.
 */
export function giniApprovedPinChanges(pin, live) {
  const described = describeApprovedUpdatePin(pin);
  if (!described.approved) return { ok: false, code: "pilot_sku_not_allowed", changes: [], rawBody: "" };
  const livePrice = Number(live?.price);
  const liveQuantity = Number(live?.quantity);
  if (!Number.isInteger(livePrice) || livePrice < 0 || !Number.isInteger(liveQuantity) || liveQuantity < 0) {
    return { ok: false, code: "confirmed_send_unverified", changes: [], rawBody: "" };
  }
  const changes = [];
  if (described.price != null && described.price !== livePrice) {
    changes.push({ field: "price", old: livePrice, new: described.price });
  }
  if (described.quantity != null && described.quantity !== liveQuantity) {
    changes.push({ field: "quantity", old: liveQuantity, new: described.quantity });
  }
  if (!changes.length) return { ok: false, code: "pilot_change_rejected", changes: [], rawBody: "" };
  const rawBody = giniPartialUpdateBody(changes);
  if (rawBody.includes("is_visible")) return { ok: false, code: "visibility_write_blocked", changes: [], rawBody: "" };
  return { ok: true, code: "", changes, rawBody };
}

/**
 * Strict identity for the approved price pin only.
 * A test pin without this frozen object keeps the older sender.
 * The path is the numeric remote id. The body is the price field alone.
 */
export function approvedPinRemoteContract(pin = giniApprovedUpdatePin()) {
  if (pin !== GINI_APPROVED_UPDATE_PIN) return null;
  const described = describeApprovedUpdatePin(pin);
  const id = pin.giniProductId;
  const path = typeof id === "string" && /^[0-9]+$/.test(id) ? `${GINI_PRODUCTS_PATH}/${id}` : "";
  const rawBody = "{\"price\":27000}";
  const ok = described.approved
    && described.sku === pin.sku
    && described.productId === pin.productId
    && described.price === 27000
    && described.quantity == null
    && id === "595503"
    && path === `${GINI_PRODUCTS_PATH}/595503`
    && pin.confirmedPrice === 29000
    && pin.expectedQuantity === 1
    && pin.expectedVisibility === 0
    && rawBody === "{\"price\":27000}";
  if (!ok) return { ok: false };
  return {
    ok: true,
    sku: pin.sku,
    productId: pin.productId,
    giniProductId: id,
    confirmedPrice: pin.confirmedPrice,
    plannedPrice: 27000,
    expectedQuantity: pin.expectedQuantity,
    expectedVisibility: pin.expectedVisibility,
    rawBody,
    path,
  };
}

/**
 * The only price-and-quantity pilot. Visibility is not stored here:
 * the sender reads it from the pre-PUT GET and must not write it.
 */
export const GINI_PRICE_QUANTITY_UPDATE_BODY = "{\"price\":51000,\"quantity\":7}";
export const GINI_APPROVED_PRICE_QUANTITY_PIN = Object.freeze({
  sku: "ZJP00.000BK",
  productId: "6aae476f023c0be610d48024",
  giniProductId: "570278",
  currentPrice: 43250,
  currentQuantity: 10,
  price: 51000,
  quantity: 7,
});

export function approvedPriceQuantityContract(pin = GINI_APPROVED_PRICE_QUANTITY_PIN) {
  if (pin !== GINI_APPROVED_PRICE_QUANTITY_PIN) return null;
  const id = pin.giniProductId;
  const path = typeof id === "string" && /^[0-9]+$/.test(id) ? `${GINI_PRODUCTS_PATH}/${id}` : "";
  const changes = [
    { field: "price", old: pin.currentPrice, new: pin.price },
    { field: "quantity", old: pin.currentQuantity, new: pin.quantity },
  ];
  const rawBody = giniPartialUpdateBody(changes);
  const ok = pin.sku === "ZJP00.000BK"
    && pin.productId === "6aae476f023c0be610d48024"
    && id === "570278"
    && path === `${GINI_PRODUCTS_PATH}/570278`
    && pin.currentPrice === 43250
    && pin.currentQuantity === 10
    && pin.price === 51000
    && pin.quantity === 7
    && rawBody === GINI_PRICE_QUANTITY_UPDATE_BODY
    && rawBody === "{\"price\":51000,\"quantity\":7}"
    && !rawBody.includes("is_visible")
    && !Object.hasOwn(pin, "expectedVisibility");
  if (!ok) return { ok: false };
  return {
    ok: true,
    sku: pin.sku,
    productId: pin.productId,
    giniProductId: id,
    currentPrice: pin.currentPrice,
    currentQuantity: pin.currentQuantity,
    price: pin.price,
    quantity: pin.quantity,
    changes,
    rawBody,
    path,
  };
}

/**
 * One product object from a GINI GET or PUT response.
 * The Merchant API and the third-party collection return HTTP 200 with data as an object.
 * Live readers use data.id, data.sku, data.price, data.quantity, and data.is_visible.
 * stock is not quantity. isVisible is not is_visible. A missing field is not turned into 0.
 */
export function readGiniProductSnapshot(response) {
  if (!response || response.edgeBlocked) return { ok: false, code: "gini_edge_blocked" };
  if (response.status === 404) return { ok: false, code: "confirmed_send_missing" };
  if (response.status === 401 || response.status === 403) return { ok: false, code: "auth_failed" };
  if (response.status === 429) return { ok: false, code: "rate_limited" };
  if (response.status !== 200) return { ok: false, code: "pilot_live_unverified" };
  const data = response.json?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, code: "pilot_live_unverified" };
  for (const field of ["id", "sku", "price", "quantity", "is_visible"]) {
    if (!Object.hasOwn(data, field)) return { ok: false, code: "pilot_live_unverified" };
  }
  let giniProductId = "";
  if (typeof data.id === "number" && Number.isInteger(data.id) && data.id >= 0) giniProductId = String(data.id);
  else if (typeof data.id === "string" && /^[0-9]+$/.test(data.id)) giniProductId = data.id;
  else return { ok: false, code: "pilot_live_unverified" };
  if (typeof data.sku !== "string" || data.sku.length === 0) return { ok: false, code: "pilot_live_unverified" };
  if (typeof data.price !== "number" || !Number.isInteger(data.price)) return { ok: false, code: "pilot_live_unverified" };
  if (typeof data.quantity !== "number" || !Number.isInteger(data.quantity) || data.quantity < 0) {
    return { ok: false, code: "pilot_live_unverified" };
  }
  if (data.is_visible !== 0 && data.is_visible !== 1) return { ok: false, code: "pilot_live_unverified" };
  return {
    ok: true,
    giniProductId,
    sku: data.sku,
    price: data.price,
    quantity: data.quantity,
    isVisible: data.is_visible,
  };
}

export function pinnedProductMismatch(snapshot, expected) {
  if (snapshot?.giniProductId !== expected.giniProductId) return "pilot_live_id_mismatch";
  if (snapshot?.sku !== expected.sku) return "pilot_live_sku_mismatch";
  if (snapshot?.price !== expected.price) return "pilot_live_price_mismatch";
  if (snapshot?.quantity !== expected.quantity) return "pilot_live_quantity_mismatch";
  if (snapshot?.isVisible !== expected.isVisible) return "pilot_live_visibility_mismatch";
  return "";
}
export const GINI_IMAGE_LIMIT = 10;
export const GINI_IMAGE_REPLACEMENT_METHOD = "POST";
export const GINI_IMAGE_FORM_METHOD = "PUT";

export function giniImageWritesEnabled() {
  return process.env.GINI_IMAGE_WRITES_ENABLED === "true" && process.env.GINI_ALLOW_LIVE_IMAGE_WRITES === "true";
}

export function giniProductUpdatePath(sku) {
  const normalized = normalizeGiniItemCode(sku);
  return `${GINI_PRODUCTS_PATH}/${encodeURIComponent(normalized)}`;
}

export function giniPartialUpdateBody(changes) {
  const ordered = {};
  for (const field of GINI_CHANGED_SYNC_FIELDS) {
    const change = (changes || []).find((item) => item?.field === field);
    if (!change) continue;
    ordered[field] = Number(change.new);
  }
  return JSON.stringify(ordered);
}

export function giniPartialUpdateKeys(rawBody) {
  const parsed = JSON.parse(rawBody);
  return Object.keys(parsed);
}

/**
 * Price and quantity eligibility is field-level.
 * The full payload hash advances only when restoring those two fields reproduces
 * the confirmed hash. A price or quantity difference beside an image change, or
 * any other unsynced field, can still be sent alone. confirmFullHash stays false
 * so the stored hash cannot hide the remaining difference.
 */
export function explainGiniPriceQuantityChange({ savedHash, currentPayload, savedPrice, savedQuantity } = {}) {
  const currentHash = giniPayloadHash(currentPayload);
  const previousHash = String(savedHash || "");
  const empty = { ok: false, changes: [], currentHash, nextHash: "", confirmFullHash: false, previousHash };
  if (!currentHash || !previousHash) {
    return { ...empty, code: "confirmed_hash_missing" };
  }
  if (savedPrice == null || savedQuantity == null) {
    return { ...empty, code: "confirmed_fields_missing" };
  }
  const oldPrice = Number(savedPrice);
  const oldQuantity = Number(savedQuantity);
  if (!Number.isInteger(oldPrice) || !Number.isInteger(oldQuantity) || oldQuantity < 0) {
    return { ...empty, code: "confirmed_fields_missing" };
  }
  const nextPrice = Number(currentPayload?.price);
  const nextQuantity = Number(currentPayload?.quantity);
  const priceValid = Number.isInteger(nextPrice) && nextPrice >= 1;
  const quantityValid = Number.isInteger(nextQuantity) && nextQuantity >= 0;
  const restored = { ...currentPayload, price: oldPrice, quantity: oldQuantity };
  const hashExplained = giniPayloadHash(restored) === previousHash;
  if (!priceValid) return { ...empty, code: hashExplained ? "invalid_price" : "unsupported_field_change" };
  if (!quantityValid) return { ...empty, code: hashExplained ? "invalid_quantity" : "unsupported_field_change" };
  const changes = [];
  if (nextPrice !== oldPrice) changes.push({ field: "price", old: oldPrice, new: nextPrice });
  if (nextQuantity !== oldQuantity) changes.push({ field: "quantity", old: oldQuantity, new: nextQuantity });
  if (!hashExplained && !changes.length) return { ...empty, code: "unsupported_field_change" };
  if (!changes.length) return { ...empty, code: "unchanged", nextHash: currentHash };
  return {
    ok: true,
    code: hashExplained ? "" : "unsynced_fields_remain",
    changes,
    currentHash,
    nextHash: hashExplained ? currentHash : "",
    previousHash,
    confirmFullHash: hashExplained,
  };
}

export function giniHistoricalPilotReplay(sku) {
  return normalizeGiniItemCode(sku) === GINI_HISTORICAL_PILOT_UPDATE.sku;
}

/** True when any identifier of a finished pilot is presented again. */
export function giniCompletedPilotReplay(value = "") {
  const sku = typeof value === "string" ? value : value?.sku;
  const productId = typeof value === "string" ? "" : String(value?.productId || "");
  const giniProductId = typeof value === "string" ? "" : String(value?.giniProductId || "");
  const skuKey = giniSkuKey(sku);
  return GINI_COMPLETED_PILOT_UPDATES.some((item) => {
    const skuMatch = Boolean(skuKey) && skuKey === giniSkuKey(item.sku);
    const productMatch = Boolean(productId) && productMatchId(productId, item.productId);
    const giniMatch = Boolean(giniProductId) && giniProductId === String(item.giniProductId || "");
    return skuMatch || productMatch || giniMatch;
  });
}

function productMatchId(left, right) {
  return String(left || "") === String(right || "");
}

export function giniBlockedPilotReplay(value = "") {
  const sku = typeof value === "string" ? value : value?.sku;
  const productId = typeof value === "string" ? "" : value?.productId;
  const giniProductId = typeof value === "string" ? "" : value?.giniProductId;
  return normalizeGiniItemCode(sku) === GINI_BLOCKED_PILOT_UPDATE.sku
    || String(productId || "") === GINI_BLOCKED_PILOT_UPDATE.productId
    || String(giniProductId || "") === GINI_BLOCKED_PILOT_UPDATE.giniProductId;
}

/**
 * Replay refusal for the finished and blocked pilots.
 * This does not consult pilotLock. Any one matching identifier is enough.
 */
export function giniPilotReplayRefusal(value = "") {
  const sku = typeof value === "string" ? value : value?.sku;
  const productId = typeof value === "string" ? "" : value?.productId;
  const giniProductId = typeof value === "string" ? "" : value?.giniProductId;
  const historical = GINI_HISTORICAL_PILOT_UPDATE;
  const historicalProduct = Boolean(String(productId || "")) && String(productId) === historical.productId;
  const historicalGini = Boolean(String(giniProductId || "")) && String(giniProductId) === historical.giniProductId;
  if (giniHistoricalPilotReplay(sku) || historicalProduct || historicalGini) return "historical_pilot_replay_refused";
  if (giniBlockedPilotReplay({ sku, productId, giniProductId })) return "blocked_pilot_replay_refused";
  if (giniCompletedPilotReplay({ sku, productId, giniProductId })) return "completed_pilot_replay_refused";
  return "";
}

function categoryToken(value) {
  if (value == null || typeof value === "object") return { id: "", known: false };
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return { id: "", known: false };
  return { id: text, known: true };
}

/** Category ids from one direct product payload. Objects and non-numeric values are unreadable. */
export function giniLiveCategoryFields(data) {
  const category = categoryToken(data?.category_id ?? data?.category?.id);
  const subcategory = categoryToken(data?.subcategory_id ?? data?.subcategory?.id);
  return {
    categoryId: category.id,
    subcategoryId: subcategory.id,
    categoryKnown: category.known,
    subcategoryKnown: subcategory.known,
  };
}

/** Live category compared with one saved mapping. This does not apply the pilot pin. */
export function giniMappedCategoryViolation(live, saved = {}) {
  const savedCategory = categoryToken(saved.categoryId);
  const savedSubcategory = categoryToken(saved.subcategoryId);
  if (!savedCategory.known || !savedSubcategory.known) return "pilot_mapping_unconfigured";
  if (live?.categoryKnown !== true || live?.subcategoryKnown !== true) return "pilot_live_category_missing";
  if (String(live.categoryId) !== savedCategory.id) return "pilot_live_category_mismatch";
  if (String(live.subcategoryId) !== savedSubcategory.id) return "pilot_live_subcategory_mismatch";
  return "";
}

/**
 * The active pilot is pinned to category 9 and subcategory 21.
 * The saved mapping and the live product must each equal that pin.
 * A pair that drifts together to any other ids is refused.
 */
export function giniPilotLiveCategoryViolation(live, saved = {}) {
  const requiredCategory = categoryToken(GINI_PILOT_UPDATE.categoryId);
  const requiredSubcategory = categoryToken(GINI_PILOT_UPDATE.subcategoryId);
  const savedCategory = categoryToken(saved.categoryId);
  const savedSubcategory = categoryToken(saved.subcategoryId);
  if (!requiredCategory.known || !requiredSubcategory.known) return "pilot_mapping_unconfigured";
  if (!savedCategory.known || !savedSubcategory.known) return "pilot_mapping_unconfigured";
  if (savedCategory.id !== requiredCategory.id) return "pilot_live_category_mismatch";
  if (savedSubcategory.id !== requiredSubcategory.id) return "pilot_live_subcategory_mismatch";
  if (live?.categoryKnown !== true || live?.subcategoryKnown !== true) return "pilot_live_category_missing";
  if (String(live.categoryId) !== requiredCategory.id) return "pilot_live_category_mismatch";
  if (String(live.subcategoryId) !== requiredSubcategory.id) return "pilot_live_subcategory_mismatch";
  return "";
}

export function giniPilotUpdateViolation({ sku, productId, giniProductId, changes, rawBody, live, categoryId, subcategoryId } = {}) {
  const target = GINI_PILOT_UPDATE;
  const replay = giniPilotReplayRefusal({ sku, productId, giniProductId });
  if (replay) return replay;
  if (normalizeGiniItemCode(sku) !== target.sku) return "pilot_sku_not_allowed";
  if (String(productId || "") !== target.productId) return "pilot_product_not_allowed";
  if (String(giniProductId || "") !== target.giniProductId) return "pilot_gini_id_not_allowed";
  if (!sameUpdateChanges(changes, [{ field: "price", old: target.confirmedPrice, new: target.plannedPrice }])) {
    return "pilot_change_rejected";
  }
  if (String(rawBody || "") !== GINI_PILOT_UPDATE_BODY) return "pilot_body_rejected";
  if (!live || live.state !== "found") return "pilot_live_unverified";
  if (String(live.giniProductId || "") !== target.giniProductId) return "pilot_live_id_mismatch";
  if (normalizeGiniItemCode(live.sku) !== target.sku) return "pilot_live_sku_mismatch";
  if (live.priceKnown !== true || Number(live.price) !== target.confirmedPrice) return "pilot_live_price_mismatch";
  if (live.quantityKnown !== true || Number(live.quantity) !== target.quantity) return "pilot_live_quantity_mismatch";
  return giniPilotLiveCategoryViolation(live, { categoryId, subcategoryId });
}

export function sameUpdateChanges(left, right) {
  const normalize = (changes) =>
    GINI_CHANGED_SYNC_FIELDS.map((field) => (changes || []).find((item) => item?.field === field))
      .filter(Boolean)
      .map((item) => ({ field: item.field, old: Number(item.old), new: Number(item.new) }));
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

export function giniChangedPreviewSignature(rows) {
  const stable = [...(rows || [])]
    .map((row) => ({
      sku: String(row?.sku || ""),
      classification: String(row?.classification || ""),
      giniProductId: String(row?.giniProductId || ""),
      savedHash: String(row?.savedHash || ""),
      currentHash: String(row?.currentHash || ""),
      updateEligible: row?.updateEligible === true,
      updateChanges: (row?.updateChanges || []).map((change) => ({
        field: change.field,
        old: Number(change.old),
        new: Number(change.new),
      })),
    }))
    .sort((left, right) => left.sku.localeCompare(right.sku));
  return crypto.createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function storedImageCount(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) return null;
  return number;
}

function imageUrlList(values) {
  if (!Array.isArray(values)) return null;
  return values
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (item && typeof item === "object") return String(item.url || "").trim();
      return "";
    })
    .filter(Boolean);
}

function fingerprintMap(urls, fingerprints) {
  if (!Array.isArray(fingerprints) || fingerprints.length !== urls.length) return null;
  const mapped = new Map();
  for (let index = 0; index < urls.length; index += 1) {
    const fingerprint = String(fingerprints[index] || "").trim();
    if (!fingerprint) return null;
    mapped.set(urls[index], fingerprint);
  }
  return mapped;
}

function countUrls(urls) {
  const counts = new Map();
  for (const url of urls) counts.set(url, (counts.get(url) || 0) + 1);
  return counts;
}

/**
 * Image diff for Changed Preview.
 * A missing saved URL list or fingerprint is reported as unverified.
 * A matching URL is not treated as proof that the file bytes are unchanged.
 * Image count never creates a one-to-one replacement pair.
 */
export function assessGiniImageChange({
  savedImageCount = null,
  currentImageUrls = [],
  savedImageUrls = null,
  savedContentFingerprints = null,
  currentContentFingerprints = null,
  hashExplainedByPriceQuantity = false,
  remoteImageUrls = null,
  liveImageUrls = null,
} = {}) {
  const currentImages = imageUrlList(currentImageUrls) || [];
  const savedImages = imageUrlList(savedImageUrls);
  const savedCount = storedImageCount(savedImageCount);
  const remoteConflict = Array.isArray(remoteImageUrls);
  const liveImages = imageUrlList(liveImageUrls);
  const base = {
    imageWriteSupported: false,
    imagePairInferred: false,
    historicalImageBaseline: Boolean(savedImages),
    byteChangesDetectable: false,
    orderSupported: false,
    contentVerified: false,
    contentFingerprinted: false,
    remoteConflict,
    remoteImages: liveImages || [],
    previousImages: [],
    currentImages,
    added: [],
    removed: [],
    replaced: [],
    orderChanged: false,
    savedImageCount: savedCount,
    currentImageCount: currentImages.length,
  };
  if (!savedImages) {
    const countChanged = savedCount != null && savedCount !== currentImages.length;
    let status = "baseline_missing";
    if (savedCount != null && countChanged) status = "count_changed_unverified";
    else if (savedCount != null && hashExplainedByPriceQuantity) status = "urls_match_content_unverified";
    else if (savedCount != null) status = "unattributed_unverified";
    const selectionRequired = status !== "urls_match_content_unverified";
    return {
      ...base,
      status,
      selectionRequired,
      verificationNeeded: selectionRequired || remoteConflict,
    };
  }
  const savedPrints = fingerprintMap(savedImages, savedContentFingerprints);
  const currentPrints = fingerprintMap(currentImages, currentContentFingerprints);
  const contentFingerprinted = Boolean(savedPrints && currentPrints);
  const savedCounts = countUrls(savedImages);
  const currentCounts = countUrls(currentImages);
  const added = [];
  const removed = [];
  for (const [url, count] of currentCounts) {
    const extra = count - (savedCounts.get(url) || 0);
    for (let index = 0; index < extra; index += 1) added.push(url);
  }
  for (const [url, count] of savedCounts) {
    const extra = count - (currentCounts.get(url) || 0);
    for (let index = 0; index < extra; index += 1) removed.push(url);
  }
  const replaced = [];
  if (contentFingerprinted) {
    for (const url of savedPrints.keys()) {
      if (!currentPrints.has(url) || savedPrints.get(url) === currentPrints.get(url)) continue;
      replaced.push({
        url,
        previousFingerprint: savedPrints.get(url),
        nextFingerprint: currentPrints.get(url),
      });
    }
  }
  const orderChanged = added.length === 0 && removed.length === 0 && savedImages.join("\n") !== currentImages.join("\n");
  let status = "unchanged_urls";
  if (added.length && removed.length) status = "replaced_urls";
  else if (added.length) status = "added";
  else if (removed.length) status = "removed";
  else if (replaced.length) status = "content_changed";
  else if (orderChanged) status = "order_changed";
  else if (!contentFingerprinted) status = "urls_match_content_unverified";
  const contentVerified = contentFingerprinted && status === "unchanged_urls";
  const selectionRequired = status === "added" || status === "removed" || status === "replaced_urls" || status === "content_changed";
  return {
    ...base,
    byteChangesDetectable: contentFingerprinted,
    status,
    selectionRequired,
    verificationNeeded: remoteConflict || selectionRequired,
    contentFingerprinted,
    contentVerified,
    previousImages: savedImages,
    added,
    removed,
    replaced,
    orderChanged,
  };
}

/**
 * An image replacement may be sent only when the confirmed price and quantity
 * still match. Those fields can be confirmed by their own JSON PUT without
 * moving the full payload hash. The full hash may advance only when a stored
 * image list proves that images are the only remaining difference. A missing
 * historical image list does not block an operator-selected replacement, and it
 * does not confirm the rest of the payload. Image count never chooses the pair.
 */
export function giniImageReplacementIsolation({
  savedHash,
  currentPayload,
  savedPrice,
  savedQuantity,
  savedImageUrls = null,
} = {}) {
  const currentHash = giniPayloadHash(currentPayload);
  const previousHash = String(savedHash || "");
  const oldPrice = Number(savedPrice);
  const oldQuantity = Number(savedQuantity);
  if (!currentHash || !previousHash || !Number.isInteger(oldPrice) || !Number.isInteger(oldQuantity) || oldQuantity < 0) {
    return { ok: false, block: true, confirmHash: false, code: "confirmed_fields_missing", currentHash, nextHash: "" };
  }
  if (Number(currentPayload?.price) !== oldPrice || Number(currentPayload?.quantity) !== oldQuantity) {
    return { ok: false, block: true, confirmHash: false, code: "unrelated_field_unsynced", currentHash, nextHash: "" };
  }
  const savedImages = imageUrlList(savedImageUrls);
  if (savedImages) {
    const restored = {
      ...currentPayload,
      price: oldPrice,
      quantity: oldQuantity,
      images: savedImages.map((url) => ({ url })),
    };
    if (giniPayloadHash(restored) !== previousHash) {
      return { ok: false, block: true, confirmHash: false, code: "unrelated_field_unsynced", currentHash, nextHash: "" };
    }
    if (currentHash === previousHash) {
      return { ok: false, block: true, confirmHash: false, code: "image_payload_unchanged", currentHash, nextHash: "" };
    }
    return { ok: true, block: false, confirmHash: true, code: "", currentHash, nextHash: currentHash };
  }
  if (currentHash === previousHash) {
    return { ok: false, block: true, confirmHash: false, code: "image_payload_unchanged", currentHash, nextHash: "" };
  }
  return { ok: true, block: false, confirmHash: false, code: "image_hash_not_isolated", currentHash, nextHash: "" };
}

export function classifyGiniImageReplacement({ previousImages, deleteUrl, liveImages } = {}) {
  const previous = imageUrlList(previousImages) || [];
  const live = imageUrlList(liveImages) || [];
  const target = String(deleteUrl || "").trim();
  const sameList = previous.join("\n") === live.join("\n");
  if (sameList) return { state: "not_applied", addedUrl: "" };
  const removed = previous.filter((url) => !live.includes(url));
  const added = live.filter((url) => !previous.includes(url));
  const othersKept = previous.filter((url) => url !== target).every((url) => live.includes(url));
  if (
    target &&
    !live.includes(target) &&
    othersKept &&
    removed.length === 1 &&
    removed[0] === target &&
    added.length === 1 &&
    live.length === previous.length &&
    live.length <= GINI_IMAGE_LIMIT
  ) {
    return { state: "verified", addedUrl: added[0] };
  }
  if (target && !live.includes(target) && othersKept && added.length === 0 && live.length === previous.length - 1) {
    return { state: "pending_verification", addedUrl: "" };
  }
  return { state: "uncertain", addedUrl: "" };
}
