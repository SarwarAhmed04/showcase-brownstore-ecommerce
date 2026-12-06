/**
 * Read-only sample of three local GINI update candidates.
 * Stage A selects identities. Stage B reads them only after those identities are reviewed.
 * Nothing here authorizes an update.
 */
import { giniMappingStatus } from "./giniCategoryTree.js";
import { isLocalUpdateCandidate } from "./giniChangedUpdateCandidateBreakdown.js";
import {
  classifyOwnershipCandidate,
  normalizedOwnershipDecision,
  productColorKeys,
} from "./giniChangedUpdateOwnershipVerification.js";
import { createGetOnlyPerform } from "../scripts/giniSingleSkuVerification.js";
import { giniProductUpdatePath } from "./giniProductUpdateContract.js";
import { giniSkuKey, normalizeGiniItemCode } from "./giniSyncOnePlan.js";
import { taxonomyValuesForProduct } from "./platformTaxonomy.js";

export const SAMPLE_TYPES = Object.freeze(["local_price", "local_quantity", "local_price_and_quantity"]);
export const SAMPLE_GET_LIMIT = 3;

export function classifySampleCandidate(input = {}) {
  const row = classifyOwnershipCandidate(input);
  const saved = taxonomyValuesForProduct(input.product, input.eligibility);
  return {
    ...row,
    sku: normalizeGiniItemCode(input.product?.itemCode),
    giniProductId: String(input.send?.giniProductId || "").trim(),
    categoryId: String(saved?.categoryId || "").trim(),
    subcategoryId: String(saved?.subcategoryId || "").trim(),
    oneColor: productColorKeys(input.product).size === 1,
  };
}

function wholeNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

export function passesLocalSampleGates(row, owners, parentOwner, unreadable) {
  if (!isLocalUpdateCandidate(row) || row.duplicateOwnership === "duplicate" || row.locallyBlocked === true) return false;
  if (row.multiColor === true || row.oneColor !== true) return false;
  if (!row.productId || !row.skuKey || !row.giniProductId || !row.categoryId || !row.subcategoryId) return false;
  const confirmedPrice = wholeNumber(row.confirmedPrice);
  const confirmedQuantity = wholeNumber(row.confirmedQuantity);
  const currentPrice = wholeNumber(row.currentPrice);
  const currentQuantity = wholeNumber(row.currentQuantity);
  if (confirmedPrice == null || confirmedPrice < 1 || confirmedQuantity == null || confirmedQuantity < 0) return false;
  if (currentPrice == null || currentQuantity == null || currentQuantity < 0) return false;
  if (row.candidate === "local_price" && (currentPrice === confirmedPrice || currentQuantity !== confirmedQuantity)) return false;
  if (row.candidate === "local_quantity" && (currentQuantity === confirmedQuantity || currentPrice !== confirmedPrice)) return false;
  if (row.candidate === "local_price_and_quantity" && (currentPrice === confirmedPrice || currentQuantity === confirmedQuantity)) return false;
  return normalizedOwnershipDecision(row, owners, parentOwner, { unreadable: unreadable === true }) === "unique";
}

function publicSample(row) {
  return {
    candidate: row.candidate,
    productId: String(row.productId),
    sku: row.sku,
    normalizedSku: row.skuKey,
    giniProductId: String(row.giniProductId),
    confirmedPrice: row.confirmedPrice,
    confirmedQuantity: row.confirmedQuantity,
    currentPrice: row.currentPrice,
    currentQuantity: row.currentQuantity,
    categoryId: String(row.categoryId),
    subcategoryId: String(row.subcategoryId),
  };
}

