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
    Number(campaign.reconciliationRequiredCount || 0);
  return Math.max(0, Math.min(100, Math.round((done / approved) * 100)));
}

export function campaignEtaLabel(campaign = {}, formatElapsed) {
  if (campaign.estimatedRemainingMs == null) return "—";
  return formatElapsed(campaign.estimatedRemainingMs);
}

export function campaignConfirmVisible(campaign = {}) {
  return campaign.status === "prepared" && campaign.manifestFrozen === true;
}

export function campaignControls(campaign = {}, executionEnabled = false) {
  const status = campaign.status || "idle";
  return {
    pause: ["queued", "running", "pausing"].includes(status),
    resume:
      executionEnabled &&
      ["paused", "interrupted"].includes(status) &&
      !campaign.resumeBlockedReason,
    cancel: ["preparing", "prepared", "confirmed", "queued", "running", "pausing", "paused", "interrupted", "reconciliation_required"].includes(
      status
    ),
    recover: ["interrupted", "failed"].includes(status),
    reconcile: status === "reconciliation_required" || Number(campaign.reconciliationRequiredCount || 0) > 0,
    start: executionEnabled && status === "confirmed",
  };
}

export function resumeBlockedMessage(t, reason) {
  if (reason === "reconciliation_required") return t.giniResumeBlockedUncertain;
  if (reason === "rate_limit_cooldown") return t.giniResumeBlockedCooldown;
  if (reason === "mapping_changed") return t.giniResumeBlockedMapping;
  if (reason === "commission_changed") return t.giniResumeBlockedCommission;
  if (reason === "cancelled") return t.giniResumeBlockedCancelled;
  if (reason === "required_index_missing" || reason === "required_index_incompatible") return t.giniResumeBlockedIndexes;
  if (reason === "stale_preview") return t.giniResumeBlockedFreshness;
  return "";
}
