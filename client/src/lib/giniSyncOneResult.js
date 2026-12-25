export function displayValue(value) {
  if (value == null || value === "") return "—";
  const text = String(value);
  if (text === "undefined" || text === "null" || text === "NaN") return "—";
  return text;
}

export function moneyValue(value) {
  if (value == null || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return number.toLocaleString("en-IQ");
}

export function resolveSyncOneOperation(result, preview) {
  return result?.operation || result?.attempt?.operation || preview?.operation || "";
}

export function isVerifiedSyncOneSuccess(result) {
  return result?.status === "verified_success" && result?.verified !== false;
}

export function syncOneResultTitle(result, preview, t) {
  if (!isVerifiedSyncOneSuccess(result)) return t.giniSyncOneResult;
  const operation = resolveSyncOneOperation(result, preview);
  if (operation === "create_variants") return t.giniSyncOneCreatedWithVariantsSuccess;
  if (operation === "update_variants") return t.giniSyncOneUpdatedWithVariantsSuccess;
  if (operation === "create_new") return t.giniSyncOneCreatedSuccess;
  return t.giniSyncOneUpdatedSuccess;
}

export function syncOneVariantCount(result, preview) {
  if (Number.isFinite(Number(result?.variantCount))) return Number(result.variantCount);
  const evidenceCount = result?.attempt?.verificationEvidence?.checks?.variants?.length;
  if (Number.isFinite(Number(evidenceCount))) return Number(evidenceCount);
  if (Array.isArray(preview?.variants)) return preview.variants.length;
  if (Number.isFinite(Number(preview?.confirmation?.variantCount))) return Number(preview.confirmation.variantCount);
  return null;
}

export function confirmationSummary(preview, t) {
  const confirmation = preview?.confirmation;
  if (!confirmation) return "";
  if (preview.operation === "update_variants") {
    return [
      displayValue(confirmation.merchantName),
      displayValue(confirmation.brownstoreName),
      displayValue(confirmation.remoteProductId),
      displayValue(confirmation.sku),
      displayValue(confirmation.variantCount),
      `${moneyValue(confirmation.currentPrice)} → ${moneyValue(confirmation.proposedPrice)}`,
      `${moneyValue(confirmation.currentStock)} → ${moneyValue(confirmation.proposedStock)}`,
    ].join(" · ");
  }
  if (preview.operation === "create_variants") {
    const minPrice = confirmation.variantMinPrice ?? confirmation.parentPrice;
    const maxPrice = confirmation.variantMaxPrice ?? confirmation.parentPrice;
    const priceText =
      minPrice == null && maxPrice == null
        ? "—"
        : Number(minPrice) === Number(maxPrice)
          ? moneyValue(minPrice)
          : `${moneyValue(minPrice)}–${moneyValue(maxPrice)}`;
    return [
      displayValue(confirmation.merchantName),
      displayValue(confirmation.merchantId),
      displayValue(confirmation.sku),
      displayValue(confirmation.variantCount),
      priceText,
      displayValue(confirmation.totalStock),
      confirmation.hidden === false ? displayValue(confirmation.visibility) : t.giniSyncOneHidden,
    ].join(" · ");
  }
  if (preview.operation === "create_new") {
    return [
      displayValue(confirmation.merchantName),
      displayValue(confirmation.merchantId),
      displayValue(confirmation.sku),
      moneyValue(confirmation.price),
      displayValue(confirmation.quantity),
      displayValue(confirmation.imageCount),
      t.giniSyncOneHidden,
    ].join(" · ");
  }
  return [
    displayValue(confirmation.merchantName),
    displayValue(confirmation.brownstoreName),
    displayValue(confirmation.remoteProductId),
    displayValue(confirmation.sku),
    `${moneyValue(confirmation.currentPrice)} → ${moneyValue(confirmation.proposedPrice)}`,
    `${moneyValue(confirmation.currentStock)} → ${moneyValue(confirmation.proposedStock)}`,
  ].join(" · ");
}

export function containsUndefinedRender(text) {
  return /\bundefined\b|\bnull\b|\bNaN\b/.test(String(text || ""));
}

export function attemptHistoryStatus(attempt, t) {
  const status = attempt?.displayStatus || attempt?.requestStatus || "";
  if (status === "completed") return t.giniSyncOneHistoryCompleted;
  if (status === "consumed") return t.giniSyncOneHistoryConsumed;
  if (status === "expired") return t.giniSyncOneHistoryExpired;
  return displayValue(status);
}

export function isAttemptConfirmable(attempt) {
  return (
    attempt?.confirmable === true &&
    attempt?.consumed !== true &&
    attempt?.expired !== true &&
    attempt?.requestStatus === "ready_for_confirmation"
  );
}
