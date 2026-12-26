import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { User } from "./models/User.js";
import { Partner } from "./models/Partner.js";
import { GiniConnection } from "./models/GiniConnection.js";
import { GiniFullSyncConfig } from "./models/GiniFullSyncConfig.js";
import { GiniFullSyncJob } from "./models/GiniFullSyncJob.js";
import { HARD_MAX_BATCH_LIMIT } from "./utils/giniBatchLimits.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase13d3-secret";

let memory;
let server;
let token;

function app() {
  const instance = express();
  instance.use(express.json({ limit: "1mb" }));
  instance.use("/api/admin", adminRouter);
  return instance;
}

function listen(instance) {
  return new Promise((resolve) => {
    const running = instance.listen(0, "127.0.0.1", () => resolve(running));
  });
}

async function call(method, urlPath, { body, auth = true } = {}) {
  const { port } = server.address();
  const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers: {
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => ({}));
  return { status: response.status, json };
}

async function insertLegacyConfig(overrides = {}) {
  await GiniFullSyncConfig.collection.insertOne({
    merchantId: "6249",
    maxParentProducts: 5,
    concurrency: 1,
    lastLimitChangeAt: null,
    lastLimitChangedBy: "",
    lastLimitChangeReason: "",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  });
}

async function readConfig() {
  return GiniFullSyncConfig.collection.findOne({ merchantId: "6249" });
}

before(async () => {
  memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri("brownstore"));
  server = await listen(app());
  const user = await User.create({
    email: "admin@brownstore.test",
    passwordHash: "unused",
    role: "admin",
    isPrimary: true,
  });
  token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
});

after(async () => {
  await mongoose.disconnect();
  if (memory) await memory.stop();
  if (server) await new Promise((resolve) => server.close(resolve));
});

beforeEach(async () => {
  await Promise.all([
    Partner.deleteMany({}),
    GiniConnection.deleteMany({}),
    GiniFullSyncConfig.deleteMany({}),
    GiniFullSyncJob.deleteMany({}),
  ]);
  await Partner.create({ slug: "gini", name: "Gini", isActive: true });
  await GiniConnection.create({
    singletonKey: "default",
    merchantId: "6249",
    merchantName: "Brown Store",
    lastStatus: "connected",
    lastAuthOk: true,
  });
});

describe("Phase 13D.3 batch configuration compatibility", () => {
  it("reads a legacy config without writing a revision or changing batch settings", async () => {
    await insertLegacyConfig();
    const preflight = await call("GET", "/api/admin/platforms/gini/full-sync/preflight");
    assert.equal(preflight.status, 200);
    assert.equal(preflight.json.batchLimit, 5);
    assert.equal(preflight.json.concurrency, 1);
    assert.equal(preflight.json.revision, 1);
    const stored = await readConfig();
    assert.equal(Object.prototype.hasOwnProperty.call(stored, "revision"), false);
    assert.equal(stored.maxParentProducts, 5);
    assert.equal(stored.concurrency, 1);
  });

  it("allows an authorized 5-to-10 change on a legacy document missing revision", async () => {
    await insertLegacyConfig();
    const unauth = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      auth: false,
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "legacy increase", revision: 1 },
    });
    assert.equal(unauth.status, 401);
    const unconfirmed = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { maxParentProducts: 10, acknowledgeIncrease: true, reason: "legacy increase", revision: 1 },
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.json.code, "confirmation_required");
    const missingAck = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, reason: "legacy increase", revision: 1 },
    });
    assert.equal(missingAck.status, 400);
    assert.equal(missingAck.json.code, "limit_increase_required");
    const missingReason = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, revision: 1 },
    });
    assert.equal(missingReason.status, 400);
    const unchanged = await readConfig();
    assert.equal(Object.prototype.hasOwnProperty.call(unchanged, "revision"), false);
    assert.equal(unchanged.maxParentProducts, 5);

    const increased = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "controlled batch 10", revision: 1 },
    });
    assert.equal(increased.status, 200);
    assert.equal(increased.json.batchLimit, 10);
    assert.equal(increased.json.concurrency, 1);
    const stored = await readConfig();
    assert.equal(stored.maxParentProducts, 10);
    assert.equal(stored.concurrency, 1);
    assert.equal(stored.revision, 2);
  });

  it("rejects a concurrent save against a legacy missing revision", async () => {
    await insertLegacyConfig();
    const first = call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "first save", revision: 1 },
    });
    const second = call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "second save", revision: 1 },
    });
    const results = await Promise.all([first, second]);
    const statuses = results.map((row) => row.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(results.some((row) => row.json.code === "config_conflict"), true);
    const stored = await readConfig();
    assert.equal(stored.maxParentProducts, 10);
    assert.equal(stored.concurrency, 1);
    assert.equal(stored.revision, 2);

    const stale = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 5, reason: "stale revision", revision: 1 },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, "config_conflict");
    const afterStale = await readConfig();
    assert.equal(afterStale.maxParentProducts, 10);
    assert.equal(afterStale.revision, 2);
  });

  it("blocks batch-limit changes while a Gini sync job is active", async () => {
    await insertLegacyConfig();
    await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: "preview-active",
      status: "awaiting_confirmation",
    });
    const blocked = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "during job", revision: 1 },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "sync_running");
    const stored = await readConfig();
    assert.equal(Object.prototype.hasOwnProperty.call(stored, "revision"), false);
    assert.equal(stored.maxParentProducts, 5);
    assert.equal(stored.concurrency, 1);
  });

  it("rejects batch sizes above the hard cap and unsupported sizes", async () => {
    await insertLegacyConfig();
    const tooHigh = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 11, acknowledgeIncrease: true, reason: "too high", revision: 1 },
    });
    assert.equal(tooHigh.status, 400);
    assert.equal(tooHigh.json.code, "batch_limit_too_high");
    const unsupported = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 7, acknowledgeIncrease: true, reason: "unsupported", revision: 1 },
    });
    assert.equal(unsupported.status, 400);
    assert.equal(unsupported.json.code, "invalid_batch_limit");
    assert.equal(HARD_MAX_BATCH_LIMIT, 10);
    const stored = await readConfig();
    assert.equal(Object.prototype.hasOwnProperty.call(stored, "revision"), false);
    assert.equal(stored.maxParentProducts, 5);
    assert.equal(stored.concurrency, 1);
  });
});
