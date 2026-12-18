import { Router } from "express";
import { Commission } from "../models/Commission.js";
import { Product } from "../models/Product.js";
import { explainCommissionMatch } from "../utils/commission.js";
import { giniSkuKey } from "../utils/giniSyncOnePlan.js";

export const SKU_8096_PRODUCT_ID = "6ab76c9bf5a4cb275fae3e9d";
export const SKU_8096 = "8096";
export const SKU_8096_COMMISSION_TIE_PATH = "/platforms/gini/products/6ab76c9bf5a4cb275fae3e9d/commission-tie";

export const COMMISSION_TIE_CLOSED = Object.freeze({
  ruleFound: false,
  ambiguous: false,
  tieFree: false,
});

export function commissionTieBody(product, rules) {
  const explained = explainCommissionMatch(product, rules);
  const ruleFound = Boolean(explained?.rule);
  const ambiguous = explained?.ambiguous === true;
  return {
    ruleFound,
    ambiguous,
    tieFree: ruleFound === true && ambiguous === false,
  };
}

function sendTie(res, status, body) {
  const ruleFound = body?.ruleFound === true;
  const ambiguous = body?.ambiguous === true;
  res.status(status).json({
    ruleFound,
    ambiguous,
    tieFree: ruleFound === true && ambiguous === false,
  });
}

export async function sendSku8096CommissionTie(_req, res) {
  try {
    const product = await Product.findById(SKU_8096_PRODUCT_ID);
    if (!product || giniSkuKey(product.itemCode) !== giniSkuKey(SKU_8096)) {
      return sendTie(res, 404, COMMISSION_TIE_CLOSED);
    }
    const rules = await Commission.find({ partner: "gini", isActive: { $ne: false } });
    return sendTie(res, 200, commissionTieBody(product, rules));
  } catch {
    return sendTie(res, 500, COMMISSION_TIE_CLOSED);
  }
}

function rejectNonGet(req, res, next) {
  if (req.method === "GET") return next();
  return sendTie(res, 405, COMMISSION_TIE_CLOSED);
}

export const giniCommissionTieRouter = Router();
giniCommissionTieRouter.use(SKU_8096_COMMISSION_TIE_PATH, rejectNonGet);
giniCommissionTieRouter.get(SKU_8096_COMMISSION_TIE_PATH, sendSku8096CommissionTie);
