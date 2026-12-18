/**
 * Prepared privilege change for the existing verify role.
 * Importing this module does not connect, grant, or revoke anything.
 * find on a collection reads every document and every field in that collection.
 * Application projections do not narrow the database grant.
 */
import { GINI_VERIFY_PRIVILEGES } from "./giniPriceStockReconcileMongo.js";

export const VERIFY_GRANT_DATABASE = "brownstore";
export const VERIFY_GRANT_ROLE = "brownstoreGiniVerify";
export const VERIFY_GRANT_USER = "brownstore-gini-verify";
export const VERIFY_GRANT_COLLECTIONS = Object.freeze([
  "commissions",
  "giniproductupdateaudits",
  "ginisyncproductresults",
  "ginivariantparentowners",
  "catalogblocks",
]);

export const FIND_GRANT_SCOPE =
  "A find action applies to the whole collection. It allows every document and every field. The reconciler projection is an application limit, not a database limit.";

export const SENSITIVE_FIELD_REVIEW = Object.freeze([
  Object.freeze({
    collection: "commissions",
    credentialFields: Object.freeze([]),
    readableByFind: Object.freeze(["percentage", "targetId", "targetName", "vendorId", "brandId", "filterPath"]),
    adapterOmits: Object.freeze(["targetName"]),
    verdict: "no authentication secret; commission rates and targets are commercial data",
  }),
  Object.freeze({
    collection: "giniproductupdateaudits",
    credentialFields: Object.freeze([]),
    readableByFind: Object.freeze(["body", "changes", "errorMessage", "requestId", "deleteImageUrl", "replacementImageUrl", "previousRemoteImages"]),
    adapterOmits: Object.freeze(["errorMessage", "requestId", "deleteImageUrl", "replacementImageUrl", "previousRemoteImages"]),
    verdict: "no authentication secret; errorMessage is free text and image URLs are operational data",
  }),
  Object.freeze({
    collection: "ginisyncproductresults",
    credentialFields: Object.freeze([]),
    readableByFind: Object.freeze(["payloadHash", "localFingerprint", "policySignature", "reason", "errorCode"]),
    adapterOmits: Object.freeze(["localFingerprint", "policySignature", "reason", "errorCode", "blockers"]),
    verdict: "no authentication secret; fingerprints and policy signatures stay out of the reconciler projection",
  }),
  Object.freeze({
    collection: "ginivariantparentowners",
    credentialFields: Object.freeze([]),
    readableByFind: Object.freeze(["vendorId", "giniProductId", "approvalNote", "visibility"]),
    adapterOmits: Object.freeze(["approvalNote", "vendorId", "giniProductId", "visibility"]),
    verdict: "no authentication secret; approvalNote is free text",
  }),
  Object.freeze({
    collection: "catalogblocks",
    credentialFields: Object.freeze([]),
    readableByFind: Object.freeze(["vendorId", "brandId"]),
    adapterOmits: Object.freeze([]),
    verdict: "identifiers only",
  }),
]);

function grantPrivilege(collection) {
  return Object.freeze({
    resource: Object.freeze({ db: VERIFY_GRANT_DATABASE, collection }),
    actions: Object.freeze(["find"]),
  });
}

export const VERIFY_GRANT_PRIVILEGES = Object.freeze(VERIFY_GRANT_COLLECTIONS.map(grantPrivilege));

export function privilegeTuples(privileges = []) {
  return privileges
    .map((item) => {
      const db = String(item?.resource?.db || "");
      const collection = String(item?.resource?.collection || "");
      const actions = Array.isArray(item?.actions) ? [...item.actions].map(String).sort() : [];
      return `${db}.${collection}:${actions.join("+")}`;
    })
    .sort();
}

export function preservedPrivilegesIntact(before, after) {
  const next = new Set(privilegeTuples(after));
  return privilegeTuples(before).every((item) => next.has(item));
}

export function addedPrivilegeTuples(before, after) {
  const prior = new Set(privilegeTuples(before));
  return privilegeTuples(after).filter((item) => !prior.has(item));
}

export function verifyGrantPlan() {
  const preserved = privilegeTuples(GINI_VERIFY_PRIVILEGES);
  const added = privilegeTuples(VERIFY_GRANT_PRIVILEGES);
  return Object.freeze({
    executed: false,
    commandsExecuted: false,
    database: VERIFY_GRANT_DATABASE,
    role: VERIFY_GRANT_ROLE,
    user: VERIFY_GRANT_USER,
    findScope: FIND_GRANT_SCOPE,
    sensitiveFieldReview: SENSITIVE_FIELD_REVIEW,
    preservedPrivileges: Object.freeze(preserved),
    grant: Object.freeze({
      grantPrivilegesToRole: VERIFY_GRANT_ROLE,
      privileges: VERIFY_GRANT_PRIVILEGES,
    }),
    rollback: Object.freeze({
      revokePrivilegesFromRole: VERIFY_GRANT_ROLE,
      privileges: VERIFY_GRANT_PRIVILEGES,
      dropsRole: false,
      dropsUser: false,
      revokesExistingPrivileges: false,
    }),
    verification: Object.freeze([
      "Record connectionStatus with showPrivileges for brownstore-gini-verify before any grant.",
      "After the grant, every recorded privilege tuple must still be present.",
      "The only added tuples are find on the five collections in database brownstore.",
      "brownstore-app and brownstore-admin privilege tuples stay unchanged.",
      "A write from brownstore-gini-verify on each of the five collections must still be denied.",
      "Compare the post-change tuple list with the rollback list before revoking.",
    ]),
    expectedAdded: Object.freeze(added),
  });
}
