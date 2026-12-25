import crypto from "node:crypto";
import { detectImageType } from "./giniImageDownload.js";

const IMAGE_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;
const TRUSTED_HOSTS = new Set(["cdn.ibsher.com"]);

const defaultImageFetch = globalThis.fetch.bind(globalThis);
let imageFetchImpl = defaultImageFetch;

export function setGiniImageIntegrityFetch(fn) {
  imageFetchImpl = typeof fn === "function" ? fn : defaultImageFetch;
}

function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function trustedHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return TRUSTED_HOSTS.has(host) || host.endsWith(".cloudfront.net");
}

async function fetchImageBytes(url, redirects = 0) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: "invalid_image_url", url };
  }
  if (parsed.protocol !== "https:") return { ok: false, reason: "untrusted_image_host", url };
  if (!trustedHost(parsed.hostname)) {
    return { ok: false, reason: "untrusted_image_host", url };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
  let response;
  try {
    response = await imageFetchImpl(parsed.toString(), {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: { Accept: "image/jpeg,image/png,image/webp" },
    });
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, reason: err?.name === "AbortError" ? "image_timeout" : "image_download_failed", url };
  }
  clearTimeout(timer);

  if (response.status >= 300 && response.status < 400) {
    if (redirects >= MAX_REDIRECTS) return { ok: false, reason: "image_redirect_blocked", url };
    const location = response.headers?.get?.("location");
    if (!location) return { ok: false, reason: "image_redirect_blocked", url };
    return fetchImageBytes(new URL(location, parsed).toString(), redirects + 1);
  }
  if (response.status !== 200) return { ok: false, reason: "image_download_failed", url, status: response.status };

  const bytes = Buffer.from(await response.arrayBuffer());
  const type = detectImageType(bytes);
  if (!type) return { ok: false, reason: "invalid_image_format", url, bytes: bytes.length };
  return {
    ok: true,
    url: parsed.toString(),
    representation: "raw_bytes",
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
    contentType: response.headers?.get?.("content-type") || type.contentType,
    detectedType: type.ext,
    status: response.status,
  };
}

export async function hashRemoteImageBytes(url) {
  const value = String(url || "").trim();
  if (!value) return { ok: false, reason: "missing_image", url: "", representation: "raw_bytes" };
  if (imageFetchImpl !== defaultImageFetch) {
    try {
      const response = await imageFetchImpl(value, { method: "GET", redirect: "manual" });
      if (!response || response.status !== 200) {
        return { ok: false, reason: "image_download_failed", url: value, representation: "raw_bytes", status: response?.status || 0 };
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const type = detectImageType(bytes);
      if (!type) return { ok: false, reason: "invalid_image_format", url: value, representation: "raw_bytes", bytes: bytes.length };
      return {
        ok: true,
        url: value,
        representation: "raw_bytes",
        sha256: sha256Hex(bytes),
        bytes: bytes.length,
        contentType: response.headers?.get?.("content-type") || type.contentType,
        detectedType: type.ext,
        status: 200,
      };
    } catch {
      return { ok: false, reason: "image_download_failed", url: value, representation: "raw_bytes" };
    }
  }
  return fetchImageBytes(value);
}

function uniqueUrls(parent, variants) {
  const urls = [];
  const add = (role, url) => {
    const value = String(url || "").trim();
    if (!value) return;
    if (urls.some((row) => row.url === value && row.role === role)) return;
    urls.push({ role, url: value });
  };
  add("parent", parent?.image);
  for (const image of parent?.images || []) {
    add("parent_gallery", typeof image === "string" ? image : image?.url || image?.image || "");
  }
  for (const variant of variants || []) {
    add(`variant:${variant.id || variant.giniVariantId || ""}`, variant.image);
  }
  return urls;
}

export async function collectVariantImageIntegrity(parent, variants) {
  const targets = uniqueUrls(parent, variants);
  const images = [];
  for (const target of targets) {
    images.push({ role: target.role, ...(await hashRemoteImageBytes(target.url)) });
  }
  return {
    representation: "raw_bytes",
    complete: images.length > 0 && images.every((row) => row.ok && row.sha256),
    images,
  };
}

export function compareVariantImageIntegrity(before, after) {
  const beforeImages = Array.isArray(before?.images) ? before.images : [];
  const afterImages = Array.isArray(after?.images) ? after.images : [];
  if (!before?.complete || !after?.complete) {
    return {
      ok: false,
      complete: false,
      reason: "image_hash_unavailable",
      representation: "raw_bytes",
      before,
      after,
    };
  }
  const afterByKey = new Map(afterImages.map((row) => [`${row.role}|${row.url}`, row]));
  const mismatches = [];
  for (const row of beforeImages) {
    const found = afterByKey.get(`${row.role}|${row.url}`);
    if (!found || found.sha256 !== row.sha256 || found.bytes !== row.bytes) {
      mismatches.push({ role: row.role, url: row.url, before: row.sha256, after: found?.sha256 || "" });
    }
  }
  if (beforeImages.length !== afterImages.length) {
    mismatches.push({ role: "count", url: "", before: String(beforeImages.length), after: String(afterImages.length) });
  }
  return {
    ok: mismatches.length === 0,
    complete: true,
    reason: mismatches.length ? "image_bytes_changed" : "verified",
    representation: "raw_bytes",
    mismatches,
    before,
    after,
  };
}
