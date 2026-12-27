import { Router } from "express";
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
import { confirmGiniBaselineAdoption, previewGiniBaselineAdoption } from "../services/giniBaselineAdoption.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";
import { sendGiniRouteError } from "../utils/giniRouteError.js";

export const giniSyncOneRouter = Router();

function fail(res, err, fallback) {
  return sendGiniRouteError(res, err, fallback, "Gini sync-one route error");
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

giniSyncOneRouter.post("/platforms/gini/sync-one/baseline-adoption/preview", async (req, res) => {
  try {
    res.json(
      assertNoGiniSecretLeak(await previewGiniBaselineAdoption(req.body?.productId, administrator(req)), "")
    );
  } catch (err) {
    fail(res, err, "Failed to verify the existing Gini product for baseline adoption");
  }
});

giniSyncOneRouter.post("/platforms/gini/sync-one/baseline-adoption/confirm", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await confirmGiniBaselineAdoption(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm local Gini baseline adoption");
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
