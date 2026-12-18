/**
 * Pure SKU ownership decisions for one Gini merchant.
 * This module does not connect, save, send, create indexes, or authorize sync.
 * Product.createdBy._id is the vendor id: mapIbsherProduct copies the IBSHER
 * catalog createdBy object, and productScopeIds, catalog blocks, the admin
 * vendor filter, and variant ownership all read that _id. createdBy.name is display only.
 */
import crypto from "crypto";
import { entityId } from "./platformEligibility.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";

export const OWNERSHIP_SAVE_ENABLED = false;
export const OWNERSHIP_INDEXES_READY = false;

export const OWNERSHIP_RELATIONSHIPS = Object.freeze([
  "duplicate_listing",
  "distinct_products",
  "variant_family",
]);

export const OWNERSHIP_SEND_KINDS = Object.freeze([
  "create",
  "price",
  "stock",
  "image",
  "resync",
  "bulk",
  "variant",
]);

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MERCHANT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const CLOSED = Object.freeze({
  ownershipOnly: true,
  syncEligible: false,
  eligibilityChecked: false,
  authorizesWrite: false,
  authorizesSend: false,
  authorizesRetry: false,
  authorizesPut: false,
  transfersRemoteProductId: false,
  deletesRemoteProduct: false,
  recreatesRemoteProduct: false,
  publishesProduct: false,
  changesWriteGates: false,
  bypassesPilotRestrictions: false,
  writes: 0,
  indexesCreated: false,
  collectionsCreated: false,
  saveEnabled: false,
  executed: false,
});

export function productVendorId(product) {
  const createdBy = product?.createdBy;
  if (createdBy == null || typeof createdBy !== "object" || Array.isArray(createdBy)) return "";
  if (createdBy._id == null || createdBy._id === "") return "";
  return safeId(entityId({ _id: createdBy._id }));
}

export function ownershipLockKey(merchantId, sku) {
  const merchant = cleanMerchant(merchantId);
  const skuKey = giniSkuKey(sku);
  if (!merchant.ok || !skuKey) return "";
  return `${merchant.value}\0${skuKey}`;
}

export function ownershipCandidateFingerprint(merchantId, skuKey, candidates) {
  const rows = [...(candidates || [])]
    .map((row) => ({
      productId: String(row?.productId || ""),
      vendorId: String(row?.vendorId || ""),
      giniProductId: String(row?.giniProductId || ""),
    }))
    .sort(compareCandidates);
  return crypto.createHash("sha256").update(JSON.stringify({
    merchantId: String(merchantId || ""),
    skuKey: String(skuKey || ""),
    candidates: rows,
  })).digest("hex");
}

