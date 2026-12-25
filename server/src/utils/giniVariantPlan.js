import fs from "node:fs";
import path from "node:path";
import { UPLOAD_ROOT } from "./categoryView.js";
import { normalizeGiniSku, productDisplayName, vendorFromProduct } from "./giniSkuMatch.js";
import {
  effectiveParentSku,
  productAvailability,
  productImage,
  productPrice,
  productVariants,
} from "./giniSkuGroups.js";

export const GINI_SKU_MAX = 255;
export const GINI_IMAGE_MAX_BYTES = 5120 * 1024;
const ALLOWED_IMAGE = /\.(jpe?g|png|webp)(?:$|\?)/i;
const CSS_COLORS = new Set([
  "black",
  "white",
  "red",
  "blue",
  "green",
  "yellow",
  "orange",
  "purple",
  "pink",
  "brown",
  "gray",
  "grey",
  "silver",
  "gold",
  "beige",
  "navy",
]);

export function localizedLabels(value) {
  if (value == null) return { ku: "", en: "", ar: "" };
  if (typeof value === "string") {
    const text = value.trim();
    return { ku: text, en: text, ar: text };
  }
  return {
    ku: String(value.ku || "").trim(),
    en: String(value.en || "").trim(),
    ar: String(value.ar || "").trim(),
  };
}

export function colorKeyFromColor(color) {
  const labels = localizedLabels(color);
  if (!labels.en && !labels.ku && !labels.ar) return "";
  const en = labels.en.toLowerCase();
  const ku = labels.ku.toLowerCase();
  const ar = labels.ar.toLowerCase();
  // Empty translations, or translations copied from English by the product editor,
  // must keep the same durable key as the original IBSHER color.
  const canonKu = !ku || (en && ku === en) ? "" : ku;
  const canonAr = !ar || (en && ar === en) ? "" : ar;
  return [en, canonKu, canonAr].join("|");
}

export function canonicalColorKey(colorKey) {
  const [en = "", ku = "", ar = ""] = String(colorKey || "").split("|");
  return colorKeyFromColor({ en, ku, ar });
}

export function sizeKeyFromSize(size) {
  return String(size || "")
    .trim()
    .toLowerCase();
}

export function colorSwatch(labels) {
  const name = String(labels?.en || "").trim().toLowerCase();
  return CSS_COLORS.has(name) ? name : "";
}

export function normalizeOutboundSku(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, "-");
}

export function validateGiniSku(value) {
  const sku = normalizeOutboundSku(value);
  if (!sku) return { ok: false, reason: "missing_sku" };
  if (sku.length > GINI_SKU_MAX) return { ok: false, reason: "sku_too_long" };
  return { ok: true, sku };
}

export function candidateVariantSku({ parentSku, ibsherId, variantId, sizeId, simple }) {
  if (simple) return normalizeOutboundSku(parentSku || ibsherId);
  const parts = [parentSku || ibsherId, variantId, sizeId].map((item) => String(item || "").trim()).filter(Boolean);
  return normalizeOutboundSku(parts.join("-"));
}

function imageUrl(image) {
  return String(image?.url || image || "").trim();
}

export function variantImages(variant) {
  return (Array.isArray(variant?.images) ? variant.images : [])
    .map((image) => ({
      id: String(image?._id || image?.id || ""),
      url: imageUrl(image),
      isMain: image?.isMain === true,
    }))
    .filter((image) => image.url);
}

export function primaryVariantImage(variant, assignedUrl = "") {
  if (assignedUrl) return assignedUrl;
  const images = variantImages(variant);
  return images.find((image) => image.isMain)?.url || images[0]?.url || "";
}

function localUploadPath(url) {
  const raw = String(url || "").split("?")[0];
  const markers = ["/api/media/uploads/", "/media/uploads/", "/uploads/"];
  for (const marker of markers) {
    const index = raw.indexOf(marker);
    if (index !== -1) return path.join(UPLOAD_ROOT, raw.slice(index + marker.length));
  }
  return "";
}

