/**
 * One-boot startup switch. Absent control means today's startup.
 * A valid control skips seeding, production send-all resume, empty-catalog
 * import, and automatic index creation. Catalog sync still runs.
 * The control is a file, not an HTTP field, and it is removed only after
 * a safe boot finishes so the next process start is normal.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SAFE_STARTUP_BASENAME = "safe-startup.once";
export const SAFE_STARTUP_SENTINEL = "one-boot";
export const SAFE_STARTUP_NOT_ZERO_WRITE =
  "Safe startup is enabled for this boot only. This is not a zero-write startup: catalog synchronization still runs. Admin seeding, partner seeding, production send-all resume, empty-catalog import, and automatic index creation are skipped.";

const MAX_CONTROL_BYTES = 16;

export function safeStartupControlPath(fromDir = path.dirname(fileURLToPath(import.meta.url))) {
  return path.resolve(fromDir, "../../safe-startup.once");
}

export function databaseConnectionOptions(mode, base) {
  if (mode !== "safe") return base;
  return { ...base, autoIndex: false };
}

export function prepareSafeDatabaseConnection(mongooseLib) {
  mongooseLib.set("autoIndex", false);
}

function acceptedSentinel(text) {
  return text === SAFE_STARTUP_SENTINEL || text === `${SAFE_STARTUP_SENTINEL}\n` || text === `${SAFE_STARTUP_SENTINEL}\r\n`;
}

export async function readSafeStartupControl(filePath, io = fs.promises) {
  let stat;
  try {
    stat = await io.stat(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { mode: "normal" };
    throw err;
  }
  if (!stat.isFile() || stat.size > MAX_CONTROL_BYTES) return { mode: "invalid" };
  const text = await io.readFile(filePath, "utf8");
  if (!acceptedSentinel(text)) return { mode: "invalid" };
  return { mode: "safe" };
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
  if (decision.mode !== "normal" && decision.mode !== "safe") {
    throw new Error("Safe startup control is invalid. Refusing to start.");
  }
  await deps.armOwnershipWindow();
  const secretError = deps.productionSecretError();
  if (secretError) throw new Error(secretError);
  if (decision.mode === "safe") {
    deps.prepareDatabase();
    deps.report(SAFE_STARTUP_NOT_ZERO_WRITE);
  }
  await deps.connectDatabase(decision.mode);
  if (decision.mode !== "safe") {
    await deps.seedAdmin();
    await deps.seedPartners();
    await deps.resumeProductionSendAll();
  }
  const server = deps.listen();
  if (decision.mode !== "safe") {
    await deps.importEmptyCatalogIfNeeded();
    deps.startCatalogSync();
    return decision;
  }
  await whenListening(server);
  deps.startCatalogSync();
  await deps.consumeControl();
  return decision;
}