export function resolveGiniSkuOwnership({
  merchantId = "",
  sku = "",
  products = [],
  remoteByProductId = null,
  ownership = null,
  productId = "",
} = {}) {
  const merchant = cleanMerchant(merchantId);
  const skuKey = giniSkuKey(sku);
  if (!merchant.ok) return decision({ merchantId: "", skuKey, code: merchant.code, products: [] });
  if (!skuKey) return decision({ merchantId: merchant.value, skuKey: "", code: "sku_required", products: [] });

  const source = Array.isArray(products) ? products : [];
  const normalized = [];
  let vendorConflict = false;
  let suppliedRemoteConflict = false;
  for (const row of source) {
    const candidate = asCandidate(row, remoteByProductId);
    if (candidate.skuKey !== skuKey) continue;
    if (candidate.vendorConflict) vendorConflict = true;
    if (candidate.remoteConflict) suppliedRemoteConflict = true;
    normalized.push(candidate);
  }
  if (vendorConflict) {
    return blockedGroup(merchant.value, skuKey, normalized, { code: "vendor_identity_mismatch", ownershipRequired: true });
  }
  if (suppliedRemoteConflict) {
    return blockedGroup(merchant.value, skuKey, normalized, {
      code: "remote_link_conflict",
      ownershipRequired: true,
      remoteLinkConflict: true,
      manualReconciliationRequired: true,
    });
  }

  if (new Set(normalized.map((row) => row.productId).filter(Boolean)).size !== normalized.filter((row) => row.productId).length) {
    return blockedGroup(merchant.value, skuKey, normalized, { code: "candidate_not_unique", ownershipRequired: true });
  }

  const fingerprint = ownershipCandidateFingerprint(merchant.value, skuKey, normalized);
  const preservedRemoteIds = normalized
    .filter((row) => row.giniProductId)
    .map((row) => ({ productId: row.productId, giniProductId: row.giniProductId }));
  const record = ownershipInScope(ownership, merchant.value, skuKey);
  const requested = String(productId || "").trim();

  if (normalized.length < 2 && !record) {
    const only = normalized[0] || null;
    const passes = Boolean(only) && (!requested || requested === only.productId);
    return decision({
      merchantId: merchant.value,
      skuKey,
      code: only ? "unique_sku" : "sku_not_in_candidates",
      ownershipRequired: false,
      version: 0,
      candidateFingerprint: fingerprint,
      passesOwnership: passes,
      admittedProductId: only ? only.productId : "",
      ownerProductId: "",
      ownerVendorId: "",
      products: normalized.map((row) => productDecision(row, passes && row.productId === only.productId, only ? "unique_sku" : "sku_not_in_candidates")),
      blockedProductIds: passes || !only ? [] : [only.productId],
      preservedRemoteIds,
    });
  }

  if (normalized.some((row) => !row.productId || !row.vendorId)) {
    return blockedGroup(merchant.value, skuKey, normalized, {
      code: normalized.some((row) => !row.productId) ? "candidate_identity_incomplete" : "vendor_identity_missing",
      candidateFingerprint: fingerprint,
      preservedRemoteIds,
      ownershipRequired: true,
    });
  }

  if (record) {
    const shape = recordShape(record);
    if (!shape.ok) {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "invalid_ownership",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
      });
    }
    if (!sameCandidates(shape.candidates, normalized) || shape.candidateFingerprint !== fingerprint) {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "stale_candidate_set",
        stale: true,
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
        ownerProductId: shape.ownerProductId,
        ownerVendorId: shape.ownerVendorId,
      });
    }
    if (shape.relationship === "distinct_products") {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "distinct_products",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
        remoteLinkConflict: remoteLinksConflict(normalized, ""),
        manualReconciliationRequired: remoteLinksConflict(normalized, ""),
      });
    }
    if (shape.relationship === "variant_family" || shape.status === "variant_deferred") {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "variant_family",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: "variant_family",
        version: shape.version,
        remoteLinkConflict: remoteLinksConflict(normalized, ""),
        manualReconciliationRequired: remoteLinksConflict(normalized, ""),
      });
    }
    if (shape.status === "conflict") {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "ownership_conflict",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
        ownerProductId: shape.ownerProductId,
        ownerVendorId: shape.ownerVendorId,
        remoteLinkConflict: remoteLinksConflict(normalized, ""),
        manualReconciliationRequired: true,
      });
    }
    if (remoteLinksConflict(normalized, shape.status === "selected" ? shape.ownerProductId : "")) {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "remote_link_conflict",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
        ownerProductId: shape.ownerProductId,
        ownerVendorId: shape.ownerVendorId,
        remoteLinkConflict: true,
        manualReconciliationRequired: true,
      });
    }
    if (shape.status !== "selected") {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "missing_owner",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
      });
    }
    const owner = normalized.find((row) => row.productId === shape.ownerProductId);
    if (!owner) {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "candidate_not_in_group",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
        ownerProductId: shape.ownerProductId,
        ownerVendorId: shape.ownerVendorId,
      });
    }
    if (owner.vendorId !== shape.ownerVendorId) {
      return blockedGroup(merchant.value, skuKey, normalized, {
        code: "vendor_identity_mismatch",
        candidateFingerprint: fingerprint,
        preservedRemoteIds,
        relationship: shape.relationship,
        version: shape.version,
        ownerProductId: shape.ownerProductId,
        ownerVendorId: shape.ownerVendorId,
      });
    }
    const queriedIsOwner = !requested || requested === owner.productId;
    return decision({
      merchantId: merchant.value,
      skuKey,
      code: requested && requested !== owner.productId ? "not_owner" : "owner_selected",
      ownershipRequired: true,
      relationship: shape.relationship,
      version: shape.version,
      candidateFingerprint: fingerprint,
      passesOwnership: queriedIsOwner,
      admittedProductId: owner.productId,
      ownerProductId: owner.productId,
      ownerVendorId: owner.vendorId,
      products: normalized.map((row) => productDecision(row, row.productId === owner.productId, row.productId === owner.productId ? "owner_selected" : "not_owner")),
      blockedProductIds: normalized.filter((row) => row.productId !== owner.productId).map((row) => row.productId),
      preservedRemoteIds,
    });
  }

  if (remoteLinksConflict(normalized, "")) {
    return blockedGroup(merchant.value, skuKey, normalized, {
      code: "remote_link_conflict",
      candidateFingerprint: fingerprint,
      preservedRemoteIds,
      remoteLinkConflict: true,
      manualReconciliationRequired: true,
    });
  }

  return blockedGroup(merchant.value, skuKey, normalized, {
    code: "missing_owner",
    candidateFingerprint: fingerprint,
    preservedRemoteIds,
  });
}

