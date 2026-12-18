import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import express from "express";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { User } from "./models/User.js";
import { createGiniPrimaryTestAdmin } from "./utils/giniTestAdmin.js";
import { Partner } from "./models/Partner.js";
import { Product } from "./models/Product.js";
import { Commission } from "./models/Commission.js";
import { PlatformTaxonomyConfig } from "./models/PlatformTaxonomyConfig.js";
import { GiniSyncSendState } from "./models/GiniSyncSendState.js";
import { GiniSkuCreateAttempt } from "./models/GiniSkuCreateAttempt.js";
import { GiniSkuCreatePreview } from "./models/GiniSkuCreatePreview.js";
import { GINI_CATEGORIES_PATH, GINI_PING_PATH, canonicalMultipartBody, signGiniRequest } from "./utils/giniSigner.js";
import { GINI_DEFAULT_BASE_URL, setGiniFetch } from "./services/giniConnection.js";
import { setGiniMediaFetch } from "./services/giniSyncOne.js";
import {
  assessGiniMerchantIdentity,
  existingGiniWriteGatesEnabled,
  GINI_APPROVED_CREATE_PIN,
  GINI_BLOCKED_CREATE_PILOT,
  giniSkuCreateAttemptIndexesEnforced,
  giniSkuCreatePreviewIndexesEnforced,
  giniSkuCreateWritesEnabled,
  isApprovedCreateTarget,
  isBlockedCreatePilot,
} from "./services/giniSkuCreate.js";
import { classifyGiniBulk } from "./utils/giniSyncEvaluate.js";
import { GINI_HISTORICAL_HOLD_SKUS, GINI_REFERENCE_SKUS, isGiniHistoricalHoldSku } from "./utils/giniHistoricalHold.js";
import { attemptIndexesEnforced, giniSkuCreateAttemptIndexesMatch, previewIndexCreationProcedure, previewIndexesEnforced } from "./utils/giniSkuCreateIndexes.js";
import { createPilotForeignWritesEnabled, giniSyncOneWritesEnabled, NON_CREATE_GATE_NAMES } from "./utils/giniSkuCreateGates.js";
import { issueSkuCreatePermit, resetSkuCreatePermits, skuCreatePermitOpen } from "./utils/giniSkuCreatePermit.js";
import {
  operatorExchange,
  resetSkuCreateOperator,
  skuCreateAuthorizationOpen,
  startSkuCreateOperator,
  stopSkuCreateOperator,
} from "./utils/giniSkuCreateOperator.js";
import { GINI_SAFETY_STOCK } from "./utils/platformExcel/gini.js";
import { applyCommissionRate } from "./utils/commission.js";
import { canConfirmGiniSkuCreate } from "../../client/src/components/admin/platform/giniSkuCreateDisplay.js";
import { GINI_PRODUCTS_PATH } from "./utils/giniSyncOnePlan.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "gini-sku-create-test-secret";

const SECRET = "sku-create-secret-not-for-output";
const CLIENT_ID = "1423abcd2bee";
const CANDIDATE_ID = "6ab76c9bf5a4cb275fae3e9d";
const CANDIDATE_SKU = "8096";
const LOCKED_ID = "6ac61c73d59261fbdd385beb";
const LOCKED_SKU = "11819";
const STORE_PRICE = 3250;
const GINI_SELLING_PRICE = 3750;
const APPROVED_COMMISSION_PERCENT = 15.38;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);
const LIVE_TREE = {
  data: [{ id: 16, name: "Home", slug: "home", is_active: 1, subcategories: [{ id: 88, name: "Blenders", slug: "blenders", is_active: 1 }] }],
};

let memory;
let server;
let token;
let calls;
let allowPost;
let remoteMode;
let liveProduct;

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use("/api/admin", adminRouter);
  return instance;
}

function listen(instance) {
  return new Promise((resolve) => {
    const running = instance.listen(0, "127.0.0.1", () => resolve(running));
  });
}

function mockResponse(status, body, extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders };
  return {
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() {
      return JSON.stringify(body);
    },
  };
}

function formField(options, name) {
  if (!options?.body?.entries) return "";
  for (const [key, value] of options.body.entries()) {
    if (key === name && typeof value === "string") return value;
  }
  return "";
}

function postedSku(options) {
  return formField(options, "sku");
}

function formCount(options, name) {
  if (!options?.body?.entries) return 0;
  let count = 0;
  for (const [key] of options.body.entries()) {
    if (key === name) count += 1;
  }
  return count;
}

function confirmationData(product, mode) {
  const data = {
    id: mode === "mismatch" ? "7777" : product.id,
    sku: product.sku,
    price: mode === "bad-price" ? 1 : mode === "string-price" ? String(GINI_SELLING_PRICE) : product.price,
    quantity: product.quantity,
    category_id: product.category_id,
    subcategory_id: product.subcategory_id,
    is_visible: mode === "visible" ? 1 : product.is_visible,
    images: product.images,
  };
  if (mode === "no-image") delete data.images;
  if (mode === "stock-alias") {
    data.stock = data.quantity;
    delete data.quantity;
  }
  return data;
}

function installFetch() {
  calls = [];
  setGiniFetch(async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    const target = String(url);
    calls.push({ method, url: target, options });
    if (!["GET", "POST"].includes(method)) throw new Error(`unexpected ${method}`);
    if (target.endsWith(GINI_PING_PATH)) return mockResponse(200, { data: { ok: true } });
    if (target.split("?")[0].endsWith(GINI_CATEGORIES_PATH)) return mockResponse(200, LIVE_TREE);
    if (method === "POST" && target.split("?")[0].endsWith(GINI_PRODUCTS_PATH)) {
      if (!allowPost) throw new Error(`GINI write attempted: ${target}`);
      if (remoteMode === "post-401") return mockResponse(401, { message: "unauthorized" });
      if (remoteMode === "post-timeout") throw Object.assign(new Error("timeout"), { codeName: "timeout" });
      if (remoteMode === "post-exception") throw new Error("unexpected");
      if (remoteMode === "lost") throw new Error("connection lost before a GINI response");
      const sku = postedSku(options);
      const visible = formField(options, "is_visible");
      const imageCount = formCount(options, "images[]");
      liveProduct = {
        id: "9001",
        sku,
        price: Number(formField(options, "price")),
        quantity: Number(formField(options, "quantity")),
        category_id: Number(formField(options, "category_id")),
        subcategory_id: Number(formField(options, "subcategory_id")),
        is_visible: visible === "0" ? 0 : 1,
        images: Array.from({ length: imageCount }, (_, index) => ({ url: `https://cdn.example/${index}.webp` })),
      };
      return mockResponse(201, { data: { id: "9001", sku, is_visible: liveProduct.is_visible } });
    }
    if (method === "GET" && target.includes("/products/")) {
      if (remoteMode === "rate") return mockResponse(429, { message: "slow" }, { "retry-after": "2" });
      if (remoteMode === "server") return mockResponse(503, { message: "down" });
      if (remoteMode === "auth") return mockResponse(401, { message: "unauthorized" });
      if (liveProduct && remoteMode === "confirm-error") throw new Error("confirmation lost");
      if (liveProduct && remoteMode !== "unconfirmed" && remoteMode !== "lost") {
        return mockResponse(200, { data: confirmationData(liveProduct, remoteMode) });
      }
      return mockResponse(404, { message: "Product not found." });
    }
    if (method === "GET" && target.includes("/products?")) {
      if (remoteMode === "incomplete") return mockResponse(200, { data: [], meta: {} });
      if (remoteMode === "duplicate") {
        return mockResponse(200, {
          data: [
            { id: "1", sku: CANDIDATE_SKU },
            { id: "2", sku: CANDIDATE_SKU },
          ],
          meta: { last_page: 1 },
        });
      }
      if (remoteMode === "exists") {
        return mockResponse(200, { data: [{ id: "55", sku: CANDIDATE_SKU }], meta: { last_page: 1 } });
      }
      return mockResponse(200, { data: [], meta: { last_page: 1 } });
    }
    throw new Error(`unexpected ${target}`);
  });
}

