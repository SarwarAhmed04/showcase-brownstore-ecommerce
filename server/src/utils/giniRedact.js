export function sanitizeGiniText(message, secrets = [], maxLength = 400) {
  let text = String(message || "");
  const values = [...secrets]
    .map((secret) => String(secret || ""))
    .filter((secret) => secret.length >= 4)
    .sort((left, right) => right.length - left.length);
  for (const secret of values) text = text.split(secret).join("[redacted]");
  text = text
    .replace(/x-api-key\s*[:=]\s*\S+/gi, "x-api-key: [redacted]")
    .replace(/x-signature\s*[:=]\s*\S+/gi, "x-signature: [redacted]")
    .replace(/authorization\s*[:=]\s*bearer\s+\S+/gi, "Authorization: Bearer [redacted]");
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 400;
  return text.replace(/\s+/g, " ").trim().slice(0, limit);
}

export function assertNoGiniSecretLeak(payload, submittedSecret = "") {
  const json = JSON.stringify(payload);
  const secret = String(submittedSecret || "");
  if (
    json.includes("clientSecretEnc") ||
    json.includes("clientIdEnc") ||
    json.includes('"clientSecret"') ||
    json.includes('"apiSecret"') ||
    (secret.length >= 4 && json.includes(secret))
  ) {
    const error = new Error("Refusing to return Gini secret");
    error.status = 500;
    throw error;
  }
  return payload;
}

export function maskGiniClientId(clientId) {
  const value = String(clientId || "").trim();
  if (!value) return "";
  if (value.length <= 4) return "••••";
  return `${value.slice(0, 4)}…${value.slice(-2)}`;
}
