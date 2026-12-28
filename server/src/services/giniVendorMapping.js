import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniDuplicateSkuGroup } from "../models/GiniDuplicateSkuGroup.js";
import { GiniSkuGroupIndex } from "../models/GiniSkuGroupIndex.js";
import { GiniVendorMapping } from "../models/GiniVendorMapping.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniClientError } from "./giniClient.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { invalidateGiniPreviewContext } from "./giniPreviewFreshness.js";
import { cdnUrl } from "../utils/productView.js";
import {
  buildDuplicateSkuGroups,
  candidateSnapshot,
  collectProductSkuEntries,
  effectiveParentSku,
} from "../utils/giniSkuGroups.js";

const DEFAULT_GROUP_LIMIT = 50;
const MAX_GROUP_LIMIT = 50;
let liveContextCache = null;
let liveContextInflight = null;
let liveContextStats = emptyLiveContextStats();

function emptyLiveContextStats() {
  return {
    stampChecks: 0,
    cacheHits: 0,
    identityRefreshes: 0,
    fullCatalogLoads: 0,
  };
}

export function liveVendorMappingContextStats() {
  return { ...liveContextStats };
}

export function resetLiveVendorMappingContextStats() {
  liveContextStats = emptyLiveContextStats();
}

function liveCacheMs() {
  if (process.env.GINI_VENDOR_MAPPING_CACHE_MS != null && process.env.GINI_VENDOR_MAPPING_CACHE_MS !== "") {
    const parsed = Number(process.env.GINI_VENDOR_MAPPING_CACHE_MS);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  }
  return 15000;
}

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

export function invalidateLiveVendorMappingContext() {
  liveContextCache = null;
  liveContextInflight = null;
}

function identityIndex(identities) {
  const map = new Map();
  for (const row of identities || []) {
    const values = [row.sku, ...((row.variants || []).map((variant) => variant?.sku))];
    for (const value of values) {
      const key = normalizeGiniSku(value);
      if (key && !map.has(key)) map.set(key, row);
    }
  }
  return map;
}

function identityConflictFor(product, identityBySku) {
  const productId = String(product?._id || product?.id || "");
  for (const entry of collectProductSkuEntries(product)) {
    const identity = identityBySku.get(entry.key);
    if (identity && String(identity.brownstoreProductId) !== productId) {
      return {
        conflict: true,
        sku: entry.key,
        ownerProductId: String(identity.brownstoreProductId || ""),
        giniProductId: String(identity.giniProductId || ""),
      };
    }
  }
  return { conflict: false };
}

async function liveProductStamp(merchantId) {
  const [productStats, mappingCount, latestMapping] = await Promise.all([
    Product.aggregate([
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          latest: { $max: "$updatedAt" },
          stampSum: { $sum: { $ifNull: [{ $toLong: "$updatedAt" }, 0] } },
        },
      },
    ]),
    merchantId ? GiniVendorMapping.countDocuments({ merchantId, platform: "gini" }) : Promise.resolve(0),
    merchantId
      ? GiniVendorMapping.findOne({ merchantId, platform: "gini" }).sort({ updatedAt: -1 }).select("updatedAt revision status").lean()
      : Promise.resolve(null),
  ]);
  const products = productStats[0] || {};
  return [
    merchantId || "",
    products.count || 0,
    products.latest || "",
    products.stampSum || 0,
    mappingCount,
    latestMapping?.updatedAt || "",
    latestMapping?.revision || "",
    latestMapping?.status || "",
  ].join(":");
}

async function liveIdentityStamp(merchantId) {
  const [identityCount, latestIdentity] = await Promise.all([
    merchantId ? GiniProductIdentity.countDocuments({ merchantId }) : Promise.resolve(0),
    merchantId
      ? GiniProductIdentity.findOne({ merchantId }).sort({ updatedAt: -1 }).select("updatedAt").lean()
      : Promise.resolve(null),
  ]);
  return [identityCount, latestIdentity?.updatedAt || ""].join(":");
}

async function liveContextStamp(merchantId) {
  const [productStamp, identityStamp] = await Promise.all([liveProductStamp(merchantId), liveIdentityStamp(merchantId)]);
  return `${productStamp}|${identityStamp}`;
}

async function refreshLiveIdentities(cache, merchantId, stamp, identityStamp) {
  const identities = merchantId ? await GiniProductIdentity.find({ merchantId }).lean() : [];
  cache.identities = identities;
  cache.identityBySku = identityIndex(identities);
  cache.stamp = stamp;
  cache.identityStamp = identityStamp;
  return cache;
}

export function liveIdentitiesForMerchant(merchantId) {
  if (liveContextCache && liveContextCache.merchantId === String(merchantId || "")) {
    return liveContextCache.identities;
  }
  return null;
}

