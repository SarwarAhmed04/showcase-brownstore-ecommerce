import {
  normalizeGiniSku,
  productDisplayName,
  vendorFromProduct,
} from "./giniSkuMatch.js";
import { computeStock } from "./productView.js";

function pushEntry(list, value, source, kind) {
  const raw = String(value || "").trim();
  if (!raw) return;
  const key = normalizeGiniSku(raw);
  if (!key) return;
  list.push({ raw, key, source, kind });
}

export function productVariants(product) {
  if (Array.isArray(product?.overrides?.variants)) return product.overrides.variants;
  if (Array.isArray(product?.variants)) return product.variants;
  return [];
}

export function effectiveParentSku(product) {
  return String(product?.overrides?.sku || product?.sku || product?.itemCode || "").trim();
}

export function productAvailability(product) {
  const overrideActive = product?.overrides?.isActive;
  const active =
    overrideActive === true || (overrideActive !== false && product?.isActive !== false);
  const outOfStock = product?.overrides?.outOfStock === true;
  return {
    available: Boolean(active && !outOfStock),
    isActive: Boolean(active),
    outOfStock,
  };
}

export function productImage(product) {
  const variants = productVariants(product);
  return (
    variants[0]?.images?.find((image) => image?.isMain)?.url ||
    variants[0]?.images?.[0]?.url ||
    ""
  );
}

export function productStock(product) {
  if (product?.overrides?.stock != null && Number.isFinite(Number(product.overrides.stock))) {
    return Number(product.overrides.stock);
  }
  return computeStock(productVariants(product));
}

export function productPrice(product) {
  if (product?.overrides?.price != null && product.overrides.price !== "") {
    return Number(product.overrides.price) || 0;
  }
  return Number(product?.price) || 0;
}

export function collectProductSkuEntries(product) {
  const entries = [];
  pushEntry(entries, product?.overrides?.sku, "override", "parent");
  pushEntry(entries, product?.sku, "sku", "parent");
  pushEntry(entries, product?.itemCode, "itemCode", "parent");
  pushEntry(entries, product?.ibsherId, "ibsherId", "identity");
  for (const variant of productVariants(product)) {
    pushEntry(entries, variant?.sku, "variantSku", "variant");
    pushEntry(entries, variant?.itemCode, "variantItemCode", "variant");
    pushEntry(entries, variant?._id, "variantId", "identity");
    pushEntry(entries, variant?.id, "variantId", "identity");
    for (const size of variant?.sizes || []) {
      pushEntry(entries, size?.sku, "sizeSku", "variant");
      pushEntry(entries, size?.itemCode, "sizeItemCode", "variant");
      pushEntry(entries, size?._id, "sizeId", "identity");
      pushEntry(entries, size?.id, "sizeId", "identity");
    }
  }
  const unique = [];
  const seen = new Set();
  for (const entry of entries) {
    const stamp = `${entry.key}|${entry.source}|${entry.raw}`;
    if (seen.has(stamp)) continue;
    seen.add(stamp);
    unique.push(entry);
  }
  return unique;
}

export function candidateSnapshot(product) {
  const vendor = vendorFromProduct(product);
  const availability = productAvailability(product);
  const effectiveSku = effectiveParentSku(product);
  return {
    productId: String(product._id || product.id || ""),
    ibsherId: String(product.ibsherId || ""),
    vendorId: vendor.vendorId,
    vendorName: vendor.vendorName,
    name: productDisplayName(product),
    image: productImage(product),
    originalSku: String(product.itemCode || ""),
    overrideSku: String(product?.overrides?.sku || ""),
    effectiveSku,
    normalizedSku: normalizeGiniSku(effectiveSku),
    price: productPrice(product),
    stock: productStock(product),
    available: availability.available,
    isActive: availability.isActive,
    variantSkus: collectProductSkuEntries(product)
      .filter((entry) => entry.kind === "variant")
      .map((entry) => entry.raw),
  };
}

function classifyGroup(rows) {
  const kinds = new Set();
  const raws = new Set(rows.map((row) => row.raw));
  const sources = new Set(rows.map((row) => row.kind));
  if (raws.size > 1) kinds.add("normalization_collision");
  if (sources.has("parent") && sources.has("variant")) kinds.add("parent_variant_collision");
  if (sources.has("identity")) kinds.add("uncertain");
  if (!kinds.size) kinds.add("duplicate_sku");
  return [...kinds];
}

export function buildDuplicateSkuGroups(products) {
  const index = new Map();
  const byId = new Map();
  for (const product of products || []) {
    const snapshot = candidateSnapshot(product);
    if (!snapshot.productId) continue;
    byId.set(snapshot.productId, snapshot);
    const seenKeys = new Set();
    for (const entry of collectProductSkuEntries(product)) {
      if (seenKeys.has(entry.key)) continue;
      seenKeys.add(entry.key);
      const rows = index.get(entry.key) || [];
      rows.push({
        ...entry,
        productId: snapshot.productId,
        vendorId: snapshot.vendorId,
      });
      index.set(entry.key, rows);
    }
  }

  const groups = [];
  for (const [groupKey, rows] of index.entries()) {
    const productIds = [...new Set(rows.map((row) => row.productId))];
    if (productIds.length < 2) continue;
    const candidates = productIds.map((id) => byId.get(id)).filter(Boolean);
    const kinds = classifyGroup(rows);
    const vendorIds = [...new Set(candidates.map((row) => row.vendorId).filter(Boolean))];
    const displaySku = rows.find((row) => row.kind === "parent")?.raw || rows[0]?.raw || groupKey;
    groups.push({
      groupKey,
      displaySku,
      kinds,
      candidateProductIds: productIds.sort(),
      candidateCount: candidates.length,
      vendorCount: vendorIds.length,
      candidates,
      searchText: [
        groupKey,
        displaySku,
        ...candidates.flatMap((row) => [row.name, row.vendorName, row.originalSku, row.effectiveSku, row.ibsherId]),
      ]
        .join(" ")
        .toLowerCase(),
      fingerprint: candidates
        .map((row) => `${row.productId}:${row.vendorId}:${row.normalizedSku}:${row.available ? 1 : 0}`)
        .sort()
        .join("|"),
    });
  }
  groups.sort((left, right) => left.groupKey.localeCompare(right.groupKey));
  return groups;
}

export function uniqueSkuEligible(product, groupsByProductId) {
  const productId = String(product?._id || product?.id || "");
  const groups = groupsByProductId.get(productId) || [];
  return groups.length === 0;
}
