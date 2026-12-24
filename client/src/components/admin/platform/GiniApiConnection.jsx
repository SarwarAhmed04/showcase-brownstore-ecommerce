import { useEffect, useState } from "react";
import { api } from "../../../api";

const CONTROL =
  "w-full rounded-full border border-brown/10 bg-cream px-4 py-2.5 text-sm font-semibold text-brown outline-none ring-tan/40 focus:ring-2";
const BUTTON =
  "rounded-full bg-brown px-4 py-2.5 text-sm font-semibold text-cream disabled:opacity-50";
const GHOST =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-brown ring-1 ring-brown/10 disabled:opacity-50";
const DANGER =
  "rounded-full bg-white px-4 py-2.5 text-sm font-semibold text-red-800 ring-1 ring-red-200 disabled:opacity-50";

function statusLabel(t, status) {
  if (status === "connected") return t.giniStatusConnected;
  if (status === "testing") return t.giniStatusTesting;
  if (status === "configured") return t.giniStatusConfigured;
  if (status === "failed") return t.giniStatusFailed;
  return t.giniStatusNotConfigured;
}

function statusTone(status) {
  if (status === "connected") return "bg-emerald-50 text-emerald-800";
  if (status === "testing" || status === "configured") return "bg-amber-50 text-amber-900";
  if (status === "failed") return "bg-red-50 text-red-800";
  return "bg-brown/5 text-brown/60";
}

