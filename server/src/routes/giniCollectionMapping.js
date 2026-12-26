import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  clearGiniCollectionMapping,
  getGiniCategorySnapshot,
  getGiniCollectionMappingSummary,
  listGiniCollectionMappings,
  refreshGiniCategories,
  saveGiniCollectionMapping,
} from "../services/giniCollectionMapping.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniCollectionMappingRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini collection mapping route error");
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
  });
}

giniCollectionMappingRouter.get("/platforms/gini/collection-mapping", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniCollectionMappingSummary(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini collection mapping summary");
  }
});

giniCollectionMappingRouter.get("/platforms/gini/collection-mapping/collections", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniCollectionMappings(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Gini collection mappings");
  }
});

giniCollectionMappingRouter.get("/platforms/gini/collection-mapping/categories", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniCategorySnapshot(), ""));
  } catch (err) {
    fail(res, err, "Failed to load cached Gini categories");
  }
});

giniCollectionMappingRouter.post("/platforms/gini/collection-mapping/categories/refresh", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await refreshGiniCategories(), ""));
  } catch (err) {
    fail(res, err, "Failed to refresh Gini categories");
  }
});

giniCollectionMappingRouter.put("/platforms/gini/collection-mapping/collections/:collectionId", async (req, res) => {
  try {
    const saved = await saveGiniCollectionMapping({
      collectionId: decodeURIComponent(req.params.collectionId || ""),
      giniCategoryId: req.body?.giniCategoryId,
      giniSubcategoryId: req.body?.giniSubcategoryId,
      revision: req.body?.revision,
      acknowledgeMixedHierarchy: req.body?.acknowledgeMixedHierarchy === true,
    });
    res.json(assertNoGiniSecretLeak(saved, ""));
  } catch (err) {
    fail(res, err, "Failed to save Gini collection mapping");
  }
});

giniCollectionMappingRouter.delete("/platforms/gini/collection-mapping/collections/:collectionId", async (req, res) => {
  try {
    const cleared = await clearGiniCollectionMapping(decodeURIComponent(req.params.collectionId || ""));
    res.json(assertNoGiniSecretLeak(cleared, ""));
  } catch (err) {
    fail(res, err, "Failed to clear Gini collection mapping");
  }
});