function installMedia() {
  setGiniMediaFetch(async () => ({
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "image/png" : null) },
    async arrayBuffer() {
      return PNG;
    },
  }));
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

function simpleVariant(stockQuantity = 13, images = [{ url: "/uploads/products/patch.webp", isMain: true }]) {
  return [{ color: { en: "black", ar: "", ku: "" }, images, sizes: [{ size: "one", stockQuantity }] }];
}

async function makeProduct(overrides = {}) {
  return Product.create({
    ...(overrides._id ? { _id: overrides._id } : {}),
    ibsherId: overrides.ibsherId || `ibs-${crypto.randomBytes(4).toString("hex")}`,
    itemCode: overrides.itemCode ?? CANDIDATE_SKU,
    name: { en: "Black Cable", ar: "كابل أسود", ku: "کێبڵ" },
    description: { en: "A black cable.", ar: "كابل أسود قصير", ku: "کێبڵ" },
    price: overrides.price ?? STORE_PRICE,
    discountPrice: 0,
    brand: { name: "Brown" },
    category: { _id: "cat-beauty", name: { en: "Beauty & Personal Care" } },
    subCategory: { _id: "sub-skin", name: { en: "Skin Care" } },
    collectionName: { _id: "col-acne", name: { en: "Acne Patches" } },
    isActive: true,
    variants: overrides.variants || simpleVariant(),
  });
}

function posts() {
  return calls.filter((item) => item.method === "POST" && item.url.includes(GINI_PRODUCTS_PATH));
}

let activePermit = "";
let operatorSocket = "";
const maintenanceFile = path.join(os.tmpdir(), `brownstore-maintain-${process.pid}.on`);
const missingPauseFile = path.join(os.tmpdir(), `brownstore-no-pause-${process.pid}`);
const approvalFile = path.join(os.tmpdir(), `brownstore-approval-${process.pid}.txt`);
const PREVIEW_PHRASE = "preview-approval-phrase-local-only";
const CREATE_PHRASE = "create-approval-phrase-local-only";

function approvalStat() {
  return { uid: 1000, mode: 0o100600, isFile: () => true, isSymbolicLink: () => false };
}

function armPilotControls() {
  fs.writeFileSync(maintenanceFile, "maintain\n");
  process.env.BROWNSTORE_MAINTENANCE_FILE = maintenanceFile;
  process.env.BROWNSTORE_PAUSE_FILE = missingPauseFile;
  process.env.IBSHER_CATALOG_SYNC_PAUSED = "true";
}

function enableSkuGates() {
  delete process.env.GINI_SKU_CREATE_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_SKU_CREATE;
  activePermit = "";
  allowPost = true;
}

function clearGates() {
  delete process.env.GINI_SKU_CREATE_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_SKU_CREATE;
  delete process.env.GINI_BULK_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_BULK_WRITES;
  delete process.env.GINI_UPDATE_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_UPDATE_WRITES;
  delete process.env.GINI_IMAGE_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_IMAGE_WRITES;
  delete process.env.GINI_RESYNC_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_RESYNC_WRITES;
  delete process.env.GINI_SYNC_ONE_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_SYNC_ONE_WRITES;
  delete process.env.GINI_UNIFIED_SYNC_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_UNIFIED_SYNC;
  delete process.env.GINI_VARIANT_SYNC_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_VARIANT_SYNC;
  delete process.env.GINI_VARIANT_STOCK_PATCH_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_VARIANT_STOCK_PATCH;
  delete process.env.GINI_VARIANT_TEST_WRITES_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_VARIANT_TEST;
  delete process.env.GINI_VARIANT_OWNERSHIP_SAVE_ENABLED;
  delete process.env.GINI_ALLOW_OWNERSHIP_SAVE;
  delete process.env.ELRYAN_PRODUCT_WRITES_ENABLED;
  delete process.env.ELRYAN_ALLOW_LIVE_PRODUCT_WRITES;
  delete process.env.GINI_KE20_PRICE_PATCH_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_KE20_PRICE_PATCH;
  delete process.env.GINI_EI8888_PRICE_PATCH_ENABLED;
  delete process.env.GINI_ALLOW_LIVE_EI8888_PRICE_PATCH;
  activePermit = "";
  resetSkuCreatePermits();
  resetSkuCreateOperator();
  allowPost = false;
}

async function previewOf(product, sku = product.itemCode) {
  return call("POST", "/api/admin/platforms/gini/sku-create/preview", {
    body: { sku, productId: String(product._id) },
  });
}

async function stageOperator(product, extra = {}) {
  return operatorExchange(operatorSocket, {
    action: "preview",
    approval: PREVIEW_PHRASE,
    sku: extra.sku || product.itemCode,
    productId: extra.productId || String(product._id),
  });
}

async function sendOf(product, previewToken, extra = {}) {
  if (extra.http || extra.confirm === false || (extra.expectedCount !== undefined && extra.expectedCount !== 1)) {
    return call("POST", "/api/admin/platforms/gini/sku-create/send", {
      body: {
        sku: extra.sku || product.itemCode,
        productId: extra.productId || String(product._id),
        confirm: extra.confirm !== undefined ? extra.confirm : true,
        previewToken,
        expectedCount: extra.expectedCount !== undefined ? extra.expectedCount : 1,
      },
    });
  }
  if (extra.restage !== false && !skuCreateAuthorizationOpen()) {
    const staged = await stageOperator(product, extra);
    if (!staged.json.ok && staged.json.code !== "preview_already_issued") return staged;
  }
  return operatorExchange(operatorSocket, { action: "create", approval: CREATE_PHRASE });
}

