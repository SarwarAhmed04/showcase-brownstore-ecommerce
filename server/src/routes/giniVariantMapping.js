import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  approveGiniVariantSku,
  assignGiniVariantLocal,
  clearGiniColorMapping,
  clearGiniSizeMapping,
  getGiniAttributeSnapshot,
  getGiniColorMappingSummary,
  getGiniSizeMappingSummary,
  getGiniVariantPreview,
  getGiniVariantSummary,
  listGiniColorMappings,
  listGiniSizeMappings,
  listGiniVariantProducts,
  refreshGiniAttributes,
  saveGiniColorMapping,
  saveGiniSizeMapping,
} from "../services/giniVariantMapping.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniVariantMappingRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini variant mapping route error");
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
  });
}

giniVariantMappingRouter.get("/platforms/gini/attributes", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniAttributeSnapshot(), ""));
  } catch (err) {
    fail(res, err, "Failed to load cached Gini attributes");
  }
});

giniVariantMappingRouter.post("/platforms/gini/attributes/refresh", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await refreshGiniAttributes(), ""));
  } catch (err) {
    fail(res, err, "Failed to refresh Gini attributes");
  }
});

giniVariantMappingRouter.get("/platforms/gini/color-mapping", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniColorMappingSummary(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini color mapping summary");
  }
});

giniVariantMappingRouter.get("/platforms/gini/color-mapping/colors", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniColorMappings(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Gini color mappings");
  }
});

giniVariantMappingRouter.put("/platforms/gini/color-mapping/colors/:colorKey", async (req, res) => {
  try {
    const saved = await saveGiniColorMapping({
      colorKey: decodeURIComponent(req.params.colorKey || ""),
      giniColorValue: req.body?.giniColorValue,
      revision: req.body?.revision,
    });
    res.json(assertNoGiniSecretLeak(saved, ""));
  } catch (err) {
    fail(res, err, "Failed to save Gini color mapping");
  }
});

giniVariantMappingRouter.delete("/platforms/gini/color-mapping/colors/:colorKey", async (req, res) => {
  try {
    const cleared = await clearGiniColorMapping(decodeURIComponent(req.params.colorKey || ""));
    res.json(assertNoGiniSecretLeak(cleared, ""));
  } catch (err) {
    fail(res, err, "Failed to clear Gini color mapping");
  }
});

giniVariantMappingRouter.get("/platforms/gini/size-mapping", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniSizeMappingSummary(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini size mapping summary");
  }
});

giniVariantMappingRouter.get("/platforms/gini/size-mapping/sizes", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniSizeMappings(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Gini size mappings");
  }
});

giniVariantMappingRouter.put("/platforms/gini/size-mapping/sizes/:sizeKey", async (req, res) => {
  try {
    const saved = await saveGiniSizeMapping({
      sizeKey: decodeURIComponent(req.params.sizeKey || ""),
      giniSizeValue: req.body?.giniSizeValue,
      revision: req.body?.revision,
    });
    res.json(assertNoGiniSecretLeak(saved, ""));
  } catch (err) {
    fail(res, err, "Failed to save Gini size mapping");
  }
});

giniVariantMappingRouter.delete("/platforms/gini/size-mapping/sizes/:sizeKey", async (req, res) => {
  try {
    const cleared = await clearGiniSizeMapping(decodeURIComponent(req.params.sizeKey || ""));
    res.json(assertNoGiniSecretLeak(cleared, ""));
  } catch (err) {
    fail(res, err, "Failed to clear Gini size mapping");
  }
});

giniVariantMappingRouter.get("/platforms/gini/variants", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniVariantSummary(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini variant summary");
  }
});

giniVariantMappingRouter.get("/platforms/gini/variants/products", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniVariantProducts(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Gini variant products");
  }
});

giniVariantMappingRouter.get("/platforms/gini/variants/sizes", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniSizeMappings(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Gini size mappings");
  }
});

giniVariantMappingRouter.put("/platforms/gini/variants/sizes/:sizeKey", async (req, res) => {
  try {
    const saved = await saveGiniSizeMapping({
      sizeKey: decodeURIComponent(req.params.sizeKey || ""),
      giniSizeValue: req.body?.giniSizeValue,
      revision: req.body?.revision,
    });
    res.json(assertNoGiniSecretLeak(saved, ""));
  } catch (err) {
    fail(res, err, "Failed to save Gini size mapping");
  }
});

giniVariantMappingRouter.delete("/platforms/gini/variants/sizes/:sizeKey", async (req, res) => {
  try {
    const cleared = await clearGiniSizeMapping(decodeURIComponent(req.params.sizeKey || ""));
    res.json(assertNoGiniSecretLeak(cleared, ""));
  } catch (err) {
    fail(res, err, "Failed to clear Gini size mapping");
  }
});

giniVariantMappingRouter.get("/platforms/gini/variants/products/:productId", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniVariantPreview(req.params.productId), ""));
  } catch (err) {
    fail(res, err, "Failed to preview Gini variants");
  }
});

giniVariantMappingRouter.put("/platforms/gini/variants/products/:productId/sku", async (req, res) => {
  try {
    const saved = await approveGiniVariantSku({
      productId: req.params.productId,
      variantId: req.body?.variantId,
      sizeId: req.body?.sizeId,
      sku: req.body?.sku,
      revision: req.body?.revision,
    });
    res.json(assertNoGiniSecretLeak(saved, ""));
  } catch (err) {
    fail(res, err, "Failed to approve local variant SKU");
  }
});

giniVariantMappingRouter.put("/platforms/gini/variants/products/:productId/assignment", async (req, res) => {
  try {
    const saved = await assignGiniVariantLocal({
      productId: req.params.productId,
      variantId: req.body?.variantId,
      colorKey: req.body?.colorKey,
      imageUrl: req.body?.imageUrl,
    });
    res.json(assertNoGiniSecretLeak(saved, ""));
  } catch (err) {
    fail(res, err, "Failed to save local variant assignment");
  }
});