function formatWhen(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

export default function GiniApiConnection({ t }) {
  const [connection, setConnection] = useState(null);
  const [baseUrl, setBaseUrl] = useState("https://merchant.gini.iq");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [uiStatus, setUiStatus] = useState("not_configured");
  const [merchant, setMerchant] = useState(null);

  function applyConnection(data) {
    setConnection(data);
    setBaseUrl(data.baseUrl || "https://merchant.gini.iq");
    setUiStatus(data.status || "not_configured");
    setMerchant(data.merchant || null);
    setClientId("");
    setClientSecret("");
    setShowSecret(false);
  }

  useEffect(() => {
    let ignore = false;
    setLoading(true);
    setError("");
    api
      .giniConnection()
      .then((data) => {
        if (ignore) return;
        applyConnection(data);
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
  }, []);

  async function onSave(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const body = { baseUrl: baseUrl.trim() || "https://merchant.gini.iq" };
      if (clientId.trim()) body.clientId = clientId.trim();
      if (clientSecret.trim()) body.clientSecret = clientSecret.trim();
      const data = await api.saveGiniConnection(body);
      applyConnection(data);
      setMessage(t.giniConnectionSaved);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function onTest() {
    setTesting(true);
    setUiStatus("testing");
    setError("");
    setMessage("");
    try {
      const body = { baseUrl: baseUrl.trim() || "https://merchant.gini.iq" };
      if (clientId.trim()) body.clientId = clientId.trim();
      if (clientSecret.trim()) body.clientSecret = clientSecret.trim();
      const data = await api.testGiniConnection(body);
      if (data.connection) {
        applyConnection({
          ...data.connection,
          lastTestedAt: data.connection.lastTestedAt || data.lastTestedAt || data.connection.lastSuccessAt,
          merchant: data.connection.merchant || data.merchant || null,
          status: data.ok ? data.connection.status || data.status : data.connection.status || "failed",
        });
      } else {
        setUiStatus(data.ok ? "connected" : "failed");
        if (data.lastTestedAt) {
          setConnection((current) => ({ ...(current || {}), lastTestedAt: data.lastTestedAt }));
        }
      }
      if (data.merchant) setMerchant(data.merchant);
      if (data.ok) {
        setMessage(data.message || t.giniConnectionOk);
      } else {
        setError(data.message || t.giniConnectionFail);
      }
    } catch (err) {
      setUiStatus("failed");
      setError(err.message);
    } finally {
      setTesting(false);
    }
  }

  async function onClear() {
    if (!window.confirm(t.giniClearConfirm)) return;
    setClearing(true);
    setError("");
    setMessage("");
    try {
      const data = await api.clearGiniConnection();
      applyConnection(data);
      setMerchant(null);
      setMessage(t.giniConnectionCleared);
    } catch (err) {
      setError(err.message);
    } finally {
      setClearing(false);
    }
  }

  if (loading) {
    return <p className="text-sm text-brown/45">{t.loading}</p>;
  }

  const disabled = busy || testing || clearing;
  const credentialsSaved = Boolean(
    connection?.configured || connection?.hasClientId || connection?.hasClientSecret || connection?.secretSet
  );
  const secretHint = credentialsSaved ? t.giniSecretKeepHint : t.giniSecretRequiredHint;
  const idHint = credentialsSaved
    ? `${t.giniClientIdConfigured}: ${connection?.clientIdMasked || connection?.clientIdPrefix || t.giniCredentialsSaved}`
    : t.giniClientIdRequiredHint;
  const lastTested = connection?.lastTestedAt || connection?.lastSuccessAt;

  return (
    <div className="space-y-6">
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">
              {t.giniApiConnection}
            </p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniApiConnectionHint}</p>
          </div>
          <span className={`rounded-full px-3 py-1.5 text-xs font-semibold ${statusTone(uiStatus)}`}>
            {testing ? statusLabel(t, "testing") : statusLabel(t, uiStatus)}
          </span>
        </div>

        <form onSubmit={onSave} className="mt-6 space-y-4">
          <div>
            <label className="mb-1 block text-xs font-semibold text-brown/50">{t.giniBaseUrl}</label>
            <input
              dir="ltr"
              value={baseUrl}
              readOnly
              className={`${CONTROL} opacity-80`}
              placeholder="https://merchant.gini.iq"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-brown/50">{t.giniClientId}</label>
            <input
              dir="ltr"
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              disabled={disabled}
              className={CONTROL}
              placeholder={
                credentialsSaved
                  ? connection?.clientIdMasked || connection?.clientIdPrefix || t.giniCredentialsSaved
                  : t.giniClientIdPlaceholder
              }
              autoComplete="off"
            />
            <p className="mt-1 text-xs text-brown/45">{idHint}</p>
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-brown/50">{t.giniClientSecret}</label>
            <div className="flex gap-2">
              <input
                dir="ltr"
                type={showSecret ? "text" : "password"}
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
                disabled={disabled}
                className={CONTROL}
                placeholder="••••••••••••"
                autoComplete="new-password"
              />
              <button
                type="button"
                className={GHOST}
                disabled={disabled || !clientSecret}
                onClick={() => setShowSecret((current) => !current)}
              >
                {showSecret ? t.giniHideSecret : t.giniShowSecret}
              </button>
            </div>
            <p className="mt-1 text-xs text-brown/45">{secretHint}</p>
          </div>

          <dl className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                {t.giniSignatureVersion}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-brown" dir="ltr">
                {t.giniSignatureVersionValue}
              </dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                {t.giniLastTestedAt}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-brown">
                {formatWhen(lastTested)}
              </dd>
            </div>
          </dl>

          <div className="flex flex-wrap gap-2 pt-1">
            <button type="submit" disabled={disabled} className={BUTTON}>
              {busy ? t.saving : t.giniSaveConnection}
            </button>
            <button type="button" disabled={disabled} onClick={onTest} className={GHOST}>
              {testing ? t.giniStatusTesting : t.giniTestConnection}
            </button>
            <button type="button" disabled={disabled} onClick={onClear} className={DANGER}>
              {clearing ? t.loading : t.giniClearConnection}
            </button>
          </div>
        </form>

        {error ? <p className="mt-4 text-sm text-red-700">{error}</p> : null}
        {message ? <p className="mt-4 text-sm text-emerald-800">{message}</p> : null}
        {connection?.lastError && uiStatus === "failed" ? (
          <p className="mt-3 text-sm text-red-700">{connection.lastError}</p>
        ) : null}
      </section>

      {merchant?.businessName || merchant?.id ? (
        <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
          <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">
            {t.giniMerchantInfo}
          </p>
          <dl className="mt-4 grid gap-3 sm:grid-cols-2">
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                {t.giniMerchantName}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-brown">{merchant.businessName || "—"}</dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                {t.giniMerchantId}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-brown" dir="ltr">
                {merchant.id || "—"}
              </dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                {t.giniConnectionStatus}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-brown">{statusLabel(t, uiStatus)}</dd>
            </div>
            <div className="rounded-2xl bg-cream px-4 py-3">
              <dt className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">
                {t.giniSignatureVersion}
              </dt>
              <dd className="mt-1 text-sm font-semibold text-brown" dir="ltr">
                {t.giniSignatureVersionValue}
              </dd>
            </div>
          </dl>
        </section>
      ) : null}
    </div>
  );
}
