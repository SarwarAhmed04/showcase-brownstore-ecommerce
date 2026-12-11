/**
 * Read-only plan for a future simple-product sync.
 * It does not create, update, publish, or persist anything.
 * Live create still uses the existing payload, including its current visibility.
 * Hidden creation is only the preferred future path recorded on this plan.
 * Catalog update sending and the pilot allowlist stay untouched.
 */
import { isGiniHistoricalHoldSku } from "./giniHistoricalHold.js";
import {
  explainGiniPriceQuantityChange,
  giniPartialUpdateBody,
  giniPilotReplayRefusal,
} from "./giniProductUpdateContract.js";
import { giniSkuKey, normalizeGiniItemCode } from "./giniSyncOnePlan.js";

export const INCREMENTAL_SYNC_CLASSES = Object.freeze(["NEW", "UNCHANGED", "CHANGED", "BLOCKED", "UNCERTAIN"]);
export const SUPPORTED_UPDATE_FIELDS = Object.freeze(["price", "quantity"]);
export const FUTURE_CREATE_VISIBILITY = "hidden";
export const OWNERSHIP_CONFLICT_SKU = "38104";

const FUTURE_CREATE = Object.freeze({
  visibility: FUTURE_CREATE_VISIBILITY,
  preferred: true,
  appliedToLiveCreate: false,
});

const CLOSED_SAFETY = Object.freeze({
  productionWritesEnabled: false,
  sentToGini: 0,
  persistsIdentity: false,
  persistsOwnership: false,
  retriesAutomatically: false,
  overwritesConfirmedGiniId: false,
  changesLiveCreate: false,
  authorizesCatalogUpdate: false,
  authorizesCreate: false,
  authorizesUpdate: false,
  authorizesVariantSend: false,
  authorizesOwnershipSave: false,
  authorizesPublish: false,
});

const RECOVERY = Object.freeze({
  uncertainWritesBlocked: true,
  automaticRetry: false,
  concurrentSkuUpdateAllowed: false,
});

const DUPLICATE_PROTECTION = Object.freeze({
  requiresExactSkuAbsence: true,
  honorsConfirmedGiniId: true,
  honorsExcelImport: true,
});

function unique(values) {
  return [...new Set((values || []).filter(Boolean))];
}

function imageKey(payload) {
  return JSON.stringify((payload?.images || []).map((image) => (typeof image === "string" ? image : image?.url || "")));
}

export function unresolvedPayloadFields(saved, current) {
  if (!saved || !current) return ["payload"];
  const names = [];
  if (String(saved.name || "") !== String(current.name || "")) names.push("name");
  if (String(saved.description || "") !== String(current.description || "")) names.push("description");
  if (giniSkuKey(saved.sku) !== giniSkuKey(current.sku)) names.push("sku");
  if (Number(saved.security_stock) !== Number(current.security_stock)) names.push("security_stock");
  if (String(saved.category_id ?? "") !== String(current.category_id ?? "") || String(saved.subcategory_id ?? "") !== String(current.subcategory_id ?? "")) {
    names.push("category");
  }
  if (Number(saved.is_visible) !== Number(current.is_visible)) names.push("visibility");
  if (imageKey(saved) !== imageKey(current)) names.push("images");
  return names.length ? names : ["payload"];
}

function remoteView(plan, found) {
  if (found && typeof found === "object") {
    if (found.error || found.state === "uncertain" || (found.exists !== true && found.exists !== false && found.state !== "absent" && found.state !== "present")) {
      return { state: "uncertain", id: "", sku: "" };
    }
    if (found.exists === false || found.state === "absent") return { state: "absent", id: "", sku: String(found.sku || "") };
    return {
      state: "present",
      id: String(found.giniProductId || found.id || ""),
      sku: String(found.sku || ""),
    };
  }
  if (plan?.lookupState === "absent") return { state: "absent", id: "", sku: "" };
  if (plan?.lookupState === "exists") {
    return { state: "present", id: String(plan.existingGiniProductId || ""), sku: String(plan.sku || "") };
  }
  return { state: "uncertain", id: "", sku: "" };
}

function dataBlockers(plan) {
  return unique(plan?.blockers).filter((code) => code !== "existing_gini_product");
}

function changeKind(changes, unresolved) {
  const fields = new Set((changes || []).map((change) => change.field));
  const price = fields.has("price");
  const quantity = fields.has("quantity");
  if (!price && !quantity) return unresolved ? "unsupported" : "";
  if (price && quantity) return unresolved ? "price_quantity_and_unresolved" : "price_and_quantity";
  if (price) return unresolved ? "price_and_unresolved" : "price";
  return unresolved ? "quantity_and_unresolved" : "quantity";
}

function proposalFrom(changes) {
  if (!changes?.length) return { proposedPartialUpdate: null, proposedRawBody: "" };
  const proposedPartialUpdate = {};
  for (const field of SUPPORTED_UPDATE_FIELDS) {
    const change = changes.find((item) => item.field === field);
    if (!change) continue;
    proposedPartialUpdate[field] = Number(change.new);
  }
  return {
    proposedPartialUpdate,
    proposedRawBody: giniPartialUpdateBody(changes),
  };
}

