import { parseRetryAfterMs } from "../utils/giniRetry.js";

export const GINI_RATE_LIMIT_WINDOW_MS = 60 * 1000;
export const GINI_RATE_LIMIT_OBSERVATION_FRESH_MS = 55 * 1000;

export function isGiniRateLimited(err) {
  return err?.code === "rate_limited" || Number(err?.httpStatus) === 429;
}

export function estimatedGiniCallsForItem(item = {}) {
  return String(item.requestedAction || "").startsWith("READY_TO_CREATE") ? 10 : 8;
}

export function rateLimitCooldownMs(retryAfter) {
  const parsed = parseRetryAfterMs(retryAfter);
  if (parsed != null) return Math.max(parsed, 1000);
  return GINI_RATE_LIMIT_WINDOW_MS;
}

export function remainingQuotaInsufficient(remaining, needed) {
  if (remaining == null || remaining === "") return false;
  const value = Number(remaining);
  if (!Number.isFinite(value)) return false;
  return value < Number(needed || 0);
}

export function observationIsFresh(observedAt, now = Date.now()) {
  if (!observedAt) return false;
  const time = new Date(observedAt).getTime();
  return Number.isFinite(time) && now - time < GINI_RATE_LIMIT_OBSERVATION_FRESH_MS;
}

export function rethrowIfRateLimited(err) {
  if (isGiniRateLimited(err)) throw err;
}
