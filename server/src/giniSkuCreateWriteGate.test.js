import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { requireAdmin } from "./middleware/auth.js";
import { User } from "./models/User.js";
import { isPrimaryAdmin } from "./utils/adminUser.js";
import { isRegularAdminPlatformBlocked } from "./utils/platformAccess.js";
import { giniWriteGateRouter, sendGiniSkuCreateWriteGateStatus } from "./routes/giniWriteGateStatus.js";
import {
  GINI_SKU_CREATE_GATES_STARTUP,
  formatGiniSkuCreateWriteGateStartupLine,
  giniSkuCreateWriteGateStatus,
} from "./utils/giniSkuCreateGates.js";
import { GINI_WRITE_GATES_STARTUP, formatGiniWriteGateStartupLine } from "./utils/giniWriteGateStatus.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-sku-create-write-gate-test-secret";

const STATUS_KEYS = ["createWritesEnabled", "foreignWriteGatesEnabled"];
const SENTINEL = "create-gate-status-sentinel";
const CREATE_FLAGS = ["GINI_SKU_CREATE_WRITES_ENABLED", "GINI_ALLOW_LIVE_SKU_CREATE"];
const FOREIGN_FLAGS = [
  "GINI_BULK_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_BULK_WRITES",
  "GINI_UPDATE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UPDATE_WRITES",
  "GINI_IMAGE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_IMAGE_WRITES",
  "GINI_RESYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_RESYNC_WRITES",
  "GINI_SYNC_ONE_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_SYNC_ONE_WRITES",
  "GINI_UNIFIED_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_UNIFIED_SYNC",
  "GINI_VARIANT_SYNC_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_SYNC",
  "GINI_VARIANT_STOCK_PATCH_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_STOCK_PATCH",
  "GINI_VARIANT_TEST_WRITES_ENABLED",
  "GINI_ALLOW_LIVE_VARIANT_TEST",
  "GINI_VARIANT_OWNERSHIP_SAVE_ENABLED",
  "GINI_ALLOW_OWNERSHIP_SAVE",
  "ELRYAN_PRODUCT_WRITES_ENABLED",
  "ELRYAN_ALLOW_LIVE_PRODUCT_WRITES",
];

function statusApp() {
  const instance = express();
  instance.use("/api/admin", requireAdmin);
  instance.use("/api/admin", (req, res, next) => {
    if (isPrimaryAdmin(req.user) || !isRegularAdminPlatformBlocked(req.method, req.path)) return next();
    return res.status(403).json({ message: "Only the primary admin can use this platform section" });
  });
  instance.use("/api/admin", giniWriteGateRouter);
  return instance;
}

function listen(instance) {
  return new Promise((resolve) => {
    const running = instance.listen(0, "127.0.0.1", () => resolve(running));
  });
}

function tokenFor(user) {
  return jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
}

function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function request(remoteAddress, headers = { host: "127.0.0.1:5000" }) {
  return { socket: { remoteAddress }, headers, ip: "203.0.113.9" };
}

function assertBooleanStatus(body) {
  assert.deepEqual(Object.keys(body).sort(), [...STATUS_KEYS].sort());
  for (const key of STATUS_KEYS) assert.equal(typeof body[key], "boolean");
}

