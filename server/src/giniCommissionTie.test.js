import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import cookieParser from "cookie-parser";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { requireAdmin } from "./middleware/auth.js";
import { Commission } from "./models/Commission.js";
import { Product } from "./models/Product.js";
import { User } from "./models/User.js";
import { AUTH_COOKIE } from "./utils/authCookie.js";
import { isPrimaryAdmin } from "./utils/adminUser.js";
import { explainCommissionMatch, winningCommission } from "./utils/commission.js";
import { isRegularAdminPlatformBlocked } from "./utils/platformAccess.js";
import {
  COMMISSION_TIE_CLOSED,
  SKU_8096_COMMISSION_TIE_PATH,
  SKU_8096_PRODUCT_ID,
  commissionTieBody,
  giniCommissionTieRouter,
} from "./routes/giniCommissionTie.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "sku-8096-commission-tie-test-secret";

const SENTINEL = "tie-secret-sentinel";
const PATH = `/api/admin${SKU_8096_COMMISSION_TIE_PATH}`;
const VENDOR = "vendor-1";
const CATEGORY = "cat-home";

function product(overrides = {}) {
  return {
    _id: SKU_8096_PRODUCT_ID,
    itemCode: "8096",
    createdBy: { _id: VENDOR, name: "ABC" },
    brand: { _id: "brand-zilan", name: "Zilan" },
    category: { _id: CATEGORY, name: "Home" },
    subCategory: { _id: "sub-kitchen", name: "Kitchen" },
    collectionName: { _id: "col-fridge", name: "Fridge" },
    ...overrides,
  };
}

function allRule(targetId, percentage, extra = {}) {
  return { partner: "gini", scope: "all", targetId, percentage, isActive: true, targetName: { en: SENTINEL }, ...extra };
}

function filterRule(ids, percentage, targetId) {
  return {
    partner: "gini",
    scope: "filter",
    targetId,
    percentage,
    isActive: true,
    targetName: { en: SENTINEL },
    vendorId: ids.vendorId,
    brandId: ids.brandId || "",
    categoryId: ids.categoryId || "",
    subCategoryId: ids.subCategoryId || "",
    collectionId: ids.collectionId || "",
  };
}

function assertTieShape(body) {
  assert.deepEqual(Object.keys(body).sort(), ["ambiguous", "ruleFound", "tieFree"]);
  for (const key of ["ruleFound", "ambiguous", "tieFree"]) assert.equal(typeof body[key], "boolean");
  assert.equal(body.tieFree, body.ruleFound === true && body.ambiguous === false);
  const text = JSON.stringify(body);
  assert.equal(text.includes(SENTINEL), false);
  assert.equal(text.includes("15.38"), false);
  assert.equal(text.includes("percentage"), false);
  assert.equal(text.includes("targetId"), false);
}

