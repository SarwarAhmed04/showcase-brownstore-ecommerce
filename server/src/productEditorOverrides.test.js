import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { adminRouter } from "./routes/admin.js";
import { upsertProducts } from "./routes/admin.js";
import { Product } from "./models/Product.js";
import { User } from "./models/User.js";
import { toAdminProduct } from "./utils/productView.js";
import { productVariants } from "./utils/giniSkuGroups.js";
import {
  buildOverridePatch,
  formFromProduct,
} from "../../client/src/lib/productEditorOverrides.js";

process.env.JWT_SECRET = process.env.JWT_SECRET || "product-editor-overrides-secret";

let memory;
let server;
let token;

function colorVariant({ id, sizeId, color, stock, image, ku = "", ar = "" }) {
  return {
    _id: id,
    color: { en: color, ku, ar },
    sku: `JR-PBF27-${color.toUpperCase()}`,
    images: [{ url: image, isMain: true }],
    sizes: [{ _id: sizeId, size: "One", sku: `JR-PBF27-${color.toUpperCase()}`, stockQuantity: stock }],
  };
}

function remoteItem(extra = {}) {
  return {
    _id: extra._id || "editor-source",
    itemCode: extra.itemCode || "JR-PBF27",
    name: { en: "Power Bank", ar: "بنك طاقة", ku: "پاوەر بانک" },
    description: { en: "Original description", ar: "", ku: "" },
    price: extra.price ?? 30000,
    discountPrice: 0,
    status: "published",
    isActive: true,
    createdBy: { _id: "vendor-a", name: "Brown Store" },
    variants: extra.variants || [
      colorVariant({
        id: "6afc4b74e4602921be320441",
        sizeId: "6afc4b74e4602921be320443",
        color: "Blue",
        stock: extra.blueStock ?? 10,
        image: extra.blueImage || "/uploads/products/blue.webp",
        ku: extra.blueKu || "",
        ar: extra.blueAr || "",
      }),
      colorVariant({
        id: "6afc4b74e4602921be320444",
        sizeId: "6afc4b74e4602921be320446",
        color: "Black",
        stock: extra.blackStock ?? 10,
        image: extra.blackImage || "/uploads/products/black.webp",
      }),
    ],
    updatedAt: extra.updatedAt || "2026-12-25T12:00:00.000Z",
  };
}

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

async function loadAdmin(ibsherId) {
  const stored = await Product.findOne({ ibsherId }).lean();
  return { stored, admin: toAdminProduct(stored) };
}

async function saveEditor(admin, form = formFromProduct(admin), baseline = formFromProduct(admin)) {
  const patch = buildOverridePatch(admin, form, { baseline });
  return call("PATCH", `/api/admin/products/${admin.id}`, { body: patch });
}

