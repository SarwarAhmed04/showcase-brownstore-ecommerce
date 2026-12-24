import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  deleteGiniCommission,
  getGiniCommissionPreview,
  listGiniCommissionPreview,
  listGiniCommissions,
  patchGiniCommission,
  saveGiniCommission,
} from "../services/giniCommission.js";
import { filterCommissionOptions } from "../utils/commission.js";
import { CommissionInputError } from "../utils/commission.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniCommissionRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini commission route error");
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
  });
}

giniCommissionRouter.get("/platforms/gini/commissions", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniCommissions(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini commissions");
  }
});

giniCommissionRouter.get("/platforms/gini/commissions/filter-options", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await filterCommissionOptions(req.query), ""));
  } catch (err) {
    if (err instanceof CommissionInputError) {
      return res.status(err.status || 400).json({ message: err.message });
    }
    fail(res, err, "Failed to load Gini commission filter options");
  }
});

giniCommissionRouter.post("/platforms/gini/commissions", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await saveGiniCommission(req.body || {}), ""));
  } catch (err) {
    fail(res, err, "Failed to save Gini commission");
  }
});

giniCommissionRouter.patch("/platforms/gini/commissions/:id", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await patchGiniCommission(req.params.id, req.body || {}), ""));
  } catch (err) {
    fail(res, err, "Failed to update Gini commission");
  }
});

giniCommissionRouter.delete("/platforms/gini/commissions/:id", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await deleteGiniCommission(req.params.id), ""));
  } catch (err) {
    fail(res, err, "Failed to delete Gini commission");
  }
});

giniCommissionRouter.get("/platforms/gini/commissions/preview", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniCommissionPreview(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to preview Gini commission prices");
  }
});

giniCommissionRouter.get("/platforms/gini/commissions/preview/:productId", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniCommissionPreview(req.params.productId), ""));
  } catch (err) {
    fail(res, err, "Failed to preview Gini product pricing");
  }
});
