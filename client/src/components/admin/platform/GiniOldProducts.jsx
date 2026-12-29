import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";
import GiniBulkBaselineAdoption from "./GiniBulkBaselineAdoption";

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
  if (action === "reuse_existing") return t.giniActionReuse;
  if (action === "review_unmatched") return t.giniActionReviewUnmatched;
  if (action === "review_duplicate") return t.giniActionReviewDuplicate;
  if (action === "preserve_protected") return t.giniActionPreserve;
  return t.giniActionConsiderLater;
}

function matchLabel(t, status) {
  if (status === "matched") return t.giniMatchMatched;
  if (status === "ambiguous") return t.giniMatchAmbiguous;
  return t.giniMatchUnmatched;
}

function protectionLabel(t, status) {
  if (status === "protected") return t.giniProtectionProtected;
  return t.giniProtectionUnknown;
}

function variantLabel(t, status) {
  if (status === "checked") return t.giniVariantChecked;
  if (status === "failed") return t.giniVariantFailed;
  return t.giniVariantPending;
}

function stageProgress(audit) {
  const phase = audit?.phase || "products";
  if (phase === "products") {
    return `${audit?.page || 0}/${audit?.lastPage || 0} ${audit?.catalogPagesLabel || ""}`.trim();
  }
  if (phase === "matching") return audit?.matchingComplete ? "complete" : "running";
  if (phase === "variants") {
    return `${audit?.variantsChecked || 0}/${audit?.uniqueCount || audit?.remoteTotal || 0}`;
  }
  if (phase === "orders") {
    return `${audit?.ordersChecked || 0}${audit?.orderLastPage ? ` · ${audit?.orderPage || 0}/${audit.orderLastPage}` : ""}`;
  }
  return audit?.status || "";
}

