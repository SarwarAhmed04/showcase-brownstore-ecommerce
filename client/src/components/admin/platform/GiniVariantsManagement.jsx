import { useEffect, useMemo, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";
import {
  colorGroupCount,
  displayOptionLabel,
  displayOptionList,
  sellableVariantCount,
} from "../../../lib/giniVariantsDisplay";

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

function statusLabel(t, status) {
  if (status === "ready") return t.giniVariantReady;
  if (status === "needs_color") return t.giniNeedsColorMapping;
  if (status === "needs_size") return t.giniNeedsSizeMapping;
  if (status === "missing_image") return t.giniMissingImage;
  if (status === "missing_sku") return t.giniMissingSku;
  if (status === "missing_stock") return t.giniMissingStock;
  if (status === "sku_conflict") return t.giniSkuConflict;
  return t.giniOtherInvalid;
}

export default function GiniVariantsManagement({ t }) {
  const [summary, setSummary] = useState(null);
  const [sizes, setSizes] = useState([]);
  const [attributes, setAttributes] = useState({ sizeAttribute: null, sizeConfigurationRequired: true });
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 12, total: 0, pages: 0 });
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState(null);
  const [sizeDrafts, setSizeDrafts] = useState({});
  const [skuDrafts, setSkuDrafts] = useState({});

  async function load(nextPage = page) {
    const [listed, sizeList] = await Promise.all([
      api.giniVariantProducts({ page: nextPage, limit: 12, q, status, genuineOnly: 1 }),
      api.giniVariantSizes(),
    ]);
    setSummary(listed.summary || null);
    setRows(listed.products || []);
    setPagination(listed.pagination || { page: nextPage, limit: 12, total: 0, pages: 0 });
    setSizes(sizeList.sizes || []);
    setAttributes(sizeList.attributes || { sizeAttribute: null, sizeConfigurationRequired: true });
    const nextDrafts = {};
    for (const row of sizeList.sizes || []) {
      nextDrafts[row.sizeKey] = row.mapping?.status === "cleared" ? "" : row.mapping?.giniSizeValue || "";
    }
    setSizeDrafts(nextDrafts);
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
      [t.giniGenuineVariantProducts, summary?.genuineVariantProducts ?? 0],
      [t.giniColorOnlyProducts, summary?.colorOnlyProducts ?? 0],
      [t.giniSizeOnlyProducts, summary?.sizeOnlyProducts ?? 0],
      [t.giniColorSizeProducts, summary?.colorSizeProducts ?? 0],
      [t.giniAmbiguousProducts, summary?.ambiguousProducts ?? 0],
      [t.giniVariantReady, summary?.ready ?? 0],
      [t.giniNeedsColorMapping, summary?.needsColor ?? 0],
      [t.giniNeedsSizeMapping, summary?.needsSize ?? 0],
      [t.giniMissingImage, summary?.missingImage ?? 0],
      [t.giniSkuConflict, summary?.skuConflict ?? 0],
    ],
    [summary, t]
  );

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

  async function onSaveSize(size) {
    const value = sizeDrafts[size.sizeKey] || "";
    if (!value) {
      setError(t.giniSelectGiniSize);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.saveGiniSizeMapping(size.sizeKey, { giniSizeValue: value, revision: size.mapping?.revision });
      await load(page);
      setNotice(t.giniMappingSaved);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onClearSize(size) {
    if (!window.confirm(t.giniClearSizeMappingConfirm)) return;
    setBusy(true);
    setError("");
    try {
      await api.clearGiniSizeMapping(size.sizeKey);
      await load(page);
      setNotice(t.giniMappingCleared);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function openPreview(productId) {
    setBusy(true);
    setError("");
    try {
      const data = await api.giniVariantPreview(productId);
      setPreview(data);
      const next = {};
      for (const row of data.plan?.rows || []) {
        next[`${row.variantId}:${row.sizeId}`] = row.approvedSku || row.candidateSku || "";
      }
      setSkuDrafts(next);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onApproveSku(row) {
    setBusy(true);
    setError("");
    try {
      await api.approveGiniVariantSku(preview.plan.productId, {
        variantId: row.variantId,
        sizeId: row.sizeId,
        sku: skuDrafts[`${row.variantId}:${row.sizeId}`],
      });
      await openPreview(preview.plan.productId);
      await load(page);
      setNotice(t.giniSkuApproved);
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
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniVariantsManagement}</p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniVariantsManagementHint}</p>
            {attributes.sizeConfigurationRequired ? (
              <p className="mt-2 text-sm text-amber-800">{t.giniSizeAttributeRequired}</p>
            ) : (
              <p className="mt-2 text-sm text-brown/55">
                {t.giniSizeAttribute}: {attributes.sizeAttribute?.name} · {attributes.sizeAttribute?.id}
              </p>
            )}
          </div>
          <button type="button" className={BUTTON} disabled={busy} onClick={onRefresh}>
            {t.giniRefreshAttributes}
          </button>
        </div>
        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {notice ? <p className="mt-4 text-sm text-emerald-800">{notice}</p> : null}
      </section>

      <section className="space-y-3">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniProductSummaryCounters}</p>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {cards.map(([label, value]) => (
            <div key={label} className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-brown/5">
              <p className="text-xs font-semibold text-brown/50">{label}</p>
              <p className="mt-2 font-display text-2xl">{value}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniSizeMapping}</p>
        <p className="mt-2 text-sm text-brown/55">{t.giniSizeMappingHint}</p>
        {attributes.sizeConfigurationRequired ? (
          <p className="mt-2 text-sm text-amber-800">{t.giniSizeAttributeManualSetup}</p>
        ) : null}
        <div className="mt-4 grid gap-3">
          {sizes.map((size) => (
            <div key={size.sizeKey} className="grid gap-3 rounded-2xl bg-cream p-4 md:grid-cols-[1fr_1fr_auto]">
              <div>
                <p className="text-sm font-semibold">{displayOptionLabel(size.sourceSize)}</p>
                <p className="text-xs text-brown/50">
                  {t.giniProductCount}: {size.productCount}
                  {size.mappingStatus ? ` · ${size.mappingStatus}` : ""}
                </p>
                <p className="text-xs text-brown/50">
                  {[size.labels?.en, size.labels?.ku, size.labels?.ar].filter(Boolean).join(" · ") || size.sourceSize}
                </p>
              </div>
              <select
                className={CONTROL}
                value={sizeDrafts[size.sizeKey] || ""}
                disabled={busy || attributes.sizeConfigurationRequired}
                onChange={(event) => setSizeDrafts((current) => ({ ...current, [size.sizeKey]: event.target.value }))}
              >
                <option value="">{t.giniSelectGiniSize}</option>
                {(attributes.sizeAttribute?.values || []).map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy || attributes.sizeConfigurationRequired}
                  onClick={() => onSaveSize(size)}
                >
                  {t.giniSaveMapping}
                </button>
                {size.mapping && size.mapping.status !== "cleared" ? (
                  <button type="button" className={GHOST} disabled={busy} onClick={() => onClearSize(size)}>
                    {t.giniClearMapping}
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="grid gap-3 md:grid-cols-2">
          <input
            className={CONTROL}
            value={q}
            placeholder={t.giniVendorSearch}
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
            <option value="">{t.giniFilterVariantsAll}</option>
            <option value="ready">{t.giniVariantReady}</option>
            <option value="needs_color">{t.giniNeedsColorMapping}</option>
            <option value="needs_size">{t.giniNeedsSizeMapping}</option>
            <option value="missing_image">{t.giniMissingImage}</option>
            <option value="missing_sku">{t.giniMissingSku}</option>
            <option value="missing_stock">{t.giniMissingStock}</option>
            <option value="sku_conflict">{t.giniSkuConflict}</option>
            <option value="other_invalid">{t.giniOtherInvalid}</option>
          </select>
        </div>
      </section>

      {loading ? <p className="text-sm font-semibold text-brown/50">{t.loading}</p> : null}
      {!loading && !rows.length ? <p className="text-sm text-brown/55">{t.giniNoVariantProducts}</p> : null}

      <section className="grid gap-4">
        {rows.map((row) => (
          <article key={row.productId} className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                {row.image ? <img src={productImg(row.image)} alt="" className="h-16 w-16 rounded-2xl object-cover" /> : null}
                <div>
                  <h3 className="font-display text-xl">{row.name || row.parentSku}</h3>
                  <p className="text-sm text-brown/55">
                    {row.parentSku} · {row.vendorName || "—"}
                  </p>
                </div>
              </div>
              <span className="rounded-full bg-brown/5 px-3 py-1 text-xs font-semibold text-brown">
                {statusLabel(t, row.validationStatus)}
              </span>
            </div>
            <p className="mt-4 text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniSellableVariantCounters}</p>
            <dl className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <div>
                <dt className="text-xs font-semibold text-brown/50">{t.giniSellableVariants}</dt>
                <dd className="mt-1 text-sm font-semibold">{sellableVariantCount(row)}</dd>
              </div>
              {colorGroupCount(row) != null ? (
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniColorGroups}</dt>
                  <dd className="mt-1 text-sm font-semibold">{colorGroupCount(row)}</dd>
                </div>
              ) : null}
              <div>
                <dt className="text-xs font-semibold text-brown/50">{t.giniColors}</dt>
                <dd className="mt-1 text-sm font-semibold">{displayOptionList(row.colors)}</dd>
              </div>
              <div>
                <dt className="text-xs font-semibold text-brown/50">{t.giniSizes}</dt>
                <dd className="mt-1 text-sm font-semibold">{displayOptionList(row.sizes)}</dd>
              </div>
              <div>
                <dt className="text-xs font-semibold text-brown/50">{t.giniTotalStock}</dt>
                <dd className="mt-1 text-sm font-semibold">{row.stock}</dd>
              </div>
              <div>
                <dt className="text-xs font-semibold text-brown/50">{t.giniSourcePriceStock}</dt>
                <dd className="mt-1 text-sm font-semibold">
                  {row.price} · {row.stock}
                </dd>
              </div>
            </dl>
            <div className="mt-4 flex flex-wrap gap-2">
              {(row.images || []).map((image) => (
                <img key={image} src={productImg(image)} alt="" className="h-12 w-12 rounded-xl object-cover" />
              ))}
            </div>
            <p className="mt-3 text-xs text-brown/55">
              {t.giniVariantSkuPreview}: {(row.skus || []).join(", ") || "—"}
            </p>
            <p className="mt-1 text-xs text-brown/55">
              {t.giniRemoteVariantStatus}: {row.remoteVariantStatus === "checked" ? t.giniRemoteChecked : t.giniRemoteUnverified}
            </p>
            {row.pricing ? (
              <p className="mt-1 text-xs text-brown/55">
                {t.giniBrownstorePricingRule}: {row.pricing.priceReview ? t.giniPriceReviewRequired : row.pricing.winningRule ? `${row.pricing.commissionScope} · ${row.pricing.commissionPercentage}%` : t.giniNoCommissionRule}
                {" · "}
                {t.giniMerchantFeeUnverified}
                {" · "}
                {t.giniFinalPrice}: {row.pricing.finalPrice == null ? "—" : row.pricing.finalPrice}
              </p>
            ) : null}
            {row.vendorBlocked ? <p className="mt-1 text-xs text-amber-800">{t.giniVendorBlocked}</p> : null}
            {row.collectionBlocked ? <p className="mt-1 text-xs text-amber-800">{t.giniCollectionBlocked}</p> : null}
            <button type="button" className={`${GHOST} mt-4`} disabled={busy} onClick={() => openPreview(row.productId)}>
              {t.giniOpenVariantPreview}
            </button>
          </article>
        ))}
      </section>

      {preview ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniVariantPreview}</p>
            <button type="button" className={GHOST} onClick={() => setPreview(null)}>
              {t.giniClosePreview}
            </button>
          </div>
          <p className="mt-2 text-sm text-brown/55">
            {preview.plan?.name} · {preview.plan?.parentSku}
          </p>
          <p className="mt-2 text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniSellableVariantCounters}</p>
          <p className="mt-1 text-sm text-brown/70">
            {t.giniSellableVariants}: {sellableVariantCount(preview.plan)}
            {colorGroupCount(preview.plan) != null ? ` · ${t.giniColorGroups}: ${colorGroupCount(preview.plan)}` : ""}
            {` · ${t.giniTotalStock}: ${(preview.plan?.rows || []).reduce((sum, row) => sum + (Number(row.stock) || 0), 0)}`}
          </p>
          <p className="mt-1 text-xs text-brown/55">
            {t.giniRemoteVariantStatus}: {preview.remoteVariantStatus === "checked" ? t.giniRemoteChecked : t.giniRemoteUnverified}
          </p>
          {preview.pricing ? (
            <p className="mt-1 text-xs text-brown/55">
              {preview.pricing.selectionNote} · {t.giniFinalPrice}: {preview.pricing.finalPrice == null ? "—" : preview.pricing.finalPrice}
            </p>
          ) : null}
          <div className="mt-4 grid gap-3">
            {(preview.plan?.rows || []).map((row) => (
              <div key={`${row.variantId}:${row.sizeId}`} className="rounded-2xl bg-cream p-4">
                <div className="flex flex-wrap items-center gap-3">
                  {row.image ? <img src={productImg(row.image)} alt="" className="h-12 w-12 rounded-xl object-cover" /> : null}
                  <div>
                    <p className="text-sm font-semibold">
                      {(row.colorLabels?.en || row.colorKey || "—") + (row.sizeLabel ? ` · ${displayOptionLabel(row.sizeLabel)}` : "")}
                    </p>
                    <p className="text-xs text-brown/55">
                      {t.giniSourcePriceStock}: {row.price} · {row.stock == null ? "—" : row.stock}
                    </p>
                    {(() => {
                      const priced = (preview.variantPricing?.rows || []).find(
                        (item) => item.variantId === row.variantId && item.sizeId === row.sizeId
                      );
                      if (!priced) return null;
                      return (
                        <p className="text-xs text-brown/55">
                          {t.giniBasePrice}: {priced.sourcePrice == null ? "—" : priced.sourcePrice} · {t.giniBrownstorePricingPercent}:{" "}
                          {priced.commissionPercentage}% · {t.giniFinalPrice}: {priced.finalPrice == null ? "—" : priced.finalPrice}
                          {priced.priceReview ? ` · ${t.giniPriceReviewRequired}` : ""}
                        </p>
                      );
                    })()}
                  </div>
                </div>
                <div className="mt-3 grid gap-3 md:grid-cols-[1fr_auto]">
                  <input
                    className={CONTROL}
                    value={skuDrafts[`${row.variantId}:${row.sizeId}`] || ""}
                    onChange={(event) =>
                      setSkuDrafts((current) => ({ ...current, [`${row.variantId}:${row.sizeId}`]: event.target.value }))
                    }
                  />
                  <button type="button" className={BUTTON} disabled={busy} onClick={() => onApproveSku(row)}>
                    {t.giniApproveLocalSku}
                  </button>
                </div>
              </div>
            ))}
          </div>
          <pre className="mt-4 overflow-auto rounded-2xl bg-cream p-4 text-xs text-brown/70">
            {JSON.stringify(preview.payloadPreview, null, 2)}
          </pre>
        </section>
      ) : null}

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
