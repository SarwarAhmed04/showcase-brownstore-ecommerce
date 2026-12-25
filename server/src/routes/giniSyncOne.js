import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  confirmGiniSyncOneUpdate,
  listGiniSyncOneAttempts,
  previewGiniSyncOneProduct,
  searchGiniSyncOneProducts,
  validateGiniSyncOneSelected,
  verifyGiniSyncOneRemote,
} from "../services/giniSyncOne.js";
import { confirmGiniSyncOneCreate } from "../services/giniSyncOneCreate.js";
import {
  confirmGiniSyncOneCreateVariants,
  resumeGiniSyncOneCreateVariants,
} from "../services/giniSyncOneCreateVariants.js";
import { confirmGiniSyncOneUpdateVariants } from "../services/giniSyncOneUpdateVariants.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniSyncOneRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini sync-one route error");
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
  });
}

function administrator(req) {
  return {
    id: String(req.user?._id || req.user?.id || ""),
    email: String(req.user?.email || ""),
  };
}

giniSyncOneRouter.get("/platforms/gini/sync-one/products", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await searchGiniSyncOneProducts(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to search BrownStore products");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/validate", async (req, res) => {
  try {
    const result = await validateGiniSyncOneSelected(req.body?.productId, req.body?.mode);
    res.json(assertNoGiniSecretLeak(result, ""));
  } catch (err) {
    fail(res, err, "Failed to validate the selected product");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/verify-remote", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await verifyGiniSyncOneRemote(req.body?.productId), ""));
  } catch (err) {
    fail(res, err, "Failed to verify the remote Gini product");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/preview", async (req, res) => {
  try {
    res.json(
      assertNoGiniSecretLeak(
        await previewGiniSyncOneProduct(req.body?.productId, administrator(req), {
          mode: req.body?.mode,
          securityStock: req.body?.securityStock,
        }),
        ""
      )
    );
  } catch (err) {
    fail(res, err, "Failed to generate the update preview");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/confirm-create", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await confirmGiniSyncOneCreate(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm the Gini product creation");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/confirm-create-variants", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await confirmGiniSyncOneCreateVariants(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm the Gini variant product creation");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/resume-create-variants", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await resumeGiniSyncOneCreateVariants(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to resume the Gini variant product creation");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/confirm-update-variants", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await confirmGiniSyncOneUpdateVariants(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm the Gini variant product update");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/confirm", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await confirmGiniSyncOneUpdate(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm the Gini product update");
  }
});

giniSyncOneRouter.get("/platforms/gini/sync-one/attempts", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniSyncOneAttempts(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini sync attempts");
  }
});
