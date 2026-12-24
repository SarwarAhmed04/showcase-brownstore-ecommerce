import { decryptApiKey, encryptApiKey } from "../utils/partnerAuth.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { maskGiniClientId, sanitizeGiniText } from "../utils/giniRedact.js";
import {
  GINI_OFFICIAL_HOST,
  GINI_PING_PATH,
  GINI_SIGNATURE_VERSION,
  GiniClientError,
  giniPing,
  giniProfile,
  validateGiniBaseUrl,
} from "./giniClient.js";

const SECRET_SELECT = "+clientIdEnc +clientSecretEnc";

function tryDecrypt(enc) {
  if (!enc) return { ok: false, value: "", error: false };
  try {
    const value = decryptApiKey(enc);
    if (!String(value || "").trim()) return { ok: false, value: "", error: false };
    return { ok: true, value: String(value).trim(), error: false };
  } catch {
    return { ok: false, value: "", error: true };
  }
}

async function loadStored(withSecret = false) {
  const query = GiniConnection.findOne({ singletonKey: "default" });
  if (withSecret) query.select(SECRET_SELECT);
  return query.lean();
}

function publicStatus(stored, { configured, decryptionError }) {
  if (decryptionError) return "failed";
  if (!configured) return "not_configured";
  if (stored?.lastStatus === "connected" && stored?.lastAuthOk) return "connected";
  if (stored?.lastStatus === "failed") return "failed";
  return "configured";
}

function merchantFromStored(stored) {
  if (!stored?.merchantId && !stored?.merchantName) return null;
  return {
    id: stored.merchantId || "",
    businessName: stored.merchantName || "",
  };
}

export function buildGiniConnectionPublic(stored, extras = {}) {
  const idDecrypted = extras.clientId || tryDecrypt(stored?.clientIdEnc);
  const secretDecrypted = extras.clientSecret || tryDecrypt(stored?.clientSecretEnc);
  const hasClientId = Boolean(idDecrypted.ok);
  const hasClientSecret = Boolean(secretDecrypted.ok);
  const decryptionError = Boolean(
    (stored?.clientIdEnc && idDecrypted.error) || (stored?.clientSecretEnc && secretDecrypted.error)
  );
  const configured = hasClientId && hasClientSecret && !decryptionError;
  const status = extras.status || publicStatus(stored, { configured, decryptionError });
  return {
    configured,
    hasClientId,
    hasClientSecret,
    clientIdMasked: hasClientId ? maskGiniClientId(idDecrypted.value) : stored?.clientIdPrefix || "",
    clientIdPrefix: stored?.clientIdPrefix || "",
    secretSet: hasClientSecret,
    decryptionError,
    baseUrl: GINI_OFFICIAL_HOST,
    signatureVersion: Number(GINI_SIGNATURE_VERSION),
    status,
    lastStatus: stored?.lastStatus || "not_configured",
    lastHttpStatus: stored?.lastHttpStatus || 0,
    lastEndpoint: stored?.lastEndpoint || "",
    lastError: stored?.lastError || "",
    lastAuthOk: Boolean(stored?.lastAuthOk),
    lastTestedAt: stored?.lastTestedAt
      ? new Date(stored.lastTestedAt).toISOString()
      : stored?.lastSuccessAt
        ? new Date(stored.lastSuccessAt).toISOString()
        : null,
    lastSuccessAt: stored?.lastSuccessAt ? new Date(stored.lastSuccessAt).toISOString() : null,
    merchant: merchantFromStored(stored),
  };
}

export async function getGiniConnectionPublic() {
  const stored = await loadStored(true);
  return buildGiniConnectionPublic(stored);
}

