import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import {
  SAFE_STARTUP_BASENAME,
  SAFE_STARTUP_NOT_ZERO_WRITE,
  SAFE_STARTUP_SENTINEL,
  consumeSafeStartupControl,
  databaseConnectionOptions,
  prepareSafeDatabaseConnection,
  readSafeStartupControl,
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
    assert.equal(databaseConnectionOptions("normal", base), base);
    assert.equal(Object.hasOwn(base, "autoIndex"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
    assert.equal(text.includes("readSafeStartupControl"), false, name);
  }
  assert.equal(safeStartupControlPath().endsWith(`${path.sep}server${path.sep}${SAFE_STARTUP_BASENAME}`), true);
  assert.equal(helper.includes("GINI_BULK_WRITES_ENABLED"), false);
  assert.equal(helper.includes("GINI_UPDATE_WRITES_ENABLED"), false);
  assert.equal(helper.includes("performGiniRequest"), false);
});
