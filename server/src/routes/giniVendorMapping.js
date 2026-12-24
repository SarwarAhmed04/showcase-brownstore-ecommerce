import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  clearGiniVendorMapping,
  getGiniVendorMappingSummary,
  listGiniDuplicateGroups,
  refreshGiniDuplicateGroups,
  saveGiniVendorMapping,
} from "../services/giniVendorMapping.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniVendorMappingRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini vendor mapping route error");
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
  });
}

giniVendorMappingRouter.get("/platforms/gini/vendor-mapping", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniVendorMappingSummary(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini vendor mapping summary");
  }
});

giniVendorMappingRouter.get("/platforms/gini/vendor-mapping/groups", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniDuplicateGroups(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Gini duplicate SKU groups");
  }
});

giniVendorMappingRouter.post("/platforms/gini/vendor-mapping/refresh", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await refreshGiniDuplicateGroups(), ""));
  } catch (err) {
    fail(res, err, "Failed to refresh Gini duplicate SKU groups");
  }
});

giniVendorMappingRouter.put("/platforms/gini/vendor-mapping/groups/:groupKey", async (req, res) => {
  try {
    const saved = await saveGiniVendorMapping({
      groupKey: decodeURIComponent(req.params.groupKey || ""),
      productId: req.body?.productId,
      revision: req.body?.revision,
    });
    res.json(assertNoGiniSecretLeak(saved, ""));
  } catch (err) {
    fail(res, err, "Failed to save Gini vendor mapping");
  }
});

giniVendorMappingRouter.delete("/platforms/gini/vendor-mapping/groups/:groupKey", async (req, res) => {
  try {
    const cleared = await clearGiniVendorMapping(decodeURIComponent(req.params.groupKey || ""));
    res.json(assertNoGiniSecretLeak(cleared, ""));
  } catch (err) {
    fail(res, err, "Failed to clear Gini vendor mapping");
  }
});