export default function GiniOldProducts({ t }) {
  const [audit, setAudit] = useState(null);
  const [products, setProducts] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 25, total: 0, pages: 0 });
  const [q, setQ] = useState("");
  const [matchStatus, setMatchStatus] = useState("");
  const [visibility, setVisibility] = useState("");
  const [protectionStatus, setProtectionStatus] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);

  const live = audit || {};
  const display = audit?.display || audit?.successful || audit;
  const running = audit?.status === "running";
  const incomplete = ["incomplete", "cancelled", "failed"].includes(audit?.status);
  const catalogReady = Boolean(display?.catalogReady || display?.uniqueCount);

  async function load(nextPage = page) {
    const [status, listed] = await Promise.all([
      api.giniAudit(),
      api.giniAuditProducts({
        page: nextPage,
        limit: 25,
        q,
        matchStatus,
        visibility,
        protectionStatus,
      }),
    ]);
    setAudit(status);
    setProducts(listed.products || []);
    setPagination(listed.pagination || { page: nextPage, limit: 25, total: 0, pages: 0 });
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
  }, [page, q, matchStatus, visibility, protectionStatus]);

  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => {
      load(page).catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [running, page, q, matchStatus, visibility, protectionStatus]);

  const cards = useMemo(
    () => [
      [t.giniCatalogPages, `${live.page || 0}/${live.lastPage || 0}`],
      [t.giniAuditTotal, display?.uniqueCount ?? display?.remoteTotal ?? 0],
      [t.giniAuditMatched, display?.matched ?? 0],
      [t.giniAuditUnmatched, display?.unmatched ?? 0],
      [t.giniAuditAmbiguous, display?.ambiguous ?? 0],
      [t.giniVariantsChecked, `${live.variantsChecked || 0}/${display?.uniqueCount || 0}`],
      [t.giniVariantsDiscovered, live.variantsDiscovered || 0],
      [t.giniOrdersChecked, live.ordersChecked || 0],
      [t.giniAuditProtected, display?.protectedCount ?? 0],
      [t.giniAuditUnknownProtection, display?.unknownProtection ?? 0],
      [t.giniFailedRequests, live.failedRequests || 0],
    ],
    [display, live, t]
  );

  const variantEta = useMemo(() => {
    if (!running || live.phase !== "variants") return "";
    const checked = Number(live.variantsChecked) || 0;
    const startedChecked = Number(live.stageCheckedStart) || 0;
    const progressed = Math.max(0, checked - startedChecked);
    const total = Number(display?.uniqueCount) || 0;
    const startedAt = live.stageStartedAt ? new Date(live.stageStartedAt).getTime() : 0;
    const elapsed = startedAt ? Date.now() - startedAt : 0;
    if (progressed < 5 || !total || elapsed < 1000) return "";
    const remaining = Math.max(0, total - checked);
    const rate = progressed / (elapsed / 1000);
    if (!rate) return "";
    return formatElapsed((remaining / rate) * 1000);
  }, [running, live, display]);

  async function onScan() {
    setBusy(true);
    setError("");
    try {
      const status = await api.startGiniAudit();
      setAudit(status);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onRefresh() {
    setBusy(true);
    setError("");
    try {
      await load(page);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onCancel() {
    setBusy(true);
    setError("");
    try {
      setAudit(await api.cancelGiniAudit());
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onExport() {
    setBusy(true);
    setError("");
    try {
      await api.downloadGiniAuditCsv();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function openPreview(id) {
    setError("");
    try {
      const data = await api.giniAuditProduct(id);
      setPreview(data.product);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="space-y-6">
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">
              {t.giniOldProducts}
            </p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniOldProductsHint}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={BUTTON} disabled={busy || running} onClick={onScan}>
              {running ? t.giniAuditScanning : incomplete && catalogReady ? t.giniResumeAudit : t.giniScanProducts}
            </button>
            <button type="button" className={GHOST} disabled={busy} onClick={onRefresh}>
              {t.giniRefreshAudit}
            </button>
            {running ? (
              <button type="button" className={GHOST} disabled={busy} onClick={onCancel}>
                {t.giniCancelAudit}
              </button>
            ) : null}
            <button type="button" className={GHOST} disabled={busy || !catalogReady} onClick={onExport}>
              {t.giniExportAudit}
            </button>
          </div>
        </div>

        <dl className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
              {t.giniCurrentStage}
            </dt>
            <dd className="mt-1 text-sm font-semibold text-brown">
              {live.phase || t.giniAuditIdle} · {stageProgress(live)}
            </dd>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
              {t.giniReviewState}
            </dt>
            <dd className="mt-1 text-sm font-semibold text-brown">
              {display?.complete ? t.giniReviewVerified : catalogReady ? t.giniReviewProvisional : t.giniAuditIncomplete}
            </dd>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
              {t.giniLastActivityAt}
            </dt>
            <dd className="mt-1 text-sm font-semibold text-brown">
              {formatWhen(live.lastActivityAt || live.heartbeatAt || display?.finishedAt || display?.startedAt)}
            </dd>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
              {t.giniElapsedTime}
            </dt>
            <dd className="mt-1 text-sm font-semibold text-brown">{formatElapsed(live.elapsedMs)}</dd>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
              {t.giniLastAuditAt}
            </dt>
            <dd className="mt-1 text-sm font-semibold text-brown">
              {formatWhen(display?.finishedAt || display?.startedAt)}
            </dd>
          </div>
          {variantEta ? (
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                {t.giniEtaEstimate}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-brown">{variantEta}</dd>
            </div>
          ) : null}
        </dl>

        {incomplete ? (
          <p className="mt-4 text-sm text-amber-800">
            {t.giniAuditIncomplete}
            {audit?.lastError ? ` ${audit.lastError}` : ""}
          </p>
        ) : null}
        {catalogReady && !display?.complete ? (
          <p className="mt-3 text-sm text-amber-800">{t.giniProvisionalHint}</p>
        ) : null}
        {display?.complete && display?.orderScanComplete === false ? (
          <p className="mt-3 text-sm text-amber-800">{t.giniOrderHistoryUnknown}</p>
        ) : null}
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
      </section>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-brown/5">
            <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{label}</p>
            <p className="mt-2 font-display text-2xl text-brown">{value}</p>
          </div>
        ))}
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="grid gap-3 md:grid-cols-4">
          <input
            className={CONTROL}
            value={q}
            onChange={(event) => {
              setPage(1);
              setQ(event.target.value);
            }}
            placeholder={t.giniAuditSearch}
          />
          <select
            className={CONTROL}
            value={matchStatus}
            onChange={(event) => {
              setPage(1);
              setMatchStatus(event.target.value);
            }}
          >
            <option value="">{t.giniFilterMatchAll}</option>
            <option value="matched">{t.giniMatchMatched}</option>
            <option value="unmatched">{t.giniMatchUnmatched}</option>
            <option value="ambiguous">{t.giniMatchAmbiguous}</option>
          </select>
          <select
            className={CONTROL}
            value={visibility}
            onChange={(event) => {
              setPage(1);
              setVisibility(event.target.value);
            }}
          >
            <option value="">{t.giniFilterVisibilityAll}</option>
            <option value="visible">{t.giniVisible}</option>
            <option value="hidden">{t.giniHidden}</option>
          </select>
          <select
            className={CONTROL}
            value={protectionStatus}
            onChange={(event) => {
              setPage(1);
              setProtectionStatus(event.target.value);
            }}
          >
            <option value="">{t.giniFilterProtectionAll}</option>
            <option value="protected">{t.giniProtectionProtected}</option>
            <option value="unknown">{t.giniProtectionUnknown}</option>
          </select>
        </div>

        {loading ? <p className="mt-5 text-sm text-brown/45">{t.loading}</p> : null}

        <div className="mt-5 overflow-x-auto">
          <table className="min-w-full text-start text-sm">
            <thead>
              <tr className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                <th className="px-2 py-2">{t.giniColImage}</th>
                <th className="px-2 py-2">{t.giniColName}</th>
                <th className="px-2 py-2">{t.giniColProductId}</th>
                <th className="px-2 py-2">{t.giniColSku}</th>
                <th className="px-2 py-2">{t.giniColPrice}</th>
                <th className="px-2 py-2">{t.giniColStock}</th>
                <th className="px-2 py-2">{t.giniColVisibility}</th>
                <th className="px-2 py-2">{t.giniColMatch}</th>
                <th className="px-2 py-2">{t.giniColVendor}</th>
                <th className="px-2 py-2">{t.giniColVariants}</th>
                <th className="px-2 py-2">{t.giniColProtection}</th>
                <th className="px-2 py-2">{t.giniColAction}</th>
              </tr>
            </thead>
            <tbody>
              {products.map((row) => (
                <tr key={row.id} className="border-t border-brown/5">
                  <td className="px-2 py-2">
                    {row.image ? (
                      <img src={row.image} alt="" className="h-10 w-10 rounded-xl object-cover" />
                    ) : (
                      <span className="text-brown/35">—</span>
                    )}
                  </td>
                  <td className="px-2 py-2">
                    <button type="button" className="font-semibold text-brown" onClick={() => openPreview(row.id)}>
                      {row.name || "—"}
                    </button>
                  </td>
                  <td className="px-2 py-2" dir="ltr">
                    {row.giniProductId}
                  </td>
                  <td className="px-2 py-2" dir="ltr">
                    {row.sku || "—"}
                  </td>
                  <td className="px-2 py-2">{row.price}</td>
                  <td className="px-2 py-2">{row.quantity}</td>
                  <td className="px-2 py-2">{row.visibility || "—"}</td>
                  <td className="px-2 py-2">
                    {matchLabel(t, row.matchStatus)}
                    {row.vendorMapping ? (
                      <p className="mt-1 text-[11px] font-semibold text-brown/55">
                        {t.giniLocalVendorSelection}
                        {row.vendorMapping.selectedVendorName
                          ? ` · ${row.vendorMapping.selectedVendorName}`
                          : ""}
                      </p>
                    ) : null}
                  </td>
                  <td className="px-2 py-2">{row.vendorMapping?.selectedVendorName || row.vendorName || "—"}</td>
                  <td className="px-2 py-2">{variantLabel(t, row.variantStatus)}</td>
                  <td className="px-2 py-2">{protectionLabel(t, row.protectionStatus)}</td>
                  <td className="px-2 py-2">{actionLabel(t, row.recommendedAction)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loading && !products.length ? (
            <p className="mt-4 text-sm text-brown/45">
              {incomplete ? t.giniAuditIncomplete : t.giniAuditEmpty}
            </p>
          ) : null}
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-brown/45">
            {pagination.total} · {pagination.page}/{pagination.pages || 1}
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              className={GHOST}
              disabled={page <= 1}
              onClick={() => setPage((current) => Math.max(1, current - 1))}
            >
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
      </section>

      {preview ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">
                {t.giniProductPreview}
              </p>
              <p className="mt-2 font-display text-xl text-brown">{preview.name}</p>
            </div>
            <button type="button" className={GHOST} onClick={() => setPreview(null)}>
              {t.close}
            </button>
          </div>
          <dl className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold text-brown/45 uppercase">{t.giniColSku}</dt>
              <dd className="mt-1 text-sm font-semibold" dir="ltr">
                {preview.sku || "—"}
              </dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold text-brown/45 uppercase">{t.giniColMatch}</dt>
              <dd className="mt-1 text-sm font-semibold">{matchLabel(t, preview.matchStatus)}</dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold text-brown/45 uppercase">{t.giniBrownstoreSku}</dt>
              <dd className="mt-1 text-sm font-semibold" dir="ltr">
                {preview.brownstoreSku || "—"}
              </dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold text-brown/45 uppercase">{t.giniColVariants}</dt>
              <dd className="mt-1 text-sm font-semibold">{variantLabel(t, preview.variantStatus)}</dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold text-brown/45 uppercase">{t.giniColProtection}</dt>
              <dd className="mt-1 text-sm font-semibold">{protectionLabel(t, preview.protectionStatus)}</dd>
            </div>
            {preview.vendorMapping ? (
              <div className="rounded-2xl bg-cream px-4 py-3">
                <dt className="text-[11px] font-semibold text-brown/45 uppercase">{t.giniVendorMapping}</dt>
                <dd className="mt-1 text-sm font-semibold">
                  {t.giniLocalVendorSelection}
                  {preview.vendorMapping.selectedVendorName
                    ? ` · ${preview.vendorMapping.selectedVendorName}`
                    : ""}
                </dd>
              </div>
            ) : null}
          </dl>
        </section>
      ) : null}

      <GiniBulkBaselineAdoption t={t} />
    </div>
  );
}
