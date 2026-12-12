import assert from "node:assert/strict";
import fs from "node:fs";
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
import { OTHER_WRITE_GATES, giniWriteGateStatus, isLoopbackAddress } from "./utils/giniWriteGateStatus.js";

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

function request(remoteAddress) {
  return { socket: { remoteAddress } };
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
    }
    const mounted = admin.indexOf("export const adminRouter");
    const requireAt = admin.indexOf("adminRouter.use(requireAdmin)", mounted);
    const blockAt = admin.indexOf("isRegularAdminPlatformBlocked", requireAt);
    const gateAt = admin.indexOf("adminRouter.use(giniWriteGateRouter)", blockAt);
    assert.equal(requireAt > mounted && blockAt > requireAt && gateAt > blockAt, true);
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

  async function call(headers = {}) {
    const { port } = server.address();
    process.env.GINI_UPDATE_WRITES_ENABLED = "true";
    process.env.GINI_ALLOW_LIVE_UPDATE_WRITES = "true";
    process.env.MONGODB_URI = SECRET;
    const response = await fetch(`http://127.0.0.1:${port}/api/admin/platforms/gini/writes-gate?unused=1`, {
      headers,
    });
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) };
  }

  it("requires a primary admin on localhost and returns booleans only", async () => {
    const anonymous = await call();
    assert.equal(anonymous.status, 401);
    const missing = await call({ Authorization: "Bearer not-a-token" });
    assert.equal(missing.status, 401);
    const regular = await call({ Authorization: `Bearer ${regularToken}` });
    assert.equal(regular.status, 403);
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
});
