import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { GiniSkuCreatePreview } from "../models/GiniSkuCreatePreview.js";
import {
  GiniSkuCreateError,
  createOperatorSender,
  isApprovedCreateTarget,
  isBlockedCreatePilot,
  previewGiniSkuCreate,
} from "../services/giniSkuCreate.js";
import { giniSkuCreateWritesEnabled } from "./giniSkuCreateGates.js";
import { skuCreatePilotBlocker } from "./giniSkuCreatePilotSafety.js";

const MAX_REQUEST_BYTES = 1024;
const APPROVAL_FAILURE_LIMIT = 5;
const PYTHON_PEER = [
  "import socket, struct, sys",
  "sock = socket.socket(fileno=3)",
  "raw = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)",
  "sock.detach()",
  "pid, uid, gid = struct.unpack('3I', raw)",
  "sys.stdout.write('%d %d %d\\n' % (pid, uid, gid))",
].join("\n");

let slot = null;
let busy = false;
let approvalFailures = 0;
let approvalLocked = false;
let server = null;
let serverPath = "";
const openSockets = new Set();

export function assessApprovalStat(stat, euid) {
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return { ok: false, reason: "approval_file_rejected" };
  if ((stat.mode & 0o777) !== 0o600) return { ok: false, reason: "approval_file_rejected" };
  if (typeof euid !== "number" || stat.uid !== euid) return { ok: false, reason: "approval_file_owner_mismatch" };
  return { ok: true };
}

export function parseApprovalFile(text) {
  const lines = String(text || "").split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length !== 2) return { ok: false, reason: "approval_file_rejected" };
  const preview = /^preview ([0-9a-f]{64})$/.exec(lines[0]);
  const create = /^create ([0-9a-f]{64})$/.exec(lines[1]);
  if (!preview || !create || preview[1] === create[1]) return { ok: false, reason: "approval_file_rejected" };
  return { ok: true, previewHash: preview[1], createHash: create[1] };
}

export function phraseMatches(phrase, hex) {
  if (typeof phrase !== "string" || phrase.length < 16 || phrase.length > 200) return false;
  let expected;
  try {
    expected = Buffer.from(hex, "hex");
  } catch {
    return false;
  }
  const actual = crypto.createHash("sha256").update(phrase, "utf8").digest();
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function assessDirectoryStat(stat, euid) {
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return { ok: false, reason: "operator_directory_rejected" };
  if ((stat.mode & 0o777) !== 0o700) return { ok: false, reason: "operator_directory_rejected" };
  if (typeof euid !== "number" || stat.uid !== euid) return { ok: false, reason: "operator_directory_rejected" };
  return { ok: true };
}

export function assessSocketStat(stat, euid) {
  if (!stat || stat.isSymbolicLink() || !stat.isSocket()) return { ok: false, reason: "operator_directory_rejected" };
  if ((stat.mode & 0o777) !== 0o600) return { ok: false, reason: "operator_directory_rejected" };
  if (typeof euid !== "number" || stat.uid !== euid) return { ok: false, reason: "operator_directory_rejected" };
  return { ok: true };
}

function pythonInterpreter() {
  const candidate = "/usr/bin/python3";
  let stated;
  try {
    stated = fs.lstatSync(candidate);
  } catch {
    return "";
  }
  const real = stated.isSymbolicLink() ? fs.realpathSync(candidate) : candidate;
  if (real !== "/usr/bin/python3" && !real.startsWith("/usr/bin/python3.")) return "";
  let fileStat;
  try {
    fileStat = fs.lstatSync(real);
  } catch {
    return "";
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.uid !== 0) return "";
  if ((fileStat.mode & 0o022) !== 0) return "";
  return candidate;
}

export function parsePeerLine(text) {
  const match = /^(\d+) (\d+) (\d+)\n?$/.exec(String(text || ""));
  if (!match) return { ok: false, reason: "peer_verification_unavailable" };
  return { ok: true, pid: Number(match[1]), uid: Number(match[2]), gid: Number(match[3]) };
}

export function readSocketPeer(socket) {
  if (process.platform !== "linux" || typeof process.geteuid !== "function") {
    return { ok: false, reason: "peer_verification_unavailable" };
  }
  const fd = socket?._handle?.fd;
  if (!Number.isInteger(fd) || fd < 0) return { ok: false, reason: "peer_verification_unavailable" };
  if (!pythonInterpreter()) return { ok: false, reason: "peer_verification_unavailable" };
  let child;
  try {
    child = spawnSync("/usr/bin/python3", ["-I", "-c", PYTHON_PEER], {
      stdio: ["ignore", "pipe", "pipe", fd],
      encoding: "utf8",
      timeout: 1000,
      windowsHide: true,
    });
  } catch {
    return { ok: false, reason: "peer_verification_unavailable" };
  }
  if (!child || child.error || child.status !== 0) return { ok: false, reason: "peer_verification_unavailable" };
  return parsePeerLine(child.stdout);
}

function currentEuid(options) {
  if (typeof options.euid === "number") return options.euid;
  return typeof process.geteuid === "function" ? process.geteuid() : null;
}

function loadApprovals(file, euid, statFile) {
  let stat;
  try {
    stat = statFile(file);
  } catch {
    return { ok: false, reason: "approval_file_rejected" };
  }
  const assessed = assessApprovalStat(stat, euid);
  if (!assessed.ok) return assessed;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: false, reason: "approval_file_owner_mismatch" };
  }
  return parseApprovalFile(text);
}

