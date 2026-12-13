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
import { giniWriteGateRouter, sendGiniWriteGateStatus } from "./routes/giniWriteGateStatus.js";
import {
  GINI_WRITE_GATES_STARTUP,
  OTHER_WRITE_GATES,
  formatGiniWriteGateStartupLine,
  giniWriteGateStatus,
  isLoopbackAddress,
} from "./utils/giniWriteGateStatus.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-write-gate-status-test-secret";

const STATUS_KEYS = ["updateWritesEnabled", "allowLiveUpdateWrites", "otherWriteGateEnabled"];
const SECRET = "mongodb://gate-status-secret.example/brownstore";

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

describe("Gini write-gate status", () => {
  it("reads exact true flags at call time and hides every other value", () => {
    const env = {
      GINI_UPDATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_UPDATE_WRITES: "TRUE",
      MONGODB_URI: SECRET,
      GINI_CLIENT_SECRET: "secret-value",
    };
    const status = giniWriteGateStatus(env);
    assertBooleanStatus(status);
    assert.equal(status.updateWritesEnabled, true);
    assert.equal(status.allowLiveUpdateWrites, false);
    assert.equal(status.otherWriteGateEnabled, false);
    const encoded = JSON.stringify(status);
    assert.equal(encoded.includes(SECRET), false);
    assert.equal(encoded.includes("secret-value"), false);
    assert.equal(encoded.includes("TRUE"), false);
  });

  it("reports one other Gini or Elryan gate without naming it", () => {
    for (const name of OTHER_WRITE_GATES) {
      const status = giniWriteGateStatus({ [name]: "true", GINI_UPDATE_WRITES_ENABLED: "true" });
      assert.equal(status.otherWriteGateEnabled, true, name);
      assert.equal(JSON.stringify(status).includes(name), false, name);
    }
    assert.equal(giniWriteGateStatus({ GINI_BULK_WRITES_ENABLED: "1" }).otherWriteGateEnabled, false);
    assert.equal(giniWriteGateStatus({ ELRYAN_PRODUCT_WRITES_ENABLED: "yes" }).otherWriteGateEnabled, false);
  });

  it("does not capture flags before the request and does not write the environment", () => {
    const previous = process.env.GINI_UPDATE_WRITES_ENABLED;
    delete process.env.GINI_UPDATE_WRITES_ENABLED;
    assert.equal(giniWriteGateStatus().updateWritesEnabled, false);
    process.env.GINI_UPDATE_WRITES_ENABLED = "true";
    assert.equal(giniWriteGateStatus().updateWritesEnabled, true);
    if (previous === undefined) delete process.env.GINI_UPDATE_WRITES_ENABLED;
    else process.env.GINI_UPDATE_WRITES_ENABLED = previous;

    let writes = 0;
    const env = new Proxy(
      { GINI_ALLOW_LIVE_UPDATE_WRITES: "true" },
      {
        set() {
          writes += 1;
          return false;
        },
      }
    );
    assert.equal(giniWriteGateStatus(env).allowLiveUpdateWrites, true);
    assert.equal(writes, 0);
  });

  it("rejects a non-loopback socket before reading a response body of flags", () => {
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
    assert.equal(isLoopbackAddress("203.0.113.8"), false);
    assert.equal(isLoopbackAddress(""), false);
    const denied = response();
    sendGiniWriteGateStatus(request("203.0.113.8"), denied);
    assert.equal(denied.statusCode, 403);
    assert.equal(Object.hasOwn(denied.body, "updateWritesEnabled"), false);
    const allowed = response();
    const originalFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = () => {
      fetches += 1;
      throw new Error("partner call");
    };
    try {
      const returned = sendGiniWriteGateStatus(request("127.0.0.1"), allowed);
      assert.equal(returned, undefined);
      assert.equal(fetches, 0);
      assertBooleanStatus(allowed.body);
      for (const host of ["127.0.0.1", "localhost", "127.0.0.1:5000", "localhost:5000"]) {
        const direct = response();
        sendGiniWriteGateStatus(request("::ffff:127.0.0.1", { host }), direct);
        assert.equal(direct.statusCode, 200, host);
      }
      const publicHost = response();
      sendGiniWriteGateStatus(request("127.0.0.1", { host: "api.brownstore.net" }), publicHost);
      assert.equal(publicHost.statusCode, 403);
      for (const name of ["x-forwarded-for", "x-real-ip", "forwarded"]) {
        const proxied = response();
        sendGiniWriteGateStatus(request("127.0.0.1", { host: "127.0.0.1:5000", [name]: "203.0.113.8" }), proxied);
        assert.equal(proxied.statusCode, 403, name);
      }
      const spoofedIp = response();
      sendGiniWriteGateStatus(
        { socket: { remoteAddress: "203.0.113.8" }, headers: { host: "127.0.0.1" }, ip: "127.0.0.1" },
        spoofedIp
      );
      assert.equal(spoofedIp.statusCode, 403);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("has no sync, database, partner, or inspector code", () => {
    const route = fs.readFileSync(new URL("./routes/giniWriteGateStatus.js", import.meta.url), "utf8");
    const helper = fs.readFileSync(new URL("./utils/giniWriteGateStatus.js", import.meta.url), "utf8");
    const admin = fs.readFileSync(new URL("./routes/admin.js", import.meta.url), "utf8");
    for (const source of [route, helper]) {
      assert.equal(source.includes("mongoose"), false);
      assert.equal(source.includes("performGini"), false);
      assert.equal(source.includes("fetch("), false);
      assert.equal(source.includes("inspector"), false);
      assert.equal(source.includes("dotenv"), false);
      assert.equal(source.includes("startGini"), false);
      assert.equal(source.includes("launchGini"), false);
      assert.equal(source.includes("pilotLock"), false);
      assert.equal(source.includes("req.ip"), false);
    }
    const mounted = admin.indexOf("export const adminRouter");
    const requireAt = admin.indexOf("adminRouter.use(requireAdmin)", mounted);
    const blockAt = admin.indexOf("isRegularAdminPlatformBlocked", requireAt);
    const gateAt = admin.indexOf("adminRouter.use(giniWriteGateRouter)", blockAt);
    assert.equal(requireAt > mounted && blockAt > requireAt && gateAt > blockAt, true);
  });
});

describe("Gini write-gate startup log", () => {
  it("prints only the three booleans after the startup marker", () => {
    const sentinel = "gate-startup-sentinel";
    const line = formatGiniWriteGateStartupLine({
      GINI_UPDATE_WRITES_ENABLED: "true",
      GINI_ALLOW_LIVE_UPDATE_WRITES: "TRUE",
      GINI_BULK_WRITES_ENABLED: "true",
      MONGODB_URI: sentinel,
      JWT_SECRET: sentinel,
      GINI_CLIENT_SECRET: sentinel,
    });
    assert.match(line, /^GINI_WRITE_GATES_STARTUP \{.*\}$/);
    const body = JSON.parse(line.slice(GINI_WRITE_GATES_STARTUP.length).trim());
    assert.deepEqual(Object.keys(body), STATUS_KEYS);
    assert.equal(body.updateWritesEnabled, true);
    assert.equal(body.allowLiveUpdateWrites, false);
    assert.equal(body.otherWriteGateEnabled, true);
    for (const value of Object.values(body)) assert.equal(typeof value, "boolean");
    assert.equal(line.includes(sentinel), false);
    assert.equal(line.includes("TRUE"), false);
    assert.equal(line.includes("MONGODB_URI"), false);
    assert.equal(line.includes("JWT_SECRET"), false);
  });

  it("is logged from the running process after configuration loads and before startup work", () => {
    const index = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");
    const dotenvAt = index.indexOf('import "dotenv/config"');
    const logAt = index.indexOf("console.log(formatGiniWriteGateStartupLine());");
    const createLogAt = index.indexOf("console.log(formatGiniSkuCreateWriteGateStartupLine());");
    const startupAt = index.indexOf("await runStartup(");
    assert.equal(dotenvAt >= 0 && logAt > dotenvAt && createLogAt > logAt && startupAt > createLogAt, true);
    assert.equal(index.split("console.log(formatGiniWriteGateStartupLine());").length - 1, 1);
    assert.equal(index.split("console.log(formatGiniSkuCreateWriteGateStartupLine());").length - 1, 1);
    assert.equal(index.includes("console.log(process.env"), false);
    const route = fs.readFileSync(new URL("./routes/giniWriteGateStatus.js", import.meta.url), "utf8");
    assert.equal(route.includes("isLoopbackAddress(req.socket?.remoteAddress)"), true);
    assert.equal(route.includes("localDiagnosticHost"), true);
    assert.equal(route.includes("hasForwardedHeader"), true);
  });
});

describe("Gini write-gate authorization", () => {
  let memory;
  let server;
  let primaryToken;
  let regularToken;
  const savedEnv = {};

  before(async () => {
    for (const name of ["GINI_UPDATE_WRITES_ENABLED", "GINI_ALLOW_LIVE_UPDATE_WRITES", "MONGODB_URI"]) {
      savedEnv[name] = process.env[name];
    }
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore"));
    const primary = await User.create({
      email: "primary-gate@example.com",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    const regular = await User.create({
      email: "regular-gate@example.com",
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
    process.env.GINI_UPDATE_WRITES_ENABLED = "true";
    process.env.GINI_ALLOW_LIVE_UPDATE_WRITES = "true";
    process.env.MONGODB_URI = SECRET;
    const requestHeaders = { host: "127.0.0.1:5000", ...headers };
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/api/admin/platforms/gini/writes-gate?unused=1",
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

  it("returns the three booleans to a primary admin on direct loopback", async () => {
    const primary = await call({ Authorization: `Bearer ${primaryToken}` });
    assert.equal(primary.status, 200);
    assertBooleanStatus(primary.json);
    assert.equal(primary.json.updateWritesEnabled, true);
    assert.equal(primary.json.allowLiveUpdateWrites, true);
    assert.equal(primary.json.otherWriteGateEnabled, false);
    assert.equal(primary.text.includes(SECRET), false);
    assert.equal(primary.text.includes(primaryToken), false);
    assert.equal(primary.text.includes("unused"), false);
  });

  it("rejects a public Host header", async () => {
    const result = await call({
      Authorization: `Bearer ${primaryToken}`,
      host: "api.brownstore.net",
    });
    assert.equal(result.status, 403);
    assert.equal(Object.hasOwn(result.json, "updateWritesEnabled"), false);
  });

  it("rejects any forwarding header", async () => {
    for (const name of ["X-Forwarded-For", "X-Real-IP", "Forwarded"]) {
      const result = await call({
        Authorization: `Bearer ${primaryToken}`,
        [name]: "203.0.113.8",
      });
      assert.equal(result.status, 403, name);
      assert.equal(Object.hasOwn(result.json, "updateWritesEnabled"), false);
    }
  });

  it("rejects a missing session", async () => {
    const anonymous = await call();
    assert.equal(anonymous.status, 401);
    const missing = await call({ Authorization: "Bearer not-a-token" });
    assert.equal(missing.status, 401);
  });

  it("rejects a non-primary admin", async () => {
    const regular = await call({ Authorization: `Bearer ${regularToken}` });
    assert.equal(regular.status, 403);
  });
});
