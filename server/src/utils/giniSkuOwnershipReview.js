/**
 * Read-only duplicate SKU review.
 * Groups use giniSkuKey. Missing ownership or link evidence stays unverified.
 * Nothing here selects an owner, writes a document, or creates an index.
 */
import { giniSkuKey } from "./giniSyncOnePlan.js";
import { productVendorId, resolveGiniSkuOwnership } from "./giniSkuOwnership.js";

export const SKU_OWNERSHIP_REVIEW_PAGE_SIZE = 20;
export const SKU_OWNERSHIP_REVIEW_MAX_PAGE_SIZE = 50;

const FILTERS = new Set(["", "unresolved", "selected", "conflict", "distinct_products", "variant_family"]);

const CLOSED = Object.freeze({
  readOnly: true,
  saveEnabled: false,
  persistenceEnabled: false,
  syncEligible: false,
  authorizesWrite: false,
  authorizesSend: false,
  transfersRemoteProductId: false,
  deletesRemoteProduct: false,
  recreatesRemoteProduct: false,
  publishesProduct: false,
  changesWriteGates: false,
  preferredCandidate: null,
  writes: 0,
  indexesCreated: false,
});

export function reviewDuplicateSkuGroups({
  merchantId = "",
  products = null,
  ownerships = null,
  remoteLinks = null,
  search = "",
  filter = "",
  cursor = "",
  pageSize = SKU_OWNERSHIP_REVIEW_PAGE_SIZE,
} = {}) {
  const merchant = String(merchantId || "").trim();
  const size = normalizePageSize(pageSize);
  const requestedFilter = String(filter || "");
  if (!FILTERS.has(requestedFilter)) {
    return pageResult({ merchantId: merchant, code: "invalid_filter", pageSize: size });
  }
  if (!merchant) return pageResult({ code: "merchant_required", pageSize: size });
  if (!Array.isArray(products)) {
    return pageResult({
      merchantId: merchant,
      code: "catalog_unavailable",
      pageSize: size,
      catalogLoaded: false,
      ownershipEvidence: "unavailable",
      linkEvidence: "unavailable",
    });
  }

  const ownershipEvidence = Array.isArray(ownerships) ? "available" : "unavailable";
  const linkEvidence = Array.isArray(remoteLinks) ? "available" : "unavailable";
  const decoded = decodeCursor(cursor);
  if (!decoded.ok) return pageResult({ merchantId: merchant, code: "invalid_cursor", pageSize: size, ownershipEvidence, linkEvidence });

  const links = new Map();
  if (linkEvidence === "available") {
    for (const row of remoteLinks) {
      const productId = String(row?.productId || "").trim();
      const giniProductId = String(row?.giniProductId || "").trim();
      if (!productId || !giniProductId) continue;
      const existing = links.get(productId);
      if (existing && existing !== giniProductId) links.set(productId, "conflict");
      else if (!existing) links.set(productId, giniProductId);
    }
  }

  const owners = new Map();
  if (ownershipEvidence === "available") {
    for (const row of ownerships) {
      if (String(row?.merchantId || "") !== merchant) continue;
      const skuKey = giniSkuKey(row?.skuKey || row?.sku);
      if (!skuKey) continue;
      if (owners.has(skuKey)) owners.set(skuKey, { conflict: true, skuKey });
      else owners.set(skuKey, row);
    }
  }

  const buckets = new Map();
  for (const product of products) {
    const view = candidateView(product, links, linkEvidence);
    if (!view.skuKey) continue;
    if (!buckets.has(view.skuKey)) buckets.set(view.skuKey, []);
    buckets.get(view.skuKey).push(view);
  }

  const groups = [];
  for (const [skuKey, members] of buckets) {
    if (members.length < 2) continue;
    members.sort((left, right) => left.productId.localeCompare(right.productId));
    groups.push(buildGroup({ merchant, skuKey, members, ownership: owners.get(skuKey) || null, ownershipEvidence, linkEvidence }));
  }
  groups.sort((left, right) => left.skuKey.localeCompare(right.skuKey));

  const searched = groups.filter((group) => matchesSearch(group, search));
  const counts = countGroups(searched, ownershipEvidence);
  const visible = ownershipEvidence === "available" || requestedFilter === ""
    ? searched.filter((group) => !requestedFilter || group.filterClass === requestedFilter)
    : [];
  const code = ownershipEvidence === "unavailable" && requestedFilter
    ? "ownership_evidence_unavailable"
    : "ok";
  const afterCursor = decoded.skuKey ? visible.filter((group) => group.skuKey > decoded.skuKey) : visible;
  const page = afterCursor.slice(0, size);
  const last = page[page.length - 1];
  return pageResult({
    merchantId: merchant,
    code,
    pageSize: size,
    catalogLoaded: true,
    ownershipEvidence,
    linkEvidence,
    counts,
    duplicateGroups: searched.length,
    groups: requestedFilter && ownershipEvidence === "unavailable" ? [] : page,
    nextCursor: afterCursor.length > size && last ? encodeCursor(last.skuKey) : "",
  });
}

