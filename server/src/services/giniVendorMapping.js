import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniDuplicateSkuGroup } from "../models/GiniDuplicateSkuGroup.js";
import { GiniSkuGroupIndex } from "../models/GiniSkuGroupIndex.js";
import { GiniVendorMapping } from "../models/GiniVendorMapping.js";
import { GiniClientError } from "./giniClient.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import {
  buildDuplicateSkuGroups,
  candidateSnapshot,
  collectProductSkuEntries,
  effectiveParentSku,
} from "../utils/giniSkuGroups.js";

const PRODUCT_SELECT =
  "_id ibsherId itemCode sku name price isActive variants overrides createdBy";

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) {
    throw new GiniClientError("Test the Gini connection before mapping vendors.", {
      status: 409,
      code: "not_connected",
    });
  }
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
  };
}

async function latestAuditId(merchantId) {
  const current = await GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).lean();
  if (current?._id && (current.catalogReady || current.uniqueCount > 0 || current.page > 0)) {
    return String(current._id);
  }
  const successful = await GiniCatalogAuditJob.findOne({ merchantId, status: "complete", complete: true })
    .sort({ finishedAt: -1, createdAt: -1 })
    .lean();
  return successful ? String(successful._id) : "";
}

async function loadCatalogProducts() {
  const products = [];
  const cursor = Product.find().select(PRODUCT_SELECT).lean().cursor();
  for await (const doc of cursor) products.push(doc);
  return products;
}

async function giniIdsBySku(merchantId) {
  const auditId = await latestAuditId(merchantId);
  const map = new Map();
  if (!auditId) return map;
  const cursor = GiniCatalogAuditProduct.find({ merchantId, auditId })
    .select("giniProductId sku skuNormalized")
    .lean()
    .cursor();
  for await (const row of cursor) {
    const key = row.skuNormalized || normalizeGiniSku(row.sku);
    if (!key) continue;
    const list = map.get(key) || [];
    list.push(String(row.giniProductId || ""));
    map.set(key, list);
  }
  return map;
}

function mappingPublic(mapping) {
  if (!mapping) return null;
  return {
    id: String(mapping._id),
    merchantId: mapping.merchantId,
    platform: mapping.platform || "gini",
    groupKey: mapping.groupKey,
    normalizedSku: mapping.normalizedSku,
    selectedProductId: mapping.selectedProductId || "",
    selectedIbsherId: mapping.selectedIbsherId || "",
    selectedVendorId: mapping.selectedVendorId || "",
    selectedVendorName: mapping.selectedVendorName || "",
    status: mapping.status,
    staleReasons: mapping.staleReasons || [],
    previousProductId: mapping.previousProductId || "",
    previousIbsherId: mapping.previousIbsherId || "",
    previousVendorId: mapping.previousVendorId || "",
    previousVendorName: mapping.previousVendorName || "",
    revision: mapping.revision || 1,
    updatedAt: mapping.updatedAt,
    createdAt: mapping.createdAt,
  };
}

function staleReasonsFor(mapping, group, productsById) {
  const reasons = [];
  if (!mapping || mapping.status === "cleared") return reasons;
  const selectedId = String(mapping.selectedProductId || "");
  const product = productsById.get(selectedId);
  if (!product) {
    reasons.push("selected_product_missing");
    return reasons;
  }
  const snapshot = candidateSnapshot(product);
  if (!group || !group.candidateProductIds.includes(selectedId)) {
    reasons.push("selected_product_not_in_group");
  }
  if (normalizeGiniSku(effectiveParentSku(product)) !== mapping.groupKey) {
    const keys = collectProductSkuEntries(product).map((entry) => entry.key);
    if (!keys.includes(mapping.groupKey)) reasons.push("selected_sku_changed");
  }
  if (!snapshot.available) reasons.push("selected_product_unavailable");
  if (mapping.selectedVendorId && snapshot.vendorId !== mapping.selectedVendorId) {
    reasons.push("selected_vendor_changed");
  }
  if (group?.fingerprint && mapping.candidateFingerprint && group.fingerprint !== mapping.candidateFingerprint) {
    reasons.push("duplicate_group_changed");
  }
  const selectedVariantKeys = new Set(
    collectProductSkuEntries(product)
      .filter((entry) => entry.kind === "variant")
      .map((entry) => entry.key)
  );
  if (group) {
    for (const candidateId of group.candidateProductIds) {
      if (candidateId === selectedId) continue;
      const other = productsById.get(candidateId);
      if (!other) continue;
      for (const entry of collectProductSkuEntries(other)) {
        if (entry.kind === "variant" && selectedVariantKeys.has(entry.key) && entry.key !== mapping.groupKey) {
          reasons.push("conflicting_variant_sku");
          break;
        }
      }
    }
  }
  return [...new Set(reasons)];
}

