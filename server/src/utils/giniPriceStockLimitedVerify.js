/**
 * Limited read-only reconciliation for the existing verify role.
 * It finds only the four collections that role can already read.
 * Commission, audit, result, ownership, and catalog-block evidence stay unread,
 * so every price/stock classification stays unverified. This module grants nothing.
 */
import { GINI_APPROVED_CREATE_PIN, GINI_BLOCKED_CREATE_PILOT, isBlockedCreatePilot } from "../services/giniSkuCreate.js";
import { SKU_8096_OPERATION_LATCHES, PRICE_STOCK_CLASSES } from "./giniPriceStockEligibility.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import {
  EXPECTED_VERIFY_USER,
  GINI_VERIFY_PRIVILEGES,
  REFUSED_USERS,
  assessProductionWriteGates,
  disableAutomaticMigrations,
  readOnlySafetyBlocker,
} from "./giniPriceStockReconcileMongo.js";
import { RECONCILIATION_PAGE_MAX, RECONCILIATION_PAGE_SIZE, priceStockWriteGateEnabled } from "./giniPriceStockReconcile.js";
import { classifyPhase14Privileges } from "./giniReadOnlyPrivileges.js";

export const LIMITED_VERIFY_APPROVAL = "APPROVE-PRICE-STOCK-LIMITED-VERIFY";
const DATABASE = "brownstore";
const READ_ACTIONS = new Set(["find", "listCollections", "listIndexes", "collStats", "dbStats", "killCursors"]);
const WRITE_ACTIONS = new Set([
  "insert", "update", "remove", "createIndex", "dropIndex", "dropCollection",
  "findAndModify", "collMod", "createCollection", "dropDatabase", "grantRole", "revokeRole",
]);

export const LIMITED_FIND_COLLECTIONS = Object.freeze([
  "products",
  "giniskucreateattempts",
  "ginisyncsendstates",
  "platformtaxonomyconfigs",
]);

export const UNAVAILABLE_EVIDENCE = Object.freeze([
  Object.freeze({ evidence: "commission", collection: "commissions" }),
  Object.freeze({ evidence: "audit", collection: "giniproductupdateaudits" }),
  Object.freeze({ evidence: "result", collection: "ginisyncproductresults" }),
  Object.freeze({ evidence: "ownership", collection: "ginivariantparentowners" }),
  Object.freeze({ evidence: "catalogBlock", collection: "catalogblocks" }),
]);

const CONNECTION_COLLECTIONS = Object.freeze(["giniconnections", "giniconnectionpublic"]);

/** Documented roles from the auth migration. This list grants nothing. */
export const DOCUMENTED_ADMIN_PRIVILEGES = Object.freeze([
  Object.freeze({ resource: Object.freeze({ db: "admin", collection: "" }), actions: Object.freeze(["createRole", "createUser", "dropRole", "dropUser", "grantRole", "revokeRole", "viewRole", "viewUser"]) }),
  Object.freeze({ resource: Object.freeze({ db: "brownstore", collection: "" }), actions: Object.freeze(["collMod", "collStats", "createCollection", "createIndex", "dbStats", "dropCollection", "dropIndex", "find", "insert", "killCursors", "listCollections", "listIndexes", "remove", "update"]) }),
  Object.freeze({ resource: Object.freeze({ cluster: true }), actions: Object.freeze(["fsync", "getCmdLineOpts", "getParameter", "hostInfo", "inprog", "listDatabases", "serverStatus", "unlock"]) }),
]);

export const DOCUMENTED_APP_PRIVILEGES = Object.freeze([
  Object.freeze({ resource: Object.freeze({ db: "brownstore", collection: "" }), actions: Object.freeze(["collStats", "dbStats", "find", "insert", "killCursors", "listCollections", "listIndexes", "remove", "update"]) }),
]);

const GRANT_ACTIONS = Object.freeze([
  Object.freeze({ db: "admin", action: "grantRole" }),
  Object.freeze({ db: "brownstore", action: "grantRole" }),
  Object.freeze({ db: "brownstore", action: "revokeRole" }),
]);