async function resolveCredentials(overrides = {}) {
  const stored = await loadStored(true);
  const overrideId = overrides.clientId != null && String(overrides.clientId).trim() ? String(overrides.clientId).trim() : "";
  const overrideSecret =
    overrides.clientSecret != null && String(overrides.clientSecret).trim()
      ? String(overrides.clientSecret).trim()
      : "";
  const idDecrypted = tryDecrypt(stored?.clientIdEnc);
  const secretDecrypted = tryDecrypt(stored?.clientSecretEnc);
  if ((stored?.clientIdEnc && idDecrypted.error) || (stored?.clientSecretEnc && secretDecrypted.error)) {
    if (!overrideId || !overrideSecret) {
      throw new GiniClientError(
        "Stored Gini credentials could not be decrypted. Re-save the Client ID and Client Secret.",
        { status: 409, code: "config_error" }
      );
    }
  }
  const storedId = idDecrypted.ok ? idDecrypted.value : "";
  const storedSecret = secretDecrypted.ok ? secretDecrypted.value : "";
  const clientId = overrideId || storedId;
  const clientSecret = overrideSecret || storedSecret;
  const matchesStored =
    Boolean(storedId && storedSecret) && clientId === storedId && clientSecret === storedSecret;
  return {
    stored,
    clientId,
    clientSecret,
    temporary: Boolean((overrideId || overrideSecret) && !matchesStored),
    storedReady: Boolean(storedId && storedSecret),
    matchesStored,
  };
}

export async function resolveGiniCredentials() {
  const resolved = await resolveCredentials();
  if (!resolved.clientId || !resolved.clientSecret) {
    throw new GiniClientError("Save the Gini API Client ID and Client Secret before using the catalog.", {
      status: 400,
      code: "not_configured",
    });
  }
  return resolved;
}

export async function saveGiniConnection(input = {}) {
  const validated = validateGiniBaseUrl(input.baseUrl || GINI_OFFICIAL_HOST);
  if (!validated.ok) {
    throw new GiniClientError(validated.message, { status: 400, code: "invalid_base_url" });
  }

  const existing = await GiniConnection.findOne({ singletonKey: "default" }).select(SECRET_SELECT);
  const nextId = input.clientId != null && String(input.clientId).trim() ? String(input.clientId).trim() : "";
  const nextSecret =
    input.clientSecret != null && String(input.clientSecret).trim() ? String(input.clientSecret).trim() : "";

  const currentId = tryDecrypt(existing?.clientIdEnc);
  const currentSecret = tryDecrypt(existing?.clientSecretEnc);
  const clientId = nextId || (currentId.ok ? currentId.value : "");
  const clientSecret = nextSecret || (currentSecret.ok ? currentSecret.value : "");

  if (!clientId || !clientSecret) {
    throw new GiniClientError("API Client ID and Client Secret are required.", {
      status: 400,
      code: "not_configured",
    });
  }

  const credentialsChanged = Boolean(nextId || nextSecret) || !existing;
  const update = {
    singletonKey: "default",
    baseUrl: GINI_OFFICIAL_HOST,
    clientIdEnc: nextId ? encryptApiKey(clientId) : existing?.clientIdEnc || encryptApiKey(clientId),
    clientSecretEnc: nextSecret
      ? encryptApiKey(clientSecret)
      : existing?.clientSecretEnc || encryptApiKey(clientSecret),
    clientIdPrefix: maskGiniClientId(clientId),
    hasClientId: true,
    hasClientSecret: true,
    signatureVersion: 2,
  };

  if (credentialsChanged) {
    update.lastStatus = "configured";
    update.lastAuthOk = false;
    update.lastError = "";
    update.lastHttpStatus = 0;
    update.merchantId = "";
    update.merchantName = "";
  }

  await GiniConnection.findOneAndUpdate({ singletonKey: "default" }, update, {
    upsert: true,
    new: true,
    setDefaultsOnInsert: true,
  });

  return getGiniConnectionPublic();
}

function safeMerchant(pingJson, profileJson) {
  const pingMerchant = pingJson?.data?.merchant || {};
  const profile = profileJson?.data || {};
  const id = profile.id ?? pingMerchant.id ?? "";
  const businessName = profile.business_name || pingMerchant.business_name || "";
  return {
    id: id === "" || id == null ? "" : String(id),
    businessName: String(businessName || ""),
  };
}