export function ownershipPreviewBinding(resolution) {
  return Object.freeze({
    merchantId: String(resolution?.merchantId || ""),
    skuKey: String(resolution?.skuKey || ""),
    version: Number.isInteger(resolution?.version) ? resolution.version : 0,
    candidateFingerprint: String(resolution?.candidateFingerprint || ""),
    ownerProductId: String(resolution?.ownerProductId || ""),
    ownerVendorId: String(resolution?.ownerVendorId || ""),
    admittedProductId: String(resolution?.admittedProductId || ""),
  });
}

export function verifyOwnershipBinding(resolution, bound) {
  const current = ownershipPreviewBinding(resolution);
  const presented = bound && typeof bound === "object" ? bound : null;
  const closed = {
    valid: false,
    passesOwnership: false,
    syncEligible: false,
    authorizesWrite: false,
    authorizesSend: false,
    authorizesPut: false,
  };
  if (!presented || presented.merchantId !== current.merchantId || presented.skuKey !== current.skuKey) {
    return { ...closed, code: "stale_ownership_binding" };
  }
  if (presented.version !== current.version) return { ...closed, code: "stale_ownership_version" };
  if (presented.candidateFingerprint !== current.candidateFingerprint) return { ...closed, code: "stale_candidate_set" };
  if (presented.ownerProductId !== current.ownerProductId || presented.ownerVendorId !== current.ownerVendorId) {
    return { ...closed, code: "stale_ownership_version" };
  }
  return {
    valid: resolution?.passesOwnership === true,
    code: resolution?.code || "missing_owner",
    passesOwnership: resolution?.passesOwnership === true,
    syncEligible: false,
    authorizesWrite: false,
    authorizesSend: false,
    authorizesPut: false,
  };
}

/**
 * Reads a hello result the caller already has. It does not open a session or start a transaction.
 * Support requires a replica set, a session timeout, wire version 7 or newer, and a primary.
 */
export function assessOwnershipTransactionSupport(hello) {
  const supported = transactionSupported(hello);
  return Object.freeze({
    supported,
    started: false,
    writes: 0,
    code: supported ? "transaction_supported" : "transaction_unsupported",
  });
}

