import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";
import AdminModal from "../AdminModal";

const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";
const PAGE_SIZES = [10, 25, 50];
const DEFAULT_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 250;

function fillTemplate(template, values) {
  return Object.entries(values).reduce(
    (text, [key, value]) => text.replaceAll(`{${key}}`, String(value)),
    String(template || "")
  );
}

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

function candidateStatusClass(status) {
  if (status === "selected") return "bg-tan text-brown";
  if (status === "blocked") return "bg-red-50 text-red-800";
  if (status === "unavailable") return "bg-brown/10 text-brown/55";
  if (status === "stale") return "bg-amber-50 text-amber-900";
  return "bg-amber-50 text-amber-900";
}

function staleReasonLabel(t, reason) {
  if (reason === "selected_product_missing") return t.giniStaleReasonMissing;
  if (reason === "selected_product_not_in_group") return t.giniStaleReasonNotInGroup;
  if (reason === "selected_sku_changed") return t.giniStaleReasonSkuChanged;
  if (reason === "selected_product_unavailable") return t.giniStaleReasonUnavailable;
  if (reason === "selected_vendor_changed") return t.giniStaleReasonVendorChanged;
  if (reason === "duplicate_group_changed") return t.giniStaleReasonGroupChanged;
  if (reason === "conflicting_variant_sku") return t.giniStaleReasonVariantSku;
  return reason;
}

function formatCandidatePrice(value, t) {
  if (value == null || Number.isNaN(Number(value))) return "—";
  return `${Number(value).toLocaleString("en-US")} ${t.iq || "IQD"}`;
}

function productImg(url) {
  if (!url) return "";
  const raw = String(url);
  if (raw.startsWith("/uploads/")) return imgUrl(`/api/media${raw}`);
  if (raw.startsWith("/media/")) return imgUrl(`/api${raw}`);
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      if (parsed.hostname === "cdn.ibsher.com") {
        return imgUrl(`/api/media${parsed.pathname}${parsed.search}`);
      }
    } catch {
      return imgUrl(raw);
    }
  }
  return imgUrl(raw);
}

function CandidateImage({ image, name, onEnlarge }) {
  const [failed, setFailed] = useState(false);
  const src = productImg(image);
  const showImage = Boolean(src) && !failed;

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!showImage) {
    return (
      <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-white text-brown/35">
        —
      </span>
    );
  }

  return (
    <button
      type="button"
      className="h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-white"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onEnlarge({ src, name });
      }}
    >
      <img
        src={src}
        alt={name || ""}
        className="h-14 w-14 object-cover"
        onError={() => setFailed(true)}
      />
    </button>
  );
}

function PaginationBar({ t, pagination, page, limit, busy, jumpValue, onJumpValue, onPage, onLimit }) {
  const pages = pagination.pages || 1;
  const from = pagination.from || 0;
  const to = pagination.to || 0;
  const total = pagination.total || 0;

  function jump() {
    const next = Math.max(1, Math.min(pages, Number(jumpValue) || 1));
    onPage(next);
  }

  return (
    <div className="flex flex-col gap-3 rounded-3xl bg-white p-4 shadow-sm ring-1 ring-brown/5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
      <div className="space-y-1">
        <p className="text-sm font-semibold text-brown" data-vendor-mapping-showing="">
          {fillTemplate(t.giniShowingGroups, {
            from,
            to,
            total: Number(total).toLocaleString("en-US"),
          })}
        </p>
        <p className="text-xs text-brown/45">
          {fillTemplate(t.pageOf, { page: pagination.page || page, pages })}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-xs font-semibold text-brown/55">
          {t.pageSize}
          <select
            className="rounded-full border border-brown/10 bg-cream px-3 py-2 text-sm font-semibold text-brown"
            value={limit}
            disabled={busy}
            onChange={(event) => onLimit(Number(event.target.value))}
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={GHOST} disabled={busy || page <= 1} onClick={() => onPage(1)}>
          {t.giniFirstPage}
        </button>
        <button
          type="button"
          className={GHOST}
          disabled={busy || page <= 1}
          onClick={() => onPage(Math.max(1, page - 1))}
        >
          {t.platformPrevious}
        </button>
        <button
          type="button"
          className={GHOST}
          disabled={busy || !pagination.pages || page >= pagination.pages}
          onClick={() => onPage(page + 1)}
        >
          {t.platformNext}
        </button>
        <button
          type="button"
          className={GHOST}
          disabled={busy || !pagination.pages || page >= pagination.pages}
          onClick={() => onPage(pagination.pages)}
        >
          {t.giniLastPage}
        </button>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            jump();
          }}
        >
          <input
            className="w-20 rounded-full border border-brown/10 bg-cream px-3 py-2 text-sm font-semibold text-brown"
            type="number"
            min="1"
            max={pages}
            value={jumpValue}
            disabled={busy}
            onChange={(event) => onJumpValue(event.target.value)}
            aria-label={t.giniJumpToPage}
          />
          <button type="submit" className={GHOST} disabled={busy}>
            {t.giniJumpToPage}
          </button>
        </form>
      </div>
    </div>
  );
}

