import assert from "node:assert/strict";
import crypto from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { User } from "./models/User.js";
import { Partner } from "./models/Partner.js";
import { GiniConnection } from "./models/GiniConnection.js";
import { MiswagConnection } from "./models/MiswagConnection.js";
import { ElryanConnection } from "./models/ElryanConnection.js";
import { seedPartners } from "./seedPartners.js";
import { decryptApiKey, encryptApiKey } from "./utils/partnerAuth.js";
import {
  GINI_PING_PATH,
  GINI_PROFILE_PATH,
  buildGiniSigningString,
  canonicalQuery,
  setGiniFetch,
  signGiniRequest,
} from "./services/giniClient.js";
import { getGiniConnectionPublic, saveGiniConnection } from "./services/giniConnection.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-connection-test-secret";

const CLIENT_ID = "gini-test-client-id-9f3c";
const CLIENT_SECRET = "gini-test-client-secret-not-for-browser-aa11";

let memory;
let server;
let token;
let lastRequest = null;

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
  return { status: response.status, json, raw: JSON.stringify(json) };
}

function mockResponse(status, body = {}, headers = {}) {
  const text = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const key = String(name || "").toLowerCase();
        if (key === "content-type") return headers["content-type"] || "application/json";
        return headers[key] || null;
      },
    },
    async text() {
      return text;
    },
  };
}

function pingOk() {
  return {
    data: {
      ok: true,
      merchant: { id: 1513, business_name: "Brown Store Gini" },
      signature: { version: 2 },
    },
  };
}

function profileOk() {
  return {
    data: {
      id: 1513,
      business_name: "Brown Store Gini",
    },
  };
}

