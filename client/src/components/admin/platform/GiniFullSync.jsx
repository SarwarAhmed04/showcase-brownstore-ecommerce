import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";
import {
  batchSettingsUnchanged,
  codeLabel,
  codeList,
  completedResultLabel,
  confirmationActionVisible,
  displayedBatchLimit,
  displayedBatchRevision,
  isTerminalJobStatus,
  jobStatusLabel,
  recoveryRequired,
  retryFailedAvailable,
  visibilityTransition,
} from "../../../lib/giniFullSyncDisplay";

const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";

function productImg(url) {
  if (!url) return "";
  if (url.startsWith("/uploads/")) return imgUrl(`/api/media${url}`);
  return imgUrl(url);
}

function formatWhen(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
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
  if (action === "REMOTE_VERIFICATION_REQUIRED") return t.giniActionRemoteRequired;
  if (action === "UNSUPPORTED_OPERATION") return t.giniActionUnsupported;
  return t.giniActionBlocked;
}

export default function GiniFullSync({ t }) {
  const [job, setJob] = useState(null);
  const [preflight, setPreflight] = useState(null);
  const [products, setProducts] = useState([]);
  const [counts, setCounts] = useState({});
  const [pagination, setPagination] = useState({ page: 1, limit: 25, total: 0, pages: 0 });
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [proposedAction, setProposedAction] = useState("");
  const [selectedIds, setSelectedIds] = useState([]);
  const [items, setItems] = useState([]);
  const [itemPage, setItemPage] = useState(1);
  const [itemPagination, setItemPagination] = useState({ page: 1, pages: 0 });
  const [history, setHistory] = useState([]);
  const [inspectJobId, setInspectJobId] = useState("");
  const [prepared, setPrepared] = useState(null);
  const [ackVisibility, setAckVisibility] = useState(false);
  const [ackUnsupported, setAckUnsupported] = useState(false);
  const [backupPath, setBackupPath] = useState("");
  const [backupChecksum, setBackupChecksum] = useState("");
  const [batchSize, setBatchSize] = useState(null);
  const [batchReason, setBatchReason] = useState("");
  const [ackBatchChange, setAckBatchChange] = useState(false);
  const [ackBatchIncrease, setAckBatchIncrease] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [ackRecovery, setAckRecovery] = useState(false);
  const [ackAbsentRetry, setAckAbsentRetry] = useState(false);
  const [error, setError] = useState("");

  const live = job || {};
  const running = ["queued", "running", "cancel_requested"].includes(live.status);
  const recoveryNeeded = recoveryRequired(live);
  const terminal = isTerminalJobStatus(live.status);
  const filters = useMemo(() => ({ q, proposedAction }), [q, proposedAction]);
  const previewRows = prepared?.preview?.products || live.manifest || [];
  const showConfirm = confirmationActionVisible({ prepared, job: live, confirming });
  const confirmationConsumed = Boolean(live.confirmationConsumed || prepared?.confirmationConsumed);
  const savedBatchLimit = displayedBatchLimit(preflight);
  const savedBatchRevision = displayedBatchRevision(preflight);
  const batchUnchanged = batchSettingsUnchanged(batchSize, preflight);

  async function load(nextPage = page) {
    const [status, listed, ready, historyRows, itemRows] = await Promise.all([
      api.giniFullSync(),
      api.giniFullSyncProducts({ page: nextPage, limit: 25, q, proposedAction }),
      api.giniFullSyncPreflight(),
      api.giniFullSyncHistory({ page: 1, limit: 10 }),
      api.giniFullSyncItems({ page: itemPage, limit: 25, jobId: inspectJobId }),
    ]);
    setJob(status);
    if (!recoveryRequired(status)) {
      setAckRecovery(false);
      setAckAbsentRetry(false);
    }
    setProducts(listed.products || []);
    setCounts(listed.counts || {});
    setPagination(listed.pagination || { page: nextPage, limit: 25, total: 0, pages: 0 });
    setPreflight(ready);
    setBatchSize(displayedBatchLimit(ready));
    setHistory(historyRows.jobs || []);
    setItems(itemRows.items || []);
    setItemPagination(itemRows.pagination || { page: itemPage, pages: 0 });
  }

  useEffect(() => {
    let ignore = false;
    setLoading(true);
    setError("");
    load(page)
      .catch((err) => {
        if (!ignore) setError(err.message);
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, [page, q, proposedAction, itemPage, inspectJobId]);

  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => {
      load(page).catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [running, page, q, proposedAction, itemPage, inspectJobId]);

  async function run(action) {
    setBusy(true);
    setError("");
    try {
      await action();
      await load(page);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function toggle(id, eligible) {
    if (!eligible) return;
    setSelectedIds((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]));
  }

  async function prepare(selectionMode, extra = {}) {
    const payload = {
      selectionMode,
      productIds: selectedIds,
      page,
      limit: 25,
      filters,
      ...extra,
    };
    const result = await api.prepareGiniFullSync(payload);
    setPrepared(result);
    setAckVisibility(false);
    setAckUnsupported(false);
  }

  const summaryCards = [
    [t.giniSelectedProducts, live.selectedCount || 0],
    [t.giniPendingProducts, live.pendingCount || 0],
    [t.giniProcessing, live.processingCount || 0],
    [t.giniCreatedSuccessfully, live.createdSuccessCount || 0],
    [t.giniUpdatedSuccessfully, live.updatedSuccessCount || 0],
    [t.giniVariantParentsCreated, live.variantParentsCreatedCount || 0],
    [t.giniChildVariantsCreated, live.childVariantsCreatedCount || 0],
    [t.giniVariantParentsUpdated, live.variantParentsUpdatedCount || 0],
    [t.giniChildVariantsUpdated, live.childVariantsUpdatedCount || 0],
    [t.giniChildVariantsUnchanged, live.childVariantsUnchangedCount || 0],
    [t.giniUpToDate, live.alreadyUpToDateCount || 0],
    [t.giniSkippedProducts, live.skippedCount || 0],
    [t.giniBlocked, live.blockedItemCount || 0],
    [t.giniCurrentlyFailedProducts, live.failedCount || 0],
    [t.giniPartialFailures, live.partialFailureCount || 0],
    [t.giniReconciliationRequired, live.reconciliationRequiredCount || 0],
    [t.giniRequiresRevalidation, live.requiresRevalidationCount || 0],
    [t.giniHistoricalFailedRequests, live.failedRequests || 0],
  ];

  return (
    <div className="space-y-6">
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniFullSync}</p>
        <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniFullSyncHint}</p>
        <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniNoLiveWritesUntilConfirm}</p>
        <p className="mt-2 text-sm text-brown/55">
          {t.giniProductionGateStatus}: {preflight?.gate?.productionFlagEnabled ? t.giniProductionGateEnabled : t.giniProductionGateDisabled}
        </p>
        <p className="mt-1 text-sm text-brown/55">{t.giniEnvRestartRequired}</p>
        {!preflight?.executionEnabled ? <p className="mt-1 text-sm text-brown/55">{t.giniCampaignExecutionDisabled}</p> : null}
        {preflight?.executionEnabled && !preflight?.legacyBulkWritesAllowed ? (
          <p className="mt-1 text-sm text-brown/55">{t.giniLegacyBulkWritesDisabled}</p>
        ) : null}
        {preflight?.indexes?.ok === false ? <p className="mt-1 text-sm text-red-700">{t.giniMissingIndexBlocker}</p> : null}
        <p className="mt-2 text-sm font-semibold text-brown">
          {t.giniBatchLimit}: {preflight?.batchLimit ?? "—"} · {t.giniWriteConcurrency}: {preflight?.concurrency || 1}
        </p>
        <div className="mt-4 rounded-2xl bg-cream/60 p-4">
          <p className="text-sm font-semibold text-brown">{t.giniBatchSettings}</p>
          <p className="mt-1 text-sm text-brown/55">{t.giniBatchSettingsHint}</p>
          <div className="mt-3 grid gap-3 md:grid-cols-2">
            <label className="text-sm text-brown">
              {t.giniBatchSize}
              <select
                className={`${CONTROL} mt-1`}
                value={batchSize ?? ""}
                disabled={!preflight}
                onChange={(event) => setBatchSize(Number(event.target.value))}
              >
                <option value={5}>5</option>
                <option value={10}>10</option>
              </select>
            </label>
            <input
              className={CONTROL}
              value={batchReason}
              onChange={(event) => setBatchReason(event.target.value)}
              placeholder={t.giniBatchReason}
            />
          </div>
          <label className="mt-3 flex items-start gap-2 text-sm text-brown">
            <input type="checkbox" checked={ackBatchChange} onChange={(event) => setAckBatchChange(event.target.checked)} />
            {t.giniConfirmBatchChange}
          </label>
          {Number(batchSize) > savedBatchLimit ? (
            <label className="mt-2 flex items-start gap-2 text-sm text-brown">
              <input type="checkbox" checked={ackBatchIncrease} onChange={(event) => setAckBatchIncrease(event.target.checked)} />
              {t.giniAcknowledgeBatchIncrease}
            </label>
          ) : null}
          <button
            type="button"
            className={`${GHOST} mt-3`}
            disabled={
              busy ||
              running ||
              batchUnchanged ||
              !ackBatchChange ||
              !savedBatchRevision ||
              (Number(batchSize) > savedBatchLimit && (!ackBatchIncrease || !batchReason.trim()))
            }
            onClick={() =>
              run(async () => {
                try {
                  await api.updateGiniFullSyncBatchLimit({
                    confirm: true,
                    maxParentProducts: Number(batchSize),
                    acknowledgeIncrease: Number(batchSize) > savedBatchLimit,
                    reason: batchReason,
                    revision: savedBatchRevision,
                  });
                } catch (err) {
                  if (err.code === "config_conflict" || err.code === "revision_required") {
                    await load(page);
                    throw new Error(t.giniBatchConfigConflict);
                  }
                  throw err;
                }
              })
            }
          >
            {t.giniSaveBatchSettings}
          </button>
        </div>
        {preflight?.backup?.ok ? (
          <p className="mt-2 text-sm text-brown/55">{preflight.backup.message}</p>
        ) : (
          <p className="mt-2 text-sm font-semibold text-amber-800">{t.giniBackupRequired}</p>
        )}
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <input className={CONTROL} value={backupPath} onChange={(event) => setBackupPath(event.target.value)} placeholder={t.giniBackupPath} />
          <input
            className={CONTROL}
            value={backupChecksum}
            onChange={(event) => setBackupChecksum(event.target.value)}
            placeholder={t.giniBackupChecksum}
          />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            className={GHOST}
            disabled={busy || !backupPath || !backupChecksum}
            onClick={() =>
              run(() => api.recordGiniFullSyncBackup({ confirm: true, backupPath, sha256: backupChecksum }))
            }
          >
            {t.giniRecordBackup}
          </button>
        </div>
        {(preflight?.backupSteps || []).length ? (
          <ol className="mt-4 list-decimal space-y-1 ps-5 text-sm text-brown/55">
            {preflight.backupSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        ) : null}
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {loading ? <p className="mt-4 text-sm text-brown/45">{t.loading}</p> : null}
      </section>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          [t.giniSelectedProducts, selectedIds.length],
          [t.giniEligibleProducts, counts.eligibleCount || 0],
          [t.giniBlocked, counts.blockedCount || 0],
          [t.giniActionUnsupported, counts.unsupportedCount || 0],
          [t.giniStaleProducts, counts.staleCount || 0],
        ].map(([label, value]) => (
          <article key={label} className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-brown/5">
            <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{label}</p>
            <p className="mt-2 font-display text-3xl tabular-nums">{value}</p>
          </article>
        ))}
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={GHOST}
            disabled={busy}
            onClick={() => setSelectedIds(products.filter((row) => row.eligible).map((row) => row.brownstoreProductId))}
          >
            {t.giniSelectEligiblePage}
          </button>
          <button
            type="button"
            className={GHOST}
            disabled={busy}
            onClick={() =>
              run(async () => {
                const listed = await api.giniFullSyncProducts({ ...filters, page: 1, limit: 50 });
                const ids = [];
                let nextPage = 1;
                let pages = listed.pagination?.pages || 1;
                const collect = (rows) => {
                  for (const row of rows || []) if (row.eligible) ids.push(row.brownstoreProductId);
                };
                collect(listed.products);
                while (nextPage < pages) {
                  nextPage += 1;
                  const more = await api.giniFullSyncProducts({ ...filters, page: nextPage, limit: 50 });
                  collect(more.products);
                  pages = more.pagination?.pages || pages;
                }
                setSelectedIds([...new Set(ids)]);
              })
            }
          >
            {t.giniSelectEligibleFilters}
          </button>
          <button type="button" className={GHOST} disabled={busy} onClick={() => setSelectedIds([])}>
            {t.giniClearSelection}
          </button>
          <button type="button" className={BUTTON} disabled={busy || !selectedIds.length} onClick={() => run(() => prepare("selected"))}>
            {t.giniSyncSelected}
          </button>
          <button type="button" className={BUTTON} disabled={busy || !(counts.eligibleCount > 0)} onClick={() => run(() => prepare("ready_to_create"))}>
            {t.giniSyncReadyCreate}
          </button>
          <button type="button" className={BUTTON} disabled={busy || !(counts.eligibleCount > 0)} onClick={() => run(() => prepare("ready_to_update"))}>
            {t.giniSyncReadyUpdate}
          </button>
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <input className={CONTROL} value={q} onChange={(event) => { setPage(1); setQ(event.target.value); }} placeholder={t.giniSearchPreview} />
          <select className={CONTROL} value={proposedAction} onChange={(event) => { setPage(1); setProposedAction(event.target.value); }}>
            <option value="">{t.giniAllActions}</option>
            <option value="READY_TO_CREATE_SIMPLE">{t.giniActionReadyCreateSimple}</option>
            <option value="READY_TO_UPDATE_SIMPLE">{t.giniActionReadyUpdateSimple}</option>
            <option value="READY_TO_CREATE_COLOR_VARIANTS">{t.giniActionReadyCreateColor}</option>
            <option value="READY_TO_UPDATE_COLOR_VARIANTS">{t.giniActionReadyUpdateColor}</option>
            <option value="READY_TO_CREATE_SIZE_VARIANTS">{t.giniActionReadyCreateSize}</option>
            <option value="READY_TO_UPDATE_SIZE_VARIANTS">{t.giniActionReadyUpdateSize}</option>
            <option value="READY_TO_CREATE_COLOR_SIZE_VARIANTS">{t.giniActionReadyCreateColorSize}</option>
            <option value="READY_TO_UPDATE_COLOR_SIZE_VARIANTS">{t.giniActionReadyUpdateColorSize}</option>
            <option value="BLOCKED">{t.giniActionBlocked}</option>
            <option value="UNSUPPORTED_OPERATION">{t.giniActionUnsupported}</option>
          </select>
        </div>
        <div className="mt-5 overflow-x-auto">
          <table className="min-w-full text-start text-sm">
            <thead>
              <tr className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                <th className="px-3 py-2">{t.giniSelectProduct}</th>
                <th className="px-3 py-2">{t.giniColImage}</th>
                <th className="px-3 py-2">{t.giniColName}</th>
                <th className="px-3 py-2">{t.giniColSku}</th>
                <th className="px-3 py-2">{t.giniColPrice}</th>
                <th className="px-3 py-2">{t.giniColStock}</th>
                <th className="px-3 py-2">{t.giniColAction}</th>
              </tr>
            </thead>
            <tbody>
              {products.map((row) => (
                <tr key={row.id} className="border-t border-brown/10">
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      disabled={!row.eligible}
                      checked={selectedIds.includes(row.brownstoreProductId)}
                      onChange={() => toggle(row.brownstoreProductId, row.eligible)}
                    />
                  </td>
                  <td className="px-3 py-2">
                    {row.image ? <img src={productImg(row.image)} alt="" className="h-10 w-10 rounded-xl object-cover" /> : "—"}
                  </td>
                  <td className="px-3 py-2 font-semibold text-brown">{row.name}</td>
                  <td className="px-3 py-2">{row.sku}</td>
                  <td className="px-3 py-2 tabular-nums">
                    {row.remotePrice ?? "—"} → {row.proposedPrice ?? "—"}
                  </td>
                  <td className="px-3 py-2 tabular-nums">
                    {row.remoteStock ?? "—"} → {row.proposedStock ?? "—"}
                  </td>
                  <td className="px-3 py-2">
                    {actionLabel(t, row.proposedAction)}
                    {row.stale ? ` · ${t.giniStaleProducts}` : ""}
                    {!row.eligible ? ` · ${codeLabel(t, row.primaryBlocker) || t.giniActionBlocked}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-4 flex items-center justify-between">
          <button type="button" className={GHOST} disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
            {t.previous || "Previous"}
          </button>
          <p className="text-sm font-semibold text-brown/55">
            {pagination.page}/{pagination.pages || 1}
          </p>
          <button type="button" className={GHOST} disabled={page >= (pagination.pages || 1)} onClick={() => setPage((value) => value + 1)}>
            {t.next || "Next"}
          </button>
        </div>
      </section>

      {prepared || previewRows.length ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="font-display text-2xl">{t.giniExecutionPreview}</p>
          <p className="mt-2 text-sm text-brown/55">
            {(prepared?.preview?.merchantName || live.merchantName) || "—"} · {(prepared?.preview?.merchantId || live.merchantId) || "—"}
          </p>
          {confirmationConsumed ? <p className="mt-2 text-sm font-semibold text-brown">{t.giniConfirmationConsumed}</p> : null}
          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[
              [t.giniSelectedProducts, prepared?.preview?.selectedCount ?? live.selectedCount],
              [t.giniReadyCreateSimple, prepared?.preview?.createCount ?? live.createCount],
              [t.giniReadyUpdateSimple, prepared?.preview?.updateCount ?? live.updateCount],
              [t.giniReadyCreateColor, prepared?.preview?.variantParentCount ?? live.variantParentCount],
              [t.giniChildVariants, prepared?.preview?.variantChildCount ?? live.variantChildCount],
              [t.giniBlocked, prepared?.preview?.blockedCount ?? live.blockedCount],
              [t.giniExcludedProducts, prepared?.preview?.excludedCount ?? live.excludedCount],
              [t.giniZeroCommission, prepared?.preview?.zeroCommissionCount ?? live.zeroCommissionCount],
            ].map(([label, value]) => (
              <article key={label} className="rounded-2xl bg-cream px-4 py-3">
                <p className="text-[11px] font-semibold uppercase text-brown/45">{label}</p>
                <p className="mt-1 font-display text-2xl tabular-nums">{value}</p>
              </article>
            ))}
          </div>
          <p className="mt-4 text-sm text-brown/55">{prepared?.preview?.visibilityPolicy || t.giniVisibilityPolicyHint}</p>
          {(prepared?.preview?.warnings || live.warnings || []).length ? (
            <p className="mt-2 text-sm text-amber-800">
              {t.giniWarnings}: {codeList(t, prepared?.preview?.warnings || live.warnings || [])}
            </p>
          ) : null}
          {(prepared?.preview?.limitations || live.limitations || []).length ? (
            <p className="mt-2 text-sm text-brown/55">
              {t.giniLimitations}: {codeList(t, prepared?.preview?.limitations || live.limitations || [])}
            </p>
          ) : null}
          <div className="mt-4 overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-[11px] font-semibold uppercase text-brown/45">
                  <th className="px-3 py-2">{t.giniColSku}</th>
                  <th className="px-3 py-2">{t.giniColAction}</th>
                  <th className="px-3 py-2">{t.giniColPrice}</th>
                  <th className="px-3 py-2">{t.giniColStock}</th>
                  <th className="px-3 py-2">{t.giniVisibilityPolicy}</th>
                </tr>
              </thead>
              <tbody>
                {previewRows.map((row) => (
                  <tr key={row.brownstoreProductId} className="border-t border-brown/10">
                    <td className="px-3 py-2">{row.sku}</td>
                    <td className="px-3 py-2">{actionLabel(t, row.requestedAction)}</td>
                    <td className="px-3 py-2">
                      {row.currentPrice ?? "—"} → {row.approvedPrice ?? "—"}
                    </td>
                    <td className="px-3 py-2">
                      {row.currentStock ?? "—"} → {row.approvedStock ?? "—"}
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
                disabled={busy || confirming || !ackVisibility || !ackUnsupported || !prepared.backup?.ok || !preflight?.legacyBulkWritesAllowed}
                onClick={() => {
                  if (busy || confirming || !prepared?.confirmationToken) return;
                  setConfirming(true);
                  run(async () => {
                    await api.confirmGiniFullSync({
                      jobId: prepared.job.id,
                      confirmationToken: prepared.confirmationToken,
                      confirm: true,
                      acknowledgeVisibility: true,
                      acknowledgeNoUnsupported: true,
                    });
                    setPrepared((current) => (current ? { ...current, confirmationConsumed: true, confirmationToken: "" } : current));
                  }).finally(() => setConfirming(false));
                }}
              >
                {t.giniConfirmExecution}
              </button>
            </>
          ) : null}
        </section>
      ) : null}

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="font-display text-2xl">{jobStatusLabel(t, live.status || "idle")}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={GHOST} disabled={busy || !running} onClick={() => run(() => api.pauseGiniFullSync())}>
              {t.giniPauseSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !preflight?.legacyBulkWritesAllowed || !["paused", "interrupted"].includes(live.status)}
              onClick={() => run(() => api.resumeGiniFullSync())}
            >
              {t.giniResumeSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || terminal || !live.id || ["idle", "awaiting_confirmation"].includes(live.status)}
              onClick={() => run(() => api.cancelGiniFullSync())}
            >
              {t.giniCancelSync}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !preflight?.legacyBulkWritesAllowed || !retryFailedAvailable(live)}
              onClick={() =>
                run(() =>
                  api.retryFailedGiniFullSync({
                    jobId: live.id,
                    confirm: true,
                  })
                )
              }
            >
              {t.giniRetryFailed}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || terminal || !live.id || !(live.reconciliationRequiredCount || live.partialFailureCount)}
              onClick={() =>
                run(() =>
                  api.reconcileGiniFullSync({
                    jobId: live.id,
                    confirm: true,
                  })
                )
              }
            >
              {t.giniReconcileReads}
            </button>
            {recoveryNeeded ? (
              <button
                type="button"
                className={GHOST}
                disabled={busy || !preflight?.legacyBulkWritesAllowed || !ackRecovery || running}
                onClick={() =>
                  run(() =>
                    api.recoverGiniFullSync({
                      jobId: live.id,
                      confirm: true,
                      approveRecovery: true,
                      approveRetryAbsentCreates: ackAbsentRetry,
                    })
                  )
                }
              >
                {t.giniApproveRecovery}
              </button>
            ) : null}
            <button
              type="button"
              className={GHOST}
              disabled={busy || !live.id}
              onClick={() => run(() => api.downloadGiniFullSyncCsv({ jobId: live.id }))}
            >
              {t.giniExportPreview || "Export CSV"}
            </button>
          </div>
        </div>
        <p className="mt-2 text-sm text-brown/55">
          {live.currentSku || "—"} · {t.giniProgress}: {live.percentage || 0}% · {t.giniTotalDuration}: {formatElapsed(live.totalDurationMs ?? live.elapsedMs)} · {t.giniActiveProcessing}: {formatElapsed(live.activeProcessingMs)} · {t.giniLastActivity}: {formatWhen(live.lastActivityAt)}
          {live.estimatedRemainingMs != null ? ` · ${t.giniEstimatedRemaining}: ${formatElapsed(live.estimatedRemainingMs)}` : ""}
        </p>
        {live.telemetry?.itemCount ? (
          <p className="mt-1 text-sm text-brown/55">
            {t.giniTelemetry}: {live.telemetry.itemCount} · {formatElapsed(live.telemetry.averageItemDurationMs)} · API {live.telemetry.apiRequestCount || 0} · {t.giniReadRequests || "reads"} {live.telemetry.readRequestCount || 0} · {t.giniWriteRequests || "writes"} {live.telemetry.writeRequestCount || 0}
          </p>
        ) : null}
        {recoveryNeeded ? (
          <div className="mt-3 space-y-2">
            <label className="flex items-start gap-2 text-sm text-brown">
              <input type="checkbox" checked={ackRecovery} onChange={(event) => setAckRecovery(event.target.checked)} />
              {t.giniApproveRecoveryHint}
            </label>
            <label className="flex items-start gap-2 text-sm text-brown">
              <input type="checkbox" checked={ackAbsentRetry} onChange={(event) => setAckAbsentRetry(event.target.checked)} />
              {t.giniApproveAbsentRetry}
            </label>
          </div>
        ) : null}
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {summaryCards.map(([label, value]) => (
            <article key={label} className="rounded-2xl bg-cream px-4 py-3">
              <p className="text-[11px] font-semibold uppercase text-brown/45">{label}</p>
              <p className="mt-1 font-display text-2xl tabular-nums">{value}</p>
            </article>
          ))}
        </div>
        <div className="mt-5 overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-[11px] font-semibold uppercase text-brown/45">
                <th className="px-3 py-2">{t.giniColSku}</th>
                <th className="px-3 py-2">{t.giniApprovedOperation}</th>
                <th className="px-3 py-2">{t.giniCompletedResult}</th>
                <th className="px-3 py-2">{t.giniPrimaryBlocker}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.id} className="border-t border-brown/10">
                  <td className="px-3 py-2">{row.sku}</td>
                  <td className="px-3 py-2">{actionLabel(t, row.requestedAction)}</td>
                  <td className="px-3 py-2">{completedResultLabel(t, row)}</td>
                  <td className="px-3 py-2">{codeLabel(t, row.reason || row.errorMessage) || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-4 flex items-center justify-between">
          <button type="button" className={GHOST} disabled={itemPage <= 1} onClick={() => setItemPage((value) => Math.max(1, value - 1))}>
            {t.previous || "Previous"}
          </button>
          <p className="text-sm font-semibold text-brown/55">
            {itemPagination.page || 1}/{itemPagination.pages || 1}
          </p>
          <button
            type="button"
            className={GHOST}
            disabled={itemPage >= (itemPagination.pages || 1)}
            onClick={() => setItemPage((value) => value + 1)}
          >
            {t.next || "Next"}
          </button>
        </div>
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <p className="font-display text-2xl">{t.giniFullSyncHistory}</p>
        <div className="mt-4 overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead>
              <tr className="text-[11px] font-semibold uppercase text-brown/45">
                <th className="px-3 py-2">{t.giniJobId}</th>
                <th className="px-3 py-2">{t.giniDate}</th>
                <th className="px-3 py-2">{t.giniSelectedScope}</th>
                <th className="px-3 py-2">{t.giniAdministrator}</th>
                <th className="px-3 py-2">{t.giniSelectedProducts}</th>
                <th className="px-3 py-2">{t.giniVerified}</th>
                <th className="px-3 py-2">{t.giniSkippedProducts}</th>
                <th className="px-3 py-2">{t.giniFailedProducts}</th>
                <th className="px-3 py-2">{t.giniStatus}</th>
                <th className="px-3 py-2">{t.giniInspectJob}</th>
              </tr>
            </thead>
            <tbody>
              {history.map((row) => (
                <tr key={row.id} className="border-t border-brown/10">
                  <td className="px-3 py-2">{row.id}</td>
                  <td className="px-3 py-2">{formatWhen(row.createdAt)}</td>
                  <td className="px-3 py-2">{row.selectionMode || "—"}</td>
                  <td className="px-3 py-2">{row.administratorEmail || "—"}</td>
                  <td className="px-3 py-2">{row.selectedCount}</td>
                  <td className="px-3 py-2">{row.verifiedSuccessCount}</td>
                  <td className="px-3 py-2">{row.skippedCount}</td>
                  <td className="px-3 py-2">{row.failedCount}</td>
                  <td className="px-3 py-2">
                    {jobStatusLabel(t, row.status)}
                    {row.confirmationActive ? "" : row.confirmationConsumed ? ` · ${t.giniConsumed}` : ""}
                  </td>
                  <td className="px-3 py-2">
                    <button type="button" className={GHOST} onClick={() => setInspectJobId(row.id)}>
                      {t.giniInspectJob}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
