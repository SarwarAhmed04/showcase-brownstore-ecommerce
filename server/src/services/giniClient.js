import crypto from "node:crypto";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { recordGiniApiCall } from "../utils/giniSyncTelemetry.js";

export const GINI_OFFICIAL_HOST = "https://merchant.gini.iq";
export const GINI_SIGNATURE_VERSION = "2";
export const GINI_DEFAULT_TIMEOUT_MS = 15000;
export const GINI_PING_PATH = "/api/v2.0/third-party/ping";
export const GINI_PROFILE_PATH = "/api/v2.0/third-party/profile";
export const GINI_PRODUCTS_PATH = "/api/v2.0/third-party/products";
export const GINI_ORDERS_PATH = "/api/v2.0/third-party/orders";
export const GINI_CATEGORIES_PATH = "/api/v2.0/third-party/categories";
export const GINI_ATTRIBUTES_PATH = "/api/v2.0/third-party/attributes";
export const GINI_PRODUCT_BRANDS_PATH = "/api/v2.0/third-party/product-brands";
export const GINI_USER_AGENT = "BrownStore-GiniClient/1.0";

const defaultGiniFetch = (...args) => globalThis.fetch(...args);
let fetchImpl = defaultGiniFetch;

/** @param {typeof fetch | null} fn Test helper. */
export function setGiniFetch(fn) {
  fetchImpl = typeof fn === "function" ? fn : defaultGiniFetch;
}

export function isGiniFetchMocked() {
  return fetchImpl !== defaultGiniFetch;
}

export class GiniClientError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "GiniClientError";
    this.status = Number(details.status) || 400;
    this.code = details.code || "";
    this.httpStatus = Number(details.httpStatus) || 0;
    this.classification = details.classification || "";
    if (details.details !== undefined) this.details = details.details;
  }
}

export function validateGiniBaseUrl(raw) {
  const value = String(raw || GINI_OFFICIAL_HOST).trim().replace(/\/+$/, "");
  if (!value) return { ok: false, message: "API Base URL is required." };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, message: "API Base URL is not a valid URL." };
  }
  if (url.protocol !== "https:") {
    return { ok: false, message: "API Base URL must use HTTPS." };
  }
  if (url.username || url.password) {
    return { ok: false, message: "API Base URL must not include credentials." };
  }
  if (url.hostname !== "merchant.gini.iq" || url.port) {
    return { ok: false, message: "API Base URL must be the official Gini host https://merchant.gini.iq." };
  }
  if (url.pathname && url.pathname !== "/") {
    return { ok: false, message: "API Base URL must be the official Gini host https://merchant.gini.iq." };
  }
  return { ok: true, baseUrl: GINI_OFFICIAL_HOST };
}

/**
 * HTML multipart form submission normalizes CR, LF, and CRLF to CRLF.
 * Signature Version 2 must sign the same field values that are transmitted.
 */
export function normalizeMultipartText(value) {
  return String(value ?? "").replace(/\r\n|\r|\n/g, "\r\n");
}

/** PHP rawurlencode / RFC 3986 percent-encoding used by the official Gini examples. */
export function rfc3986Encode(value) {
  return encodeURIComponent(String(value ?? ""))
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/~/g, "%7E");
}

function decodeQueryComponent(value) {
  try {
    return decodeURIComponent(String(value || "").replace(/\+/g, "%20"));
  } catch {
    return String(value || "").replace(/\+/g, " ");
  }
}

export function canonicalPairs(pairs) {
  const encoded = (Array.isArray(pairs) ? pairs : []).map(([key, value]) => [
    rfc3986Encode(key),
    rfc3986Encode(value),
  ]);
  encoded.sort((left, right) => {
    if (left[0] < right[0]) return -1;
    if (left[0] > right[0]) return 1;
    if (left[1] < right[1]) return -1;
    if (left[1] > right[1]) return 1;
    return 0;
  });
  return encoded.map(([key, value]) => `${key}=${value}`).join("&");
}

export function queryPairsFromSearch(search) {
  const raw = String(search || "").replace(/^\?/, "");
  if (!raw) return [];
  const pairs = [];
  for (const part of raw.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? "" : part.slice(eq + 1);
    pairs.push([decodeQueryComponent(key), decodeQueryComponent(value)]);
  }
  return pairs;
}

