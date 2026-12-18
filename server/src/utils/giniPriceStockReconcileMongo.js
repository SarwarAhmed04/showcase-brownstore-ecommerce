/**
 * Read-only MongoDB adapter for price/stock catalog reconciliation.
 * It issues finds only. It does not create indexes, migrate models, or call Gini.
 * Production execution is not started from this module.
 */
import { classifyPhase14Privileges } from "./giniReadOnlyPrivileges.js";
import { giniSkuKey } from "./giniSyncOnePlan.js";
import { ei8888PricePatchWritesEnabled, ke20PricePatchWritesEnabled } from "./giniVariantPricePatchPlan.js";
import { giniSkuCreateWriteGateStatus } from "./giniSkuCreateGates.js";
import { skuCreatePilotBlocker } from "./giniSkuCreatePilotSafety.js";
import { giniWriteGateStatus } from "./giniWriteGateStatus.js";
import {
  RECONCILIATION_PAGE_MAX,
  RECONCILIATION_PAGE_SIZE,
  WRITE_GATE_NAMES,
  priceStockWriteGateEnabled,
  reconcilePriceStockCatalog,
} from "./giniPriceStockReconcile.js";

const DATABASE = "brownstore";
export const LOCAL_RECONCILE_APPROVAL = "APPROVE-LOCAL-READ-ONLY-RECONCILE";
export const EXPECTED_VERIFY_USER = "brownstore-gini-verify";
export const REFUSED_USERS = Object.freeze(["brownstore-app", "brownstore-admin"]);
export const RESULT_READ_STRATEGY = Object.freeze({
  rejected: "per-product giniProductId $in",
  reason: "ginisyncproductresults has no giniProductId index",
  accepted: "one forward _id scan keeping the latest projected row per giniProductId",
  indexCreated: false,
});
const SHARED_CAP = 500;
const ROLE_NAME = "brownstore-gini-verify";
const WRITE_ACTIONS = new Set([
  "insert",
  "update",
  "remove",
  "createIndex",
  "dropIndex",
  "dropCollection",
  "findAndModify",
  "collMod",
]);

export const REQUIRED_READS = Object.freeze([
  Object.freeze({
    collection: "products",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["_id", "itemCode", "price", "discountPrice", "ibsherDiscountPrice", "isActive", "name", "description", "brand", "variants", "collectionName", "category", "subCategory", "createdBy", "overrides"]),
    indexes: Object.freeze([
      Object.freeze({ key: Object.freeze({ _id: 1 }) }),
      Object.freeze({ key: Object.freeze({ itemCode: 1 }) }),
    ]),
  }),
  Object.freeze({
    collection: "commissions",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["partner", "scope", "targetId", "percentage", "isActive", "vendorId", "brandId", "categoryId", "subCategoryId", "collectionId", "filterPath"]),
    indexes: Object.freeze([Object.freeze({ key: Object.freeze({ partner: 1 }) })]),
  }),
  Object.freeze({
    collection: "ginisyncsendstates",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["productId", "sku", "skuKey", "giniProductId", "payloadHash", "createPayloadHash", "originalGiniProductId"]),
    indexes: Object.freeze([
      Object.freeze({ key: Object.freeze({ productId: 1 }), unique: true }),
      Object.freeze({ key: Object.freeze({ skuKey: 1 }), unique: true }),
    ]),
  }),
  Object.freeze({
    collection: "giniskucreateattempts",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["sku", "skuKey", "productId", "status", "giniProductId"]),
    indexes: Object.freeze([
      Object.freeze({ key: Object.freeze({ skuKey: 1 }), unique: true }),
      Object.freeze({ key: Object.freeze({ productId: 1 }), unique: true }),
    ]),
  }),
  Object.freeze({
    collection: "giniproductupdateaudits",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["sku", "skuKey", "giniProductId", "requestSent", "status", "kind", "previousPayloadHash", "nextPayloadHash", "confirmsPayloadHash", "changes", "body", "createdAt"]),
    indexes: Object.freeze([Object.freeze({ key: Object.freeze({ skuKey: 1, createdAt: -1 }) })]),
  }),
  Object.freeze({
    collection: "ginisyncproductresults",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["giniProductId", "skuKey", "payloadHash", "classification", "giniPrice", "quantity", "imageCount", "createdAt"]),
    indexes: Object.freeze([
      Object.freeze({ key: Object.freeze({ jobId: 1, productId: 1 }), unique: true }),
      Object.freeze({ key: Object.freeze({ giniProductId: 1 }), presentInSchema: false }),
    ]),
  }),
  Object.freeze({
    collection: "platformtaxonomyconfigs",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["partner", "brownCollectionId", "values"]),
    indexes: Object.freeze([Object.freeze({ key: Object.freeze({ partner: 1, brownCollectionId: 1 }), unique: true })]),
  }),
  Object.freeze({
    collection: "ginivariantparentowners",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["skuKey", "productId", "status"]),
    indexes: Object.freeze([Object.freeze({ key: Object.freeze({ skuKey: 1 }), unique: true })]),
  }),
  Object.freeze({
    collection: "catalogblocks",
    actions: Object.freeze(["find"]),
    projection: Object.freeze(["vendorId", "brandId"]),
    indexes: Object.freeze([Object.freeze({ key: Object.freeze({ vendorId: 1, brandId: 1 }), unique: true })]),
  }),
]);