async function persistStale(mapping, reasons) {
  if (!mapping || mapping.status === "cleared") return mapping;
  if (!reasons.length) return mapping;
  mapping.status = "stale";
  mapping.staleReasons = reasons;
  mapping.previousProductId = mapping.previousProductId || mapping.selectedProductId;
  mapping.previousIbsherId = mapping.previousIbsherId || mapping.selectedIbsherId;
  mapping.previousVendorId = mapping.previousVendorId || mapping.selectedVendorId;
  mapping.previousVendorName = mapping.previousVendorName || mapping.selectedVendorName;
  await mapping.save();
  return mapping;
}

async function revalidateMappings(merchantId, groups, productsById) {
  const mappings = await GiniVendorMapping.find({ merchantId, platform: "gini", status: { $ne: "cleared" } });
  const groupByKey = new Map(groups.map((group) => [group.groupKey, group]));
  for (const mapping of mappings) {
    const group = groupByKey.get(mapping.groupKey);
    const reasons = staleReasonsFor(mapping, group, productsById);
    if (!group) reasons.push("duplicate_group_changed");
    await persistStale(mapping, [...new Set(reasons)]);
  }
}

export async function refreshGiniDuplicateGroups() {
  const { merchantId, merchantName } = await currentMerchant();
  const products = await loadCatalogProducts();
  const productsById = new Map(products.map((product) => [String(product._id), product]));
  const groups = buildDuplicateSkuGroups(products);
  const giniIds = await giniIdsBySku(merchantId);
  const rebuiltAt = new Date();
  await GiniDuplicateSkuGroup.deleteMany({ merchantId });
  if (groups.length) {
    await GiniDuplicateSkuGroup.insertMany(
      groups.map((group) => ({
        merchantId,
        groupKey: group.groupKey,
        displaySku: group.displaySku,
        kinds: group.kinds,
        candidateProductIds: group.candidateProductIds,
        candidateCount: group.candidateCount,
        vendorCount: group.vendorCount,
        searchText: group.searchText,
        fingerprint: group.fingerprint,
        giniProductIds: [...new Set((giniIds.get(group.groupKey) || []).filter(Boolean))],
        rebuiltAt,
      }))
    );
  }
  await revalidateMappings(merchantId, groups, productsById);
  const productsInGroups = new Set(groups.flatMap((group) => group.candidateProductIds)).size;
  await GiniSkuGroupIndex.findOneAndUpdate(
    { merchantId },
    { $set: { groupCount: groups.length, productsInGroups, rebuiltAt } },
    { upsert: true, new: true }
  );
  return getGiniVendorMappingSummary();
}

async function ensureGroups(merchantId) {
  const index = await GiniSkuGroupIndex.findOne({ merchantId }).lean();
  if (!index?.rebuiltAt) await refreshGiniDuplicateGroups();
}

export async function getGiniVendorMappingSummary() {
  const { merchantId, merchantName } = await currentMerchant();
  await ensureGroups(merchantId);
  const [groups, mappings, audit] = await Promise.all([
    GiniDuplicateSkuGroup.find({ merchantId }).lean(),
    GiniVendorMapping.find({ merchantId, platform: "gini" }).lean(),
    latestAuditId(merchantId).then(async (auditId) => {
      if (!auditId) return null;
      const job = await GiniCatalogAuditJob.findById(auditId).lean();
      return job
        ? {
            auditId,
            uniqueCount: job.uniqueCount || 0,
            status: job.status,
            reviewState: job.complete ? "verified" : job.catalogReady || job.uniqueCount ? "provisional" : "incomplete",
          }
        : null;
    }),
  ]);
  const mappingByKey = new Map(mappings.map((row) => [row.groupKey, row]));
  let mapped = 0;
  let unmapped = 0;
  let stale = 0;
  let blocked = 0;
  const productsInGroups = new Set();
  for (const group of groups) {
    group.candidateProductIds.forEach((id) => productsInGroups.add(id));
    const mapping = mappingByKey.get(group.groupKey);
    if (mapping?.status === "active") {
      mapped += 1;
      blocked += Math.max(0, group.candidateCount - 1);
    } else {
      unmapped += 1;
      blocked += group.candidateCount;
    }
  }
  stale = mappings.filter((row) => row.status === "stale").length;
  return {
    merchantId,
    merchantName,
    platform: "gini",
    totalGroups: groups.length,
    mappedGroups: mapped,
    unmappedGroups: unmapped,
    blockedCandidates: blocked,
    staleMappings: stale,
    productsInGroups: productsInGroups.size,
    rebuiltAt: (await GiniSkuGroupIndex.findOne({ merchantId }).lean())?.rebuiltAt || groups[0]?.rebuiltAt || null,
    audit,
  };
}

