import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAINTENANCE_STARTUP_ACTIVE,
  MAINTENANCE_STARTUP_BASENAME,
  MAINTENANCE_STARTUP_SENTINEL,
  SAFE_STARTUP_BASENAME,
  SAFE_STARTUP_NOT_ZERO_WRITE,
  SAFE_STARTUP_SENTINEL,
  consumeSafeStartupControl,
  databaseConnectionOptions,
  maintenanceStartupControlPath,
  persistentConnectionRequired,
  prepareSafeDatabaseConnection,
  readMaintenanceControl,
  readSafeStartupControl,
  readStartupControls,
  runStartup,
  safeStartupControlPath,
} from "./utils/safeStartup.js";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "safe-startup-"));
}

function callsFor(decision) {
  const calls = [];
  const reports = [];
  const deps = {
    readControl: async () => {
      calls.push("read");
      return decision;
    },
    consumeControl: async () => {
      calls.push("consume");
    },
    armOwnershipWindow: async () => {
      calls.push("ownership");
    },
    productionSecretError: () => {
      calls.push("secret");
      return "";
    },
    prepareDatabase: () => {
      calls.push("prepare-database");
    },
    report: (message) => {
      calls.push("report");
      reports.push(message);
    },
    connectDatabase: async (mode) => {
      calls.push(["connect", mode]);
    },
    seedAdmin: async () => {
      calls.push("seed-admin");
    },
    seedPartners: async () => {
      calls.push("seed-partners");
    },
    resumeProductionSendAll: async () => {
      calls.push("resume-send-all");
    },
    listen: () => {
      calls.push("listen");
      return { listening: true };
    },
    importEmptyCatalogIfNeeded: async () => {
      calls.push("import-cache");
    },
    startCatalogSync: () => {
      calls.push("catalog-sync");
    },
  };
  return { calls, reports, deps };
}

