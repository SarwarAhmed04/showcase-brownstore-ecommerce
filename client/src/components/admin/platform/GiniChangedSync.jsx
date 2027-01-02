import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";
import { codeLabel, visibilityTransition } from "../../../lib/giniFullSyncDisplay";
import {
  campaignConfirmVisible,
  campaignControls,
  campaignEtaLabel,
  campaignProgressPercentage,
  campaignStatusLabel,
  catalogBlockReasonLabel,
  prepareCampaignBlockedMessage,
  prepareCampaignBlockedReason,
  resumeBlockedMessage,
} from "../../../lib/giniChangedSyncDisplay";

const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";

function formatWhen(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

function previewStageLabel(t, preview) {
  const stage = preview?.stage || "";
  if (stage === "fetching_catalog") return t.giniStageFetchingCatalog;
  if (stage === "comparing_products" || stage === "local_evaluation" || stage === "local_readiness_completed") {
    return t.giniStageComparingProducts;
  }
  if (stage === "verifying_exceptions" || stage === "remote_verification_running" || stage === "remote_verification_pending") {
    return t.giniStageVerifyingExceptions;
  }
  if (stage === "completed" || preview?.status === "completed") return t.giniStageCompleted;
  return stage || "—";
}

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(Number(ms) || 0) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = Math.floor(total % 60);
  if (hours) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function actionLabel(t, action) {
  if (action === "READY_TO_CREATE_SIMPLE") return t.giniActionReadyCreateSimple;
  if (action === "READY_TO_UPDATE_SIMPLE") return t.giniActionReadyUpdateSimple;
  if (action === "READY_TO_CREATE_COLOR_VARIANTS") return t.giniActionReadyCreateColor;
  if (action === "READY_TO_UPDATE_COLOR_VARIANTS") return t.giniActionReadyUpdateColor;
  if (action === "READY_TO_CREATE_SIZE_VARIANTS") return t.giniActionReadyCreateSize;
  if (action === "READY_TO_UPDATE_SIZE_VARIANTS") return t.giniActionReadyUpdateSize;
  if (action === "READY_TO_CREATE_COLOR_SIZE_VARIANTS") return t.giniActionReadyCreateColorSize;
  if (action === "READY_TO_UPDATE_COLOR_SIZE_VARIANTS") return t.giniActionReadyUpdateColorSize;
  if (action === "UP_TO_DATE") return t.giniActionUpToDate;
  if (action === "LOCALLY_UNCHANGED") return t.giniActionLocallyUnchanged;
  if (action === "REMOTE_VERIFICATION_REQUIRED") return t.giniActionRemoteRequired;
  if (action === "UNSUPPORTED_OPERATION") return t.giniActionUnsupported;
  return t.giniActionBlocked;
}

function Stat({ label, value }) {
  return (
    <div className="rounded-2xl bg-cream px-4 py-3">
      <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{label}</p>
      <p className="mt-1 font-display text-2xl tabular-nums text-brown">{value ?? "—"}</p>
    </div>
  );
}

export default function GiniChangedSync({ t }) {
  const [status, setStatus] = useState(null);
  const [campaignStatus, setCampaignStatus] = useState(null);
  const [products, setProducts] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, pages: 0, total: 0 });
  const [campaignItems, setCampaignItems] = useState([]);
  const [campaignPagination, setCampaignPagination] = useState({ page: 1, pages: 0, total: 0 });
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [proposedAction, setProposedAction] = useState("");
  const [productType, setProductType] = useState("");
  const [ackVisibility, setAckVisibility] = useState(false);
  const [ackUnsupported, setAckUnsupported] = useState(false);
  const [ackZeroCommission, setAckZeroCommission] = useState(false);
  const [pilotProductIds, setPilotProductIds] = useState("");
  const [pilotSkus, setPilotSkus] = useState("");
  const [createPilot, setCreatePilot] = useState(false);
  const [updatePilot, setUpdatePilot] = useState(false);
  const [catalogCanary, setCatalogCanary] = useState(false);
  const [ackCreatePilot, setAckCreatePilot] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [quarantining, setQuarantining] = useState(false);
  const actionLock = useRef(false);
  const loadBusy = useRef(false);
  const loadQueued = useRef(false);

  const preview = status?.preview || {};
  const campaign = campaignStatus?.campaign || {};
  const summary = campaignStatus?.confirmationSummary || {};
  const previewRunning = ["preparing", "running"].includes(preview.status);
  const previewResumable = ["paused", "interrupted", "failed"].includes(preview.status) && preview.complete !== true;
  const previewComplete = preview.status === "completed" && preview.complete === true;
  const campaignPreparing = campaign.status === "preparing";
  const campaignActive = ["queued", "running", "pausing"].includes(campaign.status);
  const snapshotRefreshing = ["fetching", "revalidating"].includes(campaign.snapshotRefreshStatus);
  const parsedPilotProductIds = pilotProductIds.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
  const parsedPilotSkus = pilotSkus.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);
  const catalogMode = !createPilot && !updatePilot;
  const scopedPilotSelected = parsedPilotProductIds.length > 0 && parsedPilotSkus.length > 0;
  const previewReady = previewComplete && (catalogMode || preview.stale !== true || scopedPilotSelected);
  const prepareBlockedReason = prepareCampaignBlockedReason({
    preview,
    campaign,
    previewRunning,
    campaignPreparing,
    campaignActive,
    parsedPilotProductIds,
    parsedPilotSkus,
    createPilot,
    ackCreatePilot,
    catalogMode,
    catalogCanary,
  });
  const counts = preview.actionCounts || {};
  const executionEnabled = campaignStatus?.executionEnabled === true;
  const productionGateEnabled = campaignStatus?.gate?.productionFlagEnabled === true;
  const createPilotFlagEnabled = campaignStatus?.gate?.createPilotFlagEnabled === true;
  const catalogCanaryFlagEnabled = campaignStatus?.gate?.catalogCanaryFlagEnabled === true;
  const catalogExecutionFlagEnabled = campaignStatus?.gate?.catalogExecutionFlagEnabled === true;
  const catalogReadiness = campaignStatus?.catalogReadiness || {};
  const authorizingCanary = catalogReadiness.authorizingCanary || catalogReadiness.canary || {};
  const latestCanaryAttempt = catalogReadiness.latestCanaryAttempt || {};
  const canaryReadiness = authorizingCanary;
  const showLatestCanaryAttempt =
    catalogReadiness.latestCanaryDiffers === true && Boolean(latestCanaryAttempt.campaignId);
  const controls = campaignControls(campaign, executionEnabled, campaignStatus?.gate || {}, catalogReadiness);
  const showConfirm = campaignConfirmVisible(campaign) && !confirming;
  const zeroCommissionRequired = Number(summary.zeroCommissionProducts || campaign.zeroCommissionCount || 0) > 0;
  const canPrepareCampaign = previewReady && !prepareBlockedReason;
  const indexes = campaignStatus?.indexes || {};
  const exclusions = campaignStatus?.operationalExclusions?.products || [];
  const gate = campaignStatus?.gate || {};

  async function load(page = pagination.page || 1, campaignPage = campaignPagination.page || 1) {
    if (loadBusy.current) {
      loadQueued.current = true;
      return;
    }
    loadBusy.current = true;
    try {
      do {
        loadQueued.current = false;
        const [nextStatus, listed, nextCampaign, listedCampaign] = await Promise.all([
          api.giniChangedSync(),
          api.giniChangedPreviewProducts({ page, limit: 25, q, proposedAction, productType }),
          api.giniChangedSyncCampaign(),
          api.giniChangedSyncCampaignItems({ page: campaignPage, limit: 25 }),
        ]);
        setStatus(nextStatus);
        setProducts(listed.products || []);
        setPagination(listed.pagination || { page: 1, pages: 0, total: 0 });
        setCampaignStatus(nextCampaign);
        setCampaignItems(listedCampaign.items || []);
        setCampaignPagination(listedCampaign.pagination || { page: 1, pages: 0, total: 0 });
      } while (loadQueued.current);
    } finally {
      loadBusy.current = false;
    }
  }

  async function run(action) {
    if (actionLock.current || busy) return;
    actionLock.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      actionLock.current = false;
      setBusy(false);
    }
    load(1, 1).catch((err) => setError(err.message));
  }

  useEffect(() => {
    load(1, 1).catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    if (!previewRunning && !campaignPreparing && !campaignActive && !snapshotRefreshing) return undefined;
    const id = setInterval(() => {
      load(pagination.page || 1, campaignPagination.page || 1).catch(() => {});
    }, 2500);
    return () => clearInterval(id);
  }, [previewRunning, campaignPreparing, campaignActive, snapshotRefreshing, pagination.page, campaignPagination.page, q, proposedAction, productType]);

  const progressCards = [
    [t.giniTotalApproved, campaign.approvedCount || 0],
    [t.giniCreatedSuccessfully, campaign.createdSuccessCount || 0],
    [t.giniUpdatedSuccessfully, campaign.updatedSuccessCount || 0],
    [t.giniVerifiedChangedProducts, campaign.verifiedCount || 0],
    [t.giniAlreadyMatching, campaign.alreadyMatchingCount || 0],
    [t.giniPendingProducts, campaign.pendingCount || 0],
    [t.giniProcessing, campaign.processingCount || 0],
    [t.giniSkippedProducts, campaign.skippedCount || 0],
    [t.giniCurrentlyFailedProducts, campaign.failedCount || 0],
    [t.giniCancelledProducts, campaign.cancelledCount || 0],
    [t.giniRequiresRevalidation, campaign.requiresRevalidationCount || 0],
    [t.giniReconciliationRequired, campaign.reconciliationRequiredCount || 0],
    [t.giniQuarantinedProducts, campaign.quarantinedCount || 0],
  ];

  return (
    <div className="space-y-6">
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniChangedSync}</p>
        <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniChangedSyncHint}</p>
        <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniChangedPreviewReadOnly}</p>
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            className={BUTTON}
            disabled={busy || previewRunning || campaignActive}
            onClick={() => run(() => api.startGiniChangedPreview())}
          >
            {t.giniRunChangedPreview}
          </button>
          <button type="button" className={GHOST} disabled={busy || !previewRunning} onClick={() => run(() => api.pauseGiniChangedPreview())}>
            {t.giniPausePreview}
          </button>
          <button type="button" className={GHOST} disabled={busy || previewRunning || !previewResumable} onClick={() => run(() => api.resumeGiniChangedPreview())}>
            {t.giniResumePreview}
          </button>
          <button
            type="button"
            className={GHOST}
            disabled={busy || (!previewRunning && !previewResumable)}
            onClick={() => run(() => api.cancelGiniChangedPreview())}
          >
            {t.giniCancelPreview}
          </button>
          <button
            type="button"
            className={GHOST}
            disabled={busy || !preview.id}
            onClick={() => run(() => api.downloadGiniChangedPreviewCsv({ q, proposedAction, productType }))}
          >
            {t.giniExportPreview}
          </button>
        </div>
        {error ? <p className="mt-3 text-sm text-red-700">{error}</p> : null}
        <p className="mt-3 text-sm text-brown/55">
          {t.giniProductionGateStatus}: {productionGateEnabled ? t.giniProductionGateEnabled : t.giniProductionGateDisabled}
        </p>
        <p className="mt-1 text-sm text-brown/55">
          {t.giniCreatePilotGateStatus}: {createPilotFlagEnabled ? t.giniProductionGateEnabled : t.giniProductionGateDisabled}
        </p>
        <p className="mt-1 text-sm text-brown/55">
          {t.giniCatalogCanaryGateStatus}: {catalogCanaryFlagEnabled ? t.giniProductionGateEnabled : t.giniProductionGateDisabled}
        </p>
        <p className="mt-1 text-sm text-brown/55">
          {t.giniCatalogExecutionGateStatus}: {catalogExecutionFlagEnabled ? t.giniProductionGateEnabled : t.giniProductionGateDisabled}
        </p>
        <p className="mt-1 text-sm text-brown/55">{t.giniEnvRestartRequired}</p>
        {!executionEnabled ? <p className="mt-1 text-sm text-brown/55">{t.giniCampaignExecutionDisabled}</p> : null}
        <p className="mt-3 text-sm text-brown/70">
          {t.giniAuthorizingCanaryId}: {canaryReadiness.campaignId || t.giniCanaryVerificationMissing}
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label={t.giniCanaryCreateCount} value={canaryReadiness.createCount ?? 0} />
          <Stat label={t.giniCanaryUpdateCount} value={canaryReadiness.updateCount ?? 0} />
          <Stat label={t.giniCanaryVerifiedSuccesses} value={canaryReadiness.verifiedSuccesses ?? 0} />
          <Stat label={t.giniCanaryFailures} value={canaryReadiness.failedCount ?? 0} />
          <Stat label={t.giniCanaryUnresolved} value={canaryReadiness.unresolvedCount ?? 0} />
        </div>
        <p className="mt-3 text-sm text-brown/70">
          {t.giniCanaryVerificationStatus}:{" "}
          {canaryReadiness.verificationStatus === "verified_success"
            ? canaryReadiness.verificationStatus
            : canaryReadiness.verificationStatus || t.giniCanaryVerificationMissing}
        </p>
        {showLatestCanaryAttempt ? (
          <div className="mt-3 rounded-2xl bg-cream/70 p-3 text-sm text-brown/70">
            <p className="font-semibold text-brown">{t.giniLatestCanaryAttempt}</p>
            <p className="mt-1">
              {t.giniLatestCanaryAttemptId}: {latestCanaryAttempt.campaignId}
            </p>
            <p className="mt-1">
              {t.giniLatestCanaryAttemptStatus}: {latestCanaryAttempt.status || "—"}
            </p>
            <p className="mt-1">
              {t.giniCanaryCreateCount}: {latestCanaryAttempt.createCount ?? 0} · {t.giniCanaryUpdateCount}:{" "}
              {latestCanaryAttempt.updateCount ?? 0} · {t.giniCanaryVerifiedSuccesses}: {latestCanaryAttempt.verifiedSuccesses ?? 0} ·{" "}
              {t.giniCanaryFailures}: {latestCanaryAttempt.failedCount ?? 0} · {t.giniCanaryUnresolved}:{" "}
              {latestCanaryAttempt.unresolvedCount ?? 0}
            </p>
          </div>
        ) : null}
        <p className="mt-1 text-sm text-brown/70">
          {t.giniChangedSyncReadiness}: {catalogReadiness.adoptionReadinessState || "—"}
        </p>
        <p className="mt-1 text-sm text-brown/70">
          {t.giniBulkExecutionEligibility}: {catalogReadiness.bulkExecutionEligible ? t.giniBulkExecutionEligible : t.giniBulkExecutionBlocked}
        </p>
        {(catalogReadiness.bulkBlockedReasons || []).length ? (
          <div className="mt-1 text-sm text-brown/55">
            <p>{t.giniBulkExecutionBlockedReasons}</p>
            <ul className="mt-1 list-disc pl-5">
              {(catalogReadiness.bulkBlockedReasons || []).map((reason) => (
                <li key={reason}>{catalogBlockReasonLabel(t, reason)}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {indexes.ok === false ? <p className="mt-1 text-sm text-red-700">{t.giniMissingIndexBlocker}</p> : null}
        {exclusions.length ? (
          <div className="mt-1 text-sm text-brown/55">
            <p>{t.giniOperationalExclusions}</p>
            <ul className="mt-1 space-y-1">
              {exclusions.map((row) => (
                <li key={row.sku} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="whitespace-nowrap font-medium text-brown">{row.sku}</span>
                  <span className="min-w-0 break-words">({row.reason})</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {gate.restartRequiredAfterEnvChange ? <p className="sr-only">{t.giniEnvRestartRequired}</p> : null}
        <p className="mt-4 text-sm text-brown/70">{t.giniCatalogCampaignHint}</p>
        <label className="mt-3 flex items-start gap-2 text-sm text-brown">
          <input
            type="checkbox"
            checked={catalogCanary}
            onChange={(event) => {
              setCatalogCanary(event.target.checked);
              if (event.target.checked) {
                setCreatePilot(false);
                setUpdatePilot(false);
              }
            }}
          />
          {t.giniCatalogCanaryMode}
        </label>
        <label className="mt-2 flex items-start gap-2 text-sm text-brown">
          <input
            type="checkbox"
            checked={createPilot}
            onChange={(event) => {
              setCreatePilot(event.target.checked);
              setAckCreatePilot(false);
              if (event.target.checked) {
                setCatalogCanary(false);
                setUpdatePilot(false);
              }
            }}
          />
          {t.giniCreatePilotMode}
        </label>
        <label className="mt-2 flex items-start gap-2 text-sm text-brown">
          <input
            type="checkbox"
            checked={updatePilot}
            onChange={(event) => {
              setUpdatePilot(event.target.checked);
              if (event.target.checked) {
                setCatalogCanary(false);
                setCreatePilot(false);
                setAckCreatePilot(false);
              }
            }}
          />
          {t.giniUpdatePilotMode}
        </label>
        {createPilot ? (
          <label className="mt-2 flex items-start gap-2 text-sm text-brown">
            <input type="checkbox" checked={ackCreatePilot} onChange={(event) => setAckCreatePilot(event.target.checked)} />
            {t.giniAcknowledgeCreatePilot}
          </label>
        ) : null}
        {createPilot || updatePilot ? (
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <label className="block text-sm text-brown">
            {t.giniPilotProductIds}
            <textarea
              className={`${CONTROL} mt-1 min-h-20 rounded-3xl`}
              value={pilotProductIds}
              onChange={(event) => setPilotProductIds(event.target.value)}
              placeholder={t.giniPilotProductIdsHint}
            />
          </label>
          <label className="block text-sm text-brown">
            {t.giniPilotSkus}
            <textarea
              className={`${CONTROL} mt-1 min-h-20 rounded-3xl`}
              value={pilotSkus}
              onChange={(event) => setPilotSkus(event.target.value)}
              placeholder={t.giniPilotSkusHint}
            />
          </label>
        </div>
        ) : null}
        <button
          type="button"
          className={`${BUTTON} mt-3`}
          disabled={busy || !canPrepareCampaign}
          onClick={() =>
            run(async () => {
              await api.prepareGiniChangedSyncCampaign(
                createPilot
                  ? {
                      mode: "create_pilot",
                      productIds: parsedPilotProductIds,
                      skus: parsedPilotSkus,
                      acknowledgeCreatePilot: true,
                    }
                  : updatePilot
                    ? {
                        mode: "pilot",
                        productIds: parsedPilotProductIds,
                        skus: parsedPilotSkus,
                      }
                    : catalogCanary
                      ? { mode: "catalog_canary" }
                      : { mode: "catalog" }
              );
              setAckVisibility(false);
              setAckUnsupported(false);
              setAckZeroCommission(false);
            })
          }
        >
          {t.giniPrepareCampaign}
        </button>
        {prepareBlockedReason ? (
          <p className="mt-2 text-sm text-brown/70">{prepareCampaignBlockedMessage(t, prepareBlockedReason)}</p>
        ) : null}
        {preview.stale === true ? <p className="mt-2 text-sm font-semibold text-amber-800">{t.giniPreviewStale}</p> : null}
        <p className="mt-4 text-sm font-semibold text-brown">
          {t.giniPreviewStage}: {previewStageLabel(t, preview)}
        </p>
        <p className="mt-1 text-sm text-brown/55">
          {t.giniCatalogPages}: {preview.catalogPage || 0} / {preview.catalogLastPage || 0} · {t.giniCatalogProducts}:{" "}
          {preview.catalogUniqueCount || 0} / {preview.catalogRemoteTotal || 0}
          {preview.catalogComplete ? ` · ${t.giniCatalogComplete}` : preview.catalogSnapshotId ? ` · ${t.giniCatalogIncomplete}` : ""}
        </p>
        {preview.lastError ? <p className="mt-1 text-sm text-red-700">{preview.lastError}</p> : null}
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label={t.giniProcessedProducts} value={`${preview.processedCount || 0} / ${preview.totalCount || 0}`} />
          <Stat label={t.giniElapsedTime} value={formatElapsed(preview.elapsedMs)} />
          <Stat label={t.giniEstimatedRemaining} value={preview.estimatedRemainingMs ? formatElapsed(preview.estimatedRemainingMs) : "—"} />
          <Stat label={t.giniChangedProducts} value={preview.changedCount || 0} />
          <Stat label={t.giniReadyCreateSimple} value={counts.READY_TO_CREATE_SIMPLE || 0} />
          <Stat label={t.giniReadyUpdateSimple} value={counts.READY_TO_UPDATE_SIMPLE || 0} />
          <Stat label={t.giniZeroStockCount} value={preview.zeroStockCount || 0} />
          <Stat label={t.giniBlocked} value={counts.BLOCKED || 0} />
          <Stat label={t.giniUpToDate} value={counts.UP_TO_DATE || 0} />
          <Stat label={t.giniUnsupportedOps} value={counts.UNSUPPORTED_OPERATION || 0} />
        </div>
        <p className="mt-3 text-sm text-brown/55">
          {t.giniBatchLimit}: {campaignStatus?.batchLimit ?? status?.batchLimit ?? "—"} · {t.giniWriteConcurrency}: {campaignStatus?.concurrency || 1}
        </p>
      </section>

      {campaign.id ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniChangedSyncSummary}</p>
          <p className="mt-2 text-sm font-semibold text-brown">
            {t.giniChangedSync}: {campaignStatusLabel(t, campaign.status)}
          </p>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label={t.giniTotalApproved} value={summary.totalApproved ?? campaign.approvedCount} />
            <Stat label={t.giniProductsToCreate} value={summary.productsToCreate ?? campaign.approvedCreateCount} />
            <Stat label={t.giniProductsToUpdate} value={summary.productsToUpdate ?? campaign.approvedUpdateCount} />
            <Stat label={t.giniBlockedUnsupported} value={summary.blockedAndUnsupported || 0} />
            <Stat label={t.giniUpToDate} value={summary.alreadyUpToDate || 0} />
            <Stat label={t.giniZeroStockCount} value={summary.zeroStockProducts ?? campaign.zeroStockCount} />
            <Stat label={t.giniZeroCommission} value={summary.zeroCommissionProducts ?? campaign.zeroCommissionCount} />
            <Stat label={t.giniPreviouslyVerifiedExclusions} value={summary.previouslyVerifiedExclusions ?? campaign.excludedCount} />
            <Stat label={t.giniManualReviewProducts} value={summary.manualReviewProducts ?? campaign.manualReviewCount} />
            <Stat label={t.giniOwnershipRejections} value={summary.ownershipRejections ?? campaign.ownershipRejectionCount ?? 0} />
            <Stat label={t.giniUpdatesWithoutIdentity} value={campaign.ownershipDiagnostics?.noIdentity ?? 0} />
            <Stat label={t.giniBatchLimit} value={summary.batchLimit ?? campaign.batchLimit} />
            <Stat label={t.giniWriteConcurrency} value={summary.writeConcurrency || 1} />
          </div>
          <p className="mt-3 text-sm text-brown/55">{t.giniNoLiveWritesUntilConfirm}</p>
          <p className="mt-1 text-sm text-brown/55">
            {t.giniCampaignScopeMode}: {campaign.approvalScope?.mode || "catalog"} · {t.giniApprovedCreates}: {campaign.approvedCreateCount || 0} ·{" "}
            {t.giniApprovedUpdates}: {campaign.approvedUpdateCount || 0}
          </p>
          {campaign.approvalScope?.productIds?.length ? (
            <>
              <p className="mt-1 text-sm text-brown/55">
                {t.giniApprovedPilotScope}: {(campaign.approvalScope?.productIds || []).join(", ") || "—"} · {t.giniPilotMaximum}:{" "}
                {campaign.approvalScope?.maxParentProducts || 5}
              </p>
              <p className="mt-1 text-sm text-brown/55">
                {t.giniApprovedPilotSkus}: {(campaign.approvalScope?.skus || []).join(", ") || "—"}
              </p>
            </>
          ) : null}
          {campaign.scopedRevalidation?.pairs?.length ? (
            <div className="mt-4 rounded-3xl bg-cream p-4 text-sm text-brown">
              <p className="font-semibold">{t.giniScopedRevalidationTitle}</p>
              <p className="mt-1 text-brown/70">{t.giniScopedRevalidationHint}</p>
              {campaign.scopedRevalidation.pairs.map((pair) => (
                <div key={pair.productId} className="mt-3 space-y-1">
                  <p>
                    {pair.sku} · {pair.productId}
                  </p>
                  <p>
                    {t.giniScopedOperation}: {pair.operation}
                  </p>
                  <p>
                    {t.giniScopedPrice}: {pair.approvedPrice} · {t.giniScopedStock}: {pair.approvedStock}
                  </p>
                  <p className="break-all">
                    {t.giniScopedFingerprint}: {pair.sourceFingerprint}
                  </p>
                  <p className="break-all">
                    {t.giniScopedMappingStamp}: {pair.scopedMappingStamp}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
          {showConfirm ? (
            <>
              <label className="mt-4 flex items-start gap-2 text-sm text-brown">
                <input type="checkbox" checked={ackVisibility} onChange={(event) => setAckVisibility(event.target.checked)} />
                {t.giniAcknowledgeVisibility}
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm text-brown">
                <input type="checkbox" checked={ackUnsupported} onChange={(event) => setAckUnsupported(event.target.checked)} />
                {t.giniAcknowledgeUnsupported}
              </label>
              {zeroCommissionRequired ? (
                <label className="mt-2 flex items-start gap-2 text-sm text-brown">
                  <input type="checkbox" checked={ackZeroCommission} onChange={(event) => setAckZeroCommission(event.target.checked)} />
                  {t.giniAcknowledgeZeroCommission}
                </label>
              ) : null}
              {campaign.catalogSnapshotRefreshRequired ? (
                <p className="mt-3 text-sm text-red-700">{t.giniCatalogSnapshotRefreshRequired}</p>
              ) : null}
              {Number(campaign.snapshotRefreshReviewCount || campaign.requiresRevalidationCount || 0) > 0 ? (
                <p className="mt-2 text-sm text-brown/70">
                  {t.giniCatalogSnapshotReviewRequired}: {campaign.snapshotRefreshReviewCount || campaign.requiresRevalidationCount}
                </p>
              ) : null}
              <button
                type="button"
                className={`${BUTTON} mt-4`}
                disabled={
                  busy ||
                  confirming ||
                  campaign.catalogSnapshotRefreshRequired === true ||
                  snapshotRefreshing ||
                  !ackVisibility ||
                  !ackUnsupported ||
                  (zeroCommissionRequired && !ackZeroCommission)
                }
                onClick={() => {
                  if (busy || confirming) return;
                  setConfirming(true);
                  run(async () => {
                    await api.confirmGiniChangedSyncCampaign({
                      campaignId: campaign.id,
                      confirm: true,
                      acknowledgeVisibility: true,
                      acknowledgeUnsupported: true,
                      acknowledgeZeroCommission: zeroCommissionRequired,
                    });
                  }).finally(() => setConfirming(false));
                }}
              >
                {t.giniConfirmCampaign}
              </button>
            </>
          ) : null}
          {campaign.status === "confirmed" && !executionEnabled ? (
            <p className="mt-3 text-sm text-brown/55">{t.giniCampaignConfirmedAwaitingApproval}</p>
          ) : null}
          {controls.start ? (
            <button
              type="button"
              className={`${BUTTON} mt-4`}
              disabled={busy}
              onClick={() => run(() => api.startGiniChangedSyncCampaign({ campaignId: campaign.id }))}
            >
              {t.giniStartExecution}
            </button>
          ) : null}
        </section>
      ) : null}

      {campaign.id ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="text-sm font-semibold text-brown">
            {t.giniChangedSync}: {campaignStatusLabel(t, campaign.status)}
          </p>
          <p className="mt-2 text-sm text-brown/55">
            {t.giniProgress}: {campaignProgressPercentage(campaign)}% · {t.giniCurrentInternalBatch}: {campaign.currentBatchJobId || "—"} ·{" "}
            {t.giniElapsedTime}: {formatElapsed(campaign.elapsedMs)} · {t.giniEstimatedRemaining}: {campaignEtaLabel(campaign, formatElapsed)} ·{" "}
            {t.giniLastActivity}: {formatWhen(campaign.lastActivityAt)}
          </p>
          {campaign.lastError ? <p className="mt-2 text-sm text-red-700">{campaign.lastError}</p> : null}
          {campaign.snapshotRefreshError ? <p className="mt-1 text-sm text-red-700">{campaign.snapshotRefreshError}</p> : null}
          {campaign.catalogSnapshotRefreshRequired ? (
            <p className="mt-1 text-sm text-red-700">{t.giniCatalogSnapshotRefreshRequired}</p>
          ) : null}
          {campaign.pauseReason ? <p className="mt-1 text-sm text-brown/55">{t.giniPauseReason}: {campaign.pauseReason}</p> : null}
          {campaign.rateLimitCooldownUntil ? (
            <p className="mt-1 text-sm text-brown/55">
              {t.giniRateLimitCooldown}: {formatWhen(campaign.rateLimitCooldownUntil)}
              {campaign.rateLimitRetryAfter ? ` · Retry-After ${campaign.rateLimitRetryAfter}` : ""}
            </p>
          ) : null}
          {resumeBlockedMessage(t, campaign.resumeBlockedReason) ? (
            <p className="mt-1 text-sm text-red-700">{resumeBlockedMessage(t, campaign.resumeBlockedReason)}</p>
          ) : null}
          {campaign.reconciliation?.unresolvedCount ? (
            <div className="mt-3 rounded-2xl bg-cream p-4 text-sm text-brown">
              <p className="font-semibold">{t.giniReconciliationStatus}</p>
              <p className="mt-1">
                {t.giniReconciliationUnresolved}: {campaign.reconciliation.unresolvedCount}
              </p>
              <p className="mt-1">
                {t.giniResumePermitted}: {campaign.reconciliation.resumePermitted ? t.giniYes : t.giniNo}
              </p>
              {campaign.reconciliation.nextRetryAt ? (
                <p className="mt-1">
                  {t.giniNextRetryAt}: {formatWhen(campaign.reconciliation.nextRetryAt)}
                </p>
              ) : null}
              {(campaign.reconciliation.items || []).map((item) => (
                <div key={`${item.sku}-${item.brownstoreProductId}`} className="mt-2">
                  <p>
                    {t.giniAffectedSku}: {item.sku || "—"} · {item.classification || item.reason || "—"}
                  </p>
                  <p>
                    {t.giniExactIdentityVerified}: {item.exactIdentityVerified ? t.giniYes : t.giniNo} · {t.giniAbsenceEstablished}:{" "}
                    {item.absenceEstablished ? t.giniYes : t.giniNo} · {t.giniRetrySafe}: {item.retrySafe ? t.giniYes : t.giniNo}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
          {campaign.quarantinedCount || campaign.reconciliation?.quarantinedCount ? (
            <div className="mt-3 rounded-2xl bg-cream p-4 text-sm text-brown">
              <p className="font-semibold">{t.giniQuarantinedProducts}</p>
              <p className="mt-1">
                {t.giniQuarantinedProducts}: {campaign.quarantinedCount || campaign.reconciliation?.quarantinedCount || 0}
              </p>
              {(campaign.reconciliation?.quarantinedItems || []).map((item) => (
                <div key={`quarantine-${item.sku}-${item.brownstoreProductId}`} className="mt-2">
                  <p>
                    {t.giniAffectedSku}: {item.sku || "—"} · {item.reason || item.status || "—"}
                  </p>
                  <p>
                    {t.giniUnresolvedWriteLock}: {item.unresolvedWriteLock ? t.giniYes : t.giniNo}
                  </p>
                </div>
              ))}
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={GHOST} disabled={busy || !controls.pause} onClick={() => run(() => api.pauseGiniChangedSyncCampaign())}>
              {t.giniPauseSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !controls.resume}
              onClick={() => run(() => api.resumeGiniChangedSyncCampaign({ campaignId: campaign.id }))}
            >
              {t.giniResumeSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !controls.cancel}
              onClick={() => setCancelling(true)}
            >
              {t.giniCancelSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !controls.recover}
              onClick={() => setRecovering(true)}
            >
              {t.giniRecoverCampaign}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !controls.refreshSnapshot}
              onClick={() => run(() => api.refreshGiniChangedSyncCampaignSnapshot({ campaignId: campaign.id }))}
            >
              {t.giniRefreshCatalogSnapshot}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !controls.reconcile}
              onClick={() => run(() => api.reconcileGiniChangedSyncCampaign({ campaignId: campaign.id, confirm: true }))}
            >
              {t.giniReconcileReads}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !controls.quarantine}
              onClick={() => setQuarantining(true)}
            >
              {t.giniQuarantineItem}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !campaign.id}
              onClick={() => run(() => api.downloadGiniChangedSyncCampaignCsv({ campaignId: campaign.id }))}
            >
              {t.giniExportCampaign}
            </button>
          </div>
          {quarantining ? (
            <div className="mt-4 rounded-2xl bg-cream p-4">
              <p className="text-sm text-brown">{t.giniQuarantineConfirm}</p>
              <p className="mt-2 text-sm text-brown/70">{t.giniQuarantineHint}</p>
              <p className="mt-2 text-sm text-brown">
                {t.giniAffectedSku}: {campaign.reconciliation?.items?.[0]?.sku || "—"}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy || !campaign.reconciliation?.items?.[0]?.sku}
                  onClick={() =>
                    run(async () => {
                      const unresolved = campaign.reconciliation?.items?.[0] || {};
                      if (!unresolved.sku) return;
                      await api.quarantineGiniChangedSyncCampaignItem({
                        campaignId: campaign.id,
                        sku: unresolved.sku,
                        confirm: true,
                        approveQuarantine: true,
                      });
                      setQuarantining(false);
                    })
                  }
                >
                  {t.giniConfirmQuarantine}
                </button>
                <button type="button" className={GHOST} disabled={busy} onClick={() => setQuarantining(false)}>
                  {t.giniKeepCampaign}
                </button>
              </div>
            </div>
          ) : null}
          {recovering ? (
            <div className="mt-4 rounded-2xl bg-cream p-4">
              <p className="text-sm text-brown">{t.giniRecoverCampaignConfirm}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await api.recoverGiniChangedSyncCampaign({ campaignId: campaign.id, confirm: true, approveRecovery: true });
                      setRecovering(false);
                    })
                  }
                >
                  {t.giniConfirmRecoverCampaign}
                </button>
                <button type="button" className={GHOST} disabled={busy} onClick={() => setRecovering(false)}>
                  {t.giniKeepCampaign}
                </button>
              </div>
            </div>
          ) : null}
          {cancelling ? (
            <div className="mt-4 rounded-2xl bg-cream p-4">
              <p className="text-sm text-brown">{t.giniCancelCampaignConfirm}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      if (["preparing", "prepared", "interrupted"].includes(campaign.status) || (campaign.status === "failed" && campaign.manifestFrozen !== true && !campaign.startedAt)) {
                        await api.cancelGiniChangedSyncCampaignPreparation();
                      } else {
                        await api.cancelGiniChangedSyncCampaign({ campaignId: campaign.id });
                      }
                      setCancelling(false);
                    })
                  }
                >
                  {t.giniConfirmCancelCampaign}
                </button>
                <button type="button" className={GHOST} disabled={busy} onClick={() => setCancelling(false)}>
                  {t.giniKeepCampaign}
                </button>
              </div>
            </div>
          ) : null}
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {progressCards.map(([label, value]) => (
              <Stat key={label} label={label} value={value} />
            ))}
          </div>
          <div className="mt-5 overflow-x-auto">
            <table className="min-w-full text-start text-sm text-brown">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-brown/45">
                  <th className="px-3 py-2">SKU</th>
                  <th className="px-3 py-2">{t.giniApprovedOperation}</th>
                  <th className="px-3 py-2">{t.giniCompletedResult}</th>
                  <th className="px-3 py-2">{t.giniPrimaryBlocker}</th>
                  <th className="px-3 py-2">{t.giniVisibilityPolicy}</th>
                </tr>
              </thead>
              <tbody>
                {campaignItems.length ? (
                  campaignItems.map((row) => (
                    <tr key={row.id} className="border-t border-brown/5">
                      <td className="px-3 py-2">{row.sku || "—"}</td>
                      <td className="px-3 py-2">{actionLabel(t, row.requestedAction)}</td>
                      <td className="px-3 py-2">{row.status}</td>
                      <td className="px-3 py-2">{codeLabel(t, row.reason) || "—"}</td>
                      <td className="px-3 py-2">{visibilityTransition(t, row)}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td className="px-3 py-4 text-brown/55" colSpan={5}>
                      {t.giniPreviewEmpty}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              className={GHOST}
              disabled={busy || campaignPagination.page <= 1}
              onClick={() => run(() => load(pagination.page || 1, campaignPagination.page - 1))}
            >
              ‹
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || campaignPagination.page >= campaignPagination.pages}
              onClick={() => run(() => load(pagination.page || 1, campaignPagination.page + 1))}
            >
              ›
            </button>
          </div>
        </section>
      ) : null}

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="grid gap-3 md:grid-cols-3">
          <input className={CONTROL} value={q} onChange={(event) => setQ(event.target.value)} placeholder={t.giniSearchPreview} />
          <select className={CONTROL} value={proposedAction} onChange={(event) => setProposedAction(event.target.value)}>
            <option value="">{t.giniAllActions}</option>
            <option value="READY_TO_CREATE_SIMPLE">{t.giniActionReadyCreateSimple}</option>
            <option value="READY_TO_UPDATE_SIMPLE">{t.giniActionReadyUpdateSimple}</option>
            <option value="READY_TO_CREATE_COLOR_VARIANTS">{t.giniActionReadyCreateColor}</option>
            <option value="READY_TO_UPDATE_COLOR_VARIANTS">{t.giniActionReadyUpdateColor}</option>
            <option value="READY_TO_CREATE_SIZE_VARIANTS">{t.giniActionReadyCreateSize}</option>
            <option value="READY_TO_UPDATE_SIZE_VARIANTS">{t.giniActionReadyUpdateSize}</option>
            <option value="READY_TO_CREATE_COLOR_SIZE_VARIANTS">{t.giniActionReadyCreateColorSize}</option>
            <option value="READY_TO_UPDATE_COLOR_SIZE_VARIANTS">{t.giniActionReadyUpdateColorSize}</option>
            <option value="UP_TO_DATE">{t.giniActionUpToDate}</option>
            <option value="LOCALLY_UNCHANGED">{t.giniActionLocallyUnchanged}</option>
            <option value="BLOCKED">{t.giniActionBlocked}</option>
            <option value="REMOTE_VERIFICATION_REQUIRED">{t.giniActionRemoteRequired}</option>
            <option value="UNSUPPORTED_OPERATION">{t.giniActionUnsupported}</option>
          </select>
          <select className={CONTROL} value={productType} onChange={(event) => setProductType(event.target.value)}>
            <option value="">{t.giniAllProductTypes}</option>
            <option value="simple">{t.giniTypeSimple}</option>
            <option value="color_only">{t.giniTypeColorOnly}</option>
            <option value="size_only">{t.giniTypeSizeOnly}</option>
            <option value="color_size">{t.giniTypeColorSize}</option>
          </select>
        </div>
        <button type="button" className={`${GHOST} mt-3`} disabled={busy} onClick={() => run(() => load(1, campaignPagination.page || 1))}>
          {t.giniRefreshPreview}
        </button>
        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-start text-sm text-brown">
            <thead>
              <tr className="text-[11px] uppercase tracking-wide text-brown/45">
                <th className="px-3 py-2">SKU</th>
                <th className="px-3 py-2">{t.giniProductType}</th>
                <th className="px-3 py-2">{t.giniAllActions}</th>
                <th className="px-3 py-2">{t.giniBeforeAfterPrice}</th>
                <th className="px-3 py-2">{t.giniBeforeAfterStock}</th>
                <th className="px-3 py-2">{t.giniPrimaryBlocker}</th>
              </tr>
            </thead>
            <tbody>
              {products.length ? (
                products.map((row) => (
                  <tr
                    key={row.id}
                    className={`border-t border-brown/5 ${row.remoteCategoryCheck?.mismatch ? "bg-amber-50" : ""}`}
                  >
                    <td className="px-3 py-2">{row.sku || "—"}</td>
                    <td className="px-3 py-2">{row.productType}</td>
                    <td className="px-3 py-2">
                      {actionLabel(t, row.proposedAction)}
                      {row.provisional ? <span className="mt-1 block text-brown/45">{t.giniReviewProvisional}</span> : null}
                    </td>
                    <td className="px-3 py-2">
                      {row.remotePrice ?? "—"} → {row.proposedPrice ?? "—"}
                    </td>
                    <td className="px-3 py-2">
                      {row.remoteStock ?? "—"} → {row.proposedStock ?? "—"}
                    </td>
                    <td className="px-3 py-2">
                      {row.primaryBlocker || "—"}
                      {row.remoteCategoryCheck?.state === "mismatch" ? (
                        <span className="mt-1 block font-semibold text-amber-800">{t.giniRemoteCategoryMismatch}</span>
                      ) : row.remoteCategoryCheck?.state === "unavailable" && row.remoteGiniId ? (
                        <span className="mt-1 block text-brown/45">{t.giniRemoteCategoryUnavailable}</span>
                      ) : null}
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td className="px-3 py-4 text-brown/55" colSpan={6}>
                    {t.giniPreviewEmpty}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            className={GHOST}
            disabled={busy || pagination.page <= 1}
            onClick={() => run(() => load(pagination.page - 1, campaignPagination.page || 1))}
          >
            ‹
          </button>
          <button
            type="button"
            className={GHOST}
            disabled={busy || pagination.page >= pagination.pages}
            onClick={() => run(() => load(pagination.page + 1, campaignPagination.page || 1))}
          >
            ›
          </button>
        </div>
      </section>
    </div>
  );
}
