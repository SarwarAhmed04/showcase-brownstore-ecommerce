import crypto from "crypto";

export const GINI_USER_AGENT = "BrownStore/1.0 (GINI Merchant API)";
export const GINI_PING_PATH = "/api/v2.0/third-party/ping";
export const GINI_CATEGORIES_PATH = "/api/v2.0/third-party/categories";
export const GINI_SIGNATURE_VERSION = "2";

/** Full request path only: no host and no query string. */
export function giniRequestPath(pathOrUrl) {
  const raw = String(pathOrUrl || "").trim();
  if (!raw) {
    const error = new Error("GINI request path is required");
    error.status = 500;
    throw error;
  }
  if (/^https?:\/\//i.test(raw)) {
    const url = new URL(raw);
    return url.pathname || "/";
  }
  const path = raw.split("?")[0].split("#")[0];
  return path.startsWith("/") ? path : `/${path}`;
}

export function giniTimestampSeconds(now = new Date()) {
  return String(Math.floor(now.getTime() / 1000));
}

/** RFC 3986 percent-encoding. Spaces are %20. Unreserved characters, including ~, stay literal. */
export function rfc3986Encode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function decodeGiniQueryComponent(value) {
  const plusAsSpace = String(value).replace(/\+/g, " ");
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return plusAsSpace;
  }
}

function embeddedQuery(pathOrUrl) {
  const raw = String(pathOrUrl || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).search || "";
    } catch {
      return "";
    }
  }
  const withoutHash = raw.split("#")[0];
  const queryAt = withoutHash.indexOf("?");
  return queryAt === -1 ? "" : withoutHash.slice(queryAt);
}

/**
 * Canonical form of query or multipart pairs: encode, sort by encoded key then value, join with &.
 * An empty list is an empty string.
 */
export function canonicalPairs(pairs) {
  const encoded = [];
  for (const pair of pairs || []) {
    encoded.push([rfc3986Encode(pair[0]), rfc3986Encode(pair[1] ?? "")]);
  }
  encoded.sort((left, right) => {
    if (left[0] < right[0]) return -1;
    if (left[0] > right[0]) return 1;
    if (left[1] < right[1]) return -1;
    if (left[1] > right[1]) return 1;
    return 0;
  });
  return encoded.map(([key, value]) => `${key}=${value}`).join("&");
}

/**
 * Query pairs are decoded before they are encoded again, so a+b and a%20b sign the same way.
 * Bracket names such as types[] stay types[]. They are not rewritten to types[0].
 */
export function canonicalQuery(query) {
  const raw = String(query ?? "").split("#")[0];
  const body = raw.startsWith("?") ? raw.slice(1) : raw;
  if (!body) return "";
  const pairs = [];
  for (const part of body.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? "" : part.slice(eq + 1);
    pairs.push([decodeGiniQueryComponent(key), decodeGiniQueryComponent(value)]);
  }
  return canonicalPairs(pairs);
}

/** Multipart array fields sign with a send-order index: images[] becomes images[0], images[1], ... */
export function indexedMultipartFieldName(name, counts) {
  const field = String(name);
  if (!field.endsWith("[]")) return field;
  const next = counts.get(field) || 0;
  counts.set(field, next + 1);
  return `${field.slice(0, -2)}[${next}]`;
}

export function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function isMultipartFile(value) {
  return value != null && typeof value !== "string" && typeof value.arrayBuffer === "function";
}

/**
 * Canonical multipart body from the FormData that will be sent.
 * Text values are the field strings. Each file value is the lowercase SHA-256 of its bytes.
 */
export async function canonicalMultipartBody(form) {
  if (!form || typeof form.entries !== "function") return "";
  const counts = new Map();
  const pairs = [];
  for (const [name, value] of form.entries()) {
    const key = indexedMultipartFieldName(name, counts);
    if (typeof value === "string") {
      pairs.push([key, value]);
    } else if (isMultipartFile(value)) {
      pairs.push([key, sha256Hex(Buffer.from(await value.arrayBuffer()))]);
    } else {
      pairs.push([key, String(value ?? "")]);
    }
  }
  return canonicalPairs(pairs);
}

/**
 * Signature version 2.
 * signing_string = METHOD + PATH + "?" + QUERY + BODY + TIMESTAMP
 * signature = lowercase hex HMAC-SHA256(signing_string, clientSecret)
 *
 * GET and DELETE always sign an empty body. JSON callers pass the exact raw body.
 * Multipart callers pass the canonical body built from the form that is sent.
 * QUERY is canonical. The "?" is always present, including when QUERY is empty.
 * Pass query explicitly, including "", to sign that query. When query is omitted,
 * a query embedded in path is used.
 */
export function signGiniRequest({ method, path, query, body = "", timestamp, clientSecret }) {
  const verb = String(method || "GET").trim().toUpperCase();
  const signingPath = giniRequestPath(path);
  const querySource = query !== undefined ? query : embeddedQuery(path);
  const rawQuery = canonicalQuery(querySource);
  const rawBody = verb === "GET" || verb === "DELETE" ? "" : String(body ?? "");
  const stamp = String(timestamp || giniTimestampSeconds());
  if (!/^\d{1,12}$/.test(stamp)) {
    const error = new Error("GINI timestamp must be unix seconds");
    error.status = 500;
    throw error;
  }
  const signingString = `${verb}${signingPath}?${rawQuery}${rawBody}${stamp}`;
  const signature = crypto.createHmac("sha256", String(clientSecret || "")).update(signingString).digest("hex");
  return {
    method: verb,
    path: signingPath,
    query: rawQuery,
    body: rawBody,
    timestamp: stamp,
    signature,
    signatureVersion: GINI_SIGNATURE_VERSION,
  };
}

export function giniAuthHeaders({ clientId, signature, timestamp }) {
  return {
    Accept: "application/json",
    "User-Agent": GINI_USER_AGENT,
    "X-API-KEY": String(clientId || ""),
    "X-TIMESTAMP": String(timestamp),
    "X-SIGNATURE": String(signature),
    "X-SIGNATURE-VERSION": GINI_SIGNATURE_VERSION,
  };
}