function buildGroup({ merchant, skuKey, members, ownership, ownershipEvidence, linkEvidence }) {
  const displaySku = members.find((row) => row.itemCode)?.itemCode || skuKey;
  if (ownership?.conflict === true) {
    return {
      merchantId: merchant,
      skuKey,
      displaySku,
      filterClass: "conflict",
      code: "ownership_conflict",
      relationship: "",
      version: null,
      candidateFingerprint: "",
      storedOwnerProductId: "",
      storedOwnerVendorId: "",
      stale: false,
      remoteLinkConflict: false,
      manualReconciliationRequired: true,
      preservedRemoteIds: [],
      products: members.map((row) => ({ ...row, passesOwnership: false, code: "ownership_conflict" })),
      ...CLOSED,
    };
  }
  if (ownershipEvidence !== "available") {
    return {
      merchantId: merchant,
      skuKey,
      displaySku,
      filterClass: "unverified",
      code: "ownership_unverified",
      relationship: "",
      version: null,
      candidateFingerprint: "",
      storedOwnerProductId: "",
      storedOwnerVendorId: "",
      stale: false,
      products: members.map((row) => ({ ...row, passesOwnership: false, code: "ownership_unverified" })),
      ...CLOSED,
    };
  }
  const record = ownership;
  const resolution = resolveGiniSkuOwnership({
    merchantId: merchant,
    sku: skuKey,
    products: members.map((row) => ({
      _id: row.productId,
      itemCode: row.itemCode,
      skuKey,
      createdBy: row.vendorId ? { _id: row.vendorId, name: row.vendorName } : null,
      ...(linkEvidence === "available" ? { giniProductId: row.giniProductId } : {}),
    })),
    ownership: record,
  });
  const filterClass = filterClassFor(resolution.code);
  const passes = new Map((resolution.products || []).map((row) => [row.productId, row]));
  return {
    merchantId: merchant,
    skuKey,
    displaySku,
    filterClass,
    code: ownership?.conflict === true ? "ownership_conflict" : resolution.code,
    relationship: record?.relationship || "",
    version: record ? resolution.version : null,
    candidateFingerprint: resolution.candidateFingerprint,
    storedOwnerProductId: filterClass === "selected" ? resolution.ownerProductId : "",
    storedOwnerVendorId: filterClass === "selected" ? resolution.ownerVendorId : "",
    stale: resolution.stale === true,
    remoteLinkConflict: resolution.remoteLinkConflict === true,
    manualReconciliationRequired: resolution.manualReconciliationRequired === true,
    preservedRemoteIds: resolution.preservedRemoteIds,
    products: members.map((row) => ({
      ...row,
      passesOwnership: passes.get(row.productId)?.passesOwnership === true,
      code: passes.get(row.productId)?.code || resolution.code,
    })),
    ...CLOSED,
  };
}

function filterClassFor(code) {
  if (code === "owner_selected" || code === "not_owner") return "selected";
  if (code === "remote_link_conflict" || code === "ownership_conflict") return "conflict";
  if (code === "distinct_products") return "distinct_products";
  if (code === "variant_family") return "variant_family";
  return "unresolved";
}

function countGroups(groups, ownershipEvidence) {
  if (ownershipEvidence !== "available") {
    return {
      unresolved: null,
      selected: null,
      conflict: null,
      distinctProducts: null,
      variantFamily: null,
      unverified: groups.length,
    };
  }
  const counts = { unresolved: 0, selected: 0, conflict: 0, distinctProducts: 0, variantFamily: 0, unverified: 0 };
  for (const group of groups) {
    if (group.filterClass === "distinct_products") counts.distinctProducts += 1;
    else if (group.filterClass === "variant_family") counts.variantFamily += 1;
    else if (counts[group.filterClass] != null) counts[group.filterClass] += 1;
  }
  return counts;
}

