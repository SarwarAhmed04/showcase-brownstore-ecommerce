/**
 * Classifies an authenticated MongoDB privilege list.
 * Effective actions are checked. A role name alone is not authorization.
 * This module does not connect or issue commands.
 */
export const READ_ONLY_PRIVILEGE_DATABASE = "brownstore";

const DB_READ_ACTIONS = new Set([
  "find",
  "listCollections",
  "listIndexes",
  "collStats",
  "dbStats",
  "dbHash",
  "killCursors",
  "planCacheRead",
  "changeStream",
]);
const CLUSTER_READ_ACTIONS = new Set(["connectionStatus", "replSetGetStatus", "serverStatus", "getDefaultRWConcern"]);
const READ_ONLY_ACTIONS = new Set([...DB_READ_ACTIONS, ...CLUSTER_READ_ACTIONS]);
const REJECT_ACTIONS = new Set([
  "insert",
  "update",
  "remove",
  "dropDatabase",
  "dropCollection",
  "createCollection",
  "createIndex",
  "dropIndex",
  "collMod",
  "findAndModify",
  "applyOps",
  "anyAction",
  "renameCollection",
  "renameCollectionSameDB",
  "grantRole",
  "revokeRole",
  "grantRolesToUser",
  "revokeRolesFromUser",
  "createUser",
  "dropUser",
  "createRole",
  "dropRole",
  "mapReduce",
  "compact",
  "bypassDocumentValidation",
  "replSetConfigure",
  "addShard",
  "enableSharding",
  "killOp",
  "shutdown",
  "planCacheWrite",
  "reIndex",
  "repairDatabase",
  "convertToCapped",
  "killAnyCursor",
]);
const ADMIN_ROLES = new Set([
  "root",
  "__system",
  "dbOwner",
  "dbAdmin",
  "dbAdminAnyDatabase",
  "readWrite",
  "readWriteAnyDatabase",
  "userAdmin",
  "userAdminAnyDatabase",
  "clusterAdmin",
  "clusterManager",
  "hostManager",
  "backup",
  "restore",
]);

function actionClass(action) {
  if (typeof action !== "string" || action === "") return "unknown_action";
  if (REJECT_ACTIONS.has(action)) return "write";
  if (READ_ONLY_ACTIONS.has(action)) return "read_only";
  return "unknown_action";
}

function resourceClass(resource, actions) {
  if (!resource || typeof resource !== "object" || Array.isArray(resource)) return "unexpected_scope";
  if (resource.anyResource === true) return "write";
  const keys = Object.keys(resource);
  if (resource.cluster === true && keys.length === 1) {
    return actions.every((action) => CLUSTER_READ_ACTIONS.has(action)) ? "read_only" : "unexpected_scope";
  }
  if (keys.length === 2 && typeof resource.db === "string" && resource.db && typeof resource.collection === "string") {
    if (resource.db !== READ_ONLY_PRIVILEGE_DATABASE) return "unexpected_scope";
    return actions.length > 0 && actions.every((action) => DB_READ_ACTIONS.has(action)) ? "read_only" : "unexpected_scope";
  }
  return "unexpected_scope";
}

function collectRoleNames(value, depth, found) {
  if (!value || typeof value !== "object" || depth > 8) return;
  if (Array.isArray(value)) {
    for (const item of value) collectRoleNames(item, depth + 1, found);
    return;
  }
  if (typeof value.role === "string") found.push(value.role);
  for (const [key, child] of Object.entries(value)) {
    if (key === "role" || typeof child !== "object" || child === null) continue;
    if (key.toLowerCase().includes("role") || key.toLowerCase().includes("inherited")) collectRoleNames(child, depth + 1, found);
  }
}

function collectPrivilegeLists(authInfo) {
  const lists = [];
  for (const [key, value] of Object.entries(authInfo)) {
    if (Array.isArray(value) && key.toLowerCase().includes("privilege")) lists.push(value);
  }
  return lists;
}

export function classifyPhase14Privileges(authInfo) {
  if (!authInfo || typeof authInfo !== "object") return { classification: "missing" };
  const roleNames = [];
  collectRoleNames(authInfo.authenticatedUserRoles, 0, roleNames);
  if (roleNames.some((role) => ADMIN_ROLES.has(role))) return { classification: "write" };
  const lists = collectPrivilegeLists(authInfo);
  if (!lists.length) return { classification: "missing" };
  let sawRead = false;
  let sawUnknown = false;
  let sawScope = false;
  for (const privileges of lists) {
    for (const privilege of privileges) {
      const actions = Array.isArray(privilege?.actions) ? privilege.actions : [];
      if (!actions.length) {
        sawUnknown = true;
        continue;
      }
      let privilegeUnknown = false;
      for (const action of actions) {
        const kind = actionClass(action);
        if (kind === "write") return { classification: "write" };
        if (kind === "unknown_action") privilegeUnknown = true;
        else sawRead = true;
      }
      const scope = resourceClass(privilege?.resource, actions.filter((action) => actionClass(action) === "read_only"));
      if (scope === "write") return { classification: "write" };
      if (privilegeUnknown) sawUnknown = true;
      else if (scope === "unexpected_scope") sawScope = true;
    }
  }
  if (!sawRead && !sawUnknown && !sawScope) return { classification: "missing" };
  if (sawUnknown) return { classification: "unknown_action" };
  if (sawScope) return { classification: "unexpected_scope" };
  return { classification: "read_only" };
}
