import { useEffect, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";
import { OWNERSHIP_IMAGE_FALLBACK, ownershipImageSrc } from "./ownershipImage";

const FILTERS = [
  ["", "All"],
  ["unresolved", "Unresolved"],
  ["selected", "Selected"],
  ["conflict", "Conflict"],
  ["distinct_products", "Distinct products"],
  ["variant_family", "Variant family"],
];

const CLASSIFICATIONS = [
  ["duplicate_listing", "Duplicate listing"],
  ["distinct_products", "Distinct products"],
  ["variant_family", "Variant family"],
];

const LINK_LABEL = {
  linked: "Stored Gini link",
  unlinked: "No stored link",
  conflicting: "Conflicting stored link",
  unavailable: "Link status unavailable",
};

function countText(value) {
  return value == null ? "—" : Number(value).toLocaleString("en-US");
}

function money(value) {
  return value == null ? "—" : `${Number(value).toLocaleString("en-US")} IQD`;
}

function ProductImage({ url }) {
  const [failed, setFailed] = useState(false);
  const resolved = ownershipImageSrc(url, { failed });
  const src = resolved === OWNERSHIP_IMAGE_FALLBACK ? OWNERSHIP_IMAGE_FALLBACK : (imgUrl(resolved) || OWNERSHIP_IMAGE_FALLBACK);
  return (
    <img
      src={src}
      alt=""
      onError={() => setFailed(true)}
      className="h-16 w-16 shrink-0 rounded-lg bg-cream object-cover ring-1 ring-brown/10"
    />
  );
}

export default function GiniSkuOwnershipPage({ review: supplied = null, loadPage = null }) {
  const [review, setReview] = useState(supplied);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [pageCursor, setPageCursor] = useState("");
  const [previousCursors, setPreviousCursors] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [owners, setOwners] = useState({});
  const [classifications, setClassifications] = useState({});

  async function load({ q = search, nextFilter = filter, cursor = "", previous = previousCursors } = {}) {
    if (supplied) return;
    const run = loadPage || ((params) => api.giniSkuOwnershipReview(params));
    setBusy(true);
    setError("");
    try {
      setReview(await run({ q, filter: nextFilter, cursor }));
      setPageCursor(cursor);
      setPreviousCursors(previous);
    } catch (err) {
      setError(err.message || "The duplicate SKU review could not be read.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (supplied) return undefined;
    load({ q: "", nextFilter: "", cursor: "", stack: [] });
    return undefined;
  }, []);

  const counts = review?.counts || {};
  const evidenceUnavailable = review?.ownershipEvidence !== "available";
  const groups = review?.groups || [];

  return (
    <section className="rounded-3xl bg-white p-4 shadow-sm ring-1 ring-brown/5 sm:p-6" data-sku-ownership-page="true">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-2xl text-brown">Duplicate SKU ownership</h2>
          <p className="mt-1 max-w-2xl text-sm text-brown/70">
            Review BrownStore products that share a normalized SKU. Choosing an owner here is a local preview. The variant ownership screen stays separate.
          </p>
        </div>
        <button
          type="button"
          disabled
          aria-disabled="true"
          className="rounded-full bg-brown/20 px-4 py-2 text-sm font-semibold text-brown/50"
          title="Persistence is not enabled yet"
        >
          Save is off
        </button>
      </div>

      <p className="mt-4 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-950" data-sku-ownership-persistence="disabled">
        Persistence is not enabled yet. A selected owner stays in this browser and is not written to BrownStore or Gini.
      </p>

      <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Count label="Duplicate groups" value={review?.catalogLoaded ? review.duplicateGroups : null} />
        <Count label="Unresolved" value={counts.unresolved} />
        <Count label="Selected" value={counts.selected} />
        <Count label="Conflict" value={counts.conflict} />
        <Count label="Distinct products" value={counts.distinctProducts} />
        <Count label="Variant family" value={counts.variantFamily} />
      </div>

      {evidenceUnavailable ? (
        <p className="mt-4 text-sm text-brown/70">
          Ownership records were not read. No owner is assumed, including when a product has a lower price or a higher quantity.
        </p>
      ) : null}
      {review?.linkEvidence !== "available" ? (
        <p className="mt-2 text-sm text-brown/70">Stored Gini link status is unavailable. Missing evidence is not treated as unlinked.</p>
      ) : null}

      <form
        className="mt-5 flex flex-col gap-3 sm:flex-row"
        onSubmit={(event) => {
          event.preventDefault();
          load({ q: search, nextFilter: filter, cursor: "", previous: [] });
        }}
      >
        <label className="min-w-0 flex-1 text-sm font-semibold text-brown">
          Search SKU, product ID, or vendor ID
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="mt-1 w-full rounded-2xl border border-brown/10 bg-cream/40 px-4 py-2.5 text-sm font-medium text-brown outline-none focus:ring-2 focus:ring-brown/20"
          />
        </label>
        <button type="submit" disabled={busy || Boolean(supplied)} className="self-end rounded-full bg-brown px-5 py-2.5 text-sm font-semibold text-cream disabled:opacity-50">
          {busy ? "Loading" : "Search"}
        </button>
      </form>

      <div className="mt-4 flex flex-wrap gap-2">
        {FILTERS.map(([id, label]) => (
          <button
            key={id || "all"}
            type="button"
            aria-pressed={filter === id}
            disabled={busy || (Boolean(id) && evidenceUnavailable)}
            onClick={() => {
              setFilter(id);
              load({ q: search, nextFilter: id, cursor: "", previous: [] });
            }}
            className={`rounded-full px-3 py-1.5 text-sm font-semibold ${
              filter === id ? "bg-brown text-cream" : "bg-cream text-brown"
            } disabled:opacity-40`}
          >
            {label}
          </button>
        ))}
      </div>

      {error ? <p className="mt-4 text-sm font-semibold text-red-800">{error}</p> : null}
      {!busy && review?.catalogLoaded && groups.length === 0 ? (
        <p className="mt-6 text-sm text-brown/60">No duplicate groups are on this page.</p>
      ) : null}

      <div className="mt-5 space-y-4">
        {groups.map((group) => {
          const localOwner = owners[group.skuKey] || "";
          const localClass = classifications[group.skuKey] || "";
          return (
            <article key={group.skuKey} className="rounded-2xl bg-cream/40 p-4 ring-1 ring-brown/10">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="font-semibold text-brown">{group.displaySku}</h3>
                  <p className="mt-1 text-xs text-brown/55">
                    Normalized SKU {group.skuKey}
                    {group.version == null ? "" : ` · version ${group.version}`}
                    {group.code ? ` · ${group.code}` : ""}
                  </p>
                </div>
                {group.storedOwnerProductId ? (
                  <p className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-brown/70">
                    Stored owner {group.storedOwnerProductId}
                  </p>
                ) : null}
              </div>
              <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
                {group.products.map((product) => (
                  <label key={product.productId} className="flex cursor-pointer gap-3 rounded-2xl bg-white p-3 ring-1 ring-brown/10">
                    <input
                      type="radio"
                      name={`sku-owner-${group.skuKey}`}
                      className="mt-1 accent-brown"
                      checked={localOwner === product.productId}
                      onChange={() => setOwners((current) => ({ ...current, [group.skuKey]: product.productId }))}
                    />
                    <ProductImage url={product.image} />
                    <span className="min-w-0">
                      <span className="block truncate font-semibold text-brown">{product.name || "Untitled product"}</span>
                      <span className="mt-1 block text-sm text-brown/70">{product.vendorName || "Vendor name unavailable"}</span>
                      <span className="mt-1 block break-words text-xs text-brown/50">
                        Product {product.productId} · Vendor {product.vendorId || "—"}
                      </span>
                      <span className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm text-brown">
                        <span>{money(product.price)}</span>
                        <span>Qty {product.quantity == null ? "—" : product.quantity}</span>
                      </span>
                      <span className="mt-1 block text-xs font-semibold text-brown/60">
                        {LINK_LABEL[product.giniLinkStatus] || LINK_LABEL.unavailable}
                        {product.giniProductId ? ` · ${product.giniProductId}` : ""}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
              <fieldset className="mt-4">
                <legend className="text-sm font-semibold text-brown">Review classification</legend>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                  {CLASSIFICATIONS.map(([id, label]) => (
                    <label key={id} className="inline-flex items-center gap-2 rounded-full bg-white px-3 py-1.5 text-sm text-brown ring-1 ring-brown/10">
                      <input
                        type="radio"
                        name={`sku-class-${group.skuKey}`}
                        checked={localClass === id}
                        onChange={() => setClassifications((current) => ({ ...current, [group.skuKey]: id }))}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              </fieldset>
              {localOwner || localClass ? (
                <p className="mt-3 text-sm text-brown/70">
                  Local preview
                  {localClass ? `: ${CLASSIFICATIONS.find((item) => item[0] === localClass)?.[1]}` : ""}
                  {localOwner ? ` · product ${localOwner}` : ""}. Save is disabled.
                </p>
              ) : null}
            </article>
          );
        })}
      </div>

      <div className="mt-5 flex flex-wrap justify-between gap-2">
        <button
          type="button"
          disabled={busy || previousCursors.length === 0 || Boolean(supplied)}
          onClick={() => {
            const previous = previousCursors.slice(0, -1);
            load({ cursor: previousCursors[previousCursors.length - 1] || "", previous });
          }}
          className="rounded-full bg-cream px-4 py-2 text-sm font-semibold text-brown disabled:opacity-40"
        >
          Previous
        </button>
        <button
          type="button"
          disabled={busy || !review?.nextCursor || Boolean(supplied)}
          onClick={() => load({ cursor: review.nextCursor, previous: [...previousCursors, pageCursor] })}
          className="rounded-full bg-cream px-4 py-2 text-sm font-semibold text-brown disabled:opacity-40"
        >
          Next
        </button>
      </div>
    </section>
  );
}

function Count({ label, value }) {
  return (
    <div className="rounded-2xl bg-cream/60 px-4 py-3">
      <p className="text-xs font-semibold uppercase tracking-wide text-brown/50">{label}</p>
      <p className="mt-1 text-xl font-semibold text-brown sm:text-2xl">{countText(value)}</p>
    </div>
  );
}