function tieApp() {
  const instance = express();
  instance.use(cookieParser());
  instance.use("/api/admin", requireAdmin);
  instance.use("/api/admin", (req, res, next) => {
    if (isPrimaryAdmin(req.user) || !isRegularAdminPlatformBlocked(req.method, req.path)) return next();
    return res.status(403).json({ message: "Only the primary admin can use this platform section" });
  });
  instance.use("/api/admin", giniCommissionTieRouter);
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

describe("SKU 8096 commission tie report", () => {
  const doc = product();

  it("reports one winning rule as tie-free", () => {
    const rules = [allRule("*", 15.38)];
    const body = commissionTieBody(doc, rules);
    assert.equal(winningCommission(doc, rules).percentage, 15.38);
    assert.equal(explainCommissionMatch(doc, rules).ambiguous, false);
    assert.deepEqual(body, { ruleFound: true, ambiguous: false, tieFree: true });
    assertTieShape(body);
  });

  it("reports two active all rules as ambiguous", () => {
    const rules = [allRule("*", 15.38), allRule("legacy", 44.44)];
    const body = commissionTieBody(doc, rules);
    assert.equal(Boolean(winningCommission(doc, rules)), true);
    assert.equal(explainCommissionMatch(doc, rules).ambiguous, true);
    assert.deepEqual(body, { ruleFound: true, ambiguous: true, tieFree: false });
    assertTieShape(body);
  });

  it("reports equal-score filters as ambiguous and a higher score as unique", () => {
    const broad = filterRule({ vendorId: VENDOR }, 11, "legacy-a");
    const twin = filterRule({ vendorId: VENDOR }, 22, "legacy-b");
    const tied = commissionTieBody(doc, [broad, twin]);
    assert.equal(explainCommissionMatch(doc, [broad, twin]).ambiguous, true);
    assert.deepEqual(tied, { ruleFound: true, ambiguous: true, tieFree: false });

    const deeper = filterRule({ vendorId: VENDOR, categoryId: CATEGORY }, 15.38, "legacy-deep");
    const unique = commissionTieBody(doc, [broad, deeper]);
    assert.equal(winningCommission(doc, [broad, deeper]).targetId, "legacy-deep");
    assert.equal(explainCommissionMatch(doc, [broad, deeper]).ambiguous, false);
    assert.deepEqual(unique, { ruleFound: true, ambiguous: false, tieFree: true });
    assertTieShape(unique);
  });

  it("ignores an inactive rule and treats a missing isActive as active", () => {
    const inactive = commissionTieBody(doc, [allRule("*", 15.38), allRule("legacy", 44.44, { isActive: false })]);
    assert.deepEqual(inactive, { ruleFound: true, ambiguous: false, tieFree: true });

    const missing = commissionTieBody(doc, [allRule("*", 15.38, { isActive: undefined }), allRule("legacy", 44.44, { isActive: undefined })]);
    assert.equal(explainCommissionMatch(doc, [allRule("*", 15.38, { isActive: undefined }), allRule("legacy", 44.44, { isActive: undefined })]).ambiguous, true);
    assert.deepEqual(missing, { ruleFound: true, ambiguous: true, tieFree: false });
  });

  it("does not treat a missing winner as tie-free", () => {
    const body = commissionTieBody(doc, [{ scope: "vendor", targetId: "other-vendor", percentage: 15.38, isActive: true, targetName: { en: SENTINEL } }]);
    assert.equal(winningCommission(doc, [{ scope: "vendor", targetId: "other-vendor", percentage: 15.38, isActive: true }]), null);
    assert.equal(explainCommissionMatch(doc, []).ambiguous, false);
    assert.deepEqual(body, { ruleFound: false, ambiguous: false, tieFree: false });
    assert.deepEqual(COMMISSION_TIE_CLOSED, body);
    assertTieShape(body);
  });

  it("stays on the primary-admin product path and does not call Gini", () => {
    assert.equal(isRegularAdminPlatformBlocked("GET", SKU_8096_COMMISSION_TIE_PATH), true);
    assert.equal(isRegularAdminPlatformBlocked("POST", SKU_8096_COMMISSION_TIE_PATH), true);
    const source = fs.readFileSync(new URL("./routes/giniCommissionTie.js", import.meta.url), "utf8");
    const admin = fs.readFileSync(new URL("./routes/admin.js", import.meta.url), "utf8");
    assert.equal(source.includes("explainCommissionMatch"), true);
    assert.equal(source.includes('partner: "gini"'), true);
    assert.equal(source.includes("isActive: { $ne: false }"), true);
    assert.equal(source.includes(".get("), true);
    assert.equal(source.includes(".post("), false);
    assert.equal(source.includes(".patch("), false);
    assert.equal(source.includes(".delete("), false);
    for (const token of ["fetch(", "performGini", "updateOne", "insertOne", "deleteOne", "findOneAndUpdate", "11819", "GINI_APPROVED_CREATE_PIN"]) {
      assert.equal(source.includes(token), false, token);
    }
    assert.equal(admin.includes("giniCommissionTieRouter"), true);
  });
});

describe("SKU 8096 commission tie endpoint", { concurrency: 1 }, () => {
  let memory;
  let server;
  let primaryToken;
  let regularToken;
  const originalFetch = globalThis.fetch;

  before(async () => {
    globalThis.fetch = () => {
      throw new Error(SENTINEL);
    };
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore"));
    const primary = await User.create({
      email: "primary-commission-tie@example.com",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    const regular = await User.create({
      email: "regular-commission-tie@example.com",
      passwordHash: "hash",
      role: "admin",
      isPrimary: false,
    });
    primaryToken = tokenFor(primary);
    regularToken = tokenFor(regular);
    await Product.create({
      _id: SKU_8096_PRODUCT_ID,
      ibsherId: "sku-8096-tie",
      itemCode: "8096",
      name: { en: "Cable", ar: "Cable", ku: "Cable" },
      price: 3250,
      createdBy: { _id: VENDOR, name: "ABC" },
      brand: { _id: "brand-zilan", name: "Zilan" },
      category: { _id: CATEGORY, name: "Home" },
      subCategory: { _id: "sub-kitchen", name: "Kitchen" },
      collectionName: { _id: "col-fridge", name: "Fridge" },
    });
    server = await listen(tieApp());
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (memory) await memory.stop();
  });

  async function replaceRules(rows) {
    await Commission.deleteMany({});
    if (rows.length) await Commission.collection.insertMany(rows);
  }

  function call(method, headers = {}) {
    const { port } = server.address();
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, path: PATH, method, headers: { host: "127.0.0.1:5000", ...headers } },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => {
            let body;
            try {
              body = JSON.parse(text);
            } catch {
              body = text;
            }
            resolve({ status: res.statusCode, body, text });
          });
        }
      );
      req.on("error", reject);
      req.end();
    });
  }

  function primaryHeaders() {
    return { authorization: `Bearer ${primaryToken}` };
  }

  it("rejects unauthenticated and non-primary access", async () => {
    const anonymous = await call("GET");
    assert.equal(anonymous.status, 401);
    assert.equal(Object.hasOwn(anonymous.body, "ruleFound"), false);
    assert.equal(anonymous.text.includes(SENTINEL), false);

    const regular = await call("GET", { authorization: `Bearer ${regularToken}` });
    assert.equal(regular.status, 403);
    assert.equal(Object.hasOwn(regular.body, "tieFree"), false);
    assert.equal(regular.text.includes(SENTINEL), false);
  });

  it("reads the active Gini rules for the eight tie outcomes", async () => {
    await replaceRules([allRule("*", 15.38)]);
    const one = await call("GET", { cookie: `${AUTH_COOKIE}=${primaryToken}` });
    assert.equal(one.status, 200);
    assert.deepEqual(one.body, { ruleFound: true, ambiguous: false, tieFree: true });
    assertTieShape(one.body);

    await replaceRules([allRule("*", 15.38), allRule("legacy", 44.44)]);
    const both = await call("GET", primaryHeaders());
    assert.equal(both.status, 200);
    assert.deepEqual(both.body, { ruleFound: true, ambiguous: true, tieFree: false });
    assertTieShape(both.body);

    await replaceRules([
      filterRule({ vendorId: VENDOR }, 11, "legacy-a"),
      filterRule({ vendorId: VENDOR }, 22, "legacy-b"),
    ]);
    const filters = await call("GET", primaryHeaders());
    assert.deepEqual(filters.body, { ruleFound: true, ambiguous: true, tieFree: false });

    await replaceRules([
      filterRule({ vendorId: VENDOR }, 11, "legacy-a"),
      filterRule({ vendorId: VENDOR, categoryId: CATEGORY }, 15.38, "legacy-deep"),
    ]);
    const deeper = await call("GET", primaryHeaders());
    assert.deepEqual(deeper.body, { ruleFound: true, ambiguous: false, tieFree: true });
    assertTieShape(deeper.body);

    await replaceRules([allRule("*", 15.38), allRule("legacy", 44.44, { isActive: false })]);
    const inactive = await call("GET", primaryHeaders());
    assert.deepEqual(inactive.body, { ruleFound: true, ambiguous: false, tieFree: true });

    await replaceRules([
      { scope: "all", targetId: "*", percentage: 15.38, partner: "gini", targetName: { en: SENTINEL } },
      { scope: "all", targetId: "legacy", percentage: 44.44, partner: "gini", targetName: { en: SENTINEL } },
    ]);
    const missingActive = await call("GET", primaryHeaders());
    assert.deepEqual(missingActive.body, { ruleFound: true, ambiguous: true, tieFree: false });

    await replaceRules([{ scope: "vendor", targetId: "other-vendor", percentage: 15.38, isActive: true, partner: "gini", targetName: { en: SENTINEL } }]);
    const none = await call("GET", primaryHeaders());
    assert.equal(none.status, 200);
    assert.deepEqual(none.body, { ruleFound: false, ambiguous: false, tieFree: false });
    assertTieShape(none.body);

    await replaceRules([allRule("*", 15.38), { ...allRule("foreign", 99), partner: "elryan" }]);
    const otherPartner = await call("GET", primaryHeaders());
    assert.deepEqual(otherPartner.body, { ruleFound: true, ambiguous: false, tieFree: true });
  });

  it("fails closed for a missing product, another SKU, a read error, and a non-GET", async () => {
    const before = await Commission.countDocuments();
    await Product.deleteOne({ _id: SKU_8096_PRODUCT_ID });
    const missing = await call("GET", primaryHeaders());
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, COMMISSION_TIE_CLOSED);
    assertTieShape(missing.body);

    await Product.create({
      _id: SKU_8096_PRODUCT_ID,
      ibsherId: "sku-8096-tie",
      itemCode: "9999",
      name: { en: "Cable", ar: "Cable", ku: "Cable" },
      price: 3250,
    });
    const otherSku = await call("GET", primaryHeaders());
    assert.equal(otherSku.status, 404);
    assert.deepEqual(otherSku.body, COMMISSION_TIE_CLOSED);

    await Product.updateOne({ _id: SKU_8096_PRODUCT_ID }, { $set: { itemCode: "8096" } });
    const original = Commission.find;
    Commission.find = () => {
      throw new Error(SENTINEL);
    };
    try {
      const failed = await call("GET", primaryHeaders());
      assert.equal(failed.status, 500);
      assert.deepEqual(failed.body, COMMISSION_TIE_CLOSED);
      assert.equal(failed.text.includes(SENTINEL), false);
    } finally {
      Commission.find = original;
    }

    const originalFind = Product.findById;
    let reads = 0;
    Product.findById = () => {
      reads += 1;
      throw new Error(SENTINEL);
    };
    try {
      for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
        const response = await call(method, primaryHeaders());
        assert.equal(response.status, 405, method);
        if (method !== "HEAD") assert.deepEqual(response.body, COMMISSION_TIE_CLOSED);
        assert.equal(response.text.includes(SENTINEL), false, method);
      }
      assert.equal(reads, 0);
    } finally {
      Product.findById = originalFind;
    }

    const posted = await call("POST", primaryHeaders());
    assert.equal(posted.status, 405);
    assert.equal(await Commission.countDocuments(), before);
    assert.equal(posted.text.includes(SENTINEL), false);
  });
});
