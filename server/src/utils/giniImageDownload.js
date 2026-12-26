import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { UPLOAD_ROOT } from "./categoryView.js";
import { GINI_IMAGE_MAX_BYTES } from "./giniVariantPlan.js";
import { recordGiniImageDownload } from "./giniSyncTelemetry.js";

const IMAGE_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;
const TRUSTED_HOSTS = new Set(["cdn.ibsher.com"]);

let imageFetchImpl = globalThis.fetch.bind(globalThis);

export function setGiniImageFetch(fn) {
  imageFetchImpl = typeof fn === "function" ? fn : globalThis.fetch.bind(globalThis);
}

function fail(reason) {
  const error = new Error(reason);
  error.code = reason;
  error.status = 400;
  return error;
}

function localUploadPath(url) {
  const raw = String(url || "").split("?")[0];
  const markers = ["/api/media/uploads/", "/media/uploads/", "/uploads/"];
  for (const marker of markers) {
    const index = raw.indexOf(marker);
    if (index !== -1) return path.join(UPLOAD_ROOT, raw.slice(index + marker.length));
  }
  return "";
}

function catalogCdnUrl(url) {
  const raw = String(url || "").split("?")[0];
  const markers = ["/api/media/uploads/", "/media/uploads/", "/uploads/"];
  for (const marker of markers) {
    const index = raw.indexOf(marker);
    if (index === -1) continue;
    const relative = raw.slice(index + marker.length).replace(/^\/+/, "");
    if (!relative || relative.includes("..")) return "";
    return `https://cdn.ibsher.com/uploads/${relative}`;
  }
  return "";
}

function isPrivateAddress(address) {
  const value = String(address || "").toLowerCase();
  if (!value) return true;
  if (value === "127.0.0.1" || value === "::1" || value === "0.0.0.0") return true;
  if (value.startsWith("10.") || value.startsWith("192.168.") || value.startsWith("169.254.")) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(value)) return true;
  if (value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe80")) return true;
  return false;
}

async function assertPublicHost(hostname) {
  if (TRUSTED_HOSTS.has(hostname)) {
    const records = await dns.lookup(hostname, { all: true }).catch(() => []);
    if (records.some((row) => isPrivateAddress(row.address))) {
      throw fail("untrusted_image_host");
    }
    return;
  }
  throw fail("untrusted_image_host");
}

export function detectImageType(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", contentType: "image/jpeg" };
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: "png", contentType: "image/png" };
  }
  if (
    buf.length >= 12 &&
    buf.slice(0, 4).toString("ascii") === "RIFF" &&
    buf.slice(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", contentType: "image/webp" };
  }
  return null;
}

function validateBytes(bytes) {
  if (!bytes || !bytes.length) throw fail("missing_image");
  if (bytes.length > GINI_IMAGE_MAX_BYTES) throw fail("image_too_large");
  const type = detectImageType(bytes);
  if (!type) throw fail("invalid_image_format");
  return { bytes: Buffer.from(bytes), ...type, size: bytes.length };
}

async function readLocal(file) {
  if (!file || !fs.existsSync(file)) return null;
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw fail("invalid_image_format");
  if (stat.size > GINI_IMAGE_MAX_BYTES) throw fail("image_too_large");
  return validateBytes(fs.readFileSync(file));
}

async function fetchRemote(url, redirects = 0) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw fail("invalid_image_url");
  }
  if (parsed.protocol !== "https:") throw fail("untrusted_image_host");
  if (parsed.username || parsed.password) throw fail("untrusted_image_host");
  if (net.isIP(parsed.hostname) && isPrivateAddress(parsed.hostname)) throw fail("untrusted_image_host");
  await assertPublicHost(parsed.hostname);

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
    throw fail(err?.name === "AbortError" ? "image_timeout" : "image_download_failed");
  }
  clearTimeout(timer);

  if (response.status >= 300 && response.status < 400) {
    if (redirects >= MAX_REDIRECTS) throw fail("image_redirect_blocked");
    const location = response.headers?.get?.("location");
    if (!location) throw fail("image_redirect_blocked");
    const next = new URL(location, parsed).toString();
    return fetchRemote(next, redirects + 1);
  }
  if (response.status !== 200) throw fail("image_download_failed");
  const length = Number(response.headers?.get?.("content-length") || 0);
  if (length > GINI_IMAGE_MAX_BYTES) throw fail("image_too_large");
  const bytes = Buffer.from(await response.arrayBuffer());
  return validateBytes(bytes);
}

export async function downloadGiniSourceImage(url) {
  const started = Date.now();
  try {
    const value = String(url || "").trim();
    if (!value) throw fail("missing_image");
    const local = await readLocal(localUploadPath(value));
    if (local) return { ...local, sourceUrl: value, source: "local" };
    const cdn = catalogCdnUrl(value);
    if (cdn) {
      const remote = await fetchRemote(cdn);
      return { ...remote, sourceUrl: value, source: "cdn" };
    }
    if (value.startsWith("/")) throw fail("missing_image");
    const remote = await fetchRemote(value);
    return { ...remote, sourceUrl: value, source: "remote" };
  } finally {
    recordGiniImageDownload(Date.now() - started);
  }
}

export function productImageUrls(product) {
  const variants = Array.isArray(product?.overrides?.variants)
    ? product.overrides.variants
    : Array.isArray(product?.variants)
      ? product.variants
      : [];
  const images = Array.isArray(variants[0]?.images) ? variants[0].images : [];
  const urls = [];
  for (const image of images) {
    const url = String(image?.url || "").trim();
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls.slice(0, 10);
}
