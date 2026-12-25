import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  cancelGiniFullSync,
  confirmGiniFullSync,
  getGiniFullSyncPreflight,
  getGiniFullSyncStatus,
  listGiniFullSyncHistory,
  listGiniFullSyncItems,
  listGiniFullSyncPreviewProducts,
  pauseGiniFullSync,
  prepareGiniFullSync,
  recordGiniFullSyncBackup,
  recoverGiniFullSync,
  recoverGiniFullSyncVariantItem,
  reconcileGiniFullSync,
  resumeGiniFullSync,
  retryFailedGiniFullSync,
  streamGiniFullSyncCsv,
  updateGiniFullSyncBatchLimit,
} from "../services/giniFullSync.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniFullSyncRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini full sync route error");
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

giniFullSyncRouter.get("/platforms/gini/full-sync", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniFullSyncStatus(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Full Sync status");
  }
});

giniFullSyncRouter.get("/platforms/gini/full-sync/preflight", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniFullSyncPreflight(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Full Sync preflight");
  }
});

giniFullSyncRouter.get("/platforms/gini/full-sync/products", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniFullSyncPreviewProducts(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Full Sync products");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/prepare", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await prepareGiniFullSync(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to prepare Full Sync execution");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/confirm", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await confirmGiniFullSync(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to confirm Full Sync execution");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/pause", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await pauseGiniFullSync(), ""));
  } catch (err) {
    fail(res, err, "Failed to pause Full Sync");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/resume", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await resumeGiniFullSync(administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to resume Full Sync");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/cancel", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await cancelGiniFullSync(), ""));
  } catch (err) {
    fail(res, err, "Failed to cancel Full Sync");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/retry-failed", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await retryFailedGiniFullSync(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to retry Full Sync products");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/reconcile", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await reconcileGiniFullSync(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to reconcile Full Sync products");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/recover", async (req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await recoverGiniFullSync(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to recover Full Sync");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/recover-variants", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await recoverGiniFullSyncVariantItem(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to recover Full Sync variants");
  }
});

giniFullSyncRouter.get("/platforms/gini/full-sync/items", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniFullSyncItems(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Full Sync items");
  }
});

giniFullSyncRouter.get("/platforms/gini/full-sync/history", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniFullSyncHistory(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to load Full Sync history");
  }
});

giniFullSyncRouter.get("/platforms/gini/full-sync/export", async (req, res) => {
  try {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=gini-full-sync.csv");
    await streamGiniFullSyncCsv(req.query, res);
    res.end();
  } catch (err) {
    fail(res, err, "Failed to export Full Sync history");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/backup", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await recordGiniFullSyncBackup(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to record backup evidence");
  }
});

giniFullSyncRouter.post("/platforms/gini/full-sync/batch-limit", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await updateGiniFullSyncBatchLimit(req.body || {}, administrator(req)), ""));
  } catch (err) {
    fail(res, err, "Failed to update the Full Sync batch limit");
  }
});
