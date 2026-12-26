import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";

const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";

function labelOf(name, lang) {
  if (!name) return "";
  if (typeof name === "string") return name;
  return name[lang] || name.en || name.ku || name.ar || "";
}

function statusLabel(t, status) {
  if (status === "mapped") return t.giniCollectionMapped;
  if (status === "stale") return t.giniCollectionStale;
  return t.giniCollectionUnmapped;
}

function SearchSelect({ label, value, options, disabled, placeholder, searchPlaceholder, onChange }) {
  const [query, setQuery] = useState("");
  const filtered = options.filter((option) => {
    if (!query.trim()) return true;
    return `${option.name} ${option.id}`.toLowerCase().includes(query.trim().toLowerCase());
  });
  const selectedMissing = value && !filtered.some((option) => option.id === value);
  const selected = options.find((option) => option.id === value);
  return (
    <label className="block space-y-2">
      <span className="text-xs font-semibold text-brown/60">{label}</span>
      <input
        className={CONTROL}
        value={query}
        disabled={disabled}
        placeholder={searchPlaceholder}
        onChange={(event) => setQuery(event.target.value)}
      />
      <select className={CONTROL} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        <option value="">{placeholder}</option>
        {selectedMissing && selected ? <option value={selected.id}>{selected.name}</option> : null}
        {filtered.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function GiniCollectionMapping({ t, lang }) {
  const [summary, setSummary] = useState(null);
  const [taxonomy, setTaxonomy] = useState({ categories: [], refreshedAt: null, lastError: "" });
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 12, total: 0, pages: 0 });
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [subcategoryId, setSubcategoryId] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drafts, setDrafts] = useState({});
  const [editing, setEditing] = useState({});
  const [mixedReview, setMixedReview] = useState({});

  async function load(nextPage = page) {
    const listed = await api.giniCollectionMappingCollections({
      page: nextPage,
      limit: 12,
      q,
      status,
      categoryId,
      subcategoryId,
    });
    setSummary(listed.summary || null);
    setTaxonomy(listed.taxonomy || { categories: [], refreshedAt: null, lastError: "" });
    setRows(listed.collections || []);
    setPagination(listed.pagination || { page: nextPage, limit: 12, total: 0, pages: 0 });
    const nextDrafts = {};
    for (const row of listed.collections || []) {
      nextDrafts[row.collectionId] = {
        giniCategoryId: row.mapping?.status === "cleared" ? "" : row.mapping?.giniCategoryId || "",
        giniSubcategoryId: row.mapping?.status === "cleared" ? "" : row.mapping?.giniSubcategoryId || "",
      };
    }
    setDrafts(nextDrafts);
    setEditing({});
    setMixedReview({});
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
  }, [page, q, status, categoryId, subcategoryId]);

  const cards = useMemo(
    () => [
      [t.giniTotalCollections, summary?.totalCollections ?? 0],
      [t.giniMappedCollections, summary?.mappedCollections ?? 0],
      [t.giniUnmappedCollections, summary?.unmappedCollections ?? 0],
      [t.giniStaleCollectionMappings, summary?.staleMappings ?? 0],
      [t.giniCoveredProducts, summary?.coveredProductCount ?? 0],
    ],
    [summary, t]
  );

  const brownCategories = summary?.filters?.categories || [];
  const brownSubcategories = (summary?.filters?.subcategories || []).filter(
    (item) => !categoryId || item.categoryId === categoryId
  );
  const giniCategories = (taxonomy.categories || [])
    .filter((category) => category.isActive !== false)
    .map((category) => ({
      id: String(category.id),
      name: category.name || category.id,
      subcategories: (category.subcategories || []).filter((item) => item.isActive !== false),
    }));

  function draftFor(row) {
    return drafts[row.collectionId] || { giniCategoryId: "", giniSubcategoryId: "" };
  }

  function isLocked(row) {
    return row.mappingStatus === "mapped" && !editing[row.collectionId];
  }

  async function onRefresh() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.refreshGiniCollectionCategories();
      await load(page);
    } catch (err) {
      setError(err.message);
      await load(page).catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  async function onSave(row) {
    const draft = draftFor(row);
    if (!draft.giniCategoryId || !draft.giniSubcategoryId) {
      setError(t.giniSelectCategoryAndSubcategory);
      return;
    }
    if (row.mixedHierarchy && !mixedReview[row.collectionId]) {
      setError(t.giniMixedHierarchyReviewRequired);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.saveGiniCollectionMapping(row.collectionId, {
        giniCategoryId: draft.giniCategoryId,
        giniSubcategoryId: draft.giniSubcategoryId,
        revision: row.mapping?.revision,
        acknowledgeMixedHierarchy: Boolean(row.mixedHierarchy && mixedReview[row.collectionId]),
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
    if (!window.confirm(t.giniClearCollectionMappingConfirm)) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.clearGiniCollectionMapping(row.collectionId);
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
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniCollectionMapping}</p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniCollectionMappingHint}</p>
            <p className="mt-2 text-sm text-brown/55">
              {t.giniTaxonomyRefreshedAt}: {taxonomy.refreshedAt ? new Date(taxonomy.refreshedAt).toLocaleString() : "—"}
            </p>
            {taxonomy.lastError ? <p className="mt-2 text-sm text-amber-800">{taxonomy.lastError}</p> : null}
          </div>
          <button type="button" className={BUTTON} disabled={busy} onClick={onRefresh}>
            {t.giniRefreshCategories}
          </button>
        </div>
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {notice ? <p className="mt-4 text-sm text-emerald-800">{notice}</p> : null}
      </section>

      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        {cards.map(([label, value]) => (
          <div key={label} className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-brown/5">
            <p className="text-xs font-semibold text-brown/50">{label}</p>
            <p className="mt-2 font-display text-2xl">{value}</p>
          </div>
        ))}
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <input
            className={CONTROL}
            value={q}
            placeholder={t.giniCollectionSearch}
            onChange={(event) => {
              setPage(1);
              setQ(event.target.value);
            }}
          />
          <select
            className={CONTROL}
            value={categoryId}
            onChange={(event) => {
              setPage(1);
              setCategoryId(event.target.value);
              setSubcategoryId("");
            }}
          >
            <option value="">{t.giniAllBrownCategories}</option>
            {brownCategories.map((item) => (
              <option key={item.id} value={item.id}>
                {labelOf(item.name, lang)}
              </option>
            ))}
          </select>
          <select
            className={CONTROL}
            value={subcategoryId}
            onChange={(event) => {
              setPage(1);
              setSubcategoryId(event.target.value);
            }}
          >
            <option value="">{t.giniAllBrownSubcategories}</option>
            {brownSubcategories.map((item) => (
              <option key={`${item.categoryId}:${item.id}`} value={item.id}>
                {labelOf(item.name, lang)}
              </option>
            ))}
          </select>
          <select
            className={CONTROL}
            value={status}
            onChange={(event) => {
              setPage(1);
              setStatus(event.target.value);
            }}
          >
            <option value="">{t.giniFilterCollectionsAll}</option>
            <option value="mapped">{t.giniCollectionMapped}</option>
            <option value="unmapped">{t.giniCollectionUnmapped}</option>
            <option value="stale">{t.giniCollectionStale}</option>
          </select>
        </div>
      </section>

      {loading ? <p className="text-sm font-semibold text-brown/50">{t.loading}</p> : null}
      {!loading && !rows.length ? <p className="text-sm text-brown/55">{t.giniNoCollections}</p> : null}

      <section className="grid gap-4">
        {rows.map((row) => {
          const draft = draftFor(row);
          const locked = isLocked(row);
          const selectedCategory = giniCategories.find((item) => item.id === draft.giniCategoryId);
          const subcategoryOptions = (selectedCategory?.subcategories || []).map((item) => ({
            id: String(item.id),
            name: item.name || item.id,
          }));
          return (
            <article key={row.collectionId} className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniBrownstoreSource}</p>
                  <h3 className="mt-2 font-display text-xl">{labelOf(row.collectionName, lang) || row.collectionId}</h3>
                </div>
                <span className="rounded-full bg-brown/5 px-3 py-1 text-xs font-semibold text-brown">
                  {statusLabel(t, row.mappingStatus)}
                </span>
              </div>
              {row.mixedHierarchy ? (
                <div className="mt-4 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
                  <p className="font-semibold">{t.giniMixedHierarchyTitle}</p>
                  <ul className="mt-2 list-disc space-y-1 pl-5">
                    {(row.hierarchyPaths || []).map((path) => (
                      <li key={`${path.categoryId}:${path.subcategoryId}`}>
                        {labelOf(path.categoryName, lang) || path.categoryId} / {labelOf(path.subcategoryName, lang) || path.subcategoryId} · {path.productCount}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {(row.reviewReasons || []).length ? (
                <p className="mt-3 text-sm text-amber-800">
                  {t.giniMappingReviewRequired}: {(row.reviewReasons || []).join(", ")}
                </p>
              ) : null}
              {row.mappingStatus === "mapped" && row.destinationNameCheck === "unavailable" ? (
                <p className="mt-2 text-sm text-brown/55">{t.giniDestinationNameCheckUnavailable}</p>
              ) : null}
              <dl className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.category}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.mixedHierarchy ? t.giniMixedHierarchyTitle : labelOf(row.categoryName, lang) || "—"}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.subCategory}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.mixedHierarchy ? t.giniMixedHierarchyTitle : labelOf(row.subcategoryName, lang) || "—"}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.collection}</dt>
                  <dd className="mt-1 text-sm font-semibold">{labelOf(row.collectionName, lang) || row.collectionId}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniProductCount}</dt>
                  <dd className="mt-1 text-sm font-semibold">{row.productCount}</dd>
                </div>
              </dl>
              <div className="mt-6">
                <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniDestination}</p>
                <div className="mt-3 grid gap-4 md:grid-cols-2">
                  <SearchSelect
                    label={t.giniCategory}
                    value={draft.giniCategoryId}
                    options={giniCategories}
                    disabled={busy || locked}
                    placeholder={t.giniSelectCategory}
                    searchPlaceholder={t.giniSearchCategories}
                    onChange={(value) =>
                      setDrafts((current) => ({
                        ...current,
                        [row.collectionId]: { giniCategoryId: value, giniSubcategoryId: "" },
                      }))
                    }
                  />
                  <SearchSelect
                    label={t.giniSubcategory}
                    value={draft.giniSubcategoryId}
                    options={subcategoryOptions}
                    disabled={busy || locked || !draft.giniCategoryId}
                    placeholder={t.giniSelectSubcategory}
                    searchPlaceholder={t.giniSearchSubcategories}
                    onChange={(value) =>
                      setDrafts((current) => ({
                        ...current,
                        [row.collectionId]: { ...draftFor(row), giniSubcategoryId: value },
                      }))
                    }
                  />
                </div>
              </div>
              {row.mixedHierarchy && !locked ? (
                <label className="mt-4 flex items-start gap-2 text-sm text-brown">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={Boolean(mixedReview[row.collectionId])}
                    onChange={(event) =>
                      setMixedReview((current) => ({ ...current, [row.collectionId]: event.target.checked }))
                    }
                  />
                  <span>{t.giniMixedHierarchyAcknowledge}</span>
                </label>
              ) : null}
              <div className="mt-5 flex flex-wrap gap-2">
                <button type="button" className={BUTTON} disabled={busy || locked} onClick={() => onSave(row)}>
                  {t.giniSaveMapping}
                </button>
                {row.mappingStatus === "mapped" || row.mappingStatus === "stale" ? (
                  <button
                    type="button"
                    className={GHOST}
                    disabled={busy}
                    onClick={() => setEditing((current) => ({ ...current, [row.collectionId]: true }))}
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
            {t.previous || "Previous"}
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
            {t.next || "Next"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