function readContext(input) {
  const plan = input?.plan || {};
  const currentPayload = input.currentPayload || plan.payloadPreview || null;
  const confirmed = input.confirmed || null;
  const storedId = String(confirmed?.giniProductId || "");
  const sku = normalizeGiniItemCode(confirmed?.sku || plan.sku || currentPayload?.sku || "");
  const remote = remoteView(plan, input.found);
  const productId = String(confirmed?.productId || plan.productId || "");
  const duplicateIds = unique([...(plan.duplicateProductIds || []), ...(input.duplicateProductIds || [])].map(String));
  const blockers = dataBlockers(plan);
  return {
    plan,
    sku,
    skuKey: giniSkuKey(sku),
    productId,
    currentPayload,
    confirmedPayload: input.confirmedPayload || null,
    storedId,
    remote,
    blockers,
    duplicateIds,
    inactive: input.inactive === true || blockers.includes("product_inactive"),
    historical: isGiniHistoricalHoldSku(sku),
    duplicateLocal: blockers.includes("duplicate_brownstore_sku") || duplicateIds.length > 1,
    variant: input.flow === "variant" || blockers.includes("gini_variant_mapping_required") || blockers.includes("variant_parent_protected"),
    openUncertainWrite: input.openUncertainWrite === true,
    updateInProgress: input.updateInProgress === true,
    identity: {
      confirmedGiniProductId: storedId,
      observedRemoteId: remote.state === "present" ? remote.id : "",
      retainedGiniProductId: storedId,
      overwriteConfirmedId: false,
      persistObservedId: false,
    },
  };
}

function envelope(ctx, fields) {
  const proposedPartialUpdate = fields.proposedPartialUpdate === undefined ? null : fields.proposedPartialUpdate;
  const unresolvedFields = fields.unresolvedFields || [];
  return {
    readOnly: true,
    writes: [],
    productId: ctx.productId,
    sku: ctx.sku,
    classification: fields.classification,
    code: fields.code || "",
    reasons: unique(fields.reasons || [fields.code]),
    changeKind: fields.changeKind || "",
    proposedPartialUpdate,
    proposedRawBody: fields.proposedRawBody || "",
    detectedChanges: fields.detectedChanges || [],
    unresolvedFields,
    unresolved: unresolvedFields.length > 0,
    fullySynchronized: fields.fullySynchronized === true,
    confirmFullHash: fields.confirmFullHash === true,
    syncConfirmation: fields.syncConfirmation || "none",
    identity: ctx.identity,
    futureCreate: FUTURE_CREATE,
    safety: CLOSED_SAFETY,
    recovery: RECOVERY,
    duplicateProtection: DUPLICATE_PROTECTION,
  };
}

function identityProblem(ctx) {
  const currentKey = giniSkuKey(ctx.currentPayload?.sku);
  if (ctx.remote.state === "uncertain") return "confirmed_send_unverified";
  if (ctx.remote.state === "absent") return "confirmed_send_missing";
  if (!ctx.remote.id) return "confirmed_send_unverified";
  if (ctx.remote.id !== ctx.storedId) return "confirmed_send_id_mismatch";
  if (ctx.remote.sku && giniSkuKey(ctx.remote.sku) !== ctx.skuKey) return "confirmed_send_sku_mismatch";
  if (currentKey && currentKey !== ctx.skuKey) return "confirmed_sku_mismatch";
  return "";
}

function evaluateMatched(ctx) {
  const confirmed = ctx.confirmed || {};
  const savedPrice = confirmed.price != null ? confirmed.price : ctx.confirmedPayload?.price;
  const savedQuantity = confirmed.quantity != null ? confirmed.quantity : ctx.confirmedPayload?.quantity;
  const explained = explainGiniPriceQuantityChange({
    savedHash: String(confirmed.payloadHash || ""),
    currentPayload: ctx.currentPayload,
    savedPrice,
    savedQuantity,
  });
  if (explained.code === "unchanged") {
    return {
      changeKind: "",
      detectedChanges: [],
      unresolvedFields: [],
      result: envelope(ctx, {
        classification: "UNCHANGED",
        code: "local_payload_hash_matches",
        fullySynchronized: true,
        confirmFullHash: true,
        syncConfirmation: "complete",
      }),
    };
  }
  if (explained.code === "confirmed_hash_missing" || explained.code === "confirmed_fields_missing") {
    return {
      changeKind: "",
      detectedChanges: [],
      unresolvedFields: [],
      result: envelope(ctx, { classification: "UNCERTAIN", code: explained.code, syncConfirmation: "unverified" }),
    };
  }
  if (explained.code === "invalid_price" || explained.code === "invalid_quantity") {
    return {
      changeKind: "",
      detectedChanges: [],
      unresolvedFields: [],
      result: envelope(ctx, { classification: "BLOCKED", code: explained.code, syncConfirmation: "blocked" }),
    };
  }
  const unresolved = explained.confirmFullHash !== true;
  const unresolvedFields = unresolved ? unresolvedPayloadFields(ctx.confirmedPayload, ctx.currentPayload) : [];
  const kind = changeKind(explained.changes, unresolvedFields.length > 0);
  const proposal = proposalFrom(explained.ok ? explained.changes : []);
  return {
    changeKind: kind,
    detectedChanges: explained.changes || [],
    unresolvedFields,
    result: envelope(ctx, {
      classification: "CHANGED",
      code: explained.code || "supported_field_change",
      reasons: unique([explained.code || "supported_field_change", ...unresolvedFields.map((field) => `unresolved_${field}`)]),
      changeKind: kind,
      detectedChanges: explained.changes || [],
      unresolvedFields,
      proposedPartialUpdate: proposal.proposedPartialUpdate,
      proposedRawBody: proposal.proposedRawBody,
      fullySynchronized: false,
      confirmFullHash: explained.confirmFullHash === true,
      syncConfirmation: unresolvedFields.length ? (proposal.proposedPartialUpdate ? "partial" : "unresolved") : "pending",
    }),
  };
}