export function canonicalQuery(query) {
  if (query == null || query === "") return "";
  if (typeof query === "string") return canonicalPairs(queryPairsFromSearch(query));
  if (query instanceof URLSearchParams) return canonicalPairs([...query.entries()]);
  if (Array.isArray(query)) return canonicalPairs(query);
  if (typeof query === "object") {
    return canonicalPairs(
      Object.entries(query)
        .filter(([, value]) => value != null)
        .map(([key, value]) => [key, String(value)])
    );
  }
  return "";
}

export function buildGiniSigningString({ method, path, query = "", body = "", timestamp }) {
  const verb = String(method || "GET").toUpperCase();
  const requestPath = String(path || "");
  if (!requestPath.startsWith("/")) {
    throw new GiniClientError("Gini path must start with /", { code: "invalid_path" });
  }
  const canonical = canonicalQuery(query);
  const payload = body == null ? "" : String(body);
  const ts = String(timestamp || "");
  return `${verb}${requestPath}?${canonical}${payload}${ts}`;
}

export function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export function canonicalMultipartBody(fields = [], files = []) {
  const pairs = [];
  for (const [key, value] of fields) {
    if (value == null) continue;
    pairs.push([String(key), normalizeMultipartText(value)]);
  }
  files.forEach((file, index) => {
    const key = file.field || `images[${index}]`;
    pairs.push([key, sha256Hex(file.bytes)]);
  });
  return canonicalPairs(pairs);
}

export function signGiniRequest({ method, path, query = "", body = "", timestamp, clientSecret }) {
  const signingString = buildGiniSigningString({ method, path, query, body, timestamp });
  const signature = crypto
    .createHmac("sha256", String(clientSecret || ""))
    .update(signingString, "utf8")
    .digest("hex");
  return { signingString, signature, timestamp: String(timestamp) };
}

export function unixTimestampSeconds(now = Date.now()) {
  return String(Math.floor(Number(now) / 1000));
}

function assertTrustedUrl(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    throw new GiniClientError("Gini request URL is invalid.", { code: "invalid_url", status: 400 });
  }
  if (url.protocol !== "https:" || url.hostname !== "merchant.gini.iq" || url.port) {
    throw new GiniClientError("Gini requests are restricted to https://merchant.gini.iq.", {
      code: "untrusted_host",
      status: 400,
    });
  }
  return url;
}

