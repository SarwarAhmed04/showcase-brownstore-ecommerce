import { validateGiniSku } from "./giniVariantPlan.js";

export function plannedSourceRows(plan) {
  const shape = plan?.shape;
  if (shape === "color_only") {
    const rows = [];
    const seen = new Set();
    for (const row of plan.rows || []) {
      if (seen.has(row.colorKey)) continue;
      seen.add(row.colorKey);
      rows.push(row);
    }
    return rows;
  }
  return [...(plan?.rows || [])];
}

export function variantImagesAreValid(shape, rows = []) {
  if (!rows.length) return false;
  if (!rows.every((row) => Boolean(row.image) && row.imageCheck?.ok !== false)) return false;
  if (shape === "color_only") {
    return new Set(rows.map((row) => row.image)).size === rows.length;
  }
  if (shape === "size_only") return true;
  if (shape === "color_size") {
    const colorsByImage = new Map();
    for (const row of rows) {
      const colors = colorsByImage.get(row.image) || new Set();
      colors.add(row.colorKey);
      colorsByImage.set(row.image, colors);
    }
    return [...colorsByImage.values()].every((colors) => colors.size === 1);
  }
  return false;
}

export function duplicateCombinationKeys(rows = []) {
  const seen = new Set();
  const duplicates = [];
  for (const row of rows) {
    const key = `${row.colorKey || ""}:${row.sizeKey || ""}:${row.variantId || ""}:${row.sizeId || ""}`;
    const combo = `${row.colorKey || ""}|${row.sizeKey || ""}`;
    if (seen.has(combo) || seen.has(key)) duplicates.push(combo);
    seen.add(combo);
    seen.add(key);
  }
  return duplicates;
}

export function approvedSkuState(approved, approvedSku) {
  return approved?.status === "approved" && Boolean(approvedSku) && validateGiniSku(approvedSku).ok;
}
