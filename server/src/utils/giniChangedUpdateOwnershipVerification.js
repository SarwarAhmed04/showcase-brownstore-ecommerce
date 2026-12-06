/**
 * Read-only SKU ownership for local price and quantity candidates.
 * Normalization matches Changed Preview: giniSkuKey, compared by product id.
 * A multi-color product stays one owner. This is not update authorization.
 */
import { isLocalUpdateCandidate } from "./giniChangedUpdateCandidateBreakdown.js";
import { classifyLocalChangedUpdate } from "./giniChangedUpdatePreflight.js";
import { variantColorLabel } from "./giniVariantCatalog.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export function productColorKeys(product) {
  const colors = new Set();
  for (const variant of product?.variants || []) {
    const own = variantColorLabel(variant?.color).toLowerCase();
    if (own) colors.add(own);
    for (const size of variant?.sizes || []) {
      const nested = variantColorLabel(size?.color).toLowerCase();
      if (nested) colors.add(nested);
    }
  }
  return colors;
}

export function isMultiColorVariant(product) {
  return productColorKeys(product).size > 1;
}

export function vendorIdFromProduct(doc) {
  const createdBy = doc?.createdBy;
  if (createdBy && typeof createdBy === "object") return String(createdBy._id || createdBy.id || "");
  return String(createdBy || "");
}

export function classifyOwnershipCandidate(input = {}) {
  const row = classifyLocalChangedUpdate(input);
  return {
    ...row,
    productId: String(input.product?._id || ""),
    skuKey: giniSkuKey(input.product?.itemCode),
    multiColor: isMultiColorVariant(input.product),
  };
}

export function createOwnerIndex(wantedKeys, validId = null) {
  return {
    wanted: new Set((wantedKeys || []).map((key) => String(key || "")).filter(Boolean)),
    owners: new Map(),
    unreadable: new Set(),
    validId: typeof validId === "function" ? validId : null,
    keepItemCodes: false,
    complete: false,
  };
}

function readableProductId(index, value) {
  if (value == null || value === "") return "";
  if (typeof value === "object" && typeof value.toHexString !== "function") return "";
  const id = String(value).trim();
  if (!id || id === "[object Object]") return "";
  if (index?.validId && !index.validId(id)) return "";
  return id;
}

/** Keep id and vendor only for candidate keys. Other catalog rows are discarded. */
export function observeNormalizedOwner(index, doc) {
  if (!index) return index;
  const key = giniSkuKey(doc?.itemCode);
  if (!key || !index.wanted.has(key)) return index;
  const id = readableProductId(index, doc?._id);
  if (!id) {
    index.unreadable.add(key);
    return index;
  }
  let owners = index.owners.get(key);
  if (!owners) {
    owners = [];
    index.owners.set(key, owners);
  }
  if (!owners.some((owner) => owner.id === id)) {
    const owner = { id, vendorId: vendorIdFromProduct(doc) };
    if (index.keepItemCodes) owner.itemCode = String(doc?.itemCode ?? "");
    owners.push(owner);
  }
  return index;
}

export function assertOwnerScanComplete(index) {
  if (index?.complete !== true) {
    const error = new Error("owner_scan_incomplete");
    error.code = "owner_scan_incomplete";
    throw error;
  }
}

export function parentOwnerIndex(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const key = giniSkuKey(row?.skuKey || row?.parentSku);
    if (!key) continue;
    const productId = String(row?.productId || "");
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        productId,
        vendorId: String(row?.vendorId || ""),
        status: String(row?.status || ""),
        conflict: false,
      });
      continue;
    }
    if (productId && existing.productId && productId !== existing.productId) existing.conflict = true;
    else if (!existing.productId && productId) existing.productId = productId;
  }
  return map;
}

