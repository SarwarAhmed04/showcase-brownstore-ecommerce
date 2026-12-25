import { GiniClientError, giniListProductVariants } from "./giniClient.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { canonicalColorKey } from "../utils/giniVariantPlan.js";

function asId(value) {
  return value == null ? "" : String(value);
}

export function remoteVariantColor(variant) {
  const attributes = Array.isArray(variant?.attributes) ? variant.attributes : [];
  const named = attributes.find((row) => /color|colour/i.test(String(row?.name || "")));
  return String(named?.value || attributes[0]?.value || "").trim();
}

export function remoteVariantSize(variant) {
  const attributes = Array.isArray(variant?.attributes) ? variant.attributes : [];
  const named = attributes.find((row) => /size|مقاس|قەبارە|قياس/i.test(String(row?.name || "")));
  if (named) return String(named.value || "").trim();
  if (attributes.length === 1 && !/color|colour/i.test(String(attributes[0]?.name || ""))) {
    return String(attributes[0]?.value || "").trim();
  }
  return "";
}

export function remoteListFrom(json) {
  if (Array.isArray(json?.data)) return json.data;
  if (Array.isArray(json)) return json;
  return [];
}

export async function listAllGiniProductVariants(credentials, productId) {
  const rows = [];
  let page = 1;
  let lastPage = 1;
  do {
    const listed = await giniListProductVariants({ ...credentials, timeoutMs: 15000 }, productId, { page });
    const data = remoteListFrom(listed.json);
    if (!Array.isArray(listed.json?.data) && !Array.isArray(listed.json)) {
      throw new GiniClientError("The Gini variant lookup returned an incomplete response.", {
        status: 502,
        code: "lookup_failed",
      });
    }
    rows.push(...data);
    lastPage = Math.max(1, Number(listed.json?.meta?.last_page || 1));
    page += 1;
  } while (page <= lastPage && page <= 40);
  return rows;
}

function uniqueCount(values) {
  return new Set(values.filter(Boolean)).size;
}