export function joinGiniUrl(path, query) {
  const requestPath = String(path || "");
  if (!requestPath.startsWith("/")) {
    throw new GiniClientError("Gini path must start with /", { code: "invalid_path" });
  }
  const url = new URL(`${GINI_OFFICIAL_HOST}${requestPath}`);
  if (query && typeof query === "object" && !(query instanceof URLSearchParams) && !Array.isArray(query)) {
    for (const [key, value] of Object.entries(query)) {
      if (value == null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
  } else if (typeof query === "string" && query) {
    url.search = query.startsWith("?") ? query : `?${query}`;
  } else if (query instanceof URLSearchParams) {
    url.search = query.toString();
  }
  return assertTrustedUrl(url.toString()).toString();
}

function classifyGiniFailure({ httpStatus, errorText, contentType, timedOut, networkError }) {
  if (timedOut) {
    return {
      code: "timeout",
      classification: "timeout",
      message: "The Gini request timed out.",
    };
  }
  if (networkError) {
    return {
      code: "network_error",
      classification: "network_error",
      message: "Could not reach the Gini API.",
    };
  }
  const text = String(errorText || "");
  const html = /text\/html/i.test(contentType || "") || /<html/i.test(text);
  if (httpStatus === 429) {
    return { code: "rate_limited", classification: "rate_limited", message: "Gini rate limit reached. Try again shortly." };
  }
  if (httpStatus === 403 && html) {
    return {
      code: "edge_blocked",
      classification: "permission_denied",
      message: "The Gini edge blocked this request before it reached the API.",
    };
  }
  if (/invalid api key/i.test(text)) {
    return { code: "invalid_client_id", classification: "invalid_client_id", message: "Invalid API Client ID." };
  }
  if (/request expired/i.test(text)) {
    return { code: "expired_timestamp", classification: "expired_timestamp", message: "The Gini request timestamp expired." };
  }
  if (/request already used/i.test(text)) {
    return {
      code: "request_already_used",
      classification: "request_already_used",
      message: "This Gini write signature was already used.",
    };
  }
  if (/invalid signature/i.test(text) || /signature version 1 is retired/i.test(text)) {
    return {
      code: "invalid_signature",
      classification: "invalid_signature",
      message: "Invalid Client Secret or request signature.",
    };
  }
  if (/client account is inactive/i.test(text) || httpStatus === 403) {
    return { code: "permission_denied", classification: "permission_denied", message: "Gini permission denied." };
  }
  if (httpStatus === 401) {
    return {
      code: "auth_failed",
      classification: "auth_failed",
      message: "Gini authentication failed.",
    };
  }
  if (httpStatus >= 500) {
    return {
      code: "server_error",
      classification: "server_error",
      message: "Gini returned an unexpected server error.",
    };
  }
  return {
    code: "request_failed",
    classification: "request_failed",
    message: "The Gini request failed.",
  };
}

async function parseResponse(response) {
  const text = await response.text();
  const contentType = String(response.headers?.get?.("content-type") || "");
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { text, json, contentType };
}

function headerValue(response, name) {
  try {
    return response.headers?.get?.(name) || response.headers?.get?.(name.toLowerCase()) || "";
  } catch {
    return "";
  }
}

function safeSignatureDiagnostics(json) {
  const diagnostics = json?.diagnostics;
  if (!diagnostics || typeof diagnostics !== "object") return undefined;
  const hints = Array.isArray(diagnostics.hints)
    ? diagnostics.hints.map((hint) => sanitizeGiniText(hint)).filter(Boolean).slice(0, 8)
    : [];
  return {
    signatureVersion: diagnostics.signature_version ?? null,
    signedMethod: sanitizeGiniText(diagnostics.signed_method || ""),
    signedPath: sanitizeGiniText(diagnostics.signed_path || ""),
    signedQuery: sanitizeGiniText(diagnostics.signed_query || ""),
    bodySigned: Boolean(diagnostics.body_signed),
    hints,
  };
}

export async function giniRequest({
  method = "GET",
  path,
  query,
  body,
  clientId,
  clientSecret,
  timeoutMs = GINI_DEFAULT_TIMEOUT_MS,
  timestamp,
} = {}) {
  const verb = String(method || "GET").toUpperCase();
  const validated = validateGiniBaseUrl(GINI_OFFICIAL_HOST);
  if (!validated.ok) {
    throw new GiniClientError(validated.message, { code: "invalid_base_url" });
  }
  if (!String(clientId || "").trim() || !String(clientSecret || "").trim()) {
    throw new GiniClientError("Gini API Client ID and Client Secret are required.", {
      code: "not_configured",
      status: 400,
    });
  }

  const url = joinGiniUrl(path, query);
  const parsed = new URL(url);
  const hasBody = verb !== "GET" && verb !== "HEAD" && body != null && body !== "";
  const rawBody = hasBody ? (typeof body === "string" ? body : JSON.stringify(body)) : "";
  const ts = timestamp != null ? String(timestamp) : unixTimestampSeconds();
  const signed = signGiniRequest({
    method: verb,
    path: parsed.pathname,
    query: parsed.search,
    body: verb === "GET" || verb === "DELETE" ? "" : rawBody,
    timestamp: ts,
    clientSecret,
  });

  const headers = {
    Accept: "application/json",
    "User-Agent": GINI_USER_AGENT,
    "X-API-KEY": String(clientId).trim(),
    "X-TIMESTAMP": signed.timestamp,
    "X-SIGNATURE": signed.signature,
    "X-SIGNATURE-VERSION": GINI_SIGNATURE_VERSION,
  };
  if (hasBody) headers["Content-Type"] = "application/json";

  const controller = new AbortController();
  const timeout = Math.max(1000, Number(timeoutMs) || GINI_DEFAULT_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeout);
  const started = Date.now();

  let response;
  try {
    response = await fetchImpl(url, {
      method: verb,
      headers,
      body: hasBody ? rawBody : undefined,
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const timedOut = err?.name === "AbortError";
    const classified = classifyGiniFailure({ timedOut, networkError: !timedOut });
    throw new GiniClientError(classified.message, {
      status: 502,
      code: classified.code,
      classification: classified.classification,
      httpStatus: 0,
    });
  }
  clearTimeout(timer);

  if (response.status >= 300 && response.status < 400) {
    const location = headerValue(response, "location");
    throw new GiniClientError("Gini returned a redirect that was not followed.", {
      status: 502,
      code: "redirect_blocked",
      classification: "redirect_blocked",
      httpStatus: response.status,
      details: location ? { redirected: true } : undefined,
    });
  }

  const parsedBody = await parseResponse(response);
  const responseMs = Date.now() - started;
  recordGiniApiCall({
    method: verb,
    durationMs: responseMs,
    httpStatus: response.status,
    rateLimitRemaining: headerValue(response, "x-ratelimit-remaining"),
    retryAfter: headerValue(response, "retry-after"),
  });
  if (response.status >= 200 && response.status < 300) {
    return {
      ok: true,
      httpStatus: response.status,
      json: parsedBody.json,
      responseMs,
      endpoint: parsed.pathname,
      serverTime: headerValue(response, "x-server-time"),
      requestId: headerValue(response, "x-request-id"),
      rateLimitRemaining: headerValue(response, "x-ratelimit-remaining"),
      idempotencyReplayed: headerValue(response, "idempotency-replayed"),
    };
  }

  const upstreamError =
    parsedBody.json?.error || parsedBody.json?.message || (parsedBody.json ? "" : parsedBody.text);
  const classified = classifyGiniFailure({
    httpStatus: response.status,
    errorText: sanitizeGiniText(upstreamError, [clientId, clientSecret]),
    contentType: parsedBody.contentType,
  });
  const diagnostics = safeSignatureDiagnostics(parsedBody.json);
  const error = new GiniClientError(classified.message, {
    status: response.status === 429 ? 429 : 502,
    code: classified.code,
    classification: classified.classification,
    httpStatus: response.status,
    details: diagnostics ? { diagnostics } : undefined,
  });
  error.responseMs = responseMs;
  error.endpoint = parsed.pathname;
  error.serverTime = headerValue(response, "x-server-time");
  error.retryAfter = headerValue(response, "retry-after");
  error.rateLimitRemaining = headerValue(response, "x-ratelimit-remaining");
  throw error;
}

export async function giniPing(credentials) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: GINI_PING_PATH,
  });
}

export async function giniProfile(credentials) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: GINI_PROFILE_PATH,
  });
}