export async function rememberLiveIdentity(identity) {
  if (!identity || !liveContextCache) return;
  const merchantId = String(identity.merchantId || "");
  if (!merchantId || liveContextCache.merchantId !== merchantId) return;
  const productId = String(identity.brownstoreProductId || "");
  const next = (liveContextCache.identities || []).filter((row) => String(row.brownstoreProductId) !== productId);
  next.push(identity.toObject ? identity.toObject() : identity);
  liveContextCache.identities = next;
  liveContextCache.identityBySku = identityIndex(next);
  const identityStamp = await liveIdentityStamp(merchantId);
  liveContextCache.identityStamp = identityStamp;
  liveContextCache.stamp = `${liveContextCache.productStamp || ""}|${identityStamp}`;
}

function liveMappingView(mapping, group, productsById) {
  if (!mapping) return null;
  const view = { ...mapping };
  if (mapping.status === "cleared") return view;
  const reasons = staleReasonsFor(mapping, group, productsById);
  if (!group) reasons.push("duplicate_group_changed");
  if (reasons.length) {
    view.status = "stale";
    view.staleReasons = [...new Set(reasons)];
  }
  return view;
}

function mappingBucket(mapping) {
  if (mapping?.status === "active") return "mapped";
  if (mapping?.status === "stale") return "stale";
  if (mapping?.status === "cleared") return "cleared";
  return "unmapped";
}

function skuEqualsQuery(value, raw, normalized) {
  const text = String(value || "").trim();
  if (!text) return false;
  return text.toLowerCase() === raw.toLowerCase() || (normalized && normalizeGiniSku(text) === normalized);
}

function groupMatchesSearch(group, query) {
  const raw = String(query || "").trim();
  if (!raw) return true;
  const lower = raw.toLowerCase();
  const normalized = normalizeGiniSku(raw);
  if (skuEqualsQuery(group.groupKey, raw, normalized) || skuEqualsQuery(group.displaySku, raw, normalized)) {
    return true;
  }
  if (normalized && String(group.groupKey || "").startsWith(normalized)) return true;
  for (const candidate of group.candidates || []) {
    if (
      skuEqualsQuery(candidate.originalSku, raw, normalized) ||
      skuEqualsQuery(candidate.effectiveSku, raw, normalized) ||
      skuEqualsQuery(candidate.ibsherId, raw, normalized) ||
      skuEqualsQuery(candidate.overrideSku, raw, normalized)
    ) {
      return true;
    }
    if (textMatchesQuery(candidate.name, raw, lower)) return true;
    if (textMatchesQuery(candidate.vendorName, raw, lower)) return true;
  }
  return textMatchesQuery(group.searchText, raw, lower);
}

function textMatchesQuery(value, raw, lower) {
  const text = String(value || "").toLowerCase();
  if (!text) return false;
  if (/^[0-9]+$/.test(raw)) {
    return text.split(/[^a-z0-9]+/).filter(Boolean).includes(lower);
  }
  return text.includes(lower);
}

function parseGroupLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_GROUP_LIMIT;
  return Math.min(MAX_GROUP_LIMIT, Math.max(1, parsed));
}

async function persistLiveGroups(merchantId, groups) {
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
  const productsInGroups = new Set(groups.flatMap((group) => group.candidateProductIds)).size;
  await GiniSkuGroupIndex.findOneAndUpdate(
    { merchantId },
    { $set: { groupCount: groups.length, productsInGroups, rebuiltAt } },
    { upsert: true, new: true }
  );
  return rebuiltAt;
}

async function buildLiveVendorMappingContext(merchantId, stamp) {
  liveContextStats.fullCatalogLoads += 1;
  const products = await loadCatalogProducts();
  const productsById = new Map(products.map((product) => [String(product._id), product]));
  const groups = buildDuplicateSkuGroups(products);
  const groupsByKey = new Map(groups.map((group) => [group.groupKey, group]));
  const mappings = merchantId
    ? await GiniVendorMapping.find({ merchantId, platform: "gini" }).lean()
    : [];
  const identities = merchantId ? await GiniProductIdentity.find({ merchantId }).lean() : [];
  const identityBySku = identityIndex(identities);
  const vendorByKey = new Map();
  for (const mapping of mappings) {
    vendorByKey.set(mapping.groupKey, liveMappingView(mapping, groupsByKey.get(mapping.groupKey), productsById));
  }
  return {
    merchantId: String(merchantId || ""),
    stamp,
    at: Date.now(),
    persisted: false,
    products,
    productsById,
    groups,
    groupsByKey,
    mappings,
    vendorByKey,
    identities,
    identityBySku,
  };
}

