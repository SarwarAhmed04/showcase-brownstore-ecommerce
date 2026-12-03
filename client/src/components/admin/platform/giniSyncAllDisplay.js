const ACTIVE_STATUSES = ["preview_running", "running", "paused", "auth_failed", "rate_limited", "edge_blocked"];

export function approvedPreview(status) {
  const preview = status?.preview?.status === "preview" && status.preview.finishedAt ? status.preview : null;
  if (preview) return preview;
  const job = status?.job;
  if (job?.mode === "preview" && job.status === "preview" && job.finishedAt) return job;
  return null;
}

export function selectGiniSyncDisplay(status) {
  const job = status?.job || null;
  const preview = approvedPreview(status);
  const active = Boolean(job && ACTIVE_STATUSES.includes(job.status));
  const current = job?.mode === "sync" ? job : active ? job : preview || job;
  return { job, preview, active, current };
}

export function sendCounter(job, field) {
  if (!job || job.mode !== "sync") return 0;
  const value = Number(job?.[field]);
  return Number.isFinite(value) ? value : 0;
}

export function confirmedCreateCount(job) {
  return sendCounter(job, "created");
}

export function giniImageSelectionRequired(row) {
  if (row?.imageSelectionRequired === true) return true;
  if (row?.imageSelectionRequired === false) return false;
  return row?.images?.selectionRequired === true;
}

export function canReplaceGiniImage({
  imageWritesEnabled = false,
  preview = null,
  row = null,
  deleteImageUrl = "",
  replacementImageUrl = "",
  active = false,
  busy = false,
  now = Date.now(),
} = {}) {
  const previewReady = Boolean(
    preview?.previewId &&
      preview?.previewSignature &&
      preview?.updatesSupported === true &&
      preview?.expiresAt &&
      Date.parse(preview.expiresAt) > now
  );
  return Boolean(
    imageWritesEnabled === true &&
      previewReady &&
      row &&
      giniImageSelectionRequired(row) &&
      row.identityMatched === true &&
      row.liveGiniProductId === row.giniProductId &&
      row.imageReplacementBlocked !== true &&
      (row.images?.remoteImages || []).includes(deleteImageUrl) &&
      (row.images?.currentImages || []).includes(replacementImageUrl) &&
      !active &&
      !busy
  );
}

export const NOT_READY_BLOCKERS = new Set([
  "ownership_unverified",
  "other_vendor_owns_parent",
  "missing_variant_sku_approval",
]);

/** A row is sendable only when the preview itself marked it create or update and named no ownership or SKU blocker. */
export function unifiedRowReady(row) {
  if (!row || (row.action !== "CREATE" && row.action !== "UPDATE")) return false;
  const reasons = Array.isArray(row.reasons) ? row.reasons : [];
  return !reasons.some((code) => NOT_READY_BLOCKERS.has(code));
}

/** Group a unified preview row. Unresolved vendor ownership is never placed with ready products. */
export function unifiedRowLane(row) {
  if (row?.group === "regular" || row?.group === "variants" || row?.group === "vendors" || row?.group === "blocked") return row.group === "blocked" ? "other" : row.group;
  if (row?.group === "excluded") return "other";
  const reasons = Array.isArray(row?.reasons) ? row.reasons : [];
  if (reasons.includes("ownership_unverified") || reasons.includes("other_vendor_owns_parent")) return "vendors";
  if (row?.flow === "variant") return "variants";
  if (row?.flow === "simple") return "regular";
  return "other";
}