function prepareDirectory(directory, euid) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== euid) {
    return { ok: false, reason: "operator_directory_rejected" };
  }
  fs.chmodSync(directory, 0o700);
  stat = fs.lstatSync(directory);
  return assessDirectoryStat(stat, euid);
}

function claimPreview() {
  if (busy) return { ok: false, reason: "create_in_progress" };
  if (slot) return { ok: false, reason: "preview_already_issued" };
  busy = true;
  return { ok: true };
}

function claimExistingPreview() {
  if (busy) return { ok: false, reason: "create_in_progress" };
  if (!slot || slot.state !== "previewed") return { ok: false, reason: slot ? "create_permit_closed" : "create_permit_required" };
  if (slot.expiresAt <= Date.now()) {
    slot.state = "closed";
    return { ok: false, reason: "create_permit_expired" };
  }
  busy = true;
  return { ok: true };
}

function releaseBusy() {
  busy = false;
}

export function resetSkuCreateOperator() {
  slot = null;
  busy = false;
  approvalFailures = 0;
  approvalLocked = false;
}

export function skuCreateAuthorizationOpen() {
  return slot?.state === "previewed" && slot.expiresAt > Date.now();
}

function digestToken(token) {
  return crypto.createHash("sha256").update(String(token), "utf8").digest("hex");
}

function publicBody(action, result) {
  const body = {
    ok: result.ok === true,
    action,
    code: String(result.code || ""),
  };
  if (result.ok === true && action === "preview" && result.expiresAt) body.expiresAt = result.expiresAt;
  if (result.ok === true && action === "create") {
    body.sentToGini = result.sentToGini === 1 ? 1 : 0;
    body.productCount = 1;
    body.productId = String(result.productId || "");
    body.sku = String(result.sku || "");
    if (result.giniProductId) body.giniProductId = String(result.giniProductId);
  }
  return body;
}

function parseRequest(line) {
  if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) return null;
  let body;
  try {
    body = JSON.parse(line);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (body.action !== "preview" && body.action !== "create") return null;
  if (typeof body.approval !== "string") return null;
  if (Object.hasOwn(body, "previewToken") || Object.hasOwn(body, "createPermit") || Object.hasOwn(body, "clientSecret")) return null;
  if (body.action === "preview" && (typeof body.sku !== "string" || typeof body.productId !== "string")) return null;
  return body;
}

function noteApprovalFailure() {
  approvalFailures += 1;
  if (approvalFailures >= APPROVAL_FAILURE_LIMIT) approvalLocked = true;
}