export function assessOwnershipSavePreconditions({
  hello = null,
  activeSends = null,
  merchantId = "",
  sku = "",
  expectedVersion = null,
  ownership = null,
  products = [],
  remoteByProductId = null,
} = {}) {
  const transaction = assessOwnershipTransactionSupport(hello);
  const resolution = resolveGiniSkuOwnership({ merchantId, sku, products, remoteByProductId, ownership });
  const send = classifyActiveSends(activeSends, merchantId, resolution.skuKey);
  const versionCurrent = ownershipInScope(ownership, resolution.merchantId, resolution.skuKey)
    ? expectedVersion === resolution.version
    : expectedVersion === 0 && resolution.version === 0;
  const candidatesCurrent = resolution.code !== "stale_candidate_set" && resolution.code !== "invalid_ownership";
  let code = "save_not_enabled";
  if (!transaction.supported) code = "transaction_unsupported";
  else if (!send.clear) code = send.code;
  else if (!versionCurrent) code = "stale_ownership_version";
  else if (!candidatesCurrent) code = resolution.code;
  const preconditionsMet = transaction.supported && send.clear && versionCurrent && candidatesCurrent;
  return Object.freeze({
    ...CLOSED,
    preconditionsMet,
    transactionReady: transaction.supported,
    sendClear: send.clear,
    versionCurrent,
    candidatesCurrent,
    code: preconditionsMet ? "save_not_enabled" : code,
    merchantId: resolution.merchantId,
    skuKey: resolution.skuKey,
    version: resolution.version,
    lockKey: ownershipLockKey(resolution.merchantId, resolution.skuKey),
  });
}

export function assessOwnershipSendGate({
  merchantId = "",
  sku = "",
  ownershipMutation = null,
} = {}) {
  const merchant = cleanMerchant(merchantId);
  const skuKey = giniSkuKey(sku);
  if (!merchant.ok || !skuKey) {
    return Object.freeze({
      ...CLOSED,
      blocked: true,
      sendStarted: false,
      code: merchant.ok ? "sku_required" : merchant.code,
      lockKey: "",
    });
  }
  if (!ownershipMutation || typeof ownershipMutation !== "object") {
    return Object.freeze({
      ...CLOSED,
      blocked: true,
      sendStarted: false,
      code: "ownership_mutation_unverified",
      lockKey: ownershipLockKey(merchant.value, skuKey),
    });
  }
  const active = mutationBlocks(ownershipMutation, merchant.value, skuKey);
  return Object.freeze({
    ...CLOSED,
    blocked: active,
    sendStarted: false,
    code: active ? "ownership_mutation_in_progress" : "ownership_send_not_enabled",
    lockKey: ownershipLockKey(merchant.value, skuKey),
  });
}

export function planOwnershipAudit(input = {}) {
  if (input?.operation === "update" || input?.operation === "delete" || input?.operation === "replace") {
    return Object.freeze({ accepted: false, appendOnly: true, saved: false, writes: 0, code: "audit_append_only", document: null });
  }
  const merchant = cleanMerchant(input.merchantId);
  const skuKey = giniSkuKey(input.skuKey || input.sku);
  const version = input.version;
  const action = String(input.action || "");
  const relationship = String(input.relationship || "");
  const administratorId = safeId(input.administratorId);
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const fingerprint = String(input.candidateFingerprint || "");
  const valid = merchant.ok
    && skuKey
    && Number.isInteger(version)
    && version >= 1
    && ["classify", "select", "conflict", "clear"].includes(action)
    && OWNERSHIP_RELATIONSHIPS.includes(relationship)
    && administratorId
    && candidates.length >= 2
    && /^[a-f0-9]{64}$/.test(fingerprint);
  if (!valid) {
    return Object.freeze({ accepted: false, appendOnly: true, saved: false, writes: 0, code: "invalid_audit", document: null });
  }
  return Object.freeze({
    accepted: true,
    appendOnly: true,
    saved: false,
    writes: 0,
    updates: 0,
    deletes: 0,
    code: "audit_planned",
    document: Object.freeze({
      merchantId: merchant.value,
      skuKey,
      version,
      action,
      relationship,
      status: "recorded",
      ownerProductId: safeId(input.ownerProductId),
      ownerVendorId: safeId(input.ownerVendorId),
      previousOwnerProductId: safeId(input.previousOwnerProductId),
      previousVersion: Number.isInteger(input.previousVersion) ? input.previousVersion : 0,
      candidateFingerprint: fingerprint,
      administratorId,
      reasonCode: safeId(input.reasonCode),
    }),
  });
}

