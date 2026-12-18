import crypto from "node:crypto";

const PERMIT_TTL_MS = 10 * 60 * 1000;
const permits = new Map();

export function issueSkuCreatePermit(now = Date.now()) {
  const id = crypto.randomBytes(24).toString("base64url");
  const expiresAt = now + PERMIT_TTL_MS;
  permits.set(id, { state: "open", expiresAt });
  return { id, expiresAt };
}

export function consumeSkuCreatePermit(id, now = Date.now()) {
  const key = String(id || "");
  const row = permits.get(key);
  if (!row) return { ok: false, reason: "create_permit_required" };
  if (row.state !== "open") return { ok: false, reason: "create_permit_closed" };
  if (row.expiresAt <= now) {
    row.state = "closed";
    return { ok: false, reason: "create_permit_expired" };
  }
  row.state = "consumed";
  return { ok: true };
}

export function closeSkuCreatePermit(id) {
  const row = permits.get(String(id || ""));
  if (!row) return { closed: true };
  row.state = "closed";
  return { closed: true };
}

export function skuCreatePermitOpen(id, now = Date.now()) {
  const row = permits.get(String(id || ""));
  return row?.state === "open" && row.expiresAt > now;
}

export function resetSkuCreatePermits() {
  permits.clear();
}
