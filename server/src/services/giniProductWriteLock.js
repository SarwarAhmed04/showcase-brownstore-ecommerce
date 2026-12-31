import { GiniClientError } from "./giniClient.js";
import { GiniProductWriteLock } from "../models/GiniProductWriteLock.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";

const DEFAULT_LOCK_MS = 5 * 60 * 1000;
let LOCK_MS = DEFAULT_LOCK_MS;

export function setGiniProductWriteLockMs(value) {
  const next = Number(value);
  LOCK_MS = Number.isFinite(next) && next > 0 ? next : DEFAULT_LOCK_MS;
}

export function giniProductWriteLockMs() {
  return LOCK_MS;
}

function fail(message, status = 409, code = "") {
  throw new GiniClientError(message, { status, code });
}

export async function acquireGiniProductWriteLock({
  merchantId,
  brownstoreProductId,
  sku = "",
  owner,
  jobId = "",
} = {}) {
  const merchant = String(merchantId || "").trim();
  const productId = String(brownstoreProductId || "").trim();
  const lockOwner = String(owner || "").trim();
  if (!merchant || !productId || !lockOwner) {
    fail("A product write lock requires merchant, product, and owner.", 400, "invalid_lock");
  }
  const skuNormalized = normalizeGiniSku(sku);
  const now = new Date();
  await GiniProductWriteLock.deleteMany({
    merchantId: merchant,
    brownstoreProductId: productId,
    expiresAt: { $lte: now },
  });
  if (skuNormalized) {
    await GiniProductWriteLock.deleteMany({
      merchantId: merchant,
      skuNormalized,
      expiresAt: { $lte: now },
    });
  }
  const existing = await GiniProductWriteLock.findOne({ merchantId: merchant, brownstoreProductId: productId });
  if (existing) {
    if (existing.owner === lockOwner) {
      existing.expiresAt = new Date(Date.now() + LOCK_MS);
      existing.sku = sku || existing.sku;
      existing.skuNormalized = skuNormalized || existing.skuNormalized;
      existing.jobId = jobId || existing.jobId;
      try {
        await existing.save();
      } catch (err) {
        if (err?.code === 11000) {
          fail("This product or SKU is already being written by another Gini workflow.", 409, "concurrent_write");
        }
        throw err;
      }
      existing.created = false;
      return existing;
    }
    fail("This product is already being written by another Gini workflow.", 409, "concurrent_write");
  }
  try {
    const created = await GiniProductWriteLock.create({
      merchantId: merchant,
      brownstoreProductId: productId,
      sku: String(sku || ""),
      skuNormalized,
      owner: lockOwner,
      jobId: String(jobId || ""),
      status: "held",
      expiresAt: new Date(Date.now() + LOCK_MS),
    });
    created.created = true;
    return created;
  } catch (err) {
    if (err?.code === 11000) {
      fail("This product or SKU is already being written by another Gini workflow.", 409, "concurrent_write");
    }
    throw err;
  }
}

export async function heartbeatGiniProductWriteLock({ merchantId, brownstoreProductId, owner } = {}) {
  const merchant = String(merchantId || "").trim();
  const productId = String(brownstoreProductId || "").trim();
  const lockOwner = String(owner || "").trim();
  if (!merchant || !productId || !lockOwner) {
    fail("Product write lock ownership was lost.", 409, "lost_lock_ownership");
  }
  const updated = await GiniProductWriteLock.findOneAndUpdate(
    {
      merchantId: merchant,
      brownstoreProductId: productId,
      owner: lockOwner,
      expiresAt: { $gt: new Date() },
    },
    { $set: { expiresAt: new Date(Date.now() + LOCK_MS) } },
    { new: true }
  );
  if (!updated) fail("Product write lock ownership was lost.", 409, "lost_lock_ownership");
  return updated;
}

export async function releaseGiniProductWriteLock({ merchantId, brownstoreProductId, owner } = {}) {
  const filter = {
    merchantId: String(merchantId || "").trim(),
    brownstoreProductId: String(brownstoreProductId || "").trim(),
  };
  if (owner) filter.owner = String(owner);
  if (!filter.merchantId || !filter.brownstoreProductId) return;
  await GiniProductWriteLock.deleteOne(filter);
}

export async function resetGiniProductWriteLocks() {
  await GiniProductWriteLock.deleteMany({});
}