export function resolveExistingVariantIdentities({
  identity,
  parentSku,
  remoteParent,
  sourceRows = [],
  remoteVariants = [],
  shape = "color_only",
} = {}) {
  const requireColor = shape === "color_only" || shape === "color_size";
  const requireSize = shape === "size_only" || shape === "color_size";
  const blockers = [];
  const add = (code) => {
    if (code && !blockers.includes(code)) blockers.push(code);
  };

  if (!identity?.giniProductId || !identity?.brownstoreProductId) add("missing_parent_identity");
  if (identity?.sku && parentSku && String(identity.sku) !== String(parentSku)) add("parent_identity_sku_mismatch");
  if (remoteParent && identity?.giniProductId && asId(remoteParent.id) !== asId(identity.giniProductId)) {
    add("parent_identity_ambiguous");
  }
  if (remoteParent && parentSku && String(remoteParent.sku || "") !== String(parentSku)) add("remote_sku_mismatch");

  const identityVariants = Array.isArray(identity?.variants) ? identity.variants : [];
  if (!identityVariants.length) add("missing_variant_identity");

  const sourceKeys = sourceRows.map((row) => `${row.variantId}:${row.sizeId || ""}`);
  if (sourceRows.some((row) => !row.variantId || (requireSize && !row.sizeId))) add("missing_source_id");
  if (uniqueCount(sourceKeys) !== sourceKeys.length) add("duplicate_source_variant");
  const comboKeys = sourceRows.map((row) => `${requireColor ? row.colorKey || "" : ""}|${requireSize ? row.sizeKey || "" : ""}`);
  if (uniqueCount(comboKeys) !== comboKeys.length) add("duplicate_combination");
  const approvedSkus = sourceRows.map((row) => String(row.approvedSku || "").trim()).filter(Boolean);
  if (uniqueCount(approvedSkus.map((sku) => normalizeGiniSku(sku))) !== approvedSkus.length) add("duplicate_variant_sku");
  if (approvedSkus.length !== sourceRows.length) add("variant_sku_not_approved");

  const remoteIds = remoteVariants.map((row) => asId(row.id)).filter(Boolean);
  const remoteSkus = remoteVariants.map((row) => String(row.sku || "").trim()).filter(Boolean);
  if (uniqueCount(remoteIds) !== remoteIds.length) add("duplicate_remote_variant_id");
  if (uniqueCount(remoteSkus.map((sku) => normalizeGiniSku(sku))) !== remoteSkus.length) add("duplicate_variant_sku");

  if (sourceRows.length && remoteVariants.length && sourceRows.length !== remoteVariants.length) {
    add("variant_combination_mismatch");
  }

  const identityBySource = new Map();
  for (const row of identityVariants) {
    const key = `${row.brownstoreVariantId}:${row.brownstoreSizeId || ""}`;
    if (identityBySource.has(key)) add("variant_identity_ambiguous");
    identityBySource.set(key, row);
  }
  const identityIds = identityVariants.map((row) => asId(row.giniVariantId)).filter(Boolean);
  if (uniqueCount(identityIds) !== identityIds.length) add("variant_identity_ambiguous");

  const remoteById = new Map(remoteVariants.map((row) => [asId(row.id), row]));
  const matchedRemoteIds = new Set();
  const resolved = [];

  for (const source of sourceRows) {
    const key = `${source.variantId}:${source.sizeId || ""}`;
    const stored = identityBySource.get(key);
    if (!stored) {
      add("missing_required_variant");
      continue;
    }
    if (!stored.giniVariantId) {
      add("missing_variant_identity");
      continue;
    }
    const remote = remoteById.get(asId(stored.giniVariantId));
    if (!remote) {
      add("missing_required_variant");
      continue;
    }
    matchedRemoteIds.add(asId(remote.id));
    if (asId(remote.id) !== asId(stored.giniVariantId)) add("remote_variant_id_mismatch");
    if (String(remote.sku || "") !== String(source.approvedSku || "")) add("remote_variant_sku_mismatch");
    if (stored.sku && String(stored.sku) !== String(source.approvedSku || "")) add("identity_variant_sku_mismatch");
    if (
      stored.colorKey &&
      source.colorKey &&
      canonicalColorKey(stored.colorKey) !== canonicalColorKey(source.colorKey)
    ) {
      add("variant_combination_mismatch");
    }
    if (requireColor) {
      if (source.mappingStatus && source.mappingStatus !== "active") {
        add(source.mappingStatus === "stale" ? "stale_color_mapping" : "unmapped_color");
      }
      if (!source.mappedColor) add("unmapped_color");
      const remoteColor = remoteVariantColor(remote);
      if (!remoteColor) add("remote_variant_attributes_missing");
      else if (source.mappedColor && remoteColor !== String(source.mappedColor)) add("stale_color_mapping");
      if (stored.mappedColor && source.mappedColor && String(stored.mappedColor) !== String(source.mappedColor)) {
        add("stale_color_mapping");
      }
    }
    if (requireSize) {
      if (source.sizeMappingStatus && source.sizeMappingStatus !== "active") {
        add(source.sizeMappingStatus === "stale" ? "stale_size_mapping" : "unmapped_size");
      }
      if (!source.mappedSize) add("unmapped_size");
      const remoteSize = remoteVariantSize(remote);
      if (!remoteSize) add("remote_variant_attributes_missing");
      else if (source.mappedSize && remoteSize !== String(source.mappedSize)) add("stale_size_mapping");
      if (stored.mappedSize && source.mappedSize && String(stored.mappedSize) !== String(source.mappedSize)) {
        add("stale_size_mapping");
      }
      if (stored.sizeKey && source.sizeKey && String(stored.sizeKey) !== String(source.sizeKey)) {
        add("variant_combination_mismatch");
      }
    }
    if (remote.price == null || remote.quantity == null) add("remote_variant_incomplete");
    resolved.push({
      variantId: source.variantId,
      sizeId: source.sizeId || "",
      colorKey: source.colorKey || stored.colorKey || "",
      mappedColor: source.mappedColor || "",
      sizeKey: source.sizeKey || stored.sizeKey || "",
      mappedSize: source.mappedSize || "",
      brownstoreSku: source.approvedSku || "",
      giniVariantId: asId(remote.id),
      giniSku: remote.sku || "",
      currentPrice: remote.price ?? null,
      currentQuantity: remote.quantity ?? null,
      image: remote.image || "",
      attributes: remote.attributes || [],
      proposedPrice: source.finalPrice ?? null,
      proposedQuantity: source.stock ?? null,
      sourcePrice: source.sourcePrice ?? null,
      commissionPercentage: source.commissionPercentage ?? null,
      winningRule: source.winningRule || null,
      changed:
        Number(remote.price) !== Number(source.finalPrice) || Number(remote.quantity) !== Number(source.stock),
    });
  }

  for (const remote of remoteVariants) {
    if (!matchedRemoteIds.has(asId(remote.id))) add("unexpected_remote_variant");
  }
  if (identityVariants.length && sourceRows.length && identityVariants.length !== sourceRows.length) {
    add("variant_combination_mismatch");
  }

  return {
    ok: blockers.length === 0 && resolved.length === sourceRows.length && sourceRows.length > 0,
    blockers,
    primaryBlocker: blockers[0] || "",
    rows: resolved,
  };
}

export function resolveExistingColorVariantIdentities(args = {}) {
  return resolveExistingVariantIdentities({ ...args, shape: args.shape || "color_only" });
}

export function parentDerivedFromVariants(rows = []) {
  const prices = rows.map((row) => Number(row.proposedPrice ?? row.finalPrice)).filter((value) => Number.isFinite(value));
  const quantities = rows.map((row) => Number(row.proposedQuantity ?? row.stock)).filter((value) => Number.isFinite(value));
  return {
    price: prices.length ? Math.min(...prices) : null,
    quantity: quantities.length ? quantities.reduce((sum, value) => sum + value, 0) : null,
  };
}

export function remoteParentDerivedFromVariants(rows = []) {
  const prices = rows.map((row) => Number(row.currentPrice ?? row.price)).filter((value) => Number.isFinite(value));
  const quantities = rows.map((row) => Number(row.currentQuantity ?? row.quantity)).filter((value) => Number.isFinite(value));
  return {
    price: prices.length ? Math.min(...prices) : null,
    quantity: quantities.length ? quantities.reduce((sum, value) => sum + value, 0) : null,
  };
}
