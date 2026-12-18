/**
 * Future ownership saves and Gini sends must share one atomic claim.
 * A lock read is not that claim. This planner does not write or connect.
 */
import { giniSkuKey } from "./giniSyncOnePlan.js";
import { assessOwnershipTransactionSupport } from "./giniSkuOwnership.js";

export const SKU_COORDINATION_COLLECTION = "giniskucoordinations";
export const SKU_COORDINATION_ENABLED = false;

const PURPOSES = new Set(["ownership_mutation", "send"]);
const TOKEN_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;

export function planSharedSkuCoordination({
  merchantId = "",
  sku = "",
  purpose = "",
  expectedEpoch = null,
  expectedOwnershipVersion = null,
  nextOwnershipVersion = null,
  holderToken = "",
  hello = null,
  lockChecked = false,
} = {}) {
  const refused = (code) => Object.freeze({
    accepted: false,
    code,
    atomic: false,
    executed: false,
    writes: 0,
    persisted: false,
    lockCheckSufficient: false,
    saveEnabled: false,
    authorizesSend: false,
    collection: SKU_COORDINATION_COLLECTION,
    operation: "",
    filter: null,
    update: null,
  });
  if (lockChecked === true && (expectedEpoch == null || !holderToken)) return refused("lock_check_insufficient");
  if (!assessOwnershipTransactionSupport(hello).supported) return refused("transaction_unsupported");
  const merchant = String(merchantId || "").trim();
  const skuKey = giniSkuKey(sku);
  if (!merchant || !skuKey) return refused(merchant ? "sku_required" : "merchant_required");
  if (!PURPOSES.has(purpose)) return refused("coordination_purpose_rejected");
  if (!Number.isInteger(expectedEpoch) || expectedEpoch < 0) return refused("coordination_epoch_required");
  if (!Number.isInteger(expectedOwnershipVersion) || expectedOwnershipVersion < 0) return refused("coordination_version_required");
  if (!TOKEN_PATTERN.test(String(holderToken || ""))) return refused("coordination_token_required");
  if (purpose === "ownership_mutation" && nextOwnershipVersion !== expectedOwnershipVersion + 1) {
    return refused("coordination_version_required");
  }
  if (purpose === "send" && nextOwnershipVersion != null) return refused("coordination_send_version_fixed");

  const updateSet = {
    holder: purpose,
    holderToken: String(holderToken),
  };
  if (purpose === "ownership_mutation") updateSet.ownershipVersion = nextOwnershipVersion;
  return Object.freeze({
    accepted: true,
    code: "coordination_planned",
    atomic: true,
    executed: false,
    writes: 0,
    persisted: false,
    lockCheckSufficient: false,
    saveEnabled: false,
    authorizesSend: false,
    enabled: SKU_COORDINATION_ENABLED,
    collection: SKU_COORDINATION_COLLECTION,
    operation: "findOneAndUpdate",
    filter: Object.freeze({
      merchantId: merchant,
      skuKey,
      epoch: expectedEpoch,
      holder: "",
      ownershipVersion: expectedOwnershipVersion,
    }),
    update: Object.freeze({
      $set: Object.freeze(updateSet),
      $inc: Object.freeze({ epoch: 1 }),
    }),
    sharedBy: Object.freeze(["ownership_mutation", "send"]),
  });
}

export const REQUIRED_OWNERSHIP_INDEXES = Object.freeze([
  Object.freeze({ collection: SKU_COORDINATION_COLLECTION, name: "merchant_sku_coordination_unique", key: Object.freeze({ merchantId: 1, skuKey: 1 }) }),
  Object.freeze({ collection: "giniskuownerships", name: "merchant_sku_unique", key: Object.freeze({ merchantId: 1, skuKey: 1 }) }),
  Object.freeze({ collection: "giniskuownerships", name: "merchant_owner_product_unique", key: Object.freeze({ merchantId: 1, ownerProductId: 1 }) }),
  Object.freeze({ collection: "giniskuownershipaudits", name: "merchant_sku_version_unique", key: Object.freeze({ merchantId: 1, skuKey: 1, version: 1 }) }),
]);

function releaseRefusal(code) {
  return Object.freeze({
    accepted: false,
    code,
    atomic: false,
    executed: false,
    writes: 0,
    persisted: false,
    automaticRelease: false,
    authorizesRetry: false,
    authorizesSend: false,
    saveEnabled: false,
    operation: "",
    filter: null,
    update: null,
  });
}

