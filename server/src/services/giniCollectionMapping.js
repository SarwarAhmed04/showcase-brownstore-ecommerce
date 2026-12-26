import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniCategorySnapshot } from "../models/GiniCategorySnapshot.js";
import { GiniCollectionMapping } from "../models/GiniCollectionMapping.js";
import { GiniClientError, giniListCategories } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { waitForGiniRetry } from "../utils/giniRetry.js";
import { invalidateGiniPreviewContext } from "./giniPreviewFreshness.js";

const MAX_RETRIES = 3;
const CACHE_MS = process.env.NODE_TEST_CONTEXT ? 0 : 20000;
let refreshInFlight = null;
let collectionCache = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localizedName(name) {
  if (name == null) return { ku: "", en: "", ar: "" };
  if (typeof name === "string") {
    const value = name.trim();
    return { ku: value, en: value, ar: value };
  }
  const fallback = String(name.en || name.ku || name.ar || "").trim();
  return {
    ku: String(name.ku || fallback),
    en: String(name.en || fallback),
    ar: String(name.ar || fallback),
  };
}

function searchText(parts) {
  return parts
    .flatMap((part) => {
      if (!part) return [];
      if (typeof part === "string") return [part];
      if (Array.isArray(part)) return part.flatMap((item) => searchText([item]).split(" "));
      return [part.en, part.ku, part.ar, part.name, part.id, part.categoryId, part.subcategoryId];
    })
    .map((value) => String(value || "").toLowerCase())
    .join(" ");
}

function hierarchyKey(categoryId, subcategoryId) {
  return `${String(categoryId || "").trim()}|${String(subcategoryId || "").trim()}`;
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) {
    throw new GiniClientError("Test the Gini connection before mapping collections.", {
      status: 409,
      code: "not_connected",
    });
  }
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
  };
}

export function invalidateBrownstoreCollectionCache() {
  collectionCache = null;
}

async function collectionCacheStamp() {
  const [count, latest] = await Promise.all([
    Product.countDocuments(),
    Product.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
  ]);
  return `${count}:${latest?.updatedAt ? new Date(latest.updatedAt).toISOString() : ""}`;
}

async function aggregateBrownstoreCollections() {
  const rows = await Product.aggregate([
    {
      $group: {
        _id: {
          collectionId: { $toString: { $ifNull: ["$collectionName._id", ""] } },
          categoryId: { $toString: { $ifNull: ["$category._id", ""] } },
          subcategoryId: { $toString: { $ifNull: ["$subCategory._id", ""] } },
        },
        categoryName: { $first: "$category.name" },
        subcategoryName: { $first: "$subCategory.name" },
        collectionName: { $first: "$collectionName.name" },
        productCount: { $sum: 1 },
      },
    },
  ]).allowDiskUse(true);

  const byCollection = new Map();
  const categoryIds = new Set();
  const subcategoryIds = new Set();
  for (const row of rows) {
    const collectionId = String(row._id?.collectionId || "").trim();
    const categoryId = String(row._id?.categoryId || "").trim();
    const subcategoryId = String(row._id?.subcategoryId || "").trim();
    if (categoryId) categoryIds.add(categoryId);
    if (subcategoryId) subcategoryIds.add(subcategoryId);
    if (!collectionId) continue;
    const path = {
      categoryId,
      subcategoryId,
      categoryName: localizedName(row.categoryName),
      subcategoryName: localizedName(row.subcategoryName),
      productCount: Number(row.productCount) || 0,
    };
    const current = byCollection.get(collectionId);
    if (!current) {
      byCollection.set(collectionId, {
        collectionId,
        categoryId,
        subcategoryId,
        categoryName: path.categoryName,
        subcategoryName: path.subcategoryName,
        collectionName: localizedName(row.collectionName),
        productCount: path.productCount,
        hierarchyPaths: [path],
      });
      continue;
    }
    current.productCount += path.productCount;
    current.hierarchyPaths.push(path);
    if (!current.collectionName.en && !current.collectionName.ku && !current.collectionName.ar) {
      current.collectionName = localizedName(row.collectionName);
    }
  }

  const collections = [...byCollection.values()]
    .map((collection) => {
      const uniquePaths = [];
      const seen = new Set();
      for (const path of collection.hierarchyPaths) {
        const key = hierarchyKey(path.categoryId, path.subcategoryId);
        if (seen.has(key)) continue;
        seen.add(key);
        uniquePaths.push(path);
      }
      uniquePaths.sort((left, right) => hierarchyKey(left.categoryId, left.subcategoryId).localeCompare(hierarchyKey(right.categoryId, right.subcategoryId)));
      const mixedHierarchy = uniquePaths.length > 1;
      const primary = mixedHierarchy ? null : uniquePaths[0] || null;
      return {
        ...collection,
        hierarchyPaths: uniquePaths,
        mixedHierarchy,
        hierarchyKeys: uniquePaths.map((path) => hierarchyKey(path.categoryId, path.subcategoryId)),
        categoryId: primary?.categoryId || "",
        subcategoryId: primary?.subcategoryId || "",
        categoryName: primary?.categoryName || localizedName(""),
        subcategoryName: primary?.subcategoryName || localizedName(""),
      };
    })
    .sort((left, right) => {
      const leftName = left.collectionName.en || left.collectionName.ku || left.collectionId;
      const rightName = right.collectionName.en || right.collectionName.ku || right.collectionId;
      return leftName.localeCompare(rightName) || left.collectionId.localeCompare(right.collectionId);
    });

  return {
    collections,
    categoryCount: categoryIds.size,
    subcategoryCount: subcategoryIds.size,
    collectionCount: collections.length,
  };
}