export async function giniListProducts(credentials, query = {}) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: GINI_PRODUCTS_PATH,
    query,
  });
}

export async function giniGetProduct(credentials, productId) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: `${GINI_PRODUCTS_PATH}/${encodeURIComponent(String(productId))}`,
  });
}

export async function giniListProductVariants(credentials, productId, query = {}) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: `${GINI_PRODUCTS_PATH}/${encodeURIComponent(String(productId))}/variants`,
    query,
  });
}

export async function giniSaveProductVariants(credentials, productId, { fields = [], files = [] } = {}) {
  return giniMultipartRequest({
    ...credentials,
    method: "POST",
    path: `${GINI_PRODUCTS_PATH}/${encodeURIComponent(String(productId))}/variants`,
    fields: [["_method", "PUT"], ...fields],
    files,
  });
}

export async function giniListOrders(credentials, query = {}) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: GINI_ORDERS_PATH,
    query,
  });
}

export async function giniGetOrder(credentials, orderId) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: `${GINI_ORDERS_PATH}/${encodeURIComponent(String(orderId))}`,
  });
}

export async function giniListCategories(credentials) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: GINI_CATEGORIES_PATH,
  });
}

export async function giniListAttributes(credentials, query = {}) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: GINI_ATTRIBUTES_PATH,
    query,
  });
}

export async function giniGetAttribute(credentials, attributeId) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: `${GINI_ATTRIBUTES_PATH}/${encodeURIComponent(String(attributeId))}`,
  });
}

export async function giniPatchProductStock(credentials, productId, body) {
  return giniRequest({
    ...credentials,
    method: "PATCH",
    path: `${GINI_PRODUCTS_PATH}/${encodeURIComponent(String(productId))}/stock`,
    body,
  });
}

export async function giniListProductBrands(credentials, query = {}) {
  return giniRequest({
    ...credentials,
    method: "GET",
    path: GINI_PRODUCT_BRANDS_PATH,
    query,
  });
}

export async function giniCreateProduct(credentials, { fields = [], files = [], idempotencyKey = "" } = {}) {
  return giniMultipartRequest({
    ...credentials,
    method: "POST",
    path: GINI_PRODUCTS_PATH,
    fields,
    files,
    idempotencyKey,
  });
}