export function validateVariantImage(url) {
  const value = String(url || "").trim();
  if (!value) return { ok: false, reason: "missing_image", sizeStatus: "missing" };
  if (!ALLOWED_IMAGE.test(value.split("?")[0])) {
    return { ok: false, reason: "invalid_image_format", sizeStatus: "unchecked" };
  }
  const file = localUploadPath(value);
  if (file && fs.existsSync(file)) {
    const size = fs.statSync(file).size;
    if (size > GINI_IMAGE_MAX_BYTES) {
      return { ok: false, reason: "image_too_large", sizeStatus: "too_large", bytes: size };
    }
    return { ok: true, reason: "", sizeStatus: "ok", bytes: size };
  }
  return { ok: true, reason: "", sizeStatus: "unverified" };
}

function sizeLabelsForVariant(variant) {
  const labels = new Set();
  for (const size of variant?.sizes || []) {
    const key = sizeKeyFromSize(size?.size);
    if (key) labels.add(key);
  }
  return labels;
}

export function productHasGenuineSizeDimension(product) {
  const variants = productVariants(product);
  if (variants.some((variant) => (Array.isArray(variant?.sizes) ? variant.sizes.length : 0) > 1)) {
    return true;
  }
  const byColor = new Map();
  for (const variant of variants) {
    const color = colorKeyFromColor(variant?.color) || "_";
    const labels = byColor.get(color) || new Set();
    for (const key of sizeLabelsForVariant(variant)) labels.add(key);
    byColor.set(color, labels);
  }
  return [...byColor.values()].some((labels) => labels.size > 1);
}

export function productHasAmbiguousSizeStructure(product) {
  if (productHasGenuineSizeDimension(product)) return false;
  const variants = productVariants(product);
  const labels = new Set();
  let singleSizeVariants = 0;
  for (const variant of variants) {
    const sizes = Array.isArray(variant?.sizes) ? variant.sizes : [];
    if (sizes.length === 1) singleSizeVariants += 1;
    for (const key of sizeLabelsForVariant(variant)) labels.add(key);
  }
  return singleSizeVariants > 1 && labels.size > 1;
}

export function productHasGenuineVariants(product) {
  const variants = productVariants(product);
  const colors = new Set(variants.map((variant) => colorKeyFromColor(variant?.color)).filter(Boolean));
  return colors.size > 1 || productHasGenuineSizeDimension(product);
}

export function classifyProductShape(product) {
  const variants = productVariants(product);
  if (!variants.length) return "missing_variants";
  if (productHasAmbiguousSizeStructure(product)) return "ambiguous";
  const colors = new Set(variants.map((variant) => colorKeyFromColor(variant?.color)).filter(Boolean));
  const genuineSize = productHasGenuineSizeDimension(product);
  const genuine = colors.size > 1 || genuineSize;
  if (!genuine) return "simple";
  if (colors.size > 1 && genuineSize) return "color_size";
  if (colors.size > 1) return "color_only";
  return "size_only";
}

export function isSupportedVariantShape(shape) {
  return shape === "color_only" || shape === "size_only" || shape === "color_size";
}

export function variantShapeRequiresColor(shape) {
  return shape === "color_only" || shape === "color_size";
}

export function variantShapeRequiresSize(shape) {
  return shape === "size_only" || shape === "color_size";
}

