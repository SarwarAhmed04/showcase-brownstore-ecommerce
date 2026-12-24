export function normalizeGiniSku(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, "-")
    .toLowerCase();
}

function pushSku(list, value) {
  const raw = String(value || "").trim();
  if (raw) list.push(raw);
}

export function brownstoreSkuCandidates(product) {
  const values = [];
  pushSku(values, product?.overrides?.sku);
  pushSku(values, product?.itemCode);
  pushSku(values, product?.sku);
  pushSku(values, product?.ibsherId);
  const variants = Array.isArray(product?.overrides?.variants)
    ? product.overrides.variants
    : Array.isArray(product?.variants)
      ? product.variants
      : [];
  for (const variant of variants) {
    pushSku(values, variant?.sku);
    pushSku(values, variant?.itemCode);
    pushSku(values, variant?._id);
    pushSku(values, variant?.id);
    for (const size of variant?.sizes || []) {
      pushSku(values, size?.sku);
      pushSku(values, size?.itemCode);
      pushSku(values, size?._id);
      pushSku(values, size?.id);
    }
  }
  return [...new Set(values)];
}

export function vendorFromProduct(product) {
  const vendor = product?.createdBy && typeof product.createdBy === "object" ? product.createdBy : {};
  return {
    vendorId: String(vendor._id || vendor.id || ""),
    vendorName: String(vendor.name || vendor.en || ""),
  };
}

export function productDisplayName(product) {
  const name = product?.overrides?.name || product?.name || {};
  if (typeof name === "string") return name;
  return String(name.en || name.ku || name.ar || "");
}

export function buildBrownstoreSkuIndex(products) {
  const index = new Map();
  for (const product of products || []) {
    const id = String(product._id || product.id || "");
    if (!id) continue;
    for (const sku of brownstoreSkuCandidates(product)) {
      const key = normalizeGiniSku(sku);
      if (!key) continue;
      const rows = index.get(key) || [];
      if (!rows.some((row) => row.productId === id)) {
        rows.push({
          productId: id,
          ibsherId: String(product.ibsherId || ""),
          sku,
          name: productDisplayName(product),
          ...vendorFromProduct(product),
        });
      }
      index.set(key, rows);
    }
  }
  return index;
}

export function classifyGiniMatch({ sku, variantSkus = [], index, duplicateRemoteId = false }) {
  if (duplicateRemoteId) {
    return {
      matchStatus: "ambiguous",
      candidates: [],
      recommendedAction: "review_duplicate",
    };
  }
  const keys = [sku, ...(variantSkus || [])].map(normalizeGiniSku).filter(Boolean);
  const unique = new Map();
  for (const key of keys) {
    for (const row of index.get(key) || []) unique.set(row.productId, row);
  }
  const candidates = [...unique.values()];
  if (candidates.length === 1) {
    return { matchStatus: "matched", candidates, recommendedAction: "reuse_existing" };
  }
  if (candidates.length > 1) {
    return { matchStatus: "ambiguous", candidates, recommendedAction: "review_duplicate" };
  }
  return { matchStatus: "unmatched", candidates: [], recommendedAction: "review_unmatched" };
}

export function recommendedActionFor({ matchStatus, protectionStatus }) {
  if (protectionStatus === "protected") return "preserve_protected";
  if (matchStatus === "ambiguous") return "review_duplicate";
  if (matchStatus === "unmatched") return "review_unmatched";
  if (matchStatus === "matched") return "reuse_existing";
  return "consider_later";
}