export async function loadBrownstoreCollections({ bypassCache = false } = {}) {
  if (!bypassCache && collectionCache && Date.now() - collectionCache.at < CACHE_MS) {
    const stamp = await collectionCacheStamp();
    if (stamp === collectionCache.stamp) return collectionCache.value;
  }
  const stamp = await collectionCacheStamp();
  const value = await aggregateBrownstoreCollections();
  collectionCache = { at: Date.now(), stamp, value };
  return value;
}

function parseGiniCategories(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const categories = [];
  for (const row of rows) {
    const id = String(row?.id ?? "").trim();
    if (!id) continue;
    const subcategories = [];
    for (const child of Array.isArray(row?.subcategories) ? row.subcategories : []) {
      const childId = String(child?.id ?? "").trim();
      if (!childId) continue;
      subcategories.push({
        id: childId,
        name: String(child?.name || "").trim(),
        slug: String(child?.slug || "").trim(),
        isActive: child?.is_active === true || Number(child?.is_active) === 1,
      });
    }
    categories.push({
      id,
      name: String(row?.name || "").trim(),
      slug: String(row?.slug || "").trim(),
      isActive: row?.is_active === true || Number(row?.is_active) === 1,
      subcategories,
    });
  }
  return categories;
}

export function taxonomyIndex(snapshot) {
  const categories = new Map();
  for (const category of snapshot?.categories || []) {
    const children = new Map();
    for (const child of category.subcategories || []) children.set(String(child.id), child);
    categories.set(String(category.id), { ...category, children });
  }
  return categories;
}

function destinationActive(row) {
  return row && row.isActive !== false;
}

export function destinationState(mapping, index) {
  const reasons = [];
  const category = index.get(String(mapping.giniCategoryId || ""));
  if (!category) {
    reasons.push("gini_category_unavailable");
    return reasons;
  }
  if (!destinationActive(category)) reasons.push("gini_category_inactive");
  if (mapping.giniCategoryName && category.name && mapping.giniCategoryName !== category.name) {
    reasons.push("gini_category_renamed");
  }
  if (mapping.giniCategorySlug && category.slug && mapping.giniCategorySlug !== category.slug) {
    reasons.push("gini_category_slug_changed");
  }
  const subcategory = category.children.get(String(mapping.giniSubcategoryId || ""));
  if (!subcategory) {
    reasons.push("gini_subcategory_unavailable");
    return reasons;
  }
  if (!destinationActive(subcategory)) reasons.push("gini_subcategory_inactive");
  if (mapping.giniSubcategoryName && subcategory.name && mapping.giniSubcategoryName !== subcategory.name) {
    reasons.push("gini_subcategory_renamed");
  }
  if (mapping.giniSubcategorySlug && subcategory.slug && mapping.giniSubcategorySlug !== subcategory.slug) {
    reasons.push("gini_subcategory_slug_changed");
  }
  return reasons;
}

