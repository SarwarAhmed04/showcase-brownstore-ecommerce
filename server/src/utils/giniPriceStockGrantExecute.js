/**
 * One-time find grant for the existing verify role.
 * Approval is checked before any database command. A grant token cannot
 * roll back, and a rollback token cannot grant. Business collections are
 * not written. Effective privileges are read with connectionStatus.
 */
import { GINI_VERIFY_PRIVILEGES } from "./giniPriceStockReconcileMongo.js";
import {
  VERIFY_GRANT_COLLECTIONS,
  VERIFY_GRANT_PRIVILEGES,
  VERIFY_GRANT_ROLE,
  privilegeTuples,
} from "./giniPriceStockVerifyGrantPlan.js";

export const ROLE_DATABASE = "admin";
export const GRANT_APPROVALS = Object.freeze({
  "dry-run": "APPROVE-PRICE-STOCK-GRANT-DRY-RUN",
  grant: "APPROVE-PRICE-STOCK-GRANT",
  verify: "APPROVE-PRICE-STOCK-GRANT-VERIFY",
  rollback: "APPROVE-PRICE-STOCK-GRANT-ROLLBACK",
});

const BASELINE = privilegeTuples(GINI_VERIFY_PRIVILEGES);
const ADDED = privilegeTuples(VERIFY_GRANT_PRIVILEGES);

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function assessGrantApproval(mode, approval) {
  const expected = GRANT_APPROVALS[mode];
  if (!expected || approval !== expected) return { ok: false, code: "approval_rejected" };
  return { ok: true, code: "" };
}

export function assessRoleMembers(users) {
  const members = (users || []).filter((user) => (user.roles || []).some((role) => role.role === VERIFY_GRANT_ROLE && role.db === ROLE_DATABASE));
  if (members.length !== 1) return { code: "role_shared", count: members.length };
  const member = members[0];
  if (member.user !== "brownstore-gini-verify" || member.db !== ROLE_DATABASE) return { code: "role_shared", count: members.length };
  if ((member.roles || []).length !== 1) return { code: "inherited_role_unexpected", count: 1 };
  return { code: "", count: 1, user: member.user };
}

export function assessRoleDocument(role) {
  if (!role) return { code: "role_missing", state: "" };
  if ((role.roles || []).length) return { code: "inherited_role_unexpected", state: "" };
  const direct = privilegeTuples(role.privileges || []);
  const inherited = privilegeTuples(role.inheritedPrivileges?.length ? role.inheritedPrivileges : role.privileges || []);
  if (!same(direct, inherited)) return { code: "inherited_privileges_unexpected", state: "" };
  const missing = BASELINE.filter((item) => !direct.includes(item));
  const added = direct.filter((item) => !BASELINE.includes(item));
  if (missing.length || (added.length && !same(added, ADDED))) return { code: "baseline_differs", state: "" };
  return { code: "", state: added.length ? "grant_effective" : "baseline_ready" };
}

function refusal(code) {
  return Object.freeze({
    refused: true,
    code,
    commandsExecuted: false,
    businessWrites: 0,
    indexesCreated: false,
    exitCode: 3,
  });
}

function accepted(state, mode) {
  return Object.freeze({
    refused: false,
    code: mode === "dry-run" ? "dry_run" : state,
    state,
    mode,
    commandsExecuted: mode === "grant" || mode === "rollback",
    businessWrites: 0,
    indexesCreated: false,
    database: "brownstore",
    role: VERIFY_GRANT_ROLE,
    roleDatabase: ROLE_DATABASE,
    member: "brownstore-gini-verify",
    collections: VERIFY_GRANT_COLLECTIONS,
    preservedPrivilegeCount: BASELINE.length,
    exitCode: 0,
  });
}

function publicUsers(users) {
  return (users || []).map((user) => ({
    user: user.user,
    db: user.db,
    roles: (user.roles || []).map((role) => ({ role: role.role, db: role.db })),
  }));
}

async function commandStep(admin, step, body) {
  try {
    return await admin.command(body);
  } catch (err) {
    if (err?.code === 13) {
      const error = new Error("unauthorized");
      error.code = 13;
      error.codeName = "unauthorized";
      error.step = step;
      throw error;
    }
    throw err;
  }
}

async function readRole(admin) {
  const info = await commandStep(admin, "role", {
    rolesInfo: { role: VERIFY_GRANT_ROLE, db: ROLE_DATABASE },
    showPrivileges: true,
    showBuiltinRoles: false,
  });
  return (info.roles || [])[0] || null;
}

async function readMembers(admin) {
  const info = await commandStep(admin, "members", {
    usersInfo: 1,
    showCredentials: false,
    showPrivileges: false,
  });
  return publicUsers(info.users);
}

export async function runGrantOperation({ mode, approval, admin, verify }) {
  const gate = assessGrantApproval(mode, approval);
  if (!gate.ok) return refusal(gate.code);
  if (!admin || typeof admin.command !== "function" || !verify || typeof verify.command !== "function") return refusal("database_unavailable");
  const adminStatus = await commandStep(admin, "identity", { connectionStatus: 1, showPrivileges: true });
  const adminUser = adminStatus?.authInfo?.authenticatedUsers?.[0]?.user;
  if (adminUser !== GRANT_USERNAME_SAFE()) return refusal("privileged_account");
  if (!adminCanGrant(adminStatus)) return refusal("admin_grant_scope_insufficient");
  const role = await readRole(admin);
  const members = assessRoleMembers(await readMembers(admin));
  if (members.code) return refusal(members.code);
  const observed = assessRoleDocument(role);
  if (observed.code) return refusal(observed.code);
  if (mode === "dry-run") {
    if (observed.state !== "baseline_ready") return refusal("grant_already_present");
    return accepted(observed.state, mode);
  }
  if (mode === "verify") return accepted(observed.state, mode);
  if (mode === "grant") {
    if (observed.state !== "baseline_ready") return refusal("grant_already_present");
    await commandStep(admin, "grant", { grantPrivilegesToRole: VERIFY_GRANT_ROLE, privileges: VERIFY_GRANT_PRIVILEGES.map(plain) });
  } else if (mode === "rollback") {
    if (observed.state !== "grant_effective") return refusal("rollback_scope_rejected");
    await commandStep(admin, "rollback", { revokePrivilegesFromRole: VERIFY_GRANT_ROLE, privileges: VERIFY_GRANT_PRIVILEGES.map(plain) });
  } else {
    return refusal("approval_rejected");
  }
  const after = assessRoleDocument(await readRole(admin));
  const expected = mode === "grant" ? "grant_effective" : "baseline_ready";
  if (after.code || after.state !== expected) return refusal(after.code || "baseline_differs");
  const verifyStatus = await verify.command({ connectionStatus: 1, showPrivileges: true });
  const verifyUser = verifyStatus?.authInfo?.authenticatedUsers?.[0]?.user;
  if (verifyUser !== "brownstore-gini-verify") return refusal("identity_unproven");
  return accepted(after.state, mode);
}

function adminCanGrant(status) {
  const privileges = status?.authInfo?.authenticatedUserPrivileges || [];
  const has = (db, action) => privileges.some((item) => item?.resource?.db === db && (item.actions || []).includes(action));
  return has("admin", "grantRole") && has("brownstore", "grantRole") && has("brownstore", "revokeRole");
}

function GRANT_USERNAME_SAFE() {
  return "brownstore-admin";
}

function plain(item) {
  return {
    resource: { db: item.resource.db, collection: item.resource.collection },
    actions: [...item.actions],
  };
}
