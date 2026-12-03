import { giniSkuKey } from "./giniSyncOnePlan.js";

export const TWO_COLOR_BATCH_LIMIT = 5;
export const TWO_COLOR_BATCH_PINNED_SKU = "JR-PBF27";
export const TWO_COLOR_OWNERSHIP_REVIEW_SKUS = Object.freeze([
  "57542",
  "53165",
  "47663",
  "47225",
  "46885",
  "38104",
]);

const READY_STATUSES = new Set(["APPROVED_FOR_FUTURE_SYNC", "READY_FOR_REVIEW"]);

function colorKeys(row) {
  return [...new Set((row?.combinations || []).map((item) => String(item.colorKey || item.color || "").trim().toLowerCase()).filter(Boolean))];
}

export function isExactlyTwoColors(row) {
  return colorKeys(row).length === 2;
}

function oneSize(row) {
  const sizes = new Set((row?.combinations || []).map((item) => String(item.sizeKey || item.size || "").trim().toLowerCase()).filter(Boolean));
  return row?.multipleSizes !== true && (row?.combinations || []).length === 2 && sizes.size === 1;
}

function variantLine(item) {
  return {
    color: item.color,
    size: item.size,
    stock: item.stock,
    price: item.price,
    images: item.images,
    proposedSku: item.proposedSku,
    attributeId: item.attributeId || "",
    sourceVariantId: item.sourceVariantId,
    sourceSizeId: item.sourceSizeId || "",
  };
}

function minStock(rows) {
  const stocks = rows.flatMap((row) => (row.combinations || []).map((item) => Number(item.stock)));
  const finite = stocks.filter((value) => Number.isFinite(value));
  return finite.length ? Math.min(...finite) : 0;
}

function badgeFor(row, ownershipRequired) {
  if (ownershipRequired) return "BLOCKED";
  if (!row) return "BLOCKED";
  const blockers = row.blockers || [];
  const hard = blockers.filter((code) => code !== "missing_variant_sku_approval");
  if (READY_STATUSES.has(row.status) && hard.length === 0 && isExactlyTwoColors(row) && oneSize(row)) return "READY";
  return "BLOCKED";
}

function eligibleRow(row) {
  return Boolean(
    row
    && row.status === "APPROVED_FOR_FUTURE_SYNC"
    && (row.blockers || []).length === 0
    && Number(row.ownerCount) === 1
    && !row.remoteParent?.giniProductId
    && isExactlyTwoColors(row)
    && oneSize(row)
    && row.categoryId
    && row.subcategoryId
    && (row.combinations || []).every((item) => item.attributeId && item.images >= 1 && item.stock >= 1 && Number.isInteger(item.price) && item.price >= 1 && item.proposedSku)
  );
}

function productCard(row) {
  return {
    parentSku: row.parentSku,
    name: row.name || row.parentSku,
    productId: row.productId,
    vendor: row.vendor || "",
    vendorId: row.vendorId || "",
    categoryId: row.categoryId || "",
    subcategoryId: row.subcategoryId || "",
    catalogStatus: row.status,
    status: badgeFor(row, false),
    blockers: [...new Set(row.blockers || [])],
    ownershipRequired: false,
    remoteListing: Boolean(row.remoteParent?.giniProductId),
    variants: (row.combinations || []).map(variantLine),
    vendors: [{ productId: row.productId, vendor: row.vendor || "", status: row.status, blockers: [...(row.blockers || [])] }],
    selectable: row.status !== "VERIFIED_REMOTE",
    canApproveSkus: row.status === "READY_FOR_REVIEW",
  };
}

function chosenOwner(rows) {
  const open = rows.filter((row) => !(row.blockers || []).includes("other_vendor_owns_parent") && !(row.blockers || []).includes("duplicate_parent_sku"));
  return open.length === 1 ? open[0] : null;
}