export default function GiniVendorMapping({ t }) {
  const [summary, setSummary] = useState(null);
  const [groups, setGroups] = useState([]);
  const [pagination, setPagination] = useState({
    page: 1,
    limit: DEFAULT_LIMIT,
    total: 0,
    pages: 0,
    from: 0,
    to: 0,
  });
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(DEFAULT_LIMIT);
  const [jumpValue, setJumpValue] = useState("1");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drafts, setDrafts] = useState({});
  const [enlarged, setEnlarged] = useState(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    const handle = setTimeout(() => {
      setPage(1);
      setQ(qInput);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [qInput]);

  useEffect(() => {
    setJumpValue(String(page));
  }, [page]);

  useEffect(() => {
    let ignore = false;
    setLoading(true);
    setError("");
    api
      .giniVendorMappingGroups({
        page,
        limit,
        q,
        status,
      })
      .then((listed) => {
        if (ignore) return;
        setSummary(listed.summary || null);
        setGroups(listed.groups || []);
        setPagination(
          listed.pagination || { page, limit, total: 0, pages: 0, from: 0, to: 0 }
        );
        if (listed.pagination?.page && listed.pagination.page !== page) {
          setPage(listed.pagination.page);
        }
        const nextDrafts = {};
        for (const group of listed.groups || []) {
          const cleared = group.mappingStatus === "cleared" || group.mapping?.status === "cleared";
          nextDrafts[group.groupKey] = cleared ? "" : group.mapping?.selectedProductId || "";
        }
        setDrafts(nextDrafts);
      })
      .catch((err) => {
        if (!ignore) setError(err.message);
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, [page, limit, q, status, reloadToken]);

  const cards = useMemo(
    () => [
      [t.giniDuplicateGroups, summary?.totalGroups ?? 0],
      [t.giniMappedGroups, summary?.mappedGroups ?? 0],
      [t.giniUnmappedGroups, summary?.unmappedGroups ?? 0],
      [t.giniStaleMappings, summary?.staleMappings ?? 0],
      [t.giniClearedMappings, summary?.clearedMappings ?? 0],
      [t.giniBlockedCandidates, summary?.blockedCandidates ?? 0],
    ],
    [summary, t]
  );

  function reload() {
    setReloadToken((current) => current + 1);
  }

  async function onRefresh() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api.refreshGiniVendorMapping();
      setSummary(next);
      reload();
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
      reload();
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
      reload();
      setNotice(t.giniMappingCleared);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const paginationProps = {
    t,
    pagination,
    page,
    limit,
    busy: busy || loading,
    jumpValue,
    onJumpValue: setJumpValue,
    onPage: setPage,
    onLimit: (nextLimit) => {
      setPage(1);
      setLimit(PAGE_SIZES.includes(nextLimit) ? nextLimit : DEFAULT_LIMIT);
    },
  };

  return (
    <div className="space-y-6" data-vendor-mapping="">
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
            value={qInput}
            onChange={(event) => setQInput(event.target.value)}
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
            <option value="stale">{t.giniFilterStale}</option>
            <option value="cleared">{t.giniFilterCleared}</option>
          </select>
        </div>
      </section>

      <PaginationBar {...paginationProps} />

      {loading ? <p className="text-sm text-brown/45">{t.loading}</p> : null}

      {groups.map((group) => {
        const selected = drafts[group.groupKey] || "";
        const mapped = group.mappingStatus === "mapped";
        const stale = group.mappingStatus === "stale";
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
                  {stale ? (
                    <span className="rounded-full bg-amber-50 px-3 py-1 text-[11px] font-semibold text-amber-900">
                      {t.giniCandidateStale}
                    </span>
                  ) : null}
                </div>
                {stale && (group.mapping?.staleReasons || []).length ? (
                  <div className="mt-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
                    <p className="font-semibold">{t.giniStaleReasons}</p>
                    <ul className="mt-2 list-disc space-y-1 ps-5">
                      {group.mapping.staleReasons.map((reason) => (
                        <li key={reason}>{staleReasonLabel(t, reason)}</li>
                      ))}
                    </ul>
                  </div>
                ) : null}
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
              {group.candidates.map((candidate) => {
                const chosen = selected === candidate.productId;
                return (
                  <label
                    key={candidate.productId}
                    className={`flex cursor-pointer flex-col gap-3 rounded-2xl border-2 bg-cream p-4 ${
                      chosen ? "border-tan bg-tan/10" : "border-transparent"
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <input
                        type="radio"
                        className="mt-2"
                        name={`group-${group.groupKey}`}
                        checked={chosen}
                        disabled={!candidate.available}
                        onChange={() =>
                          setDrafts((current) => ({ ...current, [group.groupKey]: candidate.productId }))
                        }
                      />
                      <CandidateImage
                        image={candidate.image}
                        name={candidate.name}
                        onEnlarge={setEnlarged}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-brown">{candidate.name || "—"}</p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <span className="inline-flex max-w-full rounded-2xl bg-brown px-3 py-1.5 text-lg font-bold leading-tight text-cream">
                            {candidate.vendorName || "—"}
                          </span>
                          <span
                            className={`rounded-full px-3 py-1 text-[11px] font-semibold ${candidateStatusClass(
                              candidate.status
                            )}`}
                          >
                            {candidateLabel(t, candidate.status)}
                          </span>
                        </div>
                        <p className="mt-2 text-[11px] text-brown/40" dir="ltr">
                          {candidate.productId}
                        </p>
                        <p className="mt-1 text-xs text-brown/55" dir="ltr">
                          {t.giniOriginalSku}: {candidate.originalSku || "—"} · {t.giniEffectiveSku}:{" "}
                          {candidate.effectiveSku || "—"}
                        </p>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:ms-10">
                      <div className="rounded-2xl bg-white px-3 py-2 ring-1 ring-brown/5">
                        <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                          {t.giniColPrice}
                        </p>
                        <p className="mt-1 text-lg font-bold tabular-nums text-brown">
                          {formatCandidatePrice(candidate.price, t)}
                        </p>
                      </div>
                      <div className="rounded-2xl bg-white px-3 py-2 ring-1 ring-brown/5">
                        <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                          {t.giniColStock}
                        </p>
                        <p className="mt-1 text-lg font-bold tabular-nums text-brown">
                          {candidate.stock ?? 0}
                          <span className="ms-2 text-xs font-semibold text-brown/45">
                            {candidate.available ? t.giniVisible : t.giniCandidateUnavailable}
                          </span>
                        </p>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </section>
        );
      })}

      {!loading && !groups.length ? (
        <p className="text-sm text-brown/45">{t.giniNoDuplicateGroups}</p>
      ) : null}

      <PaginationBar {...paginationProps} />

      {enlarged ? (
        <AdminModal onClose={() => setEnlarged(null)}>
          <div className="w-full max-w-3xl rounded-3xl bg-white p-4 shadow-sm ring-1 ring-brown/10">
            <div className="mb-3 flex items-center justify-between gap-3">
              <p className="truncate text-sm font-semibold text-brown">{enlarged.name || "—"}</p>
              <button type="button" className={GHOST} onClick={() => setEnlarged(null)}>
                {t.close || "Close"}
              </button>
            </div>
            <img
              src={enlarged.src}
              alt={enlarged.name || ""}
              className="mx-auto max-h-[75vh] w-auto max-w-full rounded-2xl object-contain"
            />
          </div>
        </AdminModal>
      ) : null}
    </div>
  );
}