export function inspectCollectionMapping(mapping, source, snapshot) {
  const reasons = [];
  if (!mapping || mapping.status === "cleared") {
    return { eligible: false, stale: false, reasons: ["unmapped_collection"], reviewRequired: false };
  }
  if (!source) reasons.push("brown_collection_unavailable");
  else if (source.mixedHierarchy) {
    const currentKeys = [...(source.hierarchyKeys || [])].sort();
    const reviewedKeys = [...(mapping.reviewedHierarchyKeys || [])].sort();
    if (!mapping.mixedHierarchyReviewed) reasons.push("mixed_hierarchy_review_required");
    else if (reviewedKeys.join(",") !== currentKeys.join(",")) reasons.push("brown_hierarchy_changed");
  } else {
    if (source.categoryId && mapping.brownCategoryId && source.categoryId !== mapping.brownCategoryId) {
      reasons.push("brown_hierarchy_changed");
    }
    if (source.subcategoryId && mapping.brownSubcategoryId && source.subcategoryId !== mapping.brownSubcategoryId) {
      reasons.push("brown_hierarchy_changed");
    }
  }
  if (!snapshot?.refreshedAt && !(snapshot?.categories || []).length) {
    reasons.push("collection_mapping_unverified");
  } else if (snapshot?.refreshedAt || (snapshot?.categories || []).length) {
    reasons.push(...destinationState(mapping, taxonomyIndex(snapshot)));
  }
  if (mapping.status === "stale") reasons.push(...(mapping.staleReasons || []), "stale_collection_mapping");
  const unique = [...new Set(reasons.filter(Boolean))];
  return {
    eligible: unique.length === 0 && mapping.status === "active",
    stale: unique.length > 0 || mapping.status === "stale",
    reasons: unique,
    reviewRequired: unique.length > 0,
    destinationNameCheck:
      mapping.giniCategoryName || mapping.giniSubcategoryName || mapping.giniCategorySlug || mapping.giniSubcategorySlug
        ? "available"
        : "unavailable",
  };
}

export function compareRemoteCategoryMapping({
  remoteAvailable = false,
  remoteCategoryId,
  remoteSubcategoryId,
  mappedCategoryId,
  mappedSubcategoryId,
} = {}) {
  const remoteCategory = remoteCategoryId == null || remoteCategoryId === "" ? "" : String(remoteCategoryId);
  const remoteSubcategory = remoteSubcategoryId == null || remoteSubcategoryId === "" ? "" : String(remoteSubcategoryId);
  const mappedCategory = String(mappedCategoryId || "");
  const mappedSubcategory = String(mappedSubcategoryId || "");
  if (!remoteAvailable || !remoteCategory || !remoteSubcategory || !mappedCategory || !mappedSubcategory) {
    return {
      state: "unavailable",
      mismatch: false,
      remoteCategoryId: remoteCategory,
      remoteSubcategoryId: remoteSubcategory,
      mappedCategoryId: mappedCategory,
      mappedSubcategoryId: mappedSubcategory,
    };
  }
  const categoryMatch = remoteCategory === mappedCategory;
  const subcategoryMatch = remoteSubcategory === mappedSubcategory;
  return {
    state: categoryMatch && subcategoryMatch ? "match" : "mismatch",
    mismatch: !(categoryMatch && subcategoryMatch),
    categoryMatch,
    subcategoryMatch,
    remoteCategoryId: remoteCategory,
    remoteSubcategoryId: remoteSubcategory,
    mappedCategoryId: mappedCategory,
    mappedSubcategoryId: mappedSubcategory,
  };
}