/**
 * Classify one simple product and, when price or quantity changed, propose
 * a partial update body. The proposal is not a send authorization.
 */
export function planIncrementalSimpleSync(input = {}) {
  const ctx = readContext(input);
  ctx.confirmed = input.confirmed || null;
  if (!ctx.skuKey) {
    return envelope(ctx, { classification: "BLOCKED", code: "missing_sku", syncConfirmation: "blocked" });
  }
  if (ctx.skuKey === giniSkuKey(OWNERSHIP_CONFLICT_SKU)) {
    return envelope(ctx, {
      classification: "BLOCKED",
      code: "ownership_conflict",
      reasons: unique(["ownership_conflict", ctx.duplicateIds.length > 1 ? "duplicate_parent_sku" : ""]),
      syncConfirmation: "blocked",
    });
  }
  const replay = giniPilotReplayRefusal({
    sku: ctx.sku,
    productId: ctx.productId,
    giniProductId: ctx.storedId,
  });
  if (replay) {
    return envelope(ctx, { classification: "BLOCKED", code: replay, syncConfirmation: "blocked" });
  }
  if (ctx.variant) {
    return envelope(ctx, { classification: "BLOCKED", code: "variant_sync_not_in_scope", syncConfirmation: "blocked" });
  }
  if (ctx.inactive) {
    return envelope(ctx, { classification: "BLOCKED", code: "product_inactive", syncConfirmation: "blocked" });
  }
  if (ctx.duplicateLocal) {
    return envelope(ctx, { classification: "BLOCKED", code: "duplicate_brownstore_sku", syncConfirmation: "blocked" });
  }

  const lockCode = ctx.openUncertainWrite ? "update_uncertain" : ctx.updateInProgress ? "update_in_progress" : "";

  if (ctx.storedId) {
    const identityCode = identityProblem(ctx);
    if (identityCode) {
      return envelope(ctx, {
        classification: "UNCERTAIN",
        code: identityCode,
        reasons: unique([identityCode, lockCode]),
        syncConfirmation: "unverified",
      });
    }
    if (ctx.blockers.length) {
      return envelope(ctx, {
        classification: "BLOCKED",
        code: ctx.blockers[0],
        reasons: unique([...ctx.blockers, lockCode]),
        syncConfirmation: "blocked",
      });
    }
    const matched = evaluateMatched(ctx);
    if (lockCode) {
      return envelope(ctx, {
        classification: "UNCERTAIN",
        code: lockCode,
        reasons: [lockCode],
        changeKind: matched.changeKind,
        detectedChanges: matched.detectedChanges,
        unresolvedFields: matched.unresolvedFields,
        proposedPartialUpdate: null,
        proposedRawBody: "",
        fullySynchronized: false,
        syncConfirmation: "withheld",
      });
    }
    return matched.result;
  }

  if (lockCode) {
    return envelope(ctx, { classification: "UNCERTAIN", code: lockCode, syncConfirmation: "withheld" });
  }
  if (ctx.remote.state !== "absent") {
    if (ctx.remote.state === "present" && ctx.remote.id) {
      return envelope(ctx, {
        classification: "BLOCKED",
        code: "existing_gini_product",
        reasons: unique(["existing_gini_product", ...ctx.blockers]),
        syncConfirmation: "blocked",
      });
    }
    return envelope(ctx, { classification: "UNCERTAIN", code: "lookup_uncertain", syncConfirmation: "unverified" });
  }
  if (ctx.historical) {
    return envelope(ctx, { classification: "BLOCKED", code: "historical_sku_hold", syncConfirmation: "blocked" });
  }
  if (ctx.blockers.length) {
    return envelope(ctx, {
      classification: "BLOCKED",
      code: ctx.blockers[0],
      reasons: ctx.blockers,
      syncConfirmation: "blocked",
    });
  }
  return envelope(ctx, {
    classification: "NEW",
    code: "ready_create",
    syncConfirmation: "not_created",
    fullySynchronized: false,
  });
}

/** This planner never turns a gate into permission to write. */
export function incrementalPlannerAuthorizesWrites() {
  return false;
}
