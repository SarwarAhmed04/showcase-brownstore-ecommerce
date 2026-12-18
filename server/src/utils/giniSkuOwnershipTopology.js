/**
 * Read-only topology check for a future ownership save.
 * The production socket stays closed. A harness port other than 27017
 * is the only target this module can open, and only after an explicit approval.
 */
import os from "node:os";
import { MongoClient } from "mongodb";
import { VERIFY_USERNAME, loadCredential } from "./giniPriceStockCredential.js";
import { readOnlyClientOptions } from "./giniPriceStockReconcileMongo.js";
import { assessOwnershipTransactionSupport } from "./giniSkuOwnership.js";

export const TOPOLOGY_APPROVAL = "APPROVE-OWNERSHIP-TOPOLOGY-READ";
export const TOPOLOGY_COLLECTIONS = Object.freeze([
  "giniskuownerships",
  "giniskuownershipaudits",
  "giniskucoordinations",
]);

const READ_COMMANDS = Object.freeze(["hello", "connectionStatus", "listCollections"]);

function refusal(code) {
  return Object.freeze({
    refused: true,
    code,
    connected: false,
    productionExecution: "not_enabled",
    commands: READ_COMMANDS,
    writes: 0,
    databaseWrites: 0,
    indexesCreated: false,
    grants: false,
    authorizesSend: false,
    saveEnabled: false,
    exitCode: 3,
  });
}

export function describeOwnershipTopologyCommand() {
  return Object.freeze({
    executed: false,
    connects: false,
    productionExecution: "not_enabled",
    username: VERIFY_USERNAME,
    commands: READ_COMMANDS,
    collections: TOPOLOGY_COLLECTIONS,
    writes: 0,
    indexesCreated: false,
    grants: false,
    authorizesSend: false,
    saveEnabled: false,
  });
}

export function commandLineRejected(argv) {
  return (argv || []).some((arg) => /mongodb(\+srv)?:\/\//i.test(String(arg)) || /password|secret|token/i.test(String(arg)));
}

export function classifyTopologyHello(hello) {
  const support = assessOwnershipTransactionSupport(hello);
  const setName = String(hello?.setName || "");
  const safeSet = /^[A-Za-z0-9._-]{1,64}$/.test(setName) ? setName : "";
  const wire = Number(hello?.maxWireVersion);
  return Object.freeze({
    topology: safeSet ? "replica_set" : "standalone",
    setName: safeSet,
    transactionSupported: support.supported === true,
    code: support.code,
    writablePrimary: hello?.isWritablePrimary === true,
    wireVersion: Number.isInteger(wire) ? wire : null,
    sessions: Number(hello?.logicalSessionTimeoutMinutes) > 0,
  });
}

function harnessTarget(env) {
  if (env?.BROWNSTORE_OWNERSHIP_TOPOLOGY_HARNESS !== "1") return { ok: false, code: "production_execution_not_enabled" };
  const port = Number(env.BROWNSTORE_OWNERSHIP_TOPOLOGY_PORT);
  if (!Number.isInteger(port) || port === 27017 || port < 1024 || port > 65535) return { ok: false, code: "production_target_rejected" };
  return { ok: true, host: "127.0.0.1", port, database: "brownstore", authSource: "admin" };
}

function credentialUid(env, deps) {
  if (deps.uid !== undefined && deps.uid !== null) return deps.uid;
  return os.userInfo().uid;
}

export async function beginOwnershipTopologyRead(argv = [], env = {}, deps = {}) {
  if (commandLineRejected(argv)) return refusal("uri_on_command_line_rejected");
  if (env.BROWNSTORE_OWNERSHIP_TOPOLOGY !== TOPOLOGY_APPROVAL) return refusal("approval_required");
  const target = harnessTarget(env);
  if (!target.ok) return refusal(target.code);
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
  try {
    client = typeof deps.connect === "function"
      ? await deps.connect({ username: VERIFY_USERNAME, target })
      : await openHarness(target, password);
    password = "";
    const hello = await client.db("admin").command({ hello: 1 });
    const status = await client.db("admin").command({ connectionStatus: 1 });
    const user = status?.authInfo?.authenticatedUsers?.[0]?.user;
    if (user !== VERIFY_USERNAME) return refusal("identity_unproven");
    const listed = await client.db(target.database).listCollections({}, { nameOnly: true }).toArray();
    const names = new Set((listed || []).map((item) => String(item?.name || "")));
    const topology = classifyTopologyHello(hello);
    return Object.freeze({
      refused: false,
      code: topology.code,
      connected: true,
      productionExecution: "not_enabled",
      username: VERIFY_USERNAME,
      commands: READ_COMMANDS,
      topology: topology.topology,
      setName: topology.setName,
      transactionSupported: topology.transactionSupported,
      writablePrimary: topology.writablePrimary,
      wireVersion: topology.wireVersion,
      sessions: topology.sessions,
      collections: Object.freeze(Object.fromEntries(TOPOLOGY_COLLECTIONS.map((name) => [name, names.has(name)]))),
      writes: 0,
      databaseWrites: 0,
      indexesCreated: false,
      grants: false,
      authorizesSend: false,
      saveEnabled: false,
      exitCode: 0,
    });
  } catch {
    return refusal("connection-failed");
  } finally {
    password = "";
    if (!deps.keepClient) await client?.close?.().catch(() => {});
  }
}

async function openHarness(target, password) {
  const client = new MongoClient(`mongodb://${target.host}:${target.port}`, {
    ...readOnlyClientOptions(),
    directConnection: true,
    family: 4,
    authSource: target.authSource,
    authMechanism: "SCRAM-SHA-256",
    auth: { username: VERIFY_USERNAME, password },
  });
  await client.connect();
  return client;
}