function cardFor(rows) {
  if (rows.length === 1) return productCard(rows[0]);
  const owner = chosenOwner(rows);
  return owner ? productCard(owner) : groupCard(rows);
}

function groupCard(rows) {
  const first = rows[0];
  const blockers = [...new Set(rows.flatMap((row) => row.blockers || []))];
  return {
    parentSku: first.parentSku,
    name: first.name || first.parentSku,
    productId: "",
    vendor: "",
    vendorId: "",
    categoryId: first.categoryId || "",
    subcategoryId: first.subcategoryId || "",
    catalogStatus: "NEEDS_REVIEW",
    status: "BLOCKED",
    blockers,
    ownershipRequired: true,
    remoteListing: rows.some((row) => row.remoteParent?.giniProductId),
    variants: (first.combinations || []).map(variantLine),
    vendors: rows.map((row) => ({
      productId: row.productId,
      vendor: row.vendor || "",
      status: row.status,
      blockers: [...(row.blockers || [])],
    })),
    selectable: true,
    canApproveSkus: false,
  };
}

function suitableGroup(rows) {
  return rows.length > 1 && rows.every((row) => (
    isExactlyTwoColors(row)
    && oneSize(row)
    && !row.remoteParent?.giniProductId
    && row.categoryId
    && row.subcategoryId
    && !(row.blockers || []).includes("missing_mapping")
    && !(row.blockers || []).includes("missing_attribute")
    && !(row.blockers || []).includes("size_attribute_unverified")
    && !(row.blockers || []).includes("missing_image")
    && !(row.blockers || []).includes("zero_stock")
    && !(row.blockers || []).includes("invalid_price")
    && !(row.blockers || []).includes("existing_remote_listing")
    && !(row.blockers || []).includes("parent_lookup_uncertain")
    && (row.combinations || []).every((item) => item.attributeId && item.images >= 1 && item.stock >= 1)
  ));
}

function missingColors(products) {
  const counts = new Map();
  let productsWithMissingColor = 0;
  for (const row of products || []) {
    if (colorKeys(row).length !== 2) continue;
    const missing = (row.combinations || []).filter((item) => !item.attributeId).map((item) => String(item.color || "").trim()).filter(Boolean);
    if (!missing.length && !(row.blockers || []).includes("missing_attribute")) continue;
    productsWithMissingColor += 1;
    for (const color of new Set(missing.length ? missing : colorKeys(row))) {
      const label = String(color);
      counts.set(label, (counts.get(label) || 0) + 1);
    }
  }
  return {
    products: productsWithMissingColor,
    colors: [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([color, count]) => ({ color, products: count })),
  };
}

function reviewOrder(sku) {
  const index = TWO_COLOR_OWNERSHIP_REVIEW_SKUS.findIndex((item) => giniSkuKey(item) === giniSkuKey(sku));
  return index === -1 ? TWO_COLOR_OWNERSHIP_REVIEW_SKUS.length : index;
}