function cleanMerchant(value) {
  const merchant = String(value ?? "").trim();
  if (!merchant) return { ok: false, code: "merchant_required", value: "" };
  if (!MERCHANT_PATTERN.test(merchant)) return { ok: false, code: "merchant_rejected", value: "" };
  return { ok: true, code: "", value: merchant };
}

function safeId(value) {
  const text = String(value ?? "").trim();
  return ID_PATTERN.test(text) ? text : "";
}

function asCandidate(row, remoteByProductId) {
  const productId = safeId(row?.productId || row?._id);
  const fromCreatedBy = productVendorId(row);
  const explicit = row?.vendorId == null ? "" : safeId(row.vendorId);
  const vendorConflict = Boolean(fromCreatedBy && explicit && fromCreatedBy !== explicit);
  const vendorId = fromCreatedBy || explicit;
  const mapped = remoteByProductId && productId ? remoteByProductId[productId] : "";
  const fromRow = row?.giniProductId == null ? "" : safeId(row.giniProductId);
  const fromMap = mapped == null || mapped === "" ? "" : safeId(mapped);
  const remoteConflict = Boolean(fromRow && fromMap && fromRow !== fromMap) || unsafeRemote(row?.giniProductId) || unsafeRemote(mapped);
  return {
    productId,
    vendorId: vendorConflict ? "" : vendorId,
    vendorConflict,
    skuKey: giniSkuKey(row?.skuKey || row?.itemCode || row?.sku || row?.parentSku),
    giniProductId: remoteConflict ? "" : (fromRow || fromMap),
    remoteConflict,
  };
}

function unsafeRemote(value) {
  if (value == null || value === "") return false;
  return safeId(value) === "";
}

function compareCandidates(left, right) {
  return left.productId.localeCompare(right.productId)
    || left.vendorId.localeCompare(right.vendorId)
    || left.giniProductId.localeCompare(right.giniProductId);
}

function ownershipInScope(ownership, merchantId, skuKey) {
  if (!ownership || typeof ownership !== "object") return null;
  if (String(ownership.merchantId || "") !== merchantId) return null;
  if (giniSkuKey(ownership.skuKey || ownership.sku) !== skuKey) return null;
  return ownership;
}

function recordShape(record) {
  const relationship = OWNERSHIP_RELATIONSHIPS.includes(record.relationship) ? record.relationship : "";
  const status = ["unresolved", "selected", "conflict", "variant_deferred"].includes(record.status) ? record.status : "";
  const version = Number.isInteger(record.version) && record.version >= 1 ? record.version : 0;
  const candidates = Array.isArray(record.candidates)
    ? record.candidates.map((row) => ({
      productId: safeId(row?.productId),
      vendorId: safeId(row?.vendorId),
      giniProductId: row?.giniProductId == null || row.giniProductId === "" ? "" : safeId(row.giniProductId),
    }))
    : [];
  const candidateFingerprint = typeof record.candidateFingerprint === "string" ? record.candidateFingerprint : "";
  const ok = Boolean(relationship && status && version && candidates.length >= 2 && /^[a-f0-9]{64}$/.test(candidateFingerprint));
  return {
    ok,
    relationship,
    status,
    version,
    candidates,
    candidateFingerprint,
    ownerProductId: safeId(record.ownerProductId),
    ownerVendorId: safeId(record.ownerVendorId),
  };
}

function sameCandidates(stored, current) {
  if (!Array.isArray(stored) || stored.length !== current.length) return false;
  const left = stored.map(candidateIdentity).sort();
  const right = current.map(candidateIdentity).sort();
  return left.every((value, index) => value === right[index]);
}

