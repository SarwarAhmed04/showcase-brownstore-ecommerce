/**
 * Local dry-run preview for a future price/stock update.
 * It classifies with the existing eligibility function and never sends,
 * stores a preview, or turns a write gate on. A preview fingerprint is not a PUT.
 */
import { createHash } from "node:crypto";
import { isBlockedCreatePilot } from "../services/giniSkuCreate.js";
import { classifyGiniPriceStockEligibility, priceStockEligibilityAuthorizesWrites } from "./giniPriceStockEligibility.js";
import { GINI_CHANGED_PREVIEW_TTL_MS, GINI_CHANGED_SYNC_FIELDS, giniPartialUpdateKeys } from "./giniProductUpdateContract.js";
import { priceStockWriteGateEnabled } from "./giniPriceStockReconcile.js";
import { giniPayloadHash } from "./giniSyncEvaluate.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const PRICE_STOCK_PREVIEW_TTL_MS = GINI_CHANGED_PREVIEW_TTL_MS;
export const PREVIEW_DELTA_CLASSES = Object.freeze(["PRICE_DELTA", "QUANTITY_DELTA", "PRICE_AND_QUANTITY_DELTA"]);
const UNAVAILABLE = Object.freeze(["commission", "audit", "result", "ownership", "catalogBlock"]);

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = stable(value[key]);
  return out;
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function whole(value) {
  if (typeof value === "boolean" || value == null || value === "") return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function text(value) {
  return String(value ?? "").trim();
}

function unique(values) {
  return [...new Set((values || []).map((item) => text(item)).filter(Boolean))].sort();
}

function envelope(fields) {
  return Object.freeze({
    mode: "unified_gini_dry_run_preview",
    readOnly: true,
    previewOnly: true,
    authorizesPut: false,
    authorizesWrite: false,
    authorizesUpdate: false,
    authorizesRetry: false,
    automaticRetry: false,
    persisted: false,
    putsAuthorized: 0,
    latchesAuthorizeWrite: false,
    createPinAuthorizesWrite: false,
    pilotApprovalAuthorizesWrite: false,
    writeGatesChanged: false,
    ...fields,
  });
}

function refusedBatch(code) {
  return envelope({
    refused: true,
    code,
    updateEligible: 0,
    previewCount: 0,
    previews: Object.freeze([]),
  });
}

function valuesOf(confirmed, proposed) {
  const oldPrice = whole(confirmed?.price);
  const oldQuantity = whole(confirmed?.quantity);
  return Object.freeze({
    price: Object.freeze({ old: oldPrice, proposed: whole(proposed?.price) ?? oldPrice }),
    quantity: Object.freeze({ old: oldQuantity, proposed: whole(proposed?.quantity) ?? oldQuantity }),
  });
}

function partialBody(classified) {
  const raw = text(classified?.proposedRawBody);
  if (!raw) return "";
  try {
    const keys = giniPartialUpdateKeys(raw);
    if (keys.some((key) => !GINI_CHANGED_SYNC_FIELDS.includes(key))) return "";
    return raw;
  } catch {
    return "";
  }
}

function ownershipIds(input) {
  if (!Array.isArray(input?.duplicateProductIds)) return Object.freeze([]);
  return Object.freeze(unique(input.duplicateProductIds));
}

function unavailableEvidence(input) {
  const listed = Array.isArray(input?.unavailableEvidence) ? input.unavailableEvidence : [];
  return Object.freeze(unique(listed).filter((name) => UNAVAILABLE.includes(name)));
}

function remoteTimestamp(found) {
  const parsed = Date.parse(found?.verifiedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

function freshRemote(input, classified, now) {
  if (input?.remoteVerification !== "fresh_remote") return { ok: false, code: "remote_identity_unverified" };
  const found = input?.found;
  if (!found || typeof found !== "object" || found.verified !== true) return { ok: false, code: "remote_identity_unverified" };
  const verifiedAt = remoteTimestamp(found);
  if (verifiedAt == null || verifiedAt > now || now - verifiedAt > PRICE_STOCK_PREVIEW_TTL_MS) {
    return { ok: false, code: "remote_evidence_stale" };
  }
  const stored = text(input?.confirmed?.giniProductId || classified?.giniProductId);
  const observed = text(found.giniProductId || found.id);
  if (!stored || !observed || stored !== observed) return { ok: false, code: "remote_identity_mismatch" };
  if (giniSkuKey(found.sku) !== giniSkuKey(classified?.sku)) return { ok: false, code: "remote_identity_mismatch" };
  if (found.exists === false || found.state === "absent" || found.state === "uncertain" || found.error) {
    return { ok: false, code: "remote_identity_unverified" };
  }
  if (found.priceKnown === false || found.quantityKnown === false) return { ok: false, code: "remote_baseline_unverified" };
  if (whole(found.price) !== whole(input?.confirmed?.price) || whole(found.quantity) !== whole(input?.confirmed?.quantity)) {
    return { ok: false, code: "remote_baseline_mismatch" };
  }
  return { ok: true, code: "", verifiedAt };
}

function ownershipBinding(input) {
  const row = input?.ownershipBinding && typeof input.ownershipBinding === "object" ? input.ownershipBinding : {};
  const version = row.ownershipVersion;
  return {
    merchantId: text(row.merchantId),
    skuKey: giniSkuKey(row.skuKey || row.sku || input?.sku),
    ownerProductId: text(row.ownerProductId),
    ownerVendorId: text(row.ownerVendorId),
    candidateFingerprint: text(row.candidateFingerprint),
    ownershipVersion: Number.isInteger(version) ? version : null,
  };
}

function boundMaterial(input, classified, values, body, remote, evidence, issuedAt, expiresAt) {
  const productId = text(classified?.productId || input?.productId);
  return {
    productId,
    sku: text(classified?.sku || input?.sku),
    giniProductId: text(input?.confirmed?.giniProductId || classified?.giniProductId),
    observedGiniProductId: text(classified?.observedGiniProductId),
    values,
    partialPutBody: body,
    ownership: ownershipIds(input),
    ownershipBinding: ownershipBinding(input),
    sourceState: {
      classification: classified?.classification || "",
      code: classified?.code || "",
      remoteVerification: text(input?.remoteVerification),
      remoteVerifiedAt: remote.verifiedAt,
      confirmedHash: text(input?.confirmed?.payloadHash),
      currentHash: giniPayloadHash(input?.currentPayload),
      unavailableEvidence: evidence,
    },
    issuedAt,
    expiresAt,
  };
}

function itemPreview(input, classified, now) {
  const issuedAt = new Date(now).toISOString();
  const expiresAt = new Date(now + PRICE_STOCK_PREVIEW_TTL_MS).toISOString();
  const proposed = classified?.proposedPartialUpdate || null;
  const values = valuesOf(input?.confirmed, proposed);
  const body = partialBody(classified);
  const evidence = unavailableEvidence(input);
  const blockedPilot = isBlockedCreatePilot(classified?.sku, classified?.productId);
  const remote = blockedPilot ? { ok: false, code: "create_pilot_refused", verifiedAt: null } : freshRemote(input, classified, now);
  const productId = text(classified?.productId || input?.productId);
  const owners = ownershipIds(input);
  const ownershipUnresolved = owners.length !== 1 || owners[0] !== productId;
  const delta = PREVIEW_DELTA_CLASSES.includes(classified?.classification);
  let refusal = "";
  if (blockedPilot) refusal = "create_pilot_refused";
  else if (evidence.length) refusal = "evidence_unavailable";
  else if (!delta) refusal = classified?.code || classified?.classification || "preview_refused";
  else if (ownershipUnresolved) refusal = "ownership_unverified";
  else if (!remote.ok) refusal = remote.code;
  else if (!body) refusal = "partial_body_rejected";
  else if (priceStockEligibilityAuthorizesWrites() !== false) refusal = "write_authorization_rejected";
  const updateEligible = refusal === "";
  const bound = boundMaterial(input, classified, values, body, remote, evidence, issuedAt, expiresAt);
  const fingerprint = digest(bound);
  return envelope({
    refused: updateEligible === false,
    code: updateEligible ? "preview_ready" : refusal,
    updateEligible,
    classification: classified?.classification || "UNCERTAIN",
    classifierCode: classified?.code || "",
    reason: classified?.reason || "",
    sku: bound.sku,
    productId: bound.productId,
    giniProductId: bound.giniProductId,
    values,
    partialPutBody: body,
    fingerprint,
    issuedAt,
    expiresAt,
    ttlMs: PRICE_STOCK_PREVIEW_TTL_MS,
    bound: Object.freeze(stable(bound)),
  });
}

export function previewGiniPriceStockChange(input, options = {}) {
  if (priceStockWriteGateEnabled(options.env || {})) return refusedBatch("write_gates_enabled");
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const before = input && typeof input === "object" ? input : {};
  const classified = classifyGiniPriceStockEligibility(before);
  if (classified?.code === "create_pilot_refused") {
    return itemPreview({ sku: before.sku, productId: before.productId, duplicateProductIds: before.duplicateProductIds }, classified, now);
  }
  return itemPreview(before, classified, now);
}

export function previewGiniPriceStockBatch(items, options = {}) {
  if (priceStockWriteGateEnabled(options.env || {})) return refusedBatch("write_gates_enabled");
  const previews = (Array.isArray(items) ? items : []).map((item) => previewGiniPriceStockChange(item, options));
  const updateEligible = previews.filter((item) => item.updateEligible === true).length;
  return envelope({
    refused: updateEligible !== previews.length,
    code: updateEligible === previews.length && previews.length > 0 ? "preview_ready" : "preview_refused",
    updateEligible,
    previewCount: previews.length,
    previews: Object.freeze(previews),
  });
}

function countOf(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/** Aggregate limited reports have no per-product evidence, so none become update previews. */
export function previewFromLimitedReconciliation(report) {
  const limited = report?.mode === "limited_verify_reconciliation";
  return envelope({
    refused: true,
    code: limited ? "evidence_unavailable" : "limited_report_required",
    source: "limited_verify_reconciliation",
    updateEligible: 0,
    previewCount: 0,
    previews: Object.freeze([]),
    acknowledged: Object.freeze({
      productCount: countOf(report?.productCount),
      storedGiniLinks: countOf(report?.storedLinks?.withGiniProductId),
      duplicateSkuKeys: countOf(report?.catalog?.duplicateSkuKeyCount),
      productsInDuplicateSkuKeys: countOf(report?.catalog?.productsInDuplicateSkuKeys),
      completeGiniMappings: countOf(report?.mappings?.giniWithCategoryAndSubcategory),
    }),
  });
}

export function verifyPriceStockPreview(issued, presented, now = Date.now()) {
  const base = {
    authorizesPut: false,
    authorizesWrite: false,
    automaticRetry: false,
    persisted: false,
    putsAuthorized: 0,
  };
  if (!issued || issued.previewOnly !== true || !issued.fingerprint || !issued.bound) {
    return Object.freeze({ ...base, ok: false, code: "preview_required", updateEligible: false });
  }
  const expiresAt = Date.parse(issued.expiresAt);
  const issuedAt = Date.parse(issued.issuedAt);
  if (!Number.isFinite(expiresAt) || !Number.isFinite(issuedAt) || expiresAt - issuedAt !== PRICE_STOCK_PREVIEW_TTL_MS) {
    return Object.freeze({ ...base, ok: false, code: "preview_ttl_rejected", updateEligible: false });
  }
  if (expiresAt <= now) return Object.freeze({ ...base, ok: false, code: "preview_expired", updateEligible: false });
  if (digest(issued.bound) !== issued.fingerprint) {
    return Object.freeze({ ...base, ok: false, code: "preview_modified", updateEligible: false });
  }
  if (!presented || presented.fingerprint !== issued.fingerprint || digest(presented.bound) !== issued.fingerprint) {
    return Object.freeze({ ...base, ok: false, code: "preview_modified", updateEligible: false });
  }
  if (JSON.stringify(stable(presented.bound)) !== JSON.stringify(stable(issued.bound))) {
    return Object.freeze({ ...base, ok: false, code: "preview_modified", updateEligible: false });
  }
  return Object.freeze({
    ...base,
    ok: true,
    code: issued.updateEligible === true ? "preview_ready" : issued.code,
    updateEligible: issued.updateEligible === true,
  });
}
