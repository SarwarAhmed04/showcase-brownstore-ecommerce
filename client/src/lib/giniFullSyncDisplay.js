export function visibilityLabel(t, value) {
  if (value === 1 || value === "1" || value === true) return t.giniVisible;
  if (value === 0 || value === "0" || value === false) return t.giniHidden;
  return "—";
}

export function isCreateAction(action) {
  return String(action || "").startsWith("READY_TO_CREATE");
}

export function visibilityTransition(t, row = {}) {
  const creating = isCreateAction(row.requestedAction || row.proposedAction);
  if (creating) return `— → ${t.giniHidden}`;
  const current = visibilityLabel(t, row.remoteVisibility);
  const proposedSource = row.proposedVisibility != null ? row.proposedVisibility : row.remoteVisibility;
  return `${current} → ${visibilityLabel(t, proposedSource)}`;
}

export function confirmationActionVisible({ prepared, job, confirming = false } = {}) {
  if (!prepared?.confirmationToken) return false;
  if (confirming) return false;
  if (prepared.confirmationConsumed) return false;
  if (job?.confirmationConsumed) return false;
  const status = job?.status || prepared.job?.status || "";
  return status === "awaiting_confirmation";
}

export function confirmationConsumedState({ prepared, job } = {}) {
  return Boolean(prepared?.confirmationConsumed || job?.confirmationConsumed || (job?.status && job.status !== "awaiting_confirmation" && job.status !== "idle"));
}

export function isTerminalJobStatus(status) {
  return ["completed", "completed_with_issues", "cancelled"].includes(status);
}

export function recoveryRequired(job = {}) {
  if (!job?.id || isTerminalJobStatus(job.status) || job.status === "awaiting_confirmation" || job.status === "idle") return false;
  if (job.recoveryRequired === true) return true;
  return Boolean(
    (job.reconciliationRequiredCount || 0) + (job.partialFailureCount || 0) > 0 ||
      (["failed", "interrupted", "paused"].includes(job.status) && (job.pendingCount || 0) > 0)
  );
}

export function retryFailedAvailable(job = {}) {
  if (!job?.id || (job.failedCount || 0) <= 0) return false;
  if ((job.reconciliationRequiredCount || 0) + (job.partialFailureCount || 0) > 0) return false;
  if (job.status === "completed" || job.status === "cancelled") return false;
  return true;
}

export function jobStatusLabel(t, status) {
  const keys = {
    idle: "giniJobIdle",
    awaiting_confirmation: "giniJobAwaitingConfirmation",
    queued: "giniJobQueued",
    running: "giniJobRunning",
    paused: "giniJobPaused",
    cancel_requested: "giniJobCancelRequested",
    cancelled: "giniJobCancelled",
    interrupted: "giniJobInterrupted",
    completed: "giniJobCompleted",
    completed_with_issues: "giniJobCompletedWithIssues",
    failed: "giniJobFailed",
  };
  return t?.[keys[status]] || status || t?.giniJobIdle || "—";
}

export function itemStatusLabel(t, status) {
  const keys = {
    pending: "giniItemPending",
    validating: "giniItemValidating",
    creating: "giniItemCreating",
    updating: "giniItemUpdating",
    creating_variants: "giniItemCreatingVariants",
    verifying: "giniItemVerifying",
    verified_success: "giniItemVerifiedSuccess",
    skipped: "giniItemSkipped",
    blocked: "giniItemBlocked",
    requires_revalidation: "giniItemRequiresRevalidation",
    failed: "giniItemFailed",
    partial_failure: "giniItemPartialFailure",
    reconciliation_required: "giniItemReconciliationRequired",
    quarantined: "giniItemQuarantined",
  };
  return t?.[keys[status]] || status || "—";
}

export function completedResultLabel(t, row = {}) {
  if (row.status !== "verified_success") return itemStatusLabel(t, row.status);
  if (row.requestedAction === "READY_TO_UPDATE_SIMPLE") return t.giniUpdatedSuccessfully;
  if (String(row.requestedAction || "").startsWith("READY_TO_UPDATE") && String(row.requestedAction || "").includes("VARIANT")) {
    return t.giniVariantParentsUpdated;
  }
  if (String(row.requestedAction || "").startsWith("READY_TO_CREATE")) return t.giniCreatedSuccessfully;
  return t.giniItemVerifiedSuccess;
}

