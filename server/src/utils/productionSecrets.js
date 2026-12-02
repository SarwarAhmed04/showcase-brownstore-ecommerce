import { isSixDigitPin } from "./adminUser.js";

export const EXAMPLE_JWT_SECRET = "change-this-to-a-long-random-secret";
export const EXAMPLE_API_KEY_PIN = "246810";

export function productionSecretError(env = process.env) {
  if (env.NODE_ENV !== "production") return "";
  const jwtSecret = String(env.JWT_SECRET || "").trim();
  if (!jwtSecret || jwtSecret === EXAMPLE_JWT_SECRET) {
    return "Set a strong JWT_SECRET before running in production";
  }
  const pin = String(env.API_KEY_PIN || "").trim();
  if (!pin || pin === EXAMPLE_API_KEY_PIN || !isSixDigitPin(pin)) {
    return "Set a unique 6-digit API_KEY_PIN before running in production";
  }
  return "";
}
