/**
 * Read-only production topology verifier.
 * It authenticates only as brownstore-gini-verify and returns a fixed set of facts.
 * Maintenance, the IBSHER pause, and all 28 write gates are confirmed before any socket opens.
 * Running this file does not connect. Production remains closed until a separate approval.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { MongoClient } from "mongodb";
import { VERIFY_USERNAME, loadCredential } from "./giniPriceStockCredential.js";
import {
  CREATE_GATE_NAMES,
  NON_CREATE_GATE_NAMES,
  createPilotForeignWritesEnabled,
  giniSkuCreateWriteGateStatus,
} from "./giniSkuCreateGates.js";
import { giniWriteGateStatus, isLoopbackAddress } from "./giniWriteGateStatus.js";
import { catalogSyncPaused, defaultPauseFileExists } from "./ibsherAutoSync.js";
import { maintenanceStartupControlPath, readMaintenanceControl } from "./safeStartup.js";

export const PRODUCTION_TOPOLOGY_APPROVAL = "APPROVE-OWNERSHIP-PRODUCTION-TOPOLOGY-READ";
export const TOPOLOGY_READ_COMMANDS = Object.freeze(["hello", "buildInfo", "connectionStatus", "listCollections"]);
export const WRITE_GATE_NAMES = Object.freeze([...CREATE_GATE_NAMES, ...NON_CREATE_GATE_NAMES]);

const OWNERSHIP_COLLECTIONS = Object.freeze([
  "giniskuownerships",
  "giniskuownershipaudits",
  "giniskucoordinations",
]);
const READABLE_COLLECTIONS = Object.freeze([
  "products",
  "giniskucreateattempts",
  "ginisyncsendstates",
  "platformtaxonomyconfigs",
]);
const WRITE_ACTIONS = new Set([
  "insert", "update", "remove", "createIndex", "dropIndex", "createCollection",
  "dropCollection", "dropDatabase", "grantRole", "revokeRole", "findAndModify", "collMod",
]);
const WRITE_COMMANDS = new Set([
  "insert", "update", "delete", "findAndModify", "createIndexes", "drop",
  "dropDatabase", "create", "grantRolesToUser", "revokeRolesFromUser", "createRole", "createUser",
]);
const KE20_GATES = Object.freeze(["GINI_KE20_PRICE_PATCH_ENABLED", "GINI_ALLOW_LIVE_KE20_PRICE_PATCH"]);
const EI_GATES = Object.freeze(["GINI_EI8888_PRICE_PATCH_ENABLED", "GINI_ALLOW_LIVE_EI8888_PRICE_PATCH"]);

function refusal(code) {
  return Object.freeze({
    refused: true,
    code,
    connected: false,
    migrationAuthorized: false,
    saveEnabled: false,
    authorizesSend: false,
    writes: 0,
    databaseWrites: 0,
    indexesCreated: false,
    grants: false,
    exitCode: 3,
  });
}

export function describeProductionTopologyCommand() {
  return Object.freeze({
    executed: false,
    connects: false,
    productionExecution: "not_approved",
    username: VERIFY_USERNAME,
    commands: TOPOLOGY_READ_COMMANDS,
    confirms: Object.freeze(["maintenance", "ibsherPause", "writeGates", "version", "topology", "authentication", "transactionSupport"]),
    gateCount: WRITE_GATE_NAMES.length,
    migrationAuthorized: false,
    saveEnabled: false,
    writes: 0,
    indexesCreated: false,
    grants: false,
  });
}

export function commandLineRejected(argv) {
  return (argv || []).some((arg) => /mongodb(\+srv)?:\/\//i.test(String(arg)) || /password|secret|token/i.test(String(arg)));
}

function versionOf(buildInfo) {
  const version = String(buildInfo?.version || "");
  return /^\d+\.\d+\.\d+$/.test(version) ? version : "";
}

function hostOf(value) {
  const text = String(value || "");
  const colon = text.lastIndexOf(":");
  return colon > 0 ? text.slice(0, colon) : text;
}

function pairEnabled(env, names) {
  return names.every((name) => env[name] === "true");
}

export function assessTopologyWriteGates(pm2List) {
  const gateCount = WRITE_GATE_NAMES.length;
  const matches = (Array.isArray(pm2List) ? pm2List : []).filter((item) => item?.name === "server");
  if (matches.length !== 1) return { writeGatesDisabled: false, unproven: true, gateCount, observed: 0 };
  const source = matches[0].pm2_env || {};
  const picked = {};
  for (const name of WRITE_GATE_NAMES) {
    if (Object.prototype.hasOwnProperty.call(source, name)) picked[name] = source[name];
  }
  if (Object.keys(picked).length !== gateCount) {
    return { writeGatesDisabled: false, unproven: true, gateCount, observed: Object.keys(picked).length };
  }
  for (const name of WRITE_GATE_NAMES) {
    if (picked[name] !== "true" && picked[name] !== "false") {
      return { writeGatesDisabled: false, unproven: true, gateCount, observed: gateCount };
    }
  }
  let status;
  let create;
  try {
    status = giniWriteGateStatus(picked);
    create = giniSkuCreateWriteGateStatus(picked);
  } catch {
    return { writeGatesDisabled: false, unproven: true, gateCount, observed: gateCount };
  }
  const flags = [
    status?.updateWritesEnabled,
    status?.allowLiveUpdateWrites,
    status?.otherWriteGateEnabled,
    create?.createWritesEnabled,
    create?.foreignWriteGatesEnabled,
  ];
  if (flags.some((flag) => flag !== true && flag !== false)) {
    return { writeGatesDisabled: false, unproven: true, gateCount, observed: gateCount };
  }
  const helperEnabled = flags.some((flag) => flag === true) || pairEnabled(picked, KE20_GATES) || pairEnabled(picked, EI_GATES);
  const literal = WRITE_GATE_NAMES.some((name) => picked[name] === "true");
  if (literal !== helperEnabled) return { writeGatesDisabled: false, unproven: true, gateCount, observed: gateCount };
  return { writeGatesDisabled: helperEnabled !== true, unproven: false, gateCount, observed: gateCount };
}

export function assessTopologyTransactionSupport(hello) {
  const supported = transactionSupported(hello);
  return Object.freeze({
    supported,
    started: false,
    writes: 0,
    code: supported ? "transaction_supported" : "transaction_unsupported",
  });
}

function transactionSupported(hello) {
  if (!hello || typeof hello !== "object" || hello.standalone === true) return false;
  const setName = String(hello.setName || "");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(setName)) return false;
  const sessions = Number(hello.logicalSessionTimeoutMinutes);
  const wire = Number(hello.maxWireVersion);
  const primary = hello.isWritablePrimary === true || hello.primaryPresent === true;
  return Number.isFinite(sessions) && sessions > 0 && Number.isInteger(wire) && wire >= 7 && primary;
}

function authorizationOf(status) {
  const users = Array.isArray(status?.authInfo?.authenticatedUsers) ? status.authInfo.authenticatedUsers : [];
  const match = users.find((item) => item?.user === VERIFY_USERNAME && item?.db === "admin");
  const privileges = status?.authInfo?.authenticatedUserPrivileges;
  const verified = Array.isArray(privileges);
  let writeActionsPresent = false;
  let grantActionsPresent = false;
  if (verified) {
    for (const item of privileges) {
      for (const action of item?.actions || []) {
        if (WRITE_ACTIONS.has(String(action))) writeActionsPresent = true;
        if (action === "grantRole" || action === "revokeRole") grantActionsPresent = true;
      }
    }
  }
  return Object.freeze({
    proven: Boolean(match) && users.length === 1,
    user: match ? VERIFY_USERNAME : "",
    authDatabase: match ? "admin" : "",
    privilegesVerified: verified,
    writeActionsPresent: verified ? writeActionsPresent : null,
    grantActionsPresent: verified ? grantActionsPresent : null,
  });
}

export function sanitizeProductionTopology({
  hello = null,
  buildInfo = null,
  status = null,
  collectionNames = [],
  pm2List = null,
  ibsherPaused = null,
  maintenanceMode = null,
} = {}) {
  const support = assessTopologyTransactionSupport(hello);
  const setName = String(hello?.setName || "");
  const safeSet = /^[A-Za-z0-9._-]{1,64}$/.test(setName) ? setName : "";
  const wire = Number(hello?.maxWireVersion);
  const names = new Set((collectionNames || []).map((item) => String(item || "")));
  const gates = assessTopologyWriteGates(pm2List);
  const authorization = authorizationOf(status);
  const storage = Array.isArray(buildInfo?.storageEngines) && buildInfo.storageEngines.includes("wiredTiger")
    ? "wiredTiger"
    : "";
  return Object.freeze({
    refused: false,
    code: support.code,
    connected: true,
    migrationAuthorized: false,
    saveEnabled: false,
    authorizesSend: false,
    writes: 0,
    databaseWrites: 0,
    indexesCreated: false,
    grants: false,
    commands: TOPOLOGY_READ_COMMANDS,
    version: versionOf(buildInfo) || null,
    storageEngine: storage,
    topology: safeSet ? "replica_set" : "standalone",
    setName: safeSet,
    transactionSupported: support.supported === true,
    writablePrimary: hello?.isWritablePrimary === true,
    sessions: Number(hello?.logicalSessionTimeoutMinutes) > 0,
    wireVersion: Number.isInteger(wire) && wire >= 0 && wire < 1000 ? wire : null,
    loopback: isLoopbackAddress(hostOf(hello?.me)),
    authorization,
    ownershipCollections: Object.freeze(Object.fromEntries(OWNERSHIP_COLLECTIONS.map((name) => [name, names.has(name)]))),
    readableCollections: Object.freeze(Object.fromEntries(READABLE_COLLECTIONS.map((name) => [name, names.has(name)]))),
    safety: Object.freeze({
      gateCount: WRITE_GATE_NAMES.length,
      writeGatesDisabled: gates.writeGatesDisabled === true && gates.unproven === false,
      gatesUnproven: gates.unproven === true,
      maintenanceMode: maintenanceMode === true ? true : maintenanceMode === false ? false : null,
      ibsherPaused: ibsherPaused === true ? true : ibsherPaused === false ? false : null,
      authenticationRequired: authorization.proven === true,
    }),
    exitCode: 0,
  });
}

function targetFor(env) {
  if (env?.BROWNSTORE_OWNERSHIP_TOPOLOGY_HARNESS === "1") {
    const port = Number(env.BROWNSTORE_OWNERSHIP_TOPOLOGY_PORT);
    if (!Number.isInteger(port) || port === 27017 || port < 1024 || port > 65535) {
      return { ok: false, code: "production_target_rejected" };
    }
    return { ok: true, production: false, host: "127.0.0.1", port, database: "brownstore", authSource: "admin" };
  }
  return { ok: true, production: true, host: "127.0.0.1", port: 27017, database: "brownstore", authSource: "admin" };
}

function credentialUid(env, deps) {
  if (deps.uid !== undefined && deps.uid !== null) return deps.uid;
  return os.userInfo().uid;
}

function shellGatesEnabled(env) {
  return createPilotForeignWritesEnabled(env) || WRITE_GATE_NAMES.some((name) => env?.[name] === "true");
}

async function maintenanceConfirmed(env, deps) {
  if (Object.prototype.hasOwnProperty.call(deps, "maintenanceMode")) return deps.maintenanceMode === "maintenance";
  const maintenancePath = env.BROWNSTORE_MAINTENANCE_FILE || maintenanceStartupControlPath();
  const maintenance = await readMaintenanceControl(maintenancePath);
  return maintenance.mode === "maintenance";
}

function pauseConfirmed(env, deps) {
  if (Object.prototype.hasOwnProperty.call(deps, "ibsherPaused")) return deps.ibsherPaused === true;
  return catalogSyncPaused(env, {
    pauseFileExists: () => {
      const configured = String(env.BROWNSTORE_PAUSE_FILE || "").trim();
      return configured ? fs.existsSync(configured) : defaultPauseFileExists();
    },
  }) === true;
}

function readPm2List() {
  return new Promise((resolve) => {
    execFile("pm2", ["jlist"], { timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        resolve(JSON.parse(String(stdout || "")));
      } catch {
        resolve(null);
      }
    });
  });
}

export async function beginProductionTopologyRead(argv = [], env = {}, deps = {}) {
  if (commandLineRejected(argv)) return refusal("uri_on_command_line_rejected");
  if (env.BROWNSTORE_OWNERSHIP_PRODUCTION_TOPOLOGY !== PRODUCTION_TOPOLOGY_APPROVAL) return refusal("approval_required");
  const target = targetFor(env);
  if (!target.ok) return refusal(target.code);
  const pm2List = typeof deps.pm2List === "function"
    ? await deps.pm2List()
    : deps.pm2List !== undefined
      ? deps.pm2List
      : await readPm2List();
  const gates = assessTopologyWriteGates(pm2List);
  if (gates.unproven) return refusal("write_gates_unproven");
  if (!gates.writeGatesDisabled || shellGatesEnabled(env)) return refusal("write_gates_enabled");
  if (!await maintenanceConfirmed(env, deps)) return refusal("maintenance_required");
  if (!pauseConfirmed(env, deps)) return refusal("ibsher_pause_required");
  const loaded = loadCredential({
    file: env.BROWNSTORE_AUTH_CREDENTIALS,
    username: VERIFY_USERNAME,
    uid: credentialUid(env, deps),
    io: deps.io,
  });
  if (loaded.code) return refusal(loaded.code);
  let password = loaded.password;
  loaded.password = "";
  let client;
  const commandNames = Array.isArray(deps.commandNames) ? deps.commandNames : null;
  try {
    client = typeof deps.connect === "function"
      ? await deps.connect({ username: VERIFY_USERNAME, target })
      : await openClient(target, password, commandNames);
    password = "";
    const hello = await client.db("admin").command({ hello: 1 });
    const me = hostOf(hello?.me);
    if (target.production && me && !isLoopbackAddress(me)) return refusal("production_target_rejected");
    let buildInfo = null;
    try {
      buildInfo = await client.db("admin").command({ buildInfo: 1 });
    } catch {
      buildInfo = null;
    }
    let status = null;
    try {
      status = await client.db("admin").command({ connectionStatus: 1, showPrivileges: true });
    } catch {
      status = null;
    }
    let names = [];
    try {
      const listed = await client.db(target.database).listCollections({}, { nameOnly: true }).toArray();
      names = (listed || []).map((item) => item?.name).filter((name) => (
        OWNERSHIP_COLLECTIONS.includes(name) || READABLE_COLLECTIONS.includes(name)
      ));
    } catch {
      names = [];
    }
    if (commandNames?.some((name) => WRITE_COMMANDS.has(name))) return refusal("database_write_refused");
    return sanitizeProductionTopology({
      hello,
      buildInfo,
      status,
      collectionNames: names,
      pm2List,
      ibsherPaused: true,
      maintenanceMode: true,
    });
  } catch {
    return refusal("connection-failed");
  } finally {
    password = "";
    if (!deps.keepClient) await client?.close?.().catch(() => {});
  }
}

async function openClient(target, password, commandNames) {
  const client = new MongoClient(`mongodb://${target.host}:${target.port}`, {
    retryWrites: false,
    serverSelectionTimeoutMS: 8000,
    readPreference: "primary",
    maxPoolSize: 1,
    monitorCommands: Array.isArray(commandNames),
    dbName: target.database,
    mongodbLogComponentSeverities: {
      default: "off",
      command: "off",
      topology: "off",
      serverSelection: "off",
      connection: "off",
      client: "off",
    },
    directConnection: true,
    family: 4,
    authSource: target.authSource,
    authMechanism: "SCRAM-SHA-256",
    auth: { username: VERIFY_USERNAME, password },
  });
  if (Array.isArray(commandNames)) {
    client.on("commandStarted", (event) => {
      if (event?.commandName) commandNames.push(String(event.commandName));
    });
  }
  await client.connect();
  return client;
}
