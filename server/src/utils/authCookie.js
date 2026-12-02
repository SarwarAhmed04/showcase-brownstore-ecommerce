export const AUTH_COOKIE = "brownstore_token";
export const ADMIN_SESSION_MS = 24 * 60 * 60 * 1000;

export function authCookieOptions() {
  const isProd = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    path: "/",
    sameSite: "lax",
    secure: isProd,
    maxAge: ADMIN_SESSION_MS,
  };
}