function candidateIdentity(row) {
  return `${row.productId}\0${row.vendorId}\0${row.giniProductId || ""}`;
}

function remoteLinksConflict(candidates, ownerProductId) {
  const linked = candidates.filter((row) => row.giniProductId);
  if (linked.length > 1) return true;
  if (linked.length === 1 && ownerProductId && linked[0].productId !== ownerProductId) return true;
  return false;
}

function productDecision(row, passesOwnership, code) {
  return Object.freeze({
    productId: row.productId,
    vendorId: row.vendorId,
    giniProductId: row.giniProductId,
    passesOwnership: passesOwnership === true,
    code,
  });
}

function blockedGroup(merchantId, skuKey, candidates, fields) {
  return decision({
    merchantId,
    skuKey,
    ownershipRequired: fields.ownershipRequired !== false,
    passesOwnership: false,
    admittedProductId: "",
    products: candidates.map((row) => productDecision(row, false, fields.code)),
    blockedProductIds: candidates.map((row) => row.productId).filter(Boolean),
    ...fields,
  });
}

function decision(fields) {
  const products = Object.freeze([...(fields.products || [])]);
  const requestedPasses = fields.passesOwnership === true;
  return Object.freeze({
    ...CLOSED,
    merchantId: fields.merchantId || "",
    skuKey: fields.skuKey || "",
    ownershipRequired: fields.ownershipRequired === true,
    relationship: fields.relationship || "",
    version: Number.isInteger(fields.version) ? fields.version : 0,
    candidateFingerprint: fields.candidateFingerprint || "",
    passesOwnership: requestedPasses,
    ownerProductId: fields.ownerProductId || "",
    ownerVendorId: fields.ownerVendorId || "",
    admittedProductId: fields.admittedProductId || "",
    blockedProductIds: Object.freeze([...(fields.blockedProductIds || [])]),
    products,
    code: fields.code || "missing_owner",
    stale: fields.stale === true,
    remoteLinkConflict: fields.remoteLinkConflict === true,
    manualReconciliationRequired: fields.manualReconciliationRequired === true,
    preservedRemoteIds: Object.freeze((fields.preservedRemoteIds || []).map((row) => Object.freeze({
      productId: row.productId,
      giniProductId: row.giniProductId,
    }))),
  });
}

function transactionSupported(hello) {
  if (!hello || typeof hello !== "object" || hello.standalone === true) return false;
  const setName = String(hello.setName || "");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(setName)) return false;
  const sessions = Number(hello.logicalSessionTimeoutMinutes);
  const wire = Number(hello.maxWireVersion);
  const primary = hello.isWritablePrimary === true || hello.primaryPresent === true;
  return Number.isFinite(sessions) && sessions > 0 && Number.isInteger(wire) && wire >= 7 && primary;
}

function classifyActiveSends(activeSends, merchantId, skuKey) {
  if (!Array.isArray(activeSends) || activeSends.some((row) => !row || typeof row !== "object")) {
    return { clear: false, code: "ownership_send_unverified" };
  }
  const blocked = activeSends.some((row) => sendBlocks(row, merchantId, skuKey));
  return { clear: !blocked, code: blocked ? "ownership_send_in_progress" : "send_clear" };
}

function sendBlocks(row, merchantId, skuKey) {
  const rowSku = giniSkuKey(row.skuKey || row.sku);
  if (!rowSku || rowSku !== skuKey || row.active === false) return false;
  const rowMerchant = typeof row.merchantId === "string" ? row.merchantId.trim() : "";
  if (!rowMerchant) return true;
  return rowMerchant === merchantId;
}

function mutationBlocks(row, merchantId, skuKey) {
  const rowSku = giniSkuKey(row.skuKey || row.sku);
  if (!rowSku || rowSku !== skuKey || row.active === false) return false;
  const rowMerchant = typeof row.merchantId === "string" ? row.merchantId.trim() : "";
  if (!rowMerchant) return true;
  return rowMerchant === merchantId;
}
