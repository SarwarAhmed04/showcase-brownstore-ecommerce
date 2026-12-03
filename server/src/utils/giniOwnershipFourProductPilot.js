import { giniSkuKey } from "./giniSyncOnePlan.js";
import { decideOwnershipIndexMigration } from "./giniOwnershipIndexPlan.js";
import {
  OWNERSHIP_SAVE_INDEXES_READY,
  OWNERSHIP_SAVE_PILOT,
  OWNERSHIP_SAVE_RELEASED,
  ownershipSaveAuthorization,
} from "./giniVariantOwnershipAudit.js";

export const FOUR_PRODUCT_OWNERSHIP_SKUS = Object.freeze(["57542", "47225", "47663", "46885"]);
export const FOUR_PRODUCT_OWNERSHIP_VENDORS = Object.freeze(["IT Lobby", "Jawal Flex"]);

/**
 * Membership is the four parents. No parent is authorized until a later release
 * sets authorizedParentSku to exactly one of them.
 */
export const FOUR_PRODUCT_OWNERSHIP_SCOPE = Object.freeze({
  parentSkus: FOUR_PRODUCT_OWNERSHIP_SKUS,
  authorizedParentSku: "",
});

export function isFourProductOwnershipSku(parentSku) {
  return FOUR_PRODUCT_OWNERSHIP_SKUS.some((sku) => sameSku(sku, parentSku));
}

function exactFourProductMembers(parentSkus) {
  if (!Array.isArray(parentSkus) || parentSkus.length !== FOUR_PRODUCT_OWNERSHIP_SKUS.length) return null;
  const members = parentSkus.map((sku) => giniSkuKey(sku));
  const expected = FOUR_PRODUCT_OWNERSHIP_SKUS.map((sku) => giniSkuKey(sku));
  if (members.some((sku) => !sku) || new Set(members).size !== members.length) return null;
  if (members.some((sku) => sku === giniSkuKey(OWNERSHIP_SAVE_PILOT.parentSku) || !expected.includes(sku))) return null;
  if (expected.some((sku) => !members.includes(sku))) return null;
  return members;
}

export function fourProductScopeAuthorizes(parentSku, scope = FOUR_PRODUCT_OWNERSHIP_SCOPE) {
  const members = exactFourProductMembers(scope?.parentSkus);
  if (!members) return false;
  const authorized = giniSkuKey(scope?.authorizedParentSku);
  const requested = giniSkuKey(parentSku);
  if (!authorized || !requested || authorized !== requested) return false;
  if (authorized === giniSkuKey(OWNERSHIP_SAVE_PILOT.parentSku)) return false;
  return members.includes(authorized);
}

function namedUniqueIndex(indexes, name, field) {
  const index = (indexes || []).find((item) => item?.name === name);
  if (!index || index.unique !== true || index.sparse === true || index.partialFilterExpression) return false;
  const keys = Object.keys(index.key || {});
  return keys.length === 1 && Number(index.key[field]) === 1;
}

export function missingOwnershipSaveIndexes(parentIndexes = [], operationIndexes = []) {
  const missing = [];
  if (!namedUniqueIndex(parentIndexes, "skuKey_1", "skuKey")) missing.push("ginivariantparentowners.skuKey_1");
  if (!namedUniqueIndex(operationIndexes, "operationKey_1", "operationKey")) missing.push("ginivariantownershipoperations.operationKey_1");
  if (!namedUniqueIndex(operationIndexes, "skuKey_1", "skuKey")) missing.push("ginivariantownershipoperations.skuKey_1");
  return missing;
}

export function describeOwnershipSaveDisabled(authorization = {}, {
  liveIndexesReady = false,
  missingIndexes = [],
  selectionValidated = true,
  indexesRead = true,
} = {}) {
  const reasons = [];
  if (authorization.released !== true) reasons.push("OWNERSHIP_SAVE_RELEASED is false");
  if (authorization.indexesReady !== true) reasons.push("OWNERSHIP_SAVE_INDEXES_READY is false");
  if (authorization.explicitGate !== true) reasons.push("GINI_VARIANT_OWNERSHIP_SAVE_ENABLED is not true");
  if (authorization.allowGate !== true) reasons.push("GINI_ALLOW_OWNERSHIP_SAVE is not true");
  if (liveIndexesReady !== true) {
    if (indexesRead !== true) reasons.push("the ownership indexes were not read from the local database");
    else if (missingIndexes.length) reasons.push(`required unique index missing: ${missingIndexes.join(", ")}`);
    else reasons.push("the unique ownership indexes are not ready");
  }
  if (selectionValidated !== true) reasons.push("the selected product, vendor, and source item do not match a candidate");
  if (!reasons.length) return "";
  return `Save is disabled: ${reasons.join("; ")}.`;
}