/** Documented effective privileges of the existing verify role. This list grants nothing. */
export const GINI_VERIFY_PRIVILEGES = Object.freeze([
  Object.freeze({ resource: Object.freeze({ db: DATABASE, collection: "products" }), actions: Object.freeze(["collStats", "find", "listIndexes"]) }),
  Object.freeze({ resource: Object.freeze({ db: DATABASE, collection: "giniskucreateattempts" }), actions: Object.freeze(["collStats", "find", "listIndexes"]) }),
  Object.freeze({ resource: Object.freeze({ db: DATABASE, collection: "ginisyncsendstates" }), actions: Object.freeze(["collStats", "find", "listIndexes"]) }),
  Object.freeze({ resource: Object.freeze({ db: DATABASE, collection: "platformtaxonomyconfigs" }), actions: Object.freeze(["collStats", "find", "listIndexes"]) }),
  Object.freeze({ resource: Object.freeze({ db: DATABASE, collection: "giniconnectionpublic" }), actions: Object.freeze(["find"]) }),
  Object.freeze({ resource: Object.freeze({ db: DATABASE, collection: "giniconnections" }), actions: Object.freeze(["collStats"]) }),
  Object.freeze({ resource: Object.freeze({ db: DATABASE, collection: "" }), actions: Object.freeze(["dbStats", "listCollections"]) }),
]);

const PROJECTION = new Map(REQUIRED_READS.map((item) => [item.collection, Object.fromEntries(item.projection.map((field) => [field, 1]))]));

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

export function compareVerifyPrivileges(privileges = GINI_VERIFY_PRIVILEGES) {
  const missing = [];
  const writeGrants = [];
  for (const requirement of REQUIRED_READS) {
    const actions = actionsFor(privileges, requirement.collection);
    for (const action of requirement.actions) {
      if (!actions.has(action)) missing.push({ collection: requirement.collection, action });
    }
    for (const action of actions) {
      if (WRITE_ACTIONS.has(action)) writeGrants.push({ collection: requirement.collection, action });
    }
  }
  return Object.freeze({
    role: ROLE_NAME,
    database: DATABASE,
    missing: Object.freeze(missing),
    writeGrants: Object.freeze(writeGrants),
    connectionCollectionsReadable: false,
  });
}

export function describeReadOnlyAdapter() {
  const comparison = compareVerifyPrivileges();
  return Object.freeze({
    role: ROLE_NAME,
    database: DATABASE,
    requiredReads: REQUIRED_READS,
    grantedByVerifyRole: GINI_VERIFY_PRIVILEGES,
    missingPermissions: comparison.missing,
    writeGrants: comparison.writeGrants,
    indexesCreated: false,
    categoryTreeSource: "not_loaded",
    futureCommand: "node src/scripts/giniPriceStockReconcile.js --read-only-reconcile",
    productionExecution: "not_approved",
  });
}

