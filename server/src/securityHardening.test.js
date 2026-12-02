import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import { ENQUIRY_LIMIT, LOGIN_LIMIT, createRateLimiter } from "./middleware/rateLimit.js";
import { securityHeaders } from "./middleware/securityHeaders.js";
import { ADMIN_SESSION_MS } from "./utils/authCookie.js";
import { EXAMPLE_API_KEY_PIN, EXAMPLE_JWT_SECRET, productionSecretError } from "./utils/productionSecrets.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function listen(instance) {
  return new Promise((resolve) => {
    const running = instance.listen(0, "127.0.0.1", () => resolve(running));
  });
}

async function stop(server) {
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

describe("security hardening", () => {
  it("sends nosniff, frame denial, and a script policy without inline scripts", async () => {
    const app = express();
    app.use(securityHeaders);
    app.get("/api/health", (_req, res) => res.json({ ok: true }));
    const server = await listen(app);
    try {
      const { port } = server.address();
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("x-frame-options"), "DENY");
      const policy = response.headers.get("content-security-policy") || "";
      assert.match(policy, /frame-ancestors 'none'/);
      assert.match(policy, /script-src 'self'/);
      assert.doesNotMatch(policy, /script-src[^;]*unsafe-inline/);
      assert.match(policy, /https:\/\/fonts\.googleapis\.com/);
      assert.match(policy, /https:\/\/fonts\.gstatic\.com/);
    } finally {
      await stop(server);
    }
  });

  it("blocks the next request after the limit for that address", async () => {
    const app = express();
    app.use(express.json());
    app.post("/api/auth/login", createRateLimiter({ windowMs: 60_000, max: 2 }), (_req, res) => {
      res.json({ ok: true });
    });
    const server = await listen(app);
    try {
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}/api/auth/login`;
      const first = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const second = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const third = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(third.status, 429);
      assert.match(third.headers.get("retry-after") || "", /^[1-9]/);
      const body = await third.json();
      assert.equal(body.code, "rate_limited");
    } finally {
      await stop(server);
    }
  });

  it("keeps login at 10 attempts per 15 minutes and enquiries at 8 per hour", () => {
    assert.deepEqual(LOGIN_LIMIT, { windowMs: 15 * 60 * 1000, max: 10 });
    assert.deepEqual(ENQUIRY_LIMIT, { windowMs: 60 * 60 * 1000, max: 8 });
  });

  it("keeps the admin session at one day", () => {
    assert.equal(ADMIN_SESSION_MS, 24 * 60 * 60 * 1000);
    const auth = fs.readFileSync(path.join(root, "server/src/routes/auth.js"), "utf8");
    assert.match(auth, /expiresIn: ADMIN_SESSION_MS \/ 1000/);
    const cookie = fs.readFileSync(path.join(root, "server/src/utils/authCookie.js"), "utf8");
    assert.match(cookie, /maxAge: ADMIN_SESSION_MS/);
  });

  it("refuses production startup when the JWT secret or API PIN is still an example", () => {
    assert.equal(productionSecretError({ NODE_ENV: "development", JWT_SECRET: EXAMPLE_JWT_SECRET, API_KEY_PIN: EXAMPLE_API_KEY_PIN }), "");
    assert.match(productionSecretError({ NODE_ENV: "production", JWT_SECRET: "", API_KEY_PIN: "135790" }), /JWT_SECRET/);
    assert.match(productionSecretError({ NODE_ENV: "production", JWT_SECRET: EXAMPLE_JWT_SECRET, API_KEY_PIN: "135790" }), /JWT_SECRET/);
    assert.match(productionSecretError({ NODE_ENV: "production", JWT_SECRET: "a-real-secret", API_KEY_PIN: "" }), /API_KEY_PIN/);
    assert.match(productionSecretError({ NODE_ENV: "production", JWT_SECRET: "a-real-secret", API_KEY_PIN: EXAMPLE_API_KEY_PIN }), /API_KEY_PIN/);
    assert.match(productionSecretError({ NODE_ENV: "production", JWT_SECRET: "a-real-secret", API_KEY_PIN: "12345" }), /API_KEY_PIN/);
    assert.equal(productionSecretError({ NODE_ENV: "production", JWT_SECRET: "a-real-secret", API_KEY_PIN: "135790" }), "");
  });

  it("wires the headers, login limit, enquiry limit, and external theme script", () => {
    const index = fs.readFileSync(path.join(root, "server/src/index.js"), "utf8");
    const auth = fs.readFileSync(path.join(root, "server/src/routes/auth.js"), "utf8");
    const enquiries = fs.readFileSync(path.join(root, "server/src/routes/enquiries.js"), "utf8");
    const html = fs.readFileSync(path.join(root, "client/index.html"), "utf8");
    assert.match(index, /app\.use\(securityHeaders\)/);
    assert.match(index, /productionSecretError\(\)/);
    assert.match(index, /app\.set\("trust proxy", 1\)/);
    assert.match(auth, /loginRateLimit/);
    assert.match(enquiries, /enquiryRateLimit/);
    assert.match(html, /src="\/theme-init\.js"/);
    assert.equal(fs.existsSync(path.join(root, "client/public/theme-init.js")), true);
  });
});
