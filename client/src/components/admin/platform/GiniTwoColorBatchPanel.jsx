import { useEffect, useState } from "react";
import { api } from "../../../api";
import { variantSyncStatusLabel } from "./giniVariantSyncDisplay";

function money(value) {
  return Number.isInteger(value) ? value.toLocaleString("en-US") : "—";
}

export default function GiniTwoColorBatchPanel() {
  const [data, setData] = useState(null);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  async function load(skus = selected) {
    setBusy(true);
    setError("");
    try {
      setData(await api.giniTwoColorBatch(skus));
    } catch (err) {
      setError(err.message || "The two-color batch could not be read");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    load(null);
  }, []);

  function toggle(parentSku) {
    const current = selected || data?.selectedSkus || [];
    const key = parentSku.toLowerCase();
    const next = current.some((sku) => sku.toLowerCase() === key)
      ? current.filter((sku) => sku.toLowerCase() !== key)
      : [...current, parentSku];
    setSelected(next);
    load(next);
  }

  async function approve(card) {
    setBusy(true);
    setNotice("");
    setError("");
    try {
      const saved = await api.giniVariantApproveSkus({
        productId: card.productId,
        confirm: true,
        combinations: (card.variants || []).map((row) => ({
          sourceVariantId: row.sourceVariantId,
          sourceSizeId: row.sourceSizeId,
          sku: row.proposedSku,
        })),
      });
      setNotice(saved.sentToGini === 0 ? "Variant SKUs were saved locally. Nothing was sent." : "Unexpected send");
      await load(selected);
    } catch (err) {
      setError(err.message || "SKU approval failed");
    } finally {
      setBusy(false);
    }
  }

  const batch = data?.batch || [];
  const review = data?.review || [];
  return (
    <section className="mt-6 rounded-2xl bg-cream/40 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold text-brown">Two-color batch</h3>
          <p className="mt-1 max-w-3xl text-sm text-brown/70">
            Choose up to {data?.limit || 5} products with exactly two colors. JR-PBF27 stays included. A shared parent SKU can be added for review, and this screen does not choose its vendor. Sending stays off.
          </p>
        </div>
        <button type="button" disabled className="rounded-full bg-brown/20 px-4 py-2 text-sm font-semibold text-brown/50" title="Sending is not enabled">
          Send is off
        </button>
      </div>
      {error ? <p className="mt-3 text-sm text-red-700">{error}</p> : null}
      {notice ? <p className="mt-3 text-sm font-semibold text-brown">{notice}</p> : null}
      {data ? (
        <div className="mt-4 space-y-4">
          <p className="text-sm text-brown/80">
            {data.readyProducts} of {data.twoColorProducts} two-color products {data.readyProducts === 1 ? "is" : "are"} ready. This batch has {data.readyInBatch} ready and {data.blockedInBatch} blocked.
            {" "}Sending is off. {data.eligible ? "All 5 included products are eligible. This preview does not send them." : "The batch is not eligible for a send preview yet."}
          </p>
          <div className="space-y-3">
            {batch.map((card) => (
              <article key={`batch-${card.parentSku}`} className="rounded-2xl bg-white p-4 ring-1 ring-brown/10">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h4 className="font-semibold text-brown">{card.name}</h4>
                  <span className="text-xs font-semibold uppercase text-brown/60">{card.status}</span>
                </div>
                <p className="mt-1 text-sm text-brown/70">
                  SKU {card.parentSku} · {card.vendor || "Vendor not chosen"} · category {card.categoryId || "—"} / {card.subcategoryId || "—"} · {variantSyncStatusLabel(card.catalogStatus)}
                </p>
                {card.ownershipRequired ? (
                  <p className="mt-2 text-sm text-brown/70">
                    Vendors: {card.vendors.map((vendor) => vendor.vendor || "Unnamed vendor").join(" and ")}. Choose one in Vendor ownership selection. This batch does not choose one.
                  </p>
                ) : null}
                {card.blockers?.length ? <p className="mt-2 text-sm text-red-800">{card.blockers.join(", ")}</p> : <p className="mt-2 text-sm text-brown/70">No remaining blockers.</p>}
                <ul className="mt-2 space-y-1 text-sm text-brown/80">
                  {card.variants.map((row) => (
                    <li key={`${card.parentSku}-${row.proposedSku}`}>
                      {row.color} · {row.proposedSku || "—"} · size {row.size || "—"} · stock {row.stock} · price {money(row.price)} · images {row.images} · attribute {row.attributeId || "unmapped"}
                    </li>
                  ))}
                </ul>
                {card.canApproveSkus ? (
                  <button type="button" disabled={busy} className="mt-3 rounded-full bg-brown px-3 py-1.5 text-xs font-semibold text-cream disabled:bg-brown/30" onClick={() => approve(card)}>
                    Approve SKUs locally
                  </button>
                ) : null}
              </article>
            ))}
          </div>
          <div>
            <h4 className="font-semibold text-brown">Shared parent SKUs for manual ownership review</h4>
            <div className="mt-2 space-y-2">
              {review.map((card) => {
                const checked = (data.selectedSkus || []).some((sku) => sku.toLowerCase() === card.parentSku.toLowerCase());
                const pinnedIncluded = (data.batch || []).some((item) => item.parentSku === "JR-PBF27");
                const limitReached = !checked && (data.selectedSkus || []).length >= (data.limit || 5) - (pinnedIncluded ? 1 : 0);
                return (
                  <label key={card.parentSku} className="flex items-start gap-2 text-sm text-brown/80">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={checked}
                      disabled={busy || limitReached}
                      onChange={() => toggle(card.parentSku)}
                    />
                    <span>
                      {card.parentSku} · {card.name} · {card.vendors.map((vendor) => vendor.vendor).join(" / ") || "Vendor not chosen"} · {card.status}
                      {card.blockers?.length ? ` · ${card.blockers.join(", ")}` : ""}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
          {data.missingColors?.products ? (
            <div>
              <h4 className="font-semibold text-brown">Colors outside the saved Color attribute</h4>
              <p className="mt-1 text-sm text-brown/70">
                {data.missingColors.products} two-color products use a color that is not in the saved Color attribute. No color value was added.
              </p>
              <ul className="mt-2 space-y-1 text-sm text-brown/80">
                {data.missingColors.colors.slice(0, 8).map((row) => (
                  <li key={row.color}>{row.color}: {row.products}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {data.multipleSizeProducts ? (
            <p className="text-sm text-brown/70">
              {data.multipleSizeProducts} two-color products also have more than one size. No Size attribute was added, so those products stay blocked.
            </p>
          ) : null}
        </div>
      ) : busy ? <p className="mt-3 text-sm text-brown/60">Loading the two-color batch…</p> : null}
    </section>
  );
}
