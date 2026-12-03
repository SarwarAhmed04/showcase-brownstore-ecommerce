import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";
import { canReplaceGiniImage, confirmedCreateCount, giniImageSelectionRequired, reconciliationWarnings, selectGiniSyncDisplay, sendCounter, storedCount, unifiedActionLabel, unifiedBlockerLines, unifiedRowReady, unifiedStageLabel } from "./giniSyncAllDisplay.js";

const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";
const BUTTON = "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";

const UNIFIED_PAGE_SIZE = 10;

const STATE_KEYS = {
  preview_running: "giniSyncStatePreviewRunning",
  preview: "giniSyncStatePreview",
  running: "giniSyncStateRunning",
  paused: "giniSyncStatePaused",
  completed: "giniSyncStateCompleted",
  stopped: "giniSyncStateStopped",
  auth_failed: "giniSyncStateAuthFailed",
  rate_limited: "giniSyncStateRateLimited",
  edge_blocked: "giniSyncStateEdgeBlocked",
  failed: "giniSyncStateFailed",
  stale: "giniSyncStateStale",
};

function count(value) {
  return Number(value || 0).toLocaleString("en-US");
}

function showCount(value) {
  return typeof value === "number" && Number.isFinite(value) ? count(value) : null;
}

function fill(template, value) {
  return String(template || "").replace("{count}", count(value));
}

function warningText(t, row) {
  const keys = {
    confirmed_send_missing: "giniSyncReconcileMissing",
    confirmed_send_unverified: "giniSyncReconcileUnverified",
    confirmed_send_id_mismatch: "giniSyncReconcileMismatch",
  };
  return String(t[keys[row.code]] || row.code)
    .replaceAll("{sku}", row.sku || "")
    .replaceAll("{id}", row.giniProductId || "");
}

const PREVIEW_REASON_KEYS = {
  local_payload_hash_differs: "giniChangedReasonHash",
  local_payload_hash_matches: "giniChangedReasonSame",
  historical_sku_unresolved: "giniChangedReasonHistorical",
  confirmed_send_missing: "giniSyncReconcileMissing",
  confirmed_send_unverified: "giniSyncReconcileUnverified",
  confirmed_send_id_mismatch: "giniSyncReconcileMismatch",
  confirmed_send_sku_mismatch: "giniChangedReasonLiveSku",
  confirmed_sku_mismatch: "giniChangedReasonLocalSku",
  confirmed_hash_missing: "giniChangedReasonHashMissing",
};

const FIELD_KEYS = {
  price: "giniChangedFieldPrice",
  quantity: "giniChangedFieldQuantity",
  imageCount: "giniChangedFieldImages",
};

function previewReason(t, row) {
  const key = PREVIEW_REASON_KEYS[row?.code];
  if (key && t[key]) {
    return String(t[key]).replaceAll("{sku}", row.sku || "").replaceAll("{id}", row.giniProductId || "");
  }
  return row?.reason || row?.code || "";
}

function fieldLabel(t, field) {
  return t[FIELD_KEYS[field]] || field;
}

function safeImageUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    return url.href;
  } catch {
    return "";
  }
}

function imageMark(t, images, url, side) {
  if (side === "previous" && (images?.removed || []).includes(url)) return t.giniImageRemoved;
  if (side === "current" && (images?.added || []).includes(url)) return t.giniImageAdded;
  if ((images?.replaced || []).some((item) => item.url === url)) return t.giniImageReplaced;
  return "";
}

function ImageColumn({ label, urls, mark, name, selected, onSelect }) {
  const visible = (urls || []).map(safeImageUrl).filter(Boolean);
  if (!visible.length) return null;
  return (
    <div>
      <p className="text-xs font-semibold text-brown/50">{label}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {visible.map((url) => (
          <figure key={url} className="w-16">
            {onSelect ? (
              <label className="block">
                <input
                  type="radio"
                  className="mb-1"
                  name={name}
                  value={url}
                  checked={selected === url}
                  onChange={() => onSelect(url)}
                  data-gini-image-choice={name}
                />
                <img src={url} alt={label} className="h-16 w-16 rounded-xl bg-cream object-cover ring-1 ring-brown/10" />
              </label>
            ) : (
              <img src={url} alt={label} className="h-16 w-16 rounded-xl bg-cream object-cover ring-1 ring-brown/10" />
            )}
            {mark(url) ? <figcaption className="mt-1 text-[11px] leading-4 text-brown/70">{mark(url)}</figcaption> : null}
          </figure>
        ))}
      </div>
    </div>
  );
}

function ImageReview({ t, images, sku, selectedDelete, selectedSource, onSelectDelete, onSelectSource }) {
  if (!images) return null;
  const countLine =
    images.savedImageCount == null
      ? ""
      : String(t.giniImageCountLine || "")
          .replaceAll("{old}", String(images.savedImageCount))
          .replaceAll("{new}", String(images.currentImageCount ?? 0));
  const showCurrentOnly = images.verificationNeeded && !(images.previousImages || []).length;
  return (
    <div className="mt-3 rounded-2xl bg-white px-3 py-3 ring-1 ring-brown/10" data-gini-image-review={images.status || ""}>
      {images.verificationNeeded ? <p className="text-sm font-semibold text-brown">{t.giniImageVerificationNeeded}</p> : null}
      {images.verificationNeeded ? <p className="mt-1 text-sm text-brown/70">{t.giniImageVerificationDetail}</p> : null}
      {countLine ? (
        <p className="mt-1 text-sm text-brown/70" dir="ltr">
          {countLine}
        </p>
      ) : null}
      {images.status === "urls_match_content_unverified" ? <p className="mt-1 text-sm text-brown/70">{t.giniImageContentUnverified}</p> : null}
      {images.orderChanged ? <p className="mt-1 text-sm text-brown/70">{t.giniImageOrderUnsupported}</p> : null}
      {images.verificationNeeded || images.added?.length || images.removed?.length || images.replaced?.length || images.orderChanged ? (
        <p className="mt-1 text-sm text-brown/70">{t.giniImageNotSent}</p>
      ) : null}
      {(images.previousImages || []).length ? (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <ImageColumn label={t.giniImagePreviousLabel} urls={images.previousImages} mark={(url) => imageMark(t, images, url, "previous")} />
          <ImageColumn label={t.giniImageCurrentLabel} urls={images.currentImages} mark={(url) => imageMark(t, images, url, "current")} />
        </div>
      ) : null}
      {(images.remoteImages || []).length || (images.selectionRequired && (images.currentImages || []).length) ? (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <ImageColumn
            label={t.giniImageRemoteLabel}
            urls={images.remoteImages}
            mark={() => ""}
            name={images.selectionRequired ? `gini-image-delete-${sku}` : ""}
            selected={selectedDelete}
            onSelect={images.selectionRequired ? onSelectDelete : null}
          />
          {images.selectionRequired ? (
            <ImageColumn
              label={t.giniImageCurrentLabel}
              urls={images.currentImages}
              mark={() => ""}
              name={`gini-image-source-${sku}`}
              selected={selectedSource}
              onSelect={onSelectSource}
            />
          ) : null}
        </div>
      ) : null}
      {showCurrentOnly && !images.selectionRequired ? <div className="mt-3"><ImageColumn label={t.giniImageCurrentLabel} urls={images.currentImages} mark={() => ""} /></div> : null}
      {images.selectionRequired ? <p className="mt-2 text-sm text-brown/70">{t.giniImageReplaceSelect}</p> : null}
    </div>
  );
}