async function runPreview(body) {
  const reserved = claimPreview();
  if (!reserved.ok) return { ok: false, code: reserved.reason };
  try {
    if (isBlockedCreatePilot(body.sku, body.productId)) return { ok: false, code: "create_pilot_refused" };
    if (!isApprovedCreateTarget(body.sku, body.productId)) return { ok: false, code: "create_pilot_refused" };
    if (giniSkuCreateWritesEnabled()) return { ok: false, code: "create_gates_must_stay_off" };
    const blocker = await skuCreatePilotBlocker();
    if (blocker) return { ok: false, code: blocker };
    const preview = await previewGiniSkuCreate({ sku: body.sku, productId: body.productId });
    if (!preview?.ok || !preview.previewToken) return { ok: false, code: preview?.code || "preview_required" };
    const row = await GiniSkuCreatePreview.findOne({ token: preview.previewToken })
      .select("payloadHash productId sku expiresAt consumedAt")
      .lean();
    if (!row || row.consumedAt || row.productId !== preview.productId || row.sku !== preview.sku || !row.payloadHash) {
      return { ok: false, code: "preview_required" };
    }
    const expiresAt = new Date(row.expiresAt).getTime();
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return { ok: false, code: "preview_expired" };
    slot = {
      state: "previewed",
      sku: preview.sku,
      productId: preview.productId,
      payloadHash: row.payloadHash,
      token: preview.previewToken,
      tokenDigest: digestToken(preview.previewToken),
      expiresAt,
    };
    return { ok: true, code: "", expiresAt: new Date(expiresAt).toISOString() };
  } catch (err) {
    return { ok: false, code: err instanceof GiniSkuCreateError ? err.code : "create_operator_required" };
  } finally {
    releaseBusy();
  }
}

async function runCreate(sendCreate) {
  const reserved = claimExistingPreview();
  if (!reserved.ok) return { ok: false, code: reserved.reason };
  let claimed = false;
  try {
    if (isBlockedCreatePilot(slot.sku, slot.productId) || !isApprovedCreateTarget(slot.sku, slot.productId)) {
      return { ok: false, code: "create_pilot_refused" };
    }
    if (giniSkuCreateWritesEnabled()) return { ok: false, code: "create_gates_must_stay_off" };
    const blocker = await skuCreatePilotBlocker();
    if (blocker) return { ok: false, code: blocker };
    if (digestToken(slot.token) !== slot.tokenDigest) return { ok: false, code: "preview_required" };
    const row = await GiniSkuCreatePreview.findOne({ token: slot.token })
      .select("payloadHash productId sku expiresAt consumedAt")
      .lean();
    if (!row || row.consumedAt || row.payloadHash !== slot.payloadHash || row.productId !== slot.productId || row.sku !== slot.sku) {
      return { ok: false, code: "preview_required" };
    }
    const created = await sendCreate({
      sku: slot.sku,
      productId: slot.productId,
      confirm: true,
      expectedCount: 1,
      previewToken: slot.token,
      claimCreate() {
        if (!slot || slot.state !== "previewed") return false;
        slot.state = "creating";
        claimed = true;
        return true;
      },
    });
    return created;
  } catch (err) {
    return { ok: false, code: err instanceof GiniSkuCreateError ? err.code : "create_operator_required" };
  } finally {
    if (claimed && slot) slot.state = "closed";
    releaseBusy();
  }
}

function readLine(socket) {
  return new Promise((resolve) => {
    let buffer = "";
    const fail = () => {
      cleanup();
      resolve(null);
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) fail();
      const end = buffer.indexOf("\n");
      if (end >= 0) {
        cleanup();
        resolve(buffer.slice(0, end));
      }
    };
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", fail);
      socket.off("end", fail);
    };
    socket.on("data", onData);
    socket.on("error", fail);
    socket.on("end", fail);
  });
}