const PRODUCT_PROJECTION = Object.freeze({ _id: 1, itemCode: 1, isActive: 1 });
const SEND_PROJECTION = Object.freeze({ _id: 1, productId: 1, sku: 1, skuKey: 1, giniProductId: 1 });
const ATTEMPT_PROJECTION = Object.freeze({ _id: 1, sku: 1, skuKey: 1, productId: 1, status: 1 });
const MAPPING_PROJECTION = Object.freeze({ _id: 1, partner: 1, brownCollectionId: 1, "values.categoryId": 1, "values.subcategoryId": 1 });

function holds(privileges, db, action) {
  return (privileges || []).some((item) => item?.resource?.cluster !== true && item?.resource?.db === db && (item.actions || []).includes(action));
}

function actionsFor(privileges, collection) {
  const found = new Set();
  for (const item of privileges || []) {
    const resource = item?.resource || {};
    if (resource.cluster === true) continue;
    if (resource.db && resource.db !== DATABASE) continue;
    if (resource.collection && resource.collection !== collection) continue;
    for (const action of item.actions || []) found.add(String(action));
  }
  return found;
}

function privilegeProblems(privileges) {
  const missing = [];
  const writeGrants = [];
  for (const item of privileges || []) {
    for (const action of item?.actions || []) {
      if (WRITE_ACTIONS.has(action) || !READ_ACTIONS.has(action)) writeGrants.push({ collection: String(item?.resource?.collection || ""), action: String(action) });
    }
  }
  for (const collection of LIMITED_FIND_COLLECTIONS) {
    if (!actionsFor(privileges, collection).has("find")) missing.push({ collection, action: "find" });
  }
  return {
    missing: Object.freeze(missing),
    writeGrants: Object.freeze(writeGrants),
  };
}

export function assessLimitedVerifyPrivileges(privileges = []) {
  const problems = privilegeProblems(privileges);
  if (problems.writeGrants.length) return { code: "write_permission_present", ...problems };
  if (problems.missing.length) return { code: "read_permission_missing", ...problems };
  return { code: "", ...problems };
}

function effectivePrivileges(authInfo) {
  const lists = [];
  const push = (value) => {
    if (Array.isArray(value)) lists.push(...value);
  };
  push(authInfo?.authenticatedUserPrivileges);
  const roles = Array.isArray(authInfo?.authenticatedUserRoles) ? authInfo.authenticatedUserRoles : [];
  for (const role of roles) {
    push(role?.privileges);
    push(role?.inheritedPrivileges);
  }
  return lists;
}

export function assessLimitedVerifyIdentity(status) {
  const authInfo = status?.authInfo;
  const users = Array.isArray(authInfo?.authenticatedUsers) ? authInfo.authenticatedUsers : [];
  if (users.length !== 1) return { code: "identity_unproven", privileges: [] };
  const user = String(users[0]?.user || "");
  const database = String(users[0]?.db || "");
  if (!user || (database !== DATABASE && database !== "admin")) return { code: "identity_unproven", privileges: [] };
  if (REFUSED_USERS.includes(user) || user !== EXPECTED_VERIFY_USER) return { code: "privileged_account", privileges: [] };
  const classification = classifyPhase14Privileges(authInfo).classification;
  const privileges = effectivePrivileges(authInfo);
  if (classification === "write") return { code: "write_permission_present", privileges };
  if (classification !== "read_only") return { code: "read_only_unverified", privileges };
  const assessed = assessLimitedVerifyPrivileges(privileges);
  if (assessed.code) return { code: assessed.code, privileges, missing: assessed.missing, writeGrants: assessed.writeGrants };
  return { code: "", privileges, public: Object.freeze({ user, database, classification }) };
}

function missingActions(privileges) {
  return GRANT_ACTIONS.filter((item) => !holds(privileges, item.db, item.action));
}

