import assert from "node:assert/strict";
import fs from "node:fs";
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
import {
  batchSettingsUnchanged,
  displayedBatchLimit,
  displayedBatchRevision,
} from "../../client/src/lib/giniFullSyncDisplay.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-phase13d5b-secret";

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

describe("Phase 13D.5B batch configuration safety", () => {
  it("shows the saved batch limit 10 in the selector and keeps it after reload", async () => {
    await GiniFullSyncConfig.create({
      merchantId: "6249",
      maxParentProducts: 10,
      concurrency: 1,
      revision: 3,
    });
    const first = await call("GET", "/api/admin/platforms/gini/full-sync/preflight");
    assert.equal(first.status, 200);
    assert.equal(first.json.batchLimit, 10);
    assert.equal(first.json.revision, 3);
    assert.equal(displayedBatchLimit(first.json), 10);
    assert.equal(displayedBatchRevision(first.json), 3);
    assert.equal(batchSettingsUnchanged(10, first.json), true);

    const reloaded = await call("GET", "/api/admin/platforms/gini/full-sync/preflight");
    assert.equal(displayedBatchLimit(reloaded.json), 10);
    assert.equal(displayedBatchRevision(reloaded.json), 3);
    assert.equal(batchSettingsUnchanged(displayedBatchLimit(reloaded.json), reloaded.json), true);

    const fullSync = fs.readFileSync(
      new URL("../../client/src/components/admin/platform/GiniFullSync.jsx", import.meta.url),
      "utf8"
    );
    assert.match(fullSync, /useState\(null\)/);
    assert.match(fullSync, /setBatchSize\(displayedBatchLimit\(ready\)\)/);
    assert.match(fullSync, /revision: savedBatchRevision/);
    assert.match(fullSync, /batchUnchanged/);
    assert.doesNotMatch(fullSync, /useState\(5\)/);
    assert.doesNotMatch(fullSync, /batchLimit \|\| 5/);
  });

  it("updates English, Kurdish, and Arabic batch-limit copy", () => {
    const i18n = fs.readFileSync(new URL("../../client/src/i18n.js", import.meta.url), "utf8");
    const changed = fs.readFileSync(
      new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url),
      "utf8"
    );
    assert.match(i18n, /Allowed batch sizes are 5 and 10/);
    assert.match(i18n, /قەبارە ڕێگەپێدراوەکانی کۆمەڵە ٥ و ١٠ن/);
    assert.match(i18n, /أحجام الدفعات المسموحة هي 5 و 10/);
    assert.match(i18n, /giniBatchConfigConflict/);
    assert.doesNotMatch(i18n, /live safety limit remains 5/);
    assert.doesNotMatch(i18n, /Production remains at 5/);
    assert.doesNotMatch(i18n, /سنووری سەلامەتی ئێستا ٥/);
    assert.doesNotMatch(i18n, /سنووری بەرهەمهێنان ئێستا ٥/);
    assert.doesNotMatch(i18n, /يبقى حد الأمان الحالي 5/);
    assert.doesNotMatch(i18n, /حد الإنتاج يبقى 5/);
    assert.match(changed, /status\?\.batchLimit \?\? "—"/);
  });

  it("does not write when identical settings are saved", async () => {
    const previousChangeAt = new Date("2026-12-26T20:33:43.798Z");
    await GiniFullSyncConfig.collection.insertOne({
      merchantId: "6249",
      maxParentProducts: 10,
      concurrency: 1,
      revision: 3,
      lastLimitChangeAt: previousChangeAt,
      lastLimitChangedBy: "admin@brownstore.test",
      lastLimitChangeReason: "Phase 13D controlled batch 10 verification",
      createdAt: new Date("2026-12-25T10:23:34.125Z"),
      updatedAt: previousChangeAt,
    });
    const before = await readConfig();
    const saved = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: {
        confirm: true,
        maxParentProducts: 10,
        acknowledgeIncrease: true,
        reason: "repeat identical save",
        revision: 3,
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.batchLimit, 10);
    assert.equal(saved.json.revision, 3);
    const after = await readConfig();
    assert.equal(after.revision, 3);
    assert.equal(after.maxParentProducts, 10);
    assert.equal(after.concurrency, 1);
    assert.equal(String(after.updatedAt), String(before.updatedAt));
    assert.equal(String(after.lastLimitChangeAt), String(before.lastLimitChangeAt));
    assert.equal(after.lastLimitChangeReason, "Phase 13D controlled batch 10 verification");
    assert.equal(after.lastLimitChangedBy, "admin@brownstore.test");
  });

  it("rejects missing and stale revisions before treating a save as a no-op", async () => {
    await GiniFullSyncConfig.create({
      merchantId: "6249",
      maxParentProducts: 10,
      concurrency: 1,
      revision: 3,
      lastLimitChangeReason: "keep-reason",
    });
    const missing = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, reason: "missing revision" },
    });
    assert.equal(missing.status, 409);
    assert.equal(missing.json.code, "revision_required");
    const stale = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, reason: "stale identical", revision: 2 },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, "config_conflict");
    const stored = await readConfig();
    assert.equal(stored.revision, 3);
    assert.equal(stored.maxParentProducts, 10);
    assert.equal(stored.lastLimitChangeReason, "keep-reason");
  });

  it("allows only one concurrent configuration change", async () => {
    await GiniFullSyncConfig.create({
      merchantId: "6249",
      maxParentProducts: 5,
      concurrency: 1,
      revision: 1,
    });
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
    assert.equal(stored.revision, 2);
  });

  it("keeps legacy missing-revision compatibility and identical no-op writes nothing", async () => {
    await insertLegacyConfig();
    const preflight = await call("GET", "/api/admin/platforms/gini/full-sync/preflight");
    assert.equal(preflight.json.revision, 1);
    assert.equal(preflight.json.batchLimit, 5);
    const identical = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 5, reason: "legacy identical", revision: 1 },
    });
    assert.equal(identical.status, 200);
    const unchanged = await readConfig();
    assert.equal(Object.prototype.hasOwnProperty.call(unchanged, "revision"), false);
    assert.equal(unchanged.maxParentProducts, 5);

    const increased = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, acknowledgeIncrease: true, reason: "legacy increase", revision: 1 },
    });
    assert.equal(increased.status, 200);
    assert.equal(increased.json.revision, 2);
    const stored = await readConfig();
    assert.equal(stored.revision, 2);
    assert.equal(stored.maxParentProducts, 10);
  });

  it("keeps active-job protection and the hard maximum", async () => {
    await GiniFullSyncConfig.create({
      merchantId: "6249",
      maxParentProducts: 10,
      concurrency: 1,
      revision: 3,
    });
    await GiniFullSyncJob.create({
      merchantId: "6249",
      previewJobId: "preview-active",
      status: "awaiting_confirmation",
    });
    const blocked = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 10, reason: "during job", revision: 3 },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "sync_running");
    await GiniFullSyncJob.deleteMany({});
    const tooHigh = await call("POST", "/api/admin/platforms/gini/full-sync/batch-limit", {
      body: { confirm: true, maxParentProducts: 11, acknowledgeIncrease: true, reason: "too high", revision: 3 },
    });
    assert.equal(tooHigh.status, 400);
    assert.equal(tooHigh.json.code, "batch_limit_too_high");
    assert.equal(HARD_MAX_BATCH_LIMIT, 10);
    const stored = await readConfig();
    assert.equal(stored.maxParentProducts, 10);
    assert.equal(stored.revision, 3);
    assert.equal(stored.concurrency, 1);
  });
});