export function validateFourProductOwnershipSelection({
  group = null,
  parentSku = "",
  productId = "",
  vendorId = "",
  sourceItemId = "",
} = {}) {
  if (!isFourProductOwnershipSku(parentSku)) return { ok: false, code: "pilot_not_authorized" };
  const requestedProductId = String(productId || "").trim();
  const requestedVendorId = String(vendorId || "").trim();
  const requestedSourceItemId = String(sourceItemId || "").trim();
  if (!requestedProductId || !requestedVendorId || !requestedSourceItemId) {
    return { ok: false, code: "identity_mismatch" };
  }
  if (!group || !Array.isArray(group.candidates)) return { ok: false, code: "group_not_found" };
  if (!sameSku(group.parentSku, parentSku)) return { ok: false, code: "stale_selection" };
  if (group.knownReconciledParent) return { ok: false, code: "reconciled_parent_protected" };
  if (group.conflictingOwners) return { ok: false, code: "conflicting_owner" };
  if (group.verifiedOwner) return { ok: false, code: "owner_already_verified" };
  const candidates = group.candidates;
  if (candidates.length !== 2) return { ok: false, code: "competing_product_missing" };
  const actualVendors = candidates.map((row) => String(row.vendor || "")).sort();
  const expectedVendors = [...FOUR_PRODUCT_OWNERSHIP_VENDORS].sort();
  if (actualVendors.length !== expectedVendors.length || actualVendors.some((name, index) => name !== expectedVendors[index])) {
    return { ok: false, code: "pilot_not_authorized" };
  }
  const matches = candidates.filter((row) => String(row.productId || "") === requestedProductId);
  if (matches.length !== 1) return { ok: false, code: matches.length === 0 ? "candidate_not_in_group" : "candidate_not_unique" };
  const selected = matches[0];
  if (!FOUR_PRODUCT_OWNERSHIP_VENDORS.includes(String(selected.vendor || ""))) {
    return { ok: false, code: "pilot_not_authorized" };
  }
  if (String(selected.vendorId || "") !== requestedVendorId || String(selected.sourceItemId || "") !== requestedSourceItemId) {
    return { ok: false, code: "stale_identity" };
  }
  const excluded = candidates.find((row) => String(row.productId || "") !== requestedProductId);
  return {
    ok: true,
    code: "selection_validated",
    selected,
    excludedProductId: String(excluded?.productId || ""),
  };
}

export function fourProductInsertAllowed(documents, selection = {}) {
  const owner = documents?.owner;
  const operation = documents?.operation;
  const excluded = operation?.excludedProductIds || [];
  if (!owner || !operation) return false;
  if (!isFourProductOwnershipSku(owner.parentSku) || !isFourProductOwnershipSku(selection?.parentSku)) return false;
  if (owner.status !== "approved" || owner.giniProductId) return false;
  if (operation.status !== "recorded") return false;
  if (String(owner.productId || "") !== String(selection.productId || "")) return false;
  if (String(owner.vendorId || "") !== String(selection.vendorId || "")) return false;
  if (!sameSku(owner.parentSku, selection.parentSku) || !sameSku(operation.parentSku, selection.parentSku)) return false;
  if (String(operation.productId || "") !== String(selection.productId || "")) return false;
  if (String(operation.vendorId || "") !== String(selection.vendorId || "")) return false;
  if (String(operation.sourceItemId || "") !== String(selection.sourceItemId || "")) return false;
  return excluded.length === 1 && excluded[0] === String(selection.excludedProductId || "");
}
const PRESERVED_OWNER_SKU_KEYS = Object.freeze(["69392", "71868", "75244", "efr-575d-1adf", "ei-8888", "ke20"]);

function sameSku(left, right) {
  return giniSkuKey(left) === giniSkuKey(right);
}

function candidateChoice(group, selected) {
  const excluded = (group.candidates || [])
    .filter((row) => String(row.productId) !== String(selected.productId))
    .map((row) => ({
      productId: String(row.productId || ""),
      vendor: String(row.vendor || ""),
      sourceItemId: String(row.sourceItemId || ""),
      disposition: "excluded_from_gini_ownership",
      deletedFromBrownStore: false,
      productFieldsChanged: false,
      mappingChanged: false,
      skuApprovalChanged: false,
    }));
  return {
    productId: String(selected.productId || ""),
    vendor: String(selected.vendor || ""),
    vendorId: String(selected.vendorId || ""),
    sourceItemId: String(selected.sourceItemId || ""),
    preselected: false,
    excluded,
  };
}