function ownerIds(owners) {
  const ids = [];
  for (const owner of owners || []) {
    const id = String(owner?.id || "");
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Changed Preview duplicate rule: the normalized key must belong to exactly this product id.
 * A saved parent owner that names another product id is also a conflict.
 * No observed owner stays unresolved. An exact string match is not assumed unique.
 */
export function normalizedOwnershipDecision(row, owners = [], parentOwner = null, { unreadable = false } = {}) {
  const productId = String(row?.productId || "");
  const skuKey = String(row?.skuKey || "");
  const ids = ownerIds(owners);
  const parentId = String(parentOwner?.productId || "");
  const parentMismatch = parentOwner?.conflict === true || (Boolean(parentId) && parentId !== productId);
  const uniqueItem = Boolean(skuKey) && Boolean(productId) && ids.length === 1 && ids[0] === productId && !parentMismatch;
  if (uniqueItem && unreadable) return "unresolved";
  if (!skuKey || !productId || !ids.length) return parentMismatch ? "duplicate" : "unresolved";
  if (uniqueItem) return "unique";
  return "duplicate";
}

function vendorShape(owners) {
  const byId = new Map();
  for (const owner of owners || []) {
    const id = String(owner?.id || "");
    if (!id || byId.has(id)) continue;
    byId.set(id, String(owner?.vendorId || ""));
  }
  if (byId.size < 2) return "";
  const vendors = [...byId.values()];
  if (vendors.some((id) => !id)) return "vendor_unverified";
  return new Set(vendors).size > 1 ? "multi_vendor" : "same_vendor";
}

export function emptyOwnershipVerification() {
  return {
    totalCandidates: 0,
    alreadyProvenDuplicates: 0,
    newlyDiscoveredDuplicates: 0,
    verifiedUniqueOwnership: 0,
    ownershipStillUnresolved: 0,
    candidatesPassingLocalChecksAndUniqueOwnership: 0,
    multiVendorConflicts: 0,
    sameVendorDuplicateItemCodes: 0,
    vendorUnverifiedDuplicates: 0,
    itemCodeDuplicateRows: 0,
    multiColorVariants: 0,
    protectedVariantParents: 0,
    parentSkuOwnerConflicts: 0,
  };
}

function addVendorShape(state, owners) {
  const shape = vendorShape(owners);
  if (!shape) return;
  state.itemCodeDuplicateRows += 1;
  if (shape === "multi_vendor") state.multiVendorConflicts += 1;
  else if (shape === "same_vendor") state.sameVendorDuplicateItemCodes += 1;
  else state.vendorUnverifiedDuplicates += 1;
}

export function accumulateOwnershipVerification(state, row, owners = [], parentOwner = null, options = {}) {
  if (!state || !isLocalUpdateCandidate(row)) return state;
  state.totalCandidates += 1;
  if (row.multiColor === true) state.multiColorVariants += 1;
  if ((row.blockers || []).includes("variant_parent_protected")) state.protectedVariantParents += 1;
  const parentId = String(parentOwner?.productId || "");
  if (parentOwner?.conflict === true || (parentId && parentId !== String(row.productId || ""))) state.parentSkuOwnerConflicts += 1;

  if (row.duplicateOwnership === "duplicate") {
    state.alreadyProvenDuplicates += 1;
    addVendorShape(state, owners);
    return state;
  }
  const decision = normalizedOwnershipDecision(row, owners, parentOwner, options);
  if (decision === "duplicate") {
    state.newlyDiscoveredDuplicates += 1;
    addVendorShape(state, owners);
  } else if (decision === "unique") {
    state.verifiedUniqueOwnership += 1;
    if (row.locallyBlocked !== true) state.candidatesPassingLocalChecksAndUniqueOwnership += 1;
  } else state.ownershipStillUnresolved += 1;
  return state;
}

/** The one newly discovered same-vendor duplicate, or null when this row is any other outcome. */
export function newlyDiscoveredSameVendorDuplicate(row, owners = [], parentOwner = null, options = {}) {
  if (!isLocalUpdateCandidate(row) || row.duplicateOwnership === "duplicate") return null;
  if (normalizedOwnershipDecision(row, owners, parentOwner, options) !== "duplicate") return null;
  if (vendorShape(owners) !== "same_vendor") return null;
  const byId = new Map();
  for (const owner of owners || []) {
    const id = String(owner?.id || "");
    if (!id || byId.has(id)) continue;
    byId.set(id, String(owner?.itemCode ?? ""));
  }
  const productIds = [...byId.keys()].sort();
  return {
    skuKey: String(row.skuKey || ""),
    itemCodes: productIds.map((id) => byId.get(id)),
    productIds,
    sameVendor: true,
  };
}

export function sameVendorDuplicateDiagnostic(matches) {
  const rows = (matches || []).filter(Boolean);
  const match = rows.length === 1 ? rows[0] : null;
  const itemCodes = match?.itemCodes || [];
  if (!match?.skuKey || match.sameVendor !== true || match.productIds?.length < 2 || itemCodes.length !== match.productIds.length || itemCodes.some((code) => !code)) {
    return { ok: false, reason: "same_vendor_duplicate_count", matches: rows.length };
  }
  return {
    ok: true,
    normalizedSku: match.skuKey,
    itemCodes,
    productIds: match.productIds,
    sameVendor: true,
  };
}

export function ownershipVerificationReport(state) {
  const source = state || emptyOwnershipVerification();
  const exclusiveSum = source.alreadyProvenDuplicates
    + source.newlyDiscoveredDuplicates
    + source.verifiedUniqueOwnership
    + source.ownershipStillUnresolved;
  const shapeSum = source.multiVendorConflicts + source.sameVendorDuplicateItemCodes + source.vendorUnverifiedDuplicates;
  return {
    readOnly: true,
    updateAuthorization: false,
    localCandidateOnly: true,
    normalization: "giniSkuKey",
    comparison: "productId",
    catalogRetained: false,
    mutuallyExclusive: {
      totalCandidates: source.totalCandidates,
      alreadyProvenDuplicates: source.alreadyProvenDuplicates,
      newlyDiscoveredDuplicates: source.newlyDiscoveredDuplicates,
      verifiedUniqueOwnership: source.verifiedUniqueOwnership,
      ownershipStillUnresolved: source.ownershipStillUnresolved,
    },
    reconciled: exclusiveSum === source.totalCandidates,
    candidatesPassingLocalChecksAndUniqueOwnership: source.candidatesPassingLocalChecksAndUniqueOwnership,
    overlapping: {
      countsOverlap: true,
      separateFromExclusiveTotal: true,
      multiVendorConflicts: source.multiVendorConflicts,
      sameVendorDuplicateItemCodes: source.sameVendorDuplicateItemCodes,
      vendorUnverifiedDuplicates: source.vendorUnverifiedDuplicates,
      duplicateShapesReconciled: shapeSum === source.itemCodeDuplicateRows,
      multiColorVariants: source.multiColorVariants,
      protectedVariantParents: source.protectedVariantParents,
      parentSkuOwnerConflicts: source.parentSkuOwnerConflicts,
    },
  };
}
