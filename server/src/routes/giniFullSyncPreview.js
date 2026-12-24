import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  cancelGiniFullSyncPreview,
  getGiniFullSyncPreviewFilters,
  getGiniFullSyncPreviewResult,
  getGiniFullSyncPreviewStatus,
  listGiniFullSyncPreviewResults,
  pauseGiniFullSyncPreview,
  refreshGiniFullSyncPreviewResults,
  resumeGiniFullSyncPreview,
  startGiniFullSyncPreview,
  startGiniRemoteVerification,
  streamGiniFullSyncPreviewCsv,
} from "../services/giniFullSyncPreview.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniFullSyncPreviewRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini full sync preview route error");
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

giniFullSyncPreviewRouter.get("/platforms/gini/full-sync-preview", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniFullSyncPreviewStatus(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Full Sync Preview status");
  }
});

giniFullSyncPreviewRouter.get("/platforms/gini/full-sync-preview/filters", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniFullSyncPreviewFilters(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Full Sync Preview filters");
  }
});

giniFullSyncPreviewRouter.post("/platforms/gini/full-sync-preview/generate", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await startGiniFullSyncPreview(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to generate Full Sync Preview");
  }
});

giniFullSyncPreviewRouter.post("/platforms/gini/full-sync-preview/verify-remote", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await startGiniRemoteVerification(req.body || {}), ""));
  } catch (err) {
    fail(res, err, "Failed to start remote verification");
  }
});

giniFullSyncPreviewRouter.post("/platforms/gini/full-sync-preview/pause", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await pauseGiniFullSyncPreview(), ""));
  } catch (err) {
    fail(res, err, "Failed to pause Full Sync Preview");
  }
});

giniFullSyncPreviewRouter.post("/platforms/gini/full-sync-preview/resume", async (_req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await resumeGiniFullSyncPreview(), ""));
  } catch (err) {
    fail(res, err, "Failed to resume Full Sync Preview");
  }
});

giniFullSyncPreviewRouter.post("/platforms/gini/full-sync-preview/cancel", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await cancelGiniFullSyncPreview(), ""));
  } catch (err) {
    fail(res, err, "Failed to cancel Full Sync Preview");
  }
});

giniFullSyncPreviewRouter.post("/platforms/gini/full-sync-preview/refresh", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await refreshGiniFullSyncPreviewResults(), ""));
  } catch (err) {
    fail(res, err, "Failed to refresh Full Sync Preview results");
  }
});

giniFullSyncPreviewRouter.get("/platforms/gini/full-sync-preview/products", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniFullSyncPreviewResults(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Full Sync Preview products");
  }
});

giniFullSyncPreviewRouter.get("/platforms/gini/full-sync-preview/products/:id", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniFullSyncPreviewResult(req.params.id), ""));
  } catch (err) {
    fail(res, err, "Failed to load Full Sync Preview product");
  }
});

giniFullSyncPreviewRouter.get("/platforms/gini/full-sync-preview/export", async (req, res) => {
  try {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=gini-full-sync-preview.csv");
    await streamGiniFullSyncPreviewCsv(req.query, res);
    res.end();
  } catch (err) {
    fail(res, err, "Failed to export Full Sync Preview");
  }
});