function mappingPublic(mapping) {
  if (!mapping) return null;
  return {
    id: String(mapping._id),
    merchantId: mapping.merchantId,
    platform: mapping.platform || "gini",
    brownCategoryId: mapping.brownCategoryId || "",
    brownSubcategoryId: mapping.brownSubcategoryId || "",
    brownCollectionId: mapping.brownCollectionId,
    giniCategoryId: mapping.giniCategoryId || "",
    giniSubcategoryId: mapping.giniSubcategoryId || "",
    giniCategoryName: mapping.giniCategoryName || "",
    giniSubcategoryName: mapping.giniSubcategoryName || "",
    giniCategorySlug: mapping.giniCategorySlug || "",
    giniSubcategorySlug: mapping.giniSubcategorySlug || "",
    mixedHierarchyReviewed: Boolean(mapping.mixedHierarchyReviewed),
    reviewedHierarchyKeys: mapping.reviewedHierarchyKeys || [],
    status: mapping.status,
    staleReasons: mapping.staleReasons || [],
    revision: mapping.revision || 1,
    createdAt: mapping.createdAt,
    updatedAt: mapping.updatedAt,
  };
}

async function persistStale(mapping, reasons) {
  if (!mapping || mapping.status === "cleared") return mapping;
  if (!reasons.length) return mapping;
  if (mapping.status === "stale" && reasons.every((reason) => (mapping.staleReasons || []).includes(reason))) {
    return mapping;
  }
  mapping.status = "stale";
  mapping.staleReasons = reasons;
  await mapping.save();
  return mapping;
}

async function revalidateMappings(merchantId, collections, snapshot) {
  const byId = new Map(collections.map((row) => [row.collectionId, row]));
  const mappings = await GiniCollectionMapping.find({ merchantId, platform: "gini" });
  for (const mapping of mappings) {
    if (mapping.status === "cleared") continue;
    const inspected = inspectCollectionMapping(mapping, byId.get(mapping.brownCollectionId), snapshot);
    await persistStale(
      mapping,
      inspected.reasons.filter((reason) => reason !== "stale_collection_mapping")
    );
  }
}

async function requestCategories() {
  const credentials = await resolveGiniCredentials();
  let attempt = 0;
  while (true) {
    try {
      const result = await giniListCategories({
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
      });
      const remaining = Number(result?.rateLimitRemaining);
      if (Number.isFinite(remaining) && remaining <= 2) await sleep(1500);
      return result;
    } catch (err) {
      attempt += 1;
      const retryable =
        err?.code === "rate_limited" ||
        err?.code === "timeout" ||
        err?.code === "network_error" ||
        err?.code === "server_error";
      if (!retryable || attempt > MAX_RETRIES) {
        const wrapped = new GiniClientError(sanitizeGiniText(err?.message || "Gini category request failed.", [
          credentials.clientId,
          credentials.clientSecret,
        ]), {
          status: err?.status || 502,
          code: err?.code || "request_failed",
          httpStatus: err?.httpStatus || 0,
        });
        wrapped.retryAfter = err?.retryAfter;
        wrapped.retryAt = err?.retryAt;
        throw wrapped;
      }
      const waited = await waitForGiniRetry(err, attempt, sleep);
      if (!waited) {
        const wrapped = new GiniClientError(sanitizeGiniText(err?.message || "Gini category request failed.", [
          credentials.clientId,
          credentials.clientSecret,
        ]), {
          status: err?.status || 429,
          code: err?.code || "rate_limited",
          httpStatus: err?.httpStatus || 429,
        });
        wrapped.retryAfter = err?.retryAfter;
        wrapped.retryAt = err?.retryAt;
        throw wrapped;
      }
    }
  }
}

export async function getGiniCategorySnapshot() {
  const { merchantId } = await currentMerchant();
  const snapshot = await GiniCategorySnapshot.findOne({ merchantId }).lean();
  return {
    merchantId,
    refreshedAt: snapshot?.refreshedAt || null,
    lastAttemptAt: snapshot?.lastAttemptAt || null,
    lastError: snapshot?.lastError || "",
    categoryCount: snapshot?.categoryCount || 0,
    subcategoryCount: snapshot?.subcategoryCount || 0,
    categories: snapshot?.categories || [],
  };
}