function candidateView(product, links, linkEvidence) {
  const productId = String(product?.productId || product?._id || "").trim();
  const vendorId = productVendorId(product) || safeToken(product?.vendorId);
  const itemCode = String(product?.itemCode || product?.sku || "");
  const linked = linkEvidence === "available" ? links.get(productId) || "" : "";
  const conflict = linked === "conflict";
  return {
    productId,
    vendorId,
    vendorName: displayText(product?.createdBy?.name) || displayText(product?.vendorName),
    name: displayText(product?.name),
    itemCode,
    skuKey: giniSkuKey(product?.skuKey || itemCode),
    image: displayImage(product),
    price: displayNumber(product?.sellingPrice ?? product?.price),
    quantity: displayQuantity(product),
    giniLinkStatus: linkStatus(linkEvidence, conflict, linked),
    giniProductId: linkEvidence === "available" && linked && !conflict ? linked : "",
  };
}

function linkStatus(linkEvidence, conflict, linked) {
  if (linkEvidence !== "available") return "unavailable";
  if (conflict) return "conflicting";
  return linked ? "linked" : "unlinked";
}

function matchesSearch(group, search) {
  const raw = String(search || "").trim();
  if (!raw) return true;
  const key = giniSkuKey(raw);
  if (key && (group.skuKey === key || group.skuKey.includes(key))) return true;
  const folded = raw.toLowerCase();
  return group.products.some((row) => row.productId === raw || row.vendorId === raw || String(row.itemCode || "").toLowerCase() === folded);
}

function displayText(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object") return String(value.en || value.ar || value.ku || "").trim();
  return "";
}

function displayNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return number;
}

function displayQuantity(product) {
  if (product?.quantity != null && product.quantity !== "") return displayNumber(product.quantity);
  if (product?.stock != null && product.stock !== "") return displayNumber(product.stock);
  const variants = Array.isArray(product?.variants) ? product.variants : null;
  if (!variants) return null;
  let total = 0;
  let seen = false;
  for (const variant of variants) {
    for (const size of variant?.sizes || []) {
      const stock = Number(size?.stockQuantity);
      if (!Number.isFinite(stock)) continue;
      total += stock;
      seen = true;
    }
  }
  return seen ? total : null;
}

function displayImage(product) {
  const images = product?.variants?.[0]?.images || [];
  const variantUrl = images.find((image) => image?.isMain)?.url || images[0]?.url || "";
  const value = String(product?.image || variantUrl || "").trim();
  if (value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) return value;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function safeToken(value) {
  const text = String(value || "").trim();
  return /^[A-Za-z0-9._:-]{1,128}$/.test(text) ? text : "";
}

function normalizePageSize(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return SKU_OWNERSHIP_REVIEW_PAGE_SIZE;
  return Math.min(number, SKU_OWNERSHIP_REVIEW_MAX_PAGE_SIZE);
}

function encodeCursor(skuKey) {
  return Buffer.from(skuKey, "utf8").toString("base64url");
}

function decodeCursor(cursor) {
  const raw = String(cursor || "");
  if (!raw) return { ok: true, skuKey: "" };
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(raw)) return { ok: false, skuKey: "" };
  const skuKey = Buffer.from(raw, "base64url").toString("utf8");
  if (!skuKey || giniSkuKey(skuKey) !== skuKey) return { ok: false, skuKey: "" };
  return { ok: true, skuKey };
}

function pageResult(fields) {
  return Object.freeze({
    ...CLOSED,
    ok: fields.code === "ok" || fields.code === "ownership_evidence_unavailable" || fields.code === "catalog_unavailable",
    code: fields.code || "ok",
    merchantId: fields.merchantId || "",
    catalogLoaded: fields.catalogLoaded === true,
    ownershipEvidence: fields.ownershipEvidence || "unavailable",
    linkEvidence: fields.linkEvidence || "unavailable",
    duplicateGroups: fields.duplicateGroups || 0,
    pageSize: fields.pageSize || SKU_OWNERSHIP_REVIEW_PAGE_SIZE,
    nextCursor: fields.nextCursor || "",
    counts: Object.freeze(fields.counts || {
      unresolved: null,
      selected: null,
      conflict: null,
      distinctProducts: null,
      variantFamily: null,
      unverified: null,
    }),
    groups: Object.freeze([...(fields.groups || [])]),
  });
}