export function buildTwoColorBatch({ products = [], selectedSkus = null, writesEnabled = false } = {}) {
  const groups = new Map();
  for (const row of products || []) {
    if (colorKeys(row).length !== 2) continue;
    const key = giniSkuKey(row.parentSku);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const pinnedKey = giniSkuKey(TWO_COLOR_BATCH_PINNED_SKU);
  const pinnedRows = groups.get(pinnedKey) || [];
  const pinned = pinnedRows.length ? cardFor(pinnedRows) : null;

  const review = [];
  const named = new Set(TWO_COLOR_OWNERSHIP_REVIEW_SKUS.map((sku) => giniSkuKey(sku)));
  for (const sku of TWO_COLOR_OWNERSHIP_REVIEW_SKUS) {
    const rows = groups.get(giniSkuKey(sku)) || [];
    if (rows.length) review.push(cardFor(rows));
  }
  for (const [key, rows] of groups) {
    if (key === pinnedKey || named.has(key) || rows.length < 2) continue;
    if (!suitableGroup(rows) || chosenOwner(rows)) continue;
    review.push(groupCard(rows));
  }

  const singles = [];
  for (const [key, rows] of groups) {
    if (key === pinnedKey || rows.length !== 1 || rows[0].status === "VERIFIED_REMOTE") continue;
    if (named.has(key)) continue;
    const card = productCard(rows[0]);
    if (card.status === "READY" || (rows[0].status === "APPROVED_FOR_FUTURE_SYNC" && card.blockers.length === 0)) singles.push(card);
  }

  const suggested = review
    .filter((card) => card.ownershipRequired && suitableGroup(groups.get(giniSkuKey(card.parentSku)) || []))
    .sort((a, b) => minStock(groups.get(giniSkuKey(b.parentSku)) || []) - minStock(groups.get(giniSkuKey(a.parentSku)) || []) || reviewOrder(a.parentSku) - reviewOrder(b.parentSku))
    .slice(0, TWO_COLOR_BATCH_LIMIT - (pinned ? 1 : 0))
    .map((card) => giniSkuKey(card.parentSku));

  const requested = selectedSkus == null ? suggested : selectedSkus.map((sku) => giniSkuKey(sku)).filter(Boolean);
  const chosen = [];
  const seen = new Set();
  for (const key of requested) {
    if (chosen.length >= TWO_COLOR_BATCH_LIMIT - (pinned ? 1 : 0)) break;
    if (key === pinnedKey || seen.has(key)) continue;
    const rows = groups.get(key);
    if (!rows) continue;
    seen.add(key);
    chosen.push(cardFor(rows));
  }
  const batch = [...(pinned ? [pinned] : []), ...chosen].slice(0, TWO_COLOR_BATCH_LIMIT);
  const seenSku = new Map();
  for (const card of batch) {
    if (card.ownershipRequired) continue;
    for (const line of card.variants) {
      const key = giniSkuKey(line.proposedSku);
      if (!key) continue;
      const previous = seenSku.get(key);
      if (previous && previous !== giniSkuKey(card.parentSku)) {
        card.blockers = [...new Set([...card.blockers, "variant_sku_conflict"])];
        card.status = "BLOCKED";
      } else seenSku.set(key, giniSkuKey(card.parentSku));
    }
  }
  const eligible = batch.length === TWO_COLOR_BATCH_LIMIT && batch.every((card) => !card.ownershipRequired && eligibleRow({
    status: card.catalogStatus,
    blockers: card.blockers,
    ownerCount: card.ownershipRequired ? 2 : 1,
    remoteParent: card.remoteListing ? { giniProductId: "saved" } : null,
    multipleSizes: false,
    categoryId: card.categoryId,
    subcategoryId: card.subcategoryId,
    combinations: card.variants,
  }));
  const twoColor = [...groups.values()].flat();
  const multipleSizes = twoColor.filter((row) => row.multipleSizes === true || !oneSize(row)).length;
  let readyProducts = 0;
  for (const rows of groups.values()) {
    if (cardFor(rows).status === "READY") readyProducts += 1;
  }
  return {
    ok: true,
    limit: TWO_COLOR_BATCH_LIMIT,
    canSend: false,
    sentToGini: 0,
    writesEnabled: writesEnabled === true,
    bulkSyncEnabled: false,
    eligible,
    readyInBatch: batch.filter((card) => card.status === "READY").length,
    blockedInBatch: batch.filter((card) => card.status === "BLOCKED").length,
    twoColorProducts: twoColor.length,
    readyProducts,
    suggestedSkus: suggested,
    selectedSkus: chosen.map((card) => card.parentSku),
    batch,
    review,
    otherReady: singles,
    missingColors: missingColors(products),
    multipleSizeProducts: multipleSizes,
    sizeAttributeCreated: false,
    colorAttributeCreated: false,
  };
}
