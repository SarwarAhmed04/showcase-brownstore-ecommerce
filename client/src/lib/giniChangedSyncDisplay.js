export function campaignStatusLabel(t, status) {
  const keys = {
    idle: "giniJobIdle",
    preparing: "giniCampaignPreparing",
    prepared: "giniCampaignPrepared",
    confirmed: "giniCampaignConfirmed",
    queued: "giniJobQueued",
    running: "giniJobRunning",
    pausing: "giniCampaignPausing",
    paused: "giniJobPaused",
    interrupted: "giniJobInterrupted",
    reconciliation_required: "giniReconciliationRequired",
    cancelled: "giniJobCancelled",
    completed: "giniJobCompleted",
    completed_with_issues: "giniJobCompletedWithIssues",
    failed: "giniJobFailed",
  };
  return t?.[keys[status]] || status || t?.giniJobIdle || "—";
}

export function campaignProgressPercentage(campaign = {}) {
  if (Number.isFinite(Number(campaign.progressPercentage))) return Number(campaign.progressPercentage);
  const approved = Number(campaign.approvedCount || 0);
  if (!approved) return 0;
  const done =
    Number(campaign.verifiedCount || 0) +
    Number(campaign.skippedCount || 0) +
    Number(campaign.cancelledCount || 0) +
    Number(campaign.failedCount || 0) +
    Number(campaign.requiresRevalidationCount || 0) +
    Number(campaign.reconciliationRequiredCount || 0) +
    Number(campaign.quarantinedCount || 0);
  return Math.max(0, Math.min(100, Math.round((done / approved) * 100)));
}

export function campaignEtaLabel(campaign = {}, formatElapsed) {
  if (campaign.estimatedRemainingMs == null) return "—";
  return formatElapsed(campaign.estimatedRemainingMs);
}

export function campaignConfirmVisible(campaign = {}) {
  return campaign.status === "prepared" && campaign.manifestFrozen === true;
}

export function campaignScopeExecutionEnabled(campaign = {}, gate = {}, executionEnabled = false) {
  if (!gate || Object.keys(gate).length === 0) return executionEnabled;
  const mode = campaign?.approvalScope?.mode || "catalog";
  if (mode === "create_pilot") return gate.createPilotAuthorized === true;
  if (mode === "catalog_canary") return gate.catalogCanaryAuthorized === true;
  if (mode === "catalog") return gate.catalogExecutionAuthorized === true;
  return executionEnabled;
}

export function catalogBlockReasonLabel(t, reason) {
  const keys = {
    catalog_canary_required: "giniBlockCatalogCanaryRequired",
    catalog_canary_connection_mismatch: "giniBlockCatalogCanaryConnectionMismatch",
    newer_canary_requires_review: "giniBlockNewerCanaryRequiresReview",
    adoption_incomplete: "giniBlockAdoptionIncomplete",
    adoption_review_required: "giniBlockAdoptionReviewRequired",
    adoption_review_invalid: "giniBlockAdoptionReviewInvalid",
    adoption_rejected_excluded: "giniBlockAdoptionRejectedExcluded",
    adoption_partial_persistence: "giniBlockAdoptionPartialPersistence",
    adoption_recovery_unresolved: "giniBlockAdoptionRecoveryUnresolved",
    stale_pre_adoption_preview: "giniBlockStalePreAdoptionPreview",
    stale_pre_adoption_catalog: "giniBlockStalePreAdoptionCatalog",
    stale_post_canary_preview: "giniBlockStalePostCanaryPreview",
  };
  return t?.[keys[reason]] || reason;
}

export function campaignControls(campaign = {}, executionEnabled = false, gate = {}, catalogReadiness = null) {
  const status = campaign.status || "idle";
  const scopeEnabled = campaignScopeExecutionEnabled(campaign, gate, executionEnabled);
  const mode = campaign?.approvalScope?.mode || "catalog";
  const bulkBlocked = mode === "catalog" && catalogReadiness && catalogReadiness.bulkExecutionEligible !== true;
  return {
    pause: ["queued", "running", "pausing"].includes(status),
    resume:
      scopeEnabled &&
      ["paused", "interrupted"].includes(status) &&
      !campaign.resumeBlockedReason &&
      !bulkBlocked,
    cancel: ["preparing", "prepared", "confirmed", "queued", "running", "pausing", "paused", "interrupted", "reconciliation_required", "failed"].includes(
      status
    ),
    recover: ["interrupted", "failed"].includes(status),
    reconcile: status === "reconciliation_required" || Number(campaign.reconciliationRequiredCount || 0) > 0,
    quarantine:
      Number(campaign.reconciliationRequiredCount || 0) > 0 ||
      status === "reconciliation_required" ||
      (status === "failed" && Number(campaign.reconciliationRequiredCount || 0) > 0),
    start: scopeEnabled && status === "confirmed" && !bulkBlocked,
    refreshSnapshot:
      ["catalog", "catalog_canary"].includes(mode) &&
      campaign.manifestFrozen === true &&
      ["prepared", "confirmed", "paused", "interrupted", "failed", "reconciliation_required"].includes(status) &&
      !["fetching", "revalidating"].includes(campaign.snapshotRefreshStatus),
  };
}

