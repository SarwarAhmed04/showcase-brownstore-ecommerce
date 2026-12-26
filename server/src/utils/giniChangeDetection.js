import crypto from "node:crypto";

export const LOCALLY_UNCHANGED = "LOCALLY_UNCHANGED";

export const CHANGED_ELIGIBLE_ACTIONS = [
  "READY_TO_CREATE_SIMPLE",
  "READY_TO_UPDATE_SIMPLE",
  "READY_TO_CREATE_COLOR_VARIANTS",
  "READY_TO_UPDATE_COLOR_VARIANTS",
  "READY_TO_CREATE_SIZE_VARIANTS",
  "READY_TO_UPDATE_SIZE_VARIANTS",
  "READY_TO_CREATE_COLOR_SIZE_VARIANTS",
  "READY_TO_UPDATE_COLOR_SIZE_VARIANTS",
];

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function sortedSkus(values = []) {
  return [...new Set((values || []).map((value) => String(value || "").trim()).filter(Boolean))].sort();
}

export function variantOutboundRows(result = {}) {
  const rows = result.variantPreview?.rows || [];
  return rows
    .map((row) => ({
      sku: String(row.approvedSku || "").trim(),
      price: row.finalPrice ?? null,
      stock: row.stock ?? null,
      color: String(row.mappedColor || "").trim(),
      size: String(row.mappedSize || "").trim(),
    }))
    .sort((left, right) => left.sku.localeCompare(right.sku) || left.color.localeCompare(right.color));
}

export function outboundFingerprint(result = {}, context = {}) {
  return fingerprintOf({
    sku: String(result.sku || "").trim(),
    productType: String(result.productType || "simple"),
    proposedPrice: result.proposedPrice ?? null,
    proposedStock: result.proposedStock ?? null,
    commissionPercentage: Number(result.commissionPercentage || 0),
    commissionRevisionStamp: String(context.commissionRevisionStamp || result.freshness?.commissionRuleState || ""),
    mappingRevisionStamp: String(context.mappingRevisionStamp || result.freshness?.vendorMappingRevision || ""),
    variants: variantOutboundRows(result),
  });
}

export function snapshotVariantSkus(result = {}) {
  return sortedSkus((result.variantPreview?.rows || []).map((row) => row.approvedSku));
}

export function isStructuralChange(snapshot, result = {}) {
  if (!snapshot) return false;
  if (String(snapshot.productType || "simple") !== String(result.productType || "simple")) return true;
  if (String(snapshot.sku || "").trim() && String(snapshot.sku || "").trim() !== String(result.sku || "").trim()) {
    return true;
  }
  const previous = sortedSkus(snapshot.variantSkus || []);
  const next = snapshotVariantSkus(result);
  if (previous.length !== next.length) return true;
  return previous.some((sku, index) => sku !== next[index]);
}

export function classifyLocalChange({ result, snapshot, fingerprint, identity = null, audit = null } = {}) {
  const outbound = fingerprint || outboundFingerprint(result);
  const baselineState = snapshot?.status === "verified"
    ? "verified_snapshot"
    : identity
      ? "durable_identity"
      : audit
        ? "provisional_audit"
        : "missing_local_identity";

  if (result?.evaluationFailed) {
    return {
      changeType: "failed_evaluation",
      baselineState,
      outboundFingerprint: outbound,
      snapshotFingerprint: snapshot?.outboundFingerprint || "",
      skipRemote: true,
    };
  }
  if (result?.proposedAction === "UNSUPPORTED_OPERATION") {
    return {
      changeType: "unsupported",
      baselineState,
      outboundFingerprint: outbound,
      snapshotFingerprint: snapshot?.outboundFingerprint || "",
      skipRemote: true,
    };
  }
  if (result?.proposedAction === "BLOCKED" || result?.localEligible !== true) {
    return {
      changeType: "blocked",
      baselineState,
      outboundFingerprint: outbound,
      snapshotFingerprint: snapshot?.outboundFingerprint || "",
      skipRemote: true,
    };
  }
  if (snapshot?.status === "verified" && isStructuralChange(snapshot, result)) {
    return {
      changeType: "structural",
      baselineState: "verified_snapshot",
      outboundFingerprint: outbound,
      snapshotFingerprint: snapshot.outboundFingerprint || "",
      skipRemote: true,
      block: true,
      blocker: "structural_change_requires_review",
    };
  }
  if (snapshot?.status === "verified" && snapshot.outboundFingerprint && snapshot.outboundFingerprint === outbound) {
    return {
      changeType: "locally_unchanged",
      baselineState: "locally_unchanged",
      outboundFingerprint: outbound,
      snapshotFingerprint: snapshot.outboundFingerprint,
      skipRemote: true,
      locallyUnchanged: true,
    };
  }
  return {
    changeType: snapshot?.status === "verified" ? "changed" : "baseline_required",
    baselineState,
    outboundFingerprint: outbound,
    snapshotFingerprint: snapshot?.outboundFingerprint || "",
    skipRemote: false,
  };
}

export function classifyRemoteChange(result = {}) {
  const action = String(result.proposedAction || "");
  if (action === LOCALLY_UNCHANGED) return "locally_unchanged";
  if (action === "UP_TO_DATE") return "up_to_date";
  if (action.startsWith("READY_TO_CREATE")) return "new";
  if (action === "READY_TO_UPDATE_SIMPLE") {
    const priceChanged = result.remotePrice != null && Number(result.remotePrice) !== Number(result.proposedPrice);
    const stockChanged = result.remoteStock != null && Number(result.remoteStock) !== Number(result.proposedStock);
    if (priceChanged && stockChanged) return "price_and_stock";
    if (priceChanged) return "price";
    if (stockChanged) return "stock";
    return "changed";
  }
  if (action.startsWith("READY_TO_UPDATE")) {
    const rows = result.variantPreview?.resolvedVariants || result.variantPreview?.rows || [];
    const priceChanged = rows.some((row) => row.priceChanged || row.changed);
    const stockChanged = rows.some((row) => row.stockChanged || row.changed);
    if (priceChanged && stockChanged) return "variant_price_and_stock";
    if (priceChanged) return "variant_price";
    if (stockChanged) return "variant_stock";
    return "variant_changed";
  }
  if (action === "REMOTE_VERIFICATION_REQUIRED") return "remote_verification_required";
  if (action === "UNSUPPORTED_OPERATION") return "unsupported";
  if (action === "BLOCKED") {
    if ((result.blockers || []).includes("structural_change_requires_review")) return "structural";
    if ((result.blockers || []).includes("missing_source_product")) return "missing_source";
    return "blocked";
  }
  return result.changeType || "changed";
}

export function isChangedEligibleRow(row = {}) {
  return (
    CHANGED_ELIGIBLE_ACTIONS.includes(row.proposedAction) &&
    row.stale !== true &&
    row.evaluationFailed !== true &&
    row.remoteComplete === true
  );
}
