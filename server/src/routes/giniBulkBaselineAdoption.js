import { Router } from "express";
import {
  cancelGiniBulkBaselineAdoption,
  confirmGiniBulkBaselineAdoption,
  getGiniBulkBaselineAdoptionStatus,
  listGiniBulkBaselineAdoptionItems,
  pauseGiniBulkBaselineAdoption,
  prepareGiniBulkBaselineAdoptionBulk,
  prepareGiniBulkBaselineAdoptionPilot,
  resumeGiniBulkBaselineAdoption,
  startGiniBulkBaselineAdoption,
  startGiniBulkBaselineAdoptionPreview,
  startGiniBulkBaselineAdoptionRecoveryInventory,
  startGiniBulkBaselineAdoptionRecoveryPreview,
} from "../services/giniBulkBaselineAdoption.js";
import {
  recoverRejectedAdoptionProducts,
  repairPartialRejectedAdoptionPersistence,
  submitAdoptionCompletionReview,
} from "../services/giniAdoptionCompletionReview.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";
import { sendGiniRouteError } from "../utils/giniRouteError.js";

export const giniBulkBaselineAdoptionRouter = Router();

function fail(res, err, fallback) {
  return sendGiniRouteError(res, err, fallback, "Gini bulk baseline adoption route error");
}

function administrator(req) {
  return {
    id: String(req.user?._id || req.user?.id || ""),
    email: String(req.user?.email || ""),
  };
}

giniBulkBaselineAdoptionRouter.get("/platforms/gini/baseline-adoption", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniBulkBaselineAdoptionStatus(), ""));
  } catch (err) {
    fail(res, err, "Failed to load bulk baseline adoption status");
  }
});

giniBulkBaselineAdoptionRouter.get("/platforms/gini/baseline-adoption/items", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniBulkBaselineAdoptionItems(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to load bulk baseline adoption items");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/preview", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await startGiniBulkBaselineAdoptionPreview(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to start the read-only baseline adoption preview");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/recovery/preview", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await startGiniBulkBaselineAdoptionRecoveryPreview(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to start the read-only adoption recovery preview");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/recovery/inventory", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await startGiniBulkBaselineAdoptionRecoveryInventory(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to start the read-only adoption recovery inventory");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/pilot/prepare", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await prepareGiniBulkBaselineAdoptionPilot(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to prepare the limited baseline adoption pilot");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/bulk/prepare", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await prepareGiniBulkBaselineAdoptionBulk(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to prepare bulk baseline adoption");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/confirm", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await confirmGiniBulkBaselineAdoption(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm the approved baseline adoption scope");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/start", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await startGiniBulkBaselineAdoption(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to start baseline adoption");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/pause", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await pauseGiniBulkBaselineAdoption(), ""));
  } catch (err) {
    fail(res, err, "Failed to pause baseline adoption");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/resume", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await resumeGiniBulkBaselineAdoption(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to resume baseline adoption");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/review", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await submitAdoptionCompletionReview(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to record the adoption completion review");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/rejected-recovery", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await recoverRejectedAdoptionProducts(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to recover rejected adoption products");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/rejected-repair", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await repairPartialRejectedAdoptionPersistence(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to repair partial rejected adoption persistence");
  }
});

giniBulkBaselineAdoptionRouter.post("/platforms/gini/baseline-adoption/cancel", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await cancelGiniBulkBaselineAdoption(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to cancel baseline adoption");
  }
});