export const UNIFIED_BLOCKER_KEYS = {
  ownership_unverified: "giniBlockerOwnershipUnverified",
  duplicate_parent_sku: "giniBlockerDuplicateParent",
  duplicate_brownstore_sku: "giniBlockerDuplicateBrownstoreSku",
  duplicate_parent_not_counted: "giniBlockerExcludedOwnership",
  other_vendor_owns_parent: "giniBlockerOtherVendor",
  missing_variant_sku_approval: "giniBlockerMissingVariantApproval",
  missing_variant_sku: "giniBlockerMissingVariantSku",
  missing_mapping: "giniBlockerMissingMapping",
  invalid_mapping: "giniBlockerInvalidMapping",
  inactive_mapping: "giniBlockerInactiveMapping",
  lookup_uncertain: "giniBlockerLookupUncertain",
  gini_lookup_failed: "giniBlockerLookupFailed",
  child_id_mismatch: "giniBlockerChildIdMismatch",
  visibility_unreadable: "giniBlockerVisibilityUnreadable",
  visibility_changed: "giniBlockerVisibilityChanged",
  approved_child_sku_missing: "giniBlockerApprovedChildMissing",
  missing_attribute: "giniBlockerMissingColor",
  size_attribute_unverified: "giniBlockerSizeAttribute",
  not_multi_variant: "giniBlockerNotMultiVariant",
  not_sellable: "giniBlockerNotSellable",
  invalid_price: "giniBlockerInvalidPrice",
  price_needs_review: "giniBlockerPriceNeedsReview",
  invalid_quantity: "giniBlockerInvalidQuantity",
  zero_stock: "giniBlockerZeroStock",
  missing_image: "giniBlockerMissingImage",
  invalid_image: "giniBlockerInvalidImage",
  unknown_remote_variant: "giniBlockerUnknownRemoteVariant",
  quantity_zero_not_stated: "giniBlockerQuantityZero",
  preview_drift: "giniBlockerPreviewDrift",
  existing_gini_product: "giniBlockerExistingGini",
  parent_not_hidden: "giniBlockerParentNotHidden",
  variants_partial: "giniBlockerVariantsPartial",
  variant_parent_protected: "giniBlockerVariantParentProtected",
  missing_sku: "giniBlockerMissingSku",
  missing_brand: "giniBlockerMissingBrand",
  missing_name: "giniBlockerMissingName",
  missing_description: "giniBlockerMissingDescription",
  name_too_long: "giniBlockerNameTooLong",
  description_too_long: "giniBlockerDescriptionTooLong",
  gini_variant_mapping_required: "giniBlockerVariantMappingRequired",
  connection_required: "giniBlockerConnectionRequired",
  categories_unavailable: "giniBlockerCategoriesUnavailable",
  product_inactive: "giniBlockerProductInactive",
  platform_inactive: "giniBlockerPlatformInactive",
  category_inactive: "giniBlockerCategoryInactive",
  subcategory_inactive: "giniBlockerSubcategoryInactive",
  collection_inactive: "giniBlockerCollectionInactive",
  brand_inactive: "giniBlockerBrandInactive",
  vendor_inactive: "giniBlockerVendorInactive",
  vendor_brand_inactive: "giniBlockerVendorBrandInactive",
  historical_sku_hold: "giniBlockerHistoricalHold",
  historical_sku_unresolved: "giniBlockerHistoricalUnresolved",
  catalog_stock_hold: "giniBlockerCatalogStockHold",
};

const ACTION_KEYS = {
  CREATE: "giniUnifiedCreate",
  UPDATE: "giniUnifiedUpdate",
  UNCHANGED: "giniUnifiedUnchanged",
  BLOCKED: "giniUnifiedBlocked",
};

const STAGE_KEYS = {
  blocked: "giniUnifiedBlocked",
  unchanged: "giniUnifiedUnchanged",
  pending: "giniUnifiedStagePending",
  lookup_uncertain: "giniBlockerLookupUncertain",
};

function isTechnicalCode(value) {
  return /^[a-z0-9_]+$/.test(String(value || ""));
}

/** Visible preview text. Codes stay on the row for debugging and are not shown. */
export function unifiedBlockerLines(row, t = {}) {
  const reasons = Array.isArray(row?.reasons) ? row.reasons.filter(Boolean) : [];
  const messages = Array.isArray(row?.messages) ? row.messages.filter(Boolean) : [];
  const unknown = typeof t.giniBlockerUnknown === "string" ? t.giniBlockerUnknown : "";
  const source = reasons.length ? reasons : messages;
  return source.map((code) => {
    const key = UNIFIED_BLOCKER_KEYS[code];
    if (key && t[key]) return t[key];
    if (isTechnicalCode(code)) return unknown;
    return code;
  }).filter(Boolean);
}

export function unifiedActionLabel(action, t = {}) {
  const key = ACTION_KEYS[String(action || "")];
  return key && t[key] ? t[key] : "";
}

export function unifiedStageLabel(stage, t = {}) {
  const key = STAGE_KEYS[String(stage || "")];
  return key && t[key] ? t[key] : "";
}

export function storedCount(source, field) {
  if (!source || !Object.prototype.hasOwnProperty.call(source, field)) return null;
  const value = source[field];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function reconciliationWarnings(status, current) {
  const rows = [...(status?.reconciliation || []), ...(current?.reconciliation || [])];
  const seen = new Set();
  const warnings = [];
  for (const row of rows) {
    if (!row?.code) continue;
    const key = `${row.code}|${row.sku || ""}|${row.giniProductId || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    warnings.push(row);
  }
  return warnings;
}