test("a missing control keeps the current startup order", async () => {
  const dir = tempDir();
  const file = path.join(dir, SAFE_STARTUP_BASENAME);
  try {
    const decision = await readSafeStartupControl(file);
    assert.equal(decision.mode, "normal");
    const harness = callsFor(decision);
    const result = await runStartup(harness.deps);
    assert.equal(result.mode, "normal");
    assert.deepEqual(harness.calls, [
      "read",
      "ownership",
      "secret",
      ["connect", "normal"],
      "seed-admin",
      "seed-partners",
      "resume-send-all",
      "listen",
      "import-cache",
      "catalog-sync",
    ]);
    assert.deepEqual(harness.reports, []);
    const base = { serverSelectionTimeoutMS: 8000 };
    const normal = databaseConnectionOptions("normal", base);
    assert.equal(normal.autoIndex, false);
    assert.equal(normal.serverSelectionTimeoutMS, 8000);
    assert.equal(Object.hasOwn(base, "autoIndex"), false);
    assert.notEqual(normal, base);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("leaving maintenance still disables automatic index creation", () => {
  for (const mode of ["normal", "safe", "maintenance"]) {
    const base = { serverSelectionTimeoutMS: 8000 };
    const options = databaseConnectionOptions(mode, base);
    assert.equal(options.autoIndex, false);
    assert.equal(options.serverSelectionTimeoutMS, 8000);
    assert.equal(Object.hasOwn(base, "autoIndex"), false);
  }
  const source = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");
  assert.equal(source.includes("autoIndex"), false);
  assert.equal(persistentConnectionRequired({ code: 18, codeName: "AuthenticationFailed", message: "mongodb://secret" }, { production: false, configured: false }), true);
  assert.equal(persistentConnectionRequired({ codeName: "AuthenticationFailed" }, { production: true, configured: true }), true);
  assert.equal(persistentConnectionRequired({ code: "ECONNREFUSED" }, { production: false, configured: false }), false);
  assert.equal(source.includes("MongoDB connection failed:"), false);
  assert.equal(source.includes("Local MongoDB unavailable:"), false);
});

test("the one-boot control skips writes except catalog sync and then removes itself", async () => {
  const dir = tempDir();
  const file = path.join(dir, SAFE_STARTUP_BASENAME);
  await fs.promises.writeFile(file, `${SAFE_STARTUP_SENTINEL}\n`, "utf8");
  try {
    const decision = await readSafeStartupControl(file);
    assert.equal(decision.mode, "safe");
    const harness = callsFor(decision);
    harness.deps.consumeControl = async () => {
      harness.calls.push("consume");
      const removed = await consumeSafeStartupControl(file);
      assert.equal(removed.consumed, true);
    };
    await runStartup(harness.deps);
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(harness.calls, [
      "read",
      "ownership",
      "secret",
      "prepare-database",
      "report",
      ["connect", "safe"],
      "listen",
      "catalog-sync",
      "consume",
    ]);
    assert.equal(harness.calls.includes("seed-admin"), false);
    assert.equal(harness.calls.includes("seed-partners"), false);
    assert.equal(harness.calls.includes("resume-send-all"), false);
    assert.equal(harness.calls.includes("import-cache"), false);
    assert.equal(harness.reports[0], SAFE_STARTUP_NOT_ZERO_WRITE);
    assert.match(harness.reports[0], /not a zero-write startup/);
    assert.match(harness.reports[0], /catalog synchronization still runs/i);
    const options = databaseConnectionOptions("safe", { serverSelectionTimeoutMS: 2500 });
    assert.equal(options.autoIndex, false);
    assert.equal(options.serverSelectionTimeoutMS, 2500);
    const recorded = [];
    prepareSafeDatabaseConnection({
      set(key, value) {
        recorded.push([key, value]);
      },
    });
    assert.deepEqual(recorded, [["autoIndex", false]]);
    assert.ok(harness.calls.indexOf("prepare-database") < harness.calls.findIndex((item) => Array.isArray(item) && item[0] === "connect"));
    await fs.promises.writeFile(file, SAFE_STARTUP_SENTINEL, "utf8");
    assert.equal((await readSafeStartupControl(file)).mode, "safe");
    await fs.promises.writeFile(file, `${SAFE_STARTUP_SENTINEL}\r\n`, "utf8");
    assert.equal((await readSafeStartupControl(file)).mode, "safe");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid controls refuse startup before connect and leave the file in place", async () => {
  const dir = tempDir();
  const samples = ["true", "1", "yes", "one-boot ", "one-boot\n\n", "ONE-BOOT", ""];
  try {
    for (const sample of samples) {
      const file = path.join(dir, SAFE_STARTUP_BASENAME);
      await fs.promises.writeFile(file, sample, "utf8");
      const decision = await readSafeStartupControl(file);
      assert.equal(decision.mode, "invalid", JSON.stringify(sample));
      const harness = callsFor(decision);
      await assert.rejects(() => runStartup(harness.deps), /Safe startup control is invalid/);
      assert.deepEqual(harness.calls, ["read"]);
      assert.equal(fs.existsSync(file), true);
      await fs.promises.unlink(file);
    }
    const huge = path.join(dir, SAFE_STARTUP_BASENAME);
    await fs.promises.writeFile(huge, "one-boot-and-more-text", "utf8");
    assert.equal((await readSafeStartupControl(huge)).mode, "invalid");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a listen failure does not start catalog sync or consume the control", async () => {
  const harness = callsFor({ mode: "safe" });
  harness.deps.listen = () => {
    harness.calls.push("listen");
    return {
      listening: false,
      once(event, fn) {
        if (event === "error") queueMicrotask(() => fn(new Error("listen failed")));
      },
      off() {},
    };
  };
  await assert.rejects(() => runStartup(harness.deps), /listen failed/);
  assert.equal(harness.calls.includes("catalog-sync"), false);
  assert.equal(harness.calls.includes("consume"), false);
  assert.equal(harness.calls.includes("seed-admin"), false);
});

test("a failed secret check or database connection does not consume the control or continue", async () => {
  const secret = callsFor({ mode: "safe" });
  secret.deps.productionSecretError = () => {
    secret.calls.push("secret");
    return "startup refused";
  };
  await assert.rejects(() => runStartup(secret.deps), /startup refused/);
  assert.deepEqual(secret.calls, ["read", "ownership", "secret"]);

  const connect = callsFor({ mode: "safe" });
  connect.deps.connectDatabase = async () => {
    connect.calls.push("connect");
    throw new Error("database unavailable");
  };
  await assert.rejects(() => runStartup(connect.deps), /database unavailable/);
  assert.equal(connect.calls.includes("seed-admin"), false);
  assert.equal(connect.calls.includes("catalog-sync"), false);
  assert.equal(connect.calls.includes("consume"), false);
  assert.ok(connect.calls.includes("prepare-database"));

  const normalConnect = callsFor({ mode: "normal" });
  normalConnect.deps.connectDatabase = async () => {
    normalConnect.calls.push("connect");
    throw new Error("database unavailable");
  };
  await assert.rejects(() => runStartup(normalConnect.deps), /database unavailable/);
  assert.equal(normalConnect.calls.includes("seed-admin"), false);
  assert.equal(normalConnect.calls.includes("prepare-database"), false);
});

test("ordinary admin requests cannot enable the control", () => {
  const index = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");
  const helper = fs.readFileSync(new URL("./utils/safeStartup.js", import.meta.url), "utf8");
  const routesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "routes");
  assert.equal(index.includes("req.body"), false);
  assert.equal(index.includes("req.query"), false);
  assert.equal(helper.includes("req.body"), false);
  assert.equal(helper.includes("req.query"), false);
  assert.equal(index.includes("autoIndex"), false);
  assert.equal(index.includes("autoCreate"), false);
  assert.match(index, /startIbsherAutoSync\(\{\s*sync:\s*syncFromIbsher\s*\}\)/);
  assert.match(index, /productionSecretError\(\)/);
  for (const name of fs.readdirSync(routesDir)) {
    if (!name.endsWith(".js")) continue;
    const text = fs.readFileSync(path.join(routesDir, name), "utf8");
    assert.equal(text.includes(SAFE_STARTUP_BASENAME), false, name);
    assert.equal(text.includes(MAINTENANCE_STARTUP_BASENAME), false, name);
    assert.equal(text.includes("readSafeStartupControl"), false, name);
    assert.equal(text.includes("readMaintenanceControl"), false, name);
    assert.equal(text.includes("readStartupControls"), false, name);
  }
  assert.equal(safeStartupControlPath().endsWith(`${path.sep}server${path.sep}${SAFE_STARTUP_BASENAME}`), true);
  assert.equal(maintenanceStartupControlPath().endsWith(`${path.sep}server${path.sep}${MAINTENANCE_STARTUP_BASENAME}`), true);
  assert.equal(helper.includes("GINI_BULK_WRITES_ENABLED"), false);
  assert.equal(helper.includes("GINI_UPDATE_WRITES_ENABLED"), false);
  assert.equal(helper.includes("performGiniRequest"), false);
  assert.equal(helper.includes("unlink"), true);
  const gitignore = fs.readFileSync(new URL("../../.gitignore", import.meta.url), "utf8");
  assert.equal(gitignore.includes(`server/${MAINTENANCE_STARTUP_BASENAME}`), true);
  assert.equal(gitignore.includes("server/ibsher-catalog-sync.paused"), true);
});

test("a missing maintenance control leaves normal and one-boot startup unchanged", async () => {
  const dir = tempDir();
  const maintenance = path.join(dir, MAINTENANCE_STARTUP_BASENAME);
  const once = path.join(dir, SAFE_STARTUP_BASENAME);
  try {
    const normal = await readStartupControls({ safePath: once, maintenancePath: maintenance });
    assert.equal(normal.mode, "normal");
    assert.equal((await readMaintenanceControl(maintenance)).mode, "disabled");
    const harness = callsFor(normal);
    await runStartup(harness.deps);
    assert.deepEqual(harness.calls, [
      "read",
      "ownership",
      "secret",
      ["connect", "normal"],
      "seed-admin",
      "seed-partners",
      "resume-send-all",
      "listen",
      "import-cache",
      "catalog-sync",
    ]);
    assert.equal(harness.calls.includes("prepare-database"), false);

    await fs.promises.writeFile(once, SAFE_STARTUP_SENTINEL, "utf8");
    const safe = await readStartupControls({ safePath: once, maintenancePath: maintenance });
    assert.equal(safe.mode, "safe");
    const safeHarness = callsFor(safe);
    safeHarness.deps.consumeControl = async () => {
      safeHarness.calls.push("consume");
      const removed = await consumeSafeStartupControl(once);
      assert.equal(removed.consumed, true);
    };
    await runStartup(safeHarness.deps);
    assert.equal(fs.existsSync(once), false);
    assert.equal(fs.existsSync(maintenance), false);
    assert.equal(safeHarness.calls.includes("catalog-sync"), true);
    assert.equal(safeHarness.calls.includes("seed-admin"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("maintenance mode survives repeated startups and skips catalog sync", async () => {
  const dir = tempDir();
  const maintenance = path.join(dir, MAINTENANCE_STARTUP_BASENAME);
  const once = path.join(dir, SAFE_STARTUP_BASENAME);
  await fs.promises.writeFile(maintenance, `${MAINTENANCE_STARTUP_SENTINEL}\n`, "utf8");
  await fs.promises.writeFile(once, `${SAFE_STARTUP_SENTINEL}\n`, "utf8");
  try {
    for (const sample of [MAINTENANCE_STARTUP_SENTINEL, `${MAINTENANCE_STARTUP_SENTINEL}\n`, `${MAINTENANCE_STARTUP_SENTINEL}\r\n`]) {
      await fs.promises.writeFile(maintenance, sample, "utf8");
      assert.equal((await readMaintenanceControl(maintenance)).mode, "maintenance");
    }
    await fs.promises.writeFile(maintenance, `${MAINTENANCE_STARTUP_SENTINEL}\n`, "utf8");
    for (let boot = 0; boot < 3; boot += 1) {
      const decision = await readStartupControls({ safePath: once, maintenancePath: maintenance });
      assert.equal(decision.mode, "maintenance");
      const harness = callsFor(decision);
      harness.deps.consumeControl = async () => {
        harness.calls.push("consume");
      };
      const result = await runStartup(harness.deps);
      assert.equal(result.mode, "maintenance");
      assert.equal(harness.reports[0], MAINTENANCE_STARTUP_ACTIVE);
      assert.equal(harness.calls.includes("seed-admin"), false);
      assert.equal(harness.calls.includes("seed-partners"), false);
      assert.equal(harness.calls.includes("resume-send-all"), false);
      assert.equal(harness.calls.includes("import-cache"), false);
      assert.equal(harness.calls.includes("catalog-sync"), false);
      assert.equal(harness.calls.includes("consume"), false);
      const connectAt = harness.calls.findIndex((item) => Array.isArray(item) && item[0] === "connect");
      assert.deepEqual(harness.calls[connectAt], ["connect", "maintenance"]);
      assert.ok(harness.calls.indexOf("prepare-database") < connectAt);
      const options = databaseConnectionOptions("maintenance", { serverSelectionTimeoutMS: 8000 });
      assert.equal(options.autoIndex, false);
      assert.equal(options.serverSelectionTimeoutMS, 8000);
    }
    assert.equal(await fs.promises.readFile(maintenance, "utf8"), `${MAINTENANCE_STARTUP_SENTINEL}\n`);
    assert.equal(await fs.promises.readFile(once, "utf8"), `${SAFE_STARTUP_SENTINEL}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed maintenance control refuses startup before connect and stays in place", async () => {
  const dir = tempDir();
  const maintenance = path.join(dir, MAINTENANCE_STARTUP_BASENAME);
  const once = path.join(dir, SAFE_STARTUP_BASENAME);
  const samples = ["true", "1", "yes", "maintain ", "maintain\n\n", "MAINTAIN", "maintenance", ""];
  try {
    for (const sample of samples) {
      await fs.promises.writeFile(maintenance, sample, "utf8");
      await fs.promises.writeFile(once, SAFE_STARTUP_SENTINEL, "utf8");
      const decision = await readStartupControls({ safePath: once, maintenancePath: maintenance });
      assert.equal(decision.mode, "invalid", JSON.stringify(sample));
      assert.equal(decision.control, "maintenance");
      const harness = callsFor(decision);
      await assert.rejects(() => runStartup(harness.deps), /Maintenance startup control is invalid/);
      assert.deepEqual(harness.calls, ["read"]);
      assert.equal(await fs.promises.readFile(maintenance, "utf8"), sample);
      assert.equal(await fs.promises.readFile(once, "utf8"), SAFE_STARTUP_SENTINEL);
    }
    await fs.promises.writeFile(maintenance, "maintain-and-more-text", "utf8");
    assert.equal((await readMaintenanceControl(maintenance)).mode, "invalid");
    await fs.promises.mkdir(path.join(dir, "not-a-file"), { recursive: true });
    const directory = path.join(dir, "not-a-file");
    assert.equal((await readMaintenanceControl(directory)).mode, "invalid");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