export function explainFullReconcileRoute() {
  const principals = [
    { user: "brownstore-gini-verify", role: "brownstoreGiniVerify", privileges: GINI_VERIFY_PRIVILEGES },
    { user: "brownstore-app", role: "brownstoreApp", privileges: DOCUMENTED_APP_PRIVILEGES },
    { user: "brownstore-admin", role: "brownstoreAdmin", privileges: DOCUMENTED_ADMIN_PRIVILEGES },
  ].map((item) => {
    const missing = missingActions(item.privileges);
    return Object.freeze({
      user: item.user,
      role: item.role,
      holdsRequiredActions: missing.length === 0,
      missingActions: Object.freeze(missing),
    });
  });
  const ready = principals.filter((item) => item.holdsRequiredActions);
  return Object.freeze({
    mode: "documented_role_review",
    connects: false,
    changesPrivileges: false,
    fullReconcileUnreadCollections: Object.freeze(UNAVAILABLE_EVIDENCE.map((item) => item.collection)),
    requiredExistingActions: GRANT_ACTIONS,
    principals: Object.freeze(principals),
    authorizedAdministrationPrincipal: "",
    principalCount: ready.length,
    observedGrantDryRun: "admin_grant_scope_insufficient",
    futureRoute: "No documented principal holds grantRole on admin together with grantRole and revokeRole on brownstore. The five unread collections stay ungranted. A future full reconciliation can run as brownstore-gini-verify only after a principal that already has those three actions grants find on those collections. This review does not create that principal and does not change brownstore-admin.",
  });
}

function gatesEnabled(env) {
  return priceStockWriteGateEnabled(env || process.env) || priceStockWriteGateEnabled(process.env);
}

function emptyClassCounts() {
  return Object.fromEntries(PRICE_STOCK_CLASSES.map((name) => [name, 0]));
}

function clampPageSize(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return RECONCILIATION_PAGE_SIZE;
  return Math.min(number, RECONCILIATION_PAGE_MAX);
}

function refused(pageSize, code, extra = {}) {
  const counts = emptyClassCounts();
  return Object.freeze({
    mode: "limited_verify_reconciliation",
    refused: true,
    code,
    eligibility: "unverified",
    remoteVerification: "not_requested",
    liveGets: 0,
    giniRequests: 0,
    databaseWrites: 0,
    writesEnabled: false,
    authorizesWrite: false,
    authorizesUpdate: false,
    automaticRetry: false,
    persisted: false,
    latchFilesRead: false,
    sku8096LatchCount: SKU_8096_OPERATION_LATCHES.length,
    latchesAuthorizeWrite: false,
    pageSize,
    pages: 0,
    scanned: 0,
    retainedRows: 0,
    productCount: 0,
    counts: Object.freeze(counts),
    collectionsRead: Object.freeze([]),
    collectionsNotRead: Object.freeze([...UNAVAILABLE_EVIDENCE.map((item) => item.collection), ...CONNECTION_COLLECTIONS]),
    missingPermissions: Object.freeze(extra.missing || []),
    writeGrants: Object.freeze(extra.writeGrants || []),
    complete: false,
  });
}

async function readFind(collection, filter, projection, limit) {
  let query = collection.find(filter, { projection });
  if (typeof query.sort === "function") query = query.sort({ _id: 1 });
  if (typeof query.limit === "function") query = query.limit(limit);
  const rows = typeof query.toArray === "function" ? await query.toArray() : await query;
  return Array.isArray(rows) ? rows : [];
}

function monotonic(rows, afterId) {
  let previous = String(afterId ?? "");
  for (const row of rows) {
    const id = String(row?._id ?? "");
    if (!id || id <= previous) return false;
    previous = id;
  }
  return true;
}

