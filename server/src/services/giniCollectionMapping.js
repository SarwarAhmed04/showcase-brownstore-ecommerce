import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniCategorySnapshot } from "../models/GiniCategorySnapshot.js";
import { GiniCollectionMapping } from "../models/GiniCollectionMapping.js";
import { GiniClientError, giniListCategories } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { waitForGiniRetry } from "../utils/giniRetry.js";

const MAX_RETRIES = 3;
let refreshInFlight = null;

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
      return [part.en, part.ku, part.ar];
    })
    .map((value) => String(value || "").toLowerCase())
    .join(" ");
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

export async function loadBrownstoreCollections() {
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
    const current = byCollection.get(collectionId);
    const candidate = {
      collectionId,
      categoryId,
      subcategoryId,
      categoryName: localizedName(row.categoryName),
      subcategoryName: localizedName(row.subcategoryName),
      collectionName: localizedName(row.collectionName),
      productCount: Number(row.productCount) || 0,
    };
    if (!current) {
      byCollection.set(collectionId, candidate);
      continue;
    }
    const previousCount = current.productCount;
    current.productCount += candidate.productCount;
    if (candidate.productCount > previousCount) {
      current.categoryId = candidate.categoryId;
      current.subcategoryId = candidate.subcategoryId;
      current.categoryName = candidate.categoryName;
      current.subcategoryName = candidate.subcategoryName;
      current.collectionName = candidate.collectionName;
    }
  }

  const collections = [...byCollection.values()].sort((left, right) => {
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

function taxonomyIndex(snapshot) {
  const categories = new Map();
  for (const category of snapshot?.categories || []) {
    const children = new Map();
    for (const child of category.subcategories || []) children.set(String(child.id), child);
    categories.set(String(category.id), { ...category, children });
  }
  return categories;
}

function destinationState(mapping, index) {
  const reasons = [];
  const category = index.get(String(mapping.giniCategoryId || ""));
  if (!category) reasons.push("gini_category_unavailable");
  else if (!category.children.get(String(mapping.giniSubcategoryId || ""))) {
    reasons.push("gini_subcategory_unavailable");
  }
  return reasons;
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
  const index = taxonomyIndex(snapshot);
  const mappings = await GiniCollectionMapping.find({ merchantId, platform: "gini" });
  for (const mapping of mappings) {
    if (mapping.status === "cleared") continue;
    const reasons = [];
    const source = byId.get(mapping.brownCollectionId);
    if (!source) reasons.push("brown_collection_unavailable");
    else {
      if (source.categoryId && mapping.brownCategoryId && source.categoryId !== mapping.brownCategoryId) {
        reasons.push("brown_hierarchy_changed");
      }
      if (source.subcategoryId && mapping.brownSubcategoryId && source.subcategoryId !== mapping.brownSubcategoryId) {
        reasons.push("brown_hierarchy_changed");
      }
    }
    if (snapshot?.refreshedAt) reasons.push(...destinationState(mapping, index));
    await persistStale(mapping, [...new Set(reasons)]);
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
    const taxonomy = await loadBrownstoreCollections();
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

function mappingStatusFor(mapping) {
  if (!mapping || mapping.status === "cleared") return "unmapped";
  if (mapping.status === "stale") return "stale";
  return "mapped";
}

export async function getGiniCollectionMappingSummary() {
  const { merchantId } = await currentMerchant();
  const [taxonomy, snapshot] = await Promise.all([
    loadBrownstoreCollections(),
    GiniCategorySnapshot.findOne({ merchantId }).lean(),
  ]);
  await revalidateMappings(merchantId, taxonomy.collections, snapshot);
  const mappings = await GiniCollectionMapping.find({ merchantId, platform: "gini" }).lean();
  const byCollection = new Map(mappings.map((row) => [row.brownCollectionId, row]));
  let mapped = 0;
  let unmapped = 0;
  let stale = 0;
  let coveredProductCount = 0;
  for (const collection of taxonomy.collections) {
    const status = mappingStatusFor(byCollection.get(collection.collectionId));
    if (status === "mapped") {
      mapped += 1;
      coveredProductCount += collection.productCount;
    } else if (status === "stale") stale += 1;
    else unmapped += 1;
  }
  const categories = [];
  const subcategories = [];
  const seenCategories = new Set();
  const seenSubcategories = new Set();
  for (const collection of taxonomy.collections) {
    if (collection.categoryId && !seenCategories.has(collection.categoryId)) {
      seenCategories.add(collection.categoryId);
      categories.push({ id: collection.categoryId, name: collection.categoryName });
    }
    if (collection.subcategoryId && !seenSubcategories.has(`${collection.categoryId}:${collection.subcategoryId}`)) {
      seenSubcategories.add(`${collection.categoryId}:${collection.subcategoryId}`);
      subcategories.push({
        id: collection.subcategoryId,
        categoryId: collection.categoryId,
        name: collection.subcategoryName,
      });
    }
  }
  return {
    merchantId,
    totalCollections: taxonomy.collectionCount,
    mappedCollections: mapped,
    unmappedCollections: unmapped,
    staleMappings: stale,
    coveredProductCount,
    brownCategoryCount: taxonomy.categoryCount,
    brownSubcategoryCount: taxonomy.subcategoryCount,
    brownCollectionCount: taxonomy.collectionCount,
    giniCategoryCount: snapshot?.categoryCount || 0,
    giniSubcategoryCount: snapshot?.subcategoryCount || 0,
    taxonomyRefreshedAt: snapshot?.refreshedAt || null,
    taxonomyLastError: snapshot?.lastError || "",
    filters: { categories, subcategories },
  };
}

export async function listGiniCollectionMappings(query = {}) {
  const { merchantId } = await currentMerchant();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(24, Math.max(1, Number(query.limit) || 12));
  const q = String(query.q || "").trim().toLowerCase();
  const status = String(query.status || "").trim();
  const categoryId = String(query.categoryId || "").trim();
  const subcategoryId = String(query.subcategoryId || "").trim();
  const [taxonomy, snapshot] = await Promise.all([
    loadBrownstoreCollections(),
    GiniCategorySnapshot.findOne({ merchantId }).lean(),
  ]);
  await revalidateMappings(merchantId, taxonomy.collections, snapshot);
  const mappings = await GiniCollectionMapping.find({ merchantId, platform: "gini" }).lean();
  const byCollection = new Map(mappings.map((row) => [row.brownCollectionId, row]));
  const index = taxonomyIndex(snapshot);
  const filtered = taxonomy.collections.filter((collection) => {
    if (categoryId && collection.categoryId !== categoryId) return false;
    if (subcategoryId && collection.subcategoryId !== subcategoryId) return false;
    const mapping = byCollection.get(collection.collectionId);
    const mappingStatus = mappingStatusFor(mapping);
    if (status && mappingStatus !== status) return false;
    if (!q) return true;
    return searchText([
      collection.categoryName,
      collection.subcategoryName,
      collection.collectionName,
      collection.categoryId,
      collection.subcategoryId,
      collection.collectionId,
    ]).includes(q);
  });
  const total = filtered.length;
  const slice = filtered.slice((page - 1) * limit, page * limit);
  return {
    collections: slice.map((collection) => {
      const mapping = byCollection.get(collection.collectionId) || null;
      const category = mapping ? index.get(String(mapping.giniCategoryId || "")) : null;
      const subcategory = category?.children.get(String(mapping?.giniSubcategoryId || "")) || null;
      return {
        ...collection,
        mappingStatus: mappingStatusFor(mapping),
        mapping: mappingPublic(mapping),
        giniCategoryName: category?.name || "",
        giniSubcategoryName: subcategory?.name || "",
      };
    }),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    summary: await getGiniCollectionMappingSummary(),
    taxonomy: {
      refreshedAt: snapshot?.refreshedAt || null,
      lastError: snapshot?.lastError || "",
      categoryCount: snapshot?.categoryCount || 0,
      subcategoryCount: snapshot?.subcategoryCount || 0,
      categories: snapshot?.categories || [],
    },
  };
}

export async function saveGiniCollectionMapping({
  collectionId,
  giniCategoryId,
  giniSubcategoryId,
  revision,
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
  const taxonomy = await loadBrownstoreCollections();
  const source = taxonomy.collections.find((row) => row.collectionId === brownCollectionId);
  if (!source) {
    throw new GiniClientError("BrownStore collection was not found.", { status: 404, code: "collection_not_found" });
  }
  if (!source.categoryId || !source.subcategoryId) {
    throw new GiniClientError("BrownStore collection hierarchy is incomplete.", {
      status: 409,
      code: "invalid_hierarchy",
    });
  }
  const snapshot = await GiniCategorySnapshot.findOne({ merchantId }).lean();
  if (!snapshot?.refreshedAt) {
    throw new GiniClientError("Refresh Gini categories before saving a mapping.", {
      status: 409,
      code: "taxonomy_missing",
    });
  }
  const index = taxonomyIndex(snapshot);
  const category = index.get(categoryId);
  if (!category) {
    throw new GiniClientError("Selected Gini category is not in the current merchant taxonomy.", {
      status: 400,
      code: "invalid_gini_category",
    });
  }
  if (!category.children.get(subcategoryId)) {
    throw new GiniClientError("Selected Gini subcategory does not belong to the selected Gini category.", {
      status: 400,
      code: "invalid_gini_subcategory",
    });
  }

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
    brownCategoryId: source.categoryId,
    brownSubcategoryId: source.subcategoryId,
    brownCollectionId,
    giniCategoryId: categoryId,
    giniSubcategoryId: subcategoryId,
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
  });
  if (!mapping || mapping.status === "cleared") {
    return { eligible: false, blocked: true, reason: "unmapped_collection" };
  }
  const taxonomy = await loadBrownstoreCollections();
  const snapshot = await GiniCategorySnapshot.findOne({ merchantId }).lean();
  await revalidateMappings(merchantId, taxonomy.collections, snapshot);
  const current = await GiniCollectionMapping.findById(mapping._id).lean();
  if (!current || current.status !== "active") {
    return {
      eligible: false,
      blocked: true,
      reason: "stale_collection_mapping",
      staleReasons: current?.staleReasons || [],
    };
  }
  return {
    eligible: true,
    blocked: false,
    reason: "mapped_collection",
    giniCategoryId: current.giniCategoryId,
    giniSubcategoryId: current.giniSubcategoryId,
  };
}
