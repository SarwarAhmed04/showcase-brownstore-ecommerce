import { isGiniHistoricalHoldSku } from "./giniHistoricalHold.js";
import { planIncrementalSimpleSync } from "./giniIncrementalSyncPlan.js";
import { blockerMessage, giniPayloadHash, isUnresolvedHistoricalGiniSku } from "./giniSyncEvaluate.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import { explainGiniPriceQuantityChange } from "./giniProductUpdateContract.js";

function result(classification, code, plan, localSend, reason) {
  const blockers = code ? [code] : [];
  return {
    classification,
    blockers,
    reason: reason || (code ? blockerMessage(code) : ""),
    errorCode: code || "",
    sku: plan?.sku || "",
    skuKey: giniSkuKey(plan?.sku || ""),
    giniProductId: String(localSend?.giniProductId || ""),
    giniPrice: plan?.giniPrice ?? null,
    quantity: plan?.quantity ?? null,
    imageCount: plan?.imageCount || 0,
    payloadHash: giniPayloadHash(plan?.payloadPreview),
    payloadPreview: plan?.payloadPreview || null,
  };
}

/**
 * Decide whether a saved GINI id can be skipped from the remote lookup.
 * A matching SKU and payload hash is unchanged. A different BrownStore SKU is
 * reconciliation. Anything else still needs a complete remote read.
 */
export function localConfirmedCatalogDecision({ plan, localSend } = {}) {
  const savedId = String(localSend?.giniProductId || "");
  if (!savedId) return { action: "verify_remote" };
  const savedKey = giniSkuKey(localSend?.sku);
  const currentKey = giniSkuKey(plan?.sku);
  if (savedKey && currentKey && savedKey !== currentKey) {
    return { action: "store", result: result("RECONCILE", "confirmed_sku_mismatch", plan, localSend) };
  }
  const savedHash = String(localSend?.payloadHash || "");
  const currentHash = giniPayloadHash(plan?.payloadPreview);
  if (savedHash && currentHash && savedKey && savedKey === currentKey && savedHash === currentHash) {
    return {
      action: "store",
      result: result("UNCHANGED", "", plan, localSend, blockerMessage("unchanged_confirmed_payload")),
    };
  }
  return { action: "verify_remote" };
}

/**
 * Propose a price and quantity update for one simple product.
 * The proposal is not permission to call Gini. A missing remote result stays uncertain.
 */
export function prepareCatalogSimpleUpdate({
  plan,
  localSend,
  snapshot,
  found = null,
  confirmedPayload = null,
  openUncertainWrite = false,
  updateInProgress = false,
  duplicateProductIds = null,
  inactive = false,
} = {}) {
  const current = plan?.payloadPreview || null;
  const storedId = String(localSend?.giniProductId || "");
  const owners = duplicateProductIds || plan?.duplicateProductIds || [];
  const mode = String(plan?.giniMode || "");
  const planned = planIncrementalSimpleSync({
    plan: {
      ...(plan || {}),
      sku: plan?.sku || localSend?.sku || "",
      productId: String(plan?.productId || localSend?.productId || ""),
      duplicateProductIds: owners,
    },
    confirmed: storedId
      ? {
          giniProductId: storedId,
          sku: localSend?.sku || plan?.sku || "",
          productId: String(localSend?.productId || plan?.productId || ""),
          payloadHash: String(localSend?.payloadHash || ""),
          price: snapshot?.giniPrice,
          quantity: snapshot?.quantity,
        }
      : null,
    confirmedPayload,
    currentPayload: current,
    found,
    openUncertainWrite: openUncertainWrite === true,
    updateInProgress: updateInProgress === true,
    inactive: inactive === true || plan?.blockers?.includes("product_inactive") === true,
    flow: mode && mode !== "SIMPLE_PRODUCT" ? "variant" : "",
    duplicateProductIds: owners,
  });
  return {
    readOnly: true,
    sendAuthorized: false,
    attemptedSend: false,
    method: "",
    writes: [],
    classification: planned.classification,
    code: planned.code || "",
    changeKind: planned.changeKind || "",
    proposedPartialUpdate: planned.proposedPartialUpdate ?? null,
    proposedRawBody: planned.proposedRawBody || "",
    unresolvedFields: planned.unresolvedFields || [],
    fullySynchronized: planned.fullySynchronized === true,
    identity: planned.identity,
    safety: planned.safety,
  };
}

/**
 * The live id already matched the saved id. Only an official price or quantity
 * difference can become an update. Historical holds are never updated here.
 * The attached preparation cannot authorize a Gini write.
 */
export function classifyOfficialFieldChange({
  plan,
  localSend,
  snapshot,
  confirmedPayload = null,
  openUncertainWrite = false,
  updateInProgress = false,
} = {}) {
  const sku = plan?.sku || localSend?.sku || "";
  if (isUnresolvedHistoricalGiniSku(sku)) {
    return result("RECONCILE", "historical_sku_unresolved", plan, localSend);
  }
  if (isGiniHistoricalHoldSku(sku)) {
    return result("RECONCILE", "historical_sku_hold", plan, localSend);
  }
  const explained = explainGiniPriceQuantityChange({
    savedHash: localSend?.payloadHash,
    currentPayload: plan?.payloadPreview,
    savedPrice: snapshot?.giniPrice,
    savedQuantity: snapshot?.quantity,
  });
  const preparedUpdate = prepareCatalogSimpleUpdate({
    plan,
    localSend,
    snapshot,
    confirmedPayload,
    openUncertainWrite,
    updateInProgress,
    found: {
      exists: true,
      giniProductId: String(localSend?.giniProductId || ""),
      sku: plan?.sku || localSend?.sku || "",
    },
  });
  if (!explained.ok) {
    const code = explained.code || "unsupported_field_change";
    const blocked = result("BLOCKED", code, plan, localSend);
    blocked.preparedUpdate = preparedUpdate;
    return blocked;
  }
  const packed = result("CHANGED", "", plan, localSend, blockerMessage("local_payload_hash_differs"));
  packed.updateChanges = explained.changes;
  packed.confirmFullHash = explained.confirmFullHash === true;
  packed.nextPayloadHash = explained.confirmFullHash ? explained.nextHash : "";
  packed.preparedUpdate = preparedUpdate;
  return packed;
}
