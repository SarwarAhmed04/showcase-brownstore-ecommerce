/**
 * Production entry points for the two separately approved operations.
 * Without the matching approval this module does not read a credential file
 * or open a socket. The MongoDB target is the loopback production socket.
 * A harness port is accepted only when it is not 27017.
 */
import { execFile } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import { MongoClient } from "mongodb";
import { GRANT_USERNAME, VERIFY_USERNAME, loadCredential } from "./giniPriceStockCredential.js";
import { GRANT_APPROVALS, runGrantOperation } from "./giniPriceStockGrantExecute.js";
import { WRITE_GATE_NAMES, priceStockWriteGateEnabled } from "./giniPriceStockReconcile.js";
import {
  assessProductionWriteGates,
  executeReadOnlyReconcile,
  readOnlyClientOptions,
  readOnlySafetyBlocker,
} from "./giniPriceStockReconcileMongo.js";
import { LIMITED_VERIFY_APPROVAL, executeLimitedVerify } from "./giniPriceStockLimitedVerify.js";

const execFileAsync = promisify(execFile);

export const RECONCILE_APPROVAL = "APPROVE-PRICE-STOCK-RECONCILE";
export { LIMITED_VERIFY_APPROVAL };

export function snapshotPm2Gates(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const source = item?.pm2_env || {};
    const picked = {};
    for (const name of WRITE_GATE_NAMES) {
      if (!Object.prototype.hasOwnProperty.call(source, name)) continue;
      picked[name] = source[name] === "true" || source[name] === "false" ? source[name] : "invalid";
    }
    return { name: typeof item?.name === "string" ? item.name : "", pm2_env: picked };
  });
}

export async function readLimitedVerifyPm2Gates(run = execFileAsync) {
  let stdout = "";
  try {
    const result = await run("pm2", ["jlist"], { timeout: 15000, windowsHide: true });
    stdout = String(result?.stdout || "");
    return snapshotPm2Gates(JSON.parse(stdout));
  } catch {
    return [];
  } finally {
    stdout = "";
  }
}

export const PRODUCTION_TARGET = Object.freeze({
  production: true,
  host: "127.0.0.1",
  port: 27017,
  database: "brownstore",
  authSource: "admin",
});

function credentialUid(env, deps) {
  if (deps.uid !== undefined && deps.uid !== null) return deps.uid;
  if (env.BROWNSTORE_CREDENTIAL_UID !== undefined && env.BROWNSTORE_CREDENTIAL_UID !== "") return Number(env.BROWNSTORE_CREDENTIAL_UID);
  return os.userInfo().uid;
}

function failure(err) {
  const base = err?.code === 13 ? refusal("unauthorized") : refusal("connection-failed");
  const step = typeof err?.step === "string" && /^[a-z]+$/.test(err.step) ? err.step : "";
  return Object.freeze({ ...base, driverCode: Number.isInteger(err?.code) ? err.code : 0, step });
}

function refusal(code) {
  return Object.freeze({
    refused: true,
    code,
    connected: false,
    productionExecution: "not_approved",
    giniRequests: 0,
    databaseWrites: 0,
    businessWrites: 0,
    indexesCreated: false,
    exitCode: 3,
    message: "Production execution is not approved. This command does not connect.",
  });
}

export function commandLineRejected(argv) {
  return (argv || []).some((arg) => /mongodb(\+srv)?:\/\//i.test(String(arg)) || /password|secret|token/i.test(String(arg)));
}

export function resolveExecutionTarget(env = {}) {
  if (env.BROWNSTORE_PRICE_STOCK_HARNESS === "1") {
    const port = Number(env.BROWNSTORE_PRICE_STOCK_HARNESS_PORT);
    if (!Number.isInteger(port) || port === 27017 || port < 1024 || port > 65535) return { ok: false, code: "production_target_rejected" };
    return { ok: true, production: false, host: "127.0.0.1", port, database: "brownstore", authSource: "admin" };
  }
  return { ok: true, ...PRODUCTION_TARGET };
}

function advertisedPort(value) {
  const text = String(value || "");
  const colon = text.lastIndexOf(":");
  if (colon < 1) return null;
  const port = Number(text.slice(colon + 1));
  return Number.isInteger(port) ? port : null;
}

function advertisedIpRejected(value) {
  const text = String(value || "");
  const colon = text.lastIndexOf(":");
  const host = colon > 0 ? text.slice(0, colon) : text;
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) && host !== "127.0.0.1";
}

export function targetMatchesHello(hello, target, client) {
  if (!hello || hello.ok !== 1) return false;
  if (target.host !== "127.0.0.1") return false;
  if (target.production && target.port !== 27017) return false;
  if (!target.production && target.port === 27017) return false;
  const opened = client?.options?.hosts?.[0];
  if (!opened || opened.host !== target.host || Number(opened.port) !== target.port) return false;
  if (advertisedIpRejected(hello.me) || advertisedIpRejected(hello.primary)) return false;
  const mePort = advertisedPort(hello.me);
  const primaryPort = advertisedPort(hello.primary);
  if (mePort !== null && mePort !== target.port) return false;
  if (primaryPort !== null && primaryPort !== target.port) return false;
  return true;
}

function clientOptions(target, username, password) {
  return {
    ...readOnlyClientOptions(),
    directConnection: true,
    family: 4,
    authSource: target.authSource,
    authMechanism: "SCRAM-SHA-256",
    auth: { username, password },
  };
}

async function openClient(target, username, password, deps) {
  if (typeof deps.connect === "function") return deps.connect({ target, username });
  const client = new MongoClient(`mongodb://${target.host}:${target.port}`, clientOptions(target, username, password));
  try {
    await client.connect();
  } catch {
    await client.close().catch(() => {});
    throw Object.assign(new Error("connection-failed"), { codeName: "connection-failed" });
  }
  return client;
}

