/**
 * Read-only production MongoDB capability preflight.
 *
 * Importing this module does not open a database, read an environment
 * variable, grant an authorization, or contact GINI. A connection is
 * permitted only after an operator approval flag and a separate
 * production-read-only confirmation. The inspection commands are reads.
 * This module never starts a transaction and never writes a collection
 * document. mongodb 6.20 client.close() sends endSessions when the
 * implicit session pool is not empty. That is session housekeeping, not
 * a business write, and writesIssued stays 0. Ending pooled sessions
 * changes server session state, so a completed inspection is not an
 * absolute zero-state-change operation.
 *
 * A passing topology report is evidence about the server. It is not
 * permission to execute a batch. One voting member is not production
 * durability. Backup restore stays unknown until a separate restore
 * drill is supplied.
 */

export const PHASE14_OPERATOR_FLAG = "--operator-approved";
export const PHASE14_READ_ONLY_FLAG = "--production-read-only";
export const PHASE14_APPLICATION_DATABASE = "brownstore";

export const PHASE14_READ_COMMANDS = Object.freeze([
  "hello",
  "replSetGetStatus",
  "getDefaultRWConcern",
  "serverStatus",
  "connectionStatus",
  "listCollections",
  "listIndexes",
]);
export const PHASE14_HOUSEKEEPING_COMMANDS = Object.freeze(["endSessions", "killCursors"]);
const PHASE14_MONITORING_COMMANDS = new Set(["ismaster", "ping", "saslStart", "saslContinue"]);

export const PHASE14_REQUIRED_INDEXES = Object.freeze([
  Object.freeze({ collection: "giniproductupdatelocks", key: Object.freeze({ skuKey: 1 }), unique: true }),
  Object.freeze({ collection: "smallbatchcoordinators", key: Object.freeze({ batchId: 1 }), unique: true }),
  Object.freeze({ collection: "smallbatchskuclaims", key: Object.freeze({ sku: 1 }), unique: true }),
  Object.freeze({ collection: "smallbatchskuclaims", key: Object.freeze({ skuKey: 1 }), unique: true }),
  Object.freeze({ collection: "smallbatchskuclaims", key: Object.freeze({ productId: 1 }), unique: true }),
  Object.freeze({ collection: "smallbatchskuclaims", key: Object.freeze({ giniProductId: 1 }), unique: true }),
  Object.freeze({ collection: "smallbatchskuclaims", key: Object.freeze({ jobId: 1 }), unique: true, sparse: true }),
]);

export const PHASE14_WRITE_CONCERN_LIMIT =
  "A server default of majority does not prove that a future transaction or update uses majority and journal. Operation-level write concern remains unverified.";

export const PHASE14_MANUAL_CHECKS = Object.freeze([
  "backup restore drill against a target other than the production database",
  "deployed write-gate values, confirmed outside this preflight",
  "a database role that cannot raw-write around the future batch adapter",
  PHASE14_WRITE_CONCERN_LIMIT,
  "Closing the diagnostic client can send endSessions for pooled sessions. That is driver session housekeeping, not a collection write, and it is not a zero-state-change inspection.",
]);

const DB_READ_ACTIONS = new Set(["find", "listCollections", "listIndexes", "collStats"]);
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

const REASONS = new Set([
  "",
  "operator_approval_required",
  "read_only_confirmation_required",
  "uri_on_command_line_rejected",
  "unrecognized_argument",
  "database_target_missing",
  "database_namespace_rejected",
  "unrecognized_database_target",
  "connector_absent",
  "inspection_failed",
  "database_target_rejected",
  "connection_timeout",
  "permission_denied",
  "retry_writes_rejected",
]);

const MANDATORY = Object.freeze({
  readOnly: true,
  writesIssued: 0,
  executionReady: false,
  batchAuthorized: false,
  updateAuthorization: false,
  productionPersistenceConnected: false,
  enabled: false,
  executorConnected: false,
  sendPermitted: false,
  productionDurable: false,
  oneMemberMajorityIsProductionDurability: false,
});

