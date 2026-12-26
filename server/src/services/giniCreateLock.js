import { GiniClientError } from "./giniClient.js";
import { GiniSyncOneCreateLock } from "../models/GiniSyncOneCreateLock.js";

const DEFAULT_CREATE_LOCK_MS = 2 * 60 * 1000;
let createLockMs = DEFAULT_CREATE_LOCK_MS;

function fail(message, status = 409, code = "") {
  throw new GiniClientError(message, { status, code });
}

export function setGiniCreateLockMs(value) {
  const next = Number(value);
  createLockMs = Number.isFinite(next) && next > 0 ? next : DEFAULT_CREATE_LOCK_MS;
}

export function giniCreateLockMs() {
  return createLockMs;
}

export async function acquireGiniCreateLock({ merchantId, sku, previewId = "", idempotencyKey = "", owner = "" } = {}) {
  const merchant = String(merchantId || "").trim();
  const key = String(sku || "").trim();
  if (!merchant || !key) fail("A create lock requires merchant and SKU.", 400, "invalid_lock");
  const now = new Date();
  await GiniSyncOneCreateLock.deleteMany({ merchantId: merchant, sku: key, expiresAt: { $lte: now } });
  const existing = await GiniSyncOneCreateLock.findOne({ merchantId: merchant, sku: key });
  if (existing) {
    if (owner && existing.owner && existing.owner === owner) {
      existing.expiresAt = new Date(Date.now() + createLockMs);
      existing.previewId = previewId || existing.previewId;
      existing.idempotencyKey = idempotencyKey || existing.idempotencyKey;
      await existing.save();
      return existing;
    }
    fail("A create for this SKU is already in progress.", 409, "concurrent_create");
  }
  try {
    return await GiniSyncOneCreateLock.create({
      merchantId: merchant,
      sku: key,
      previewId,
      idempotencyKey,
      owner: String(owner || ""),
      status: "creating",
      expiresAt: new Date(Date.now() + createLockMs),
    });
  } catch (err) {
    if (err?.code === 11000) fail("A create for this SKU is already in progress.", 409, "concurrent_create");
    throw err;
  }
}

export async function heartbeatGiniCreateLock({ merchantId, sku, owner } = {}) {
  const merchant = String(merchantId || "").trim();
  const key = String(sku || "").trim();
  const lockOwner = String(owner || "").trim();
  if (!merchant || !key || !lockOwner) return null;
  const existing = await GiniSyncOneCreateLock.findOne({ merchantId: merchant, sku: key }).lean();
  if (!existing) return null;
  if (existing.expiresAt && new Date(existing.expiresAt).getTime() <= Date.now()) {
    fail("Create lock ownership was lost.", 409, "lost_lock_ownership");
  }
  if (existing.owner && existing.owner !== lockOwner) {
    fail("Create lock ownership was lost.", 409, "lost_lock_ownership");
  }
  const updated = await GiniSyncOneCreateLock.findOneAndUpdate(
    {
      merchantId: merchant,
      sku: key,
      expiresAt: { $gt: new Date() },
      $or: [{ owner: lockOwner }, { owner: "" }, { owner: { $exists: false } }],
    },
    { $set: { expiresAt: new Date(Date.now() + createLockMs), owner: lockOwner } },
    { new: true }
  );
  if (!updated) fail("Create lock ownership was lost.", 409, "lost_lock_ownership");
  return updated;
}

export async function releaseGiniCreateLock({ merchantId, sku, owner = "" } = {}) {
  const filter = {
    merchantId: String(merchantId || "").trim(),
    sku: String(sku || "").trim(),
  };
  if (!filter.merchantId || !filter.sku) return;
  if (owner) filter.owner = String(owner);
  await GiniSyncOneCreateLock.deleteOne(filter);
}