export async function testGiniConnection(input = {}) {
  const validated = validateGiniBaseUrl(input.baseUrl || GINI_OFFICIAL_HOST);
  if (!validated.ok) {
    throw new GiniClientError(validated.message, { status: 400, code: "invalid_base_url" });
  }

  const resolved = await resolveCredentials(input);
  if (!resolved.clientId || !resolved.clientSecret) {
    throw new GiniClientError("Save the Gini API Client ID and Client Secret before testing.", {
      status: 400,
      code: "not_configured",
    });
  }

  const persistResult = resolved.storedReady && (!resolved.temporary || resolved.matchesStored);
  const testedAt = new Date();

  try {
    const ping = await giniPing({
      clientId: resolved.clientId,
      clientSecret: resolved.clientSecret,
      timeoutMs: input.timeoutMs,
    });
    if (!ping?.json?.data?.ok) {
      throw new GiniClientError("Gini ping did not confirm a successful connection.", {
        status: 502,
        code: "ping_failed",
        httpStatus: ping?.httpStatus || 0,
      });
    }

    let profileJson = null;
    try {
      const profile = await giniProfile({
        clientId: resolved.clientId,
        clientSecret: resolved.clientSecret,
        timeoutMs: input.timeoutMs,
      });
      profileJson = profile.json;
    } catch {
      profileJson = null;
    }

    const merchant = safeMerchant(ping.json, profileJson);
    if (persistResult) {
      await GiniConnection.findOneAndUpdate(
        { singletonKey: "default" },
        {
          lastStatus: "connected",
          lastAuthOk: true,
          lastHttpStatus: ping.httpStatus,
          lastEndpoint: GINI_PING_PATH,
          lastError: "",
          lastTestedAt: testedAt,
          lastSuccessAt: testedAt,
          merchantId: merchant.id,
          merchantName: merchant.businessName,
          signatureVersion: 2,
        }
      );
    }

    const connection = await getGiniConnectionPublic();
    return {
      ok: true,
      status: persistResult ? connection.status : "connected",
      message: "Gini connection succeeded.",
      httpStatus: ping.httpStatus,
      endpoint: GINI_PING_PATH,
      signatureVersion: 2,
      lastTestedAt: persistResult ? connection.lastTestedAt : testedAt.toISOString(),
      merchant,
      ping: {
        ok: true,
        signatureVersion: ping.json?.data?.signature?.version || 2,
      },
      connection: persistResult
        ? connection
        : { ...connection, lastTestedAt: testedAt.toISOString(), merchant },
      temporaryCredentials: resolved.temporary,
    };
  } catch (err) {
    const message =
      err instanceof GiniClientError
        ? err.message
        : sanitizeGiniText(err?.message || "Gini connection failed.", [
            resolved.clientId,
            resolved.clientSecret,
          ]);
    if (persistResult) {
      await GiniConnection.findOneAndUpdate(
        { singletonKey: "default" },
        {
          lastStatus: "failed",
          lastAuthOk: false,
          lastHttpStatus: err?.httpStatus || 0,
          lastEndpoint: GINI_PING_PATH,
          lastError: message,
          lastTestedAt: testedAt,
        }
      );
    }
    const connection = await getGiniConnectionPublic();
    return {
      ok: false,
      status: "failed",
      message,
      code: err?.code || "connection_failed",
      classification: err?.classification || err?.code || "connection_failed",
      httpStatus: err?.httpStatus || 0,
      endpoint: GINI_PING_PATH,
      signatureVersion: 2,
      lastTestedAt: testedAt,
      connection,
    };
  }
}

export async function clearGiniConnection() {
  await GiniConnection.deleteMany({ singletonKey: "default" });
  return getGiniConnectionPublic();
}