export function phase14FailureCode(error) {
  const name = typeof error?.name === "string" ? error.name : "";
  const codeName = typeof error?.codeName === "string" ? error.codeName : "";
  if (codeName === "Phase14NamespaceRejected") return "database_namespace_rejected";
  if (name === "MongoParseError" || codeName === "MongoParseError") return "database_target_rejected";
  if (error?.code === 13 || codeName === "Unauthorized") return "permission_denied";
  if (name === "MongoServerSelectionError" || name === "MongoNetworkTimeoutError" || name === "MongoNetworkError") {
    return "connection_timeout";
  }
  return "inspection_failed";
}

export function parsePhase14Args(argv) {
  const args = Array.isArray(argv) ? argv.map((item) => String(item)) : [];
  return {
    operatorApproved: args.includes(PHASE14_OPERATOR_FLAG),
    productionReadOnlyConfirmed: args.includes(PHASE14_READ_ONLY_FLAG),
    help: args.includes("--help"),
    unknown: args.filter((item) => item !== PHASE14_OPERATOR_FLAG && item !== PHASE14_READ_ONLY_FLAG && item !== "--help"),
    uriOnCommandLine: args.some((item) => /mongodb(?:\+srv)?:\/\//i.test(item) || /^--uri(?:=|$)/.test(item)),
  };
}

export function phase14ConnectionPermitted(parsed) {
  if (!parsed?.operatorApproved) return { connect: false, readEnvironment: false, reason: "operator_approval_required" };
  if (!parsed.productionReadOnlyConfirmed) return { connect: false, readEnvironment: false, reason: "read_only_confirmation_required" };
  if (parsed.uriOnCommandLine) return { connect: false, readEnvironment: false, reason: "uri_on_command_line_rejected" };
  if (parsed.unknown?.length) return { connect: false, readEnvironment: false, reason: "unrecognized_argument" };
  return { connect: true, readEnvironment: true, reason: "" };
}

const DATABASE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/;

export function classifyPhase14Namespace(uri) {
  const value = String(uri || "");
  if (!value) return "missing";
  if (!/^mongodb(?:\+srv)?:\/\//i.test(value)) return "unrecognized";
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return "invalid";
  }
  const rawPath = String(parsed.pathname || "");
  const raw = rawPath.startsWith("/") ? rawPath.slice(1) : rawPath;
  if (!raw) return "missing";
  if (raw.includes("/")) return "invalid";
  let name = "";
  try {
    name = decodeURIComponent(raw);
  } catch {
    return "invalid";
  }
  if (name === "test") return "implicit_test";
  if (!DATABASE_NAME.test(name)) return "invalid";
  if (name !== PHASE14_APPLICATION_DATABASE) return "incorrect";
  return "application";
}

function phase14TargetKey(uri) {
  const parsed = new URL(uri);
  return [
    parsed.protocol,
    parsed.host,
    parsed.username,
    parsed.password,
    parsed.searchParams.get("authSource") || "",
  ].join("\0");
}

export function resolvePhase14Database(env) {
  const present = ["MONGO_URL", "MONGODB_URI"].filter((key) => String(env?.[key] || "") !== "");
  if (!present.length) return { ok: false, reason: "database_target_missing", databaseName: "" };
  const kinds = present.map((key) => classifyPhase14Namespace(env[key]));
  if (present.length === 1 && kinds[0] === "unrecognized") {
    return { ok: false, reason: "unrecognized_database_target", databaseName: "" };
  }
  if (!kinds.every((kind) => kind === "application")) {
    return { ok: false, reason: "database_namespace_rejected", databaseName: "" };
  }
  if (present.length > 1) {
    let baseline = "";
    try {
      baseline = phase14TargetKey(env[present[0]]);
      if (present.some((key) => phase14TargetKey(env[key]) !== baseline)) {
        return { ok: false, reason: "database_namespace_rejected", databaseName: "" };
      }
    } catch {
      return { ok: false, reason: "database_namespace_rejected", databaseName: "" };
    }
  }
  return { ok: true, reason: "", databaseName: PHASE14_APPLICATION_DATABASE };
}

export function phase14ClientOptions(databaseName) {
  if (databaseName !== PHASE14_APPLICATION_DATABASE) return null;
  return {
    retryWrites: false,
    serverSelectionTimeoutMS: 8000,
    readPreference: "primary",
    maxPoolSize: 1,
    monitorCommands: false,
    dbName: databaseName,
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

export function silencePhase14CommandMonitoring(client) {
  if (!client || typeof client !== "object") return false;
  client.monitorCommands = false;
  if (typeof client.removeAllListeners === "function") {
    client.removeAllListeners("commandStarted");
    client.removeAllListeners("commandSucceeded");
    client.removeAllListeners("commandFailed");
  }
  const listeners = typeof client.listenerCount === "function" ? client.listenerCount("commandStarted") : 0;
  return client.monitorCommands !== true && listeners === 0 && client.mongoLogger == null;
}

export function phase14InspectionDatabase(client, databaseName) {
  if (databaseName !== PHASE14_APPLICATION_DATABASE || !client || typeof client.db !== "function") return null;
  const database = client.db(databaseName);
  if (!database || database.databaseName !== PHASE14_APPLICATION_DATABASE) return null;
  return database;
}

export async function closePhase14Client(client) {
  if (client && typeof client.close === "function") await client.close().catch(() => {});
}

export async function withPhase14Cleanup(client, work) {
  try {
    return await work();
  } finally {
    await closePhase14Client(client);
  }
}

export function classifyPhase14Command(name) {
  if (PHASE14_READ_COMMANDS.includes(name)) return "read";
  if (PHASE14_HOUSEKEEPING_COMMANDS.includes(name)) return "housekeeping";
  if (PHASE14_MONITORING_COMMANDS.has(name)) return "monitoring";
  return "rejected";
}

export function preparePhase14Run(argv, env) {
  const decision = phase14ConnectionPermitted(parsePhase14Args(argv));
  if (!decision.readEnvironment) return { ...decision, retryWrites: false, databaseName: "" };
  const target = resolvePhase14Database(env);
  if (!target.ok) return { connect: false, readEnvironment: true, reason: target.reason, retryWrites: false, databaseName: "" };
  return { connect: true, readEnvironment: true, reason: "", retryWrites: false, databaseName: target.databaseName };
}

function check(id, status, evidence) {
  return { id, status, evidence };
}

function unknownChecks(evidence = "inspection was not run") {
  return [
    "replicaSet",
    "replicaIdentity",
    "transactions",
    "votingMembers",
    "majorityWriteConcern",
    "journaling",
    "retryWrites",
    "requiredIndexes",
    "permissions",
    "backupRestore",
    "operationWriteConcern",
    "multiMemberDurability",
  ].map((id) => check(id, "UNKNOWN", evidence));
}

const CHECK_IDS = new Set([
  "replicaSet",
  "replicaIdentity",
  "transactions",
  "votingMembers",
  "majorityWriteConcern",
  "journaling",
  "retryWrites",
  "requiredIndexes",
  "permissions",
  "backupRestore",
  "operationWriteConcern",
  "multiMemberDurability",
]);

const EVIDENCE = new Set([
  "inspection was not run",
  "approval or database target refused the connection",
  "no connector was provided",
  "inspection failed before a report could be completed",
  "evidence withheld",
  "hello was not permitted",
  "replica identity was not returned",
  "transaction capability was not returned",
  "hello reported a standalone node",
  "replica set name was missing or rejected",
  "transactions require a replica set and were not started",
  "hello reported a replica set",
  "replica set name matched the expected pattern",
  "sessions and wire version support transactions; no test transaction was run",
  "session timeout or wire version was not returned",
  "voting member count was not returned",
  "voting member count was zero",
  "majority write concern requires a replica set",
  "default write concern was not permitted",
  "the server default write concern is majority; this does not prove each operation uses it",
  "the server default write concern is not majority",
  "the server default write concern was not reported",
  "the server default write concern was ambiguous",
  "journal configuration was not returned",
  "journal statistics or configuration were present",
  "journaling is disabled",
  "client retryWrites is false",
  "client retryWrites is enabled",
  "client retryWrites was not observed",
  "index listing was not permitted",
  "index listing failed",
  "index listing was not returned",
  "one or more required unique indexes are absent",
  "required unique indexes are present",
  "privilege list was not returned",
  "the diagnostic role is not limited to read-only actions",
  "the diagnostic role is limited to read-only actions and is not the future application role",
  "a privilege action or resource could not be classified",
  "no independent restore evidence",
  "backup evidence rejected",
  "independent restore drill recorded",
  "operation-level write concern was not observed",
  "voting member count was not available",
  "fewer than three voting members, or journal and majority evidence is incomplete",
  "three or more voting members with journal and majority evidence",
]);

function sealedEvidence(id, evidence) {
  if (id === "votingMembers" && /^voting member count is (?:0|[1-9]\d{0,2})$/.test(evidence)) return evidence;
  return EVIDENCE.has(evidence) ? evidence : "evidence withheld";
}

function sealedChecks(checks) {
  if (!Array.isArray(checks)) return unknownChecks();
  const sealed = [];
  for (const item of checks) {
    if (!CHECK_IDS.has(item?.id)) continue;
    const status = item.status === "PASS" || item.status === "FAIL" || item.status === "UNKNOWN" ? item.status : "UNKNOWN";
    const evidence = sealedEvidence(item.id, typeof item.evidence === "string" ? item.evidence : "");
    sealed.push({
      id: item.id,
      status: evidence === "evidence withheld" ? "UNKNOWN" : status,
      evidence,
    });
  }
  return sealed.length ? sealed : unknownChecks();
}

function sealedBlockers(blockers) {
  if (!Array.isArray(blockers)) return [];
  return blockers
    .map((item) => String(item))
    .filter((item) => /^(?:[a-z][A-Za-z0-9_]*|unverified:[a-z][A-Za-z0-9_]*)$/.test(item));
}

export function phase14Report(partial = {}) {
  const reason = REASONS.has(partial.reason) ? partial.reason : partial.reason ? "inspection_failed" : "";
  return {
    reason,
    connectionAttempts: Number.isInteger(partial.connectionAttempts) && partial.connectionAttempts > 0 ? partial.connectionAttempts : 0,
    topologyEvidenceComplete: partial.topologyEvidenceComplete === true,
    checks: sealedChecks(partial.checks),
    blockers: sealedBlockers(partial.blockers),
    manualChecks: PHASE14_MANUAL_CHECKS,
    ...MANDATORY,
  };
}

function sameKey(left, right) {
  const a = Object.keys(left || {}).sort();
  const b = Object.keys(right || {}).sort();
  return a.length === b.length && a.every((key, index) => key === b[index] && left[key] === right[key]);
}

function safeSetName(value) {
  const name = String(value || "");
  return /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : "";
}

function assessBackup(evidence) {
  if (evidence == null) return check("backupRestore", "UNKNOWN", "no independent restore evidence");
  if (typeof evidence !== "object" || Array.isArray(evidence)) return check("backupRestore", "FAIL", "backup evidence rejected");
  const fields = ["evidenceId", "verifier", "verifiedAt", "restoreTarget", "sourceBackupId"].map((key) => String(evidence[key] || ""));
  const unsafe = fields.some((item) => item.length > 80 || item.includes("@") || /mongodb(?:\+srv)?:\/\//i.test(item) || item.includes("://"));
  const target = String(evidence.restoreTarget || "");
  if (
    unsafe
    || evidence.independent !== true
    || evidence.restoreVerified !== true
    || evidence.method !== "restore-drill"
    || fields.some((item) => item === "")
    || !Number.isFinite(Date.parse(String(evidence.verifiedAt || "")))
    || target === "production"
    || target === "brownstore"
  ) {
    return check("backupRestore", "FAIL", "backup evidence rejected");
  }
  return check("backupRestore", "PASS", "independent restore drill recorded");
}

function indexChecks(indexes) {
  if (!indexes || indexes.unauthorized === true) return check("requiredIndexes", "UNKNOWN", "index listing was not permitted");
  if (indexes.failed === true) return check("requiredIndexes", "UNKNOWN", "index listing failed");
  if (!indexes.collections || typeof indexes.collections !== "object") return check("requiredIndexes", "UNKNOWN", "index listing was not returned");
  const missing = [];
  for (const spec of PHASE14_REQUIRED_INDEXES) {
    const found = indexes.collections[spec.collection];
    const present = found && found.missing !== true && Array.isArray(found.indexes) && found.indexes.some((index) => (
      sameKey(index.key, spec.key) && index.unique === true && (spec.sparse !== true || index.sparse === true)
    ));
    if (!present) missing.push(spec.collection);
  }
  if (missing.length) return check("requiredIndexes", "FAIL", "one or more required unique indexes are absent");
  return check("requiredIndexes", "PASS", "required unique indexes are present");
}

function privilegeChecks(privileges) {
  if (!privileges || privileges.unauthorized === true || privileges.classification === "missing" || !privileges.classification) {
    return check("permissions", "UNKNOWN", "privilege list was not returned");
  }
  if (privileges.classification === "write") {
    return check("permissions", "FAIL", "the diagnostic role is not limited to read-only actions");
  }
  if (privileges.classification === "read_only") {
    return check("permissions", "PASS", "the diagnostic role is limited to read-only actions and is not the future application role");
  }
  return check("permissions", "UNKNOWN", "a privilege action or resource could not be classified");
}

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
    return actions.every((action) => DB_READ_ACTIONS.has(action)) ? "read_only" : "unexpected_scope";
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

export function evaluatePhase14(observation = {}, backupEvidence = null, meta = {}) {
  const hello = observation?.hello && typeof observation.hello === "object" ? observation.hello : null;
  const repl = observation?.replSet && typeof observation.replSet === "object" ? observation.replSet : null;
  const concern = observation?.writeConcern && typeof observation.writeConcern === "object" ? observation.writeConcern : null;
  const journal = observation?.journal && typeof observation.journal === "object" ? observation.journal : null;
  const checks = [];

  if (!hello || hello.unauthorized === true) {
    checks.push(check("replicaSet", "UNKNOWN", "hello was not permitted"));
    checks.push(check("replicaIdentity", "UNKNOWN", "replica identity was not returned"));
    checks.push(check("transactions", "UNKNOWN", "transaction capability was not returned"));
  } else if (hello.standalone === true || !safeSetName(hello.setName)) {
    checks.push(check("replicaSet", "FAIL", hello.standalone === true ? "hello reported a standalone node" : "replica set name was missing or rejected"));
    checks.push(check("replicaIdentity", "FAIL", "replica set name was missing or rejected"));
    checks.push(check("transactions", "FAIL", "transactions require a replica set and were not started"));
  } else {
    checks.push(check("replicaSet", "PASS", "hello reported a replica set"));
    checks.push(check("replicaIdentity", "PASS", "replica set name matched the expected pattern"));
    const sessions = Number(hello.logicalSessionTimeoutMinutes);
    const wire = Number(hello.maxWireVersion);
    if (Number.isFinite(sessions) && sessions > 0 && Number.isInteger(wire) && wire >= 7 && (hello.isWritablePrimary === true || hello.primaryPresent === true)) {
      checks.push(check("transactions", "PASS", "sessions and wire version support transactions; no test transaction was run"));
    } else {
      checks.push(check("transactions", "UNKNOWN", "session timeout or wire version was not returned"));
    }
  }

  if (!repl || repl.unauthorized === true || repl.votesComplete !== true || !Number.isInteger(repl.votes)) {
    checks.push(check("votingMembers", "UNKNOWN", "voting member count was not returned"));
  } else if (repl.votes < 1) {
    checks.push(check("votingMembers", "FAIL", "voting member count was zero"));
  } else {
    checks.push(check("votingMembers", "PASS", `voting member count is ${repl.votes}`));
  }

  const replicaFailed = checks.find((item) => item.id === "replicaSet")?.status === "FAIL";
  if (replicaFailed) checks.push(check("majorityWriteConcern", "FAIL", "majority write concern requires a replica set"));
  else if (!concern || concern.unauthorized === true) checks.push(check("majorityWriteConcern", "UNKNOWN", "default write concern was not permitted"));
  else if (concern.state === "majority") {
    checks.push(check("majorityWriteConcern", "PASS", "the server default write concern is majority; this does not prove each operation uses it"));
  } else if (concern.state === "incompatible") checks.push(check("majorityWriteConcern", "FAIL", "the server default write concern is not majority"));
  else if (concern.state === "ambiguous") checks.push(check("majorityWriteConcern", "UNKNOWN", "the server default write concern was ambiguous"));
  else checks.push(check("majorityWriteConcern", "UNKNOWN", "the server default write concern was not reported"));
  checks.push(check("operationWriteConcern", "UNKNOWN", "operation-level write concern was not observed"));

  if (!journal || journal.unauthorized === true || journal.enabled == null) checks.push(check("journaling", "UNKNOWN", "journal configuration was not returned"));
  else if (journal.enabled === true) checks.push(check("journaling", "PASS", "journal statistics or configuration were present"));
  else checks.push(check("journaling", "FAIL", "journaling is disabled"));

  if (observation?.clientRetryWrites === false) checks.push(check("retryWrites", "PASS", "client retryWrites is false"));
  else if (observation?.clientRetryWrites === true) checks.push(check("retryWrites", "FAIL", "client retryWrites is enabled"));
  else checks.push(check("retryWrites", "UNKNOWN", "client retryWrites was not observed"));

  checks.push(indexChecks(observation?.indexes));
  checks.push(privilegeChecks(observation?.privileges));
  checks.push(assessBackup(backupEvidence));

  const votesKnown = Number.isInteger(repl?.votes) && repl?.votesComplete === true;
  const transactionPass = checks.find((item) => item.id === "transactions")?.status === "PASS";
  const journalPass = checks.find((item) => item.id === "journaling")?.status === "PASS";
  const majorityPass = checks.find((item) => item.id === "majorityWriteConcern")?.status === "PASS";
  if (!votesKnown) checks.push(check("multiMemberDurability", "UNKNOWN", "voting member count was not available"));
  else if (repl.votes < 3 || !transactionPass || !journalPass || !majorityPass) {
    checks.push(check("multiMemberDurability", "FAIL", "fewer than three voting members, or journal and majority evidence is incomplete"));
  } else checks.push(check("multiMemberDurability", "PASS", "three or more voting members with journal and majority evidence"));

  const blockers = ["batch_execution_disabled", "per_sku_grants_denied"];
  for (const item of checks) {
    if (item.status === "FAIL") blockers.push(item.id);
    if (item.status === "UNKNOWN") blockers.push(`unverified:${item.id}`);
  }
  return phase14Report({
    reason: meta.reason || "",
    connectionAttempts: meta.connectionAttempts || 0,
    topologyEvidenceComplete: checks.every((item) => item.status === "PASS"),
    checks,
    blockers,
    executionReady: true,
    batchAuthorized: true,
    sendPermitted: true,
    productionDurable: true,
    enabled: true,
  });
}

function commandName(spec) {
  const key = Object.keys(spec || {}).find((item) => item !== "showPrivileges");
  return key || "";
}

async function readCommand(admin, spec) {
  try {
    const body = await admin.command(spec);
    return { unauthorized: false, failed: false, body: body && typeof body === "object" ? body : null };
  } catch (error) {
    const unauthorized = error?.code === 13 || error?.codeName === "Unauthorized";
    const notReplica = error?.code === 76 || error?.codeName === "NoReplicationEnabled";
    return { unauthorized, failed: true, notReplica, body: null };
  }
}

function summarizeHello(result) {
  if (!result || result.failed) {
    return { unauthorized: result?.unauthorized === true, standalone: result?.notReplica === true, setName: "", isWritablePrimary: false, primaryPresent: false, logicalSessionTimeoutMinutes: null, maxWireVersion: null };
  }
  const body = result.body || {};
  const rawName = body.setName == null ? "" : String(body.setName);
  const setName = safeSetName(rawName);
  return {
    unauthorized: false,
    standalone: rawName === "",
    setName,
    isWritablePrimary: body.isWritablePrimary === true,
    primaryPresent: typeof body.primary === "string" && body.primary.length > 0,
    logicalSessionTimeoutMinutes: Number.isFinite(Number(body.logicalSessionTimeoutMinutes)) ? Number(body.logicalSessionTimeoutMinutes) : null,
    maxWireVersion: Number.isInteger(body.maxWireVersion) ? body.maxWireVersion : null,
  };
}

function summarizeRepl(result) {
  if (!result || result.failed) return { unauthorized: result?.unauthorized === true, votes: null, votesComplete: false };
  const members = Array.isArray(result.body?.members) ? result.body.members : null;
  if (!members) return { unauthorized: false, votes: null, votesComplete: false };
  if (members.some((member) => !Number.isInteger(member?.votes))) return { unauthorized: false, votes: null, votesComplete: false };
  return { unauthorized: false, votes: members.reduce((sum, member) => sum + member.votes, 0), votesComplete: true };
}

function classifyWriteConcernValue(value) {
  if (value === "majority") return "majority";
  if (typeof value === "number" || typeof value === "string") return "incompatible";
  return "ambiguous";
}

function summarizeConcern(result) {
  if (!result || result.failed) return { unauthorized: result?.unauthorized === true, state: "absent" };
  const body = result.body && typeof result.body === "object" ? result.body : {};
  const values = [];
  for (const [key, value] of Object.entries(body)) {
    if (!key.toLowerCase().includes("writeconcern") || !value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, "w")) continue;
    values.push(classifyWriteConcernValue(value.w));
  }
  if (!values.length) return { unauthorized: false, state: "absent" };
  if (values.includes("incompatible")) return { unauthorized: false, state: "incompatible" };
  if (values.includes("ambiguous") || new Set(values).size > 1) return { unauthorized: false, state: "ambiguous" };
  return { unauthorized: false, state: values[0] };
}

function summarizeJournal(result) {
  if (!result || result.failed) return { unauthorized: result?.unauthorized === true, enabled: null };
  const body = result.body || {};
  if (body.wiredTiger?.journal && typeof body.wiredTiger.journal === "object") return { unauthorized: false, enabled: true };
  const configured = body.parsed?.storage?.journal?.enabled;
  if (configured === true || configured === false) return { unauthorized: false, enabled: configured };
  return { unauthorized: false, enabled: null };
}

function summarizePrivileges(result) {
  if (!result || result.failed) return { unauthorized: result?.unauthorized === true, classification: "missing" };
  return { unauthorized: false, ...classifyPhase14Privileges(result.body?.authInfo) };
}

function summarizeIndexes(found) {
  const collections = {};
  for (const [name, value] of Object.entries(found)) {
    collections[name] = value.missing
      ? { missing: true, indexes: [] }
      : {
        missing: false,
        indexes: (value.indexes || []).map((index) => ({
          key: index?.key && typeof index.key === "object" ? index.key : {},
          unique: index?.unique === true,
          sparse: index?.sparse === true,
        })),
      };
  }
  return { unauthorized: false, collections };
}

export async function inspectTopology({ admin, database, clientRetryWrites } = {}) {
  if (!admin || typeof admin.command !== "function" || !database || typeof database.listCollections !== "function" || typeof database.collection !== "function") {
    throw new Error("read_only_handle_required");
  }
  if (database.databaseName !== PHASE14_APPLICATION_DATABASE) {
    const error = new Error("database_namespace_rejected");
    error.codeName = "Phase14NamespaceRejected";
    throw error;
  }
  const issued = [];
  async function run(spec) {
    issued.push(commandName(spec));
    return readCommand(admin, spec);
  }
  const hello = summarizeHello(await run({ hello: 1 }));
  const replSet = summarizeRepl(await run({ replSetGetStatus: 1 }));
  const writeConcern = summarizeConcern(await run({ getDefaultRWConcern: 1 }));
  const journal = summarizeJournal(await run({ serverStatus: 1 }));
  const privileges = summarizePrivileges(await run({ connectionStatus: 1, showPrivileges: true }));
  const names = [...new Set(PHASE14_REQUIRED_INDEXES.map((spec) => spec.collection))];
  const found = {};
  let unauthorized = false;
  let failed = false;
  for (const name of names) {
    try {
      issued.push("listCollections");
      const listed = await database.listCollections({ name }).toArray();
      if (!Array.isArray(listed) || listed.length === 0) {
        found[name] = { missing: true, indexes: [] };
        continue;
      }
      issued.push("listIndexes");
      const indexes = await database.collection(name).indexes();
      found[name] = { missing: false, indexes: Array.isArray(indexes) ? indexes : [] };
    } catch (error) {
      if (error?.code === 13 || error?.codeName === "Unauthorized") unauthorized = true;
      else failed = true;
      found[name] = { missing: true, indexes: [] };
    }
  }
  let indexes = summarizeIndexes(found);
  if (unauthorized) indexes = { unauthorized: true, collections: {} };
  else if (failed) indexes = { failed: true, collections: {} };
  return {
    clientRetryWrites: clientRetryWrites === false ? false : clientRetryWrites === true ? true : null,
    hello,
    replSet,
    writeConcern,
    journal,
    privileges,
    indexes,
    commands: issued,
  };
}

export function externalSendPermitted() {
  return false;
}

export async function runPhase14Preflight({ argv = [], env = {}, connect = null, backupEvidence = null } = {}) {
  const prepared = preparePhase14Run(argv, env);
  if (!prepared.connect) {
    return phase14Report({
      reason: prepared.reason,
      connectionAttempts: 0,
      checks: unknownChecks("approval or database target refused the connection"),
      blockers: [prepared.reason || "operator_approval_required", "batch_execution_disabled", "per_sku_grants_denied"],
    });
  }
  if (typeof connect !== "function") {
    return phase14Report({
      reason: "connector_absent",
      connectionAttempts: 0,
      checks: unknownChecks("no connector was provided"),
      blockers: ["connector_absent", "batch_execution_disabled", "per_sku_grants_denied"],
    });
  }
  try {
    const observation = await connect({ ...phase14ClientOptions(prepared.databaseName), readOnly: true });
    return evaluatePhase14(observation, backupEvidence, { connectionAttempts: 1 });
  } catch (error) {
    const reason = phase14FailureCode(error);
    return phase14Report({
      reason,
      connectionAttempts: 1,
      checks: unknownChecks("inspection failed before a report could be completed"),
      blockers: [reason, "batch_execution_disabled", "per_sku_grants_denied"],
    });
  }
}