export function assessProductionWriteGates(pm2List) {
  const matches = (Array.isArray(pm2List) ? pm2List : []).filter((item) => item?.name === "server");
  if (matches.length !== 1) return { writeGatesDisabled: false, unproven: true };
  const source = matches[0].pm2_env || {};
  const picked = {};
  for (const name of WRITE_GATE_NAMES) {
    if (Object.prototype.hasOwnProperty.call(source, name)) picked[name] = source[name];
  }
  for (const name of WRITE_GATE_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(picked, name)) continue;
    if (picked[name] !== "true" && picked[name] !== "false") return { writeGatesDisabled: false, unproven: true };
  }
  let status;
  let create;
  let ke20;
  let ei;
  try {
    status = giniWriteGateStatus(picked);
    create = giniSkuCreateWriteGateStatus(picked);
    ke20 = ke20PricePatchWritesEnabled(picked) === true;
    ei = ei8888PricePatchWritesEnabled(picked) === true;
  } catch {
    return { writeGatesDisabled: false, unproven: true };
  }
  const flags = [
    status?.updateWritesEnabled,
    status?.allowLiveUpdateWrites,
    status?.otherWriteGateEnabled,
    create?.createWritesEnabled,
    create?.foreignWriteGatesEnabled,
  ];
  if (flags.some((flag) => flag !== true && flag !== false)) return { writeGatesDisabled: false, unproven: true };
  const helperEnabled = flags.some((flag) => flag === true) || ke20 || ei;
  const literal = WRITE_GATE_NAMES.some((name) => picked[name] === "true");
  if (literal !== helperEnabled) return { writeGatesDisabled: false, unproven: true };
  return { writeGatesDisabled: helperEnabled !== true, unproven: false };
}

export async function readOnlySafetyBlocker(env) {
  return skuCreatePilotBlocker(env);
}

function refused(pageSize, code, extra = {}) {
  return Object.freeze({
    mode: "read_only_mongo_reconciliation",
    refused: true,
    code,
    remoteVerification: "not_requested",
    categoryTreeSource: "not_loaded",
    liveGets: 0,
    giniRequests: 0,
    databaseWrites: 0,
    writesEnabled: false,
    authorizesWrite: false,
    automaticRetry: false,
    persisted: false,
    latchFilesRead: false,
    pageSize,
    pages: 0,
    scanned: 0,
    retainedRows: 0,
    productCount: 0,
    catalogDrift: false,
    consistentPagination: false,
    complete: false,
    counts: Object.freeze({}),
    missingPermissions: Object.freeze(extra.missingPermissions || []),
    writeGrants: Object.freeze(extra.writeGrants || []),
  });
}

async function readFind(collection, filter, projection, limit) {
  let query = collection.find(filter, { projection });
  if (typeof query.sort === "function") query = query.sort({ _id: 1 });
  if (typeof query.limit === "function") query = query.limit(limit);
  if (typeof query.lean === "function") query = query.lean();
  const rows = typeof query.toArray === "function" ? await query.toArray() : await query;
  return Array.isArray(rows) ? rows : [];
}

function normalizeProduct(row) {
  const collectionId = String(row.collectionName?._id || (typeof row.collectionName === "string" ? row.collectionName : "") || "");
  const collectionName = row.collectionName && typeof row.collectionName === "object"
    ? row.collectionName
    : { _id: collectionId };
  return { ...row, collectionId, collectionName };
}

function monotonic(rows, afterId) {
  let previous = String(afterId || "");
  for (const row of rows) {
    const id = String(row?._id || "");
    if (!id || id <= previous) return false;
    previous = id;
  }
  return true;
}