async function refreshGiniCategoriesNow() {
  const { merchantId } = await currentMerchant();
  const existing = await GiniCategorySnapshot.findOne({ merchantId });
  try {
    const result = await requestCategories();
    const categories = parseGiniCategories(result.json);
    const subcategoryCount = categories.reduce((sum, category) => sum + category.subcategories.length, 0);
    const saved = await GiniCategorySnapshot.findOneAndUpdate(
      { merchantId },
      {
        $set: {
          merchantId,
          categories,
          categoryCount: categories.length,
          subcategoryCount,
          refreshedAt: new Date(),
          lastAttemptAt: new Date(),
          lastError: "",
        },
      },
      { upsert: true, new: true }
    );
    invalidateBrownstoreCollectionCache();
    const taxonomy = await loadBrownstoreCollections({ bypassCache: true });
    await revalidateMappings(merchantId, taxonomy.collections, saved);
    return getGiniCategorySnapshot();
  } catch (err) {
    await GiniCategorySnapshot.findOneAndUpdate(
      { merchantId },
      {
        $set: {
          merchantId,
          lastAttemptAt: new Date(),
          lastError: sanitizeGiniText(err?.message || "Gini category refresh failed."),
        },
        $setOnInsert: {
          categories: existing?.categories || [],
          categoryCount: existing?.categoryCount || 0,
          subcategoryCount: existing?.subcategoryCount || 0,
          refreshedAt: existing?.refreshedAt || null,
        },
      },
      { upsert: true }
    );
    throw err;
  }
}

export async function refreshGiniCategories() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = refreshGiniCategoriesNow().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

function mappingStatusFor(mapping, inspected) {
  if (!mapping || mapping.status === "cleared") return "unmapped";
  if (mapping.status === "stale" || inspected?.stale) return "stale";
  return "mapped";
}

function collectionMatchesFilter(collection, categoryId, subcategoryId) {
  const paths = collection.hierarchyPaths || [];
  if (categoryId && !paths.some((path) => path.categoryId === categoryId) && collection.categoryId !== categoryId) {
    return false;
  }
  if (
    subcategoryId &&
    !paths.some((path) => path.subcategoryId === subcategoryId) &&
    collection.subcategoryId !== subcategoryId
  ) {
    return false;
  }
  return true;
}

async function loadMappingView() {
  const { merchantId } = await currentMerchant();
  const [taxonomy, snapshot, mappings] = await Promise.all([
    loadBrownstoreCollections(),
    GiniCategorySnapshot.findOne({ merchantId }).lean(),
    GiniCollectionMapping.find({ merchantId, platform: "gini" }).lean(),
  ]);
  return { merchantId, taxonomy, snapshot, mappings };
}

function summarizeMappings(taxonomy, snapshot, mappings) {
  const byCollection = new Map(mappings.map((row) => [row.brownCollectionId, row]));
  let mapped = 0;
  let unmapped = 0;
  let stale = 0;
  let coveredProductCount = 0;
  let reviewRequiredCount = 0;
  for (const collection of taxonomy.collections) {
    const mapping = byCollection.get(collection.collectionId);
    const inspected = mapping ? inspectCollectionMapping(mapping, collection, snapshot) : null;
    const status = mappingStatusFor(mapping, inspected);
    if (status === "mapped") {
      mapped += 1;
      coveredProductCount += collection.productCount;
    } else if (status === "stale") {
      stale += 1;
      reviewRequiredCount += 1;
    } else unmapped += 1;
  }
  const categories = [];
  const subcategories = [];
  const seenCategories = new Set();
  const seenSubcategories = new Set();
  for (const collection of taxonomy.collections) {
    for (const path of collection.hierarchyPaths || []) {
      if (path.categoryId && !seenCategories.has(path.categoryId)) {
        seenCategories.add(path.categoryId);
        categories.push({ id: path.categoryId, name: path.categoryName });
      }
      if (path.subcategoryId && !seenSubcategories.has(`${path.categoryId}:${path.subcategoryId}`)) {
        seenSubcategories.add(`${path.categoryId}:${path.subcategoryId}`);
        subcategories.push({
          id: path.subcategoryId,
          categoryId: path.categoryId,
          name: path.subcategoryName,
        });
      }
    }
  }
  return {
    mapped,
    unmapped,
    stale,
    coveredProductCount,
    reviewRequiredCount,
    categories,
    subcategories,
    byCollection,
  };
}

