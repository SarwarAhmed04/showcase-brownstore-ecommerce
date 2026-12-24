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

function colorLabel(labels, lang) {
  if (!labels) return "";
  return labels[lang] || labels.en || labels.ku || labels.ar || "";
}

export default function GiniColorMapping({ t, lang }) {
  const [summary, setSummary] = useState(null);
  const [attributes, setAttributes] = useState({ colorAttribute: null, colorConfigurationRequired: true, refreshedAt: null, lastError: "" });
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
    const listed = await api.giniColorMappingColors({ page: nextPage, limit: 12, q, status });
    setSummary(listed.summary || null);
    setAttributes(listed.attributes || { colorAttribute: null, colorConfigurationRequired: true });
    setRows(listed.colors || []);
    setPagination(listed.pagination || { page: nextPage, limit: 12, total: 0, pages: 0 });
    const nextDrafts = {};
    for (const row of listed.colors || []) {
      nextDrafts[row.colorKey] = row.mapping?.status === "cleared" ? "" : row.mapping?.giniColorValue || "";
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
      [t.giniTotalColors, summary?.totalColors ?? 0],
      [t.giniMappedColors, summary?.mappedColors ?? 0],
      [t.giniUnmappedColors, summary?.unmappedColors ?? 0],
      [t.giniStaleColors, summary?.staleColors ?? 0],
    ],
    [summary, t]
  );

  const destinationOptions = (attributes.colorAttribute?.values || []).map((value) => ({ id: value, name: value }));

  function isLocked(row) {
    return row.mappingStatus === "mapped" && !editing[row.colorKey];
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
    const value = drafts[row.colorKey] || "";
    if (!value) {
      setError(t.giniSelectGiniColor);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.saveGiniColorMapping(row.colorKey, {
        giniColorValue: value,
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
    if (!window.confirm(t.giniClearColorMappingConfirm)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.clearGiniColorMapping(row.colorKey);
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
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniColorMapping}</p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniColorMappingHint}</p>
            <p className="mt-2 text-sm text-brown/55">
              {t.giniAttributesRefreshedAt}: {attributes.refreshedAt ? new Date(attributes.refreshedAt).toLocaleString() : "—"}
            </p>
            {attributes.colorConfigurationRequired ? (
              <p className="mt-2 text-sm text-amber-800">{t.giniColorAttributeRequired}</p>
            ) : (
              <p className="mt-2 text-sm text-brown/55">
                {t.giniColorAttribute}: {attributes.colorAttribute?.name} · {attributes.colorAttribute?.id}
              </p>
            )}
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
            placeholder={t.giniColorSearch}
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
            <option value="">{t.giniFilterColorsAll}</option>
            <option value="mapped">{t.giniCollectionMapped}</option>
            <option value="unmapped">{t.giniCollectionUnmapped}</option>
            <option value="stale">{t.giniCollectionStale}</option>
          </select>
        </div>
      </section>

      {loading ? <p className="text-sm font-semibold text-brown/50">{t.loading}</p> : null}
      {!loading && !rows.length ? <p className="text-sm text-brown/55">{t.giniNoColors}</p> : null}

      <section className="grid gap-4">
        {rows.map((row) => {
          const locked = isLocked(row);
          return (
            <article key={row.colorKey} className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  {row.swatch ? (
                    <span
                      className="h-8 w-8 rounded-full ring-1 ring-brown/10"
                      style={{ backgroundColor: row.swatch }}
                      title={row.swatch}
                    />
                  ) : null}
                  <div>
                    <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniBrownstoreColor}</p>
                    <h3 className="mt-2 font-display text-xl">{colorLabel(row.labels, lang) || row.colorKey}</h3>
                  </div>
                </div>
                <span className="rounded-full bg-brown/5 px-3 py-1 text-xs font-semibold text-brown">
                  {statusLabel(t, row.mappingStatus)}
                </span>
              </div>
              <dl className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniSourceColorId}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.sourceColorId || "—"}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniProductCount}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.productCount}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniAttributeId}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.mapping?.giniAttributeId || attributes.colorAttribute?.id || "—"}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniColorLabels}</dt>
                  <dd className="mt-1 text-sm font-semibold">
                    {[row.labels?.en, row.labels?.ku, row.labels?.ar].filter(Boolean).join(" · ") || "—"}
                  </dd>
                </div>
              </dl>
              <label className="mt-6 block space-y-2">
                <span className="text-xs font-semibold text-brown/60">{t.giniDestinationColor}</span>
                <select
                  className={CONTROL}
                  value={drafts[row.colorKey] || ""}
                  disabled={busy || locked || attributes.colorConfigurationRequired}
                  onChange={(event) => setDrafts((current) => ({ ...current, [row.colorKey]: event.target.value }))}
                >
                  <option value="">{t.giniSelectGiniColor}</option>
                  {destinationOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.name}
                    </option>
                  ))}
                </select>
              </label>
              <div className="mt-5 flex flex-wrap gap-2">
                <button type="button" className={BUTTON} disabled={busy || locked} onClick={() => onSave(row)}>
                  {t.giniSaveMapping}
                </button>
                {row.mappingStatus === "mapped" || row.mappingStatus === "stale" ? (
                  <button
                    type="button"
                    className={GHOST}
                    disabled={busy}
                    onClick={() => setEditing((current) => ({ ...current, [row.colorKey]: true }))}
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