function writeResult(socket, action, result) {
  const body = publicBody(action, result || { ok: false, code: "create_operator_required" });
  const raw = JSON.stringify(body);
  if (raw.includes("previewToken") || raw.includes("clientSecret") || raw.includes("clientSecretEnc")) {
    socket.end(`${JSON.stringify({ ok: false, action, code: "create_operator_required" })}\n`);
    return;
  }
  socket.end(`${raw}\n`);
}

async function handleConnection(socket, approvals, euid, readPeer, sendCreate) {
  let peer;
  try {
    peer = await readPeer(socket);
  } catch {
    peer = { ok: false, reason: "peer_verification_unavailable" };
  }
  if (!peer?.ok || peer.uid !== euid) {
    writeResult(socket, "", { ok: false, code: peer?.ok ? "peer_rejected" : "peer_verification_unavailable" });
    return;
  }
  if (approvalLocked) {
    writeResult(socket, "", { ok: false, code: "approval_rejected" });
    return;
  }
  const line = await readLine(socket);
  const request = line ? parseRequest(line) : null;
  if (!request) {
    writeResult(socket, "", { ok: false, code: "approval_rejected" });
    return;
  }
  const expected = request.action === "preview" ? approvals.previewHash : approvals.createHash;
  if (!phraseMatches(request.approval, expected)) {
    noteApprovalFailure();
    writeResult(socket, request.action, { ok: false, code: "approval_rejected" });
    return;
  }
  const result = request.action === "preview" ? await runPreview(request) : await runCreate(sendCreate);
  writeResult(socket, request.action, result);
}

export async function startSkuCreateOperator(options = {}) {
  if (server) return { listening: true, reason: "", socketPath: serverPath };
  const readPeer = options.readPeer || readSocketPeer;
  const euid = currentEuid(options);
  if (typeof euid !== "number") return { listening: false, reason: "peer_verification_unavailable" };
  if (!options.readPeer && (process.platform !== "linux" || typeof process.geteuid !== "function")) {
    return { listening: false, reason: "peer_verification_unavailable" };
  }
  const approvalFile = options.approvalFile || process.env.BROWNSTORE_SKU_CREATE_APPROVAL_FILE || "";
  if (!approvalFile) return { listening: false, reason: "approval_file_rejected" };
  const statFile = options.statApprovalFile || ((file) => fs.lstatSync(file));
  const approvals = loadApprovals(approvalFile, euid, statFile);
  if (!approvals.ok) return { listening: false, reason: approvals.reason };
  const directory = options.directory || process.env.BROWNSTORE_SKU_CREATE_OPERATOR_DIR || path.join(os.homedir(), ".brownstore-sku-create");
  if (!options.readPeer) {
    const prepared = prepareDirectory(directory, euid);
    if (!prepared.ok) return { listening: false, reason: prepared.reason };
  } else {
    fs.mkdirSync(directory, { recursive: true });
  }
  const socketPath = options.socketPath || (process.platform === "win32"
    ? `\\\\.\\pipe\\brownstore-sku-create-${process.pid}`
    : path.join(directory, "operator.sock"));
  if (process.platform === "linux" && !options.readPeer) {
    let existing;
    try {
      existing = fs.lstatSync(socketPath);
    } catch (err) {
      if (err?.code !== "ENOENT") return { listening: false, reason: "operator_directory_rejected" };
    }
    if (existing) {
      if (existing.isSymbolicLink() || existing.uid !== euid) return { listening: false, reason: "operator_directory_rejected" };
      try {
        fs.unlinkSync(socketPath);
      } catch {
        return { listening: false, reason: "operator_directory_rejected" };
      }
    }
  }
  const sendCreate = options.sendCreate || createOperatorSender();
  const listening = net.createServer((socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
    socket.on("error", () => {});
    handleConnection(socket, approvals, euid, readPeer, sendCreate).catch(() => {
      writeResult(socket, "", { ok: false, code: "create_operator_required" });
    });
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("listen_timeout")), 2000);
      listening.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      listening.listen(socketPath, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  } catch {
    return { listening: false, reason: "operator_directory_rejected" };
  }
  if (process.platform === "linux" && !options.readPeer) {
    try {
      fs.chmodSync(socketPath, 0o600);
      const checked = assessSocketStat(fs.lstatSync(socketPath), euid);
      if (!checked.ok) {
        listening.close();
        return { listening: false, reason: checked.reason };
      }
    } catch {
      listening.close();
      return { listening: false, reason: "operator_directory_rejected" };
    }
  }
  server = listening;
  serverPath = socketPath;
  return { listening: true, reason: "", socketPath };
}

