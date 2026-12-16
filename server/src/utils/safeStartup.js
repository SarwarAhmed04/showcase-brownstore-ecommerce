/**
 * Startup controls are files, not HTTP fields.
 * An absent one-boot file means today's startup. A valid one-boot file skips
 * seeding, production send-all resume, empty-catalog import, and automatic
 * index creation, then removes itself. Catalog sync still runs on that boot.
 * Maintenance mode is separate and disabled when its file is absent. A valid
 * maintenance file stays in place across restarts and also skips catalog sync.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SAFE_STARTUP_BASENAME = "safe-startup.once";
export const SAFE_STARTUP_SENTINEL = "one-boot";
export const SAFE_STARTUP_NOT_ZERO_WRITE =
  "Safe startup is enabled for this boot only. This is not a zero-write startup: catalog synchronization still runs. Admin seeding, partner seeding, production send-all resume, empty-catalog import, and automatic index creation are skipped.";

export const MAINTENANCE_STARTUP_BASENAME = "maintenance-startup.on";
export const MAINTENANCE_STARTUP_SENTINEL = "maintain";
export const MAINTENANCE_STARTUP_ACTIVE =
  "Maintenance startup is enabled and stays enabled until its control file is removed. Admin seeding, partner seeding, production send-all resume, empty-catalog import, automatic index creation, and catalog synchronization are skipped.";

const MAX_CONTROL_BYTES = 16;

export function safeStartupControlPath(fromDir = path.dirname(fileURLToPath(import.meta.url))) {
  return path.resolve(fromDir, "../../safe-startup.once");
}

export function maintenanceStartupControlPath(fromDir = path.dirname(fileURLToPath(import.meta.url))) {
  return path.resolve(fromDir, "../../maintenance-startup.on");
}

/** Index builds stay an administrator action in every startup mode, including after maintenance mode is removed. */
export function databaseConnectionOptions(_mode, base = {}) {
  return { ...base, autoIndex: false };
}

export function persistentConnectionRequired(error, { production = false, configured = false } = {}) {
  const code = Number.isInteger(error?.code) ? error.code : Number.isInteger(error?.cause?.code) ? error.cause.code : null;
  const codeName = error?.codeName || error?.cause?.codeName || "";
  return production === true || configured === true || code === 18 || codeName === "AuthenticationFailed";
}

export function prepareSafeDatabaseConnection(mongooseLib) {
  mongooseLib.set("autoIndex", false);
}

function acceptedSentinel(text, sentinel) {
  return text === sentinel || text === `${sentinel}\n` || text === `${sentinel}\r\n`;
}

async function readControlFile(filePath, sentinel, enabledMode, io) {
  let stat;
  try {
    stat = await io.stat(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { mode: "normal" };
    throw err;
  }
  if (!stat.isFile() || stat.size > MAX_CONTROL_BYTES) return { mode: "invalid" };
  const text = await io.readFile(filePath, "utf8");
  if (!acceptedSentinel(text, sentinel)) return { mode: "invalid" };
  return { mode: enabledMode };
}

export async function readSafeStartupControl(filePath, io = fs.promises) {
  return readControlFile(filePath, SAFE_STARTUP_SENTINEL, "safe", io);
}

export async function readMaintenanceControl(filePath, io = fs.promises) {
  const decision = await readControlFile(filePath, MAINTENANCE_STARTUP_SENTINEL, "maintenance", io);
  if (decision.mode === "normal") return { mode: "disabled" };
  return decision;
}

/**
 * Maintenance wins when its file is valid. A malformed file of either kind
 * refuses startup. Neither reader opens a database connection.
 */
export async function readStartupControls({ safePath, maintenancePath, io = fs.promises } = {}) {
  const maintenance = await readMaintenanceControl(maintenancePath, io);
  if (maintenance.mode === "invalid") return { mode: "invalid", control: "maintenance" };
  const safe = await readSafeStartupControl(safePath, io);
  if (safe.mode === "invalid") return { mode: "invalid", control: "safe" };
  if (maintenance.mode === "maintenance") return { mode: "maintenance" };
  return { mode: safe.mode };
}

export async function consumeSafeStartupControl(filePath, io = fs.promises) {
  try {
    await io.unlink(filePath);
    return { consumed: true };
  } catch (err) {
    if (err && err.code === "ENOENT") return { consumed: true };
    return { consumed: false };
  }
}

/** Resolves only after the HTTP server binds. A later error is left to the process. */
export function whenListening(server) {
  if (server && server.listening === true) return Promise.resolve();
  if (!server || typeof server.once !== "function" || typeof server.off !== "function") {
    return Promise.reject(new Error("Safe startup could not confirm the server is listening."));
  }
  return new Promise((resolve, reject) => {
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err instanceof Error ? err : new Error("Server failed to listen."));
    };
    server.once("listening", onListening);
    server.once("error", onError);
  });
}

/**
 * Ordered boot. Normal mode keeps the existing call order.
 * Safe mode still starts catalog sync and says this boot writes.
 * An invalid control refuses to start before any of those calls.
 */
export async function runStartup(deps) {
  const decision = await deps.readControl();
  if (decision.mode !== "normal" && decision.mode !== "safe" && decision.mode !== "maintenance") {
    const message = decision.control === "maintenance"
      ? "Maintenance startup control is invalid. Refusing to start."
      : "Safe startup control is invalid. Refusing to start.";
    throw new Error(message);
  }
  await deps.armOwnershipWindow();
  const secretError = deps.productionSecretError();
  if (secretError) throw new Error(secretError);
  if (decision.mode === "safe") {
    deps.prepareDatabase();
    deps.report(SAFE_STARTUP_NOT_ZERO_WRITE);
  } else if (decision.mode === "maintenance") {
    deps.prepareDatabase();
    deps.report(MAINTENANCE_STARTUP_ACTIVE);
  }
  await deps.connectDatabase(decision.mode);
  if (decision.mode === "normal") {
    await deps.seedAdmin();
    await deps.seedPartners();
    await deps.resumeProductionSendAll();
  }
  const server = deps.listen();
  if (decision.mode === "normal") {
    await deps.importEmptyCatalogIfNeeded();
    deps.startCatalogSync();
    return decision;
  }
  await whenListening(server);
  if (decision.mode === "maintenance") return decision;
  deps.startCatalogSync();
  await deps.consumeControl();
  return decision;
}
