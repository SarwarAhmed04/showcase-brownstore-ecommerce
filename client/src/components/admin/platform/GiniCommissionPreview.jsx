import { useEffect, useState } from "react";
import { api } from "../../../api";

const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";

function money(value) {
  if (value == null || value === "") return "—";
  return Number(value).toLocaleString("en-IQ");
}

function ruleLabel(t, pricing) {
  if (pricing?.priceReview) return t.giniPriceReviewRequired;
  if (!pricing?.winningRule) return t.giniNoCommissionRule;
  return `${pricing.winningRule.scope} · ${pricing.commissionPercentage}%`;
}

export default function GiniCommissionPreview({ t }) {
  const [rows, setRows] = useState([]);
  const [pagination, setPagination] = useState({ page: 1, limit: 12, total: 0, pages: 0 });
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState("");

  useEffect(() => {
    let ignore = false;
    setLoading(true);
    setError("");
    api
      .giniCommissionPreview({ page, limit: 12, q })
      .then((data) => {
        if (ignore) return;
        setRows(data.products || []);
        setPagination(data.pagination || { page, limit: 12, total: 0, pages: 0 });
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
  }, [page, q]);

  return (
    <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
      <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniPricePreview}</p>
      <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniPricePreviewHint}</p>
      <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniNoRuleBehavior}</p>
      <p className="mt-2 max-w-3xl text-sm text-brown/55">{t.giniMerchantFeeUnverified}</p>
      <div className="mt-4">
        <input
          className={CONTROL}
          value={q}
          placeholder={t.giniVendorSearch}
          onChange={(event) => {
            setPage(1);
            setQ(event.target.value);
          }}
        />
      </div>
      {error ? <p className="mt-3 text-sm text-red-700">{error}</p> : null}
      {loading ? <p className="mt-3 text-sm font-semibold text-brown/50">{t.loading}</p> : null}
      <div className="mt-4 grid gap-3">
        {rows.map((row) => {
          const pricing = row.pricing || {};
          const open = openId === row.productId;
          return (
            <article key={row.productId} className="rounded-2xl bg-cream p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="font-display text-lg">{row.name || row.sku}</h3>
                  <p className="text-sm text-brown/55">
                    {row.sku} · {row.vendorName || "—"}
                  </p>
                </div>
                <span className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-brown">
                  {pricing.priceReview ? t.giniPriceReviewRequired : row.readiness?.locallyReady ? t.giniVariantReady : t.giniOtherInvalid}
                </span>
              </div>
              <dl className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniBasePrice}</dt>
                  <dd className="mt-1 text-sm font-semibold">{money(pricing.storePrice)}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniDiscountInfo}</dt>
                  <dd className="mt-1 text-sm font-semibold">
                    {pricing.hasDiscount ? money(pricing.discountPrice) : t.giniNoDiscount}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniBrownstorePricingRule}</dt>
                  <dd className="mt-1 text-sm font-semibold">{ruleLabel(t, pricing)}</dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-brown/50">{t.giniFinalPrice}</dt>
                  <dd className="mt-1 text-sm font-semibold">{money(pricing.finalPrice)}</dd>
                </div>
              </dl>
              <p className="mt-3 text-xs text-brown/55">{pricing.selectionNote}</p>
              <p className="mt-1 text-xs text-brown/55">
                {t.giniRemoteVariantStatus}: {row.readiness?.remoteVariantStatus === "checked" ? t.giniRemoteChecked : t.giniRemoteUnverified}
              </p>
              {row.readiness?.blockers?.length ? (
                <p className="mt-1 text-xs text-amber-800">
                  {t.giniReadinessBlockers}: {row.readiness.blockers.join(", ")}
                </p>
              ) : null}
              <button type="button" className={`${GHOST} mt-3`} onClick={() => setOpenId(open ? "" : row.productId)}>
                {open ? t.giniClosePreview : t.giniOpenVariantPreview}
              </button>
              {open ? (
                <dl className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                  <div>
                    <dt className="text-xs font-semibold text-brown/50">{t.giniCommissionScope}</dt>
                    <dd className="mt-1 text-sm font-semibold">{pricing.commissionScope || t.giniNoCommissionRule}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold text-brown/50">{t.giniBrownstorePricingPercent}</dt>
                    <dd className="mt-1 text-sm font-semibold">{pricing.commissionPercentage}%</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold text-brown/50">{t.giniCommissionAmount}</dt>
                    <dd className="mt-1 text-sm font-semibold">{money(pricing.commissionAmount)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold text-brown/50">{t.giniPriceBeforeRounding}</dt>
                    <dd className="mt-1 text-sm font-semibold">{money(pricing.rawPrice)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold text-brown/50">{t.giniFinalPrice}</dt>
                    <dd className="mt-1 text-sm font-semibold">{money(pricing.finalPrice)}</dd>
                  </div>
                </dl>
              ) : null}
              {open
                ? (row.variantPricing || []).map((variant) => (
                    <p key={`${variant.variantId}:${variant.sizeId}`} className="mt-2 text-xs text-brown/60">
                      {variant.variantId}
                      {variant.sizeId ? ` · ${variant.sizeId}` : ""} · {t.giniSourcePriceStock}: {money(variant.sourcePrice)} ·{" "}
                      {t.giniBrownstorePricingPercent}: {variant.commissionPercentage}% · {t.giniFinalPrice}: {money(variant.finalPrice)}
                      {variant.priceReview ? ` · ${t.giniPriceReviewRequired}` : ""}
                    </p>
                  ))
                : null}
            </article>
          );
        })}
      </div>
      {pagination.pages > 1 ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <button type="button" className={GHOST} disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>
            {t.platformPrevious}
          </button>
          <p className="text-sm font-semibold text-brown/55">
            {page} / {pagination.pages}
          </p>
          <button
            type="button"
            className={GHOST}
            disabled={page >= pagination.pages}
            onClick={() => setPage((current) => current + 1)}
          >
            {t.platformNext}
          </button>
        </div>
      ) : null}
    </section>
  );
}