export function planProductVariants(product, context = {}) {
  const variants = productVariants(product);
  const parentSku = effectiveParentSku(product);
  const ibsherId = String(product?.ibsherId || "");
  const shape = classifyProductShape(product);
  const simple = shape === "simple";
  const rows = [];
  const issues = new Set();
  if (!variants.length) issues.add("missing_variants");

  for (const variant of variants) {
    const variantId = String(variant?._id || variant?.id || "").trim();
    const colorKey = colorKeyFromColor(variant?.color);
    const labels = localizedLabels(variant?.color);
    const assigned = context.assignments?.get(`${String(product._id)}:${variantId}`) || null;
    const effectiveColorKey = assigned?.assignedColorKey || colorKey;
    if (!effectiveColorKey) issues.add("missing_color");
    const images = variantImages(variant);
    const image = primaryVariantImage(variant, assigned?.assignedImageUrl || "");
    const imageCheck = validateVariantImage(image);
    if (!imageCheck.ok) issues.add(imageCheck.reason);
    const sizes = Array.isArray(variant?.sizes) && variant.sizes.length ? variant.sizes : [null];
    if (!variant?.sizes?.length) issues.add("missing_stock");
    if (!variantId) issues.add("missing_source_id");
    for (const size of sizes) {
      const sizeId = String(size?._id || size?.id || "").trim();
      const sizeLabel = String(size?.size || "").trim();
      const sizeKey = sizeKeyFromSize(sizeLabel);
      if (productHasGenuineSizeDimension(product) && !sizeId) issues.add("missing_source_id");
      const stock = size && size.stockQuantity != null && Number.isFinite(Number(size.stockQuantity))
        ? Number(size.stockQuantity)
        : null;
      if (stock == null) {
        issues.add("missing_stock");
        if (product?.overrides?.stock != null && Number.isFinite(Number(product.overrides.stock))) {
          issues.add("ambiguous_stock");
        }
      }
      const existingSku = String(variant?.sku || size?.sku || "").trim();
      const planned = context.skus?.get(`${String(product._id)}:${variantId}:${sizeId}`) || null;
      const candidate = planned?.approvedSku || planned?.candidateSku || candidateVariantSku({
        parentSku,
        ibsherId,
        variantId,
        sizeId,
        simple,
      });
      const skuCheck = validateGiniSku(existingSku || candidate);
      if (!skuCheck.ok) issues.add(skuCheck.reason === "missing_sku" ? "missing_sku" : skuCheck.reason);
      rows.push({
        variantId,
        sizeId,
        colorKey: effectiveColorKey,
        colorLabels: labels,
        sizeLabel,
        sizeKey,
        images,
        image,
        imageCheck,
        stock,
        price: productPrice(product),
        discountPrice: Number(product?.discountPrice) || 0,
        existingSku,
        candidateSku: skuCheck.sku || candidate,
        approvedSku: planned?.approvedSku || "",
        skuSource: existingSku ? "existing" : planned?.approvedSku ? "approved" : "candidate",
      });
    }
  }

  if (simple && rows.length > 1) {
    // One color and one size should stay a simple product; extra gallery images are not variants.
  }

  return {
    productId: String(product._id),
    ibsherId,
    parentSku,
    name: productDisplayName(product),
    vendor: vendorFromProduct(product),
    image: productImage(product),
    price: productPrice(product),
    discountPrice: Number(product?.discountPrice) || 0,
    available: productAvailability(product).available,
    shape,
    genuineVariants: productHasGenuineVariants(product),
    genuineSize: productHasGenuineSizeDimension(product),
    variantCount: variants.length,
    childCount: simple ? 0 : rows.length,
    rows: simple
      ? rows.slice(0, 1).map((row) => ({ ...row, candidateSku: parentSku || row.candidateSku }))
      : rows,
    issues: [...issues],
  };
}

export function previewMultipartPayload(plan, mappings) {
  return {
    method: "POST",
    methodSpoof: "PUT",
    contentType: "multipart/form-data",
    write: false,
    variants: (plan.rows || []).map((row, index) => ({
      index,
      sku: row.approvedSku || row.candidateSku,
      price: row.price,
      quantity: row.stock,
      image: {
        requiredOnCreate: true,
        sourceUrl: row.image,
        formatOk: row.imageCheck?.ok === true,
        sizeStatus: row.imageCheck?.sizeStatus || "unchecked",
      },
      attributes: [
        mappings?.colorAttributeId
          ? {
              attribute_id: mappings.colorAttributeId,
              value: mappings.colors?.get(row.colorKey) || "",
            }
          : null,
        row.sizeKey && mappings?.sizeAttributeId
          ? {
              attribute_id: mappings.sizeAttributeId,
              value: mappings.sizes?.get(row.sizeKey) || "",
            }
          : null,
      ].filter(Boolean),
    })),
  };
}

export { normalizeGiniSku };