const CODE_KEYS = {
  zero_commission_products: "giniWarnZeroCommission",
  zero_stock_products: "giniWarnZeroStock",
  existing_variant_updates_unsupported: "giniLimitVariantUpdates",
  color_size_unsupported: "giniLimitColorSize",
  size_only_unsupported: "giniLimitSizeOnly",
  visibility_never_changed: "giniLimitVisibility",
  existing_remote_variant_update: "giniExistingVariantUpdateBlocked",
  stale_collection_mapping: "giniStaleCollectionMapping",
  mixed_hierarchy_review_required: "giniMixedHierarchyReviewRequired",
  collection_mapping_unverified: "giniCollectionMappingUnverified",
  brown_collection_unavailable: "giniBrownCollectionUnavailable",
  invalid_signature: "giniReasonInvalidSignature",
  remote_lookup_failed: "giniReasonLookupFailed",
  failed_remote_lookup: "giniLookupFailed",
  verified_absent_awaiting_retry_approval: "giniReasonVerifiedAbsent",
  remote_mismatch_requires_review: "giniReasonRemoteMismatch",
  ambiguous_remote_match: "giniReasonAmbiguousMatch",
  ambiguous_remote_identity: "giniAmbiguousRemote",
  uncertain_create_requires_reconciliation: "giniReasonUncertainCreate",
  unresolved_write_lock: "giniReasonUnresolvedWriteLock",
  quarantined_unresolved_write: "giniReasonQuarantined",
  interrupted_before_verification: "giniReasonInterrupted",
  unresolved_duplicate: "giniUnresolvedDuplicates",
  unresolved_duplicate_sku: "giniUnresolvedDuplicates",
  stale_mapping: "giniBlockStaleMapping",
  blocked_for_gini: "giniVendorBlocked",
  vendor_mapping: "giniVendorBlocked",
  missing_sku: "giniMissingSku",
  invalid_price: "giniInvalidPrices",
  invalid_stock: "giniInvalidStock",
  missing_image: "giniInvalidImages",
  invalid_image: "giniInvalidImages",
  collection_mapping: "giniMissingCollectionMappings",
  not_connected: "giniBlockNotConnected",
  unavailable: "giniBlockUnavailable",
  price_review: "giniPriceReviewRequired",
  missing_title: "giniBlockMissingTitle",
  missing_description: "giniBlockMissingDescription",
  description_too_long: "giniBlockDescriptionTooLong",
  unmapped_color: "giniMissingColorMappings",
  stale_color_mapping: "giniMissingColorMappings",
  mapped_color_not_on_gini: "giniMissingColorMappings",
  unmapped_size: "giniNeedsSizeMapping",
  stale_size_mapping: "giniNeedsSizeMapping",
  mapped_size_not_on_gini: "giniNeedsSizeMapping",
  size_attribute_missing: "giniSizeAttributeRequired",
  ambiguous_variant_structure: "giniTypeAmbiguous",
  variant_sku_not_approved: "giniUnapprovedVariantSkus",
  invalid_variant_stock: "giniBlockInvalidVariantStock",
  invalid_variant_image: "giniBlockInvalidVariantImage",
  insufficient_colors: "giniBlockInsufficientColors",
  already_created: "giniBlockAlreadyCreated",
  local_identity_sku: "giniBlockAlreadyCreated",
  local_variant_sku: "giniUnapprovedVariantSkus",
  audit_sku: "giniUnresolvedDuplicates",
  normalization_collision: "giniBlockNormalizationCollision",
  stale_identity: "giniBlockStaleIdentity",
  evaluation_failed: "giniFailedEvaluations",
  stale_preview: "giniBlockStalePreview",
  missing_product: "giniBlockMissingProduct",
  stale_source_or_mapping: "giniBlockStalePreview",
  create_target_already_exists: "giniBlockCreateExists",
  update_target_missing: "giniBlockUpdateMissing",
  approved_price_or_stock_changed: "giniBlockApprovedChanged",
  remote_identity_changed: "giniBlockStaleIdentity",
  duplicate_sku_conflict: "giniUnresolvedDuplicates",
  incomplete_nested_variant_sku_coverage: "giniBlockNestedSkuCoverage",
  verified: "giniVerified",
};

export function codeLabel(t, code) {
  const key = CODE_KEYS[code];
  if (key && t?.[key]) return t[key];
  return code || "—";
}

export function codeList(t, codes = []) {
  return (Array.isArray(codes) ? codes : []).map((code) => codeLabel(t, code)).join(" · ");
}

export function displayedBatchLimit(preflight) {
  const value = Number(preflight?.batchLimit);
  return value === 5 || value === 10 ? value : 5;
}

export function displayedBatchRevision(preflight) {
  const value = Number(preflight?.revision);
  return Number.isInteger(value) && value >= 1 ? value : null;
}

export function batchSettingsUnchanged(batchSize, preflight) {
  return Number(batchSize) === displayedBatchLimit(preflight);
}
