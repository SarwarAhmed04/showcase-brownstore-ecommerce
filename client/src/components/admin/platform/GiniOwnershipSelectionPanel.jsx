import { useEffect, useRef, useState } from "react";
import { api } from "../../../api";
import { imgUrl } from "../../../lib/img";
import { OWNERSHIP_IMAGE_FALLBACK, ownershipImageSrc } from "./ownershipImage";
import {
  cancelTrackedRequest,
  createOwnershipRequestTrack,
  formatOwnershipPrices,
  ownershipRequestWasCancelled,
  ownershipSaveDisabledText,
  ownershipSavePayload,
  startTrackedRequest,
  trackedRequestIsCurrent,
} from "./ownershipSelection";

const PREVIEW_TEXT = {
  approval_required: "Choose one product, then review that exact choice.",
  group_not_found: "That SKU group is no longer in the current catalog.",
  candidate_not_in_group: "The selected product does not belong to this SKU group.",
  candidate_not_unique: "That product id appears more than once in this SKU group.",
  owner_already_verified: "A verified owner is already recorded. This selection stays locked.",
  owner_already_approved: "A different owner is already approved. This preview will not replace it.",
  conflicting_owner: "This SKU has conflicting owner records. No selection was prepared.",
  already_owner: "This product is already the recorded owner.",
  selection_prepared_not_saved: "Selection prepared. Nothing was saved or sent.",
  production_context_unverified: "Production context was not verified. Nothing was saved.",
  ownership_indexes_not_ready: "The ownership indexes are not ready. Nothing was saved.",
  pilot_not_authorized: "This product is outside the IT Lobby ownership pilot. Nothing was saved.",
};

function OwnershipImage({ url }) {
  const [failed, setFailed] = useState(false);
  const resolved = ownershipImageSrc(url, { failed });
  const src = resolved === OWNERSHIP_IMAGE_FALLBACK ? OWNERSHIP_IMAGE_FALLBACK : (imgUrl(resolved) || OWNERSHIP_IMAGE_FALLBACK);
  return (
    <img
      src={src}
      alt=""
      className="h-16 w-16 rounded-lg bg-cream object-cover ring-1 ring-brown/10"
      onError={() => setFailed(true)}
    />
  );
}

function saveResponseFields(response) {
  return {
    code: response?.code || "",
    message: typeof response?.message === "string" ? response.message : "",
    windowClosed: response?.windowClosed,
    databaseRechecked: response?.databaseRechecked,
  };
}

function yesNo(value) {
  if (value === true) return "yes";
  if (value === false) return "no";
  return "—";
}

function SaveResponseDetails({ response }) {
  if (!response) return null;
  const fields = saveResponseFields({
    code: response.code,
    message: typeof response.apiMessage === "string" ? response.apiMessage : response.message,
    windowClosed: response.windowClosed,
    databaseRechecked: response.databaseRechecked,
  });
  return (
    <div className="mt-2 text-sm">
      <p>Save response code: {fields.code || "—"}</p>
      <p>Save response message: {fields.message || "—"}</p>
      <p>Window closed: {yesNo(fields.windowClosed)}</p>
      <p>Database rechecked: {yesNo(fields.databaseRechecked)}</p>
    </div>
  );
}

function nextGateLabel(gate) {
  return {
    missing_size_attribute: "Missing Size attribute",
    unmapped_colors: "Unmapped colors",
    missing_approved_variant_skus: "Missing approved variant SKUs",
    remote_verification: "Remote verification",
    other: "Another validation gate",
  }[gate] || gate || "Remote verification";
}

