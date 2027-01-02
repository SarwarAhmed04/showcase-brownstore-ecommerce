import { recordGiniRetry } from "./giniSyncTelemetry.js";

const MAX_READ_RETRIES = 3;
const MAX_WAIT_MS = 30000;
const BASE_BACKOFF_MS = 400;

let sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function setGiniRetrySleep(fn) {
  sleepImpl = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseRetryAfterMs(value, now = Date.now()) {
  if (value == null || value === "") return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.ceil(seconds * 1000);
  }
  const date = Date.parse(raw);
  if (!Number.isFinite(date)) return null;
  return Math.max(0, date - now);
}

export function retryWaitMs(err, attempt, now = Date.now()) {
  const retryAfterMs = parseRetryAfterMs(err?.retryAfter, now);
  if (retryAfterMs != null) return retryAfterMs;
  return BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1);
}

export function retryAtIso(err, now = Date.now()) {
  const waitMs = parseRetryAfterMs(err?.retryAfter, now);
  if (waitMs == null) return "";
  return new Date(now + waitMs).toISOString();
}

export function isRetryableGiniRead(err) {
  return ["rate_limited", "timeout", "network_error", "server_error", "edge_blocked"].includes(String(err?.code || ""));
}

export function isUncertainGiniWrite(err) {
  return (
    err?.code === "timeout" ||
    err?.classification === "timeout" ||
    err?.code === "rate_limited" ||
    err?.code === "edge_blocked" ||
    Number(err?.httpStatus) === 429 ||
    /timed out/i.test(err?.message || "")
  );
}

export async function claimReadyGiniPreview(previewId) {
  const { GiniSyncOnePreview } = await import("../models/GiniSyncOnePreview.js");
  const { GiniClientError } = await import("../services/giniClient.js");
  const claimed = await GiniSyncOnePreview.findOneAndUpdate(
    {
      _id: previewId,
      consumedAt: null,
      status: "ready_for_confirmation",
      expiresAt: { $gt: new Date() },
    },
    { $set: { status: "confirming" } },
    { new: true }
  );
  if (claimed) return claimed;
  const latest = await GiniSyncOnePreview.findById(previewId);
  if (!latest) {
    throw new GiniClientError("Preview was not found.", { status: 404, code: "missing_preview" });
  }
  if (latest.consumedAt) {
    throw new GiniClientError("This preview was already used.", { status: 409, code: "duplicate_submission" });
  }
  if (latest.expiresAt.getTime() <= Date.now()) {
    throw new GiniClientError("This preview has expired. Generate a new preview.", { status: 409, code: "expired_preview" });
  }
  throw new GiniClientError("This preview is not ready for confirmation.", { status: 409, code: "preview_not_ready" });
}

export async function releaseGiniPreviewClaim(preview) {
  if (!preview || preview.consumedAt || preview.status !== "confirming") return;
  preview.status = "ready_for_confirmation";
  await preview.save();
}

export async function expireGiniPreviewAfterLookupFailure(preview) {
  if (!preview) return;
  preview.status = "preview_only";
  preview.expiresAt = new Date(Date.now() - 1);
  await preview.save();
}

export function lookupFailureFields(err) {
  return {
    retryAfter: err?.retryAfter ? String(err.retryAfter) : "",
    retryAt: err?.retryAt || retryAtIso(err) || "",
  };
}

export async function waitForGiniRetry(err, attempt, sleepFn, maxWaitMs = MAX_WAIT_MS) {
  const waitMs = retryWaitMs(err, attempt);
  if (waitMs > maxWaitMs) return false;
  await sleepFn(waitMs);
  return true;
}

export async function withGiniReadRetry(fn, { maxRetries = MAX_READ_RETRIES, maxWaitMs = MAX_WAIT_MS } = {}) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      const waitMs = retryWaitMs(err, attempt);
      if (err && typeof err === "object") {
        err.retryAfterMs = parseRetryAfterMs(err.retryAfter);
        err.retryAt = retryAtIso(err);
      }
      if (!isRetryableGiniRead(err) || attempt > maxRetries || waitMs > maxWaitMs) {
        throw err;
      }
      recordGiniRetry();
      await sleepImpl(waitMs);
    }
  }
}
