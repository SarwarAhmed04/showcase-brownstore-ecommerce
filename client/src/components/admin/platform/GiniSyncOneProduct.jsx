import { useEffect, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";
import {
  attemptHistoryStatus,
  confirmationSummary,
  displayValue,
  moneyValue,
  resolveSyncOneOperation,
  syncOneResultTitle,
  syncOneVariantCount,
} from "../../../lib/giniSyncOneResult";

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

function money(value) {
  return moneyValue(value);
}

function display(value) {
  return displayValue(value);
}

function formatRetryTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function giniActionError(err, t) {
  if (err?.code === "rate_limited" || err?.status === 429) {
    const when = formatRetryTime(err.retryAt) || err.retryAfter || "";
    return `${t.giniRateLimited}${when ? ` ${t.giniRetryAt}: ${when}` : ""}`;
  }
  if (err?.code === "lookup_failed") return t.giniLookupFailedFreshPreview;
  return err?.message || t.giniSyncOneSafeError;
}

export default function GiniSyncOneProduct({ t }) {
  const [q, setQ] = useState("");
  const [vendor, setVendor] = useState("");
  const [results, setResults] = useState([]);
  const [selected, setSelected] = useState(null);
  const [validation, setValidation] = useState(null);
  const [remote, setRemote] = useState(null);
  const [preview, setPreview] = useState(null);
  const [attempts, setAttempts] = useState([]);
  const [ackNoRule, setAckNoRule] = useState(false);
  const [ackNoCreate, setAckNoCreate] = useState(false);
  const [ackVisibility, setAckVisibility] = useState(false);
  const [ackCreateOne, setAckCreateOne] = useState(false);
  const [ackPayload, setAckPayload] = useState(false);
  const [ackHidden, setAckHidden] = useState(false);
  const [ackNoExisting, setAckNoExisting] = useState(false);
  const [ackBrand, setAckBrand] = useState(false);
  const [ackSecurity, setAckSecurity] = useState(false);
  const [ackCreateParent, setAckCreateParent] = useState(false);
  const [ackReviewedVariants, setAckReviewedVariants] = useState(false);
  const [ackVariantPayload, setAckVariantPayload] = useState(false);
  const [ackResumeParent, setAckResumeParent] = useState(false);
  const [ackPreserveVariants, setAckPreserveVariants] = useState(false);
  const [securityStock, setSecurityStock] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const [adoption, setAdoption] = useState(null);
  const [adoptionResult, setAdoptionResult] = useState(null);
  const [ackAdoptNoRemote, setAckAdoptNoRemote] = useState(false);
  const [ackAdoptLocalOnly, setAckAdoptLocalOnly] = useState(false);

  async function loadAttempts() {
    try {
      const data = await api.giniSyncOneAttempts();
      setAttempts(data.attempts || []);
    } catch {
      setAttempts([]);
    }
  }

  useEffect(() => {
    loadAttempts();
  }, []);

  async function search(event) {
    event?.preventDefault();
    setBusy(true);
    setError("");
    try {
      const data = await api.giniSyncOneProducts({ q, vendor, limit: 12 });
      setResults(data.products || []);
    } catch (err) {
      setError(err.message || t.giniSyncOneSafeError);
    } finally {
      setBusy(false);
    }
  }

  function resetConfirmations() {
    setAckNoRule(false);
    setAckNoCreate(false);
    setAckVisibility(false);
    setAckCreateOne(false);
    setAckPayload(false);
    setAckHidden(false);
    setAckNoExisting(false);
    setAckBrand(false);
    setAckSecurity(false);
    setAckCreateParent(false);
    setAckReviewedVariants(false);
    setAckVariantPayload(false);
    setAckResumeParent(false);
    setAckPreserveVariants(false);
  }

  function blockUntilFreshPreview() {
    setPreview(null);
    setResult(null);
    resetConfirmations();
  }

  function selectProduct(product) {
    setSelected(product);
    setValidation(null);
    setRemote(null);
    setPreview(null);
    setResult(null);
    setAdoption(null);
    setAdoptionResult(null);
    setAckAdoptNoRemote(false);
    setAckAdoptLocalOnly(false);
    resetConfirmations();
    setError("");
  }

  async function run(action) {
    if (!selected?.productId) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(giniActionError(err, t));
      if (err?.code === "lookup_failed" || err?.code === "rate_limited" || err?.status === 429) {
        blockUntilFreshPreview();
      }
    } finally {
      setBusy(false);
    }
  }

  const variantCreateMode = preview?.operation === "create_variants";
  const variantUpdateMode = preview?.operation === "update_variants";
  const createMode =
    !variantCreateMode &&
    !variantUpdateMode &&
    (preview?.operation === "create_new" || remote?.remoteIdentity?.operatingMode === "create_new");
  const updateMode =
    !variantUpdateMode &&
    (preview?.operation === "update_existing" || remote?.remoteIdentity?.operatingMode === "update_existing");
  const previewConsumed =
    Boolean(preview?.consumed) ||
    Boolean(result) ||
    (preview?.status && preview.status !== "ready_for_confirmation");
  const resumeAvailable = ["parent_verified", "partial_failure", "reconciliation_required"].includes(result?.status);
  const confirmEnabled = variantUpdateMode
    ? Boolean(preview?.previewId) &&
      preview?.status === "ready_for_confirmation" &&
      !preview?.blocked &&
      !preview?.upToDate &&
      !previewConsumed &&
      ackNoCreate &&
      ackVisibility &&
      ackPreserveVariants &&
      (!preview?.requiresNoRuleAcknowledgment || ackNoRule) &&
      !busy
    : variantCreateMode
    ? Boolean(preview?.previewId) &&
      preview?.status === "ready_for_confirmation" &&
      !preview?.blocked &&
      !previewConsumed &&
      ackCreateParent &&
      ackReviewedVariants &&
      ackVariantPayload &&
      ackHidden &&
      ackNoExisting &&
      ackSecurity &&
      (!preview?.requiresNoRuleAcknowledgment || ackNoRule) &&
      (!preview?.requiresBrandReview || ackBrand) &&
      !busy
    : createMode
    ? Boolean(preview?.previewId) &&
      preview?.status === "ready_for_confirmation" &&
      !preview?.blocked &&
      !previewConsumed &&
      ackCreateOne &&
      ackPayload &&
      ackHidden &&
      ackNoExisting &&
      ackSecurity &&
      (!preview?.requiresNoRuleAcknowledgment || ackNoRule) &&
      (!preview?.requiresBrandReview || ackBrand) &&
      !busy
    : Boolean(preview?.previewId) &&
      preview?.status === "ready_for_confirmation" &&
      !preview?.blocked &&
      !previewConsumed &&
      ackNoCreate &&
      ackVisibility &&
      (!preview?.requiresNoRuleAcknowledgment || ackNoRule) &&
      !busy;
  const completedRemoteId = result?.remoteProductId || result?.attempt?.remoteProductId || preview?.remoteProductId || "";
  const completedOperation = resolveSyncOneOperation(result, preview);
  const completedVariantCount = syncOneVariantCount(result, preview);
  const completedVerification = result?.verificationStatus || result?.attempt?.verificationResult || result?.status || "";

  return (
    <div className="space-y-5">
      <section className="rounded-3xl bg-white p-5 shadow-card">
        <h2 className="text-lg font-extrabold text-brown">{t.giniSyncOneProduct}</h2>
        <p className="mt-2 text-sm text-brown/60">{t.giniSyncOneHint}</p>
        <form className="mt-4 grid gap-3 md:grid-cols-[1fr_220px_auto]" onSubmit={search}>
          <input
            className={CONTROL}
            value={q}
            onChange={(event) => setQ(event.target.value)}
            placeholder={t.giniSyncOneSearch}
          />
          <input
            className={CONTROL}
            value={vendor}
            onChange={(event) => setVendor(event.target.value)}
            placeholder={t.giniSyncOneVendor}
          />
          <button className={BUTTON} type="submit" disabled={busy}>
            {t.search || "Search"}
          </button>
        </form>
        <div className="mt-4 grid gap-3">
          {results.map((product) => (
            <article key={product.productId} className="flex flex-wrap items-center gap-3 rounded-2xl bg-cream p-3">
              {product.image ? (
                <img src={productImg(product.image)} alt="" className="h-14 w-14 rounded-xl object-cover" />
              ) : (
                <div className="h-14 w-14 rounded-xl bg-white" />
              )}
              <div className="min-w-0 flex-1">
                <p className="font-bold text-brown">{product.name}</p>
                <p className="text-xs text-brown/60">
                  {product.sku} · {product.vendorName || "—"} · {money(product.stock)} ·{" "}
                  {product.available ? t.available || "Available" : t.unavailable || "Unavailable"}
                </p>
                {product.sharedOutboundSku ? <p className="text-xs font-semibold text-brown">{t.giniSyncOneSharedSku}</p> : null}
              </div>
              <button className={GHOST} type="button" onClick={() => selectProduct(product)}>
                {t.giniSyncOneSelect}
              </button>
            </article>
          ))}
        </div>
      </section>

      {selected ? (
        <section className="rounded-3xl bg-white p-5 shadow-card">
          <h3 className="font-extrabold text-brown">{t.giniSyncOneSelected}</h3>
          <p className="mt-2 text-sm text-brown/70">
            {selected.name} · {selected.sku} · {selected.productId}
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              className={GHOST}
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  setValidation(await api.validateGiniSyncOne(selected.productId));
                })
              }
            >
              {t.giniSyncOneValidate}
            </button>
            <button
              className={GHOST}
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const data = await api.verifyGiniSyncOneRemote(selected.productId);
                  setRemote(data);
                  if (data.remoteIdentity?.lookupFailed) {
                    blockUntilFreshPreview();
                    const when = formatRetryTime(data.remoteIdentity.retryAt) || data.remoteIdentity.retryAfter || "";
                    setError(
                      data.remoteIdentity.reason === "rate_limited"
                        ? `${t.giniRateLimited}${when ? ` ${t.giniRetryAt}: ${when}` : ""}`
                        : t.giniLookupFailedFreshPreview
                    );
                  }
                })
              }
            >
              {t.giniSyncOneVerifyRemote}
            </button>
            <button
              className={BUTTON}
              type="button"
              disabled={busy || remote?.remoteIdentity?.operatingMode === "blocked" || remote?.remoteIdentity?.lookupFailed}
              onClick={() =>
                run(async () => {
                  const mode = remote?.remoteIdentity?.operatingMode || "blocked";
                  const data = await api.previewGiniSyncOne(selected.productId, {
                    mode,
                    securityStock: mode === "create_new" ? Number(securityStock) : undefined,
                  });
                  setPreview(data);
                  setValidation(data);
                  setRemote(data);
                  setResult(null);
                  setAckNoRule(false);
                  setAckNoCreate(false);
                  setAckVisibility(false);
                  setAckCreateOne(false);
                  setAckPayload(false);
                  setAckHidden(false);
                  setAckNoExisting(false);
                  setAckBrand(false);
                  setAckSecurity(false);
                  await loadAttempts();
                })
              }
            >
              {createMode ? t.giniSyncOneCreatePreview : t.giniSyncOnePreview}
            </button>
            <button
              className={BUTTON}
              type="button"
              disabled={busy || remote?.remoteIdentity?.operatingMode === "blocked" || remote?.remoteIdentity?.lookupFailed}
              onClick={() =>
                run(async () => {
                  const data = await api.previewGiniSyncOne(selected.productId, {
                    mode: "create_variants",
                    securityStock: Number(securityStock),
                  });
                  setPreview(data);
                  setValidation(data);
                  setRemote(data);
                  setResult(null);
                  setAckNoRule(false);
                  setAckCreateParent(false);
                  setAckReviewedVariants(false);
                  setAckVariantPayload(false);
                  setAckHidden(false);
                  setAckNoExisting(false);
                  setAckBrand(false);
                  setAckSecurity(false);
                  await loadAttempts();
                })
              }
            >
              {t.giniSyncOneCreateVariantsPreview}
            </button>
            <button
              className={BUTTON}
              type="button"
              disabled={
                busy ||
                remote?.remoteIdentity?.operatingMode !== "update_variants" ||
                remote?.remoteIdentity?.lookupFailed
              }
              onClick={() =>
                run(async () => {
                  const data = await api.previewGiniSyncOne(selected.productId, {
                    mode: "update_variants",
                  });
                  setPreview(data);
                  setValidation(data);
                  setRemote(data);
                  setResult(null);
                  setAckNoRule(false);
                  setAckNoCreate(false);
                  setAckVisibility(false);
                  setAckPreserveVariants(false);
                  await loadAttempts();
                })
              }
            >
              {t.giniSyncOneUpdateVariantsPreview}
            </button>
            {createMode || variantCreateMode || remote?.remoteIdentity?.operatingMode === "create_new" ? (
              <input
                className={`${CONTROL} max-w-40`}
                type="number"
                min="0"
                value={securityStock}
                onChange={(event) => setSecurityStock(event.target.value)}
                aria-label={t.giniSyncOneSecurityStock}
              />
            ) : null}
          </div>
          <div className="mt-5 rounded-2xl bg-cream p-4">
            <h4 className="font-extrabold text-brown">{t.giniBaselineAdopt}</h4>
            <p className="mt-2 text-sm text-brown/70">{t.giniBaselineAdoptHint}</p>
            <ul className="mt-2 list-disc space-y-1 ps-5 text-sm text-brown/70">
              <li>{t.giniBaselineAdoptNoRemoteWrite}</li>
              <li>{t.giniBaselineAdoptMatchSnapshot}</li>
              <li>{t.giniBaselineAdoptMismatchIdentity}</li>
            </ul>
            <button
              className={`${BUTTON} mt-4`}
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const data = await api.previewGiniBaselineAdoption(selected.productId);
                  setAdoption(data);
                  setAdoptionResult(null);
                  setAckAdoptNoRemote(false);
                  setAckAdoptLocalOnly(false);
                  if (data.remoteIdentity?.lookupFailed) {
                    setError(
                      data.remoteIdentity.reason === "rate_limited" ? t.giniRateLimited : t.giniLookupFailedFreshPreview
                    );
                  }
                })
              }
            >
              {t.giniBaselineAdopt}
            </button>
            {adoption ? (
              <div className="mt-4 space-y-3 text-sm text-brown">
                <h5 className="font-bold">{t.giniBaselineAdoptPreview}</h5>
                <dl className="grid gap-2 md:grid-cols-2">
                  <div>
                    <dt className="text-brown/60">BrownStore</dt>
                    <dd dir="ltr">
                      {adoption.brownstoreProductId} · {adoption.sku}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-brown/60">Gini</dt>
                    <dd dir="ltr">
                      {adoption.giniProductId || "—"} · {adoption.remoteSku || "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-brown/60">{t.giniBaselineAdoptLocalPrice}</dt>
                    <dd>{money(adoption.localApprovedPrice)}</dd>
                  </div>
                  <div>
                    <dt className="text-brown/60">{t.giniBaselineAdoptLocalStock}</dt>
                    <dd>{display(adoption.localApprovedStock)}</dd>
                  </div>
                  <div>
                    <dt className="text-brown/60">{t.giniBaselineAdoptRemotePrice}</dt>
                    <dd>{money(adoption.remotePrice)}</dd>
                  </div>
                  <div>
                    <dt className="text-brown/60">{t.giniBaselineAdoptRemoteStock}</dt>
                    <dd>{display(adoption.remoteStock)}</dd>
                  </div>
                  <div>
                    <dt className="text-brown/60">{t.giniBaselineAdoptRemoteVisibility}</dt>
                    <dd>{display(adoption.remoteVisibility)}</dd>
                  </div>
                  <div>
                    <dt className="text-brown/60">{t.giniBaselineAdoptVerifiedAt}</dt>
                    <dd>{adoption.verifiedAt ? new Date(adoption.verifiedAt).toLocaleString() : "—"}</dd>
                  </div>
                </dl>
                <p className="font-semibold">
                  {t.giniBaselineAdoptProposedResult}:{" "}
                  {adoption.result === "identity_and_snapshot"
                    ? t.giniBaselineAdoptIdentityAndSnapshot
                    : adoption.result === "identity_only"
                      ? t.giniBaselineAdoptIdentityOnly
                      : t.giniBaselineAdoptBlocked}
                </p>
                {adoption.blockers?.length ? (
                  <p className="text-sm font-semibold text-brown">{adoption.blockers.join(", ")}</p>
                ) : null}
                {adoption.status === "ready_for_confirmation" && !adoption.blocked ? (
                  <div className="space-y-2">
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={ackAdoptNoRemote}
                        onChange={(event) => setAckAdoptNoRemote(event.target.checked)}
                      />
                      <span>{t.giniBaselineAdoptAckNoRemote}</span>
                    </label>
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={ackAdoptLocalOnly}
                        onChange={(event) => setAckAdoptLocalOnly(event.target.checked)}
                      />
                      <span>{t.giniBaselineAdoptAckLocalOnly}</span>
                    </label>
                    <button
                      className={BUTTON}
                      type="button"
                      disabled={busy || !ackAdoptNoRemote || !ackAdoptLocalOnly}
                      onClick={() =>
                        run(async () => {
                          const data = await api.confirmGiniBaselineAdoption({
                            previewId: adoption.previewId,
                            confirm: true,
                            acknowledgeNoRemoteWrite: true,
                            acknowledgeLocalPersistenceOnly: true,
                          });
                          setAdoptionResult(data);
                          setAdoption(data);
                        })
                      }
                    >
                      {t.giniBaselineAdoptConfirm}
                    </button>
                  </div>
                ) : null}
                {adoptionResult ? (
                  <p className="font-semibold">
                    {adoptionResult.result === "identity_and_snapshot"
                      ? t.giniBaselineAdoptIdentityAndSnapshot
                      : t.giniBaselineAdoptIdentityOnly}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {validation?.checks ? (
        <section className="rounded-3xl bg-white p-5 shadow-card">
          <h3 className="font-extrabold text-brown">{t.giniSyncOneChecklist}</h3>
          <ul className="mt-3 space-y-2 text-sm">
            {validation.checks.map((check) => (
              <li key={check.id} className="flex justify-between gap-3 rounded-2xl bg-cream px-3 py-2">
                <span>{check.id}</span>
                <span className="font-semibold">{check.ok ? "OK" : check.reason}</span>
              </li>
            ))}
          </ul>
          {validation.pricing ? (
            <p className="mt-3 text-sm text-brown/70">
              {t.giniBrownstorePricingPercent}: {validation.pricing.noRuleApplies ? "0%" : validation.pricing.commissionPercentage != null ? `${validation.pricing.commissionPercentage}%` : "—"} ·{" "}
              {t.giniFinalPrice}: {money(validation.pricing.finalPrice)}
            </p>
          ) : null}
        </section>
      ) : null}

      {remote?.remoteIdentity ? (
        <section className="rounded-3xl bg-white p-5 shadow-card">
          <h3 className="font-extrabold text-brown">{t.giniSyncOneRemoteIdentity}</h3>
          <p className="mt-2 text-sm text-brown/70">
            {remote.remoteIdentity.status} · ID {display(remote.remoteIdentity.remoteProductId)} · SKU{" "}
            {display(remote.remoteIdentity.remoteSku)}
          </p>
          <p className="mt-1 text-sm text-brown/70">
            {preview?.operation === "create_variants"
              ? t.giniSyncOneCreateVariantsMode
              : preview?.operation === "update_variants" || remote.remoteIdentity.operatingMode === "update_variants"
                ? t.giniSyncOneUpdateVariantsMode
                : remote.remoteIdentity.operatingMode === "create_new"
                  ? t.giniSyncOneCreateMode
                  : remote.remoteIdentity.operatingMode === "update_existing"
                    ? t.giniSyncOneUpdateMode
                    : t.giniSyncOneBlockedMode}
          </p>
          <p className="mt-1 text-sm text-brown/70">
            {t.giniSyncOneOrderHistory}: {remote.remoteIdentity.orderHistory || "Unknown"}
          </p>
          {remote.remoteIdentity.reason ? (
            <p className="mt-1 text-sm text-brown/70">
              {t.giniSyncOneBlockReason}: {remote.remoteIdentity.reason}
              {Array.isArray(remote.resolution?.blockers) && remote.resolution.blockers.length
                ? ` (${remote.resolution.blockers.join(", ")})`
                : ""}
            </p>
          ) : null}
          {remote.remoteIdentity.lookupFailed ? (
            <p className="mt-1 text-sm text-amber-800">
              {remote.remoteIdentity.reason === "rate_limited" ? t.giniRateLimited : t.giniLookupFailedFreshPreview}
              {remote.remoteIdentity.retryAt || remote.remoteIdentity.retryAfter
                ? ` ${t.giniRetryAt}: ${formatRetryTime(remote.remoteIdentity.retryAt) || remote.remoteIdentity.retryAfter}`
                : ""}
            </p>
          ) : null}
        </section>
      ) : null}

      {preview ? (
        <section className="rounded-3xl bg-white p-5 shadow-card">
          <h3 className="font-extrabold text-brown">{t.giniSyncOneComparison}</h3>
          <div className="mt-3 overflow-x-auto">
            <table className="min-w-full text-left text-sm">
              <thead>
                <tr className="text-brown/55">
                  <th className="py-2 pr-4">{t.giniSyncOneField}</th>
                  <th className="py-2 pr-4">{t.giniSyncOneCurrent}</th>
                  <th className="py-2">{t.giniSyncOneProposed}</th>
                </tr>
              </thead>
              <tbody>
                {(preview.comparison || []).map((row) => (
                  <tr key={row.field} className={`border-t border-brown/10 ${row.changed ? "bg-amber-50" : ""}`}>
                    <td className="py-2 pr-4 font-semibold">{row.field}</td>
                    <td className="py-2 pr-4">{display(row.current)}</td>
                    <td className="py-2">
                      {display(row.proposed)}
                      {row.mapped ? ` · ${t.giniMappedDestination}: ${display(row.mapped)}` : ""}
                      {row.verification === "unavailable" ? ` · ${t.giniRemoteCategoryUnavailable}` : ""}
                      {row.changed ? ` · ${t.giniRemoteCategoryMismatch}` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.operation === "update_variants" ? (
            <div className="mt-4 grid gap-2 text-sm text-brown/80">
              <p>
                {display(preview.product?.name)} · {display(preview.product?.sku || preview.confirmation?.sku)} · ID{" "}
                {display(preview.confirmation?.remoteProductId)}
              </p>
              <p>
                {t.giniSellableVariants}: {display(preview.confirmation?.variantCount)} · {t.giniBrownstorePricingPercent}:{" "}
                {preview.pricing?.noRuleApplies ? "0%" : preview.pricing?.commissionPercentage != null ? `${preview.pricing.commissionPercentage}%` : "—"}
              </p>
              <p>
                {t.giniSyncOneParentPrice}: {money(preview.confirmation?.currentPrice)} → {money(preview.confirmation?.proposedPrice)} ·{" "}
                {t.giniSyncOneParentStock}: {display(preview.confirmation?.currentStock)} → {display(preview.confirmation?.proposedStock)}
              </p>
              <p>
                {t.giniVisibilityPolicy}: {preview.confirmation?.visibility === 1 || preview.confirmation?.visibility === "1" ? t.giniVisible : t.giniHidden}
              </p>
              {preview.upToDate ? <p className="font-semibold text-brown">{t.giniActionUpToDate}</p> : null}
              {(preview.blockers || []).map((blocker) => (
                <p key={blocker} className="text-brown/70">
                  {blocker}
                </p>
              ))}
              <div className="grid gap-3">
                {(preview.variants || []).map((variant) => (
                  <article key={`${variant.giniVariantId || variant.variantId}:${variant.sizeId || ""}`} className="rounded-2xl bg-cream p-3">
                    <div className="flex flex-wrap items-start gap-3">
                      {variant.image ? (
                        <img src={productImg(variant.image)} alt="" className="h-20 w-20 rounded-xl object-cover" />
                      ) : null}
                      <div>
                        <p className="font-semibold">
                          {[variant.mappedColor, variant.mappedSize || variant.sizeLabel].filter(Boolean).join(" / ") || "—"}
                        </p>
                        <p>
                          {t.giniSyncOneBrownStoreSku}: {display(variant.brownstoreSku)}
                        </p>
                        <p>
                          {t.giniSyncOneGiniSku}: {display(variant.giniSku)} · ID {display(variant.giniVariantId)}
                        </p>
                        <p>
                          {money(variant.currentPrice)} → {money(variant.proposedPrice)} · {display(variant.currentQuantity)} →{" "}
                          {display(variant.proposedQuantity)}
                        </p>
                        <p>
                          {t.giniBrownstorePricingPercent}: {variant.commissionPercentage != null ? `${variant.commissionPercentage}%` : "—"}
                          {variant.winningRule?.scope ? ` · ${variant.winningRule.scope}` : ""}
                        </p>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </div>
          ) : null}
          {preview.operation === "create_variants" ? (
            <div className="mt-4 grid gap-2 text-sm text-brown/80">
              <p>
                {display(preview.merchant?.merchantName)} · {display(preview.merchant?.merchantId)} · {display(preview.payload?.parent?.sku)}
              </p>
              <p>
                {display(preview.taxonomy?.giniCategoryName || preview.payload?.parent?.category_id)} /{" "}
                {display(preview.taxonomy?.giniSubcategoryName || preview.payload?.parent?.subcategory_id)}
              </p>
              <p>
                {t.giniSyncOneSourceBrand}: {preview.product?.sourceBrand || "—"} · {t.giniSyncOneResolvedBrand}:{" "}
                {preview.brand?.brand ? `${preview.brand.brand.name} (${preview.brand.brand.id})` : "—"}
              </p>
              <p>
                {t.giniBrownstorePricingPercent}: {preview.pricing?.noRuleApplies ? "0%" : preview.pricing?.commissionPercentage != null ? `${preview.pricing.commissionPercentage}%` : "—"} ·{" "}
                {t.giniSyncOneTotalStock}: {display(preview.totalStock)}
              </p>
              {(preview.warnings || []).map((warning) => (
                <p key={warning} className="text-brown/70">
                  {warning}
                </p>
              ))}
              <div className="grid gap-3">
                {(preview.variants || []).map((variant) => (
                  <article key={`${variant.variantId}:${variant.sizeId || ""}`} className="rounded-2xl bg-cream p-3">
                    <p className="font-semibold">
                      {[variant.sourceColor?.en || variant.colorKey, variant.sizeLabel].filter(Boolean).join(" / ") || "—"} →{" "}
                      {[variant.mappedColor, variant.mappedSize].filter(Boolean).join(" / ") || "—"}
                    </p>
                    <p>
                      SKU {display(variant.approvedSku)} · {money(variant.finalPrice)} · {display(variant.stock)}
                    </p>
                    {variant.image ? (
                      <img src={productImg(variant.image)} alt="" className="mt-2 h-20 w-20 rounded-xl object-cover" />
                    ) : null}
                  </article>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                {(preview.images || []).map((image) => (
                  <figure key={image.field} className="w-24">
                    <img src={productImg(image.sourceUrl)} alt="" className="h-20 w-20 rounded-xl object-cover" />
                    <figcaption className="mt-1 text-xs">
                      {image.cover ? t.giniSyncOneCover : image.field} · {image.size}
                    </figcaption>
                  </figure>
                ))}
              </div>
            </div>
          ) : null}
          {preview.operation === "create_new" ? (
            <div className="mt-4 grid gap-2 text-sm text-brown/80">
              <p>
                {display(preview.merchant?.merchantName)} · {display(preview.merchant?.merchantId)}
              </p>
              <p>
                {t.giniSyncOneOutgoing}: {preview.outgoing?.language || "—"} · {preview.outgoing?.name || "—"}
              </p>
              <p>{preview.outgoing?.description || "—"}</p>
              <p>
                {t.giniSyncOneSourceBrand}: {preview.product?.sourceBrand || "—"} · {t.giniSyncOneResolvedBrand}:{" "}
                {preview.brand?.brand ? `${preview.brand.brand.name} (${preview.brand.brand.id})` : "—"}
              </p>
              <p>
                SKU {display(preview.payload?.sku)} · {money(preview.pricing?.sellingPrice ?? preview.pricing?.storePrice)} · {t.giniBrownstorePricingPercent}:{" "}
                {preview.pricing?.noRuleApplies ? "0%" : preview.pricing?.commissionPercentage != null ? `${preview.pricing.commissionPercentage}%` : "—"} · {t.giniFinalPrice}:{" "}
                {money(preview.payload?.price)}
              </p>
              <p>
                {t.giniSyncOneSecurityStock}: {display(preview.payload?.security_stock)} · {display(preview.payload?.quantity)} ·{" "}
                {display(preview.taxonomy?.giniCategoryName || preview.payload?.category_id)} /{" "}
                {display(preview.taxonomy?.giniSubcategoryName || preview.payload?.subcategory_id)}
              </p>
              <p>
                {t.giniSyncOneHidden} · {preview.remoteIdentity?.status}
              </p>
              <div className="flex flex-wrap gap-2">
                {(preview.images || []).map((image) => (
                  <figure key={image.field} className="w-24">
                    <img src={productImg(image.sourceUrl)} alt="" className="h-20 w-20 rounded-xl object-cover" />
                    <figcaption className="mt-1 text-xs">
                      {image.cover ? t.giniSyncOneCover : image.field} · {image.size}
                    </figcaption>
                  </figure>
                ))}
              </div>
            </div>
          ) : null}
          <h4 className="mt-4 font-bold text-brown">{t.giniSyncOnePayload}</h4>
          <pre className="mt-2 overflow-x-auto rounded-2xl bg-cream p-3 text-xs">{JSON.stringify(preview.payload, null, 2)}</pre>
          {preview.requiresNoRuleAcknowledgment ? (
            <label className="mt-3 flex items-start gap-2 text-sm">
              <input type="checkbox" checked={ackNoRule} onChange={(event) => setAckNoRule(event.target.checked)} />
              <span>{t.giniSyncOneNoRuleAck}</span>
            </label>
          ) : null}
          {preview.operation === "create_variants" ? (
            <>
              {preview.requiresBrandReview ? (
                <p className="mt-3 text-sm text-brown/70">{t.giniSyncOneBrandOmitted}</p>
              ) : null}
              {preview.requiresBrandReview ? (
                <label className="mt-2 flex items-start gap-2 text-sm">
                  <input type="checkbox" checked={ackBrand} onChange={(event) => setAckBrand(event.target.checked)} />
                  <span>{t.giniSyncOneBrandAck}</span>
                </label>
              ) : null}
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackCreateParent} onChange={(event) => setAckCreateParent(event.target.checked)} />
                <span>{t.giniSyncOneCreateOneParentAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={ackReviewedVariants}
                  onChange={(event) => setAckReviewedVariants(event.target.checked)}
                />
                <span>{t.giniSyncOneReviewedVariantsAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={ackVariantPayload}
                  onChange={(event) => setAckVariantPayload(event.target.checked)}
                />
                <span>{t.giniSyncOneVariantPayloadAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackHidden} onChange={(event) => setAckHidden(event.target.checked)} />
                <span>{t.giniSyncOneHiddenThroughoutAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackNoExisting} onChange={(event) => setAckNoExisting(event.target.checked)} />
                <span>{t.giniSyncOneNoExistingAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackSecurity} onChange={(event) => setAckSecurity(event.target.checked)} />
                <span>{t.giniSyncOneSecurityAck}</span>
              </label>
            </>
          ) : preview.operation === "update_variants" ? (
            <>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackNoCreate} onChange={(event) => setAckNoCreate(event.target.checked)} />
                <span>{t.giniSyncOneNoCreateAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackVisibility} onChange={(event) => setAckVisibility(event.target.checked)} />
                <span>{t.giniSyncOneVisibilityAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={ackPreserveVariants}
                  onChange={(event) => setAckPreserveVariants(event.target.checked)}
                />
                <span>{t.giniSyncOnePreserveVariantsAck}</span>
              </label>
            </>
          ) : preview.operation === "create_new" ? (
            <>
              {preview.requiresBrandReview ? (
                <p className="mt-3 text-sm text-brown/70">{t.giniSyncOneBrandOmitted}</p>
              ) : null}
              {preview.requiresBrandReview ? (
                <label className="mt-2 flex items-start gap-2 text-sm">
                  <input type="checkbox" checked={ackBrand} onChange={(event) => setAckBrand(event.target.checked)} />
                  <span>{t.giniSyncOneBrandAck}</span>
                </label>
              ) : null}
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackCreateOne} onChange={(event) => setAckCreateOne(event.target.checked)} />
                <span>{t.giniSyncOneCreateOneAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackPayload} onChange={(event) => setAckPayload(event.target.checked)} />
                <span>{t.giniSyncOnePayloadAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackHidden} onChange={(event) => setAckHidden(event.target.checked)} />
                <span>{t.giniSyncOneHiddenAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackNoExisting} onChange={(event) => setAckNoExisting(event.target.checked)} />
                <span>{t.giniSyncOneNoExistingAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackSecurity} onChange={(event) => setAckSecurity(event.target.checked)} />
                <span>{t.giniSyncOneSecurityAck}</span>
              </label>
            </>
          ) : (
            <>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackNoCreate} onChange={(event) => setAckNoCreate(event.target.checked)} />
                <span>{t.giniSyncOneNoCreateAck}</span>
              </label>
              <label className="mt-2 flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackVisibility} onChange={(event) => setAckVisibility(event.target.checked)} />
                <span>{t.giniSyncOneVisibilityAck}</span>
              </label>
            </>
          )}
          {preview.confirmation ? (
            <p className="mt-3 text-sm text-brown/70">{confirmationSummary(preview, t)}</p>
          ) : null}
          <button
            className={`${BUTTON} mt-4`}
            type="button"
            disabled={!confirmEnabled}
            hidden={previewConsumed || preview.upToDate}
            onClick={() =>
              run(async () => {
                const data =
                  preview.operation === "update_variants"
                    ? await api.confirmGiniSyncOneUpdateVariants({
                        previewId: preview.previewId,
                        confirm: true,
                        acknowledgeNoCreate: true,
                        acknowledgeVisibilityUnchanged: true,
                        acknowledgePreserveVariants: true,
                        acknowledgeNoCommissionRule: ackNoRule,
                      })
                    : preview.operation === "create_variants"
                    ? await api.confirmGiniSyncOneCreateVariants({
                        previewId: preview.previewId,
                        confirm: true,
                        acknowledgeCreateOneParent: true,
                        acknowledgeReviewedVariants: true,
                        acknowledgeVariantPayload: true,
                        acknowledgeHidden: true,
                        acknowledgeNoUpdateOrDelete: true,
                        acknowledgeNoCommissionRule: ackNoRule,
                        acknowledgeBrandOmitted: ackBrand,
                        acknowledgeSecurityStock: true,
                      })
                    : preview.operation === "create_new"
                    ? await api.confirmGiniSyncOneCreate({
                        previewId: preview.previewId,
                        confirm: true,
                        acknowledgeCreateOne: true,
                        acknowledgeSkuPriceStockImages: true,
                        acknowledgeHidden: true,
                        acknowledgeNoUpdateOrDelete: true,
                        acknowledgeNoCommissionRule: ackNoRule,
                        acknowledgeBrandOmitted: ackBrand,
                        acknowledgeSecurityStock: true,
                      })
                    : await api.confirmGiniSyncOne({
                        previewId: preview.previewId,
                        confirm: true,
                        acknowledgeNoCreate: true,
                        acknowledgeVisibilityUnchanged: true,
                        acknowledgeNoCommissionRule: ackNoRule,
                      });
                setResult(data);
                setPreview((current) =>
                  current
                    ? {
                        ...current,
                        status: data.status || current.status,
                        consumed: true,
                        remoteProductId: data.remoteProductId || data.attempt?.remoteProductId || current.remoteProductId,
                      }
                    : current
                );
                if (selected?.productId) {
                  try {
                    setRemote(await api.verifyGiniSyncOneRemote(selected.productId));
                  } catch {
                    // Keep the completed result even if the follow-up lookup fails.
                  }
                }
                await loadAttempts();
              })
            }
          >
            {preview.operation === "update_variants"
              ? t.giniSyncOneConfirmUpdateVariants
              : preview.operation === "create_variants"
                ? t.giniSyncOneConfirmCreateVariants
                : preview.operation === "create_new"
                  ? t.giniSyncOneConfirmCreate
                  : t.giniSyncOneConfirm}
          </button>
        </section>
      ) : null}

      {result ? (
        <section className="rounded-3xl bg-white p-5 shadow-card">
          <h3 className="font-extrabold text-brown">{syncOneResultTitle(result, preview, t)}</h3>
          <p className="mt-2 text-sm">{display(result.status)}</p>
          {completedRemoteId ? (
            <p className="mt-1 text-sm font-semibold text-brown">
              {t.giniSyncOneRemoteId}: {display(completedRemoteId)}
            </p>
          ) : null}
          {completedOperation === "create_variants" && completedVariantCount != null ? (
            <p className="mt-1 text-sm text-brown/70">
              {t.giniSyncOneVariantCount}: {display(completedVariantCount)}
            </p>
          ) : null}
          {completedVerification ? (
            <p className="mt-1 text-sm text-brown/70">
              {t.giniSyncOneVerificationStatus}: {display(completedVerification)}
            </p>
          ) : null}
          {result?.evidence?.imageIntegrityStatus || result?.evidence?.imageIntegrity ? (
            <p className="mt-1 text-sm text-brown/70">
              {t.giniImageIntegrity}:{" "}
              {result.evidence.imageIntegrityStatus === "verified" && result.evidence.imageIntegrity?.complete
                ? t.giniImageIntegrityVerified
                : result.evidence.imageIntegrityStatus === "mismatch"
                  ? t.giniImageIntegrityMismatch
                  : t.giniImageIntegrityIncomplete}
            </p>
          ) : null}
          {resumeAvailable ? (
            <div className="mt-3 grid gap-2">
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={ackResumeParent} onChange={(event) => setAckResumeParent(event.target.checked)} />
                <span>{t.giniSyncOneResumeSameParentAck}</span>
              </label>
              <button
                className={BUTTON}
                type="button"
                disabled={busy || !ackResumeParent || !result?.attempt?.id}
                onClick={() =>
                  run(async () => {
                    const data = await api.resumeGiniSyncOneCreateVariants({
                      attemptId: result.attempt.id,
                      confirm: true,
                      acknowledgeResumeSameParent: true,
                    });
                    setResult(data);
                    await loadAttempts();
                  })
                }
              >
                {t.giniSyncOneResumeVariants}
              </button>
            </div>
          ) : null}
        </section>
      ) : null}

      {error ? (
        <section className="rounded-3xl bg-white p-5 shadow-card">
          <h3 className="font-extrabold text-brown">{t.giniSyncOneSafeError}</h3>
          <p className="mt-2 text-sm text-brown/70">{error}</p>
        </section>
      ) : null}

      <section className="rounded-3xl bg-white p-5 shadow-card">
        <h3 className="font-extrabold text-brown">{t.giniSyncOneAttempts}</h3>
        <div className="mt-3 space-y-2">
          {attempts.map((attempt) => (
            <article key={attempt.id} className="rounded-2xl bg-cream px-3 py-2 text-sm">
              <p className="font-semibold">
                {display(attempt.operation || "update_existing")} · {attemptHistoryStatus(attempt, t)} · {display(attempt.sku)} · {display(attempt.remoteProductId)}
              </p>
              {attempt.errorMessage ? <p className="text-brown/60">{attempt.errorMessage}</p> : null}
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