export default function GiniOwnershipSelectionPanel() {
  const [query, setQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [listError, setListError] = useState("");
  const [reviewErrors, setReviewErrors] = useState({});
  const [listBusy, setListBusy] = useState(false);
  const [reviewBusyKey, setReviewBusyKey] = useState("");
  const [choices, setChoices] = useState({});
  const [reviews, setReviews] = useState({});
  const listTrack = useRef(createOwnershipRequestTrack());
  const reviewTrack = useRef(createOwnershipRequestTrack());

  async function saveOwnership(groupKey, review) {
    const payload = ownershipSavePayload(review);
    if (review?.saveAvailable !== true || !payload) return;
    setReviewBusyKey(groupKey);
    setReviewErrors((current) => ({ ...current, [groupKey]: "" }));
    try {
      const saved = await api.giniVariantOwnershipSave(payload);
      setReviews((current) => ({
        ...current,
        [groupKey]: { ...review, saveAvailable: false, saveResult: saved, sentToGini: saved?.sentToGini ?? 0 },
      }));
    } catch (err) {
      const saveResult = saveResponseFields({
        code: err.code,
        message: err.apiMessage,
        windowClosed: err.windowClosed,
        databaseRechecked: err.databaseRechecked,
      });
      setReviews((current) => ({
        ...current,
        [groupKey]: { ...review, saveAvailable: false, saveResult, sentToGini: 0 },
      }));
    } finally {
      setReviewBusyKey((current) => (current === groupKey ? "" : current));
    }
  }

  async function load(nextPage = page, nextQuery = appliedQuery) {
    const { requestId, signal } = startTrackedRequest(listTrack.current, "list");
    setListBusy(true);
    setListError("");
    try {
      const next = await api.giniVariantOwnershipGroups({ query: nextQuery, page: nextPage, pageSize: 10, signal });
      if (!trackedRequestIsCurrent(listTrack.current, "list", requestId)) return;
      setData(next);
      setPage(nextPage);
      setAppliedQuery(nextQuery);
    } catch (err) {
      if (ownershipRequestWasCancelled(err) || !trackedRequestIsCurrent(listTrack.current, "list", requestId)) return;
      setListError(err.message || "Failed to load ownership groups");
    } finally {
      if (trackedRequestIsCurrent(listTrack.current, "list", requestId)) setListBusy(false);
    }
  }

  async function reviewSelection(group) {
    const key = group.parentSkuKey;
    const productId = choices[key];
    if (!productId) return;
    const { requestId, signal } = startTrackedRequest(reviewTrack.current, key);
    setReviewBusyKey(key);
    setReviewErrors((current) => ({ ...current, [key]: "" }));
    try {
      const preview = await api.giniVariantOwnershipPreview({
        parentSku: group.parentSku,
        productId,
        confirm: true,
      }, { signal });
      if (!trackedRequestIsCurrent(reviewTrack.current, key, requestId)) return;
      setReviews((current) => ({ ...current, [key]: preview }));
    } catch (err) {
      if (ownershipRequestWasCancelled(err) || !trackedRequestIsCurrent(reviewTrack.current, key, requestId)) return;
      setReviewErrors((current) => ({ ...current, [key]: err.message || "Review failed" }));
    } finally {
      if (trackedRequestIsCurrent(reviewTrack.current, key, requestId)) {
        setReviewBusyKey((current) => (current === key ? "" : current));
      }
    }
  }

  useEffect(() => {
    load(1, "");
    const track = listTrack.current;
    return () => cancelTrackedRequest(track, "list");
  }, []);

  const groups = data?.groups || [];
  const total = data?.total || 0;
  const pages = data?.pages || 1;

  return (
    <div className="mt-5 rounded-2xl bg-cream/50 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="font-semibold text-brown">Vendor ownership selection</h3>
          <p className="mt-1 max-w-3xl text-sm text-brown/70">
            Every duplicate parent SKU is listed here. Choose one BrownStore product per unresolved group. The other product is excluded from GINI ownership and stays in BrownStore. Order, stock, and product id are not a recommendation.
          </p>
        </div>
        <p className="text-sm font-semibold text-brown">Sending to GINI is off.</p>
      </div>
      <p className="mt-3 text-sm text-brown/80">
        Duplicate groups {data?.uniqueDuplicateSkuGroups ?? "—"}. Verified owners {data?.groupsWithVerifiedOwner ?? "—"}. Unresolved groups {data?.groupsAwaitingSelection ?? "—"}.
        {appliedQuery ? ` Matching this search: ${total}, of which ${data?.unresolvedInResult ?? 0} are unresolved.` : ` Visible across pages: ${data?.uniqueDuplicateSkuGroups ?? "—"}.`}
      </p>
      <form
        className="mt-3 flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const next = query.trim();
          setAppliedQuery(next);
          setPage(1);
          load(1, next);
        }}
      >
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search SKU, product name, or vendor"
          className="min-w-[16rem] flex-1 rounded-full border border-brown/15 bg-white px-4 py-2 text-sm text-brown"
        />
        <button type="submit" disabled={listBusy} className="rounded-full bg-brown px-4 py-2 text-sm font-semibold text-cream disabled:bg-brown/30">
          Search
        </button>
      </form>
      {listError ? <p className="mt-3 text-sm text-red-700">{listError}</p> : null}
      {listBusy && !data ? <p className="mt-3 text-sm text-brown/60">Loading ownership groups…</p> : null}
      <div className="mt-4 space-y-4">
        {groups.map((group) => {
          const review = reviews[group.parentSkuKey];
          const locked = !group.selectionOpen;
          return (
            <article key={group.parentSkuKey} className="rounded-2xl bg-white p-4 ring-1 ring-brown/10">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h4 className="font-semibold text-brown">Parent SKU {group.parentSku}</h4>
                <span className="text-xs font-semibold uppercase text-brown/60">
                  {group.conflictingOwners ? "Conflicting owner" : group.verifiedOwner ? "Verified owner locked" : group.selectionOpen ? "Needs one choice" : "Selection locked"}
                </span>
              </div>
              <p className="mt-1 text-sm text-brown/70">
                {group.verifiedOwner
                  ? `Verified GINI owner: ${group.verifiedOwner.vendor || "vendor"} · BrownStore product ${group.verifiedOwner.productId}.`
                  : "No verified GINI owner."}
                {" "}Remote parent {group.remote?.id ? `${group.remote.id}${group.remote.visibility ? `, ${group.remote.visibility}` : ""}` : "not recorded"}.
              </p>
              {group.conflictingOwners ? (
                <p className="mt-2 text-sm text-red-800">Conflicting ownership is recorded for this SKU. This screen will not choose between those records.</p>
              ) : null}
              <div className="mt-3 grid gap-3 lg:grid-cols-2">
                {(group.candidates || []).map((candidate) => {
                  const chosen = choices[group.parentSkuKey] === candidate.productId;
                  const excludedByReview = review?.ok && review.excluded?.some((row) => row.productId === candidate.productId);
                  const recordedOwner = candidate.role === "verified_owner" || candidate.role === "approved_owner";
                  return (
                    <label key={candidate.productId} className={`rounded-xl p-3 ring-1 ${chosen ? "ring-brown bg-cream/40" : "ring-brown/10"}`}>
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="font-semibold text-brown">{candidate.name || group.parentSku}</p>
                          <p className="text-sm text-brown/70">{candidate.vendor || "Vendor name missing"} · SKU {candidate.parentSku || group.parentSku}</p>
                        </div>
                        <input
                          type="radio"
                          name={`owner-${group.parentSkuKey}`}
                          checked={chosen}
                          disabled={locked || reviewBusyKey === group.parentSkuKey}
                          onChange={() => {
                            cancelTrackedRequest(reviewTrack.current, group.parentSkuKey);
                            setChoices((current) => ({ ...current, [group.parentSkuKey]: candidate.productId }));
                            setReviews((current) => ({ ...current, [group.parentSkuKey]: null }));
                            setReviewErrors((current) => ({ ...current, [group.parentSkuKey]: "" }));
                          }}
                        />
                      </div>
                      <div className="mt-2 flex gap-2">
                        {((candidate.imageUrls || []).slice(0, 3).length ? candidate.imageUrls.slice(0, 3) : [""]).map((url) => (
                          <OwnershipImage key={url || "fallback"} url={url} />
                        ))}
                        {(candidate.imageUrls || []).length === 0 ? <p className="text-xs text-brown/50">No product image</p> : null}
                      </div>
                      <p className="mt-2 text-xs text-brown/70">BrownStore product {candidate.productId}</p>
                      <p className="text-xs text-brown/70">Source item {candidate.sourceItemId || "—"}</p>
                      <p className="mt-2 text-sm text-brown/80">Colors: {(candidate.colors || []).join(", ") || "—"}</p>
                      <p className="text-sm text-brown/80">Price: {formatOwnershipPrices(candidate.prices)}</p>
                      <ul className="mt-1 space-y-1 text-sm text-brown/80">
                        {(candidate.stock || []).map((row) => (
                          <li key={`${candidate.productId}-${row.sku}-${row.color}`}>
                            {row.color || "color"} · {row.sku || "SKU missing"} · stock {row.stock ?? "—"}
                          </li>
                        ))}
                      </ul>
                      {recordedOwner ? <p className="mt-2 text-sm font-semibold text-brown">Recorded GINI owner. Selection is locked.</p> : null}
                      {candidate.role === "non_owner" && (group.verifiedOwner || excludedByReview) ? (
                        <p className="mt-2 text-sm font-semibold text-brown">Excluded from GINI ownership. This product is not deleted from BrownStore.</p>
                      ) : null}
                      <p className="mt-2 text-xs text-brown/60">Next gate if chosen: {nextGateLabel(candidate.nextGate)}</p>
                    </label>
                  );
                })}
              </div>
              {group.selectionOpen ? (
                <>
                  <button
                    type="button"
                    disabled={reviewBusyKey === group.parentSkuKey || !choices[group.parentSkuKey]}
                    className="mt-3 rounded-full bg-brown px-4 py-2 text-sm font-semibold text-cream disabled:bg-brown/30"
                    onClick={() => reviewSelection(group)}
                  >
                    Review selection
                  </button>
                  {reviewErrors[group.parentSkuKey] ? <p className="mt-3 text-sm text-red-700">{reviewErrors[group.parentSkuKey]}</p> : null}
                </>
              ) : (
                <p className="mt-3 text-sm text-brown/70">This group does not accept a new owner from this screen.</p>
              )}
              {review ? (
                <div className="mt-3 rounded-xl bg-cream/60 p-3 text-sm text-brown/80">
                  <p className="font-semibold text-brown">{PREVIEW_TEXT[review.code] || review.code}</p>
                  {review.selected ? (
                    <p className="mt-1">
                      Proposed owner: {review.selected.vendor} · {review.selected.name || review.parentSku} · product {review.selected.productId} · source item {review.selected.sourceItemId || "—"}.
                    </p>
                  ) : null}
                  <p className="mt-1">Next blockers: {(review.nextBlockers || []).join(", ") || "none returned"}. Next gate: {nextGateLabel(review.nextGate)}.</p>
                  <p className="mt-1">
                    Saved: {review.saved ? "yes" : "no"}. Sent to GINI: {review.sentToGini ?? 0}. Variant SKUs approved: {review.approvesVariantSkus ? "yes" : "no"}. Stock merged: {review.mergesStock ? "yes" : "no"}.
                  </p>
                  {(review.excluded || []).map((row) => (
                    <p key={row.productId} className="mt-1">
                      {row.vendor} product {row.productId} is excluded from GINI ownership. It is not deleted from BrownStore.
                    </p>
                  ))}
                  {review.savePreview?.documents?.owner ? (
                    <div className="mt-2">
                      <p>
                        Planned BrownStore owner status: approved. Remote verification: not performed. This does not make the product eligible to send.
                      </p>
                      <p className="mt-1">
                        Would insert owner {review.savePreview.documents.owner.productId} for SKU {review.savePreview.documents.owner.parentSku} and operation {review.savePreview.documents.operation?.operationKey}. This review does not insert them.
                      </p>
                      <p className="mt-1">Remaining blockers: {(review.savePreview.remainingBlockers || []).join(", ") || "none returned"}.</p>
                      <p className="mt-1">Pilot authorization: {review.savePreview.pilot?.authorized ? "one named SKU" : "off"}.</p>
                    </div>
                  ) : null}
                  <p className="mt-1">
                    Production review: {review.productionReview?.verified ? "verified" : "unverified"}.
                    Database rechecked: {review.databaseRechecked ? "yes" : "no"}.
                    Live indexes: {review.productionReview?.liveIndexesReady ? "ready" : "not ready"}.
                  </p>
                  {review.selected ? (
                    <div className="mt-3 rounded-xl bg-white p-3 ring-1 ring-brown/10">
                      <p className="font-semibold text-brown">Save ownership confirmation</p>
                      <p className="mt-1">SKU {review.parentSku}. Vendor {review.selected.vendor}. Product {review.selected.productId}.</p>
                      <p className="mt-1">This would record a BrownStore owner only. It does not send the product to GINI, approve variant SKUs, merge stock, or delete the other vendor.</p>
                      <button
                        type="button"
                        disabled={reviewBusyKey === group.parentSkuKey || review.saveAvailable !== true}
                        className="mt-3 rounded-full bg-brown px-4 py-2 text-sm font-semibold text-cream disabled:bg-brown/30"
                        onClick={() => saveOwnership(group.parentSkuKey, review)}
                      >
                        Save ownership
                      </button>
                      <p className="mt-2">{ownershipSaveDisabledText(review)}</p>
                      <SaveResponseDetails response={review.saveResult} />
                    </div>
                  ) : null}
                  <p className="mt-1">Owner save authorization: {review.saveAvailable ? "on" : "off"}.</p>
                </div>
              ) : null}
            </article>
          );
        })}
      </div>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-brown/70">
        <p>
          Page {data?.page || page} of {pages}. Showing {groups.length} of {total} matching groups.
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            disabled={listBusy || (data?.page || 1) <= 1}
            className="rounded-full bg-white px-3 py-1.5 font-semibold text-brown ring-1 ring-brown/10 disabled:text-brown/30"
            onClick={() => {
              const next = Math.max(1, (data?.page || page) - 1);
              setPage(next);
              load(next, appliedQuery);
            }}
          >
            Previous
          </button>
          <button
            type="button"
            disabled={listBusy || (data?.page || 1) >= pages}
            className="rounded-full bg-white px-3 py-1.5 font-semibold text-brown ring-1 ring-brown/10 disabled:text-brown/30"
            onClick={() => {
              const next = Math.min(pages, (data?.page || page) + 1);
              setPage(next);
              load(next, appliedQuery);
            }}
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}