async function pageCollection(collection, projection, pageSize, onRow) {
  let afterId = null;
  let count = 0;
  let pages = 0;
  let drift = false;
  for (;;) {
    const filter = afterId == null ? {} : { _id: { $gt: afterId } };
    const rows = await readFind(collection, filter, projection, pageSize);
    if (!rows.length) break;
    pages += 1;
    if (rows.length > pageSize || !monotonic(rows, afterId)) drift = true;
    for (const row of rows) onRow(row);
    count += rows.length;
    const next = rows[rows.length - 1]?._id;
    if (next == null || String(next) === String(afterId)) {
      drift = true;
      break;
    }
    afterId = next;
    if (rows.length < pageSize) break;
    if (drift) break;
  }
  return { count, pages, drift };
}

function statusKey(value) {
  const text = String(value ?? "").trim();
  if (!text || text.length > 40) return "unreadable";
  return text;
}

function presentId(value) {
  return String(value ?? "").trim();
}

function bump(map, key) {
  map.set(key, (map.get(key) || 0) + 1);
}

function frozenMap(map) {
  return Object.freeze(Object.fromEntries([...map.entries()].sort((left, right) => left[0].localeCompare(right[0]))));
}

async function collectionCount(db, name) {
  try {
    const stats = await db.command({ collStats: name });
    const count = Number(stats?.count);
    return Number.isInteger(count) && count >= 0 ? count : null;
  } catch (err) {
    if (err?.code === 26) return 0;
    return null;
  }
}

function pinProduct(row) {
  const sku = row?.itemCode;
  const productId = row?._id;
  return {
    blocked: isBlockedCreatePilot(sku, productId),
    approvedPin: giniSkuKey(sku) === giniSkuKey(GINI_APPROVED_CREATE_PIN.sku) || String(productId || "") === GINI_APPROVED_CREATE_PIN.productId,
  };
}

function pinSend(row) {
  const sku = row?.sku || row?.skuKey;
  const productId = row?.productId;
  return {
    blocked: isBlockedCreatePilot(sku, productId),
    approvedPin: giniSkuKey(sku) === giniSkuKey(GINI_APPROVED_CREATE_PIN.sku) || String(productId || "") === GINI_APPROVED_CREATE_PIN.productId,
    linked: presentId(row?.giniProductId) !== "",
  };
}