export async function beginProductionReconcile(argv, env = {}, deps = {}) {
  if (commandLineRejected(argv)) return refusal("uri_on_command_line_rejected");
  if (env.BROWNSTORE_PRICE_STOCK_RECONCILE !== RECONCILE_APPROVAL) return refusal("approval_required");
  const target = resolveExecutionTarget(env);
  if (!target.ok) return refusal(target.code);
  const pm2List = typeof deps.pm2List === "function" ? await deps.pm2List() : deps.pm2List;
  const gates = assessProductionWriteGates(pm2List);
  if (gates.unproven) return refusal("write_gates_unproven");
  if (!gates.writeGatesDisabled || priceStockWriteGateEnabled(env)) return refusal("write_gates_enabled");
  const safety = deps.safety || (() => readOnlySafetyBlocker(env));
  const safetyCode = await safety();
  if (safetyCode) return refusal(String(safetyCode));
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
    client = await openClient(target, VERIFY_USERNAME, password, deps);
    password = "";
    const hello = await client.db("admin").command({ hello: 1 });
    if (!targetMatchesHello(hello, target, client)) return refusal("production_target_rejected");
    const report = await executeReadOnlyReconcile({
      client,
      pm2List,
      safety: async () => "",
      pageSize: deps.pageSize,
    });
    return Object.freeze({ ...report, connected: true, exitCode: report.refused ? 3 : 0, businessWrites: 0, indexesCreated: false });
  } catch (err) {
    return failure(err);
  } finally {
    password = "";
    if (!deps.keepClient) await client?.close?.().catch(() => {});
  }
}

export async function beginLimitedVerify(argv, env = {}, deps = {}) {
  if (commandLineRejected(argv)) return refusal("uri_on_command_line_rejected");
  if (env.BROWNSTORE_PRICE_STOCK_LIMITED_VERIFY !== LIMITED_VERIFY_APPROVAL) return refusal("approval_required");
  const target = resolveExecutionTarget(env);
  if (!target.ok) return refusal(target.code);
  const pm2List = typeof deps.pm2List === "function"
    ? await deps.pm2List()
    : deps.pm2List ?? await readLimitedVerifyPm2Gates(deps.pm2Exec);
  const gates = assessProductionWriteGates(pm2List);
  if (gates.unproven) return refusal("write_gates_unproven");
  if (!gates.writeGatesDisabled || priceStockWriteGateEnabled(env)) return refusal("write_gates_enabled");
  const safety = deps.safety || (() => readOnlySafetyBlocker(env));
  const safetyCode = await safety();
  if (safetyCode) return refusal(String(safetyCode));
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
    client = await openClient(target, VERIFY_USERNAME, password, deps);
    password = "";
    const hello = await client.db("admin").command({ hello: 1 });
    if (!targetMatchesHello(hello, target, client)) return refusal("production_target_rejected");
    const report = await executeLimitedVerify({
      client,
      pm2List,
      safety: async () => "",
      pageSize: deps.pageSize,
      env,
    });
    return Object.freeze({ ...report, connected: true, exitCode: report.refused ? 3 : 0, businessWrites: 0, indexesCreated: false });
  } catch (err) {
    return failure(err);
  } finally {
    password = "";
    if (!deps.keepClient) await client?.close?.().catch(() => {});
  }
}

export async function beginGrant(mode, env = {}, deps = {}) {
  if (commandLineRejected(deps.argv || [])) return refusal("uri_on_command_line_rejected");
  if (!assessGrantApprovalSafe(mode, env.BROWNSTORE_PRICE_STOCK_GRANT)) return refusal("approval_rejected");
  const target = resolveExecutionTarget(env);
  if (!target.ok) return refusal(target.code);
  const uid = credentialUid(env, deps);
  const adminLoaded = loadCredential({ file: env.BROWNSTORE_AUTH_CREDENTIALS, username: GRANT_USERNAME, uid, io: deps.io });
  const verifyLoaded = loadCredential({ file: env.BROWNSTORE_AUTH_CREDENTIALS, username: VERIFY_USERNAME, uid, io: deps.io });
  if (adminLoaded.code) return refusal(adminLoaded.code);
  if (verifyLoaded.code) return refusal(verifyLoaded.code);
  let adminPassword = adminLoaded.password;
  let verifyPassword = verifyLoaded.password;
  adminLoaded.password = "";
  verifyLoaded.password = "";
  let admin;
  let verify;
  try {
    admin = await openClient(target, GRANT_USERNAME, adminPassword, { connect: deps.connectAdmin });
    adminPassword = "";
    verify = await openClient(target, VERIFY_USERNAME, verifyPassword, { connect: deps.connectVerify });
    verifyPassword = "";
    const hello = await admin.db("admin").command({ hello: 1 });
    if (!targetMatchesHello(hello, target, admin)) return refusal("production_target_rejected");
    const report = await runGrantOperation({
      mode,
      approval: env.BROWNSTORE_PRICE_STOCK_GRANT,
      admin: admin.db("admin"),
      verify: verify.db("admin"),
    });
    return Object.freeze({ ...report, connected: true });
  } catch (err) {
    return failure(err);
  } finally {
    adminPassword = "";
    verifyPassword = "";
    if (!deps.keepClient) {
      await admin?.close?.().catch(() => {});
      await verify?.close?.().catch(() => {});
    }
  }
}

function assessGrantApprovalSafe(mode, approval) {
  return GRANT_APPROVALS[mode] === approval;
}
