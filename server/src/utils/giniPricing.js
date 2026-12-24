import { Commission } from "../models/Commission.js";
import {
  applyCommissionRate,
  explainCommissionMatch,
  resolveCommissionRate,
  winningCommission,
} from "./commission.js";
import { partnerPricePreview } from "./partnerCatalog.js";
import { toResolvedProduct } from "./productView.js";
import { resolveBrownStorePrice, readRegularIbsherPrice } from "./ibsherPrice.js";
import { productVariants } from "./giniSkuGroups.js";

export const GINI_PARTNER = "gini";

export async function loadGiniCommissionRules({ activeOnly = false } = {}) {
  const filter = { partner: GINI_PARTNER };
  if (activeOnly) filter.isActive = { $ne: false };
  return Commission.find(filter).lean();
}

function money(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount * 100) / 100 : null;
}

function commissionAmount(storePrice, rawPrice) {
  if (storePrice == null || rawPrice == null) return null;
  return money(rawPrice - storePrice);
}

function ruleSummary(rule, rate) {
  if (!rule) return null;
  return {
    id: String(rule._id || rule.id || ""),
    scope: rule.scope,
    targetId: String(rule.targetId || ""),
    targetName: rule.targetName || null,
    percentage: rate,
    filterPath: rule.scope === "filter" ? rule.filterPath || null : null,
    isActive: rule.isActive !== false,
  };
}

function noRuleNote() {
  return "No Gini commission rule applies. The existing BrownStore resolver uses a 0% commission and still rounds the final platform price up to the next 250 IQD.";
}

function winningNote(rule, ambiguous) {
  if (ambiguous) {
    return "Price Review Required: more than one active Gini commission rule ties at the winning precedence.";
  }
  if (!rule) return noRuleNote();
  return `Selected the ${rule.scope} rule because it is the highest-precedence matching active Gini commission.`;
}

export function previewGiniProductPrice(product, rules) {
  const giniRules = (rules || []).filter((rule) => !rule.partner || rule.partner === GINI_PARTNER);
  const resolved = toResolvedProduct(product);
  const source = resolveBrownStorePrice(product, product?.overrides);
  const preview = partnerPricePreview(product, giniRules);
  const match = explainCommissionMatch(product, giniRules);
  const rule = match.rule || winningCommission(product, giniRules);
  const rate = rule && Number.isFinite(Number(rule.percentage)) ? Number(rule.percentage) : resolveCommissionRate(product, giniRules);
  const priceReview = Boolean(preview.priceReview || match.ambiguous || source.priceReview);
  const priceReviewReason = match.ambiguous
    ? "ambiguous_commission"
    : preview.priceReviewReason || source.priceReviewReason || "";
  return {
    storePrice: preview.storePrice,
    regularPrice: source.price,
    discountPrice: source.discountPrice || 0,
    hasDiscount: Boolean(source.hasDiscount),
    importedDiscountPrice: source.importedDiscountPrice || 0,
    sellingPrice: source.sellingPrice,
    winningRule: ruleSummary(rule, rate),
    commissionScope: rule?.scope || null,
    commissionPercentage: rule ? rate : 0,
    commissionAmount: priceReview ? null : commissionAmount(preview.storePrice, preview.rawPrice),
    rawPrice: priceReview ? null : preview.rawPrice,
    finalPrice: priceReview ? null : preview.price,
    noRuleApplies: !rule,
    ambiguous: Boolean(match.ambiguous),
    priceReview,
    priceReviewReason,
    pricingStatus: priceReview ? "price_review" : "resolved",
    selectionNote: priceReview && !match.ambiguous
      ? "Price Review Required: the BrownStore selling price is missing or ambiguous."
      : winningNote(rule, match.ambiguous),
    available: resolved ? resolved.isActive !== false && resolved.outOfStock !== true : false,
    stock: resolved?.stock ?? 0,
  };
}

function readOptionalPrice(value) {
  if (value == null || value === "") return { present: false, ok: true, price: null, reason: "" };
  const parsed = readRegularIbsherPrice(value);
  return { present: true, ok: parsed.ok, price: parsed.price, reason: parsed.reason };
}

export function resolveGiniVariantBasePrice(product, variant, size) {
  const sizePrice = readOptionalPrice(size?.price);
  if (sizePrice.present) {
    return sizePrice.ok
      ? { ok: true, price: sizePrice.price, source: "size" }
      : { ok: false, price: null, source: "size", reason: sizePrice.reason || "ambiguous_regular_price" };
  }
  const variantPrice = readOptionalPrice(variant?.price);
  if (variantPrice.present) {
    return variantPrice.ok
      ? { ok: true, price: variantPrice.price, source: "variant" }
      : { ok: false, price: null, source: "variant", reason: variantPrice.reason || "ambiguous_regular_price" };
  }
  const source = resolveBrownStorePrice(product, product?.overrides);
  if (source.priceReview || source.sellingPrice == null) {
    return {
      ok: false,
      price: null,
      source: "product",
      reason: source.priceReviewReason || "missing_regular_price",
    };
  }
  return { ok: true, price: source.sellingPrice, source: "product" };
}

export function previewGiniVariantPrices(product, plan, rules) {
  const productPreview = previewGiniProductPrice(product, rules);
  const variants = productVariants(product);
  const variantById = new Map(variants.map((variant) => [String(variant?._id || variant?.id || ""), variant]));
  const rows = (plan?.rows || []).map((row) => {
    const variant = variantById.get(String(row.variantId || "")) || null;
    const size = (variant?.sizes || []).find((item) => String(item?._id || item?.id || "") === String(row.sizeId || "")) || null;
    const base = resolveGiniVariantBasePrice(product, variant, size);
    if (!base.ok || productPreview.ambiguous) {
      return {
        variantId: row.variantId,
        sizeId: row.sizeId,
        sourcePrice: null,
        priceSource: base.source,
        winningRule: productPreview.winningRule,
        commissionPercentage: productPreview.commissionPercentage,
        commissionAmount: null,
        rawPrice: null,
        finalPrice: null,
        priceReview: true,
        priceReviewReason: productPreview.ambiguous ? "ambiguous_commission" : base.reason,
        pricingStatus: "price_review",
      };
    }
    const rate = productPreview.commissionPercentage;
    const rawPrice = money(Math.max(0, base.price * (1 + rate / 100)));
    const finalPrice = applyCommissionRate(base.price, rate);
    return {
      variantId: row.variantId,
      sizeId: row.sizeId,
      sourcePrice: base.price,
      priceSource: base.source,
      winningRule: productPreview.winningRule,
      commissionPercentage: rate,
      commissionAmount: commissionAmount(base.price, rawPrice),
      rawPrice,
      finalPrice,
      priceReview: false,
      priceReviewReason: "",
      pricingStatus: "resolved",
    };
  });
  return {
    product: productPreview,
    rows,
    priceReview: productPreview.priceReview || rows.some((row) => row.priceReview),
  };
}
