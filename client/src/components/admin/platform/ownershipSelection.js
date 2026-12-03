export const FOUR_PRODUCT_OWNERSHIP_SKUS = Object.freeze(["57542", "47225", "47663", "46885"]);

function groupDigits(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export function formatOwnershipPrices(prices) {
  const rows = Array.isArray(prices) ? prices : [];
  if (!rows.length) return "—";
  return rows.map((row) => {
    const amount = Number.isInteger(row?.price) ? `${groupDigits(row.price)} IQD` : "—";
    return `${row?.color || "color"} ${amount}`;
  }).join(" · ");
}

export function ownershipSaveBinding(review) {
  return review?.saveBinding === "selected-candidate" ? "selected-candidate" : "snapshot";
}

export function ownershipSavePayload(review) {
  const selected = review?.selected;
  if (review?.saveAvailable !== true || !selected?.productId || !selected?.vendorId || !selected?.sourceItemId || !review?.parentSku) {
    return null;
  }
  const payload = {
    parentSku: review.parentSku,
    productId: selected.productId,
    vendorId: selected.vendorId,
    sourceItemId: selected.sourceItemId,
    confirm: true,
    confirmOwnershipSave: true,
  };
  if (ownershipSaveBinding(review) === "snapshot") {
    if (!review.authorizationSnapshot?.id) return null;
    payload.snapshotId = review.authorizationSnapshot.id;
  }
  return payload;
}

export function createOwnershipRequestTrack() {
  return { ids: new Map(), controllers: new Map() };
}

export function startTrackedRequest(track, key) {
  track.controllers.get(key)?.abort();
  const controller = new AbortController();
  const requestId = (track.ids.get(key) || 0) + 1;
  track.ids.set(key, requestId);
  track.controllers.set(key, controller);
  return { requestId, signal: controller.signal };
}

export function cancelTrackedRequest(track, key) {
  track.controllers.get(key)?.abort();
  track.ids.set(key, (track.ids.get(key) || 0) + 1);
}

export function trackedRequestIsCurrent(track, key, requestId) {
  if (track.ids.get(key) !== requestId) return false;
  return track.controllers.get(key)?.signal.aborted !== true;
}

export function ownershipRequestWasCancelled(err) {
  return err?.name === "AbortError";
}

export function ownershipSaveDisabledText(review) {
  if (ownershipSavePayload(review)) {
    return ownershipSaveBinding(review) === "snapshot"
      ? "Save ownership is available for this IT Lobby product until the authorization window closes."
      : "Save ownership is available for the selected vendor.";
  }
  if (ownershipSaveBinding(review) === "selected-candidate") {
    return review?.saveDisabledReason || "Save is disabled.";
  }
  return "Save ownership is off until the IT Lobby SKU 38104 gates, a fresh production snapshot, and your confirmation are all valid.";
}
