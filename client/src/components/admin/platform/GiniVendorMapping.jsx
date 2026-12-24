import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";

const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";

function kindLabel(t, kind) {
  if (kind === "normalization_collision") return t.giniKindNormalization;
  if (kind === "parent_variant_collision") return t.giniKindParentVariant;
  if (kind === "uncertain") return t.giniKindUncertain;
  return t.giniKindDuplicate;
}

function candidateLabel(t, status) {
  if (status === "selected") return t.giniCandidateSelected;
  if (status === "blocked") return t.giniCandidateBlocked;
  if (status === "unavailable") return t.giniCandidateUnavailable;
  if (status === "stale") return t.giniCandidateStale;
  return t.giniCandidateUnresolved;
}

export default function GiniVendorMapping({ t }) {
  const [summary, setSummary] = useState(null);
  const [groups, setGroups] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 10, total: 0, pages: 0 });
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drafts, setDrafts] = useState({});

  async function load(nextPage = page) {
    const listed = await api.giniVendorMappingGroups({
      page: nextPage,
      limit: 10,
      q,
      status,
    });
    setSummary(listed.summary || null);
    setGroups(listed.groups || []);
    setPagination(listed.pagination || { page: nextPage, limit: 10, total: 0, pages: 0 });
    const nextDrafts = {};
    for (const group of listed.groups || []) {
      nextDrafts[group.groupKey] = group.mapping?.selectedProductId || "";
    }
    setDrafts(nextDrafts);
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
      [t.giniDuplicateGroups, summary?.totalGroups ?? 0],
      [t.giniMappedGroups, summary?.mappedGroups ?? 0],
      [t.giniUnmappedGroups, summary?.unmappedGroups ?? 0],
      [t.giniBlockedCandidates, summary?.blockedCandidates ?? 0],
      [t.giniStaleMappings, summary?.staleMappings ?? 0],
    ],
    [summary, t]
  );

  async function onRefresh() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api.refreshGiniVendorMapping();
      setSummary(next);
      await load(page);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onSave(group) {
    const productId = drafts[group.groupKey];
    if (!productId) {
      setError(t.giniSelectCandidate);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.saveGiniVendorMapping(group.groupKey, {
        productId,
        revision: group.mapping?.revision,
      });
      await load(page);
      setNotice(t.giniMappingSaved);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onClear(group) {
    if (!window.confirm(t.giniClearMappingConfirm)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.clearGiniVendorMapping(group.groupKey);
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
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">
              {t.giniVendorMapping}
            </p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniVendorMappingHint}</p>
            {summary?.audit ? (
              <p className="mt-2 text-sm text-brown/55">
                {t.giniAuditReference}: {summary.audit.uniqueCount} · {summary.audit.reviewState}
              </p>
            ) : null}
          </div>
          <button type="button" className={BUTTON} disabled={busy} onClick={onRefresh}>
            {t.giniRefreshDuplicateGroups}
          </button>
        </div>
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {notice ? <p className="mt-4 text-sm text-emerald-800">{notice}</p> : null}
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
        <div className="grid gap-3 md:grid-cols-2">
          <input
            className={CONTROL}
            value={q}
            onChange={(event) => {
              setPage(1);
              setQ(event.target.value);
            }}
            placeholder={t.giniVendorSearch}
          />
          <select
            className={CONTROL}
            value={status}
            onChange={(event) => {
              setPage(1);
              setStatus(event.target.value);
            }}
          >
            <option value="">{t.giniFilterMappedAll}</option>
            <option value="mapped">{t.giniFilterMapped}</option>
            <option value="unmapped">{t.giniFilterUnmapped}</option>
          </select>
        </div>
      </section>

      {loading ? <p className="text-sm text-brown/45">{t.loading}</p> : null}

      {groups.map((group) => {
        const selected = drafts[group.groupKey] || "";
        const mapped = group.mappingStatus === "mapped";
        return (
          <section key={group.groupKey} className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                  {t.giniSharedSku}
                </p>
                <p className="mt-1 font-display text-xl text-brown" dir="ltr">
                  {group.displaySku}
                </p>
                <p className="mt-2 text-sm text-brown/55">
                  {t.giniCandidateCount}: {group.candidateCount}
                  {group.giniProductId ? ` · ${t.giniColProductId}: ${group.giniProductId}` : ""}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {(group.kinds || []).map((kind) => (
                    <span
                      key={kind}
                      className="rounded-full bg-cream px-3 py-1 text-[11px] font-semibold text-brown"
                    >
                      {kindLabel(t, kind)}
                    </span>
                  ))}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={BUTTON} disabled={busy || !selected} onClick={() => onSave(group)}>
                  {mapped ? t.giniChangeSelectedProduct : t.giniSaveMapping}
                </button>
                {group.mapping && group.mapping.status !== "cleared" ? (
                  <button type="button" className={GHOST} disabled={busy} onClick={() => onClear(group)}>
                    {t.giniClearMapping}
                  </button>
                ) : null}
              </div>
            </div>

            <div className="mt-5 grid gap-3">
              {group.candidates.map((candidate) => (
                <label
                  key={candidate.productId}
                  className="flex cursor-pointer flex-wrap items-start gap-3 rounded-2xl bg-cream px-4 py-3"
                >
                  <input
                    type="radio"
                    className="mt-2"
                    name={`group-${group.groupKey}`}
                    checked={selected === candidate.productId}
                    disabled={!candidate.available}
                    onChange={() =>
                      setDrafts((current) => ({ ...current, [group.groupKey]: candidate.productId }))
                    }
                  />
                  {candidate.image ? (
                    <img
                      src={imgUrl(candidate.image)}
                      alt=""
                      className="h-14 w-14 rounded-xl object-cover"
                    />
                  ) : (
                    <span className="flex h-14 w-14 items-center justify-center rounded-xl bg-white text-brown/35">
                      —
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-brown">{candidate.name || "—"}</p>
                    <p className="mt-1 text-xs text-brown/55">
                      {candidate.vendorName || "—"} · <span dir="ltr">{candidate.productId}</span>
                    </p>
                    <p className="mt-1 text-xs text-brown/55" dir="ltr">
                      {t.giniOriginalSku}: {candidate.originalSku || "—"} · {t.giniEffectiveSku}:{" "}
                      {candidate.effectiveSku || "—"}
                    </p>
                    <p className="mt-1 text-xs text-brown/55">
                      {t.giniColPrice}: {candidate.price} · {t.giniColStock}: {candidate.stock} ·{" "}
                      {candidate.available ? t.giniVisible : t.giniCandidateUnavailable}
                    </p>
                  </div>
                  <span className="rounded-full bg-white px-3 py-1 text-[11px] font-semibold text-brown">
                    {candidateLabel(t, candidate.status)}
                  </span>
                </label>
              ))}
            </div>
          </section>
        );
      })}

      {!loading && !groups.length ? (
        <p className="text-sm text-brown/45">{t.giniNoDuplicateGroups}</p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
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
    </div>
  );
}