export async function getGiniCollectionMappingSummary() {
  const { merchantId, taxonomy, snapshot, mappings } = await loadMappingView();
  const summary = summarizeMappings(taxonomy, snapshot, mappings);
  return {
    merchantId,
    totalCollections: taxonomy.collectionCount,
    mappedCollections: summary.mapped,
    unmappedCollections: summary.unmapped,
    staleMappings: summary.stale,
    reviewRequiredCount: summary.reviewRequiredCount,
    coveredProductCount: summary.coveredProductCount,
    brownCategoryCount: taxonomy.categoryCount,
    brownSubcategoryCount: taxonomy.subcategoryCount,
    brownCollectionCount: taxonomy.collectionCount,
    giniCategoryCount: snapshot?.categoryCount || 0,
    giniSubcategoryCount: snapshot?.subcategoryCount || 0,
    taxonomyRefreshedAt: snapshot?.refreshedAt || null,
    taxonomyLastError: snapshot?.lastError || "",
    filters: { categories: summary.categories, subcategories: summary.subcategories },
  };
}

export async function listGiniCollectionMappings(query = {}) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(24, Math.max(1, Number(query.limit) || 12));
  const q = String(query.q || "").trim().toLowerCase();
  const status = String(query.status || "").trim();
  const categoryId = String(query.categoryId || "").trim();
  const subcategoryId = String(query.subcategoryId || "").trim();
  const { taxonomy, snapshot, mappings } = await loadMappingView();
  const summary = summarizeMappings(taxonomy, snapshot, mappings);
  const index = taxonomyIndex(snapshot);
  const filtered = taxonomy.collections.filter((collection) => {
    if (!collectionMatchesFilter(collection, categoryId, subcategoryId)) return false;
    const mapping = summary.byCollection.get(collection.collectionId);
    const inspected = mapping ? inspectCollectionMapping(mapping, collection, snapshot) : null;
    const mappingStatus = mappingStatusFor(mapping, inspected);
    if (status && mappingStatus !== status) return false;
    if (!q) return true;
    const category = mapping ? index.get(String(mapping.giniCategoryId || "")) : null;
    const subcategory = category?.children.get(String(mapping?.giniSubcategoryId || "")) || null;
    return searchText([
      collection.categoryName,
      collection.subcategoryName,
      collection.collectionName,
      collection.categoryId,
      collection.subcategoryId,
      collection.collectionId,
      ...(collection.hierarchyPaths || []),
      mapping?.giniCategoryId,
      mapping?.giniSubcategoryId,
      mapping?.giniCategoryName,
      mapping?.giniSubcategoryName,
      category?.name,
      subcategory?.name,
    ]).includes(q);
  });
  const total = filtered.length;
  const slice = filtered.slice((page - 1) * limit, page * limit);
  return {
    collections: slice.map((collection) => {
      const mapping = summary.byCollection.get(collection.collectionId) || null;
      const inspected = mapping ? inspectCollectionMapping(mapping, collection, snapshot) : null;
      const category = mapping ? index.get(String(mapping.giniCategoryId || "")) : null;
      const subcategory = category?.children.get(String(mapping?.giniSubcategoryId || "")) || null;
      return {
        ...collection,
        mappingStatus: mappingStatusFor(mapping, inspected),
        mapping: mappingPublic(mapping),
        reviewReasons: inspected?.reasons || [],
        destinationNameCheck: inspected?.destinationNameCheck || "unavailable",
        giniCategoryName: category?.name || mapping?.giniCategoryName || "",
        giniSubcategoryName: subcategory?.name || mapping?.giniSubcategoryName || "",
      };
    }),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    summary: {
      merchantId: snapshot?.merchantId || mappings[0]?.merchantId || "",
      totalCollections: taxonomy.collectionCount,
      mappedCollections: summary.mapped,
      unmappedCollections: summary.unmapped,
      staleMappings: summary.stale,
      reviewRequiredCount: summary.reviewRequiredCount,
      coveredProductCount: summary.coveredProductCount,
      brownCategoryCount: taxonomy.categoryCount,
      brownSubcategoryCount: taxonomy.subcategoryCount,
      brownCollectionCount: taxonomy.collectionCount,
      giniCategoryCount: snapshot?.categoryCount || 0,
      giniSubcategoryCount: snapshot?.subcategoryCount || 0,
      taxonomyRefreshedAt: snapshot?.refreshedAt || null,
      taxonomyLastError: snapshot?.lastError || "",
      filters: { categories: summary.categories, subcategories: summary.subcategories },
    },
    taxonomy: {
      refreshedAt: snapshot?.refreshedAt || null,
      lastError: snapshot?.lastError || "",
      categoryCount: snapshot?.categoryCount || 0,
      subcategoryCount: snapshot?.subcategoryCount || 0,
      categories: snapshot?.categories || [],
    },
  };
}