function groupPlan(group) {
  const candidates = Array.isArray(group?.candidates) ? group.candidates : [];
  const manualVendors = candidates.filter((row) => FOUR_PRODUCT_OWNERSHIP_VENDORS.includes(String(row.vendor || "")));
  const uniqueVendors = [...new Set(manualVendors.map((row) => row.vendor))];
  const open = group?.selectionOpen === true
    && !group?.verifiedOwner
    && !group?.approvedOwner
    && group?.conflictingOwners !== true
    && !group?.preferredCandidate
    && !group?.selectedProductId;
  const selectable = open
    && candidates.length === 2
    && manualVendors.length === 2
    && uniqueVendors.length === 2;
  return {
    parentSku: String(group?.parentSku || ""),
    selectionOpen: selectable,
    automaticVendorSelection: false,
    choices: selectable ? manualVendors.map((row) => candidateChoice(group, row)) : [],
    blocker: selectable ? "" : "manual_selection_unavailable",
  };
}

export function planFourProductOwnershipPilot({
  groups = [],
  indexObservation = null,
  existingOwnerSkuKeys = [],
  env = {},
} = {}) {
  const authorization = ownershipSaveAuthorization(env);
  const owners = (existingOwnerSkuKeys || []).map((sku) => giniSkuKey(sku)).filter(Boolean);
  const preserved = PRESERVED_OWNER_SKU_KEYS.filter((sku) => owners.includes(sku));
  const pilotOwners = owners.filter((sku) => FOUR_PRODUCT_OWNERSHIP_SKUS.some((pilot) => sameSku(pilot, sku)));
  const plans = FOUR_PRODUCT_OWNERSHIP_SKUS.map((sku) => {
    const group = (groups || []).find((row) => sameSku(row?.parentSku, sku)) || null;
    return group ? groupPlan(group) : { parentSku: sku, selectionOpen: false, automaticVendorSelection: false, choices: [], blocker: "group_not_found" };
  });
  const indexDecision = indexObservation
    ? decideOwnershipIndexMigration(indexObservation)
    : { code: "not_observed", executed: false, commands: [], authorizesOwnershipSave: false, modifiesDocuments: false, modifiesParentOwners: false };
  const duplicateSkuKey = indexDecision.code === "duplicate_sku_key" || Number(indexObservation?.duplicateSkuKeyCount) > 0;
  return {
    readOnly: true,
    saved: false,
    sentToGini: 0,
    canSend: false,
    writes: [],
    approvesVariantSkus: false,
    automaticVendorSelection: false,
    savePathExtended: true,
    currentCommitPilotSku: OWNERSHIP_SAVE_PILOT.parentSku,
    scope: {
      parentSkus: [...FOUR_PRODUCT_OWNERSHIP_SCOPE.parentSkus],
      authorizedParentSku: FOUR_PRODUCT_OWNERSHIP_SCOPE.authorizedParentSku,
      authorizes38104: fourProductScopeAuthorizes(OWNERSHIP_SAVE_PILOT.parentSku),
      authorizesRequestedParent: false,
    },
    released: OWNERSHIP_SAVE_RELEASED === true,
    indexesReady: OWNERSHIP_SAVE_INDEXES_READY === true,
    saveEnabled: authorization.enabled === true,
    currentSaveCode: "ownership_save_disabled",
    groups: plans,
    preservedOwnerSkuKeys: preserved,
    pilotSkuAlreadyOwned: pilotOwners,
    index: {
      executed: false,
      code: indexDecision.code,
      commands: duplicateSkuKey ? [] : (indexDecision.commands || []),
      duplicateSkuKeyBlocksIndex: duplicateSkuKey,
      modifiesDocuments: false,
      modifiesParentOwners: false,
      authorizesOwnershipSave: false,
      rollback: {
        dropCreatedOperationIndex: 'db.ginivariantownershipoperations.dropIndex("skuKey_1")',
        preserveParentOwnerSkuKeyIndex: true,
        restoreFromBackupIfCountsChange: true,
        openOwnershipSaveGates: false,
      },
    },
    requiredLaterChanges: [
      "Keep FOUR_PRODUCT_OWNERSHIP_SCOPE.authorizedParentSku empty until a later release names exactly one of 57542, 47225, 47663, or 46885.",
      "Keep OWNERSHIP_SAVE_RELEASED, OWNERSHIP_SAVE_INDEXES_READY, and both environment gates false until that same release.",
      "Leave the 38104 pilot binding and every existing owner and operation unchanged.",
    ],
  };
}
