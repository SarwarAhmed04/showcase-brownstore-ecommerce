import { useEffect, useState } from "react";
import { api } from "../../../api";
import { formatCount } from "./platformUi";

const COUNT_FIELDS = [
  ["total", "giniOverviewTotal", "total"],
  ["ready", "giniOverviewReady", "readyCreate"],
  ["blocked", "giniOverviewBlocked", "blocked"],
  ["verified", "giniOverviewVerified", "alreadyExists"],
];

function finishedPreview(status) {
  const job = status?.job;
  if (!job || job.mode !== "preview" || job.status !== "preview") return null;
  return job;
}

function CountValue({ value }) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return formatCount(value);
}

export default function GiniPlatformOverview({ partner, t, onOpen, onPartner }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let ignore = false;
    setStatus(null);
    setError("");
    api
      .giniSyncAllStatus()
      .then((data) => {
        if (!ignore) setStatus(data);
      })
      .catch((err) => {
        if (!ignore) setError(err.message);
      });
    return () => {
      ignore = true;
    };
  }, [partner?.isActive]);

  async function togglePlatform() {
    const turningOff = partner?.isActive !== false;
    if (turningOff && !window.confirm(t.deactivatePlatformConfirm)) return;
    setBusy(true);
    setError("");
    try {
      const data = await api.patchPlatform("gini", { isActive: !turningOff });
      onPartner?.(data.platform);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const preview = finishedPreview(status);
  const fullSyncHint = status?.writesEnabled === true ? t.giniOverviewFullSyncHeld : t.giniOverviewFullSyncHint;
  const changedSyncHint = status?.updateWritesEnabled === true ? t.giniOverviewChangedSyncHeld : t.giniOverviewChangedSyncHint;
  const actions = [
    {
      id: "full-preview",
      label: t.giniOverviewFullPreview,
      hint: t.giniOverviewFullPreviewHint,
      enabled: true,
      onClick: () => onOpen?.("syncAll"),
    },
    {
      id: "changed-preview",
      label: t.giniOverviewChangedPreview,
      hint: t.giniOverviewChangedPreviewHint,
      enabled: true,
      onClick: () => onOpen?.("syncAll"),
    },
    {
      id: "full-sync",
      label: t.giniOverviewFullSync,
      hint: fullSyncHint,
      enabled: false,
    },
    {
      id: "changed-sync",
      label: t.giniOverviewChangedSync,
      hint: changedSyncHint,
      enabled: false,
    },
  ];
  const lanes = [
    ["regular", t.giniOverviewUnifiedRegular],
    ["variants", t.giniOverviewUnifiedVariants],
    ["vendors", t.giniOverviewUnifiedVendors],
  ];

  return (
    <div className="space-y-6" data-gini-overview="phase-1">
      {error ? <p className="text-sm text-red-700">{error}</p> : null}
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{partner?.name}</p>
            <p className="mt-2 max-w-2xl text-sm text-brown/55">{preview ? t.giniOverviewCountsHint : t.giniOverviewCountsMissing}</p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={togglePlatform}
            className={`rounded-full px-4 py-2 text-xs font-semibold disabled:opacity-50 ${
              partner?.isActive === false ? "bg-brown/10 text-brown/55" : "bg-emerald-50 text-emerald-800"
            }`}
          >
            {partner?.isActive === false ? t.platformInactiveLabel : t.platformActiveLabel}
          </button>
        </div>
        {status || error ? (
          <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {COUNT_FIELDS.map(([id, labelKey, field]) => (
              <article key={id} className="rounded-2xl bg-cream px-4 py-4" data-gini-overview-count={id}>
                <p className="text-[11px] font-semibold tracking-wide text-brown/45 uppercase">{t[labelKey]}</p>
                <p className="mt-2 font-display text-3xl tabular-nums">
                  <CountValue value={preview ? preview[field] : null} />
                </p>
              </article>
            ))}
          </div>
        ) : (
          <p className="mt-5 text-sm text-brown/45">{t.loading}</p>
        )}
      </section>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            disabled={!action.enabled}
            onClick={action.enabled ? action.onClick : undefined}
            data-gini-overview-action={action.id}
            data-gini-overview-action-state={action.enabled ? "open" : "disabled"}
            className="rounded-3xl bg-white p-5 text-start shadow-sm ring-1 ring-brown/5 transition enabled:hover:-translate-y-0.5 enabled:hover:shadow-md disabled:cursor-not-allowed disabled:opacity-70"
          >
            <p className="font-display text-2xl">{action.label}</p>
            <p className="mt-3 text-sm text-brown/60">{action.hint}</p>
            <p className="mt-3 text-sm font-semibold text-tan">
              {action.enabled ? t.giniOverviewOpen : t.giniOverviewUnavailable}
            </p>
          </button>
        ))}
      </div>
      <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-brown/5" data-gini-unified-structure="prepared">
        <p className="text-[11px] font-semibold tracking-[0.2em] text-tan uppercase">{t.giniOverviewUnifiedTitle}</p>
        <p className="mt-2 max-w-2xl text-sm text-brown/55">{t.giniOverviewUnifiedHint}</p>
        <div className="mt-5 grid gap-3 lg:grid-cols-3">
          {lanes.map(([id, label]) => (
            <article key={id} className="rounded-2xl bg-cream px-4 py-4" data-gini-unified-lane={id} data-gini-unified-lane-state="unavailable">
              <p className="font-display text-xl">{label}</p>
              <p className="mt-2 text-sm text-brown/60">{t.giniOverviewUnifiedLater}</p>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
