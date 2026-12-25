import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";

const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";

function statusLabel(t, status) {
  if (status === "mapped") return t.giniCollectionMapped;
  if (status === "stale") return t.giniCollectionStale;
  return t.giniCollectionUnmapped;
}

function sizeLabel(row, lang) {
  return row?.labels?.[lang] || row?.labels?.en || row?.sourceSize || row?.sizeKey || "";
}

export default function GiniSizeMapping({ t, lang }) {
  const [summary, setSummary] = useState(null);
  const [attributes, setAttributes] = useState({ sizeAttribute: null, sizeConfigurationRequired: true, refreshedAt: null, lastError: "" });
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 12, total: 0, pages: 0 });
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drafts, setDrafts] = useState({});
  const [editing, setEditing] = useState({});

  async function load(nextPage = page) {
    const listed = await api.giniSizeMappingSizes({ page: nextPage, limit: 12, q, status });
    setSummary(listed.summary || null);
    setAttributes(listed.attributes || { sizeAttribute: null, sizeConfigurationRequired: true });
    setRows(listed.sizes || []);
    setPagination(listed.pagination || { page: nextPage, limit: 12, total: 0, pages: 0 });
    const nextDrafts = {};
    for (const row of listed.sizes || []) {
      nextDrafts[row.sizeKey] = row.mapping?.status === "cleared" ? "" : row.mapping?.giniSizeValue || "";
    }
    setDrafts(nextDrafts);
    setEditing({});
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
  }, [page, q, status]);

  const cards = useMemo(
    () => [
      [t.giniTotalSizes, summary?.totalSizes ?? 0],
      [t.giniMappedSizes, summary?.mappedSizes ?? 0],
      [t.giniUnmappedSizes, summary?.unmappedSizes ?? 0],
      [t.giniStaleSizes, summary?.staleSizes ?? 0],
    ],
    [summary, t]
  );

  const destinationOptions = (attributes.sizeAttribute?.values || []).map((value) => ({ id: value, name: value }));

  function isLocked(row) {
    return row.mappingStatus === "mapped" && !editing[row.sizeKey];
  }

  async function onRefresh() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.refreshGiniAttributes();
      await load(page);
    } catch (err) {
      setError(err.message);
      await load(page).catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  async function onSave(row) {
    const value = drafts[row.sizeKey] || "";
    if (!value) {
      setError(t.giniSelectGiniSize);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.saveGiniSizeMapping(row.sizeKey, {
        giniSizeValue: value,
        revision: row.mapping?.revision,
      });
      await load(page);
      setNotice(t.giniMappingSaved);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onClear(row) {
    if (!window.confirm(t.giniClearSizeMappingConfirm)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.clearGiniSizeMapping(row.sizeKey);
      await load(page);
      setNotice(t.giniMappingCleared);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniSizeMapping}</p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniSizeMappingHint}</p>
            <p className="mt-2 text-sm text-brown/55">
              {t.giniAttributesRefreshedAt}: {attributes.refreshedAt ? new Date(attributes.refreshedAt).toLocaleString() : "—"}
            </p>
            {attributes.sizeConfigurationRequired ? (
              <p className="mt-2 text-sm text-amber-800">{t.giniSizeAttributeRequired}</p>
            ) : (
              <p className="mt-2 text-sm text-brown/55">
                {t.giniSizeAttribute}: {attributes.sizeAttribute?.name} · {attributes.sizeAttribute?.id}
              </p>
            )}
            {attributes.sizeConfigurationRequired ? (
              <p className="mt-2 max-w-2xl text-sm text-amber-800">{t.giniSizeAttributeManualSetup}</p>
            ) : null}
            {attributes.lastError ? <p className="mt-2 text-sm text-amber-800">{attributes.lastError}</p> : null}
          </div>
          <button type="button" className={BUTTON} disabled={busy} onClick={onRefresh}>
            {t.giniRefreshAttributes}
          </button>
        </div>
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {notice ? <p className="mt-4 text-sm text-emerald-800">{notice}</p> : null}
      </section>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-brown/5">
            <p className="text-xs font-semibold text-brown/50">{label}</p>
            <p className="mt-2 font-display text-2xl">{value}</p>
          </div>
        ))}
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="grid gap-3 md:grid-cols-2">
          <input
            className={CONTROL}
            value={q}
            placeholder={t.giniSizeSearch}
            onChange={(event) => {
              setPage(1);
              setQ(event.target.value);
            }}
          />
          <select
            className={CONTROL}
            value={status}
            onChange={(event) => {
              setPage(1);
              setStatus(event.target.value);
            }}
          >
            <option value="">{t.giniFilterSizesAll}</option>
            <option value="mapped">{t.giniCollectionMapped}</option>
            <option value="unmapped">{t.giniCollectionUnmapped}</option>
            <option value="stale">{t.giniCollectionStale}</option>
          </select>
        </div>
      </section>

      {loading ? <p className="text-sm font-semibold text-brown/50">{t.loading}</p> : null}
      {!loading && !rows.length ? <p className="text-sm text-brown/55">{t.giniNoSizes}</p> : null}

      <section className="grid gap-4">
        {rows.map((row) => {
          const locked = isLocked(row);
          return (
            <article key={row.sizeKey} className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniBrownstoreSize}</p>
                  <h3 className="mt-2 font-display text-xl">{sizeLabel(row, lang) || row.sizeKey}</h3>
                </div>
                <span className="rounded-full bg-brown/5 px-3 py-1 text-xs font-semibold text-brown">
                  {statusLabel(t, row.mappingStatus)}
                </span>
              </div>
              <dl className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniSourceSizeIds}</dt>
                  <dd className="mt-1 text-sm font-semibold">{(row.sourceSizeIds || []).slice(0, 4).join(", ") || "—"}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniProductCount}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.productCount}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniAttributeId}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.mapping?.giniAttributeId || attributes.sizeAttribute?.id || "—"}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniSizeLabels}</dt>
                  <dd className="mt-1 text-sm font-semibold">
                    {[row.labels?.en, row.labels?.ku, row.labels?.ar].filter(Boolean).join(" · ") || row.sourceSize || "—"}
                  </dd>
                </div>
              </dl>
              <label className="mt-6 block space-y-2">
                <span className="text-xs font-semibold text-brown/60">{t.giniDestinationSize}</span>
                <select
                  className={CONTROL}
                  value={drafts[row.sizeKey] || ""}
                  disabled={busy || locked || attributes.sizeConfigurationRequired}
                  onChange={(event) => setDrafts((current) => ({ ...current, [row.sizeKey]: event.target.value }))}
                >
                  <option value="">{t.giniSelectGiniSize}</option>
                  {destinationOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="mt-5 flex flex-wrap gap-2">
                <button type="button" className={BUTTON} disabled={busy || locked || attributes.sizeConfigurationRequired} onClick={() => onSave(row)}>
                  {t.giniSaveMapping}
                </button>
                {row.mappingStatus === "mapped" || row.mappingStatus === "stale" ? (
                  <button
                    type="button"
                    className={GHOST}
                    disabled={busy}
                    onClick={() => setEditing((current) => ({ ...current, [row.sizeKey]: true }))}
                  >
                    {t.giniEditMapping}
                  </button>
                ) : null}
                {row.mapping && row.mapping.status !== "cleared" ? (
                  <button type="button" className={GHOST} disabled={busy} onClick={() => onClear(row)}>
                    {t.giniClearMapping}
                  </button>
                ) : null}
              </div>
            </article>
          );
        })}
      </section>

      {pagination.pages > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            className={GHOST}
            disabled={page <= 1 || busy}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
          >
            {t.platformPrevious}
          </button>
          <p className="text-sm font-semibold text-brown/55">
            {page} / {pagination.pages}
          </p>
          <button
            type="button"
            className={GHOST}
            disabled={page >= pagination.pages || busy}
            onClick={() => setPage((current) => current + 1)}
          >
            {t.platformNext}
          </button>
        </div>
      ) : null}
    </div>
  );
}
