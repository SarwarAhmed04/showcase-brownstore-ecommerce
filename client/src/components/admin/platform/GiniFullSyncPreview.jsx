import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";
import { codeLabel, visibilityTransition } from "../../../lib/giniFullSyncDisplay";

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

function typeLabel(t, type) {
  if (type === "color_only") return t.giniTypeColorOnly;
  if (type === "color_size") return t.giniTypeColorSize;
  if (type === "size_only") return t.giniTypeSizeOnly;
  if (type === "ambiguous") return t.giniTypeAmbiguous;
  if (type === "unsupported") return t.giniTypeUnsupported;
  return t.giniTypeSimple;
}

function remoteLabel(t, state) {
  if (state === "verified_remote_identity") return t.giniVerifiedIdentity;
  if (state === "provisional_audit_match") return t.giniProvisionalMatch;
  if (state === "verified_parent_sku_absence") return t.giniVerifiedAbsence;
  if (state === "ambiguous_match") return t.giniAmbiguousMatch;
  if (state === "remote_lookup_failed") return t.giniLookupFailed;
  return t.giniVerificationPending;
}

function blockerLabel(t, code) {
  if (!code) return "—";
  return codeLabel(t, code);
}

function SearchMultiSelect({
  label,
  options,
  selected,
  onChange,
  searchPlaceholder,
  clearLabel,
  allLabel,
  onAll,
  selectedCountLabel,
}) {
  const [query, setQuery] = useState("");
  const filtered = (options || []).filter((option) => {
    if (!query.trim()) return true;
    return `${option.name} ${option.id}`.toLowerCase().includes(query.trim().toLowerCase());
  });
  function toggle(id) {
    onChange(selected.includes(id) ? selected.filter((value) => value !== id) : [...selected, id]);
  }
  return (
    <div className="rounded-3xl bg-cream p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-brown">{label}</p>
        <p className="text-xs font-semibold text-brown/55">
          {selectedCountLabel}: {selected.length}
        </p>
      </div>
      <input
        className={`${CONTROL} mt-2`}
        value={query}
        placeholder={searchPlaceholder}
        onChange={(event) => setQuery(event.target.value)}
      />
      <div className="mt-2 max-h-40 space-y-1 overflow-auto">
        {filtered.map((option) => (
          <label key={option.id} className="flex items-center gap-2 text-sm text-brown">
            <input type="checkbox" checked={selected.includes(option.id)} onChange={() => toggle(option.id)} />
            <span>{option.name}</span>
          </label>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {onAll ? (
          <button type="button" className={GHOST} onClick={onAll}>
            {allLabel}
          </button>
        ) : null}
        <button type="button" className={GHOST} onClick={() => onChange([])}>
          {clearLabel}
        </button>
      </div>
    </div>
  );
}

export default function GiniFullSyncPreview({ t }) {
  const [job, setJob] = useState(null);
  const [filters, setFilters] = useState({ vendors: [], categories: [], subcategories: [], collections: [] });
  const [products, setProducts] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 25, total: 0, pages: 0 });
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState("");
  const [category, setCategory] = useState("");
  const [subcategory, setSubcategory] = useState("");
  const [collection, setCollection] = useState("");
  const [productType, setProductType] = useState("");
  const [proposedAction, setProposedAction] = useState("");
  const [blocker, setBlocker] = useState("");
  const [remoteVerificationState, setRemoteVerificationState] = useState("");
  const [scopeVendors, setScopeVendors] = useState([]);
  const [scopeCategories, setScopeCategories] = useState([]);
  const [scopeSubcategories, setScopeSubcategories] = useState([]);
  const [scopeCollections, setScopeCollections] = useState([]);
  const [productTypes, setProductTypes] = useState("all");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState(null);
  const [selectedIds, setSelectedIds] = useState([]);

  const live = job || {};
  const running = ["preparing", "running"].includes(live.status);
  const resumable = ["paused", "interrupted", "failed"].includes(live.status);
  const incomplete = live.status && live.status !== "completed" && live.status !== "idle";
  const canVerifyRemote = Boolean(live.localComplete) && !running && ["local_completed", "paused", "interrupted", "failed"].includes(live.status);
  const visibleSubcategories = (filters.subcategories || []).filter(
    (row) => !scopeCategories.length || scopeCategories.includes(row.categoryId)
  );
  const visibleCollections = (filters.collections || []).filter((row) => {
    if (scopeCategories.length && row.categoryId && !scopeCategories.includes(row.categoryId)) return false;
    if (scopeSubcategories.length && row.subcategoryId && !scopeSubcategories.includes(row.subcategoryId)) return false;
    return true;
  });

  async function load(nextPage = page) {
    const [status, listed] = await Promise.all([
      api.giniFullSyncPreview(),
      api.giniFullSyncPreviewProducts({
        page: nextPage,
        limit: 25,
        q,
        vendor,
        category,
        subcategory,
        collection,
        productType,
        proposedAction,
        blocker,
        remoteVerificationState,
      }),
    ]);
    setJob(status);
    setProducts(listed.products || []);
    setPagination(listed.pagination || { page: nextPage, limit: 25, total: 0, pages: 0 });
  }

  useEffect(() => {
    let ignore = false;
    setLoading(true);
    setError("");
    Promise.all([load(page), api.giniFullSyncPreviewFilters().then(setFilters)])
      .catch((err) => {
        if (!ignore) setError(err.message);
      })
      .finally(() => {
        if (!ignore) setLoading(false);
      });
    return () => {
      ignore = true;
    };
  }, [page, q, vendor, category, subcategory, collection, productType, proposedAction, blocker, remoteVerificationState]);

  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(() => {
      load(page).catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [running, page, q, vendor, category, subcategory, collection, productType, proposedAction, blocker, remoteVerificationState]);

  const summaryCards = useMemo(
    () => [
      [t.giniTotalInScope, live.totalCount || 0],
      [t.giniProcessedProducts, live.processedCount || 0],
      [t.giniPendingProducts, live.pendingCount || 0],
      [t.giniReadyCreateSimple, live.actionCounts?.READY_TO_CREATE_SIMPLE || 0],
      [t.giniReadyUpdateSimple, live.actionCounts?.READY_TO_UPDATE_SIMPLE || 0],
      [t.giniReadyCreateColor, live.actionCounts?.READY_TO_CREATE_COLOR_VARIANTS || 0],
      [t.giniReadyUpdateColor, live.actionCounts?.READY_TO_UPDATE_COLOR_VARIANTS || 0],
      [t.giniReadyCreateSize, live.actionCounts?.READY_TO_CREATE_SIZE_VARIANTS || 0],
      [t.giniReadyUpdateSize, live.actionCounts?.READY_TO_UPDATE_SIZE_VARIANTS || 0],
      [t.giniReadyCreateColorSize, live.actionCounts?.READY_TO_CREATE_COLOR_SIZE_VARIANTS || 0],
      [t.giniReadyUpdateColorSize, live.actionCounts?.READY_TO_UPDATE_COLOR_SIZE_VARIANTS || 0],
      [t.giniUpToDate, live.actionCounts?.UP_TO_DATE || 0],
      [t.giniBlocked, live.actionCounts?.BLOCKED || 0],
      [t.giniRemoteRequired, live.actionCounts?.REMOTE_VERIFICATION_REQUIRED || 0],
      [t.giniUnsupportedOps, live.actionCounts?.UNSUPPORTED_OPERATION || 0],
      [t.giniFailedEvaluations, live.failedEvaluations || 0],
    ],
    [live, t]
  );

  const blockerCards = useMemo(
    () => [
      [t.giniMissingCollectionMappings, live.blockerCounts?.missing_collection_mapping || 0],
      [t.giniUnresolvedDuplicates, live.blockerCounts?.unresolved_duplicate_sku || 0],
      [t.giniMissingColorMappings, live.blockerCounts?.missing_color_mapping || 0],
      [t.giniMissingSizeMappings, live.blockerCounts?.missing_size_mapping || 0],
      [t.giniUnapprovedVariantSkus, live.blockerCounts?.unapproved_variant_sku || 0],
      [t.giniInvalidPrices, live.blockerCounts?.invalid_price || 0],
      [t.giniInvalidStock, live.blockerCounts?.invalid_stock || 0],
      [t.giniInvalidImages, live.blockerCounts?.invalid_image || 0],
      [t.giniAmbiguousRemote, live.blockerCounts?.ambiguous_remote_identity || 0],
      [t.giniFailedRemoteLookups, live.blockerCounts?.failed_remote_lookup || 0],
    ],
    [live, t]
  );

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

  function scopePayload() {
    const entireCatalog =
      !scopeVendors.length &&
      !scopeCategories.length &&
      !scopeSubcategories.length &&
      !scopeCollections.length &&
      productTypes === "all";
    return {
      entireCatalog,
      vendorIds: scopeVendors,
      categoryIds: scopeCategories,
      subcategoryIds: scopeSubcategories,
      collectionIds: scopeCollections,
      productTypes,
    };
  }

  async function openDetail(id) {
    setError("");
    try {
      const data = await api.giniFullSyncPreviewProduct(id);
      setDetail(data.product);
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="space-y-6">
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniFullSyncPreview}</p>
            <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniFullSyncPreviewHint}</p>
            <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniPreviewReadOnly}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={busy || running}
              onClick={() => run(() => api.generateGiniFullSyncPreview(scopePayload()))}
            >
              {t.giniGenerateLocalPreview}
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy || !canVerifyRemote}
              onClick={() => {
                if (!window.confirm(t.giniConfirmRemoteVerification)) return;
                run(() => api.verifyGiniFullSyncPreviewRemote({ confirm: true }));
              }}
            >
              {t.giniStartRemoteVerification}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !canVerifyRemote || !selectedIds.length}
              onClick={() => {
                if (!window.confirm(t.giniConfirmRemoteVerification)) return;
                run(() => api.verifyGiniFullSyncPreviewRemote({ confirm: true, productIds: selectedIds }));
              }}
            >
              {t.giniVerifySelectedProducts}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || running || !resumable}
              onClick={() => run(() => api.resumeGiniFullSyncPreview())}
            >
              {t.giniResumePreview}
            </button>
            <button type="button" className={GHOST} disabled={busy || !running} onClick={() => run(() => api.pauseGiniFullSyncPreview())}>
              {t.giniPausePreview}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || (!running && !resumable)}
              onClick={() => run(() => api.cancelGiniFullSyncPreview())}
            >
              {t.giniCancelPreview}
            </button>
            <button type="button" className={GHOST} disabled={busy} onClick={() => run(() => api.refreshGiniFullSyncPreview())}>
              {t.giniRefreshPreview}
            </button>
            <button
              type="button"
              className={GHOST}
              disabled={busy || !live.id}
              onClick={() =>
                run(() =>
                  api.downloadGiniFullSyncPreviewCsv({
                    q,
                    vendor,
                    category,
                    subcategory,
                    collection,
                    productType,
                    proposedAction,
                    blocker,
                    remoteVerificationState,
                  })
                )
              }
            >
              {t.giniExportPreview}
            </button>
          </div>
        </div>

        <div className="mt-5">
          <p className="text-sm font-semibold text-brown">{t.giniPreviewScope}</p>
          <p className="mt-1 text-sm text-brown/55">{t.giniPreviewScopeHint}</p>
          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <SearchMultiSelect
              label={t.giniScopeVendors}
              options={filters.vendors || []}
              selected={scopeVendors}
              onChange={setScopeVendors}
              searchPlaceholder={t.giniSearchScope}
              clearLabel={t.giniClearSelectedVendors}
              allLabel={t.giniAllVendors}
              onAll={() => setScopeVendors([])}
              selectedCountLabel={t.giniSelectedCount}
            />
            <SearchMultiSelect
              label={t.giniScopeCategories}
              options={filters.categories || []}
              selected={scopeCategories}
              onChange={(next) => {
                setScopeCategories(next);
                setScopeSubcategories((current) =>
                  current.filter((id) =>
                    (filters.subcategories || []).some(
                      (row) => row.id === id && (!next.length || next.includes(row.categoryId))
                    )
                  )
                );
                setScopeCollections((current) =>
                  current.filter((id) =>
                    (filters.collections || []).some(
                      (row) => row.id === id && (!next.length || next.includes(row.categoryId))
                    )
                  )
                );
              }}
              searchPlaceholder={t.giniSearchScope}
              clearLabel={t.giniClearSelectedCategories}
              selectedCountLabel={t.giniSelectedCount}
            />
            <SearchMultiSelect
              label={t.giniScopeSubcategories}
              options={visibleSubcategories}
              selected={scopeSubcategories}
              onChange={(next) => {
                setScopeSubcategories(next);
                setScopeCollections((current) =>
                  current.filter((id) =>
                    (filters.collections || []).some(
                      (row) => row.id === id && (!next.length || next.includes(row.subcategoryId))
                    )
                  )
                );
              }}
              searchPlaceholder={t.giniSearchScope}
              clearLabel={t.giniClearSelectedSubcategories}
              selectedCountLabel={t.giniSelectedCount}
            />
            <SearchMultiSelect
              label={t.giniScopeCollections}
              options={visibleCollections}
              selected={scopeCollections}
              onChange={setScopeCollections}
              searchPlaceholder={t.giniSearchScope}
              clearLabel={t.giniClearSelectedCollections}
              selectedCountLabel={t.giniSelectedCount}
            />
          </div>
          <button
            type="button"
            className={`${GHOST} mt-3`}
            onClick={() => {
              setScopeVendors([]);
              setScopeCategories([]);
              setScopeSubcategories([]);
              setScopeCollections([]);
              setProductTypes("all");
            }}
          >
            {t.giniClearAllScopeFilters}
          </button>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {[
            ["all", t.giniScopeEntireCatalog],
            ["simple", t.giniScopeSimpleOnly],
            ["variants", t.giniScopeVariantsOnly],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={productTypes === id ? BUTTON : GHOST}
              onClick={() => setProductTypes(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <dl className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{t.giniCurrentStage}</dt>
            <dd className="mt-1 text-sm font-semibold text-brown">{live.stage || t.giniPreviewIdle}</dd>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{t.giniAuditProgress}</dt>
            <dd className="mt-1 text-sm font-semibold text-brown">
              {live.processedCount || 0}/{live.totalCount || 0} · {live.percentage || 0}%
            </dd>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{t.giniLastActivityAt}</dt>
            <dd className="mt-1 text-sm font-semibold text-brown">{formatWhen(live.lastActivityAt)}</dd>
          </div>
          <div className="rounded-2xl bg-cream px-4 py-3">
            <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{t.giniFailedRequests}</dt>
            <dd className="mt-1 text-sm font-semibold text-brown">
              {live.failedRequests || 0} · {formatElapsed(live.elapsedMs)}
              {live.estimatedRemainingMs != null ? ` · ${formatElapsed(live.estimatedRemainingMs)}` : ""}
            </dd>
          </div>
        </dl>

        {incomplete ? <p className="mt-4 text-sm font-semibold text-amber-800">{t.giniPreviewIncomplete}</p> : null}
        {live.stale ? <p className="mt-2 text-sm font-semibold text-amber-800">{t.giniPreviewStale}</p> : null}
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {loading ? <p className="mt-4 text-sm text-brown/45">{t.loading}</p> : null}
      </section>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {summaryCards.map(([label, value]) => (
          <article key={label} className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-brown/5">
            <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{label}</p>
            <p className="mt-2 font-display text-3xl tabular-nums">{value}</p>
          </article>
        ))}
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <p className="text-sm font-semibold text-brown/55">{t.giniOverlappingBlockers}</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          {blockerCards.map(([label, value]) => (
            <article key={label} className="rounded-2xl bg-cream px-4 py-3">
              <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{label}</p>
              <p className="mt-2 font-display text-2xl tabular-nums">{value}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <p className="text-sm font-semibold text-brown">{t.giniResultFilters}</p>
        <p className="mt-1 text-sm text-brown/55">{t.giniResultFiltersHint}</p>
        <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <input className={CONTROL} value={q} onChange={(event) => { setPage(1); setQ(event.target.value); }} placeholder={t.giniSearchPreview} />
          <select className={CONTROL} value={vendor} onChange={(event) => { setPage(1); setVendor(event.target.value); }}>
            <option value="">{t.giniScopeVendors}</option>
            {(filters.vendors || []).map((row) => (
              <option key={row.id} value={row.id}>{row.name}</option>
            ))}
          </select>
          <select className={CONTROL} value={category} onChange={(event) => { setPage(1); setCategory(event.target.value); }}>
            <option value="">{t.giniScopeCategories}</option>
            {(filters.categories || []).map((row) => (
              <option key={row.id} value={row.id}>{row.name}</option>
            ))}
          </select>
          <select className={CONTROL} value={subcategory} onChange={(event) => { setPage(1); setSubcategory(event.target.value); }}>
            <option value="">{t.giniScopeSubcategories}</option>
            {(filters.subcategories || []).map((row) => (
              <option key={row.id} value={row.id}>{row.name}</option>
            ))}
          </select>
          <select className={CONTROL} value={collection} onChange={(event) => { setPage(1); setCollection(event.target.value); }}>
            <option value="">{t.giniScopeCollections}</option>
            {(filters.collections || []).map((row) => (
              <option key={row.id} value={row.id}>{row.name}</option>
            ))}
          </select>
          <select className={CONTROL} value={productType} onChange={(event) => { setPage(1); setProductType(event.target.value); }}>
            <option value="">{t.giniAllProductTypes}</option>
            <option value="simple">{t.giniTypeSimple}</option>
            <option value="color_only">{t.giniTypeColorOnly}</option>
            <option value="color_size">{t.giniTypeColorSize}</option>
            <option value="size_only">{t.giniTypeSizeOnly}</option>
            <option value="ambiguous">{t.giniTypeAmbiguous}</option>
            <option value="unsupported">{t.giniTypeUnsupported}</option>
          </select>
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
            <option value="UP_TO_DATE">{t.giniActionUpToDate}</option>
            <option value="BLOCKED">{t.giniActionBlocked}</option>
            <option value="REMOTE_VERIFICATION_REQUIRED">{t.giniActionRemoteRequired}</option>
            <option value="UNSUPPORTED_OPERATION">{t.giniActionUnsupported}</option>
          </select>
          <select className={CONTROL} value={remoteVerificationState} onChange={(event) => { setPage(1); setRemoteVerificationState(event.target.value); }}>
            <option value="">{t.giniAllRemoteStates}</option>
            <option value="verified_remote_identity">{t.giniVerifiedIdentity}</option>
            <option value="provisional_audit_match">{t.giniProvisionalMatch}</option>
            <option value="verified_parent_sku_absence">{t.giniVerifiedAbsence}</option>
            <option value="ambiguous_match">{t.giniAmbiguousMatch}</option>
            <option value="remote_lookup_failed">{t.giniLookupFailed}</option>
            <option value="remote_verification_pending">{t.giniVerificationPending}</option>
          </select>
          <input className={CONTROL} value={blocker} onChange={(event) => { setPage(1); setBlocker(event.target.value); }} placeholder={t.giniAllBlockers} />
        </div>

        <div className="mt-5 overflow-x-auto">
          <table className="min-w-full text-start text-sm">
            <thead>
              <tr className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                <th className="px-3 py-2">{t.giniSelectProduct}</th>
                <th className="px-3 py-2">{t.giniColImage}</th>
                <th className="px-3 py-2">{t.giniColName}</th>
                <th className="px-3 py-2">{t.giniColSku}</th>
                <th className="px-3 py-2">{t.giniColVendor}</th>
                <th className="px-3 py-2">{t.giniScopeCollections}</th>
                <th className="px-3 py-2">{t.giniProductType}</th>
                <th className="px-3 py-2">{t.giniColStock}</th>
                <th className="px-3 py-2">{t.giniColPrice}</th>
                <th className="px-3 py-2">{t.giniColProductId}</th>
                <th className="px-3 py-2">{t.giniRemoteState}</th>
                <th className="px-3 py-2">{t.giniColAction}</th>
                <th className="px-3 py-2">{t.giniPrimaryBlocker}</th>
              </tr>
            </thead>
            <tbody>
              {products.map((row) => (
                <tr key={row.id} className={`border-t border-brown/10 ${row.remoteCategoryCheck?.mismatch ? "bg-amber-50" : ""}`}>
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      disabled={!row.localEligible || row.remoteComplete}
                      checked={selectedIds.includes(row.brownstoreProductId)}
                      onChange={() =>
                        setSelectedIds((current) =>
                          current.includes(row.brownstoreProductId)
                            ? current.filter((id) => id !== row.brownstoreProductId)
                            : [...current, row.brownstoreProductId]
                        )
                      }
                    />
                  </td>
                  <td className="px-3 py-2">
                    {row.image ? <img src={productImg(row.image)} alt="" className="h-10 w-10 rounded-xl object-cover" /> : "—"}
                  </td>
                  <td className="px-3 py-2 font-semibold text-brown">{row.name}</td>
                  <td className="px-3 py-2">{row.sku}</td>
                  <td className="px-3 py-2">{row.vendorName}</td>
                  <td className="px-3 py-2">{row.collectionName}</td>
                  <td className="px-3 py-2">{typeLabel(t, row.productType)}</td>
                  <td className="px-3 py-2 tabular-nums">{row.sourceStock ?? "—"}</td>
                  <td className="px-3 py-2 tabular-nums">{row.proposedPrice ?? "—"}</td>
                  <td className="px-3 py-2">{row.remoteGiniId || "—"}</td>
                  <td className="px-3 py-2">{remoteLabel(t, row.remoteVerificationState)}</td>
                  <td className="px-3 py-2">{actionLabel(t, row.proposedAction)}</td>
                  <td className="px-3 py-2">
                    <button type="button" className="font-semibold text-tan" onClick={() => openDetail(row.id)}>
                      {blockerLabel(t, row.primaryBlocker) || t.giniOpenPreview}
                    </button>
                    {row.remoteCategoryCheck?.state === "mismatch" ? (
                      <span className="mt-1 block text-xs font-semibold text-amber-800">{t.giniRemoteCategoryMismatch}</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!products.length ? <p className="mt-4 text-sm text-brown/45">{t.giniPreviewEmpty}</p> : null}
        </div>
        <div className="mt-4 flex items-center justify-between">
          <button type="button" className={GHOST} disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
            {t.previous || "Previous"}
          </button>
          <p className="text-sm font-semibold text-brown/55">
            {pagination.page}/{pagination.pages || 1}
          </p>
          <button
            type="button"
            className={GHOST}
            disabled={page >= (pagination.pages || 1)}
            onClick={() => setPage((value) => value + 1)}
          >
            {t.next || "Next"}
          </button>
        </div>
      </section>

      {detail ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-display text-2xl">{detail.name}</p>
              <p className="mt-1 text-sm text-brown/55">{detail.sku}</p>
            </div>
            <button type="button" className={GHOST} onClick={() => setDetail(null)}>
              {t.close}
            </button>
          </div>
          <dl className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold uppercase text-brown/45">{t.giniColPrice}</dt>
              <dd className="mt-1 text-sm font-semibold">
                {detail.sellingPrice ?? "—"} → {detail.proposedPrice ?? "—"}
                {detail.remotePrice != null ? ` · ${detail.remotePrice}` : ""}
                {detail.priceDifference != null ? ` · Δ ${detail.priceDifference}` : ""}
              </dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold uppercase text-brown/45">{t.giniColStock}</dt>
              <dd className="mt-1 text-sm font-semibold">
                {detail.sourceStock ?? "—"} → {detail.proposedStock ?? "—"}
                {detail.remoteStock != null ? ` · ${detail.remoteStock}` : ""}
              </dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold uppercase text-brown/45">{t.giniBrownstorePricingRule}</dt>
              <dd className="mt-1 text-sm font-semibold">
                {detail.commissionRule?.scope || "0%"} · {detail.commissionPercentage || 0}%
              </dd>
            </div>
          </dl>
          <p className="mt-4 text-sm font-semibold text-brown">{actionLabel(t, detail.proposedAction)}</p>
          <p className="mt-1 text-sm text-brown/55">{(detail.blockers || []).map((code) => blockerLabel(t, code)).join(", ") || "—"}</p>
          <p className="mt-2 text-sm text-brown/55">
            {t.giniVisibilityPolicy}: {visibilityTransition(t, detail)} · {t.giniVisibilityUnchanged}
          </p>
          <p className={`mt-2 text-sm ${detail.remoteCategoryCheck?.mismatch ? "font-semibold text-amber-800" : "text-brown/55"}`}>
            {t.giniRemoteCategoryCheck}:{" "}
            {detail.remoteCategoryCheck?.state === "mismatch"
              ? t.giniRemoteCategoryMismatch
              : detail.remoteCategoryCheck?.state === "match"
                ? t.giniRemoteCategoryMatch
                : t.giniRemoteCategoryUnavailable}
            {detail.remoteCategoryCheck?.remoteCategoryId
              ? ` · ${detail.remoteCategoryCheck.remoteCategoryId}/${detail.remoteCategoryCheck.remoteSubcategoryId} → ${detail.remoteCategoryCheck.mappedCategoryId}/${detail.remoteCategoryCheck.mappedSubcategoryId}`
              : ""}
          </p>
          {detail.remoteGiniId ? (
            <p className="mt-1 text-sm text-brown/55">
              {t.giniColProductId}: {detail.remoteGiniId}
              {(detail.variantPreview?.remoteVariants || []).length
                ? ` · ${(detail.variantPreview.remoteVariants || []).map((row) => `${row.sku || row.id}:${row.id}`).join(", ")}`
                : ""}
            </p>
          ) : null}
          {detail.variantPreview ? (
            <div className="mt-4 overflow-x-auto">
              <p className="text-sm font-semibold text-brown">
                {detail.variantPreview.parentSku} · {t.giniSellableVariants}: {detail.variantPreview.variantCount} · {t.giniTotalStock}: {detail.variantPreview.totalStock}
              </p>
              <table className="mt-3 min-w-full text-sm">
                <thead>
                  <tr className="text-[11px] font-semibold uppercase text-brown/45">
                    <th className="px-3 py-2">{t.giniColImage}</th>
                    <th className="px-3 py-2">{t.giniTypeColorOnly}</th>
                    <th className="px-3 py-2">{t.giniColSku}</th>
                    <th className="px-3 py-2">{t.giniColPrice}</th>
                    <th className="px-3 py-2">{t.giniColStock}</th>
                    <th className="px-3 py-2">{t.giniPrimaryBlocker}</th>
                  </tr>
                </thead>
                <tbody>
                  {(detail.variantPreview.rows || []).map((row) => (
                    <tr key={`${row.variantId}:${row.sizeId}`} className="border-t border-brown/10">
                      <td className="px-3 py-2">
                        {row.image ? <img src={productImg(row.image)} alt="" className="h-10 w-10 rounded-xl object-cover" /> : "—"}
                      </td>
                      <td className="px-3 py-2">{row.mappedColor || row.sourceColor?.en || row.colorKey}</td>
                      <td className="px-3 py-2">{row.approvedSku || "—"}</td>
                      <td className="px-3 py-2">{row.finalPrice ?? "—"}</td>
                      <td className="px-3 py-2">{row.stock ?? "—"}</td>
                      <td className="px-3 py-2">{(row.blockers || []).join(", ") || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