function confirmChangedSync(t, row) {
  const changes = (row?.updateChanges || [])
    .map((change) => `${fieldLabel(t, change.field)} ${change.old} → ${change.new}`)
    .join(", ");
  return String(t.giniStartChangedConfirm || "")
    .replaceAll("{sku}", row?.sku || "")
    .replaceAll("{changes}", changes);
}

function UnifiedRows({ rows, t, unifiedPreviewId, unifiedSelected, setUnifiedSelected }) {
  if (!rows.length) return <p className="mt-2 text-sm text-brown/50">{t.giniUnifiedLaneEmpty}</p>;
  return (
    <ul className="mt-2 space-y-2 text-sm text-brown/70">
      {rows.map((row) => {
        const ready = unifiedRowReady(row);
        const selectable = Boolean(unifiedPreviewId) && ready && Boolean(row.productId);
        const blockers = unifiedBlockerLines(row, t);
        return (
          <li
            key={row.productId || row.sku}
            data-gini-unified-row={row.sku}
            data-gini-unified-action={row.action}
            data-gini-unified-flow={row.flow || ""}
            data-gini-unified-stage={row.stage || ""}
            data-gini-unified-product={row.productId || ""}
            data-gini-unified-ready={ready ? "yes" : "no"}
          >
            {selectable ? (
              <input
                type="checkbox"
                className="me-2 align-middle"
                checked={unifiedSelected.has(row.productId)}
                data-gini-unified-select={row.sku}
                onChange={() => {
                  setUnifiedSelected((current) => {
                    const next = new Set(current);
                    if (next.has(row.productId)) next.delete(row.productId);
                    else next.add(row.productId);
                    return next;
                  });
                }}
              />
            ) : null}
            <span className="font-semibold text-brown" dir="ltr">{row.sku}</span>
            {unifiedActionLabel(row.action, t) ? ` · ${unifiedActionLabel(row.action, t)}` : ""}
            {unifiedStageLabel(row.stage, t) && unifiedStageLabel(row.stage, t) !== unifiedActionLabel(row.action, t) ? ` · ${unifiedStageLabel(row.stage, t)}` : ""}
            {blockers.length ? (
              <span className="mt-1 block" data-gini-unified-reasons={(row.reasons || []).join(",")}>
                {t.giniUnifiedBlocker}: {blockers.join("; ")}
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function Stat({ label, value, marker, markerValue, extra }) {
  const marked = marker ? { [marker]: markerValue ?? "" } : {};
  return (
    <div className="rounded-2xl bg-cream px-4 py-3" {...marked} {...(extra || {})}>
      <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{label}</p>
      <p className="mt-1 font-display text-2xl tabular-nums text-brown">{value ?? "—"}</p>
    </div>
  );
}

export default function GiniSyncAll({ t }) {
  const [status, setStatus] = useState(null);
  const [changedPreview, setChangedPreview] = useState(null);
  const [unified, setUnified] = useState(null);
  const [unifiedSelected, setUnifiedSelected] = useState(() => new Set());
  const [unifiedPage, setUnifiedPageState] = useState(1);
  const [unifiedGroup, setUnifiedGroup] = useState("canonical");
  const unifiedPageRef = useRef(1);
  const unifiedGroupRef = useRef("canonical");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [limit, setLimit] = useState("1");
  const [selectedSku, setSelectedSku] = useState("");
  const [deleteImageUrl, setDeleteImageUrl] = useState("");
  const [replacementImageUrl, setReplacementImageUrl] = useState("");
  const previewId = changedPreview?.previewId || "";
  const unifiedPreviewId = unified?.job?.mode === "preview" && unified?.job?.status === "preview" ? unified.job.id : "";
  const unifiedJobId = unified?.job?.id || "";
  const unifiedRows = unified?.job?.rows || [];
  const unifiedRowCount = Number(unified?.job?.rowCount ?? unifiedRows.length);
  const unifiedServerPaged = Number(unified?.job?.pageSize) === UNIFIED_PAGE_SIZE;
  const unifiedVisibleRows = unifiedServerPaged
    ? unifiedRows
    : unifiedRows.slice((unifiedPage - 1) * UNIFIED_PAGE_SIZE, unifiedPage * UNIFIED_PAGE_SIZE);
  const unifiedPageCount = Math.max(1, Math.ceil(unifiedRowCount / UNIFIED_PAGE_SIZE) || 1);
  const unifiedShownPage = unifiedServerPaged ? (Number(unified?.job?.page) || unifiedPage) : unifiedPage;
  const unifiedRangeStart = unifiedRowCount ? (Math.min(unifiedShownPage, unifiedPageCount) - 1) * UNIFIED_PAGE_SIZE + 1 : 0;
  const unifiedRangeEnd = unifiedRowCount ? Math.min(unifiedShownPage * UNIFIED_PAGE_SIZE, unifiedRowCount) : 0;
  const unifiedRangeLabel = String(t.giniUnifiedPageRange || "{start}–{end} of {total}")
    .replace("{start}", count(unifiedRangeStart))
    .replace("{end}", count(unifiedRangeEnd))
    .replace("{total}", count(unifiedRowCount));

  useEffect(() => {
    setSelectedSku("");
    setDeleteImageUrl("");
    setReplacementImageUrl("");
  }, [previewId]);

  useEffect(() => {
    setUnifiedSelected(new Set());
    unifiedPageRef.current = 1;
    setUnifiedPageState(1);
    unifiedGroupRef.current = "canonical";
    setUnifiedGroup("canonical");
  }, [unifiedJobId]);

  function setUnifiedPage(page) {
    const next = Math.max(1, Number(page) || 1);
    unifiedPageRef.current = next;
    setUnifiedPageState(next);
  }

  function rememberUnifiedGroup(group) {
    unifiedGroupRef.current = group;
    setUnifiedGroup(group);
  }

  async function refresh() {
    const data = await api.giniSyncAllStatus();
    setStatus(data);
    api.giniChangedPreviewStatus().then((payload) => {
      if (payload?.jobId || payload?.status) setChangedPreview(payload);
    }).catch(() => {});
    const page = unifiedPageRef.current;
    const group = unifiedGroupRef.current;
    api.giniUnifiedSyncStatus({ page, group }).then((payload) => {
      if (unifiedPageRef.current !== page || unifiedGroupRef.current !== group) return;
      setUnified(payload);
    }).catch(() => {});
    return data;
  }

  async function showUnifiedPage(next, group = unifiedGroupRef.current) {
    const page = Math.min(Math.max(1, next), group === unifiedGroupRef.current ? unifiedPageCount : next);
    setUnifiedPage(page);
    rememberUnifiedGroup(group);
    setBusy("unified-page");
    setError("");
    try {
      const payload = await api.giniUnifiedSyncStatus({ page, group });
      if (unifiedPageRef.current !== page || unifiedGroupRef.current !== group) return;
      setUnified(payload);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy("");
    }
  }

  useEffect(() => {
    let cancelled = false;
    refresh().catch((err) => {
      if (!cancelled) setError(err.message);
    });
    const id = setInterval(() => {
      refresh().catch(() => {});
    }, 2500);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  async function run(action, label) {
    setBusy(label);
    setError("");
    setMessage("");
    try {
      const data = await action();
      if (label === "changed-preview") setChangedPreview(data);
      if (label === "unified-preview" || label === "unified-start") setUnified(data);
      if (data?.job || (data?.writesEnabled != null && label !== "changed-preview")) {
        setStatus((current) => ({ ...(current || {}), ...data }));
      }
      setMessage(data?.message || t.giniSyncUpdated);
    } catch (err) {
      if (err.code === "unified_preview_running") setError(t.giniChangedPreviewUnifiedBusy);
      else if (err.code === "changed_preview_running") setError(t.giniUnifiedChangedBusy);
      else setError(err.code ? `${err.code}: ${err.message}` : err.message);
    } finally {
      setBusy("");
      refresh().catch(() => {});
    }
  }

  const view = selectGiniSyncDisplay(status);
  const approved = view.preview;
  const writesEnabled = status?.writesEnabled === true;
  const active = view.active;
  const current = view.current;
  const warnings = reconciliationWarnings(status, current);
  const percent = Number(current?.percent) || 0;
  const ready = Number(approved?.readyCreate) || 0;
  const changedCount = Number(approved?.changed) || 0;
  const maxLimit = Number(status?.limitedRunMax) || 25;
  const parsedLimit = Number(limit);
  const limitOk = Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= maxLimit;
  const canSend = writesEnabled && approved && !active && !busy;
  const updateWritesEnabled = status?.updateWritesEnabled === true;
  const canStartCatalog = Boolean(
    approved &&
      !active &&
      !busy &&
      !(ready > 0 && !writesEnabled) &&
      ((writesEnabled && ready > 0) || (updateWritesEnabled && changedCount > 0))
  );
  const eligibleUpdates = (changedPreview?.changedProducts || []).filter(
    (row) => row.updateEligible === true && row.identityMatched === true && row.liveGiniProductId === row.giniProductId
  );
  const selectedUpdate = eligibleUpdates.find((row) => row.sku === selectedSku) || null;
  const previewReady = Boolean(
    changedPreview?.previewId &&
      changedPreview?.previewSignature &&
      changedPreview?.updatesSupported === true &&
      changedPreview?.expiresAt &&
      Date.parse(changedPreview.expiresAt) > Date.now()
  );
  const canStartChangedSync = Boolean(
    updateWritesEnabled && previewReady && selectedUpdate && !active && !busy
  );
  const imageWritesEnabled = status?.imageWritesEnabled === true;
  const selectedImage =
    (changedPreview?.changedProducts || []).find(
      (row) =>
        row.sku === selectedSku &&
        giniImageSelectionRequired(row) &&
        row.identityMatched === true &&
        row.liveGiniProductId === row.giniProductId
    ) || null;
  const canReplaceImage = canReplaceGiniImage({
    imageWritesEnabled,
    preview: changedPreview,
    row: selectedImage,
    deleteImageUrl,
    replacementImageUrl,
    active,
    busy,
  });
  const failures = current?.recentFailures || [];
  const examples = current?.blockerExamples || [];
  const stateLabel = current ? t[STATE_KEYS[current.status]] || current.status : "";
  const unifiedPreview = unified?.job?.status === "preview" ? unified.job : null;
  const summary = unifiedPreview
    ? {
        total: storedCount(unifiedPreview, "previewTotal"),
        ready: storedCount(unifiedPreview, "ready"),
        new: storedCount(unifiedPreview, "previewNew"),
        changed: storedCount(unifiedPreview, "update"),
        unchanged: storedCount(unifiedPreview, "unchanged"),
        blocked: storedCount(unifiedPreview, "blocked"),
        verified: storedCount(unifiedPreview, "verified"),
        source: "unified",
      }
    : approved
      ? {
          total: storedCount(approved, "total"),
          ready: null,
          new: storedCount(approved, "readyCreate"),
          changed: storedCount(approved, "changed"),
          unchanged: storedCount(approved, "unchanged"),
          blocked: storedCount(approved, "blocked"),
          verified: storedCount(approved, "alreadyExists"),
          source: "full",
        }
      : null;
  const unifiedFilters = [
    ["canonical", t.giniUnifiedFilterCanonical, storedCount(unifiedPreview, "previewTotal")],
    ["regular", t.giniUnifiedLaneRegular, storedCount(unifiedPreview?.groupCounts?.regular, "total")],
    ["variants", t.giniUnifiedLaneColors, storedCount(unifiedPreview?.groupCounts?.variants, "total")],
    ["vendors", t.giniUnifiedLaneVendors, storedCount(unifiedPreview?.groupCounts?.vendors, "total")],
    ["blocked", t.giniUnifiedFilterBlocked, storedCount(unifiedPreview?.groupCounts?.blocked, "total")],
    ["excluded", t.giniUnifiedFilterExcluded, storedCount(unifiedPreview, "excluded")],
  ];

  return (
    <section className="space-y-6" data-gini-sync-all="true" data-gini-sync-workflow="new-and-changed">
      <div className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniSyncAllTitle}</p>
            <p className="mt-2 max-w-2xl text-sm text-brown/60">{t.giniSyncAllHint}</p>
          </div>
          <span className="rounded-full bg-emerald-50 px-3 py-1.5 text-xs font-semibold text-emerald-800">
            {t.giniSyncConnected}
          </span>
        </div>
        <div className="mt-5 grid gap-4 lg:grid-cols-2">
          <div className="rounded-2xl bg-cream px-4 py-4" data-gini-full-sync-card="true">
            <p className="text-xs font-semibold tracking-wide text-brown/50 uppercase">{t.giniFullSyncTitle}</p>
            <p className="mt-1 text-sm text-brown/60">{t.giniFullSyncCardHint}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                className={BUTTON}
                disabled={Boolean(busy)}
                onClick={() => run(() => api.giniSyncAllPreview(), "preview")}
              >
                {busy === "preview" ? t.loading : t.giniRunFullPreview}
              </button>
              <button
                type="button"
                className={BUTTON}
                disabled={!canStartCatalog}
                onClick={() => {
                  if (!canStartCatalog) return;
                  const message = String(t.giniStartFullConfirm || "")
                    .replace("{count}", count(writesEnabled ? ready : 0))
                    .replace("{changed}", count(updateWritesEnabled ? changedCount : 0));
                  if (!window.confirm(message)) return;
                  run(
                    () =>
                      api.giniSyncAllStart({
                        confirm: true,
                        previewJobId: approved.id,
                        catalogSignature: approved.catalogSignature,
                        expectedReady: approved.readyCreate,
                        scope: "full",
                        approveFullRun: true,
                        expectedChanged: Number(approved.changed) || 0,
                      }),
                    "full"
                  );
                }}
              >
                {busy === "full" ? t.loading : t.giniStartFullSync}
              </button>
            </div>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-4" data-gini-changed-sync-card="true">
            <p className="text-xs font-semibold tracking-wide text-brown/50 uppercase">{t.giniChangedSyncTitle}</p>
            <p className="mt-1 text-sm text-brown/60">{t.giniChangedSyncCardHint}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                className={BUTTON}
                data-gini-changed-preview-button="true"
                disabled={Boolean(busy)}
                onClick={() => run(() => api.giniChangedPreview(), "changed-preview")}
              >
                {busy === "changed-preview" ? t.loading : t.giniRunChangedPreview}
              </button>
              <button
                type="button"
                className={BUTTON}
                data-gini-start-changed-sync="true"
                disabled={!canStartChangedSync}
                onClick={() => {
                  if (!canStartChangedSync || !selectedUpdate) return;
                  if (!window.confirm(confirmChangedSync(t, selectedUpdate))) return;
                  run(
                    () =>
                      api.giniChangedSyncStart({
                        confirm: true,
                        previewId: changedPreview.previewId,
                        previewSignature: changedPreview.previewSignature,
                        sku: selectedUpdate.sku,
                        expectedChanges: selectedUpdate.updateChanges,
                      }),
                    "changed-sync"
                  );
                }}
              >
                {busy === "changed-sync" ? t.loading : t.giniStartChangedSync}
              </button>
            </div>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={GHOST} disabled={Boolean(busy)} onClick={() => run(() => api.giniSyncAllPause(), "pause")}>
            {t.giniPauseSync}
          </button>
          <button type="button" className={GHOST} disabled={Boolean(busy)} onClick={() => run(() => api.giniSyncAllResume(), "resume")}>
            {t.giniResumeSync}
          </button>
          <button type="button" className={GHOST} disabled={Boolean(busy)} onClick={() => run(() => api.giniSyncAllStop(), "stop")}>
            {t.giniStopSync}
          </button>
          <button type="button" className={GHOST} disabled={Boolean(busy)} onClick={() => run(() => api.giniSyncAllStatus(), "refresh")}>
            {t.giniRefreshStatus}
          </button>
        </div>
        {!approved ? <p className="mt-4 text-sm text-brown/50">{t.giniPreviewRequired}</p> : null}
        <p className="mt-3 text-xs text-brown/45">{t.giniSyncPreviewNote}</p>
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {message ? <p className="mt-4 text-sm text-emerald-800">{message}</p> : null}
        <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4" data-gini-clean-summary="true">
          <Stat label={t.giniSyncTotal} value={showCount(summary?.total)} marker="data-gini-summary-total" markerValue={summary?.total ?? ""} />
          <Stat label={t.giniSyncSummaryReady} value={showCount(summary?.ready)} marker="data-gini-summary-ready" markerValue={summary?.ready ?? "unavailable"} />
          <Stat label={t.giniSyncSummaryNew} value={showCount(summary?.new)} marker="data-gini-summary-new" markerValue={summary?.new ?? ""} />
          <Stat label={t.giniSyncChanged} value={showCount(summary?.changed)} marker="data-gini-summary-changed" markerValue={summary?.changed ?? ""} />
          <Stat label={t.giniSyncUnchanged} value={showCount(summary?.unchanged)} marker="data-gini-summary-unchanged" markerValue={summary?.unchanged ?? ""} />
          <Stat label={t.giniSyncBlocked} value={showCount(summary?.blocked)} marker="data-gini-summary-blocked" markerValue={summary?.blocked ?? ""} />
          <Stat label={t.giniOverviewVerified} value={showCount(summary?.verified)} marker="data-gini-summary-verified" markerValue={summary?.verified ?? ""} />
        </div>
        <p className="mt-3 text-sm text-brown/60" data-gini-summary-ready="unavailable">
          {summary?.source === "unified" ? t.giniUnifiedPreviewCounts : summary ? t.giniSyncSummaryReadyNote : t.giniSyncSummaryMissing}
        </p>
        <div className="mt-5 rounded-2xl bg-cream px-4 py-4" data-gini-unified-preview="true">
          <p className="text-xs font-semibold tracking-wide text-brown/50 uppercase">{t.giniUnifiedTitle}</p>
          <p className="mt-1 text-sm text-brown/60">{t.giniUnifiedHint}</p>
          <p className="mt-3 text-sm font-semibold text-brown" data-gini-unified-production-writes="off">
            {t.giniUnifiedProductionOff}
          </p>
          <p className="mt-1 text-sm text-brown/70" data-gini-unified-local-writes={unified?.writesEnabled === true ? "on" : "off"}>
            {unified?.writesEnabled === true ? t.giniUnifiedLocalOn : t.giniUnifiedLocalOff}
          </p>
          <p className="mt-3 text-sm text-brown/70" data-gini-unified-status={unified?.job?.status || ""}>
            {unified?.job?.status === "scanning" ? t.giniUnifiedScanning : ""}
          </p>
          {unified?.job?.status === "failed" && unified.job.lastError ? (
            <p className="mt-2 text-sm text-rose-800" data-gini-unified-error={unified.job.errorCode || "failed"}>
              {unified.job.lastError}
            </p>
          ) : null}
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <Stat
              label={t.giniUnifiedScanned}
              value={unified?.job ? `${count(unified.job.scanned)}/${count(unified.job.total)}` : null}
              marker="data-gini-unified-scanned"
              markerValue={unified?.job ? unified.job.scanned : ""}
              extra={{ "data-gini-unified-total": unified?.job ? unified.job.total : "" }}
            />
            <Stat label={t.giniUnifiedCreate} value={showCount(storedCount(unifiedPreview, "create"))} marker="data-gini-unified-create" markerValue={unifiedPreview ? unifiedPreview.create : ""} />
            <Stat label={t.giniUnifiedUpdate} value={showCount(storedCount(unifiedPreview, "update"))} marker="data-gini-unified-update" markerValue={unifiedPreview ? unifiedPreview.update : ""} />
            <Stat label={t.giniUnifiedUnchanged} value={showCount(storedCount(unifiedPreview, "unchanged"))} marker="data-gini-unified-unchanged" markerValue={unifiedPreview ? unifiedPreview.unchanged : ""} />
            <Stat label={t.giniUnifiedBlocked} value={showCount(storedCount(unifiedPreview, "blocked"))} marker="data-gini-unified-blocked" markerValue={unifiedPreview ? unifiedPreview.blocked : ""} />
          </div>
          <p className="mt-4 text-sm font-semibold text-brown" data-gini-unified-selected={unifiedSelected.size} data-gini-unified-job={unifiedPreviewId}>
            {t.giniUnifiedSelected}: {unifiedSelected.size}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={busy !== ""}
              data-gini-unified-preview-button="true"
              onClick={() => {
                setUnifiedPage(1);
                rememberUnifiedGroup("canonical");
                run(() => api.giniUnifiedSyncPreview(), "unified-preview");
              }}
            >
              {busy === "unified-preview" ? t.loading : t.giniUnifiedPreview}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy !== "" || !unifiedPreviewId || unified?.writesEnabled !== true || unifiedSelected.size === 0}
              data-gini-unified-start="true"
              onClick={() => {
                const productIds = [...unifiedSelected];
                if (!unifiedPreviewId || productIds.length === 0) return;
                run(() => api.giniUnifiedSyncStart(unifiedPreviewId, productIds), "unified-start");
              }}
            >
              {busy === "unified-start" ? t.loading : t.giniUnifiedStart}
            </button>
          </div>
          <p className="mt-4 text-sm text-brown/60">{t.giniUnifiedLaneNote}</p>
          <p
            className="mt-3 text-sm font-semibold text-brown"
            data-gini-canonical-total={unifiedPreview ? unifiedPreview.previewTotal : ""}
            data-gini-excluded-total={unifiedPreview ? unifiedPreview.excluded : ""}
          >
            {t.giniUnifiedCanonicalTotal}: {showCount(storedCount(unifiedPreview, "previewTotal")) ?? "—"}
            {" · "}
            {t.giniUnifiedExcludedTotal}: {showCount(storedCount(unifiedPreview, "excluded")) ?? "—"}
          </p>
          <p className="mt-1 text-sm text-brown/60">{t.giniUnifiedExcludedNote}</p>
          <div className="mt-4 flex flex-wrap gap-2" data-gini-unified-filters="true">
            {unifiedFilters.map(([id, label, total]) => (
              <button
                key={id}
                type="button"
                className={unifiedGroup === id ? BUTTON : GHOST}
                data-gini-unified-filter={id}
                data-gini-unified-filter-total={total ?? ""}
                aria-pressed={unifiedGroup === id}
                disabled={busy !== ""}
                onClick={() => showUnifiedPage(1, id)}
              >
                {label}{total == null ? "" : ` ${count(total)}`}
              </button>
            ))}
          </div>
          {unifiedGroup === "vendors" ? <p className="mt-3 text-sm text-brown/60">{t.giniUnifiedVendorsNote}</p> : null}
          <div className="mt-4 rounded-2xl bg-white px-4 py-4 ring-1 ring-brown/10" data-gini-unified-group={unifiedGroup}>
            <UnifiedRows rows={unifiedVisibleRows} t={t} unifiedPreviewId={unifiedPreviewId} unifiedSelected={unifiedSelected} setUnifiedSelected={setUnifiedSelected} />
          </div>
          {unifiedRowCount > 0 ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-brown" data-gini-unified-range={unifiedRangeLabel} data-gini-unified-row-count={unifiedRowCount} data-gini-unified-page={unifiedShownPage}>
                {unifiedRangeLabel}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={GHOST}
                  data-gini-unified-prev="true"
                  disabled={busy !== "" || unifiedPage <= 1}
                  onClick={() => showUnifiedPage(unifiedPage - 1)}
                >
                  {t.giniUnifiedPrevious}
                </button>
                <button
                  type="button"
                  className={GHOST}
                  data-gini-unified-next="true"
                  disabled={busy !== "" || unifiedPage >= unifiedPageCount}
                  onClick={() => showUnifiedPage(unifiedPage + 1)}
                >
                  {t.giniUnifiedNext}
                </button>
              </div>
            </div>
          ) : null}
        </div>
        <details className="mt-6 rounded-2xl bg-cream px-4 py-4" data-gini-advanced="true">
          <summary className="cursor-pointer text-sm font-semibold text-brown">{t.giniAdvancedTitle}</summary>
          <p className={`mt-4 rounded-2xl px-4 py-3 text-sm ${writesEnabled ? "bg-amber-50 text-amber-950" : "bg-white text-brown/70"}`}>
            {writesEnabled ? t.giniSyncAllWritesOn : t.giniSyncAllWritesOff}
          </p>
          <p className={`mt-2 rounded-2xl px-4 py-3 text-sm ${updateWritesEnabled ? "bg-amber-50 text-amber-950" : "bg-white text-brown/70"}`}>
            {updateWritesEnabled ? t.giniSyncAllUpdateWritesOn : t.giniSyncAllUpdateWritesOff}
          </p>
          <p className="mt-3 text-xs text-brown/45" dir="ltr">
            {t.giniSyncEndpoint}: POST {status?.endpoint || "/api/v2.0/third-party/products"}
          </p>
          <p className="mt-3 text-sm text-brown/60">{t.giniFullSyncHint}</p>
          <div className="mt-4 rounded-2xl bg-white px-4 py-4 ring-1 ring-brown/10">
            <p className="text-xs font-semibold tracking-wide text-brown/50 uppercase">{t.giniLimitedSyncTitle}</p>
            <p className="mt-1 text-sm text-brown/60">{t.giniLimitedSyncHint}</p>
            <label className="mt-3 block text-sm font-semibold text-brown">
              {t.giniLimitedLimit}
              <input
                type="number"
                min="1"
                max={maxLimit}
                value={limit}
                onChange={(event) => setLimit(event.target.value)}
                className={`${CONTROL} mt-2`}
              />
            </label>
            <button
              type="button"
              className={`${BUTTON} mt-3`}
              disabled={!canSend || !limitOk}
              onClick={() => {
                if (!canSend || !limitOk) return;
                const sendCount = Math.min(parsedLimit, ready);
                if (!window.confirm(fill(t.giniStartLimitedConfirm, sendCount))) return;
                run(
                  () =>
                    api.giniSyncAllStart({
                      confirm: true,
                      previewJobId: approved.id,
                      catalogSignature: approved.catalogSignature,
                      expectedReady: approved.readyCreate,
                      scope: "limited",
                      limit: parsedLimit,
                    }),
                  "limited"
                );
              }}
            >
              {busy === "limited" ? t.loading : t.giniStartLimitedSync}
            </button>
          </div>
          <div className="mt-4 rounded-2xl bg-white px-4 py-4 ring-1 ring-brown/10">
            <p className="text-xs font-semibold tracking-wide text-brown/50 uppercase">{t.giniChangedSyncTitle}</p>
            <p className="mt-1 text-sm text-brown/60">{t.giniChangedSyncHint}</p>
            <p className="mt-3 text-sm text-brown/70">{t.giniChangedSyncContractRequired}</p>
            <p className="mt-2 text-sm text-brown/70">{t.giniChangedSyncUnsupported}</p>
            <p className="mt-2 text-sm text-brown/70">{t.giniImageWriteBlocked}</p>
            <p className="mt-2 text-sm text-brown/70">{updateWritesEnabled ? t.giniChangedSyncSelect : t.giniChangedSyncWritesOff}</p>
            <p className="mt-2 text-sm text-brown/70">{imageWritesEnabled ? t.giniImageReplaceSelect : t.giniImageWritesOff}</p>
            <p className="mt-2 text-xs text-brown/45" dir="ltr">
              {t.giniChangedUpdateEndpoint}: PUT /api/v2.0/third-party/products/{"{sku}"}
            </p>
            <p className="mt-2 text-xs text-brown/45" dir="ltr">
              POST /api/v2.0/third-party/products/{"{sku}"} · _method=PUT
            </p>
            <button
              type="button"
              className={`${BUTTON} mt-3`}
              data-gini-replace-image="true"
              disabled={!canReplaceImage}
              onClick={() => {
                if (!canReplaceImage || !selectedImage) return;
                const prompt = String(t.giniImageReplaceConfirm || "")
                  .replaceAll("{sku}", selectedImage.sku || "")
                  .replaceAll("{old}", deleteImageUrl)
                  .replaceAll("{new}", replacementImageUrl);
                if (!window.confirm(prompt)) return;
                run(
                  () =>
                    api.giniImageReplacementStart({
                      confirm: true,
                      previewId: changedPreview.previewId,
                      previewSignature: changedPreview.previewSignature,
                      sku: selectedImage.sku,
                      deleteImageUrl,
                      replacementImageUrl,
                    }),
                  "image-replacement"
                );
              }}
            >
              {busy === "image-replacement" ? t.loading : t.giniImageReplaceOne}
            </button>
            <button
              type="button"
              className={`${GHOST} mt-3`}
              data-gini-reconcile-image="true"
              disabled={!selectedSku || Boolean(busy)}
              onClick={() => {
                if (!selectedSku || busy) return;
                if (!window.confirm(t.giniImageReconcile)) return;
                run(() => api.giniImageReplacementReconcile({ confirm: true, sku: selectedSku }), "image-reconcile");
              }}
            >
              {busy === "image-reconcile" ? t.loading : t.giniImageReconcile}
            </button>
            <button
              type="button"
              className={`${GHOST} mt-3`}
              data-gini-resolve-image="true"
              disabled={!selectedSku || Boolean(busy)}
              onClick={() => {
                if (!selectedSku || busy) return;
                if (!window.confirm(t.giniImageResolveConfirm)) return;
                run(
                  () =>
                    api.giniImageReplacementResolve({
                      confirm: true,
                      sku: selectedSku,
                      resolution: "not_applied",
                      acknowledgeDelay: true,
                    }),
                  "image-resolve"
                );
              }}
            >
              {busy === "image-resolve" ? t.loading : t.giniImageResolve}
            </button>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                className={GHOST}
                disabled={busy !== "changed-sync"}
                onClick={() => api.giniChangedSyncPause().catch((err) => setError(err.message))}
              >
                {t.giniPauseSync}
              </button>
              <button
                type="button"
                className={GHOST}
                disabled={Boolean(busy)}
                onClick={() => run(() => api.giniChangedSyncResume(), "changed-resume")}
              >
                {t.giniResumeSync}
              </button>
              <button
                type="button"
                className={GHOST}
                disabled={busy !== "changed-sync"}
                onClick={() => api.giniChangedSyncStop().catch((err) => setError(err.message))}
              >
                {t.giniStopSync}
              </button>
            </div>
          </div>
      <div className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        {current ? (
          <div className="space-y-4">
            <p className="text-sm text-brown/60" data-gini-sync-mode={current.mode || ""} data-gini-sync-status={current.status || ""}>
              {t.status}: <span className="font-semibold text-brown">{stateLabel}</span>
              {current.runScope ? ` · ${current.runScope}` : ""}
            </p>
            {current.lastError ? (
              <p className="text-sm text-red-700" data-gini-job-error="true">
                <span className="font-semibold">{t.giniSyncJobError}</span>
                {current.errorCode ? <span dir="ltr"> · {current.errorCode}</span> : null}
                <span className="mt-1 block" dir="ltr">
                  {current.lastError}
                </span>
              </p>
            ) : null}
            <div>
              <div className="flex items-center justify-between text-xs font-semibold text-brown/50">
                <span>{t.giniSyncProgress}</span>
                <span className="tabular-nums">{percent}%</span>
              </div>
              <div
                className="mt-2 h-2 overflow-hidden rounded-full bg-brown/10"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                aria-label={t.giniSyncProgress}
              >
                <div className="h-full bg-brown" style={{ width: `${percent}%` }} />
              </div>
            </div>
            {current.mappingCoverage ? (
              <div className="rounded-2xl bg-cream px-4 py-3 text-sm text-brown/70" data-gini-mapping-coverage="true">
                <p className="font-semibold text-brown">{t.giniMappingCoverage}</p>
                <p className="mt-1" dir="ltr">
                  {current.mappingCoverage.configured || 0} mapped · {current.mappingCoverage.unmapped || current.mappingCoverage.missing || 0} unmapped ·{" "}
                  {current.mappingCoverage.invalid || 0} invalid · {current.mappingCoverage.inactive || 0} inactive
                </p>
                <p className="mt-1">{t.giniMappingNotEligible}</p>
                {(current.mappingCoverage.unmappedCollections || []).length ? (
                  <ul className="mt-2 space-y-1" dir="ltr">
                    {(current.mappingCoverage.unmappedCollections || []).map((row) => (
                      <li key={row.id || row.name}>
                        {t.giniMappingUnmapped}: {row.name || row.id} · {count(row.productCount)}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {current.limitReached ? <p className="text-sm text-brown/70">{t.giniSyncLimitReached}</p> : null}
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label={t.giniSyncTotal} value={count(current.total)} />
              <Stat label={t.giniSyncEligible} value={count(current.eligible)} />
              <Stat label={t.giniSyncReady} value={count(current.readyCreate)} />
              <Stat label={t.giniSyncChanged} value={count(current.changed)} marker="data-gini-changed" markerValue={String(current.changed || 0)} />
              <Stat label={t.giniSyncUnchanged} value={count(current.unchanged)} marker="data-gini-unchanged" markerValue={String(current.unchanged || 0)} />
              <Stat label={t.giniSyncExists} value={count(current.alreadyExists)} />
              <Stat label={t.giniSyncPriceStockUpdated} value={count(sendCounter(current, "updated"))} />
              <Stat label={t.giniSyncBlocked} value={count(current.blocked)} />
              <Stat label={t.giniSyncInactive} value={count(current.inactive)} />
              <Stat label={t.giniSyncNeedsReview} value={count(current.needsReview)} />
              <Stat label={t.giniSyncLookupUncertain} value={count(current.lookupUncertain)} />
              <Stat
                label={t.giniSyncCreated}
                value={count(confirmedCreateCount(current))}
                marker="data-gini-created"
                markerValue={String(confirmedCreateCount(current))}
              />
              <Stat label={t.giniSyncFailed} value={count(sendCounter(current, "failed"))} />
              <Stat label={t.giniSyncCreateUncertain} value={count(sendCounter(current, "createUncertain"))} />
              <Stat label={t.giniSyncProgress} value={`${count(current.processed)} / ${count(current.total)}`} />
            </div>
            {warnings.length ? (
              <div className="rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950" data-gini-reconcile="true">
                <p className="font-semibold">{t.giniSyncReconcileTitle}</p>
                <ul className="mt-2 space-y-2">
                  {warnings.map((row) => (
                    <li key={`${row.code}-${row.sku}-${row.giniProductId}`} dir="ltr">
                      {warningText(t, row)}
                      {row.liveGiniProductId ? <span> · {row.liveGiniProductId}</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {current.mode === "sync" && approved ? (
              <div className="rounded-2xl bg-cream px-4 py-4" data-gini-preview-summary="true">
                <p className="text-xs font-semibold tracking-wide text-brown/50 uppercase">{t.giniSyncPreviewTitle}</p>
                <p className="mt-1 text-sm text-brown/60">{t.giniSyncPreviewSeparate}</p>
                <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                  <Stat label={t.giniSyncReady} value={count(approved.readyCreate)} />
                  <Stat label={t.giniSyncExists} value={count(approved.alreadyExists)} />
                  <Stat label={t.giniSyncBlocked} value={count(approved.blocked)} />
                  <Stat label={t.giniSyncLookupUncertain} value={count(approved.lookupUncertain)} />
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="text-sm text-brown/50">{t.giniSyncNoJob}</p>
        )}
      </div>

        </details>
      </div>

      {changedPreview ? (
        <div
          className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5"
          data-gini-changed-preview="true"
          data-gini-changed-preview-status={changedPreview.status || ""}
          data-gini-changed-progress={`${changedPreview.checked ?? 0}/${changedPreview.total ?? changedPreview.checked ?? 0}`}
        >
          <p className="text-xs font-semibold tracking-wide text-brown/45 uppercase">{t.giniChangedPreviewTitle}</p>
          <p className="mt-2 text-sm text-brown/70">{t.giniChangedPreviewLocalNote}</p>
          <p className="mt-2 text-sm text-brown/60">{t.giniChangedPreviewReadOnly}</p>
          {changedPreview.status === "running" ? <p className="mt-2 text-sm text-brown">{t.giniChangedPreviewRunning}</p> : null}
          {changedPreview.status === "rate_limited" ? <p className="mt-2 text-sm text-amber-900">{t.giniChangedPreviewRateLimited}</p> : null}
          {changedPreview.status === "failed" ? <p className="mt-2 text-sm text-red-700">{changedPreview.lastError || t.giniChangedPreviewFailed}</p> : null}
          {changedPreview.total ? (
            <p className="mt-2 text-sm font-semibold tabular-nums text-brown" data-gini-changed-checked-progress="true">
              {String(t.giniChangedPreviewProgress || "{checked} / {total}")
                .replace("{checked}", count(changedPreview.checked))
                .replace("{total}", count(changedPreview.total))}
            </p>
          ) : null}
          <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <Stat
              label={t.giniChangedPreviewChecked}
              value={count(changedPreview.checked)}
              marker="data-gini-changed-checked"
              markerValue={String(changedPreview.checked ?? 0)}
            />
            <Stat
              label={t.giniChangedPreviewChanged}
              value={count(changedPreview.changed)}
              marker="data-gini-changed-changed"
              markerValue={String(changedPreview.changed ?? 0)}
            />
            <Stat
              label={t.giniChangedPreviewUnchanged}
              value={count(changedPreview.unchanged)}
              marker="data-gini-changed-unchanged"
              markerValue={String(changedPreview.unchanged ?? 0)}
            />
            <Stat
              label={t.giniChangedPreviewReconcile}
              value={count(changedPreview.reconciliationNeeded)}
              marker="data-gini-changed-reconcile"
              markerValue={String(changedPreview.reconciliationNeeded ?? 0)}
            />
            <Stat
              label={t.giniChangedPreviewBlocked}
              value={count(changedPreview.blocked)}
              marker="data-gini-changed-blocked"
              markerValue={String(changedPreview.blocked ?? 0)}
            />
            <Stat
              label={t.giniChangedPreviewImageChecks}
              value={count(changedPreview.imageVerificationNeeded)}
              marker="data-gini-changed-image-checks"
              markerValue={String(changedPreview.imageVerificationNeeded ?? 0)}
            />
          </div>
          <div className="mt-5">
            <p className="text-xs font-semibold tracking-wide text-brown/45 uppercase">{t.giniChangedPreviewList}</p>
            {changedPreview.changedProducts?.length ? (
              <ul className="mt-3 max-h-96 space-y-2 overflow-y-auto text-sm">
                {changedPreview.changedProducts.map((row) => (
                  <li key={`${row.sku}-${row.giniProductId}`} className="rounded-2xl bg-cream px-4 py-3" data-gini-changed-product="true">
                    {(row.updateEligible || giniImageSelectionRequired(row)) && row.identityMatched ? (
                      <label className="flex items-center gap-2 text-sm font-semibold text-brown">
                        <input
                          type="radio"
                          name="gini-changed-sync-sku"
                          value={row.sku}
                          checked={selectedSku === row.sku}
                          onChange={() => setSelectedSku(row.sku)}
                          data-gini-changed-sync-sku={row.sku}
                        />
                        <span dir="ltr">{row.sku}</span>
                      </label>
                    ) : (
                      <span className="font-semibold text-brown" dir="ltr">
                        {row.sku}
                      </span>
                    )}
                    {row.name ? <span className="mt-1 block text-brown/80">{row.name}</span> : null}
                    <span className="mt-1 block text-brown/70">{previewReason(t, row)}</span>
                    {row.changes?.length ? (
                      <ul className="mt-2 space-y-1">
                        {row.changes.map((change) => (
                          <li key={change.field} dir="ltr" data-gini-changed-field={change.field}>
                            <span className="font-semibold text-brown">{fieldLabel(t, change.field)}</span>
                            {": "}
                            {t.giniChangedPreviewOld} {change.old}
                            {" → "}
                            {t.giniChangedPreviewNew} {change.new}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="mt-1 block text-brown/60">{t.giniChangedPreviewHashOnly}</span>
                    )}
                    {row.updateEligible ? null : (
                      <span className="mt-1 block text-brown/60">{t.giniChangedSyncNotSendable}</span>
                    )}
                    {row.imageReplacementBlocked ? <p className="mt-2 text-sm text-brown/70">{t.giniImageMixedBlocked}</p> : null}
                    <ImageReview
                      t={t}
                      sku={row.sku}
                      images={row.images}
                      selectedDelete={selectedSku === row.sku ? deleteImageUrl : ""}
                      selectedSource={selectedSku === row.sku ? replacementImageUrl : ""}
                      onSelectDelete={(url) => {
                        setSelectedSku(row.sku);
                        setDeleteImageUrl(url);
                      }}
                      onSelectSource={(url) => {
                        setSelectedSku(row.sku);
                        setReplacementImageUrl(url);
                      }}
                    />
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-3 text-sm text-brown/50">{t.giniChangedPreviewNone}</p>
            )}
          </div>
          {changedPreview.reconciliationProducts?.length ? (
            <div className="mt-5" data-gini-changed-reconcile-list="true">
              <p className="text-xs font-semibold tracking-wide text-brown/45 uppercase">{t.giniChangedPreviewReconcileList}</p>
              <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-sm">
                {changedPreview.reconciliationProducts.map((row) => (
                  <li key={`${row.code}-${row.sku}-${row.giniProductId}`} className="rounded-2xl bg-amber-50 px-4 py-3 text-amber-950">
                    <span className="font-semibold" dir="ltr">
                      {row.sku || row.giniProductId}
                    </span>
                    {row.name ? <span className="mt-1 block">{row.name}</span> : null}
                    <span className="mt-1 block">{previewReason(t, row)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {changedPreview.blockedProducts?.length ? (
            <div className="mt-5" data-gini-changed-blocked-list="true">
              <p className="text-xs font-semibold tracking-wide text-brown/45 uppercase">{t.giniChangedPreviewBlockedList}</p>
              <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-sm">
                {changedPreview.blockedProducts.map((row) => (
                  <li key={`${row.code}-${row.sku}-${row.giniProductId}`} className="rounded-2xl bg-cream px-4 py-3">
                    <span className="font-semibold text-brown" dir="ltr">
                      {row.sku || row.giniProductId}
                    </span>
                    {row.name ? <span className="mt-1 block text-brown/80">{row.name}</span> : null}
                    <span className="mt-1 block text-brown/70">{previewReason(t, row)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {examples.length ? (
        <div className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="text-xs font-semibold tracking-wide text-brown/45 uppercase">{t.giniBlockerExamples}</p>
          <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto text-sm">
            {examples.map((row) => (
              <li key={`${row.code}-${row.productId}`} className="rounded-2xl bg-cream px-4 py-3" dir="ltr">
                <span className="font-semibold text-brown">{row.sku || row.productId}</span>
                <span className="text-brown/50"> · {row.code}</span>
                {row.message ? <span className="mt-1 block text-brown/70">{row.message}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {failures.length ? (
        <div className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="text-xs font-semibold tracking-wide text-brown/45 uppercase">{t.giniRecentFailures}</p>
          <ul className="mt-3 max-h-64 space-y-2 overflow-y-auto text-sm">
            {failures.map((row) => (
              <li key={`${row.productId}-${row.errorCode}-${row.reason}`} className="rounded-2xl bg-cream px-4 py-3" dir="ltr">
                <span className="font-semibold text-brown">{row.sku || row.productId}</span>
                <span className="text-brown/50"> · {row.status}</span>
                {row.errorCode ? <span className="text-brown/50"> · {row.errorCode}</span> : null}
                {row.httpStatus ? <span className="text-brown/50"> · HTTP {row.httpStatus}</span> : null}
                {row.reason ? <span className="mt-1 block text-brown/70">{row.reason}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