export function prepareCampaignBlockedReason({
  preview = {},
  campaign = {},
  previewRunning = false,
  campaignPreparing = false,
  campaignActive = false,
  parsedPilotProductIds = [],
  parsedPilotSkus = [],
  createPilot = false,
  ackCreatePilot = false,
  catalogMode = false,
  catalogCanary = false,
} = {}) {
  if (preview.status !== "completed" || preview.complete !== true) return "preview_incomplete";
  const scopedPilotSelected = !catalogMode && parsedPilotProductIds.length > 0 && parsedPilotSkus.length > 0;
  if (catalogMode && preview.catalogComplete !== true && !preview.catalogSnapshotId) return "catalog_snapshot_incomplete";
  if (preview.stale === true && !scopedPilotSelected && !catalogMode) return "stale_preview";
  if (previewRunning) return "preview_running";
  if (campaignPreparing) return "campaign_preparing";
  if (campaignActive) return "campaign_active";
  if (["prepared", "confirmed", "paused", "interrupted", "reconciliation_required"].includes(campaign.status)) {
    return "campaign_open";
  }
  if (
    campaign.status === "failed" &&
    campaign.manifestFrozen !== true &&
    !campaign.startedAt &&
    (campaign.lastError || campaign.lastSkuNormalized || campaign.lastBrownstoreProductId)
  ) {
    return "campaign_open";
  }
  if (catalogMode || catalogCanary) return "";
  if (!parsedPilotProductIds.length || !parsedPilotSkus.length) return "pilot_scope_required";
  if (parsedPilotProductIds.length !== parsedPilotSkus.length) return "pilot_scope_mismatch";
  if (createPilot && parsedPilotProductIds.length !== 1) return "create_pilot_one_product";
  if (!createPilot && parsedPilotProductIds.length > 5) return "pilot_scope_limit";
  if (createPilot && parsedPilotSkus.length !== 1) return "create_pilot_one_product";
  if (createPilot && ackCreatePilot !== true) return "create_pilot_ack_required";
  return "";
}

export function prepareCampaignBlockedMessage(t, reason) {
  if (reason === "preview_incomplete") return t.giniPrepareBlockedPreviewIncomplete;
  if (reason === "stale_preview") return t.giniPrepareBlockedStalePreview;
  if (reason === "preview_running") return t.giniPrepareBlockedPreviewRunning;
  if (reason === "campaign_preparing") return t.giniPrepareBlockedCampaignPreparing;
  if (reason === "campaign_active") return t.giniPrepareBlockedCampaignActive;
  if (reason === "campaign_open") return t.giniPrepareBlockedCampaignOpen;
  if (reason === "pilot_scope_required") return t.giniPrepareBlockedPilotScope;
  if (reason === "pilot_scope_mismatch") return t.giniPrepareBlockedPilotMismatch;
  if (reason === "create_pilot_one_product") return t.giniPrepareBlockedCreatePilotOne;
  if (reason === "pilot_scope_limit") return t.giniPrepareBlockedPilotLimit;
  if (reason === "create_pilot_ack_required") return t.giniPrepareBlockedCreatePilotAck;
  if (reason === "catalog_snapshot_incomplete") return t.giniPrepareBlockedCatalogSnapshot;
  return "";
}

export function resumeBlockedMessage(t, reason) {
  if (reason === "reconciliation_required") return t.giniResumeBlockedUncertain;
  if (reason === "edge_blocked") return t.giniResumeBlockedEdge;
  if (reason === "auth_failed" || reason === "not_connected") return t.giniResumeBlockedAuth;
  if (reason === "rate_limit_cooldown") return t.giniResumeBlockedCooldown;
  if (reason === "mapping_changed") return t.giniResumeBlockedMapping;
  if (reason === "commission_changed") return t.giniResumeBlockedCommission;
  if (reason === "cancelled") return t.giniResumeBlockedCancelled;
  if (reason === "required_index_missing" || reason === "required_index_incompatible") return t.giniResumeBlockedIndexes;
  if (reason === "stale_preview") return t.giniResumeBlockedFreshness;
  return "";
}