export async function loadLiveVendorMappingContext(merchantId, { persistSnapshot = false } = {}) {
  const merchantKey = String(merchantId || "");
  liveContextStats.stampChecks += 1;
  const [productStamp, identityStamp] = await Promise.all([liveProductStamp(merchantId), liveIdentityStamp(merchantId)]);
  const stamp = `${productStamp}|${identityStamp}`;
  const cacheFresh =
    liveContextCache &&
    liveContextCache.merchantId === merchantKey &&
    liveContextCache.productStamp === productStamp &&
    Date.now() - liveContextCache.at < liveCacheMs();
  if (cacheFresh) {
    if (liveContextCache.identityStamp !== identityStamp) {
      liveContextStats.identityRefreshes += 1;
      await refreshLiveIdentities(liveContextCache, merchantId, stamp, identityStamp);
    } else {
      liveContextStats.cacheHits += 1;
    }
    if (persistSnapshot && merchantId && !liveContextCache.persisted) {
      await persistLiveGroups(merchantId, liveContextCache.groups);
      liveContextCache.persisted = true;
    }
    return liveContextCache;
  }

  if (
    liveContextInflight &&
    liveContextInflight.merchantId === merchantKey &&
    liveContextInflight.stamp === stamp
  ) {
    const shared = await liveContextInflight.promise;
    if (persistSnapshot && merchantId && !shared.persisted) {
      await persistLiveGroups(merchantId, shared.groups);
      shared.persisted = true;
    }
    return shared;
  }

  const promise = buildLiveVendorMappingContext(merchantId, stamp);
  liveContextInflight = { merchantId: merchantKey, stamp, promise };
  try {
    const built = await promise;
    built.productStamp = productStamp;
    built.identityStamp = identityStamp;
    const stampAfter = await liveContextStamp(merchantId);
    if (stampAfter === stamp) {
      liveContextCache = built;
    } else {
      liveContextCache = null;
    }
    if (persistSnapshot && merchantId) {
      await persistLiveGroups(merchantId, built.groups);
      built.persisted = true;
    }
    return built;
  } finally {
    if (liveContextInflight?.promise === promise) liveContextInflight = null;
  }
}

export function productSharesDuplicateSku(product, groupsByKey) {
  return collectProductSkuEntries(product).some((entry) => groupsByKey.has(entry.key));
}