function candidateStatus({ mapping, candidate, group }) {
  if (!candidate.available) return "unavailable";
  if (mapping?.status === "stale" && mapping.selectedProductId === candidate.productId) return "stale";
  if (mapping?.status === "active" && mapping.selectedProductId === candidate.productId) return "selected";
  if (mapping?.status === "active") return "blocked";
  return "unresolved";
}

export async function listGiniDuplicateGroups(query = {}) {
  const { merchantId } = await currentMerchant();
  await ensureGroups(merchantId);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit) || 10));
  const filter = { merchantId };
  const status = String(query.status || "").trim();
  const q = String(query.q || "").trim().toLowerCase();
  if (q) filter.searchText = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };

  const mappings = await GiniVendorMapping.find({ merchantId, platform: "gini" }).lean();
  const mappingByKey = new Map(mappings.map((row) => [row.groupKey, row]));
  if (status === "mapped" || status === "unmapped") {
    const keys = mappings
      .filter((row) => (status === "mapped" ? row.status === "active" : row.status !== "active"))
      .map((row) => row.groupKey);
    if (status === "mapped") filter.groupKey = { $in: keys };
    else {
      const activeKeys = mappings.filter((row) => row.status === "active").map((row) => row.groupKey);
      if (activeKeys.length) filter.groupKey = { $nin: activeKeys };
    }
  }

  const total = await GiniDuplicateSkuGroup.countDocuments(filter);
  const groups = await GiniDuplicateSkuGroup.find(filter)
    .sort({ groupKey: 1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();
  const productIds = [...new Set(groups.flatMap((group) => group.candidateProductIds))];
  const products = productIds.length
    ? await Product.find({ _id: { $in: productIds } }).select(PRODUCT_SELECT).lean()
    : [];
  const productsById = new Map(products.map((product) => [String(product._id), product]));

  const items = [];
  for (const group of groups) {
    let mapping = mappingByKey.get(group.groupKey) || null;
    if (mapping && mapping.status !== "cleared") {
      const liveMapping = await GiniVendorMapping.findById(mapping._id);
      const reasons = staleReasonsFor(liveMapping, group, productsById);
      mapping = mappingPublic(await persistStale(liveMapping, reasons));
    } else {
      mapping = mappingPublic(mapping);
    }
    const candidates = group.candidateProductIds
      .map((id) => productsById.get(id))
      .filter(Boolean)
      .map((product) => {
        const snapshot = candidateSnapshot(product);
        return {
          ...snapshot,
          status: candidateStatus({ mapping, candidate: snapshot, group }),
        };
      });
    items.push({
      groupKey: group.groupKey,
      displaySku: group.displaySku,
      kinds: group.kinds,
      candidateCount: candidates.length,
      vendorCount: group.vendorCount,
      giniProductId: group.giniProductIds.length === 1 ? group.giniProductIds[0] : "",
      giniProductIds: group.giniProductIds,
      mappingStatus: mapping?.status === "active" ? "mapped" : mapping?.status === "stale" ? "stale" : "unmapped",
      mapping,
      candidates,
    });
  }

  return {
    groups: items,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    summary: await getGiniVendorMappingSummary(),
  };
}

export async function saveGiniVendorMapping({ groupKey, productId, revision } = {}) {
  const { merchantId } = await currentMerchant();
  await ensureGroups(merchantId);
  const key = normalizeGiniSku(groupKey);
  const selectedId = String(productId || "").trim();
  if (!key || !selectedId) {
    throw new GiniClientError("Select one product candidate before saving.", {
      status: 400,
      code: "invalid_mapping",
    });
  }
  const group = await GiniDuplicateSkuGroup.findOne({ merchantId, groupKey: key }).lean();
  if (!group) {
    throw new GiniClientError("Duplicate SKU group was not found.", { status: 404, code: "group_not_found" });
  }
  if (!group.candidateProductIds.includes(selectedId)) {
    throw new GiniClientError("Selected product is not a candidate in this duplicate group.", {
      status: 400,
      code: "invalid_candidate",
    });
  }
  const product = await Product.findById(selectedId).select(PRODUCT_SELECT).lean();
  if (!product) {
    throw new GiniClientError("Selected product no longer exists.", { status: 409, code: "stale_mapping" });
  }
  const snapshot = candidateSnapshot(product);
  if (!snapshot.available) {
    throw new GiniClientError("Selected product is unavailable.", { status: 409, code: "unavailable_candidate" });
  }

  const existing = await GiniVendorMapping.findOne({ merchantId, platform: "gini", groupKey: key });
  if (existing && revision != null && Number(revision) !== Number(existing.revision)) {
    throw new GiniClientError("This mapping was updated by another request. Reload and try again.", {
      status: 409,
      code: "mapping_conflict",
    });
  }

  const payload = {
    merchantId,
    platform: "gini",
    groupKey: key,
    normalizedSku: key,
    selectedProductId: snapshot.productId,
    selectedIbsherId: snapshot.ibsherId,
    selectedVendorId: snapshot.vendorId,
    selectedVendorName: snapshot.vendorName,
    status: "active",
    staleReasons: [],
    candidateFingerprint: group.fingerprint,
    previousProductId: existing?.selectedProductId || "",
    previousIbsherId: existing?.selectedIbsherId || "",
    previousVendorId: existing?.selectedVendorId || "",
    previousVendorName: existing?.selectedVendorName || "",
  };

  let saved;
  if (existing) {
    saved = await GiniVendorMapping.findOneAndUpdate(
      { _id: existing._id, revision: existing.revision },
      { $set: payload, $inc: { revision: 1 } },
      { new: true }
    );
    if (!saved) {
      throw new GiniClientError("This mapping was updated by another request. Reload and try again.", {
        status: 409,
        code: "mapping_conflict",
      });
    }
  } else {
    try {
      saved = await GiniVendorMapping.create({ ...payload, revision: 1 });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const raced = await GiniVendorMapping.findOne({ merchantId, platform: "gini", groupKey: key });
      saved = await GiniVendorMapping.findOneAndUpdate(
        { _id: raced._id, revision: raced.revision },
        { $set: payload, $inc: { revision: 1 } },
        { new: true }
      );
      if (!saved) {
        throw new GiniClientError("This mapping was updated by another request. Reload and try again.", {
          status: 409,
          code: "mapping_conflict",
        });
      }
    }
  }
  return { mapping: mappingPublic(saved), groupKey: key };
}

export async function clearGiniVendorMapping(groupKey) {
  const { merchantId } = await currentMerchant();
  const key = normalizeGiniSku(groupKey);
  const existing = await GiniVendorMapping.findOne({ merchantId, platform: "gini", groupKey: key });
  if (!existing) return { mapping: null, groupKey: key };
  existing.previousProductId = existing.selectedProductId;
  existing.previousIbsherId = existing.selectedIbsherId;
  existing.previousVendorId = existing.selectedVendorId;
  existing.previousVendorName = existing.selectedVendorName;
  existing.status = "cleared";
  existing.staleReasons = [];
  existing.revision += 1;
  await existing.save();
  return { mapping: mappingPublic(existing), groupKey: key };
}

export async function lookupGiniVendorMappings(merchantId, skus = []) {
  const keys = [...new Set((skus || []).map(normalizeGiniSku).filter(Boolean))];
  if (!merchantId || !keys.length) return new Map();
  const mappings = await GiniVendorMapping.find({
    merchantId,
    platform: "gini",
    groupKey: { $in: keys },
    status: { $in: ["active", "stale"] },
  }).lean();
  return new Map(mappings.map((row) => [row.groupKey, mappingPublic(row)]));
}

export async function evaluateGiniVendorEligibility(productId) {
  const { merchantId } = await currentMerchant();
  await ensureGroups(merchantId);
  const id = String(productId || "");
  const product = await Product.findById(id).select(PRODUCT_SELECT).lean();
  if (!product) {
    return { eligible: false, reason: "missing_product", blockedForGini: true };
  }
  const keys = [...new Set(collectProductSkuEntries(product).map((entry) => entry.key))];
  const groups = await GiniDuplicateSkuGroup.find({ merchantId, groupKey: { $in: keys } }).lean();
  if (!groups.length) {
    return { eligible: true, reason: "unique_sku", blockedForGini: false, requiresSelection: false };
  }
  const mappings = await GiniVendorMapping.find({
    merchantId,
    platform: "gini",
    groupKey: { $in: groups.map((group) => group.groupKey) },
  }).lean();
  const mappingByKey = new Map(mappings.map((row) => [row.groupKey, row]));
  for (const group of groups) {
    const mapping = mappingByKey.get(group.groupKey);
    if (!mapping || mapping.status !== "active") {
      return {
        eligible: false,
        reason: mapping?.status === "stale" ? "stale_mapping" : "unresolved_duplicate",
        blockedForGini: true,
        requiresSelection: true,
        groupKey: group.groupKey,
      };
    }
    if (mapping.selectedProductId !== id) {
      return {
        eligible: false,
        reason: "blocked_for_gini",
        blockedForGini: true,
        requiresSelection: false,
        groupKey: group.groupKey,
        selectedProductId: mapping.selectedProductId,
      };
    }
  }
  return { eligible: true, reason: "mapped_selection", blockedForGini: false, requiresSelection: false };
}
