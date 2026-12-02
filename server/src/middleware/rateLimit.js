export const LOGIN_LIMIT = { windowMs: 15 * 60 * 1000, max: 10 };
export const ENQUIRY_LIMIT = { windowMs: 60 * 60 * 1000, max: 8 };

export function clientAddress(req) {
  const value = String(req.ip || req.socket?.remoteAddress || "unknown").trim();
  return value.startsWith("::ffff:") ? value.slice(7) : value;
}

export function createRateLimiter({ windowMs, max }) {
  const hits = new Map();

  return function rateLimiter(req, res, next) {
    const now = Date.now();
    const id = clientAddress(req);
    let bucket = hits.get(id);
    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      hits.set(id, bucket);
    }
    bucket.count += 1;

    if (hits.size > 2000) {
      for (const [key, entry] of hits) {
        if (now - entry.start >= windowMs) hits.delete(key);
      }
    }

    if (bucket.count <= max) return next();

    const retryAfter = Math.max(1, Math.ceil((bucket.start + windowMs - now) / 1000));
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({
      message: "Too many attempts. Try again later.",
      code: "rate_limited",
    });
  };
}

export const loginRateLimit = createRateLimiter(LOGIN_LIMIT);
export const enquiryRateLimit = createRateLimiter(ENQUIRY_LIMIT);