async function loadResultIndex(db, state) {
  const projection = PROJECTION.get("ginisyncproductresults");
  const index = new Map();
  let afterId = "";
  const pageSize = 100;
  for (;;) {
    const rows = await readFind(
      db.collection("ginisyncproductresults"),
      afterId ? { _id: { $gt: afterId } } : {},
      projection,
      pageSize
    );
    state.resultPages += 1;
    if (!rows.length) break;
    for (const row of rows) {
      const id = String(row.giniProductId || "");
      if (!id) continue;
      const previous = index.get(id);
      if (!previous || String(row.createdAt || "") >= String(previous.createdAt || "")) index.set(id, row);
    }
    const next = rows[rows.length - 1]._id;
    if (!next || String(next) === String(afterId)) {
      state.drift = true;
      break;
    }
    afterId = next;
    if (rows.length < pageSize) break;
  }
  state.resultIndexEntries = index.size;
  return index;
}

function createSource(db, pageSize, state) {
  const evidenceCap = pageSize * 20;
  return {
    pageSize,
    async loadShared() {
      state.resultIndex = await loadResultIndex(db, state);
      const rules = await readFind(db.collection("commissions"), { partner: "gini" }, PROJECTION.get("commissions"), SHARED_CAP + 1);
      const blocks = await readFind(db.collection("catalogblocks"), {}, PROJECTION.get("catalogblocks"), SHARED_CAP + 1);
      const owners = await readFind(db.collection("ginivariantparentowners"), {}, PROJECTION.get("ginivariantparentowners"), SHARED_CAP + 1);
      if (rules.length > SHARED_CAP || blocks.length > SHARED_CAP || owners.length > SHARED_CAP) state.truncated = true;
      const protectedKeys = new Set();
      for (const owner of owners.slice(0, SHARED_CAP)) {
        if (owner.status === "approved" || owner.status === "verified_remote") protectedKeys.add(String(owner.skuKey || ""));
      }
      return { commissionRules: rules.slice(0, SHARED_CAP), categories: null, blocks: blocks.slice(0, SHARED_CAP), protectedKeys };
    },
    async readIdPage({ afterId, limit }) {
      const rows = await readFind(
        db.collection("products"),
        afterId ? { _id: { $gt: afterId } } : {},
        { _id: 1, itemCode: 1 },
        limit
      );
      state.idRows += rows.length;
      if (rows.length > limit || !monotonic(rows, afterId)) state.drift = true;
      return rows;
    },
    async readProductPage({ afterId, limit }) {
      const rows = await readFind(
        db.collection("products"),
        afterId ? { _id: { $gt: afterId } } : {},
        PROJECTION.get("products"),
        limit
      );
      state.productRows += rows.length;
      if (rows.length > limit || !monotonic(rows, afterId)) state.drift = true;
      return rows.map(normalizeProduct);
    },
    async readPageEvidence(products) {
      const ids = products.map((product) => String(product._id));
      const skuKeys = products.map((product) => giniSkuKey(product.itemCode)).filter(Boolean);
      const sends = await readFind(db.collection("ginisyncsendstates"), { productId: { $in: ids } }, PROJECTION.get("ginisyncsendstates"), evidenceCap);
      const attempts = await readFind(db.collection("giniskucreateattempts"), { skuKey: { $in: skuKeys } }, PROJECTION.get("giniskucreateattempts"), evidenceCap);
      const audits = await readFind(db.collection("giniproductupdateaudits"), { skuKey: { $in: skuKeys } }, PROJECTION.get("giniproductupdateaudits"), evidenceCap);
      const giniIds = sends.map((row) => String(row.giniProductId || "")).filter(Boolean);
      const createResults = [];
      for (const id of giniIds) {
        const row = state.resultIndex?.get(id);
        if (row) createResults.push(row);
      }
      const collectionIds = products.map((product) => String(product.collectionId || "")).filter(Boolean);
      const taxonomy = collectionIds.length
        ? await readFind(db.collection("platformtaxonomyconfigs"), { partner: "gini", brownCollectionId: { $in: collectionIds } }, PROJECTION.get("platformtaxonomyconfigs"), evidenceCap)
        : [];
      if ([sends, attempts, audits, createResults, taxonomy].some((rows) => rows.length >= evidenceCap)) state.truncated = true;
      return { sends, attempts, audits, createResults, taxonomy };
    },
  };
}