function assertDestinationSelectable(index, categoryId, subcategoryId) {
  const category = index.get(categoryId);
  if (!category) {
    throw new GiniClientError("Selected Gini category is not in the current merchant taxonomy.", {
      status: 400,
      code: "invalid_gini_category",
    });
  }
  if (!destinationActive(category)) {
    throw new GiniClientError("Selected Gini category is inactive.", {
      status: 400,
      code: "inactive_gini_category",
    });
  }
  const subcategory = category.children.get(subcategoryId);
  if (!subcategory) {
    throw new GiniClientError("Selected Gini subcategory does not belong to the selected Gini category.", {
      status: 400,
      code: "invalid_gini_subcategory",
    });
  }
  if (!destinationActive(subcategory)) {
    throw new GiniClientError("Selected Gini subcategory is inactive.", {
      status: 400,
      code: "inactive_gini_subcategory",
    });
  }
  return { category, subcategory };
}

export async function saveGiniCollectionMapping({
  collectionId,
  giniCategoryId,
  giniSubcategoryId,
  revision,
  acknowledgeMixedHierarchy,
} = {}) {
  const { merchantId } = await currentMerchant();
  const brownCollectionId = String(collectionId || "").trim();
  const categoryId = String(giniCategoryId || "").trim();
  const subcategoryId = String(giniSubcategoryId || "").trim();
  if (!brownCollectionId) {
    throw new GiniClientError("BrownStore collection ID is required.", { status: 400, code: "invalid_collection" });
  }
  if (!categoryId || !subcategoryId) {
    throw new GiniClientError("Select both a Gini category and a Gini subcategory.", {
      status: 400,
      code: "invalid_destination",
    });
  }
  const taxonomy = await loadBrownstoreCollections({ bypassCache: true });
  const source = taxonomy.collections.find((row) => row.collectionId === brownCollectionId);
  if (!source) {
    throw new GiniClientError("BrownStore collection was not found.", { status: 404, code: "collection_not_found" });
  }
  if (!source.mixedHierarchy && (!source.categoryId || !source.subcategoryId)) {
    throw new GiniClientError("BrownStore collection hierarchy is incomplete.", {
      status: 409,
      code: "invalid_hierarchy",
    });
  }
  if (source.mixedHierarchy && acknowledgeMixedHierarchy !== true) {
    throw new GiniClientError("Review every BrownStore hierarchy path before approving this mixed collection mapping.", {
      status: 409,
      code: "mixed_hierarchy_review_required",
    });
  }
  const snapshot = await GiniCategorySnapshot.findOne({ merchantId }).lean();
  if (!snapshot?.refreshedAt) {
    throw new GiniClientError("Refresh Gini categories before saving a mapping.", {
      status: 409,
      code: "taxonomy_missing",
    });
  }
  const { category, subcategory } = assertDestinationSelectable(taxonomyIndex(snapshot), categoryId, subcategoryId);

  const existing = await GiniCollectionMapping.findOne({
    merchantId,
    platform: "gini",
    brownCollectionId,
  });
  if (existing && revision != null && Number(revision) !== Number(existing.revision)) {
    throw new GiniClientError("This mapping was updated by another request. Reload and try again.", {
      status: 409,
      code: "mapping_conflict",
    });
  }

  const payload = {
    merchantId,
    platform: "gini",
    brownCategoryId: source.mixedHierarchy ? "" : source.categoryId,
    brownSubcategoryId: source.mixedHierarchy ? "" : source.subcategoryId,
    brownCollectionId,
    giniCategoryId: categoryId,
    giniSubcategoryId: subcategoryId,
    giniCategoryName: category.name || "",
    giniSubcategoryName: subcategory.name || "",
    giniCategorySlug: category.slug || "",
    giniSubcategorySlug: subcategory.slug || "",
    mixedHierarchyReviewed: Boolean(source.mixedHierarchy),
    reviewedHierarchyKeys: source.mixedHierarchy ? [...(source.hierarchyKeys || [])] : [],
    status: "active",
    staleReasons: [],
  };

  let saved;
  if (existing) {
    saved = await GiniCollectionMapping.findOneAndUpdate(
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
      saved = await GiniCollectionMapping.create({ ...payload, revision: 1 });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const raced = await GiniCollectionMapping.findOne({ merchantId, platform: "gini", brownCollectionId });
      saved = await GiniCollectionMapping.findOneAndUpdate(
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
  invalidateBrownstoreCollectionCache();
  await invalidateGiniPreviewContext("collection_mapping_changed");
  return mappingPublic(saved);
}

export async function clearGiniCollectionMapping(collectionId) {
  const { merchantId } = await currentMerchant();
  const brownCollectionId = String(collectionId || "").trim();
  const existing = await GiniCollectionMapping.findOne({
    merchantId,
    platform: "gini",
    brownCollectionId,
  });
  if (!existing) {
    throw new GiniClientError("Collection mapping was not found.", { status: 404, code: "mapping_not_found" });
  }
  existing.status = "cleared";
  existing.staleReasons = [];
  existing.revision = Number(existing.revision || 1) + 1;
  await existing.save();
  invalidateBrownstoreCollectionCache();
  await invalidateGiniPreviewContext("collection_mapping_changed");
  return mappingPublic(existing);
}

export async function evaluateGiniCollectionEligibility(product) {
  const collectionId = String(product?.collectionName?._id || product?.collectionId || "").trim();
  if (!collectionId) {
    return {
      eligible: false,
      blocked: true,
      reason: "missing_collection",
      review: "manual",
    };
  }
  let merchantId = "";
  try {
    merchantId = (await currentMerchant()).merchantId;
  } catch {
    return { eligible: false, blocked: true, reason: "not_connected" };
  }
  const mapping = await GiniCollectionMapping.findOne({
    merchantId,
    platform: "gini",
    brownCollectionId: collectionId,
  }).lean();
  if (!mapping || mapping.status === "cleared") {
    return { eligible: false, blocked: true, reason: "unmapped_collection" };
  }
  const taxonomy = await loadBrownstoreCollections();
  const snapshot = await GiniCategorySnapshot.findOne({ merchantId }).lean();
  const source = taxonomy.collections.find((row) => row.collectionId === collectionId) || null;
  const inspected = inspectCollectionMapping(mapping, source, snapshot);
  if (!inspected.eligible) {
    return {
      eligible: false,
      blocked: true,
      reason: inspected.reasons.includes("mixed_hierarchy_review_required")
        ? "mixed_hierarchy_review_required"
        : inspected.reasons.includes("collection_mapping_unverified")
          ? "collection_mapping_unverified"
          : "stale_collection_mapping",
      staleReasons: inspected.reasons,
    };
  }
  return {
    eligible: true,
    blocked: false,
    reason: "mapped_collection",
    giniCategoryId: mapping.giniCategoryId,
    giniSubcategoryId: mapping.giniSubcategoryId,
    revision: mapping.revision || 1,
  };
}
