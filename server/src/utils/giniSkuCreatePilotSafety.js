import fs from "node:fs";
import path from "node:path";
import { createPilotForeignWritesEnabled } from "./giniSkuCreateGates.js";
import { catalogSyncPaused, defaultPauseFileExists } from "./ibsherAutoSync.js";
import { maintenanceStartupControlPath, readMaintenanceControl } from "./safeStartup.js";

function pauseFilePath() {
  const configured = String(process.env.BROWNSTORE_PAUSE_FILE || "").trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "ibsher-catalog-sync.paused");
}

export async function skuCreatePilotBlocker(env = process.env) {
  if (createPilotForeignWritesEnabled(env)) return "existing_write_gates_must_stay_off";
  const maintenancePath = env.BROWNSTORE_MAINTENANCE_FILE || maintenanceStartupControlPath();
  const maintenance = await readMaintenanceControl(maintenancePath);
  if (maintenance.mode !== "maintenance") return "maintenance_required";
  const paused = catalogSyncPaused(env, {
    pauseFileExists: env.BROWNSTORE_PAUSE_FILE ? () => fs.existsSync(pauseFilePath()) : () => defaultPauseFileExists(),
  });
  if (paused !== true) return "ibsher_pause_required";
  return "";
}