function rollup(report, state, pageSize) {
  const reasons = report.reasons || [];
  const historicalHoldCount = reasons
    .filter((row) => row.code === "historical_sku_hold" || row.code === "historical_sku_unresolved")
    .reduce((sum, row) => sum + row.count, 0);
  const catalogDrift = state.drift || state.idRows !== state.productRows || report.scanned !== state.productRows;
  return Object.freeze({
    ...report,
    mode: "read_only_mongo_reconciliation",
    liveGets: 0,
    giniRequests: 0,
    databaseWrites: 0,
    productCount: state.productRows,
    idScanCount: state.idRows,
    catalogDrift,
    consistentPagination: catalogDrift === false && state.truncated === false,
    complete: state.truncated === false && catalogDrift === false,
    storedLinkCount: Math.max(0, report.scanned - (report.localDeltaCounts?.no_stored_id || 0)),
    historicalHoldCount,
    mappingCount: report.counts?.MISSING_MAPPING || 0,
    ownershipConflictCount: report.counts?.OWNERSHIP_CONFLICT || 0,
    uncertainCount: report.counts?.UNCERTAIN || 0,
    pageSize,
    missingPermissions: Object.freeze([]),
    resultLookup: "id_scan",
    perProductResultQueries: 0,
    resultIndexEntries: state.resultIndexEntries || 0,
  });
}