export function planSharedSkuRelease({
  merchantId = "",
  sku = "",
  purpose = "",
  holderToken = "",
  epoch = null,
  ownershipVersion = null,
  hello = null,
  outcome = "",
} = {}) {
  if (outcome === "uncertain" || outcome == null || outcome === "") {
    return releaseRefusal("uncertain_release_forbidden");
  }
  if (outcome !== "confirmed" && outcome !== "refused") return releaseRefusal("release_outcome_rejected");
  if (!assessOwnershipTransactionSupport(hello).supported) return releaseRefusal("transaction_unsupported");
  const merchant = String(merchantId || "").trim();
  const skuKey = giniSkuKey(sku);
  if (!merchant || !skuKey) return releaseRefusal(merchant ? "sku_required" : "merchant_required");
  if (!PURPOSES.has(purpose)) return releaseRefusal("coordination_purpose_rejected");
  if (!Number.isInteger(epoch) || epoch < 1) return releaseRefusal("coordination_epoch_required");
  if (!Number.isInteger(ownershipVersion) || ownershipVersion < 0) return releaseRefusal("coordination_version_required");
  if (!TOKEN_PATTERN.test(String(holderToken || ""))) return releaseRefusal("coordination_token_required");
  return Object.freeze({
    accepted: true,
    code: "coordination_release_planned",
    atomic: true,
    executed: false,
    writes: 0,
    persisted: false,
    automaticRelease: false,
    authorizesRetry: false,
    authorizesSend: false,
    saveEnabled: false,
    enabled: SKU_COORDINATION_ENABLED,
    collection: SKU_COORDINATION_COLLECTION,
    operation: "findOneAndUpdate",
    filter: Object.freeze({
      merchantId: merchant,
      skuKey,
      epoch,
      holder: purpose,
      holderToken: String(holderToken),
      ownershipVersion,
    }),
    update: Object.freeze({
      $set: Object.freeze({ holder: "", holderToken: "" }),
      $inc: Object.freeze({ epoch: 1 }),
    }),
  });
}

export function assessOwnershipAuthorization({ hello = null, indexes = null } = {}) {
  const closed = {
    authorized: false,
    authorizesSend: false,
    saveEnabled: false,
    executed: false,
    writes: 0,
    indexesCreated: false,
    enabled: SKU_COORDINATION_ENABLED,
  };
  if (!assessOwnershipTransactionSupport(hello).supported) {
    return Object.freeze({ ...closed, code: "transaction_unsupported", transactionReady: false, indexesVerified: false });
  }
  if (!Array.isArray(indexes)) {
    return Object.freeze({ ...closed, code: "indexes_unverified", transactionReady: true, indexesVerified: false });
  }
  const indexesVerified = REQUIRED_OWNERSHIP_INDEXES.every((required) => indexes.some((index) => (
    index?.collection === required.collection
    && index?.name === required.name
    && index?.unique === true
    && JSON.stringify(index?.key) === JSON.stringify(required.key)
  )));
  if (!indexesVerified) {
    return Object.freeze({ ...closed, code: "indexes_unverified", transactionReady: true, indexesVerified: false });
  }
  return Object.freeze({
    ...closed,
    code: "ownership_send_not_enabled",
    transactionReady: true,
    indexesVerified: true,
  });
}

/** In-memory preview of the same filter. It does not persist the next state. */
export function previewCoordinationClaim(state, plan) {
  if (!plan?.accepted || plan.atomic !== true || plan.operation !== "findOneAndUpdate") {
    return { matched: false, persisted: false, writes: 0, code: plan?.code || "coordination_refused", next: state || null };
  }
  const current = state || {
    merchantId: plan.filter.merchantId,
    skuKey: plan.filter.skuKey,
    epoch: 0,
    holder: "",
    ownershipVersion: 0,
  };
  const filter = plan.filter;
  const matched = current.merchantId === filter.merchantId
    && current.skuKey === filter.skuKey
    && current.epoch === filter.epoch
    && current.holder === filter.holder
    && current.ownershipVersion === filter.ownershipVersion;
  if (!matched) return { matched: false, persisted: false, writes: 0, code: "coordination_conflict", next: current };
  return {
    matched: true,
    persisted: false,
    writes: 0,
    code: "coordination_preview",
    next: {
      merchantId: current.merchantId,
      skuKey: current.skuKey,
      epoch: current.epoch + 1,
      holder: plan.update.$set.holder,
      holderToken: plan.update.$set.holderToken,
      ownershipVersion: plan.update.$set.ownershipVersion ?? current.ownershipVersion,
    },
  };
}

export function previewCoordinationRelease(state, plan) {
  if (!plan?.accepted || plan.operation !== "findOneAndUpdate" || plan.automaticRelease !== false) {
    return { matched: false, persisted: false, writes: 0, automaticRelease: false, authorizesRetry: false, code: plan?.code || "coordination_refused", next: state || null };
  }
  const current = state || {};
  const filter = plan.filter || {};
  const matched = current.merchantId === filter.merchantId
    && current.skuKey === filter.skuKey
    && current.epoch === filter.epoch
    && current.holder === filter.holder
    && current.holderToken === filter.holderToken
    && current.ownershipVersion === filter.ownershipVersion;
  if (!matched) {
    const stale = current.holder && current.holderToken && current.holderToken !== filter.holderToken;
    return {
      matched: false,
      persisted: false,
      writes: 0,
      automaticRelease: false,
      authorizesRetry: false,
      code: stale ? "stale_holder" : "coordination_conflict",
      next: current,
    };
  }
  return {
    matched: true,
    persisted: false,
    writes: 0,
    automaticRelease: false,
    authorizesRetry: false,
    code: "coordination_release_preview",
    next: {
      merchantId: current.merchantId,
      skuKey: current.skuKey,
      epoch: current.epoch + 1,
      holder: "",
      holderToken: "",
      ownershipVersion: current.ownershipVersion,
    },
  };
}
