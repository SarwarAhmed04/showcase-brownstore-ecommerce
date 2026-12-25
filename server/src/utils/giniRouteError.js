import { GiniClientError } from "../services/giniClient.js";
import { retryAtIso } from "./giniRetry.js";

export function giniRouteErrorBody(err, fallback) {
  const retryAfter = err?.retryAfter ? String(err.retryAfter) : "";
  const retryAt = err?.retryAt || retryAtIso(err) || "";
  return {
    message: err?.message || fallback,
    code: err?.code || undefined,
    ...(retryAfter ? { retryAfter } : {}),
    ...(retryAt ? { retryAt } : {}),
  };
}

export function sendGiniRouteError(res, err, fallback, logLabel) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json(giniRouteErrorBody(err, fallback));
  }
  const status = Number(err?.status) || 500;
  if (status >= 500 && logLabel) console.error(logLabel);
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
  });
}