export async function runReadOnlyReconciliation(options = {}) {
  const pageSize = Math.min(RECONCILIATION_PAGE_MAX, Math.max(1, Number(options.pageSize) || RECONCILIATION_PAGE_SIZE));
  const comparison = compareVerifyPrivileges(options.privileges || GINI_VERIFY_PRIVILEGES);
  if (comparison.writeGrants.length) return refused(pageSize, "write_permission_present", comparison);
  if (comparison.missing.length) return refused(pageSize, "read_permission_missing", comparison);
  const gates = assessProductionWriteGates(options.pm2List);
  if (gates.unproven) return refused(pageSize, "write_gates_unproven");
  if (!gates.writeGatesDisabled || priceStockWriteGateEnabled(process.env)) return refused(pageSize, "write_gates_enabled");
  if (typeof options.safety !== "function") return refused(pageSize, "maintenance_unproven");
  const safetyCode = await options.safety();
  if (safetyCode) return refused(pageSize, String(safetyCode));
  if (!options.db || typeof options.db.collection !== "function") return refused(pageSize, "database_unavailable");
  const state = { idRows: 0, productRows: 0, drift: false, truncated: false, resultPages: 0, resultIndexEntries: 0 };
  const source = createSource(options.db, pageSize, state);
  const report = await reconcilePriceStockCatalog(source, { pageSize, env: {} });
  const rolled = rollup(report, state, pageSize);
  if (state.truncated) return Object.freeze({ ...rolled, code: "evidence_truncated", complete: false, consistentPagination: false });
  return rolled;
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

export function assessAuthenticatedIdentity(status) {
  const authInfo = status?.authInfo;
  const users = Array.isArray(authInfo?.authenticatedUsers) ? authInfo.authenticatedUsers : [];
  if (users.length !== 1) return { code: "identity_unproven", privileges: [] };
  const user = String(users[0]?.user || "");
  const database = String(users[0]?.db || "");
  if (!user || (database !== DATABASE && database !== "admin")) return { code: "identity_unproven", privileges: [] };
  if (REFUSED_USERS.includes(user)) return { code: "privileged_account", privileges: [] };
  if (user !== EXPECTED_VERIFY_USER) return { code: "identity_unproven", privileges: [] };
  const classification = classifyPhase14Privileges(authInfo).classification;
  const privileges = effectivePrivileges(authInfo);
  if (classification === "write") return { code: "write_permission_present", privileges };
  if (classification !== "read_only") return { code: "read_only_unverified", privileges };
  const comparison = compareVerifyPrivileges(privileges);
  if (comparison.writeGrants.length) return { code: "write_permission_present", privileges, writeGrants: comparison.writeGrants };
  if (comparison.missing.length) return { code: "read_permission_missing", privileges, missing: comparison.missing };
  return {
    code: "",
    privileges,
    public: Object.freeze({ user, database, classification }),
  };
}

function collectStages(node, found = []) {
  if (!node || typeof node !== "object") return found;
  if (typeof node.stage === "string") found.push(node.stage);
  for (const key of ["inputStage", "thenStage", "queryPlan", "winningPlan"]) {
    const child = node[key];
    if (Array.isArray(child)) child.forEach((item) => collectStages(item, found));
    else collectStages(child, found);
  }
  if (Array.isArray(node.inputStages)) node.inputStages.forEach((item) => collectStages(item, found));
  if (Array.isArray(node.shards)) node.shards.forEach((item) => collectStages(item.winningPlan || item, found));
  return found;
}

export async function inspectResultQueryPlans(db) {
  const projection = PROJECTION.get("ginisyncproductresults");
  const collection = db.collection("ginisyncproductresults");
  const rejected = await collection.find({ giniProductId: { $in: ["plan-probe"] } }, { projection }).limit(1).explain("queryPlanner");
  const accepted = await collection.find({}, { projection }).sort({ _id: 1 }).limit(1).explain("queryPlanner");
  return Object.freeze({
    rejectedQuery: "giniProductId_in",
    rejectedStages: Object.freeze(collectStages(rejected?.queryPlanner?.winningPlan)),
    acceptedQuery: "_id_scan",
    acceptedStages: Object.freeze(collectStages(accepted?.queryPlanner?.winningPlan)),
    chosen: "_id_scan",
    indexCreated: false,
  });
}

export function readOnlyClientOptions() {
  return {
    retryWrites: false,
    serverSelectionTimeoutMS: 8000,
    readPreference: "primary",
    maxPoolSize: 1,
    monitorCommands: false,
    dbName: DATABASE,
    mongodbLogComponentSeverities: {
      default: "off",
      command: "off",
      topology: "off",
      serverSelection: "off",
      connection: "off",
      client: "off",
    },
  };
}

export async function disableAutomaticMigrations() {
  const mongooseLib = (await import("mongoose")).default;
  const previous = {
    autoIndex: mongooseLib.get("autoIndex"),
    autoCreate: mongooseLib.get("autoCreate"),
  };
  mongooseLib.set("autoIndex", false);
  mongooseLib.set("autoCreate", false);
  return () => {
    mongooseLib.set("autoIndex", previous.autoIndex);
    mongooseLib.set("autoCreate", previous.autoCreate);
  };
}

const REPORT_KEYS = Object.freeze([
  "mode", "refused", "code", "remoteVerification", "categoryTreeSource",
  "liveGets", "giniRequests", "databaseWrites", "writesEnabled", "authorizesWrite",
  "automaticRetry", "persisted", "latchFilesRead", "sku8096LatchCount",
  "pageSize", "pages", "scanned", "retainedRows", "productCount", "idScanCount",
  "catalogDrift", "consistentPagination", "complete", "counts", "localDeltaCounts",
  "remoteEvidenceCounts", "storedLinkCount", "historicalHoldCount", "mappingCount",
  "ownershipConflictCount", "uncertainCount", "reasons", "examples", "runtimeMs",
  "memory", "missingPermissions", "writeGrants", "resultLookup", "perProductResultQueries",
  "resultIndexEntries", "maxPageLength", "ownerIndexEntries",
]);

export function sanitizeReconcileReport(report = {}) {
  const clean = {};
  for (const key of REPORT_KEYS) {
    if (report[key] !== undefined) clean[key] = report[key];
  }
  if (report.identity) {
    clean.identity = {
      user: String(report.identity.user || ""),
      database: String(report.identity.database || ""),
      classification: String(report.identity.classification || ""),
    };
  }
  if (report.queryPlan) {
    clean.queryPlan = {
      rejectedQuery: String(report.queryPlan.rejectedQuery || ""),
      rejectedStages: report.queryPlan.rejectedStages || [],
      acceptedQuery: String(report.queryPlan.acceptedQuery || ""),
      acceptedStages: report.queryPlan.acceptedStages || [],
      chosen: String(report.queryPlan.chosen || ""),
      indexCreated: false,
    };
  }
  clean.giniRequests = 0;
  clean.databaseWrites = report.databaseWrites || 0;
  return Object.freeze(clean);
}

export async function executeReadOnlyReconcile(options = {}) {
  const pageSize = Math.min(RECONCILIATION_PAGE_MAX, Math.max(1, Number(options.pageSize) || RECONCILIATION_PAGE_SIZE));
  const gates = assessProductionWriteGates(options.pm2List);
  if (gates.unproven) return sanitizeReconcileReport(refused(pageSize, "write_gates_unproven"));
  if (!gates.writeGatesDisabled || priceStockWriteGateEnabled(process.env)) {
    return sanitizeReconcileReport(refused(pageSize, "write_gates_enabled"));
  }
  if (typeof options.safety !== "function") return sanitizeReconcileReport(refused(pageSize, "maintenance_unproven"));
  const safetyCode = await options.safety();
  if (safetyCode) return sanitizeReconcileReport(refused(pageSize, String(safetyCode)));
  if (!options.client || typeof options.client.db !== "function") {
    return sanitizeReconcileReport(refused(pageSize, "database_unavailable"));
  }
  const restore = await disableAutomaticMigrations();
  try {
    const db = options.client.db(DATABASE);
    if (!db || db.databaseName !== DATABASE) return sanitizeReconcileReport(refused(pageSize, "database_namespace_rejected"));
    let status;
    try {
      status = await db.command({ connectionStatus: 1, showPrivileges: true });
    } catch {
      return sanitizeReconcileReport(refused(pageSize, "identity_unproven"));
    }
    const identity = assessAuthenticatedIdentity(status);
    if (identity.code) {
      return sanitizeReconcileReport(refused(pageSize, identity.code, {
        missingPermissions: identity.missing,
        writeGrants: identity.writeGrants,
      }));
    }
    let queryPlan;
    try {
      queryPlan = await inspectResultQueryPlans(db);
    } catch {
      return sanitizeReconcileReport(refused(pageSize, "query_plan_unproven"));
    }
    const report = await runReadOnlyReconciliation({
      db,
      privileges: identity.privileges,
      pm2List: options.pm2List,
      safety: async () => "",
      pageSize,
    });
    return sanitizeReconcileReport({
      ...report,
      identity: identity.public,
      queryPlan,
      databaseWrites: 0,
      giniRequests: 0,
    });
  } finally {
    restore();
  }
}

export function parseLocalReconcileTarget(argv, env = {}) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.some((arg) => /mongodb(\+srv)?:\/\//i.test(String(arg)))) {
    return { ok: false, code: "uri_on_command_line_rejected" };
  }
  if (env.BROWNSTORE_PRICE_STOCK_RECONCILE !== LOCAL_RECONCILE_APPROVAL) {
    return { ok: false, code: "approval_required" };
  }
  const raw = String(env.BROWNSTORE_RECONCILE_URI || "");
  if (!raw) return { ok: false, code: "database_target_missing" };
  if (/mongodb\+srv:\/\//i.test(raw) || /[^\s]+:[^\s]+@/.test(raw)) {
    return { ok: false, code: "uri_shape_rejected" };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, code: "database_target_rejected" };
  }
  const port = Number(parsed.port);
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, "").split("/")[0] || "");
  if (parsed.protocol !== "mongodb:" || parsed.hostname !== "127.0.0.1" || port === 27017 || !port || databaseName !== DATABASE) {
    return { ok: false, code: "production_target_rejected" };
  }
  if (parsed.username || parsed.password || parsed.search) return { ok: false, code: "uri_shape_rejected" };
  return { ok: true, code: "", port, databaseName };
}

export function beginReadOnlyReconcile(argv, env = {}) {
  const target = parseLocalReconcileTarget(argv, env);
  const base = {
    refused: true,
    connected: false,
    productionExecution: "not_approved",
    giniRequests: 0,
    databaseWrites: 0,
    indexesCreated: false,
    exitCode: 3,
  };
  if (!target.ok) return Object.freeze({ ...base, code: target.code, message: "Production execution is not approved. This command does not connect." });
  return Object.freeze({
    ...base,
    code: "credential_load_not_approved",
    database: target.databaseName,
    message: "Production execution is not approved. This command does not connect.",
  });
}