export async function giniMultipartRequest({
  method = "POST",
  path,
  query,
  fields = [],
  files = [],
  clientId,
  clientSecret,
  timeoutMs = GINI_DEFAULT_TIMEOUT_MS,
  timestamp,
  idempotencyKey = "",
} = {}) {
  const verb = String(method || "POST").toUpperCase();
  const validated = validateGiniBaseUrl(GINI_OFFICIAL_HOST);
  if (!validated.ok) {
    throw new GiniClientError(validated.message, { code: "invalid_base_url" });
  }
  if (!String(clientId || "").trim() || !String(clientSecret || "").trim()) {
    throw new GiniClientError("Gini API Client ID and Client Secret are required.", {
      code: "not_configured",
      status: 400,
    });
  }

  const url = joinGiniUrl(path, query);
  const parsed = new URL(url);
  const ts = timestamp != null ? String(timestamp) : unixTimestampSeconds();
  const signedBody = canonicalMultipartBody(fields, files);
  const signed = signGiniRequest({
    method: verb,
    path: parsed.pathname,
    query: parsed.search,
    body: signedBody,
    timestamp: ts,
    clientSecret,
  });

  const form = new FormData();
  for (const [key, value] of fields) {
    if (value == null) continue;
    form.append(String(key), normalizeMultipartText(value));
  }
  files.forEach((file, index) => {
    const key = file.field || `images[${index}]`;
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes || []);
    const blob = new Blob([bytes], { type: file.contentType || "application/octet-stream" });
    form.append(key, blob, file.filename || `image-${index}.jpg`);
  });

  const headers = {
    Accept: "application/json",
    "User-Agent": GINI_USER_AGENT,
    "X-API-KEY": String(clientId).trim(),
    "X-TIMESTAMP": signed.timestamp,
    "X-SIGNATURE": signed.signature,
    "X-SIGNATURE-VERSION": GINI_SIGNATURE_VERSION,
  };
  if (idempotencyKey) headers["Idempotency-Key"] = String(idempotencyKey);

  const controller = new AbortController();
  const timeout = Math.max(1000, Number(timeoutMs) || GINI_DEFAULT_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeout);
  const started = Date.now();

  let response;
  try {
    response = await fetchImpl(url, {
      method: verb,
      headers,
      body: form,
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const timedOut = err?.name === "AbortError";
    const classified = classifyGiniFailure({ timedOut, networkError: !timedOut });
    throw new GiniClientError(classified.message, {
      status: 502,
      code: classified.code,
      classification: classified.classification,
      httpStatus: 0,
    });
  }
  clearTimeout(timer);

  if (response.status >= 300 && response.status < 400) {
    throw new GiniClientError("Gini returned a redirect that was not followed.", {
      status: 502,
      code: "redirect_blocked",
      classification: "redirect_blocked",
      httpStatus: response.status,
    });
  }

  const parsedBody = await parseResponse(response);
  const responseMs = Date.now() - started;
  recordGiniApiCall({
    method: verb,
    durationMs: responseMs,
    httpStatus: response.status,
    rateLimitRemaining: headerValue(response, "x-ratelimit-remaining"),
    retryAfter: headerValue(response, "retry-after"),
  });
  if (response.status >= 200 && response.status < 300) {
    return {
      ok: true,
      httpStatus: response.status,
      json: parsedBody.json,
      responseMs,
      endpoint: parsed.pathname,
      serverTime: headerValue(response, "x-server-time"),
      requestId: headerValue(response, "x-request-id"),
      rateLimitRemaining: headerValue(response, "x-ratelimit-remaining"),
      idempotencyReplayed: headerValue(response, "idempotency-replayed"),
    };
  }

  const upstreamError =
    parsedBody.json?.error || parsedBody.json?.message || (parsedBody.json ? "" : parsedBody.text);
  const classified = classifyGiniFailure({
    httpStatus: response.status,
    errorText: sanitizeGiniText(upstreamError, [clientId, clientSecret]),
    contentType: parsedBody.contentType,
  });
  const diagnostics = safeSignatureDiagnostics(parsedBody.json);
  const error = new GiniClientError(classified.message, {
    status: response.status === 429 ? 429 : response.status === 422 ? 422 : 502,
    code: classified.code,
    classification: classified.classification,
    httpStatus: response.status,
    details: {
      upstream: sanitizeGiniText(upstreamError, [clientId, clientSecret]),
      ...(diagnostics ? { diagnostics } : {}),
    },
  });
  error.responseMs = responseMs;
  error.endpoint = parsed.pathname;
  error.retryAfter = headerValue(response, "retry-after");
  error.rateLimitRemaining = headerValue(response, "x-ratelimit-remaining");
  throw error;
}