export async function stopSkuCreateOperator() {
  const current = server;
  const currentPath = serverPath;
  server = null;
  serverPath = "";
  resetSkuCreateOperator();
  for (const socket of openSockets) socket.destroy();
  openSockets.clear();
  if (current) await new Promise((resolve) => current.close(() => resolve()));
  if (currentPath && process.platform !== "win32") {
    try {
      const stat = fs.lstatSync(currentPath);
      if (!stat.isSymbolicLink() && stat.isSocket()) fs.unlinkSync(currentPath);
    } catch {
      /* The socket is already gone when the process exits. */
    }
  }
}

export function operatorExchange(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    let raw = "";
    const timer = setTimeout(() => fail(new Error("operator_timeout")), 3000);
    const fail = (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err instanceof Error ? err : new Error("operator_unavailable"));
    };
    socket.setEncoding("utf8");
    socket.on("error", fail);
    socket.on("data", (chunk) => {
      raw += chunk;
    });
    socket.on("end", () => {
      clearTimeout(timer);
      socket.destroy();
      try {
        const json = JSON.parse(raw);
        resolve({ status: json.ok === true ? 200 : 409, json, raw });
      } catch {
        reject(new Error("operator_unavailable"));
      }
    });
    socket.write(`${JSON.stringify(payload)}\n`);
  });
}

export async function readConcealedLine(stream, output = null) {
  if (!stream || typeof stream.on !== "function") throw new Error("input_unavailable");
  if (stream.isTTY && typeof stream.setRawMode === "function") {
    stream.setRawMode(true);
    stream.setEncoding("utf8");
    return new Promise((resolve, reject) => {
      let value = "";
      const onData = (chunk) => {
        for (const ch of String(chunk)) {
          if (ch === "\n" || ch === "\r") {
            stream.setRawMode(false);
            stream.off("data", onData);
            resolve(value);
            return;
          }
          if (ch === "\u0003") {
            stream.setRawMode(false);
            stream.off("data", onData);
            reject(new Error("input_cancelled"));
            return;
          }
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else if (ch >= " ") value += ch;
        }
        if (output && typeof output.write === "function") {
          /* Concealed input never writes the typed characters. */
        }
      };
      stream.on("data", onData);
      stream.resume();
    });
  }
  stream.setEncoding?.("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const onData = (chunk) => {
      value += String(chunk);
      const end = value.indexOf("\n");
      if (end >= 0) {
        stream.off("data", onData);
        resolve(value.slice(0, end).replace(/\r$/, ""));
      }
    };
    stream.on("data", onData);
    stream.on("error", () => reject(new Error("input_unavailable")));
    stream.resume?.();
  });
}

export async function submitOperatorCommand({ stream, output, socketPath, args = [] }) {
  if (!output || typeof output.write !== "function") return { ok: false, code: "input_unavailable" };
  if (args.length > 0) {
    output.write("arguments_rejected\n");
    return { ok: false, code: "arguments_rejected" };
  }
  const action = await readConcealedLine(stream, output);
  const approval = await readConcealedLine(stream, output);
  const payload = { action, approval };
  if (action === "preview") {
    payload.sku = String(await readConcealedLine(stream, output) || "").trim();
    payload.productId = String(await readConcealedLine(stream, output) || "").trim();
  }
  const result = await operatorExchange(socketPath, payload);
  output.write(`${JSON.stringify(publicBody(action, result.json))}\n`);
  return result.json;
}