describe("Product Editor override comparison", { concurrency: 1, timeout: 120000 }, () => {
  before(async () => {
    memory = await MongoMemoryServer.create();
    await mongoose.connect(memory.getUri("brownstore-product-editor-overrides"));
    const user = await User.create({
      email: "product-editor@brownstore.test",
      passwordHash: "hash",
      role: "admin",
      isPrimary: true,
    });
    token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
    server = await listen(app());
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await memory.stop();
  });

  it("does not create overrides when saving without modifications", async () => {
    await upsertProducts([remoteItem({ _id: "save-clean" })], new Date());
    const { admin } = await loadAdmin("save-clean");
    const form = formFromProduct(admin);
    assert.equal(form.variants[0].colorText, "Blue");
    assert.equal(Boolean(form.variants[0].imageText), true);
    const saved = await saveEditor(admin, form);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const after = await Product.findOne({ ibsherId: "save-clean" }).lean();
    assert.equal(after.overrides.variants, null);
    assert.equal(after.overrides.stock, null);
    assert.equal(after.overrides.price, null);
    assert.equal(saved.json.product.stock, 20);
  });

  it("does not recreate overrides after Reset to source", async () => {
    await upsertProducts([remoteItem({ _id: "reset-clean" })], new Date());
    const first = await loadAdmin("reset-clean");
    await Product.updateOne(
      { ibsherId: "reset-clean" },
      { $set: { "overrides.stock": 12, "overrides.variants": first.stored.variants } }
    );
    const reset = await call("PATCH", `/api/admin/products/${first.admin.id}`, {
      body: { reset: ["stock", "variants", "price", "name"] },
    });
    assert.equal(reset.status, 200);
    const saved = await saveEditor(reset.json.product);
    assert.equal(saved.status, 200);
    const after = await Product.findOne({ ibsherId: "reset-clean" }).lean();
    assert.equal(after.overrides.variants, null);
    assert.equal(after.overrides.stock, null);
  });

  it("does not create stock or variant overrides when editing an unrelated field", async () => {
    await upsertProducts([remoteItem({ _id: "unrelated" })], new Date());
    const { admin } = await loadAdmin("unrelated");
    const form = formFromProduct(admin);
    form.badge = "Editor note";
    const saved = await saveEditor(admin, form);
    assert.equal(saved.status, 200);
    const after = await Product.findOne({ ibsherId: "unrelated" }).lean();
    assert.equal(after.overrides.badge, "Editor note");
    assert.equal(after.overrides.variants, null);
    assert.equal(after.overrides.stock, null);
    assert.equal(after.overrides.price, null);
  });

  it("treats equivalent color translations and copied English labels as unchanged", async () => {
    await upsertProducts(
      [remoteItem({ _id: "colors", blueKu: "شین", blueAr: "أزرق" })],
      new Date()
    );
    const { admin } = await loadAdmin("colors");
    const form = formFromProduct(admin);
    form.variants[0].color = { en: "Blue", ku: "Blue", ar: "Blue" };
    const patch = buildOverridePatch(admin, form, { baseline: formFromProduct(admin) });
    assert.equal(patch.variants, null);

    const genuine = formFromProduct(admin);
    genuine.variants[0].colorText = "Navy";
    const changed = buildOverridePatch(admin, genuine, { baseline: formFromProduct(admin) });
    assert.equal(Array.isArray(changed.variants), true);
    assert.equal(changed.variants[0].color.en, "Navy");
    assert.equal(changed.variants[0].color.ku, "شین");
    assert.equal(changed.variants[0].color.ar, "أزرق");
    assert.equal(changed.variants[0]._id, "6afc4b74e4602921be320441");
  });

  it("treats equivalent source and local image URL representations as unchanged", async () => {
    await upsertProducts([remoteItem({ _id: "images" })], new Date());
    const { admin } = await loadAdmin("images");
    const form = formFromProduct(admin);
    form.variants[0].imageText = "https://cdn.ibsher.com/uploads/products/blue.webp";
    form.variants[1].imageText = "/uploads/products/black.webp";
    const patch = buildOverridePatch(admin, form, { baseline: formFromProduct({
      ...admin,
      variants: admin.variants.map((variant, index) => ({
        ...variant,
        images: [{ url: index === 0 ? "/api/media/uploads/products/blue.webp" : "/media/uploads/products/black.webp", isMain: true }],
      })),
    }) });
    const baseline = formFromProduct(admin);
    baseline.variants[0].imageText = "/uploads/products/blue.webp";
    const equivalent = buildOverridePatch(admin, form, { baseline });
    assert.equal(equivalent.variants, null);
    assert.equal(patch.variants, null);
  });

  it("ignores reordered variants and sizes when identities and values match", async () => {
    await upsertProducts([remoteItem({ _id: "reorder" })], new Date());
    const { admin } = await loadAdmin("reorder");
    const form = formFromProduct(admin);
    form.variants = [...form.variants].reverse();
    form.variants[0].sizes = [...form.variants[0].sizes].reverse();
    const patch = buildOverridePatch(admin, form, { baseline: formFromProduct(admin) });
    assert.equal(patch.variants, null);
    assert.equal(form.variants[1]._id, "6afc4b74e4602921be320441");
    assert.equal(form.variants[1].sizes[0]._id, "6afc4b74e4602921be320443");
  });

  it("preserves intentional variant overrides across an unchanged save", async () => {
    await upsertProducts([remoteItem({ _id: "intentional" })], new Date());
    const first = await loadAdmin("intentional");
    const overrideVariants = first.stored.variants.map((variant) => ({
      ...variant,
      sizes: variant.sizes.map((size) => ({
        ...size,
        stockQuantity: variant.color.en === "Blue" ? 8 : size.stockQuantity,
      })),
    }));
    await Product.updateOne(
      { ibsherId: "intentional" },
      { $set: { "overrides.variants": overrideVariants, "overrides.stock": 18 } }
    );
    const { admin } = await loadAdmin("intentional");
    assert.equal(admin.stock, 18);
    const saved = await saveEditor(admin);
    assert.equal(saved.status, 200);
    const after = await Product.findOne({ ibsherId: "intentional" }).lean();
    assert.equal(after.overrides.stock, 18);
    assert.equal(after.overrides.variants[0].sizes[0].stockQuantity, 8);
    assert.equal(productVariants(after)[0].sizes[0].stockQuantity, 8);
  });

  it("lets a later IBSHER stock import update effective stock after an unchanged save", async () => {
    await upsertProducts([remoteItem({ _id: "import-stock" })], new Date());
    const { admin } = await loadAdmin("import-stock");
    await saveEditor(admin);
    const later = remoteItem({ _id: "import-stock", blueStock: 9, updatedAt: "2026-12-25T13:00:00.000Z" });
    await upsertProducts([later], new Date("2026-12-25T13:00:00.000Z"));
    const after = await loadAdmin("import-stock");
    assert.equal(after.stored.overrides.variants, null);
    assert.equal(after.stored.overrides.stock, null);
    assert.equal(after.admin.stock, 19);
    assert.equal(after.admin.source.stock, 19);
    assert.equal(after.stored.variants[0]._id, "6afc4b74e4602921be320441");
    assert.equal(after.stored.variants[0].sizes[0]._id, "6afc4b74e4602921be320443");
  });

  it("lets a later IBSHER price import update effective price after an unchanged save", async () => {
    await upsertProducts([remoteItem({ _id: "import-price" })], new Date());
    const { admin } = await loadAdmin("import-price");
    await saveEditor(admin);
    await upsertProducts(
      [remoteItem({ _id: "import-price", price: 31000, updatedAt: "2026-12-25T13:05:00.000Z" })],
      new Date("2026-12-25T13:05:00.000Z")
    );
    const after = await loadAdmin("import-price");
    assert.equal(after.stored.overrides.price, null);
    assert.equal(after.admin.source.price, 31000);
    assert.equal(after.stored.price, 31000);
  });

  it("does not reintroduce stale stock or price after a concurrent source refresh", async () => {
    await upsertProducts([remoteItem({ _id: "concurrent" })], new Date());
    const opened = await loadAdmin("concurrent");
    const staleForm = formFromProduct(opened.admin);
    const baseline = formFromProduct(opened.admin);
    await upsertProducts(
      [remoteItem({ _id: "concurrent", blueStock: 9, price: 31000, updatedAt: "2026-12-25T13:10:00.000Z" })],
      new Date("2026-12-25T13:10:00.000Z")
    );
    const refreshed = await loadAdmin("concurrent");
    const saved = await saveEditor(refreshed.admin, staleForm, baseline);
    assert.equal(saved.status, 200);
    const after = await Product.findOne({ ibsherId: "concurrent" }).lean();
    assert.equal(after.overrides.variants, null);
    assert.equal(after.overrides.stock, null);
    assert.equal(after.overrides.price, null);
    assert.equal(saved.json.product.stock, 19);
    assert.equal(after.price, 31000);
  });

  it("still requires authentication for product edits", async () => {
    await upsertProducts([remoteItem({ _id: "auth-check" })], new Date());
    const { admin } = await loadAdmin("auth-check");
    const denied = await call("PATCH", `/api/admin/products/${admin.id}`, {
      auth: false,
      body: { badge: "nope" },
    });
    assert.equal(denied.status, 401);
  });
});