/** Lowest product id in each candidate type. A missing type fails the whole selection. */
export function selectLiveSamples(candidates, { ownersBySku = new Map(), parents = new Map(), unreadable = new Set() } = {}) {
  const buckets = new Map(SAMPLE_TYPES.map((type) => [type, []]));
  for (const row of candidates || []) {
    if (!buckets.has(row?.candidate)) continue;
    const owners = ownersBySku.get(row.skuKey) || [];
    const parentOwner = parents.get(row.skuKey) || null;
    if (!passesLocalSampleGates(row, owners, parentOwner, unreadable.has(row.skuKey))) continue;
    buckets.get(row.candidate).push(row);
  }
  const missing = SAMPLE_TYPES.filter((type) => buckets.get(type).length === 0);
  if (missing.length) {
    return { ok: false, reason: "sample_incomplete", missing, updateAuthorization: false, samples: [] };
  }
  const samples = SAMPLE_TYPES.map((type) => {
    const chosen = [...buckets.get(type)].sort((left, right) => (
      String(left.productId).localeCompare(String(right.productId)) || String(left.skuKey).localeCompare(String(right.skuKey))
    ))[0];
    return publicSample(chosen);
  });
  return { ok: true, reason: "", missing: [], updateAuthorization: false, samples };
}

export function reviewedSelectionMatches(samples, reviewed) {
  if (!Array.isArray(samples) || samples.length !== SAMPLE_TYPES.length) return false;
  if (!Array.isArray(reviewed) || reviewed.length !== SAMPLE_TYPES.length) return false;
  return SAMPLE_TYPES.every((type) => {
    const sample = samples.find((row) => row.candidate === type);
    const review = reviewed.find((row) => row.candidate === type);
    if (!sample || !review) return false;
    return sample.productId === String(review.productId || "")
      && sample.giniProductId === String(review.giniProductId || "")
      && giniSkuKey(sample.normalizedSku) === giniSkuKey(review.sku || review.normalizedSku);
  });
}

function fieldRelation(live, confirmed, current) {
  if (live == null) return "unknown";
  if (live === confirmed && live === current) return "all_match";
  if (live === confirmed) return "at_confirmed";
  if (live === current) return "at_current";
  return "drifted";
}

function sampleIdentity(sample) {
  return {
    candidate: sample.candidate,
    productId: sample.productId,
    normalizedSku: sample.normalizedSku,
    giniProductId: sample.giniProductId,
    updateAuthorization: false,
  };
}

export function compareSampleLive(sample, live) {
  const price = {
    confirmed: sample.confirmedPrice,
    current: sample.currentPrice,
    live: wholeNumber(live?.price),
  };
  const quantity = {
    confirmed: sample.confirmedQuantity,
    current: sample.currentQuantity,
    live: wholeNumber(live?.quantity),
  };
  price.relation = fieldRelation(price.live, price.confirmed, price.current);
  quantity.relation = fieldRelation(quantity.live, quantity.confirmed, quantity.current);
  const identity = sampleIdentity(sample);
  if (!live || live.state === "missing") {
    return { ...identity, outcome: "missing", identityMatched: false, categoryMatched: false, mappingStatus: "configured", price, quantity };
  }
  if (live.state !== "found") {
    return { ...identity, outcome: live.state || "unverified", identityMatched: false, categoryMatched: false, mappingStatus: "configured", price, quantity };
  }
  const identityMatched = String(live.giniProductId || "") === sample.giniProductId
    && giniSkuKey(live.sku) === giniSkuKey(sample.normalizedSku);
  const categoryMatched = String(live.categoryId ?? "").trim() === String(sample.categoryId)
    && String(live.subcategoryId ?? "").trim() === String(sample.subcategoryId);
  const unchanged = (relation) => relation === "all_match" || relation === "at_confirmed";
  const atCurrent = price.relation === "at_current" || price.relation === "all_match";
  const qtyAtCurrent = quantity.relation === "at_current" || quantity.relation === "all_match";
  let outcome = "drifted";
  if (!identityMatched) outcome = "identity_mismatch";
  else if (!categoryMatched) outcome = "category_mismatch";
  else if (atCurrent && qtyAtCurrent && (price.relation === "at_current" || quantity.relation === "at_current")) outcome = "already_matching";
  else if (
    (sample.candidate === "local_price" && price.relation === "at_confirmed" && unchanged(quantity.relation))
    || (sample.candidate === "local_quantity" && quantity.relation === "at_confirmed" && unchanged(price.relation))
    || (sample.candidate === "local_price_and_quantity" && price.relation === "at_confirmed" && quantity.relation === "at_confirmed")
  ) outcome = "at_confirmed";
  return {
    ...identity,
    outcome,
    identityMatched,
    categoryMatched,
    mappingStatus: "configured",
    liveGiniProductId: String(live.giniProductId || ""),
    liveSku: giniSkuKey(live.sku),
    liveCategoryId: String(live.categoryId ?? "").trim(),
    liveSubcategoryId: String(live.subcategoryId ?? "").trim(),
    price,
    quantity,
  };
}

