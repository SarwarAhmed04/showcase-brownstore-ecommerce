import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";

const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";

function Stat({ label, value }) {
  return (
    <div className="rounded-2xl bg-cream px-4 py-3">
      <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{label}</p>
      <p className="mt-1 font-display text-2xl tabular-nums text-brown">{value ?? "—"}</p>
    </div>
  );
}

export default function GiniBulkBaselineAdoption({ t }) {
  const [job, setJob] = useState(null);
  const [gate, setGate] = useState(null);
  const [backup, setBackup] = useState(null);
  const [items, setItems] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 25, total: 0, pages: 0 });
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState("eligible");
  const [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [ackNoRemote, setAckNoRemote] = useState(false);
  const [ackLocal, setAckLocal] = useState(false);
  const [ackScope, setAckScope] = useState(false);
  const [review, setReview] = useState(null);
  const [reviewReason, setReviewReason] = useState("");
  const [reviewConfirm, setReviewConfirm] = useState(false);
  const [recoveryReason, setRecoveryReason] = useState("");
  const [recoveryConfirm, setRecoveryConfirm] = useState(false);
  const [repairReason, setRepairReason] = useState("");
  const [repairConfirm, setRepairConfirm] = useState(false);
  const loadBusy = useRef(false);
  const loadQueued = useRef(false);

  const live = job || {};
  const running = ["previewing", "running", "pausing"].includes(live.status);

  async function load(nextPage = page) {
    if (loadBusy.current) {
      loadQueued.current = true;
      return;
    }
    loadBusy.current = true;
    try {
      do {
        loadQueued.current = false;
        const [status, listed] = await Promise.all([
          api.giniBulkBaselineAdoption(),
          api.giniBulkBaselineAdoptionItems({ page: nextPage, limit: 25, status: statusFilter }),
        ]);
        setJob(status.job || null);
        setGate(status.gate || null);
        setBackup(status.backup || null);
        setReview(status.review || null);
        setItems(listed.items || []);
        setPagination(listed.pagination || { page: nextPage, limit: 25, total: 0, pages: 0 });
      } while (loadQueued.current);
    } finally {
      loadBusy.current = false;
    }
  }

  useEffect(() => {
    let ignore = false;
    load(page).catch((err) => {
      if (!ignore) setError(err.message);
    });
    return () => {
      ignore = true;
    };
  }, [page, statusFilter]);

  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => {
      load(page).catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [running, page, statusFilter]);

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

  function toggle(item) {
    setSelected((current) => {
      const exists = current.some((row) => row.brownstoreProductId === item.brownstoreProductId);
      if (exists) return current.filter((row) => row.brownstoreProductId !== item.brownstoreProductId);
      if (current.length >= 5) return current;
      return [...current, item];
    });
  }

  const confirmReady = ackNoRemote && ackLocal && ackScope && live.status === "prepared";
  const startReady = live.status === "confirmed" && backup?.ok === true && gate?.baselineAdoptionAuthorized === true;
  const recoverySource = live.status === "completed_with_issues" && live.phase === "adoption_pilot";
  const bulkRejectedRecovery = live.status === "completed_with_issues" && live.phase === "adoption_bulk" && Boolean(review?.reviewId);
  const failedPilotScope = new Set((live.approvalScope?.productIds || live.approvalScope?.pairs?.map((pair) => pair.productId) || []).map(String));
  const recoverySelectable = (row) => {
    if (recoverySource) {
      return row.status === "rejected" && failedPilotScope.has(String(row.brownstoreProductId));
    }
    if (bulkRejectedRecovery) return row.status === "rejected";
    return row.status === "eligible";
  };
  const recoveryPilotReady =
    Boolean(live.sourceAdoptionJobId) && live.phase === "adoption_pilot" && live.status === "completed" && live.adoptedCount === 5 && live.rejectedCount === 0;
  const bulkReady =
    live.phase === "recovery_inventory" && live.status === "previewed"
      ? true
      : Boolean(live.pilotCompletedAt) && !live.sourceAdoptionJobId;

  return (
    <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
      <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniBulkBaselineAdoption}</p>
      <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniBulkBaselineAdoptionHint}</p>
      <p className="mt-2 text-sm text-brown/55">{t.giniBaselineAdoptNoRemoteWrite}</p>
      <p className="mt-1 text-sm text-brown/55">{t.giniBulkAdoptionCatalogAuditHint}</p>

      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className={BUTTON} disabled={busy || running} onClick={() => run(() => api.startGiniBulkBaselineAdoptionPreview())}>
          {t.giniBulkAdoptionPreview}
        </button>
        <button
          type="button"
          className={GHOST}
          disabled={busy || running || !recoverySource || !selected.length}
          onClick={() =>
            run(() =>
              api.startGiniBulkBaselineAdoptionRecoveryPreview({
                confirm: true,
                sourceJobId: live.id,
                productIds: selected.map((row) => row.brownstoreProductId),
                skus: selected.map((row) => row.sku),
              })
            )
          }
        >
          {t.giniBulkAdoptionRecoveryPreview}
        </button>
        <button
          type="button"
          className={GHOST}
          disabled={busy || live.status !== "previewed" || !selected.length}
          onClick={() =>
            run(() =>
              api.prepareGiniBulkBaselineAdoptionPilot({
                productIds: selected.map((row) => row.brownstoreProductId),
                skus: selected.map((row) => row.sku),
              })
            )
          }
        >
          {t.giniBulkAdoptionPreparePilot}
        </button>
        <button
          type="button"
          className={GHOST}
          disabled={busy || running || !recoveryPilotReady}
          onClick={() => run(() => api.startGiniBulkBaselineAdoptionRecoveryInventory({ confirm: true }))}
        >
          {t.giniBulkAdoptionRecoveryInventory}
        </button>
        <button
          type="button"
          className={GHOST}
          disabled={busy || !bulkReady}
          onClick={() => run(() => api.prepareGiniBulkBaselineAdoptionBulk({}))}
        >
          {t.giniBulkAdoptionPrepareBulk}
        </button>
        {running ? (
          <button type="button" className={GHOST} disabled={busy} onClick={() => run(() => api.pauseGiniBulkBaselineAdoption())}>
            {t.giniPauseSync}
          </button>
        ) : null}
        {["paused", "preview_paused", "interrupted"].includes(live.status) ? (
          <button type="button" className={GHOST} disabled={busy} onClick={() => run(() => api.resumeGiniBulkBaselineAdoption())}>
            {t.giniResumeSync}
          </button>
        ) : null}
        {live.id && !["completed", "cancelled", "failed", "idle"].includes(live.status) ? (
          <button type="button" className={GHOST} disabled={busy} onClick={() => run(() => api.cancelGiniBulkBaselineAdoption())}>
            {t.giniCancelSync}
          </button>
        ) : null}
      </div>

      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={t.giniBulkAdoptionScanned} value={live.scannedCount || 0} />
        <Stat label={t.giniBulkAdoptionEligible} value={live.eligibleCount || 0} />
        <Stat label={t.giniBaselineAdoptIdentityAndSnapshot} value={live.identityAndSnapshotCount || 0} />
        <Stat label={t.giniBaselineAdoptIdentityOnly} value={live.identityOnlyCount || 0} />
        <Stat label={t.giniBlocked} value={live.blockedCount || 0} />
        <Stat label={t.giniManualReviewProducts} value={live.manualReviewCount || 0} />
        <Stat label={t.giniBulkAdoptionAdopted} value={live.adoptedCount || 0} />
        <Stat label={t.giniBulkAdoptionRejected} value={live.rejectedCount || 0} />
      </div>

      <p className="mt-3 text-sm font-semibold text-brown">
        {t.giniChangedSync}: {live.status || "idle"} · {live.phase || "preview"}
      </p>
      {live.sourceAdoptionJobId ? (
        <p className="mt-1 text-sm text-brown/55">
          {t.giniBulkAdoptionRecoverySource}: {live.sourceAdoptionJobId}
        </p>
      ) : null}
      {recoverySource ? <p className="mt-1 text-sm text-brown/55">{t.giniBulkAdoptionRecoveryHint}</p> : null}
      {recoverySource ? <p className="mt-1 text-sm text-brown/55">{t.giniBulkAdoptionRecoverySelectionHint}</p> : null}
      {live.lastError ? <p className="mt-1 text-sm text-red-700">{live.lastError}</p> : null}
      {error ? <p className="mt-1 text-sm text-red-700">{error}</p> : null}
      {live.approvalScope?.scopeFingerprint ? (
        <p className="mt-2 break-all text-sm text-brown/55">
          {t.giniBulkAdoptionScopeFingerprint}: {live.approvalScope.scopeFingerprint}
        </p>
      ) : null}
      {gate && gate.baselineAdoptionAuthorized !== true ? (
        <p className="mt-2 text-sm text-brown/55">{t.giniBulkAdoptionGateDisabled}</p>
      ) : null}
      {backup && backup.ok !== true ? <p className="mt-1 text-sm text-brown/55">{backup.message || t.giniBulkAdoptionBackupRequired}</p> : null}

      {live.status === "prepared" ? (
        <div className="mt-4 space-y-2">
          <label className="flex items-start gap-2 text-sm text-brown">
            <input type="checkbox" checked={ackNoRemote} onChange={(event) => setAckNoRemote(event.target.checked)} />
            {t.giniBaselineAdoptAckNoRemote}
          </label>
          <label className="flex items-start gap-2 text-sm text-brown">
            <input type="checkbox" checked={ackLocal} onChange={(event) => setAckLocal(event.target.checked)} />
            {t.giniBaselineAdoptAckLocalOnly}
          </label>
          <label className="flex items-start gap-2 text-sm text-brown">
            <input type="checkbox" checked={ackScope} onChange={(event) => setAckScope(event.target.checked)} />
            {t.giniBulkAdoptionAckScope}
          </label>
          <button
            type="button"
            className={BUTTON}
            disabled={busy || !confirmReady}
            onClick={() =>
              run(() =>
                api.confirmGiniBulkBaselineAdoption({
                  confirm: true,
                  acknowledgeNoRemoteWrite: true,
                  acknowledgeLocalPersistenceOnly: true,
                  acknowledgeApprovedScope: true,
                  scopeFingerprint: live.scopeFingerprint,
                })
              )
            }
          >
            {t.giniBulkAdoptionConfirm}
          </button>
        </div>
      ) : null}

      {live.status === "confirmed" ? (
        <div className="mt-4">
          <button
            type="button"
            className={BUTTON}
            disabled={busy || !startReady}
            onClick={() => run(() => api.startGiniBulkBaselineAdoption({ jobId: live.id, confirm: true }))}
          >
            {t.giniBulkAdoptionStart}
          </button>
        </div>
      ) : null}

      <div className="mt-5 flex flex-wrap gap-2">
        <select className={CONTROL} value={statusFilter} onChange={(event) => { setPage(1); setStatusFilter(event.target.value); }}>
          <option value="">{t.giniFilterMatchAll}</option>
          <option value="eligible">{t.giniBulkAdoptionEligible}</option>
          <option value="manual_review">{t.giniManualReviewProducts}</option>
          <option value="blocked">{t.giniBlocked}</option>
          <option value="adopted">{t.giniBulkAdoptionAdopted}</option>
          <option value="rejected">{t.giniBulkAdoptionRejected}</option>
        </select>
      </div>

      <div className="mt-4 overflow-x-auto">
        <table className="min-w-full text-start text-sm">
          <thead>
            <tr className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
              <th className="px-2 py-2">{t.giniBulkAdoptionSelect}</th>
              <th className="px-2 py-2">{t.giniColSku}</th>
              <th className="px-2 py-2">{t.giniBaselineAdoptProposedResult}</th>
              <th className="px-2 py-2">{t.giniBaselineAdoptRemotePrice}</th>
              <th className="px-2 py-2">{t.giniBaselineAdoptRemoteStock}</th>
              <th className="px-2 py-2">{t.giniReadinessBlockers}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((row) => (
              <tr key={row.id} className="border-t border-brown/5">
                <td className="px-2 py-2">
                  <input
                    type="checkbox"
                    disabled={!recoverySelectable(row)}
                    checked={selected.some((item) => item.brownstoreProductId === row.brownstoreProductId)}
                    onChange={() => toggle(row)}
                  />
                </td>
                <td className="px-2 py-2" dir="ltr">{row.sku}</td>
                <td className="px-2 py-2">{row.result}</td>
                <td className="px-2 py-2">{row.remotePrice ?? "—"}</td>
                <td className="px-2 py-2">{row.remoteStock ?? "—"}</td>
                <td className="px-2 py-2">{(row.blockers || []).join(", ") || row.rejectionReason || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-4 flex items-center justify-between gap-2">
        <p className="text-xs text-brown/45">
          {pagination.total} · {pagination.page}/{pagination.pages || 1}
        </p>
        <div className="flex gap-2">
          <button type="button" className={GHOST} disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>
            {t.previous || "Previous"}
          </button>
          <button
            type="button"
            className={GHOST}
            disabled={!pagination.pages || page >= pagination.pages}
            onClick={() => setPage((current) => current + 1)}
          >
            {t.next || "Next"}
          </button>
        </div>
      </div>

      {live.status === "completed_with_issues" || live.status === "completed" ? (
        <div className="mt-5 rounded-2xl bg-cream/70 p-4">
          <p className="text-sm font-semibold text-brown">{t.giniAdoptionReviewTitle}</p>
          <p className="mt-1 text-sm text-brown/70">
            {t.giniAdoptionReviewJobId}: {review?.adoptionJobId || live.id || "—"}
          </p>
          <p className="mt-1 break-all text-sm text-brown/55">
            {t.giniBulkAdoptionScopeFingerprint}: {review?.scopeFingerprint || live.scopeFingerprint || "—"}
          </p>
          {review?.countersVerified === false ? (
            <p className="mt-3 text-sm font-semibold text-red-700">{t.giniAdoptionReviewCountersUnverified}</p>
          ) : null}
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat
              label={t.giniAdoptionReviewApproved}
              value={review?.countersVerified === false ? review?.unverifiedApprovedCount || 0 : review?.approvedCount || 0}
            />
            <Stat
              label={t.giniBulkAdoptionAdopted}
              value={review?.countersVerified === false ? review?.unverifiedAdoptedCount || 0 : review?.adoptedCount || 0}
            />
            <Stat
              label={t.giniBulkAdoptionRejected}
              value={review?.countersVerified === false ? review?.unverifiedRejectedCount || 0 : review?.rejectedCount || 0}
            />
            <Stat
              label={t.giniAdoptionReviewRemaining}
              value={review?.countersVerified === false ? review?.unverifiedRemainingCount || 0 : review?.remainingCount || 0}
            />
          </div>
          {review?.blockingReason ? (
            <p className="mt-2 text-sm text-brown/70">
              {t.giniAdoptionReviewBlockingReason}: {review.blockingReason}
            </p>
          ) : null}
          <p className="mt-3 text-sm text-brown/70">
            {t.giniAdoptionReviewStatus}: {review?.adoptionReadinessState || live.status}
          </p>
          <p className="mt-1 text-sm text-brown/70">
            {t.giniChangedSyncReadiness}: {review?.changedSyncReadinessState || review?.adoptionReadinessState || "—"}
          </p>
          {review?.reviewId ? (
            <p className="mt-1 text-sm text-brown/70">
              {t.giniAdoptionReviewAuthorization}: {review.reviewId}
            </p>
          ) : null}
          {(review?.excludedSkus || []).length ? (
            <p className="mt-1 text-sm text-brown/70">
              {t.giniAdoptionReviewApprovedExclusions}: {(review.excludedSkus || []).join(", ")}
            </p>
          ) : null}
          {Object.keys(review?.rejectedByReason || {}).length ? (
            <div className="mt-3 text-sm text-brown/70">
              <p className="font-semibold text-brown">{t.giniAdoptionReviewRejectedReasons}</p>
              <ul className="mt-1 list-disc pl-5">
                {Object.entries(review.rejectedByReason).map(([reason, rows]) => (
                  <li key={reason}>
                    {reason}: {(rows || []).length}
                    {(rows || []).some((row) => row.evidenceDrift && Object.keys(row.evidenceDrift).length) ? ` · ${t.giniAdoptionReviewEvidenceDrift}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {live.status === "completed_with_issues" && review?.repairRequired ? (
            <div className="mt-4 space-y-2">
              <p className="text-sm text-brown/70">{t.giniAdoptionRepairHint}</p>
              <textarea
                className="w-full rounded-2xl border border-brown/10 bg-white px-4 py-2.5 text-sm text-brown"
                value={repairReason}
                onChange={(event) => setRepairReason(event.target.value)}
                placeholder={t.giniAdoptionRepairReason}
              />
              <label className="flex items-start gap-2 text-sm text-brown">
                <input type="checkbox" checked={repairConfirm} onChange={(event) => setRepairConfirm(event.target.checked)} />
                {t.giniAdoptionRepairConfirm}
              </label>
              <button
                type="button"
                className={GHOST}
                disabled={busy || !selected.length || !repairReason.trim() || !repairConfirm}
                onClick={() =>
                  run(() =>
                    api.repairGiniRejectedAdoptionPersistence({
                      confirm: true,
                      reason: repairReason.trim(),
                      productIds: selected.map((row) => row.brownstoreProductId),
                      skus: selected.map((row) => row.sku),
                    })
                  )
                }
              >
                {t.giniAdoptionRepairSubmit}
              </button>
            </div>
          ) : null}
          {live.status === "completed_with_issues" && review?.reviewRequired && !review?.repairRequired ? (
            <div className="mt-4 space-y-2">
              <p className="text-sm text-brown/70">{t.giniAdoptionReviewHint}</p>
              <textarea
                className="w-full rounded-2xl border border-brown/10 bg-white px-4 py-2.5 text-sm text-brown"
                value={reviewReason}
                onChange={(event) => setReviewReason(event.target.value)}
                placeholder={t.giniAdoptionReviewReason}
              />
              <label className="flex items-start gap-2 text-sm text-brown">
                <input type="checkbox" checked={reviewConfirm} onChange={(event) => setReviewConfirm(event.target.checked)} />
                {t.giniAdoptionReviewConfirm}
              </label>
              <button
                type="button"
                className={BUTTON}
                disabled={busy || !reviewConfirm || !reviewReason.trim()}
                onClick={() =>
                  run(() =>
                    api.reviewGiniBulkBaselineAdoption({
                      confirm: true,
                      jobId: live.id,
                      reason: reviewReason.trim(),
                    })
                  )
                }
              >
                {t.giniAdoptionReviewSubmit}
              </button>
            </div>
          ) : null}
          {live.status === "completed_with_issues" && review?.reviewId ? (
            <div className="mt-4 space-y-2">
              <p className="text-sm text-brown/70">{t.giniAdoptionRecoveryHint}</p>
              <button
                type="button"
                className={GHOST}
                disabled={busy}
                onClick={() => {
                  setStatusFilter("rejected");
                  setPage(1);
                }}
              >
                {t.giniAdoptionReviewShowRejected}
              </button>
              <textarea
                className="w-full rounded-2xl border border-brown/10 bg-white px-4 py-2.5 text-sm text-brown"
                value={recoveryReason}
                onChange={(event) => setRecoveryReason(event.target.value)}
                placeholder={t.giniAdoptionRecoveryReason}
              />
              <label className="flex items-start gap-2 text-sm text-brown">
                <input type="checkbox" checked={recoveryConfirm} onChange={(event) => setRecoveryConfirm(event.target.checked)} />
                {t.giniAdoptionRecoveryConfirm}
              </label>
              <button
                type="button"
                className={GHOST}
                disabled={busy || !selected.length || !recoveryReason.trim() || !recoveryConfirm}
                onClick={() =>
                  run(() =>
                    api.recoverGiniRejectedAdoptionProducts({
                      confirm: true,
                      reason: recoveryReason.trim(),
                      productIds: selected.map((row) => row.brownstoreProductId),
                      skus: selected.map((row) => row.sku),
                    })
                  )
                }
              >
                {t.giniAdoptionRecoverySubmit}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {(live.audit || []).length ? (
        <div className="mt-5">
          <p className="text-sm font-semibold text-brown">{t.giniBulkAdoptionAudit}</p>
          <ul className="mt-2 space-y-1 text-sm text-brown/70">
            {(live.audit || []).slice(-8).map((entry, index) => (
              <li key={`${entry.at || index}-${entry.action}`}>
                {entry.action} · {entry.at ? new Date(entry.at).toLocaleString() : "—"}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
