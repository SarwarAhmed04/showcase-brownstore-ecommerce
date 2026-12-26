import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  cancelGiniChangedPreview,
  cancelGiniChangedSync,
  confirmGiniChangedSync,
  getGiniChangedPreviewStatus,
  getGiniChangedSyncStatus,
  listGiniChangedPreviewResults,
  listGiniChangedSyncItems,
  pauseGiniChangedPreview,
  pauseGiniChangedSync,
  prepareGiniChangedSync,
  prepareNextGiniChangedSync,
  restoreGiniChangedSync,
  resumeGiniChangedPreview,
  resumeGiniChangedSync,
  startGiniChangedPreview,
  streamGiniChangedPreviewCsv,
} from "../services/giniChangedSync.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniChangedSyncRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini changed sync route error");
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

giniChangedSyncRouter.get("/platforms/gini/changed-sync", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniChangedSyncStatus(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Changed Sync status");
  }
});

giniChangedSyncRouter.get("/platforms/gini/changed-sync/preview", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniChangedPreviewStatus(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Changed Preview status");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/preview", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await startGiniChangedPreview(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to start Changed Preview");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/preview/pause", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await pauseGiniChangedPreview(), ""));
  } catch (err) {
    fail(res, err, "Failed to pause Changed Preview");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/preview/resume", async (_req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await resumeGiniChangedPreview(), ""));
  } catch (err) {
    fail(res, err, "Failed to resume Changed Preview");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/preview/cancel", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await cancelGiniChangedPreview(), ""));
  } catch (err) {
    fail(res, err, "Failed to cancel Changed Preview");
  }
});

giniChangedSyncRouter.get("/platforms/gini/changed-sync/products", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniChangedPreviewResults(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Changed Preview products");
  }
});

giniChangedSyncRouter.get("/platforms/gini/changed-sync/export", async (req, res) => {
  try {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=gini-changed-preview.csv");
    await streamGiniChangedPreviewCsv(req.query, res);
    res.end();
  } catch (err) {
    fail(res, err, "Failed to export Changed Preview");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/prepare", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await prepareGiniChangedSync(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to prepare Changed Sync");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/prepare-next", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await prepareNextGiniChangedSync(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to prepare the next Changed Sync batch");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/restore", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await restoreGiniChangedSync(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to restore Changed Sync confirmation");
  }
});

giniChangedSyncRouter.get("/platforms/gini/changed-sync/items", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniChangedSyncItems(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Changed Sync results");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/confirm", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await confirmGiniChangedSync(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm Changed Sync");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/pause", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await pauseGiniChangedSync(), ""));
  } catch (err) {
    fail(res, err, "Failed to pause Changed Sync");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/resume", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await resumeGiniChangedSync(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to resume Changed Sync");
  }
});

giniChangedSyncRouter.post("/platforms/gini/changed-sync/cancel", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await cancelGiniChangedSync(), ""));
  } catch (err) {
    fail(res, err, "Failed to cancel Changed Sync");
  }
});
