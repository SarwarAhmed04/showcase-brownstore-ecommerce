import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";
import {
  codeLabel,
  completedResultLabel,
  confirmationActionVisible,
  jobStatusLabel,
  visibilityTransition,
} from "../../../lib/giniFullSyncDisplay";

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
  const [products, setProducts] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, pages: 0, total: 0 });
  const [items, setItems] = useState([]);
  const [prepared, setPrepared] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [proposedAction, setProposedAction] = useState("");
  const [productType, setProductType] = useState("");
  const [ackVisibility, setAckVisibility] = useState(false);
  const [ackUnsupported, setAckUnsupported] = useState(false);
  const preparedRef = useRef(null);

  const preview = status?.preview || {};
  const job = status?.job || {};
  const previewRunning = ["preparing", "running"].includes(preview.status);
  const previewResumable = ["paused", "interrupted", "failed"].includes(preview.status) && preview.complete !== true;
  const syncRunning = ["queued", "running", "cancel_requested"].includes(job.status);
  const previewReady = preview.status === "completed" && preview.complete === true && preview.stale !== true;
  const counts = preview.actionCounts || {};
  const batchProgress = status?.batchProgress || {};
  const jobActive = ["awaiting_confirmation", "queued", "running", "paused", "cancel_requested", "interrupted"].includes(job.status);
  const canStartFirstBatch = previewReady && !jobActive && !(batchProgress.completedBatches > 0);
  const canStartNextBatch = previewReady && Boolean(batchProgress.canStartNextBatch) && !busy;
  const confirmationJob = prepared?.job?.status === "awaiting_confirmation" ? prepared.job : job;
  const previewRows = prepared?.preview?.products || job.manifest || [];
  const confirmationConsumed = Boolean(confirmationJob?.confirmationConsumed || prepared?.confirmationConsumed);

  function rememberPrepared(next) {
    preparedRef.current = next;
    setPrepared(next);
  }

  async function restorePendingConfirmation(nextStatus) {
    if (!nextStatus?.pendingConfirmation?.active) return nextStatus;
    if (preparedRef.current?.confirmationToken && preparedRef.current?.job?.id === nextStatus.job?.id) {
      return nextStatus;
    }
    const restored = await api.restoreGiniChangedSync();
    rememberPrepared(restored);
    setAckVisibility(false);
    setAckUnsupported(false);
    return nextStatus;
  }

  async function load(page = pagination.page || 1) {
    const [nextStatus, listed] = await Promise.all([
      api.giniChangedSync(),
      api.giniChangedPreviewProducts({ page, limit: 25, q, proposedAction, productType }),
    ]);
    setStatus(nextStatus);
    setItems(nextStatus.items || []);
    setProducts(listed.products || []);
    setPagination(listed.pagination || { page: 1, pages: 0, total: 0 });
    await restorePendingConfirmation(nextStatus);
    if (nextStatus.job?.status !== "awaiting_confirmation" && preparedRef.current && !preparedRef.current.confirmationConsumed) {
      rememberPrepared({
        ...preparedRef.current,
        confirmationConsumed: Boolean(nextStatus.job?.confirmationConsumed),
        confirmationToken: nextStatus.job?.confirmationConsumed ? "" : preparedRef.current.confirmationToken,
        job: nextStatus.job || preparedRef.current.job,
      });
    }
  }

  async function run(action) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
    load(1).catch((err) => setError(err.message));
  }

  useEffect(() => {
    load(1).catch((err) => setError(err.message));
  }, []);

  useEffect(() => {
    if (!previewRunning && !syncRunning && job.status !== "awaiting_confirmation") return undefined;
    const id = setInterval(() => {
      load(pagination.page || 1).catch(() => {});
    }, 2500);
    return () => clearInterval(id);
  }, [previewRunning, syncRunning, job.status, pagination.page, q, proposedAction, productType]);

  const showConfirm = confirmationActionVisible({ prepared, job: confirmationJob, confirming });
  const summary = prepared?.summary || status?.summary;
  const showExecutionPreview = Boolean(prepared || previewRows.length);
  const summaryCards = [
    [t.giniSelectedProducts, job.selectedCount || 0],
    [t.giniPendingProducts, job.pendingCount || 0],
    [t.giniProcessing, job.processingCount || 0],
    [t.giniCreatedSuccessfully, job.createdSuccessCount || 0],
    [t.giniUpdatedSuccessfully, job.updatedSuccessCount || 0],
    [t.giniSkippedProducts, job.skippedCount || 0],
    [t.giniCurrentlyFailedProducts, job.failedCount || 0],
    [t.giniReconciliationRequired, job.reconciliationRequiredCount || 0],
    [t.giniHistoricalFailedRequests, job.failedRequests || 0],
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
            disabled={busy || previewRunning || syncRunning}
            onClick={() => run(() => api.startGiniChangedPreview())}
          >
            {t.giniRunChangedPreview}
          </button>
          <button
            type="button"
            className={BUTTON}
            disabled={
              busy ||
              !canStartFirstBatch ||
              previewRunning ||
              syncRunning ||
              job.status === "awaiting_confirmation" ||
              prepared?.job?.status === "awaiting_confirmation"
            }
            onClick={() =>
              run(async () => {
                const result = await api.prepareGiniChangedSync();
                rememberPrepared(result);
                setAckVisibility(false);
                setAckUnsupported(false);
              })
            }
          >
            {t.giniStartChangedSync}
          </button>
          <button
            type="button"
            className={BUTTON}
            disabled={
              busy ||
              !canStartNextBatch ||
              previewRunning ||
              syncRunning ||
              job.status === "awaiting_confirmation" ||
              prepared?.job?.status === "awaiting_confirmation"
            }
            onClick={() =>
              run(async () => {
                const result = await api.prepareNextGiniChangedSync();
                rememberPrepared(result);
                setAckVisibility(false);
                setAckUnsupported(false);
              })
            }
          >
            {t.giniStartNextBatch}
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
        <p className="mt-4 text-sm font-semibold text-brown">
          {t.giniPreviewStage}: {previewStageLabel(t, preview)}
        </p>
        <p className="mt-1 text-sm text-brown/55">
          {t.giniCatalogPages}: {preview.catalogPage || 0} / {preview.catalogLastPage || 0} · {t.giniCatalogProducts}:{" "}
          {preview.catalogUniqueCount || 0} / {preview.catalogRemoteTotal || 0}
          {preview.catalogComplete ? ` · ${t.giniCatalogComplete}` : preview.catalogSnapshotId ? ` · ${t.giniCatalogIncomplete}` : ""}
        </p>
        {preview.catalogFailedPage || (preview.catalogFailedPages || []).length ? (
          <p className="mt-1 text-sm text-red-700">
            {t.giniCatalogFailedPage}: {preview.catalogFailedPage || (preview.catalogFailedPages || []).join(", ")}
            {preview.catalogErrorClassification ? ` · ${preview.catalogErrorClassification}` : ""}
            {preview.catalogFailedPage || preview.catalogHttpStatus ? ` · HTTP ${preview.catalogHttpStatus || 0}` : ""}
            {preview.catalogRetryCount ? ` · ${t.giniCatalogRetryCount}: ${preview.catalogRetryCount}` : ""}
            {preview.lastError ? ` · ${preview.lastError}` : ""}
          </p>
        ) : preview.lastError ? (
          <p className="mt-1 text-sm text-red-700">{preview.lastError}</p>
        ) : null}
        {preview.catalogNeedsFreshFetch ? <p className="mt-1 text-sm text-red-700">{t.giniCatalogFreshFetchRequired}</p> : null}
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label={t.giniProcessedProducts} value={`${preview.processedCount || 0} / ${preview.totalCount || 0}`} />
          <Stat label={t.giniElapsedTime} value={formatElapsed(preview.elapsedMs)} />
          <Stat label={t.giniEstimatedRemaining} value={formatElapsed(preview.estimatedRemainingMs)} />
          <Stat label={t.giniChangedProducts} value={preview.changedCount || 0} />
          <Stat label={t.giniReadyCreateSimple} value={counts.READY_TO_CREATE_SIMPLE || 0} />
          <Stat label={t.giniReadyUpdateSimple} value={counts.READY_TO_UPDATE_SIMPLE || 0} />
          <Stat label={t.giniReadyCreateColor} value={counts.READY_TO_CREATE_COLOR_VARIANTS || 0} />
          <Stat label={t.giniReadyUpdateColor} value={counts.READY_TO_UPDATE_COLOR_VARIANTS || 0} />
          <Stat label={t.giniReadyCreateSize} value={counts.READY_TO_CREATE_SIZE_VARIANTS || 0} />
          <Stat label={t.giniReadyUpdateSize} value={counts.READY_TO_UPDATE_SIZE_VARIANTS || 0} />
          <Stat label={t.giniReadyCreateColorSize} value={counts.READY_TO_CREATE_COLOR_SIZE_VARIANTS || 0} />
          <Stat label={t.giniReadyUpdateColorSize} value={counts.READY_TO_UPDATE_COLOR_SIZE_VARIANTS || 0} />
          <Stat label={t.giniZeroStockCount} value={preview.zeroStockCount || 0} />
          <Stat label={t.giniBlocked} value={counts.BLOCKED || 0} />
          <Stat label={t.giniRemoteRequired} value={counts.REMOTE_VERIFICATION_REQUIRED || 0} />
          <Stat label={t.giniUpToDate} value={counts.UP_TO_DATE || 0} />
          <Stat label={t.giniLocallyUnchanged} value={counts.LOCALLY_UNCHANGED || 0} />
          <Stat label={t.giniUnsupportedOps} value={counts.UNSUPPORTED_OPERATION || 0} />
          <Stat label={t.giniFailedEvaluations} value={preview.failedEvaluations || 0} />
        </div>
        <p className="mt-3 text-sm text-brown/55">
          {t.giniMissingCollectionMappings}: {preview.blockerCounts?.missing_collection_mapping || 0} · {t.giniUnapprovedVariantSkus}:{" "}
          {preview.blockerCounts?.unapproved_variant_sku || 0}
        </p>
        <p className="mt-1 text-sm text-brown/55">
          {t.giniBatchLimit}: {status?.batchLimit ?? "—"} · {t.giniChangedSyncBatchHint}
        </p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label={t.giniRemainingEligible} value={batchProgress.remainingEligible || 0} />
          <Stat label={t.giniVerifiedChangedProducts} value={batchProgress.verifiedCount || 0} />
          <Stat label={t.giniCompletedBatches} value={batchProgress.completedBatches || 0} />
          <Stat label={t.giniDeferredByBatchLimit} value={Math.max(0, (batchProgress.remainingEligible || 0) - (batchProgress.nextBatchSize || 0))} />
        </div>
      </section>

      {showExecutionPreview ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniChangedSyncSummary}</p>
          {confirmationConsumed ? <p className="mt-2 text-sm font-semibold text-brown">{t.giniConfirmationConsumed}</p> : null}
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label={t.giniProductsToCreate} value={summary?.productsToCreate ?? job.createCount} />
            <Stat label={t.giniProductsToUpdate} value={summary?.productsToUpdate ?? job.updateCount} />
            <Stat label={t.giniVariantParents} value={summary?.variantParents ?? job.variantParentCount} />
            <Stat label={t.giniChangedChildVariants} value={summary?.changedChildVariants ?? job.variantChildCount} />
            <Stat label={t.giniZeroStockCount} value={summary?.zeroStockProducts} />
            <Stat label={t.giniZeroCommission} value={summary?.productsWithoutPricingRules ?? job.zeroCommissionCount} />
            <Stat label={t.giniBlocked} value={summary?.blockedProducts ?? job.blockedCount} />
            <Stat label={t.giniDeferredByBatchLimit} value={summary?.deferredByBatchLimit} />
          </div>
          <p className="mt-3 text-sm text-brown/55">{t.giniNoLiveWritesUntilConfirm}</p>
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full text-left text-sm text-brown">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-brown/45">
                  <th className="px-3 py-2">SKU</th>
                  <th className="px-3 py-2">{t.giniColAction || t.giniAllActions}</th>
                  <th className="px-3 py-2">{t.giniBeforeAfterPrice}</th>
                  <th className="px-3 py-2">{t.giniBeforeAfterStock}</th>
                  <th className="px-3 py-2">{t.giniVisibilityPolicy || "Visibility"}</th>
                </tr>
              </thead>
              <tbody>
                {previewRows.map((row) => (
                  <tr key={row.brownstoreProductId || row.sku} className="border-t border-brown/5">
                    <td className="px-3 py-2">{row.sku || "—"}</td>
                    <td className="px-3 py-2">{actionLabel(t, row.requestedAction || row.proposedAction)}</td>
                    <td className="px-3 py-2">
                      {row.currentPrice ?? "—"} → {row.approvedPrice ?? row.proposedPrice ?? "—"}
                    </td>
                    <td className="px-3 py-2">
                      {row.currentStock ?? "—"} → {row.approvedStock ?? row.proposedStock ?? "—"}
                    </td>
                    <td className="px-3 py-2">{visibilityTransition(t, row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
              <button
                type="button"
                className={`${BUTTON} mt-4`}
                disabled={busy || confirming || !ackVisibility || !ackUnsupported || prepared.backup?.ok === false}
                onClick={() => {
                  if (busy || confirming || !prepared?.confirmationToken) return;
                  setConfirming(true);
                  run(async () => {
                    await api.confirmGiniChangedSync({
                      jobId: prepared.job.id,
                      confirmationToken: prepared.confirmationToken,
                      confirm: true,
                      acknowledgeVisibility: true,
                      acknowledgeNoUnsupported: true,
                    });
                    rememberPrepared(prepared ? { ...prepared, confirmationConsumed: true, confirmationToken: "" } : prepared);
                  }).finally(() => setConfirming(false));
                }}
              >
                {t.giniConfirmExecution}
              </button>
            </>
          ) : null}
        </section>
      ) : null}

      {job?.id ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="text-sm font-semibold text-brown">
            {t.giniChangedSync}: {jobStatusLabel(t, job.status)}
          </p>
          <p className="mt-2 text-sm text-brown/55">
            {job.currentSku || "—"} · {t.giniProgress}: {job.percentage || 0}% · {t.giniElapsedTime}: {formatElapsed(job.totalDurationMs ?? job.elapsedMs)} · {t.giniLastActivity}: {formatWhen(job.lastActivityAt)}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={GHOST} disabled={busy || !syncRunning} onClick={() => run(() => api.pauseGiniChangedSync())}>
              {t.giniPauseSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !["paused", "interrupted"].includes(job.status)}
              onClick={() => run(() => api.resumeGiniChangedSync())}
            >
              {t.giniResumeSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || ["completed", "cancelled", "idle"].includes(job.status)}
              onClick={() => run(() => api.cancelGiniChangedSync())}
            >
              {t.giniCancelSync}
            </button>
          </div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {summaryCards.map(([label, value]) => (
              <Stat key={label} label={label} value={value} />
            ))}
          </div>
          <div className="mt-5 overflow-x-auto">
            <table className="min-w-full text-left text-sm text-brown">
              <thead>
                <tr className="text-[11px] uppercase tracking-wide text-brown/45">
                  <th className="px-3 py-2">SKU</th>
                  <th className="px-3 py-2">{t.giniApprovedOperation}</th>
                  <th className="px-3 py-2">{t.giniCompletedResult}</th>
                  <th className="px-3 py-2">{t.giniPrimaryBlocker}</th>
                </tr>
              </thead>
              <tbody>
                {items.length ? (
                  items.map((row) => (
                    <tr key={row.id} className="border-t border-brown/5">
                      <td className="px-3 py-2">{row.sku || "—"}</td>
                      <td className="px-3 py-2">{actionLabel(t, row.requestedAction)}</td>
                      <td className="px-3 py-2">{completedResultLabel(t, row)}</td>
                      <td className="px-3 py-2">{codeLabel(t, row.reason || row.errorMessage) || "—"}</td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td className="px-3 py-4 text-brown/55" colSpan={4}>
                      {t.giniPreviewEmpty}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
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
        <button type="button" className={`${GHOST} mt-3`} disabled={busy} onClick={() => run(() => load(1))}>
          {t.giniRefreshPreview}
        </button>
        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-left text-sm text-brown">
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
            onClick={() => run(() => load(pagination.page - 1))}
          >
            ‹
          </button>
          <button
            type="button"
            className={GHOST}
            disabled={busy || pagination.page >= pagination.pages}
            onClick={() => run(() => load(pagination.page + 1))}
          >
            ›
          </button>
        </div>
      </section>
    </div>
  );
}