describe("Gini platform registration and connection", { concurrency: 1 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-gini"));
    const user = await User.create({
      email: "gini-conn@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    setGiniFetch(null);
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  beforeEach(async () => {
    lastRequest = null;
    setGiniFetch(null);
    await Promise.all([
      GiniConnection.deleteMany({}),
      MiswagConnection.deleteMany({}),
      ElryanConnection.deleteMany({}),
      Partner.deleteMany({}),
    ]);
  });

  it("registers Gini idempotently without duplicating partner records", async () => {
    await seedPartners();
    await seedPartners();
    const gini = await Partner.find({ slug: "gini" }).lean();
    assert.equal(gini.length, 1);
    assert.equal(gini[0].name, "Gini");
    const listed = await call("GET", "/api/admin/platforms");
    assert.equal(listed.status, 200);
    assert.deepEqual(
      listed.json.platforms.map((item) => item.slug),
      ["miswag", "elryan", "gini"]
    );
  });

  it("encrypts credentials and never returns the client secret", async () => {
    const saved = await call("PUT", "/api/admin/platforms/gini/connection", {
      body: {
        baseUrl: "https://merchant.gini.iq",
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
      },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.status, "configured");
    assert.equal(saved.json.hasClientSecret, true);
    assert.equal(saved.raw.includes(CLIENT_SECRET), false);
    assert.equal(saved.raw.includes("clientSecret"), false);
    assert.equal(saved.json.clientIdMasked.includes("…"), true);

    const stored = await GiniConnection.findOne({ singletonKey: "default" }).select(
      "+clientIdEnc +clientSecretEnc"
    );
    assert.ok(stored.clientSecretEnc);
    assert.notEqual(stored.clientSecretEnc, CLIENT_SECRET);
    assert.equal(stored.clientSecretEnc.includes(CLIENT_SECRET), false);
    assert.equal(decryptApiKey(stored.clientSecretEnc), CLIENT_SECRET);
    assert.equal(decryptApiKey(stored.clientIdEnc), CLIENT_ID);

    const loaded = await call("GET", "/api/admin/platforms/gini/connection");
    assert.equal(loaded.status, 200);
    assert.equal(loaded.json.status, "configured");
    assert.equal(loaded.raw.includes(CLIENT_SECRET), false);
    assert.equal(loaded.json.signatureVersion, 2);
  });

  it("requires administrator authorization", async () => {
    const unauth = await call("GET", "/api/admin/platforms/gini/connection", { auth: false });
    assert.equal(unauth.status, 401);
    const save = await call("PUT", "/api/admin/platforms/gini/connection", {
      auth: false,
      body: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    });
    assert.equal(save.status, 401);

    const regular = await User.create({
      email: "gini-regular@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    const regularToken = jwt.sign({ sub: regular._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    const { port } = server.address();
    const blocked = await fetch(`http://127.0.0.1:${port}/api/admin/platforms/gini/connection`, {
      headers: { Authorization: `Bearer ${regularToken}` },
    });
    assert.equal(blocked.status, 403);
  });

  it("builds Signature Version 2 strings and canonical query signatures", () => {
    const timestamp = "1755690000";
    const ping = buildGiniSigningString({
      method: "GET",
      path: GINI_PING_PATH,
      query: "",
      body: "",
      timestamp,
    });
    assert.equal(ping, "GET/api/v2.0/third-party/ping?1755690000");

    const canonical = canonicalQuery("search=red+shirt&per_page=20");
    assert.equal(canonical, "per_page=20&search=red%20shirt");
    const spaced = canonicalQuery("q=a%20b");
    const plus = canonicalQuery("q=a+b");
    assert.equal(spaced, "q=a%20b");
    assert.equal(plus, "q=a%20b");

    const signed = signGiniRequest({
      method: "get",
      path: "/api/v2.0/third-party/products",
      query: "search=red shirt&per_page=20",
      body: "",
      timestamp,
      clientSecret: CLIENT_SECRET,
    });
    assert.equal(signed.signingString, "GET/api/v2.0/third-party/products?per_page=20&search=red%20shirt1755690000");
    const expected = crypto
      .createHmac("sha256", CLIENT_SECRET)
      .update(signed.signingString, "utf8")
      .digest("hex");
    assert.equal(signed.signature, expected);
    assert.equal(signed.signature, signed.signature.toLowerCase());
  });

  it("saves without marking connected, then tests with a signed ping", async () => {
    await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    const before = await getGiniConnectionPublic();
    assert.equal(before.status, "configured");

    setGiniFetch(async (url, options) => {
      lastRequest = { url: String(url), options };
      const path = new URL(url).pathname;
      if (path === GINI_PING_PATH) return mockResponse(200, pingOk());
      if (path === GINI_PROFILE_PATH) return mockResponse(200, profileOk());
      return mockResponse(404, { error: "not found" });
    });

    const tested = await call("POST", "/api/admin/platforms/gini/connection/test", { body: {} });
    assert.equal(tested.status, 200);
    assert.equal(tested.json.ok, true);
    assert.equal(tested.json.connection.status, "connected");
    assert.ok(tested.json.connection.lastTestedAt);
    assert.equal(tested.json.merchant.businessName, "Brown Store Gini");
    const reloaded = await call("GET", "/api/admin/platforms/gini/connection");
    assert.equal(reloaded.json.status, "connected");
    assert.ok(reloaded.json.lastTestedAt);
    assert.equal(reloaded.json.hasClientSecret, true);
    assert.equal(reloaded.json.clientIdMasked.includes("…"), true);
    assert.equal(reloaded.raw.includes(CLIENT_SECRET), false);
    assert.equal(tested.raw.includes(CLIENT_SECRET), false);
    assert.equal(lastRequest.options.headers["X-SIGNATURE-VERSION"], "2");
    assert.equal(lastRequest.options.headers["X-API-KEY"], CLIENT_ID);
    assert.ok(lastRequest.options.headers["X-SIGNATURE"]);
    assert.ok(lastRequest.options.headers["X-TIMESTAMP"]);
    assert.match(lastRequest.url, /^https:\/\/merchant\.gini\.iq\/api\/v2\.0\/third-party\//);
    assert.equal(lastRequest.options.redirect, "manual");
  });

  it("records connection failure from a mocked Gini auth error", async () => {
    await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    setGiniFetch(async () => mockResponse(401, { error: "Invalid API key" }));
    const tested = await call("POST", "/api/admin/platforms/gini/connection/test", { body: {} });
    assert.equal(tested.status, 200);
    assert.equal(tested.json.ok, false);
    assert.equal(tested.json.code, "invalid_client_id");
    assert.equal(tested.json.connection.status, "failed");
    assert.equal(tested.raw.includes(CLIENT_SECRET), false);
  });

  it("clears only Gini credentials", async () => {
    await saveGiniConnection({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    await MiswagConnection.create({
      singletonKey: "default",
      baseUrl: "https://seller-api.miswag.com",
      apiKeyEnc: encryptApiKey("miswag-keep-key"),
      apiSecretEnc: encryptApiKey("miswag-keep-secret"),
      hasApiKey: true,
      hasApiSecret: true,
    });
    await ElryanConnection.create({
      singletonKey: "default",
      stagingApiKeyEnc: encryptApiKey("elryan-keep-key"),
      hasApiKey: true,
    });

    const cleared = await call("DELETE", "/api/admin/platforms/gini/connection");
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.status, "not_configured");
    assert.equal(await GiniConnection.countDocuments(), 0);
    const miswag = await MiswagConnection.findOne({ singletonKey: "default" }).select("+apiKeyEnc +apiSecretEnc");
    const elryan = await ElryanConnection.findOne({ singletonKey: "default" }).select("+stagingApiKeyEnc");
    assert.equal(decryptApiKey(miswag.apiKeyEnc), "miswag-keep-key");
    assert.equal(decryptApiKey(elryan.stagingApiKeyEnc), "elryan-keep-key");
  });
});
