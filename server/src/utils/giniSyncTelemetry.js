const EMPTY = () => ({
  apiRequestCount: 0,
  readRequestCount: 0,
  writeRequestCount: 0,
  retryCount: 0,
  rateLimitCount: 0,
  retryAfterEvents: [],
  apiDurationMs: 0,
  imageDownloadMs: 0,
  imageCount: 0,
  lastRateLimitRemaining: "",
});

let active = null;

export function startGiniTelemetry() {
  active = EMPTY();
  return active;
}

export function currentGiniTelemetry() {
  return active;
}

export function stopGiniTelemetry() {
  const snapshot = active ? { ...active, retryAfterEvents: [...active.retryAfterEvents] } : EMPTY();
  active = null;
  return snapshot;
}

export function recordGiniApiCall({
  method = "GET",
  durationMs = 0,
  httpStatus = 0,
  rateLimitRemaining = "",
  retryAfter = "",
  retry = false,
} = {}) {
  if (!active) return;
  const verb = String(method || "GET").toUpperCase();
  active.apiRequestCount += 1;
  if (verb === "GET" || verb === "HEAD") active.readRequestCount += 1;
  else active.writeRequestCount += 1;
  active.apiDurationMs += Math.max(0, Number(durationMs) || 0);
  if (retry) active.retryCount += 1;
  if (Number(httpStatus) === 429) {
    active.rateLimitCount += 1;
    active.retryAfterEvents.push({
      retryAfter: String(retryAfter || ""),
      at: new Date().toISOString(),
    });
  }
  if (rateLimitRemaining !== "" && rateLimitRemaining != null) {
    active.lastRateLimitRemaining = String(rateLimitRemaining);
  }
}

export function recordGiniImageDownload(durationMs = 0) {
  if (!active) return;
  active.imageCount += 1;
  active.imageDownloadMs += Math.max(0, Number(durationMs) || 0);
}

export function recordGiniRetry() {
  if (!active) return;
  active.retryCount += 1;
}

export function recordGiniReadback(durationMs = 0) {
  if (!active) return;
  active.readbackDurationMs = (active.readbackDurationMs || 0) + Math.max(0, Number(durationMs) || 0);
}

export function remainingRateLimitLow(threshold = 2) {
  if (!active || active.lastRateLimitRemaining === "") return false;
  const remaining = Number(active.lastRateLimitRemaining);
  return Number.isFinite(remaining) && remaining <= threshold;
}
