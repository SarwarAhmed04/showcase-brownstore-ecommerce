export function sellableVariantCount(row) {
  const childCount = Number(row?.childCount);
  if (Number.isFinite(childCount) && childCount > 0) return childCount;
  if (row?.shape === "simple") return 0;
  const variantCount = Number(row?.variantCount);
  return Number.isFinite(variantCount) ? variantCount : 0;
}

export function colorGroupCount(row) {
  if (row?.shape === "color_only" || row?.shape === "color_size") {
    const count = Number(row?.variantCount);
    return Number.isFinite(count) ? count : 0;
  }
  return null;
}

export function displayOptionLabel(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function displayOptionList(values) {
  const labels = (Array.isArray(values) ? values : []).map(displayOptionLabel).filter(Boolean);
  return labels.length ? labels.join(", ") : "—";
}

export function productSummaryCounters(summary) {
  return {
    genuineVariantProducts: Number(summary?.genuineVariantProducts) || 0,
    colorOnlyProducts: Number(summary?.colorOnlyProducts) || 0,
    sizeOnlyProducts: Number(summary?.sizeOnlyProducts) || 0,
    colorSizeProducts: Number(summary?.colorSizeProducts) || 0,
  };
}
