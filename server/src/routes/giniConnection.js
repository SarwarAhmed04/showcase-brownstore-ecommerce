import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  clearGiniConnection,
  getGiniConnectionPublic,
  saveGiniConnection,
  testGiniConnection,
} from "../services/giniConnection.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniConnectionRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
      classification: err.classification || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini route error");
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
    ...(err?.code ? { code: err.code } : {}),
  });
}

giniConnectionRouter.get("/platforms/gini/connection", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniConnectionPublic(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini connection");
  }
});

giniConnectionRouter.put("/platforms/gini/connection", async (req, res) => {
  try {
    const body = req.body || {};
    const saved = await saveGiniConnection({
      baseUrl: body.baseUrl,
      clientId: body.clientId,
      clientSecret: body.clientSecret,
    });
    res.json(assertNoGiniSecretLeak(saved, body.clientSecret));
  } catch (err) {
    fail(res, err, "Failed to save Gini connection");
  }
});

giniConnectionRouter.post("/platforms/gini/connection/test", async (req, res) => {
  try {
    const body = req.body || {};
    const result = await testGiniConnection({
      baseUrl: body.baseUrl,
      clientId: body.clientId,
      clientSecret: body.clientSecret,
      timeoutMs: body.timeoutMs,
    });
    res.status(200).json(assertNoGiniSecretLeak(result, body.clientSecret));
  } catch (err) {
    fail(res, err, "Failed to test Gini connection");
  }
});

giniConnectionRouter.delete("/platforms/gini/connection", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await clearGiniConnection(), ""));
  } catch (err) {
    fail(res, err, "Failed to clear Gini connection");
  }
});