export async function runLimitedVerifyReconciliation(options = {}) {
  const pageSize = clampPageSize(options.pageSize);
  const assessed = assessLimitedVerifyPrivileges(options.privileges);
  if (assessed.code) return refused(pageSize, assessed.code, assessed);
  const gates = assessProductionWriteGates(options.pm2List);
  if (gates.unproven) return refused(pageSize, "write_gates_unproven");
  if (!gates.writeGatesDisabled || gatesEnabled(options.env)) return refused(pageSize, "write_gates_enabled");
  if (typeof options.safety !== "function") return refused(pageSize, "maintenance_unproven");
  const safetyCode = await options.safety();
  if (safetyCode) return refused(pageSize, String(safetyCode));
  if (!options.db || typeof options.db.collection !== "function" || typeof options.db.command !== "function") {
    return refused(pageSize, "database_unavailable");
  }
  const started = performance.now();
  const heapBefore = process.memoryUsage().heapUsed;
  let peakHeap = heapBefore;
  const skuCounts = new Map();
  const attemptStatuses = new Map();
  const blockedAttemptStatuses = new Map();
  let activeFalse = 0;
  let missingItemCode = 0;
  let blockedProducts = 0;
  let approvedProducts = 0;
  let storedLinks = 0;
  let sendWithoutLink = 0;
  let blockedSendStates = 0;
  let blockedStoredLinks = 0;
  let approvedSendStates = 0;
  let approvedStoredLinks = 0;
  let blockedAttempts = 0;
  let giniMappings = 0;
  let giniMappingsComplete = 0;
  let otherMappings = 0;
  let drift = false;
  let pages = 0;

  const products = await pageCollection(options.db.collection("products"), PRODUCT_PROJECTION, pageSize, (row) => {
    const sku = presentId(row.itemCode);
    if (!sku) missingItemCode += 1;
    else bump(skuCounts, giniSkuKey(sku));
    if (row.isActive === false) activeFalse += 1;
    const pin = pinProduct(row);
    if (pin.blocked) blockedProducts += 1;
    if (pin.approvedPin) approvedProducts += 1;
  });
  pages += products.pages;
  drift = drift || products.drift;
  peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);

  const sends = await pageCollection(options.db.collection("ginisyncsendstates"), SEND_PROJECTION, pageSize, (row) => {
    const linked = presentId(row.giniProductId) !== "";
    if (linked) storedLinks += 1;
    else sendWithoutLink += 1;
    const pin = pinSend(row);
    if (pin.blocked) {
      blockedSendStates += 1;
      if (pin.linked) blockedStoredLinks += 1;
    }
    if (pin.approvedPin) {
      approvedSendStates += 1;
      if (pin.linked) approvedStoredLinks += 1;
    }
  });
  pages += sends.pages;
  drift = drift || sends.drift;

  const attempts = await pageCollection(options.db.collection("giniskucreateattempts"), ATTEMPT_PROJECTION, pageSize, (row) => {
    const key = statusKey(row.status);
    bump(attemptStatuses, key);
    if (isBlockedCreatePilot(row.sku || row.skuKey, row.productId)) {
      blockedAttempts += 1;
      bump(blockedAttemptStatuses, key);
    }
  });
  pages += attempts.pages;
  drift = drift || attempts.drift;

  const mappings = await pageCollection(options.db.collection("platformtaxonomyconfigs"), MAPPING_PROJECTION, pageSize, (row) => {
    const category = presentId(row?.values?.categoryId);
    const subcategory = presentId(row?.values?.subcategoryId);
    if (row?.partner === "gini") {
      giniMappings += 1;
      if (category && subcategory) giniMappingsComplete += 1;
    } else otherMappings += 1;
  });
  pages += mappings.pages;
  drift = drift || mappings.drift;
  peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);

  const counts = emptyClassCounts();
  counts.UNCERTAIN = products.count;
  let duplicateSkuKeyCount = 0;
  let productsInDuplicateSkuKeys = 0;
  for (const count of skuCounts.values()) {
    if (count > 1) {
      duplicateSkuKeyCount += 1;
      productsInDuplicateSkuKeys += count;
    }
  }
  const comparisons = {};
  for (const name of LIMITED_FIND_COLLECTIONS) {
    const scanned = name === "products" ? products.count : name === "ginisyncsendstates" ? sends.count : name === "giniskucreateattempts" ? attempts.count : mappings.count;
    const stored = await collectionCount(options.db, name);
    comparisons[name] = stored == null ? "unproven" : stored === scanned;
    if (stored != null && stored !== scanned) drift = true;
  }
  const countUnproven = Object.values(comparisons).includes("unproven");
  const evidenceUnavailable = Math.max(0, products.count - blockedProducts);
  return Object.freeze({
    mode: "limited_verify_reconciliation",
    refused: false,
    code: "",
    eligibility: "unverified",
    remoteVerification: "not_requested",
    liveGets: 0,
    giniRequests: 0,
    databaseWrites: 0,
    writesEnabled: false,
    authorizesWrite: false,
    authorizesUpdate: false,
    automaticRetry: false,
    persisted: false,
    latchFilesRead: false,
    sku8096LatchCount: SKU_8096_OPERATION_LATCHES.length,
    latchesAuthorizeWrite: false,
    pageSize,
    pages,
    scanned: products.count,
    retainedRows: 0,
    productCount: products.count,
    catalog: Object.freeze({
      products: products.count,
      isActiveFalse: activeFalse,
      isActiveNotFalse: products.count - activeFalse,
      missingItemCode,
      duplicateSkuKeyCount,
      productsInDuplicateSkuKeys,
    }),
    storedLinks: Object.freeze({
      sendStates: sends.count,
      withGiniProductId: storedLinks,
      withoutGiniProductId: sendWithoutLink,
    }),
    createAttempts: Object.freeze({
      total: attempts.count,
      byStatus: frozenMap(attemptStatuses),
    }),
    mappings: Object.freeze({
      gini: giniMappings,
      giniWithCategoryAndSubcategory: giniMappingsComplete,
      giniIncomplete: giniMappings - giniMappingsComplete,
      otherPartner: otherMappings,
    }),
    pins: Object.freeze({
      sku11819: Object.freeze({
        sku: GINI_BLOCKED_CREATE_PILOT.sku,
        products: blockedProducts,
        sendStates: blockedSendStates,
        storedLinks: blockedStoredLinks,
        attempts: blockedAttempts,
        attemptStatuses: frozenMap(blockedAttemptStatuses),
        remoteVerification: "not_requested",
        classification: "UNCERTAIN",
        code: "create_pilot_refused",
      }),
      sku8096: Object.freeze({
        products: approvedProducts,
        sendStates: approvedSendStates,
        storedLinks: approvedStoredLinks,
        latchFilesRead: false,
        latchCount: SKU_8096_OPERATION_LATCHES.length,
        latchesAuthorizeWrite: false,
        classification: "UNCERTAIN",
        code: "evidence_unavailable",
      }),
    }),
    counts: Object.freeze(counts),
    reasons: Object.freeze([
      Object.freeze({ classification: "UNCERTAIN", code: "create_pilot_refused", count: blockedProducts }),
      Object.freeze({ classification: "UNCERTAIN", code: "evidence_unavailable", count: evidenceUnavailable }),
    ].filter((row) => row.count > 0)),
    unavailableEvidence: Object.freeze(UNAVAILABLE_EVIDENCE.map((item) => item.evidence)),
    collectionsRead: LIMITED_FIND_COLLECTIONS,
    collectionsNotRead: Object.freeze([...UNAVAILABLE_EVIDENCE.map((item) => item.collection), ...CONNECTION_COLLECTIONS]),
    countAgreement: Object.freeze(comparisons),
    catalogDrift: drift,
    consistentPagination: drift === false,
    complete: drift === false && countUnproven === false,
    ownership: "unverified",
    runtimeMs: Math.round(performance.now() - started),
    memory: Object.freeze({ heapBefore, heapAfter: process.memoryUsage().heapUsed, peakHeap }),
  });
}