describe("GINI historical hold and SKU-scoped gates", () => {
  it("holds the 59 historical SKUs and HB-632, and does not preauthorize the candidate", () => {
    assert.equal(GINI_REFERENCE_SKUS.length, 59);
    assert.equal(new Set(GINI_HISTORICAL_HOLD_SKUS).size, 60);
    assert.equal(isGiniHistoricalHoldSku("HA0449"), true);
    assert.equal(isGiniHistoricalHoldSku("hb-632"), true);
    assert.equal(isGiniHistoricalHoldSku(CANDIDATE_SKU), false);
    const absent = { blockers: [], lookupState: "absent" };
    const held = classifyGiniBulk({ plan: { ...absent, sku: "HB-632" }, isActive: true });
    assert.equal(held.classification, "BLOCKED");
    assert.equal(held.blockers.includes("historical_sku_hold"), true);
    const candidate = classifyGiniBulk({ plan: { ...absent, sku: CANDIDATE_SKU }, isActive: true });
    assert.equal(candidate.classification, "READY_CREATE");
    const source = fs.readFileSync(new URL("./services/giniSkuCreate.js", import.meta.url), "utf8");
    assert.equal(source.includes("ZJP00.000BK"), false);
    assert.equal(source.includes("6aae476f023c0be610d48024"), false);
    assert.deepEqual(GINI_BLOCKED_CREATE_PILOT, {
      sku: LOCKED_SKU,
      productId: LOCKED_ID,
    });
    assert.deepEqual(GINI_APPROVED_CREATE_PIN, {
      sku: "8096",
      productId: "6ab76c9bf5a4cb275fae3e9d",
      price: 3750,
      quantity: 13,
      categoryId: 16,
      subcategoryId: 88,
      imageCount: 1,
      isVisible: 0,
    });
    assert.equal(isApprovedCreateTarget("8096", "6ab76c9bf5a4cb275fae3e9d"), true);
    assert.equal(isApprovedCreateTarget(" 8096 ", "6ab76c9bf5a4cb275fae3e9d"), true);
    assert.equal(isApprovedCreateTarget("8096", "6ab76c9bf5a4cb275fae3e9e"), false);
    assert.equal(isApprovedCreateTarget("8097", "6ab76c9bf5a4cb275fae3e9d"), false);
    assert.equal(isApprovedCreateTarget("11819", "6ac61c73d59261fbdd385beb"), false);
    assert.equal(isApprovedCreateTarget(" 11819 ", "6ab76c9bf5a4cb275fae3e9d"), false);
    assert.equal(isApprovedCreateTarget("8096", "6AC61C73D59261FBDD385BEB"), false);
    assert.equal(isApprovedCreateTarget("OTHER", "other-product"), false);
    assert.equal(isBlockedCreatePilot("11819", "6ab76c9bf5a4cb275fae3e9d"), true);
    assert.equal(isBlockedCreatePilot(" 11819 ", "6ab76c9bf5a4cb275fae3e9d"), true);
    assert.equal(isBlockedCreatePilot("8096", " 6ac61c73d59261fbdd385beb "), true);
    assert.equal(isBlockedCreatePilot("8096", "6AC61C73D59261FBDD385BEB"), true);
    assert.equal(isBlockedCreatePilot("8096", "6ab76c9bf5a4cb275fae3e9d"), false);
    assert.equal(applyCommissionRate(STORE_PRICE, APPROVED_COMMISSION_PERCENT), GINI_SELLING_PRICE);
    assert.notEqual(applyCommissionRate(STORE_PRICE, 0), GINI_SELLING_PRICE);
    const previewFn = source.indexOf("export async function previewGiniSkuCreate");
    const sendFn = source.indexOf("export async function sendGiniSkuCreate");
    assert.equal(source.indexOf("refuseBlockedCreatePilot", previewFn) < source.indexOf("isApprovedCreateTarget", previewFn), true);
    assert.equal(source.indexOf("refuseBlockedCreatePilot", sendFn) < source.indexOf("isApprovedCreateTarget", sendFn), true);
    assert.equal(source.includes("partnerPricePreview"), true);
    assert.equal(source.includes(String(APPROVED_COMMISSION_PERCENT)), false);
    assert.equal(source.includes("process.env"), false);
    assert.equal(/PILOT_UNLOCK|CREATE_PIN_BYPASS|GINI_CREATE_PILOT/.test(source), false);
    assert.equal(source.includes('method: "POST"'), true);
    assert.equal(source.split('method: "POST"').length, 2);
    assert.equal(source.includes('method: "PUT"'), false);
    assert.equal(source.includes('method: "PATCH"'), false);
    assert.equal(source.includes('method: "DELETE"'), false);
    assert.equal(source.includes("miswag"), false);
    assert.equal(source.includes("elryan"), false);
    assert.equal(source.includes("ibsher"), false);
    assert.equal(source.includes("startGiniSyncAll"), false);
    assert.equal(source.includes("launchGiniJob"), false);
    const route = fs.readFileSync(new URL("./routes/giniConnection.js", import.meta.url), "utf8");
    for (const marker of ['"/platforms/gini/sku-create/preview"', '"/platforms/gini/sku-create/send"']) {
      const start = route.indexOf(marker);
      const next = route.indexOf("giniConnectionRouter.", start + marker.length);
      const handler = route.slice(start, next);
      assert.equal(handler.includes("SyncAll"), false);
      assert.equal(handler.includes("miswag"), false);
      assert.equal(handler.includes("elryan"), false);
      assert.equal(handler.includes("ibsher"), false);
    }
    assert.equal(NON_CREATE_GATE_NAMES.length, 26);
    assert.equal(createPilotForeignWritesEnabled({}), false);
    assert.equal(
      createPilotForeignWritesEnabled({ GINI_SKU_CREATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SKU_CREATE: "true" }),
      false
    );
    for (const name of [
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
      "GINI_KE20_PRICE_PATCH_ENABLED",
      "GINI_ALLOW_LIVE_KE20_PRICE_PATCH",
      "GINI_EI8888_PRICE_PATCH_ENABLED",
      "GINI_ALLOW_LIVE_EI8888_PRICE_PATCH",
    ]) {
      assert.equal(createPilotForeignWritesEnabled({ [name]: "true" }), true);
      assert.equal(createPilotForeignWritesEnabled({ [name]: "TRUE" }), false);
    }
  });

  it("requires both new gates exactly true and keeps the existing eight independent", () => {
    assert.equal(giniSkuCreateWritesEnabled({}), false);
    assert.equal(giniSkuCreateWritesEnabled({ GINI_SKU_CREATE_WRITES_ENABLED: "TRUE", GINI_ALLOW_LIVE_SKU_CREATE: "true" }), false);
    assert.equal(
      giniSkuCreateWritesEnabled({ GINI_BULK_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_BULK_WRITES: "true" }),
      false
    );
    assert.equal(
      giniSkuCreateWritesEnabled({ GINI_SKU_CREATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SKU_CREATE: "true" }),
      true
    );
    assert.equal(existingGiniWriteGatesEnabled({ GINI_SKU_CREATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SKU_CREATE: "true" }), false);
    assert.equal(giniSyncOneWritesEnabled({}), false);
    assert.equal(giniSyncOneWritesEnabled({ GINI_SKU_CREATE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SKU_CREATE: "true" }), false);
    assert.equal(giniSkuCreateWritesEnabled({ GINI_SYNC_ONE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SYNC_ONE_WRITES: "true" }), false);
    assert.equal(giniSyncOneWritesEnabled({ GINI_SYNC_ONE_WRITES_ENABLED: "TRUE", GINI_ALLOW_LIVE_SYNC_ONE_WRITES: "true" }), false);
    assert.equal(giniSyncOneWritesEnabled({ GINI_SYNC_ONE_WRITES_ENABLED: "true", GINI_ALLOW_LIVE_SYNC_ONE_WRITES: "true" }), true);
    assert.equal(
      giniSkuCreateAttemptIndexesMatch([
        { key: { skuKey: 1 }, unique: true, name: "skuKey_1" },
        { key: { productId: 1 }, unique: true, name: "productId_1" },
      ]),
      true
    );
    assert.equal(
      giniSkuCreateAttemptIndexesMatch([
        { key: { skuKey: 1 }, unique: true, sparse: true, name: "skuKey_1" },
        { key: { productId: 1 }, unique: true, name: "productId_1" },
      ]),
      false
    );
    const syncOne = fs.readFileSync(new URL("./services/giniSyncOne.js", import.meta.url), "utf8");
    assert.equal(syncOne.includes("giniSkuCreateWritesEnabled"), false);
    assert.equal(syncOne.includes("giniSyncOneWritesEnabled"), true);
    assert.equal(syncOne.includes("isGiniHistoricalHoldSku"), true);
    const merchant = assessGiniMerchantIdentity({
      baseUrl: "https://merchant.gini.iq",
      clientId: CLIENT_ID,
      hasSecret: true,
    });
    assert.equal(merchant.matches, true);
    assert.equal(merchant.clientMask, "1423...2bee");
    assert.equal("clientId" in merchant, false);
    assert.equal(assessGiniMerchantIdentity({ baseUrl: "https://app.gini.iq", clientId: CLIENT_ID, hasSecret: true }).matches, false);
    assert.equal(assessGiniMerchantIdentity({ baseUrl: "https://merchant.gini.iq", clientId: "other-client", hasSecret: true }).matches, false);
    const readyPreview = {
      sku: "ZJP00.000BK",
      productId: "6aae476f023c0be610d48024",
      canCreate: true,
      previewToken: "token",
      productCount: 1,
      writesEnabled: true,
    };
    assert.equal(canConfirmGiniSkuCreate({ preview: null, sku: "", productId: "", confirmed: true, busy: false }), false);
    assert.equal(canConfirmGiniSkuCreate({ preview: readyPreview, sku: "", productId: "", confirmed: false, busy: false }), false);
    assert.equal(canConfirmGiniSkuCreate({ preview: { ...readyPreview, writesEnabled: false }, sku: readyPreview.sku, productId: readyPreview.productId, confirmed: true, busy: false }), false);
    assert.equal(canConfirmGiniSkuCreate({ preview: readyPreview, sku: readyPreview.sku, productId: readyPreview.productId, confirmed: true, busy: false }), true);
    const panel = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniSkuCreatePanel.jsx", import.meta.url), "utf8");
    assert.equal(panel.includes("ZJP00.000BK"), false);
    assert.equal(panel.includes("6aae476f023c0be610d48024"), false);
    assert.equal(panel.includes('useState("ZJP'), false);
    assert.equal(/GINI_SKU_CREATE_WRITES_ENABLED\s*=\s*["']true["']/.test(panel), false);
  });

  it("disables automatic collection and index creation only on the two GINI SKU models", () => {
    assert.equal(GiniSkuCreatePreview.schema.options.autoIndex, false);
    assert.equal(GiniSkuCreatePreview.schema.options.autoCreate, false);
    assert.equal(GiniSkuCreateAttempt.schema.options.autoIndex, false);
    assert.equal(GiniSkuCreateAttempt.schema.options.autoCreate, false);
    assert.equal(User.schema.options.autoIndex === false, false);
    assert.equal(User.schema.options.autoCreate === false, false);
    assert.equal(GiniSkuCreatePreview.collection.collectionName, "giniskucreatepreviews");
    assert.equal(GiniSkuCreateAttempt.collection.collectionName, "giniskucreateattempts");
    const indexSource = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");
    assert.equal(indexSource.includes("autoIndex"), false);
    assert.equal(indexSource.includes("autoCreate"), false);
    const service = fs.readFileSync(new URL("./services/giniSkuCreate.js", import.meta.url), "utf8");
    assert.equal(service.includes("createIndex("), false);
    assert.equal(service.includes("syncIndexes("), false);
    assert.equal(service.includes("createCollection("), false);
    const procedure = previewIndexCreationProcedure();
    assert.equal(procedure.automatic, false);
    assert.equal(procedure.runFromThisScript, false);
    assert.deepEqual(procedure.commands, [
      'db.createCollection("giniskucreatepreviews")',
      'db.giniskucreatepreviews.createIndex({ token: 1 }, { unique: true, name: "token_1" })',
      'db.giniskucreatepreviews.createIndex({ productId: 1 }, { unique: false, name: "productId_1" })',
      'db.giniskucreatepreviews.createIndex({ expiresAt: 1 }, { unique: false, name: "expiresAt_1" })',
    ]);
  });

  it("still indexes an unrelated model when these two schemas do not create collections", async () => {
    const memory = await MongoMemoryServer.create();
    const conn = mongoose.createConnection();
    const Probe = conn.model(
      "GiniIndexProbe",
      new mongoose.Schema({ marker: { type: String, index: true } }, { autoIndex: true, autoCreate: true })
    );
    const Preview = conn.model("GiniSkuCreatePreview", GiniSkuCreatePreview.schema.clone());
    const Attempt = conn.model("GiniSkuCreateAttempt", GiniSkuCreateAttempt.schema.clone());
    try {
      await conn.openUri(memory.getUri("gini-schema-auto-index"), { autoIndex: true, autoCreate: true });
      await Promise.all([Probe.init(), Preview.init(), Attempt.init()]);
      const names = (await conn.db.listCollections().toArray()).map((item) => item.name);
      assert.equal(names.includes(Probe.collection.collectionName), true);
      assert.equal(names.includes(Preview.collection.collectionName), false);
      assert.equal(names.includes(Attempt.collection.collectionName), false);
      const probeIndexes = await Probe.collection.indexes();
      assert.equal(probeIndexes.some((index) => index.key?.marker === 1), true);
    } finally {
      await conn.close();
      await memory.stop();
    }
  });
});

describe("GINI SKU-scoped create", { concurrency: 1 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("gini-sku-create"));
    const names = (await mongoose.connection.db.listCollections().toArray()).map((item) => item.name);
    assert.equal(names.includes("giniskucreatepreviews"), false);
    assert.equal(names.includes("giniskucreateattempts"), false);
    assert.equal(await previewIndexesEnforced(GiniSkuCreatePreview.collection), false);
    assert.equal(await attemptIndexesEnforced(GiniSkuCreateAttempt.collection), false);
    const namesAfterCheck = (await mongoose.connection.db.listCollections().toArray()).map((item) => item.name);
    assert.equal(namesAfterCheck.includes("giniskucreatepreviews"), false);
    assert.equal(namesAfterCheck.includes("giniskucreateattempts"), false);
    token = (await createGiniPrimaryTestAdmin()).token;
    await Partner.create({ slug: "gini", name: "Gini", isActive: true });
    await PlatformTaxonomyConfig.create({
      partner: "gini",
      brownCollectionId: "col-acne",
      values: { categoryId: "16", categoryName: "Home", subcategoryId: "88", subcategoryName: "Blenders" },
    });
    await GiniSkuCreateAttempt.createIndexes();
    await GiniSkuCreatePreview.createIndexes();
    assert.equal(await giniSkuCreateAttemptIndexesEnforced(), true);
    assert.equal(await giniSkuCreatePreviewIndexesEnforced(), true);
    armPilotControls();
    server = await listen(app());
    installFetch();
    installMedia();
    await call("PUT", "/api/admin/platforms/gini/connection", {
      body: { baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET },
    });
    const tested = await call("POST", "/api/admin/platforms/gini/connection/test", {
      body: { baseUrl: GINI_DEFAULT_BASE_URL, clientId: CLIENT_ID, clientSecret: SECRET },
    });
    assert.equal(tested.json.status, "connected");
    fs.writeFileSync(
      approvalFile,
      `preview ${crypto.createHash("sha256").update(PREVIEW_PHRASE).digest("hex")}\ncreate ${crypto.createHash("sha256").update(CREATE_PHRASE).digest("hex")}\n`
    );
    const started = await startSkuCreateOperator({
      approvalFile,
      directory: path.join(os.tmpdir(), `brownstore-operator-${process.pid}`),
      socketPath: `\\\\.\\pipe\\brownstore-sku-create-${process.pid}`,
      euid: 1000,
      statApprovalFile: approvalStat,
      readPeer: async () => ({ ok: true, uid: 1000, gid: 1000, pid: process.pid }),
    });
    assert.equal(started.listening, true);
    operatorSocket = started.socketPath;
  });

  after(async () => {
    clearGates();
    delete process.env.BROWNSTORE_MAINTENANCE_FILE;
    delete process.env.BROWNSTORE_PAUSE_FILE;
    delete process.env.IBSHER_CATALOG_SYNC_PAUSED;
    fs.rmSync(maintenanceFile, { force: true });
    fs.rmSync(approvalFile, { force: true });
    await stopSkuCreateOperator();
    setGiniFetch(null);
    setGiniMediaFetch(null);
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    if (memory) await memory.stop();
  });

  beforeEach(async () => {
    clearGates();
    armPilotControls();
    remoteMode = "missing";
    liveProduct = null;
    calls = [];
    installFetch();
    await Promise.all([
      Product.deleteMany({}),
      Commission.deleteMany({}),
      GiniSkuCreatePreview.deleteMany({}),
      GiniSkuCreateAttempt.deleteMany({}),
      GiniSyncSendState.deleteMany({}),
    ]);
    await Commission.create({
      partner: "gini",
      scope: "all",
      targetId: "*",
      percentage: APPROVED_COMMISSION_PERCENT,
      isActive: true,
    });
  });

  it("requires an admin and does not create from the preview", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const hidden = await call("POST", "/api/admin/platforms/gini/sku-create/preview", {
      auth: false,
      body: { sku: CANDIDATE_SKU, productId: CANDIDATE_ID },
    });
    assert.equal(hidden.status, 401);
    const preview = await previewOf(product);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.readOnly, true);
    assert.equal(preview.json.canCreate, true);
    assert.equal(preview.json.productCount, 1);
    assert.equal(preview.json.sku, CANDIDATE_SKU);
    assert.equal(preview.json.productId, CANDIDATE_ID);
    assert.equal(preview.json.remote.code, "verified_missing");
    assert.equal(preview.json.payloadPreview.sku, "8096");
    assert.equal(product.price, STORE_PRICE);
    assert.equal(preview.json.payloadPreview.price, GINI_SELLING_PRICE);
    assert.equal(preview.json.payloadPreview.quantity, 13);
    assert.equal(preview.json.payloadPreview.category_id, 16);
    assert.equal(preview.json.payloadPreview.subcategory_id, 88);
    assert.equal(preview.json.payloadPreview.is_visible, 0);
    assert.equal(preview.json.payloadPreview.images.length, 1);
    assert.equal(preview.json.payloadPreview.security_stock, GINI_SAFETY_STOCK);
    assert.equal(preview.json.payloadPreview.name.trim().length > 0, true);
    assert.equal(preview.json.payloadPreview.description.trim().length > 0, true);
    assert.equal(preview.json.writesEnabled, false);
    assert.equal(preview.json.sentToGini, 0);
    assert.equal(calls.every((item) => item.method === "GET"), true);
    assert.equal(preview.raw.includes(SECRET), false);
    assert.equal(preview.raw.includes(CLIENT_ID), false);
    assert.equal(await GiniSyncSendState.countDocuments({}), 0);
  });

  it("blocks a historical SKU and HB-632 even when the remote search is empty", async () => {
    const historical = await makeProduct({ itemCode: "HA0449" });
    const syncOne = await makeProduct({ itemCode: "HB-632" });
    const first = await previewOf(historical);
    const second = await previewOf(syncOne);
    assert.equal(first.status, 409);
    assert.equal(first.json.code, "create_pilot_refused");
    assert.equal(second.status, 409);
    assert.equal(second.json.code, "create_pilot_refused");
    enableSkuGates();
    const sent = await sendOf(historical, "missing-token");
    assert.equal(sent.status, 409);
    assert.equal(sent.json.code, "create_pilot_refused");
    assert.equal(posts().length, 0);
    assert.equal(calls.some((item) => item.url.includes("/products")), false);
  });

  it("rejects a different SKU, product id, merchant, or incomplete remote read", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const other = await makeProduct({ itemCode: "OTHER-SKU" });
    const conflict = await previewOf(product, "OTHER-SKU");
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, "create_pilot_refused");
    const wrongSku = await previewOf(product, "11820");
    assert.equal(wrongSku.status, 409);
    assert.equal(wrongSku.json.code, "create_pilot_refused");
    const wrongId = await call("POST", "/api/admin/platforms/gini/sku-create/preview", {
      body: { sku: CANDIDATE_SKU, productId: String(other._id) },
    });
    assert.equal(wrongId.status, 409);
    assert.equal(wrongId.json.code, "create_pilot_refused");
    assert.equal(calls.some((item) => item.url.includes("/products")), false);
    await Product.deleteMany({});
    calls = [];
    const renamed = await makeProduct({ _id: CANDIDATE_ID, itemCode: "NOT-8096" });
    const identity = await previewOf(renamed, CANDIDATE_SKU);
    assert.equal(identity.status, 409);
    assert.equal(identity.json.code, "sku_identity_conflict");
    assert.equal(calls.some((item) => item.url.includes("/products")), false);
    await Product.deleteMany({});
    calls = [];
    const approved = await makeProduct({ _id: CANDIDATE_ID });

    remoteMode = "incomplete";
    const unfinished = await previewOf(approved);
    assert.equal(unfinished.json.canCreate, false);
    assert.equal(unfinished.json.code, "search_pagination_incomplete");
    remoteMode = "rate";
    assert.equal((await previewOf(approved)).json.code, "rate_limited");
    remoteMode = "server";
    assert.equal((await previewOf(approved)).json.code, "gini_lookup_failed");
    remoteMode = "duplicate";
    assert.equal((await previewOf(approved)).json.code, "duplicate_remote_sku");
    remoteMode = "exists";
    assert.equal((await previewOf(approved)).json.code, "existing_gini_product");
    remoteMode = "auth";
    assert.equal((await previewOf(approved)).json.code, "gini_access_forbidden");
    assert.equal(posts().length, 0);

    remoteMode = "missing";
    calls = [];
    const preview = await previewOf(approved);
    assert.equal(preview.json.canCreate, true);
    await stageOperator(approved);
    remoteMode = "incomplete";
    enableSkuGates();
    const sent = await sendOf(approved, preview.json.previewToken, { restage: false });
    assert.equal(sent.status, 409);
    assert.equal(sent.json.code, "search_pagination_incomplete");
    assert.equal(posts().length, 0);
  });

  it("keeps the SKU gates independent and refuses a stale preview or a count other than one", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const preview = await previewOf(product);
    const blocked = await sendOf(product, preview.json.previewToken, { http: true });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "create_operator_required");
    process.env.GINI_SKU_CREATE_WRITES_ENABLED = "true";
    process.env.GINI_ALLOW_LIVE_SKU_CREATE = "true";
    allowPost = true;
    assert.equal((await sendOf(product, preview.json.previewToken)).json.code, "create_gates_must_stay_off");
    delete process.env.GINI_SKU_CREATE_WRITES_ENABLED;
    delete process.env.GINI_ALLOW_LIVE_SKU_CREATE;
    enableSkuGates();
    process.env.GINI_BULK_WRITES_ENABLED = "true";
    process.env.GINI_ALLOW_LIVE_BULK_WRITES = "true";
    assert.equal((await sendOf(product, preview.json.previewToken)).json.code, "existing_write_gates_must_stay_off");
    delete process.env.GINI_BULK_WRITES_ENABLED;
    delete process.env.GINI_ALLOW_LIVE_BULK_WRITES;
    assert.equal((await sendOf(product, preview.json.previewToken, { confirm: false })).json.code, "create_operator_required");
    assert.equal((await sendOf(product, preview.json.previewToken, { expectedCount: 2 })).json.code, "create_operator_required");
    const staged = await stageOperator(product);
    assert.equal(staged.json.ok, true);
    await Product.updateOne({ _id: product._id }, { $set: { "name.en": "Renamed Cable" } });
    const stale = await sendOf(product, preview.json.previewToken, { restage: false });
    assert.equal(stale.json.code, "stale_preview");
    assert.equal(posts().length, 0);
    assert.equal(await GiniSyncSendState.countDocuments({}), 0);
  });

  it("creates only the confirmed SKU after a matching live GET and does not retry a lost response", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const preview = await previewOf(product);
    enableSkuGates();
    remoteMode = "lost";
    const lost = await sendOf(product, preview.json.previewToken, { limit: 25 });
    assert.equal(lost.status, 409);
    assert.equal(lost.json.code, "sku_create_uncertain");
    assert.equal(posts().length, 1);
    assert.equal(await GiniSyncSendState.countDocuments({}), 0);
    assert.equal((await GiniSkuCreateAttempt.findOne({ sku: CANDIDATE_SKU }).lean()).status, "uncertain");
    remoteMode = "missing";
    clearGates();
    const freshAfterLoss = await previewOf(product);
    enableSkuGates();
    const retried = await sendOf(product, freshAfterLoss.json.previewToken);
    assert.equal(retried.status, 409);
    assert.equal(retried.json.code, "sku_create_uncertain");
    assert.equal(posts().length, 1);

    await GiniSkuCreateAttempt.deleteMany({});
    await GiniSkuCreatePreview.deleteMany({});
    calls = [];
    liveProduct = null;
    remoteMode = "missing";
    allowPost = false;
    resetSkuCreateOperator();
    const again = await previewOf(product);
    remoteMode = "mismatch";
    enableSkuGates();
    const mismatched = await sendOf(product, again.json.previewToken);
    assert.equal(mismatched.json.code, "create_confirmation_mismatch");
    assert.equal(await GiniSyncSendState.countDocuments({}), 0);
    assert.equal(posts().length, 1);

    await GiniSkuCreateAttempt.deleteMany({});
    await GiniSkuCreatePreview.deleteMany({});
    calls = [];
    liveProduct = null;
    remoteMode = "missing";
    clearGates();
    const ready = await previewOf(product);
    remoteMode = "missing";
    enableSkuGates();
    const created = await sendOf(product, ready.json.previewToken, { limit: 25 });
    assert.equal(created.status, 200);
    assert.equal(created.json.ok, true);
    assert.equal(created.json.productCount, 1);
    assert.equal(created.json.sku, CANDIDATE_SKU);
    assert.equal(created.json.productId, CANDIDATE_ID);
    assert.equal(created.json.giniProductId, "9001");
    assert.equal(created.json.sentToGini, 1);
    assert.equal(posts().length, 1);
    assert.equal(postedSku(posts()[0].options), CANDIDATE_SKU);
    assert.equal(formField(posts()[0].options, "is_visible"), "0");
    assert.equal(formField(posts()[0].options, "price"), String(GINI_SELLING_PRICE));
    assert.equal(formField(posts()[0].options, "quantity"), "13");
    assert.equal(posts()[0].options.headers["X-SIGNATURE-VERSION"], "2");
    const multipartBody = await canonicalMultipartBody(posts()[0].options.body);
    const signed = signGiniRequest({
      method: "POST",
      path: GINI_PRODUCTS_PATH,
      query: "",
      body: multipartBody,
      timestamp: posts()[0].options.headers["X-TIMESTAMP"],
      clientSecret: SECRET,
    });
    assert.equal(posts()[0].options.headers["X-SIGNATURE"], signed.signature);
    assert.match(signed.body, /images%5B0%5D=/);
    assert.equal(signed.body.includes("images%5B%5D"), false);
    assert.equal(created.raw.includes(signed.signature), false);
    assert.equal(formField(posts()[0].options, "category_id"), "16");
    assert.equal(formField(posts()[0].options, "subcategory_id"), "88");
    assert.equal(formField(posts()[0].options, "security_stock"), String(GINI_SAFETY_STOCK));
    assert.equal(formField(posts()[0].options, "name").trim().length > 0, true);
    assert.equal(formField(posts()[0].options, "description").trim().length > 0, true);
    assert.equal(formCount(posts()[0].options, "images[]"), 1);
    assert.equal(formField(posts()[0].options, "sku"), ready.json.payloadPreview.sku);
    assert.equal(Number(formField(posts()[0].options, "price")), ready.json.payloadPreview.price);
    assert.equal(Number(formField(posts()[0].options, "quantity")), ready.json.payloadPreview.quantity);
    assert.equal(Number(formField(posts()[0].options, "category_id")), ready.json.payloadPreview.category_id);
    assert.equal(Number(formField(posts()[0].options, "subcategory_id")), ready.json.payloadPreview.subcategory_id);
    assert.equal(formField(posts()[0].options, "is_visible"), String(ready.json.payloadPreview.is_visible));
    assert.equal(posts().length, 1);
    const saved = await GiniSyncSendState.findOne({ sku: CANDIDATE_SKU }).lean();
    assert.equal(saved.giniProductId, "9001");
    assert.equal(saved.productId, CANDIDATE_ID);
    assert.equal((await GiniSkuCreateAttempt.findOne({ sku: CANDIDATE_SKU }).lean()).status, "confirmed");
    assert.equal(created.raw.includes(SECRET), false);
    assert.equal(created.raw.includes(CLIENT_ID), false);
    const duplicate = await sendOf(product, ready.json.previewToken);
    assert.equal(duplicate.status, 409);
    assert.equal(["existing_gini_product", "create_permit_closed", "confirmed_send_exists"].includes(duplicate.json.code), true);
    assert.equal(posts().length, 1);
    assert.equal(await GiniSyncSendState.countDocuments({}), 1);
  });

  it("allows only one of two concurrent sends to post", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const preview = await stageOperator(product);
    assert.equal(preview.json.ok, true);
    enableSkuGates();
    const [first, second] = await Promise.all([
      sendOf(product, "", { restage: false }),
      sendOf(product, "", { restage: false }),
    ]);
    const outcomes = [first, second];
    assert.equal(outcomes.filter((item) => item.json.ok === true).length, 1);
    assert.equal(posts().length, 1);
    assert.equal(await GiniSyncSendState.countDocuments({ sku: CANDIDATE_SKU }), 1);
    assert.equal(outcomes.some((item) => item.raw.includes(SECRET)), false);
  });

  it("enforces one POST when two different preview tokens target the same SKU", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const firstPreview = await previewOf(product);
    const secondPreview = await previewOf(product);
    assert.equal(firstPreview.json.canCreate, true);
    assert.equal(secondPreview.json.canCreate, true);
    assert.notEqual(firstPreview.json.previewToken, secondPreview.json.previewToken);
    const httpSend = await sendOf(product, firstPreview.json.previewToken, { http: true });
    assert.equal(httpSend.json.code, "create_operator_required");
    assert.equal(posts().length, 0);
    const staged = await stageOperator(product);
    assert.equal(staged.json.ok, true);
    const repeated = await stageOperator(product);
    assert.equal(repeated.json.code, "preview_already_issued");
    enableSkuGates();
    calls = [];
    const [first, second] = await Promise.all([
      sendOf(product, "", { restage: false }),
      sendOf(product, "", { restage: false }),
    ]);
    assert.equal([first, second].filter((item) => item.json.ok === true).length, 1);
    assert.equal(posts().length, 1);
    assert.equal(postedSku(posts()[0].options), CANDIDATE_SKU);
    assert.equal(await GiniSyncSendState.countDocuments({ sku: CANDIDATE_SKU }), 1);
    const blocked = [first, second].find((item) => item.json.ok !== true);
    assert.equal(blocked.status, 409);
    assert.equal(["sku_create_in_progress", "create_in_progress", "existing_gini_product", "confirmed_send_exists", "create_permit_closed"].includes(blocked.json.code), true);
  });

  it("refuses an expired preview and a send when the lock indexes are missing", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const staged = await stageOperator(product);
    assert.equal(staged.json.ok, true);
    const bound = await GiniSkuCreatePreview.findOne({ consumedAt: null }).sort({ createdAt: -1 });
    await GiniSkuCreatePreview.updateOne({ _id: bound._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    enableSkuGates();
    const expired = await sendOf(product, "", { restage: false });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.code, "preview_expired");
    assert.equal(posts().length, 0);

    resetSkuCreateOperator();
    const fresh = await stageOperator(product);
    assert.equal(fresh.json.ok, true);
    const indexes = await GiniSkuCreateAttempt.collection.indexes();
    const names = indexes
      .filter((index) => index.unique === true && ["skuKey", "productId"].includes(Object.keys(index.key || {})[0]))
      .map((index) => index.name);
    assert.equal(names.length >= 2, true);
    for (const name of names) await GiniSkuCreateAttempt.collection.dropIndex(name);
    assert.equal(await giniSkuCreateAttemptIndexesEnforced(), false);
    calls = [];
    try {
      const missing = await sendOf(product, "", { restage: false });
      assert.equal(missing.status, 409);
      assert.equal(missing.json.code, "sku_create_indexes_unavailable");
      assert.equal(posts().length, 0);
    } finally {
      await GiniSkuCreateAttempt.createIndexes();
      assert.equal(await giniSkuCreateAttemptIndexesEnforced(), true);
    }
  });

  it("does not store a preview or send a create when the preview indexes are missing", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const indexes = await GiniSkuCreatePreview.collection.indexes();
    const names = indexes
      .filter((index) => ["token", "productId", "expiresAt"].includes(Object.keys(index.key || {})[0]))
      .map((index) => index.name);
    assert.equal(names.length >= 3, true);
    for (const name of names) await GiniSkuCreatePreview.collection.dropIndex(name);
    assert.equal(await giniSkuCreatePreviewIndexesEnforced(), false);
    calls = [];
    try {
      const preview = await previewOf(product);
      assert.equal(preview.status, 409);
      assert.equal(preview.json.code, "sku_create_preview_indexes_unavailable");
      assert.equal(posts().length, 0);
      assert.equal(await GiniSkuCreatePreview.countDocuments({ productId: String(product._id) }), 0);
      enableSkuGates();
      const sent = await sendOf(product, "missing-preview-indexes");
      assert.equal(sent.status, 409);
      assert.equal(sent.json.code, "sku_create_preview_indexes_unavailable");
      assert.equal(posts().length, 0);
      assert.equal(await GiniSkuCreateAttempt.countDocuments({ productId: String(product._id) }), 0);
    } finally {
      await GiniSkuCreatePreview.createIndexes();
      assert.equal(await giniSkuCreatePreviewIndexesEnforced(), true);
    }
  });

  it("rejects pinned mismatches and every other write gate before create", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    process.env.ELRYAN_ALLOW_LIVE_PRODUCT_WRITES = "true";
    const gated = await previewOf(product);
    assert.equal(gated.status, 409);
    assert.equal(gated.json.code, "existing_write_gates_must_stay_off");
    assert.equal(calls.some((item) => item.url.includes("/products")), false);
    delete process.env.ELRYAN_ALLOW_LIVE_PRODUCT_WRITES;

    const preview = await previewOf(product);
    assert.equal(preview.json.canCreate, true);
    enableSkuGates();
    for (const name of [
      "GINI_UPDATE_WRITES_ENABLED",
      "GINI_IMAGE_WRITES_ENABLED",
      "GINI_RESYNC_WRITES_ENABLED",
      "GINI_SYNC_ONE_WRITES_ENABLED",
      "GINI_UNIFIED_SYNC_WRITES_ENABLED",
      "GINI_VARIANT_SYNC_WRITES_ENABLED",
      "GINI_VARIANT_STOCK_PATCH_ENABLED",
      "GINI_VARIANT_TEST_WRITES_ENABLED",
      "GINI_VARIANT_OWNERSHIP_SAVE_ENABLED",
      "ELRYAN_PRODUCT_WRITES_ENABLED",
    ]) {
      process.env[name] = "true";
      calls = [];
      const blocked = await sendOf(product, preview.json.previewToken);
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.code, "existing_write_gates_must_stay_off");
      assert.equal(posts().length, 0);
      delete process.env[name];
    }

    async function expectMismatch(overrides) {
      await Product.deleteMany({});
      calls = [];
      clearGates();
      const mismatched = await makeProduct({ _id: CANDIDATE_ID, ...overrides });
      const refused = await previewOf(mismatched);
      assert.equal(refused.status, 409);
      assert.equal(refused.json.code, "create_pilot_mismatch");
      assert.equal(posts().length, 0);
      assert.equal(calls.some((item) => item.url.includes("/products")), false);
    }
    await expectMismatch({ price: 2000 });
    await expectMismatch({ variants: simpleVariant(10) });
    await expectMismatch({ variants: simpleVariant(13, []) });
    await expectMismatch({
      variants: simpleVariant(13, [
        { url: "/uploads/products/patch.webp", isMain: true },
        { url: "/uploads/products/other.webp", isMain: false },
      ]),
    });

    await Product.deleteMany({});
    calls = [];
    const owner = await makeProduct({ _id: CANDIDATE_ID });
    await makeProduct({ itemCode: CANDIDATE_SKU });
    const ambiguous = await previewOf(owner);
    assert.equal(ambiguous.status, 409);
    assert.equal(ambiguous.json.code, "create_pilot_mismatch");
    assert.equal(calls.some((item) => item.url.includes("/products")), false);

    await Product.deleteMany({});
    const mapped = await makeProduct({ _id: CANDIDATE_ID });
    try {
      await PlatformTaxonomyConfig.updateOne(
        { partner: "gini" },
        { $set: { "values.categoryId": "16", "values.subcategoryId": "21" } }
      );
      calls = [];
      const subcategory = await previewOf(mapped);
      assert.equal(subcategory.status, 409);
      assert.equal(subcategory.json.code, "create_pilot_mismatch");
      assert.equal(calls.some((item) => item.url.includes("/products")), false);
      await PlatformTaxonomyConfig.updateOne(
        { partner: "gini" },
        { $set: { "values.categoryId": "9", "values.subcategoryId": "88" } }
      );
      calls = [];
      const category = await previewOf(mapped);
      assert.equal(category.status, 409);
      assert.equal(category.json.code, "create_pilot_mismatch");
      assert.equal(posts().length, 0);
    } finally {
      await PlatformTaxonomyConfig.updateOne(
        { partner: "gini" },
        { $set: { "values.categoryId": "16", "values.subcategoryId": "88" } }
      );
    }
  });

  it("does not send a second create when the follow-up is uncertain or the image count is unverified", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    for (const [mode, code] of [
      ["no-image", "create_image_unverified"],
      ["bad-price", "create_confirmation_mismatch"],
      ["string-price", "create_confirmation_mismatch"],
      ["stock-alias", "create_confirmation_mismatch"],
      ["visible", "create_confirmation_mismatch"],
      ["confirm-error", "sku_create_uncertain"],
    ]) {
      await GiniSkuCreateAttempt.deleteMany({});
      await GiniSkuCreatePreview.deleteMany({});
      await GiniSyncSendState.deleteMany({});
      calls = [];
      liveProduct = null;
      remoteMode = "missing";
      clearGates();
      const preview = await previewOf(product);
      assert.equal(preview.json.canCreate, true, mode);
      enableSkuGates();
      remoteMode = mode;
      const sent = await sendOf(product, preview.json.previewToken);
      assert.equal(sent.status, 409, mode);
      assert.equal(sent.json.code, code, mode);
      assert.equal(posts().length, 1, mode);
      assert.equal((await GiniSkuCreateAttempt.findOne({ sku: CANDIDATE_SKU }).lean()).status, "uncertain", mode);
      assert.equal(await GiniSyncSendState.countDocuments({}), 0);
      calls = [];
      liveProduct = null;
      remoteMode = "missing";
      resetSkuCreateOperator();
      const again = await previewOf(product);
      const replay = await sendOf(product, again.json.previewToken);
      assert.equal(replay.status, 409, mode);
      assert.equal(replay.json.code, "sku_create_uncertain", mode);
      assert.equal(posts().length, 0, mode);
    }
  });

  it("fails closed when commission no longer produces the approved Gini price", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    assert.equal(product.price, STORE_PRICE);
    await Commission.updateOne({ partner: "gini", scope: "all" }, { $set: { percentage: 30 } });
    calls = [];
    const changed = await previewOf(product);
    assert.equal(changed.status, 409);
    assert.equal(changed.json.code, "create_pilot_mismatch");
    assert.equal(posts().length, 0);
    assert.equal(calls.some((item) => item.url.includes("/products")), false);

    await Commission.deleteMany({ partner: "gini" });
    calls = [];
    const removed = await previewOf(product);
    assert.equal(removed.status, 409);
    assert.equal(removed.json.code, "create_pilot_mismatch");
    assert.equal(posts().length, 0);
    assert.equal(calls.some((item) => item.url.includes("/products")), false);
  });

  it("refuses SKU 11819 before any Gini read and leaves its uncertain attempt unchanged", async () => {
    const locked = await GiniSkuCreateAttempt.create({
      skuKey: LOCKED_SKU,
      productId: LOCKED_ID,
      sku: LOCKED_SKU,
      status: "uncertain",
      errorCode: "gini_create_failed",
      httpStatus: 401,
      giniProductId: "",
    });
    const requests = [
      { sku: LOCKED_SKU, productId: LOCKED_ID },
      { sku: " 11819 ", productId: CANDIDATE_ID },
      { sku: CANDIDATE_SKU, productId: "6AC61C73D59261FBDD385BEB" },
      { sku: LOCKED_SKU, productId: CANDIDATE_ID },
    ];
    for (const body of requests) {
      calls = [];
      const preview = await call("POST", "/api/admin/platforms/gini/sku-create/preview", { body });
      assert.equal(preview.status, 409);
      assert.equal(preview.json.code, "create_pilot_refused");
      assert.equal(calls.some((item) => item.url.includes("/products")), false);
      enableSkuGates();
      const sent = await call("POST", "/api/admin/platforms/gini/sku-create/send", {
        body: { ...body, confirm: true, expectedCount: 1, previewToken: "none" },
      });
      assert.equal(sent.status, 409);
      assert.equal(sent.json.code, "create_pilot_refused");
      assert.equal(posts().length, 0);
      clearGates();
    }
    const after = await GiniSkuCreateAttempt.findById(locked._id).lean();
    assert.equal(after.status, "uncertain");
    assert.equal(after.errorCode, "gini_create_failed");
    assert.equal(after.httpStatus, 401);
    assert.equal(after.giniProductId, "");
    assert.equal(after.skuKey, LOCKED_SKU);
    assert.equal(after.productId, LOCKED_ID);
  });

  it("rejects a duplicate lock and an unauthenticated send", async () => {
    await GiniSkuCreateAttempt.create({
      skuKey: LOCKED_SKU,
      productId: LOCKED_ID,
      sku: LOCKED_SKU,
      status: "uncertain",
      errorCode: "gini_create_failed",
      httpStatus: 401,
    });
    await assert.rejects(
      () =>
        GiniSkuCreateAttempt.create({
          skuKey: LOCKED_SKU,
          productId: "6aae476f023c0be610d48025",
          sku: LOCKED_SKU,
          status: "in_progress",
        }),
      (err) => err?.code === 11000
    );
    await assert.rejects(
      () =>
        GiniSkuCreateAttempt.create({
          skuKey: "other-sku",
          productId: LOCKED_ID,
          sku: "OTHER-SKU",
          status: "uncertain",
        }),
      (err) => err?.code === 11000
    );
    const hidden = await call("POST", "/api/admin/platforms/gini/sku-create/send", {
      auth: false,
      body: { sku: CANDIDATE_SKU, productId: CANDIDATE_ID, confirm: true, expectedCount: 1, previewToken: "none" },
    });
    assert.equal(hidden.status, 401);
    assert.equal(posts().length, 0);
  });

  it("previews with all 28 gates disabled and keeps the ten-minute single-use token", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    const preview = await previewOf(product);
    assert.equal(preview.json.canCreate, true);
    assert.equal(preview.json.sentToGini, 0);
    assert.equal(preview.json.writesEnabled, false);
    assert.equal(posts().length, 0);
    const expiresIn = new Date(preview.json.expiresAt).getTime() - Date.now();
    assert.equal(expiresIn > 9 * 60 * 1000 && expiresIn <= 10 * 60 * 1000, true);
    enableSkuGates();
    const created = await sendOf(product, preview.json.previewToken);
    assert.equal(created.json.ok, true);
    assert.equal(posts().length, 1);
    const stored = await GiniSkuCreatePreview.findOne({ consumedAt: { $ne: null } }).lean();
    assert.equal(stored.consumedAt instanceof Date, true);
    calls = [];
    const replay = await sendOf(product, preview.json.previewToken);
    assert.equal(posts().length, 0);
    assert.equal(replay.json.ok, false);
  });

  it("closes the single-use permit after 401, timeout, exception, and process loss", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    for (const [mode, code] of [
      ["post-401", "gini_create_failed"],
      ["post-timeout", "sku_create_uncertain"],
      ["post-exception", "sku_create_uncertain"],
    ]) {
      await GiniSkuCreateAttempt.deleteMany({});
      await GiniSkuCreatePreview.deleteMany({});
      await GiniSyncSendState.deleteMany({});
      calls = [];
      liveProduct = null;
      clearGates();
      armPilotControls();
      const preview = await previewOf(product);
      enableSkuGates();
      remoteMode = mode;
      const sent = await sendOf(product, preview.json.previewToken);
      assert.equal(sent.json.code, code, mode);
      assert.equal(posts().length, 1, mode);
      assert.equal(skuCreateAuthorizationOpen(), false, mode);
      assert.equal(sent.raw.includes(PREVIEW_PHRASE), false, mode);
      assert.equal(sent.raw.includes(CREATE_PHRASE), false, mode);
      assert.equal((await GiniSkuCreateAttempt.findOne({ sku: CANDIDATE_SKU }).lean()).status, "uncertain", mode);
      calls = [];
      remoteMode = "missing";
      const second = await sendOf(product, preview.json.previewToken);
      assert.equal(posts().length, 0, mode);
      assert.equal(second.json.code === "create_permit_closed" || second.json.code === "sku_create_uncertain" || second.json.code === "preview_required", true, mode);
    }
    resetSkuCreateOperator();
    const issued = issueSkuCreatePermit();
    assert.equal(skuCreatePermitOpen(issued.id), true);
    resetSkuCreatePermits();
    assert.equal(skuCreatePermitOpen(issued.id), false);
    await stageOperator(product);
    assert.equal(skuCreateAuthorizationOpen(), true);
    resetSkuCreateOperator();
    assert.equal(skuCreateAuthorizationOpen(), false);
    await GiniSkuCreateAttempt.deleteMany({});
    await GiniSkuCreatePreview.deleteMany({});
    calls = [];
    const preview = await previewOf(product);
    const interrupted = await sendOf(product, preview.json.previewToken, { http: true });
    assert.equal(interrupted.json.code, "create_operator_required");
    assert.equal(posts().length, 0);
  });

  it("requires maintenance, the IBSHER pause, and every non-create gate", async () => {
    const product = await makeProduct({ _id: CANDIDATE_ID });
    delete process.env.IBSHER_CATALOG_SYNC_PAUSED;
    process.env.BROWNSTORE_PAUSE_FILE = missingPauseFile;
    const paused = await previewOf(product);
    assert.equal(paused.json.code, "ibsher_pause_required");
    process.env.IBSHER_CATALOG_SYNC_PAUSED = "true";
    process.env.BROWNSTORE_MAINTENANCE_FILE = path.join(os.tmpdir(), `brownstore-missing-maintain-${process.pid}.on`);
    const maintained = await previewOf(product);
    assert.equal(maintained.json.code, "maintenance_required");
    armPilotControls();
    assert.equal(posts().length, 0);
    for (const name of ["GINI_KE20_PRICE_PATCH_ENABLED", "GINI_EI8888_PRICE_PATCH_ENABLED"]) {
      const preview = await previewOf(product);
      enableSkuGates();
      process.env[name] = "true";
      const blocked = await sendOf(product, preview.json.previewToken);
      assert.equal(blocked.json.code, "existing_write_gates_must_stay_off", name);
      assert.equal(posts().length, 0, name);
      delete process.env[name];
      await GiniSkuCreatePreview.deleteMany({});
    }
    assert.equal(NON_CREATE_GATE_NAMES.length, 26);
  });
});
