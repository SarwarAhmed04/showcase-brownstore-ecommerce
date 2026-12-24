import { Router } from "express";
import { GiniClientError } from "../services/giniClient.js";
import {
  cancelGiniCatalogAudit,
  exportGiniAuditCsv,
  getGiniAuditProduct,
  getGiniAuditStatus,
  listGiniAuditProducts,
  startGiniCatalogAudit,
} from "../services/giniCatalogAudit.js";
import { assertNoGiniSecretLeak } from "../utils/giniRedact.js";

export const giniCatalogAuditRouter = Router();

function fail(res, err, fallback) {
  if (err instanceof GiniClientError) {
    return res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({
      message: err.message || fallback,
      code: err.code || undefined,
    });
  }
  const status = Number(err?.status) || 500;
  if (status >= 500) console.error("Gini audit route error");
  return res.status(status >= 400 && status < 600 ? status : 500).json({
    message: status >= 500 ? fallback : err?.message || fallback,
  });
}

giniCatalogAuditRouter.get("/platforms/gini/audit", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniAuditStatus(), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini audit status");
  }
});

giniCatalogAuditRouter.post("/platforms/gini/audit/scan", async (_req, res) => {
  try {
    res.status(202).json(assertNoGiniSecretLeak(await startGiniCatalogAudit(), ""));
  } catch (err) {
    fail(res, err, "Failed to start Gini catalog audit");
  }
});

giniCatalogAuditRouter.post("/platforms/gini/audit/cancel", async (_req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await cancelGiniCatalogAudit(), ""));
  } catch (err) {
    fail(res, err, "Failed to cancel Gini catalog audit");
  }
});

giniCatalogAuditRouter.get("/platforms/gini/audit/products", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await listGiniAuditProducts(req.query), ""));
  } catch (err) {
    fail(res, err, "Failed to list Gini audit products");
  }
});

giniCatalogAuditRouter.get("/platforms/gini/audit/products/:id", async (req, res) => {
  try {
    res.json(assertNoGiniSecretLeak(await getGiniAuditProduct(req.params.id), ""));
  } catch (err) {
    fail(res, err, "Failed to load Gini audit product");
  }
});

giniCatalogAuditRouter.get("/platforms/gini/audit/export", async (_req, res) => {
  try {
    const csv = await exportGiniAuditCsv();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=gini-old-products-audit.csv");
    res.send(csv);
  } catch (err) {
    fail(res, err, "Failed to export Gini audit");
  }
});