export async function executeLimitedVerify(options = {}) {
  const pageSize = clampPageSize(options.pageSize);
  const gates = assessProductionWriteGates(options.pm2List);
  if (gates.unproven) return refused(pageSize, "write_gates_unproven");
  if (!gates.writeGatesDisabled || gatesEnabled(options.env)) return refused(pageSize, "write_gates_enabled");
  if (typeof options.safety !== "function") return refused(pageSize, "maintenance_unproven");
  const safetyCode = await options.safety();
  if (safetyCode) return refused(pageSize, String(safetyCode));
  if (!options.client || typeof options.client.db !== "function") return refused(pageSize, "database_unavailable");
  const restore = await disableAutomaticMigrations();
  try {
    const db = options.client.db(DATABASE);
    if (!db || db.databaseName !== DATABASE) return refused(pageSize, "database_namespace_rejected");
    let status;
    try {
      status = await db.command({ connectionStatus: 1, showPrivileges: true });
    } catch {
      return refused(pageSize, "identity_unproven");
    }
    const identity = assessLimitedVerifyIdentity(status);
    if (identity.code) return refused(pageSize, identity.code, identity);
    const report = await runLimitedVerifyReconciliation({
      db,
      privileges: identity.privileges,
      pm2List: options.pm2List,
      safety: async () => "",
      pageSize,
      env: {},
    });
    return Object.freeze({
      ...report,
      identity: identity.public,
      giniRequests: 0,
      databaseWrites: 0,
    });
  } finally {
    restore();
  }
}

export async function readOnlyLimitedSafety(env) {
  return readOnlySafetyBlocker(env);
}