describe("Gini CREATE write-gate status", () => {
  it("reads both CREATE flags at call time and returns only two booleans", () => {
    const hidden = giniSkuCreateWriteGateStatus({
      GINI_SKU_CREATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_SKU_CREATE: "TRUE",
      GINI_CLIENT_SECRET: SENTINEL,
      MONGODB_URI: SENTINEL,
    });
    assertBooleanStatus(hidden);
    assert.equal(hidden.createWritesEnabled, false);
    assert.equal(hidden.foreignWriteGatesEnabled, false);
    const encoded = JSON.stringify(hidden);
    assert.equal(encoded.includes(SENTINEL), false);
    assert.equal(encoded.includes("TRUE"), false);
    assert.equal(encoded.includes("GINI_"), false);

    const enabled = giniSkuCreateWriteGateStatus({
      GINI_SKU_CREATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_SKU_CREATE: "true",
    });
    assert.equal(enabled.createWritesEnabled, true);
    assert.equal(enabled.foreignWriteGatesEnabled, false);
    assert.equal(giniSkuCreateWriteGateStatus({ GINI_SKU_CREATE_WRITES_ENABLED: "true" }).createWritesEnabled, false);
    assert.equal(giniSkuCreateWriteGateStatus({ GINI_ALLOW_LIVE_SKU_CREATE: "true" }).createWritesEnabled, false);
  });

  it("reports a foreign write gate without naming it or treating the CREATE flags as foreign", () => {
    for (const name of FOREIGN_FLAGS) {
      const status = giniSkuCreateWriteGateStatus({
        [name]: "true",
        GINI_SKU_CREATE_WRITES_ENABLED: "true",
        GINI_ALLOW_LIVE_SKU_CREATE: "true",
      });
      assert.equal(status.foreignWriteGatesEnabled, true, name);
      assert.equal(status.createWritesEnabled, true, name);
      assert.equal(JSON.stringify(status).includes(name), false, name);
      assert.equal(giniSkuCreateWriteGateStatus({ [name]: "TRUE" }).foreignWriteGatesEnabled, false, name);
      assert.equal(giniSkuCreateWriteGateStatus({ [name]: "yes" }).foreignWriteGatesEnabled, false, name);
    }
    const createOnly = giniSkuCreateWriteGateStatus({
      GINI_SKU_CREATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_SKU_CREATE: "true",
    });
    assert.equal(createOnly.foreignWriteGatesEnabled, false);
  });

  it("reads process.env at call time and does not write it", () => {
    const saved = {};
    for (const name of CREATE_FLAGS) saved[name] = process.env[name];
    try {
      for (const name of CREATE_FLAGS) delete process.env[name];
      assert.equal(giniSkuCreateWriteGateStatus().createWritesEnabled, false);
      for (const name of CREATE_FLAGS) process.env[name] = "true";
      assert.equal(giniSkuCreateWriteGateStatus().createWritesEnabled, true);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    let writes = 0;
    const env = new Proxy(
      { GINI_SKU_CREATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SKU_CREATE: "true" },
      {
        set() {
          writes += 1;
          return false;
        },
      }
    );
    assert.equal(giniSkuCreateWriteGateStatus(env).createWritesEnabled, true);
    assert.equal(writes, 0);
  });

  it("accepts only a direct loopback socket and ignores proxy spoofing", () => {
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = () => {
      fetches += 1;
      throw new Error("partner call");
    };
    try {
      for (const remoteAddress of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
        const allowed = response();
        sendGiniSkuCreateWriteGateStatus(request(remoteAddress), allowed);
        assert.equal(allowed.statusCode, 200, remoteAddress);
        assertBooleanStatus(allowed.body);
      }
      const remote = response();
      sendGiniSkuCreateWriteGateStatus(request("203.0.113.8"), remote);
      assert.equal(remote.statusCode, 403);
      assert.equal(Object.hasOwn(remote.body, "createWritesEnabled"), false);

      const publicHost = response();
      sendGiniSkuCreateWriteGateStatus(request("127.0.0.1", { host: "api.brownstore.net" }), publicHost);
      assert.equal(publicHost.statusCode, 403);

      for (const name of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
        const proxied = response();
        sendGiniSkuCreateWriteGateStatus(
          request("127.0.0.1", { host: "127.0.0.1:5000", [name]: "127.0.0.1" }),
          proxied
        );
        assert.equal(proxied.statusCode, 403, name);
        assert.equal(Object.hasOwn(proxied.body, "foreignWriteGatesEnabled"), false);
      }

      const spoofedIp = response();
      sendGiniSkuCreateWriteGateStatus(
        { socket: { remoteAddress: "203.0.113.8" }, headers: { host: "127.0.0.1" }, ip: "127.0.0.1" },
        spoofedIp
      );
      assert.equal(spoofedIp.statusCode, 403);
      assert.equal(fetches, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("has no database, preview, send, sync, or partner call", () => {
    const route = fs.readFileSync(new URL("./routes/giniWriteGateStatus.js", import.meta.url), "utf8");
    const gates = fs.readFileSync(new URL("./utils/giniSkuCreateGates.js", import.meta.url), "utf8");
    assert.equal(isRegularAdminPlatformBlocked("GET", "/platforms/gini/sku-create/writes-gate"), true);
    assert.equal(route.includes('"/platforms/gini/sku-create/writes-gate"'), true);
    assert.equal(route.includes("isLoopbackAddress(req.socket?.remoteAddress)"), true);
    assert.equal(route.includes("req.ip"), false);
    for (const source of [route, gates]) {
      assert.equal(source.includes("mongoose"), false);
      assert.equal(source.includes("performGini"), false);
      assert.equal(source.includes("previewGiniSkuCreate("), false);
      assert.equal(source.includes("sendGiniSkuCreate("), false);
      assert.equal(source.includes("fetch("), false);
      assert.equal(source.includes("dotenv"), false);
      assert.equal(source.includes("startGini"), false);
      assert.equal(source.includes("launchGini"), false);
    }
  });
});

describe("Gini CREATE startup gate log", () => {
  const SECRET_SENTINEL = "sku-create-startup-sentinel";

  function parsedLine(env) {
    const line = formatGiniSkuCreateWriteGateStartupLine(env);
    assert.match(line, /^GINI_SKU_CREATE_GATES_STARTUP \{.*\}$/);
    const body = JSON.parse(line.slice(GINI_SKU_CREATE_GATES_STARTUP.length).trim());
    assert.deepEqual(Object.keys(body), STATUS_KEYS);
    for (const value of Object.values(body)) assert.equal(typeof value, "boolean");
    assert.deepEqual(body, giniSkuCreateWriteGateStatus(env));
    assert.equal(line.includes(SECRET_SENTINEL), false);
    assert.equal(line.includes("JWT_SECRET"), false);
    assert.equal(line.includes("MONGODB_URI"), false);
    assert.equal(line.includes("GINI_CLIENT_SECRET"), false);
    return { line, body };
  }

  it("prints exactly the two booleans from the existing status function", () => {
    const { body } = parsedLine({
      GINI_SKU_CREATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_SKU_CREATE: "true",
      JWT_SECRET: SECRET_SENTINEL,
      MONGODB_URI: SECRET_SENTINEL,
      GINI_CLIENT_SECRET: SECRET_SENTINEL,
    });
    assert.equal(body.createWritesEnabled, true);
    assert.equal(body.foreignWriteGatesEnabled, false);
  });

  it("requires both CREATE flags to equal the exact string true", () => {
    const secrets = { JWT_SECRET: SECRET_SENTINEL, MONGODB_URI: SECRET_SENTINEL, GINI_CLIENT_SECRET: SECRET_SENTINEL };
    assert.equal(parsedLine({ ...secrets, GINI_SKU_CREATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SKU_CREATE: "TRUE" }).body.createWritesEnabled, false);
    assert.equal(parsedLine({ ...secrets, GINI_SKU_CREATE_WRITES_ENABLED: "TRUE", GINI_ALLOW_LIVE_SKU_CREATE: "true" }).body.createWritesEnabled, false);
    assert.equal(parsedLine({ ...secrets, GINI_SKU_CREATE_WRITES_ENABLED: "true" }).body.createWritesEnabled, false);
    assert.equal(parsedLine({ ...secrets, GINI_ALLOW_LIVE_SKU_CREATE: "true" }).body.createWritesEnabled, false);
    assert.equal(parsedLine({ ...secrets, GINI_SKU_CREATE_WRITES_ENABLED: "yes", GINI_ALLOW_LIVE_SKU_CREATE: "1" }).body.createWritesEnabled, false);
    const enabled = parsedLine({ ...secrets, GINI_SKU_CREATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SKU_CREATE: "true" });
    assert.equal(enabled.body.createWritesEnabled, true);
    assert.equal(enabled.line.includes("TRUE"), false);
    assert.equal(enabled.line.includes("yes"), false);
  });

  it("detects each foreign write gate without printing its name or value", () => {
    for (const name of FOREIGN_FLAGS) {
      const { line, body } = parsedLine({
        [name]: "true",
        GINI_SKU_CREATE_WRITES_ENABLED: "true",
        GINI_ALLOW_LIVE_SKU_CREATE: "true",
        JWT_SECRET: SECRET_SENTINEL,
        MONGODB_URI: SECRET_SENTINEL,
        GINI_CLIENT_SECRET: SECRET_SENTINEL,
      });
      assert.equal(body.foreignWriteGatesEnabled, true, name);
      assert.equal(body.createWritesEnabled, true, name);
      assert.equal(line.includes(name), false, name);
      assert.equal(parsedLine({ [name]: "TRUE", JWT_SECRET: SECRET_SENTINEL }).body.foreignWriteGatesEnabled, false, name);
      assert.equal(parsedLine({ [name]: "yes", MONGODB_URI: SECRET_SENTINEL }).body.foreignWriteGatesEnabled, false, name);
    }
    assert.equal(parsedLine({
      GINI_SKU_CREATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_SKU_CREATE: "true",
    }).body.foreignWriteGatesEnabled, false);
  });

  it("leaves the three-boolean startup line unchanged and logs the CREATE line once after it", () => {
    const existing = formatGiniWriteGateStartupLine({
      GINI_UPDATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_UPDATE_WRITES: "TRUE",
      GINI_BULK_WRITES_ENABLED: "true",
      MONGODB_URI: SECRET_SENTINEL,
      JWT_SECRET: SECRET_SENTINEL,
      GINI_CLIENT_SECRET: SECRET_SENTINEL,
    });
    assert.match(existing, /^GINI_WRITE_GATES_STARTUP \{.*\}$/);
    const existingBody = JSON.parse(existing.slice(GINI_WRITE_GATES_STARTUP.length).trim());
    assert.deepEqual(Object.keys(existingBody), ["updateWritesEnabled", "allowLiveUpdateWrites", "otherWriteGateEnabled"]);
    assert.equal(existingBody.updateWritesEnabled, true);
    assert.equal(existingBody.allowLiveUpdateWrites, false);
    assert.equal(existingBody.otherWriteGateEnabled, true);
    assert.equal(existing.includes(SECRET_SENTINEL), false);

    const index = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");
    const gates = fs.readFileSync(new URL("./utils/giniSkuCreateGates.js", import.meta.url), "utf8");
    const dotenvAt = index.indexOf('import "dotenv/config"');
    const writeCall = "console.log(formatGiniWriteGateStartupLine());";
    const createCall = "console.log(formatGiniSkuCreateWriteGateStartupLine());";
    const logAt = index.indexOf(writeCall);
    const createLogAt = index.indexOf(createCall);
    const startupAt = index.indexOf("await runStartup(");
    assert.equal(dotenvAt >= 0 && logAt > dotenvAt && createLogAt > logAt && startupAt > createLogAt, true);
    assert.equal(index.slice(logAt + writeCall.length, createLogAt).trim(), "");
    assert.equal(index.split(writeCall).length - 1, 1);
    assert.equal(index.split(createCall).length - 1, 1);
    assert.equal(index.includes("console.log(process.env"), false);
    const formatter = gates.slice(gates.indexOf("export function formatGiniSkuCreateWriteGateStartupLine"));
    assert.equal(formatter.includes("giniSkuCreateWriteGateStatus(env)"), true);
    assert.equal(formatter.includes('=== "true"'), false);
  });
});

describe("Gini CREATE write-gate authorization", () => {
  let memory;
  let server;
  let primaryToken;
  let regularToken;
  const savedEnv = {};

  before(async () => {
    for (const name of [...CREATE_FLAGS, "GINI_BULK_WRITES_ENABLED", "MONGODB_URI"]) savedEnv[name] = process.env[name];
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore"));
    const primary = await User.create({
      email: "primary-create-gate@example.com",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    const regular = await User.create({
      email: "regular-create-gate@example.com",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    primaryToken = tokenFor(primary);
    regularToken = tokenFor(regular);
    server = await listen(statusApp());
  });

  after(async () => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  function call(headers = {}) {
    const { port } = server.address();
    process.env.GINI_SKU_CREATE_WRITES_ENABLED = "true";
    process.env.GINI_ALLOW_LIVE_SKU_CREATE = "true";
    delete process.env.GINI_BULK_WRITES_ENABLED;
    process.env.MONGODB_URI = SENTINEL;
    const requestHeaders = { host: "127.0.0.1:5000", ...headers };
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/admin/platforms/gini/sku-create/writes-gate?unused=1",
          headers: requestHeaders,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => {
            resolve({ status: res.statusCode, text, json: JSON.parse(text) });
          });
        }
      );
      req.on("error", reject);
      req.end();
    });
  }

  it("returns the two booleans to a primary admin on direct loopback", async () => {
    const primary = await call({ Authorization: `Bearer ${primaryToken}` });
    assert.equal(primary.status, 200);
    assertBooleanStatus(primary.json);
    assert.equal(primary.json.createWritesEnabled, true);
    assert.equal(primary.json.foreignWriteGatesEnabled, false);
    assert.equal(primary.text.includes(SENTINEL), false);
    assert.equal(primary.text.includes(primaryToken), false);
    assert.equal(primary.text.includes("unused"), false);
    assert.equal(primary.text.includes("GINI_"), false);
  });

  it("rejects a public Host header and any forwarding header", async () => {
    const publicHost = await call({
      Authorization: `Bearer ${primaryToken}`,
      host: "api.brownstore.net",
    });
    assert.equal(publicHost.status, 403);
    assert.equal(Object.hasOwn(publicHost.json, "createWritesEnabled"), false);
    for (const name of ["X-Forwarded-For", "X-Real-IP", "Forwarded"]) {
      const result = await call({
        Authorization: `Bearer ${primaryToken}`,
        [name]: "127.0.0.1",
      });
      assert.equal(result.status, 403, name);
      assert.equal(Object.hasOwn(result.json, "foreignWriteGatesEnabled"), false);
    }
  });

  it("rejects a missing session and a non-primary admin", async () => {
    const anonymous = await call();
    assert.equal(anonymous.status, 401);
    const missing = await call({ Authorization: "Bearer not-a-token" });
    assert.equal(missing.status, 401);
    const regular = await call({ Authorization: `Bearer ${regularToken}` });
    assert.equal(regular.status, 403);
    assert.equal(Object.hasOwn(regular.json, "createWritesEnabled"), false);
  });
});