export function createBoundedGetPerform(perform, limit = SAMPLE_GET_LIMIT) {
  let calls = 0;
  return async (request = {}) => {
    if (request.query || request.form || request.body || request.rawBody) {
      throw Object.assign(new Error("path_refused"), { code: "path_refused" });
    }
    calls += 1;
    if (calls > limit) throw Object.assign(new Error("gini_read_limit"), { code: "gini_read_limit" });
    return perform(request);
  };
}

function liveCategoryId(data) {
  const value = data?.category_id ?? data?.category?.id;
  return value == null ? "" : String(value).trim();
}

function liveSubcategoryId(data) {
  const value = data?.subcategory_id ?? data?.subcategory?.id;
  return value == null ? "" : String(value).trim();
}

/** One direct product GET. A 404 does not search. Auth, rate limit, and 5xx ask the caller to stop. */
export async function readSampleProduct(sku, perform) {
  const empty = { giniProductId: "", sku: "", price: null, quantity: null, categoryId: "", subcategoryId: "" };
  const guarded = createGetOnlyPerform(perform, sku);
  let response;
  try {
    response = await guarded({ method: "GET", path: giniProductUpdatePath(sku) });
  } catch (err) {
    return { state: err?.code || "error", status: Number(err?.status) || 0, stop: true, ...empty };
  }
  const status = Number(response?.status) || 0;
  if (response?.edgeBlocked || status === 401 || status === 403) {
    return { state: "auth", status, stop: true, ...empty };
  }
  if (status === 429) return { state: "rate_limited", status, stop: true, ...empty };
  if (status >= 500) return { state: "server_error", status, stop: true, ...empty };
  if (status === 404) return { state: "missing", status, stop: false, ...empty };
  const data = response?.json?.data;
  if (status !== 200 || !data || typeof data !== "object" || Array.isArray(data)) {
    return { state: "uncertain", status, stop: true, ...empty };
  }
  return {
    state: "found",
    status,
    stop: false,
    giniProductId: data.id == null ? "" : String(data.id).trim(),
    sku: data.sku == null ? "" : String(data.sku),
    price: wholeNumber(data.price),
    quantity: wholeNumber(data.quantity),
    categoryId: liveCategoryId(data),
    subcategoryId: liveSubcategoryId(data),
  };
}

/**
 * Live check for an already reviewed selection.
 * A mapping that is not configured blocks that product and does not select another.
 */
export async function verifySelectedSamples({ samples, reviewed, categories, readProduct }) {
  const refused = { ok: false, updateAuthorization: false, writesIssued: 0, giniRequests: 0, samples: [] };
  if (!reviewedSelectionMatches(samples, reviewed)) return { ...refused, reason: "selection_not_reviewed" };
  if (!Array.isArray(categories)) return { ...refused, reason: "category_tree_unavailable" };
  const results = [];
  let giniRequests = 0;
  let stop = false;
  for (const sample of samples) {
    const mappingStatus = giniMappingStatus({ categoryId: sample.categoryId, subcategoryId: sample.subcategoryId }, categories);
    if (mappingStatus !== "configured") {
      results.push({ ...sampleIdentity(sample), outcome: "mapping_blocked", mappingStatus, identityMatched: false, categoryMatched: false });
      continue;
    }
    if (stop) {
      results.push({ ...sampleIdentity(sample), outcome: "not_read", mappingStatus, identityMatched: false, categoryMatched: false });
      continue;
    }
    const live = await readProduct(sample);
    giniRequests += 1;
    if (live?.stop) stop = true;
    results.push(compareSampleLive(sample, live));
  }
  return { ok: true, reason: "", updateAuthorization: false, writesIssued: 0, giniRequests, samples: results };
}