export function evaluateProductVendorEligibility(product, context) {
  const id = String(product?._id || product?.id || "");
  if (!product || !id) {
    return { eligible: false, reason: "missing_product", blockedForGini: true, requiresSelection: false };
  }
  const identity = identityConflictFor(product, context.identityBySku || new Map());
  if (identity.conflict) {
    return {
      eligible: false,
      reason: "local_identity_sku",
      blockedForGini: true,
      requiresSelection: false,
      ownerProductId: identity.ownerProductId,
      giniProductId: identity.giniProductId,
    };
  }
  const keys = [...new Set(collectProductSkuEntries(product).map((entry) => entry.key))];
  const groups = keys.map((key) => context.groupsByKey.get(key)).filter(Boolean);
  if (!groups.length) {
    return { eligible: true, reason: "unique_sku", blockedForGini: false, requiresSelection: false };
  }
  for (const group of groups) {
    const mapping = context.vendorByKey.get(group.groupKey);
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
  invalidateLiveVendorMappingContext();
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
  const { merchantId } = await currentMerchant();
  invalidateLiveVendorMappingContext();
  const context = await loadLiveVendorMappingContext(merchantId, { persistSnapshot: true });
  await revalidateMappings(merchantId, context.groups, context.productsById);
  invalidateLiveVendorMappingContext();
  return getGiniVendorMappingSummary();
}

async function buildVendorMappingSummary(merchantId, merchantName, context) {
  const audit = await latestAuditId(merchantId).then(async (auditId) => {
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
  });
  let mapped = 0;
  let unmapped = 0;
  let stale = 0;
  let cleared = 0;
  let blocked = 0;
  const productsInGroups = new Set();
  for (const group of context.groups) {
    group.candidateProductIds.forEach((id) => productsInGroups.add(id));
    const mapping = context.vendorByKey.get(group.groupKey);
    const bucket = mappingBucket(mapping);
    if (bucket === "mapped") {
      mapped += 1;
      blocked += Math.max(0, group.candidateCount - 1);
    } else {
      if (bucket === "stale") stale += 1;
      else if (bucket === "cleared") cleared += 1;
      else unmapped += 1;
      blocked += group.candidateCount;
    }
  }
  return {
    merchantId,
    merchantName,
    platform: "gini",
    totalGroups: context.groups.length,
    mappedGroups: mapped,
    unmappedGroups: unmapped,
    staleMappings: stale,
    clearedMappings: cleared,
    blockedCandidates: blocked,
    productsInGroups: productsInGroups.size,
    rebuiltAt: (await GiniSkuGroupIndex.findOne({ merchantId }).lean())?.rebuiltAt || null,
    audit,
  };
}

export async function getGiniVendorMappingSummary() {
  const { merchantId, merchantName } = await currentMerchant();
  const context = await loadLiveVendorMappingContext(merchantId);
  return buildVendorMappingSummary(merchantId, merchantName, context);
}

function candidateStatus({ mapping, candidate, group }) {
  if (!candidate.available) return "unavailable";
  if (mapping?.status === "stale" && mapping.selectedProductId === candidate.productId) return "stale";
  if (mapping?.status === "active" && mapping.selectedProductId === candidate.productId) return "selected";
  if (mapping?.status === "active") return "blocked";
  return "unresolved";
}

export async function listGiniDuplicateGroups(query = {}) {
  const { merchantId, merchantName } = await currentMerchant();
  const context = await loadLiveVendorMappingContext(merchantId);
  const requestedPage = Math.max(1, Number(query.page) || 1);
  const limit = parseGroupLimit(query.limit);
  const status = String(query.status || "").trim();
  const q = String(query.q || "").trim();
  const giniIds = await giniIdsBySku(merchantId);

  let groups = context.groups;
  if (q) groups = groups.filter((group) => groupMatchesSearch(group, q));
  if (status === "mapped" || status === "unmapped" || status === "stale" || status === "cleared") {
    groups = groups.filter((group) => mappingBucket(context.vendorByKey.get(group.groupKey)) === status);
  }

  const total = groups.length;
  const pages = Math.ceil(total / limit) || 0;
  const page = pages ? Math.min(requestedPage, pages) : 1;
  const start = (page - 1) * limit;
  const pageGroups = groups.slice(start, start + limit);
  const items = [];
  for (const group of pageGroups) {
    const mapping = mappingPublic(context.vendorByKey.get(group.groupKey) || null);
    const candidates = group.candidateProductIds
      .map((id) => context.productsById.get(id))
      .filter(Boolean)
      .map((product) => {
        const snapshot = candidateSnapshot(product);
        return {
          ...snapshot,
          image: cdnUrl(snapshot.image),
          status: candidateStatus({ mapping, candidate: snapshot, group }),
        };
      });
    const giniProductIds = [...new Set((giniIds.get(group.groupKey) || []).filter(Boolean))];
    const bucket = mappingBucket(mapping);
    items.push({
      groupKey: group.groupKey,
      displaySku: group.displaySku,
      kinds: group.kinds,
      candidateCount: candidates.length,
      vendorCount: group.vendorCount,
      giniProductId: giniProductIds.length === 1 ? giniProductIds[0] : "",
      giniProductIds,
      mappingStatus: bucket === "mapped" ? "mapped" : bucket === "stale" ? "stale" : bucket === "cleared" ? "cleared" : "unmapped",
      mapping,
      candidates,
    });
  }

  return {
    groups: items,
    pagination: {
      page,
      limit,
      total,
      pages,
      from: total ? start + 1 : 0,
      to: total ? start + pageGroups.length : 0,
    },
    summary: await buildVendorMappingSummary(merchantId, merchantName, context),
  };
}

export async function saveGiniVendorMapping({ groupKey, productId, revision } = {}) {
  const { merchantId } = await currentMerchant();
  const context = await loadLiveVendorMappingContext(merchantId);
  const key = normalizeGiniSku(groupKey);
  const selectedId = String(productId || "").trim();
  if (!key || !selectedId) {
    throw new GiniClientError("Select one product candidate before saving.", {
      status: 400,
      code: "invalid_mapping",
    });
  }
  const group = context.groupsByKey.get(key);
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
  invalidateLiveVendorMappingContext();
  await invalidateGiniPreviewContext("vendor_mapping_changed");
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
  invalidateLiveVendorMappingContext();
  await invalidateGiniPreviewContext("vendor_mapping_changed");
  return { mapping: mappingPublic(existing), groupKey: key };
}

export async function lookupGiniVendorMappings(merchantId, skus = []) {
  const keys = [...new Set((skus || []).map(normalizeGiniSku).filter(Boolean))];
  if (!merchantId || !keys.length) return new Map();
  const context = await loadLiveVendorMappingContext(merchantId);
  const result = new Map();
  for (const key of keys) {
    const mapping = context.vendorByKey.get(key);
    if (mapping && (mapping.status === "active" || mapping.status === "stale")) {
      result.set(key, mappingPublic(mapping));
    }
  }
  return result;
}

export async function evaluateGiniVendorEligibility(productId) {
  const { merchantId } = await currentMerchant();
  const context = await loadLiveVendorMappingContext(merchantId);
  const id = String(productId || "");
  const product = context.productsById.get(id) || (await Product.findById(id).select(PRODUCT_SELECT).lean());
  return evaluateProductVendorEligibility(product, context);
}
