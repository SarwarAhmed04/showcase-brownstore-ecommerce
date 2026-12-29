import { Router } from "express";
import { Product } from "../models/Product.js";
import { Category, categoryListSort } from "../models/Category.js";
import { CATEGORY_LAYOUTS, getSiteSettings } from "../models/SiteSettings.js";
import { requireAdmin } from "../middleware/auth.js";
import { isPrimaryAdmin, toAdminAccount, verifyApiKeyPin } from "../utils/adminUser.js";
import { isRegularAdminPlatformBlocked } from "../utils/platformAccess.js";
import { User } from "../models/User.js";
import bcrypt from "bcryptjs";
import { brownStoreSellingPriceExpr, matchesImportedDiscount } from "../utils/ibsherPrice.js";
import { toAdminProduct, toResolvedProduct } from "../utils/productView.js";
import {
  mergeOverridePatch,
  snapshotOverrides,
  overrideChanges,
  hasCustomOverrides,
  emptyOverrides,
} from "../utils/overrides.js";
import {
  removeLocalCategoryImage,
  removeLocalPartnerImage,
  saveCategoryImageFile,
  savePartnerImageFile,
  toAdminCategory,
} from "../utils/categoryView.js";
import { removeLocalBannerImage, saveBannerImageFile } from "../utils/bannerFiles.js";
import {
  Banner,
  applyCopy,
  applyDuration,
  copyFields,
  ensureBanners,
  isBannerAlign,
  isBannerSlot,
  pickLoc,
  sanitizeBannerLink,
  toAdminBanner,
} from "../models/Banner.js";
import { applyCatalogAbsence } from "../utils/catalogStaleGuard.js";
import { syncRemoteCategories } from "../utils/categoryCatalogSync.js";
import { defaultPauseFileExists, manualCatalogSyncAllowed } from "../utils/ibsherAutoSync.js";
import { createCatalogSyncJob } from "../utils/catalogSyncJob.js";
import {
  BROWNSTORE_PRODUCTS_PATH,
  catalogSyncMeta,
  fetchIbsherCategories,
  mapIbsherProduct,
  streamIbsherCatalog,
} from "../services/ibsher.js";
import { Commission, COMMISSION_SCOPES } from "../models/Commission.js";
import { Partner, PARTNER_SLUGS } from "../models/Partner.js";
import { PlatformProduct } from "../models/PlatformProduct.js";
import {
  ALL_TARGET_ID,
  ALL_TARGET_NAME,
  CommissionInputError,
  commissionTargets,
  filterCommissionOptions,
  findTarget,
  saveFilterCommission,
  sortCommissions,
  toAdminCommission,
} from "../utils/commission.js";
import {
  decryptApiKey,
  generateApiKey,
  isPartnerSlug,
  toAdminPartner,
} from "../utils/partnerAuth.js";
import { partnerPricePreview } from "../utils/partnerCatalog.js";
import {
  buildCommissionWorkbook,
  excelColumnList,
  savedExcelOrder,
} from "../utils/commissionExcel.js";
import { Activity } from "../models/Activity.js";
import {
  activityFilter,
  localizedName,
  logActivity,
  partnerDisplayName,
  toAdminActivity,
} from "../utils/activity.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { platformManagementRouter } from "./platformManagement.js";
import { miswagConnectionRouter } from "./miswagConnection.js";
import { giniConnectionRouter } from "./giniConnection.js";
import { giniCatalogAuditRouter } from "./giniCatalogAudit.js";
import { giniVendorMappingRouter } from "./giniVendorMapping.js";
import { giniCollectionMappingRouter } from "./giniCollectionMapping.js";
import { giniVariantMappingRouter } from "./giniVariantMapping.js";
import { giniCommissionRouter } from "./giniCommission.js";
import { giniSyncOneRouter } from "./giniSyncOne.js";
import { giniBulkBaselineAdoptionRouter } from "./giniBulkBaselineAdoption.js";
import { giniFullSyncPreviewRouter } from "./giniFullSyncPreview.js";
import { giniFullSyncRouter } from "./giniFullSync.js";
import { giniChangedSyncRouter } from "./giniChangedSync.js";
import { vendorControlsRouter } from "./vendorControls.js";
import {
  applyAvailability,
  combineFilters,
  eligibilityMongoFilter,
  evaluatePlatformEligibility,
  loadEligibilityContext,
  taxonomyValuesForProduct,
  platformDashboard,
  productEligibility,
} from "../utils/platformTaxonomy.js";
import { eligibilityBucket } from "../utils/platformEligibility.js";
import { reconcileOpenTaxonomyNotices, runTaxonomyCheck } from "../utils/taxonomyNotices.js";
import { PlatformTaxonomyNotice } from "../models/PlatformTaxonomyNotice.js";

export const adminRouter = Router();
adminRouter.use(requireAdmin);
adminRouter.use((req, res, next) => {
  if (isPrimaryAdmin(req.user) || !isRegularAdminPlatformBlocked(req.method, req.path)) return next();
  return res.status(403).json({ message: "Only the primary admin can use this platform section" });
});
adminRouter.use(platformManagementRouter);
adminRouter.use(miswagConnectionRouter);
adminRouter.use(giniConnectionRouter);
adminRouter.use(giniCatalogAuditRouter);
adminRouter.use(giniVendorMappingRouter);
adminRouter.use(giniCollectionMappingRouter);
adminRouter.use(giniVariantMappingRouter);
adminRouter.use(giniCommissionRouter);
adminRouter.use(giniSyncOneRouter);
adminRouter.use(giniBulkBaselineAdoptionRouter);
adminRouter.use(giniFullSyncPreviewRouter);
adminRouter.use(giniFullSyncRouter);
adminRouter.use(giniChangedSyncRouter);
adminRouter.use(vendorControlsRouter);

// Elryan WIP: mount only when the local module file exists.
const elryanConnectionPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "elryanConnection.js");
if (existsSync(elryanConnectionPath)) {
  const { elryanConnectionRouter } = await import(pathToFileURL(elryanConnectionPath).href);
  adminRouter.use(elryanConnectionRouter);
}

adminRouter.get("/stats", async (_req, res) => {
  try {
    const hidden = { "overrides.outOfStock": true };
    const [
      products,
      categories,
      featured,
      newArrivals,
      outOfStock,
      latest,
      recent,
    ] = await Promise.all([
      Product.countDocuments(),
      Category.countDocuments(),
      Product.countDocuments({ is_featured: true }),
      Product.countDocuments({ is_new_arrival: true }),
      Product.countDocuments(hidden),
      Product.findOne().sort({ lastSyncedAt: -1 }).select("lastSyncedAt"),
      Product.find().sort({ updatedAt: -1 }).limit(8),
    ]);
    res.json({
      products,
      categories,
      featured,
      newArrivals,
      outOfStock,
      visible: Math.max(0, products - outOfStock),
      lastSyncedAt: latest?.lastSyncedAt || null,
      recent: recent.map(toAdminProduct),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load stats" });
  }
});

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const sellingPriceExpr = brownStoreSellingPriceExpr();

function parseMoney(value) {
  if (value == null || String(value).trim() === "") return null;
  const raw = String(value).replace(/[^\d.]/g, "");
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function adminProductFilter(query) {
  const and = [];
  const q = String(query.q || "").trim();
  const brand = String(query.brand || "").trim();
  const category = String(query.category || "").trim();
  const availability = String(query.availability || "").trim();
  let minPrice = parseMoney(query.minPrice);
  let maxPrice = parseMoney(query.maxPrice);
  if (minPrice != null && maxPrice != null && minPrice > maxPrice) {
    const swap = minPrice;
    minPrice = maxPrice;
    maxPrice = swap;
  }

  if (q) {
    const rx = new RegExp(escapeRegex(q), "i");
    and.push({
      $or: [
        { "name.ku": rx },
        { "name.en": rx },
        { "name.ar": rx },
        { itemCode: rx },
        { "overrides.sku": rx },
        { "brand.name.ku": rx },
        { "brand.name.en": rx },
        { "brand.name.ar": rx },
        { keyword: rx },
      ],
    });
  }
  const matchId = (path, id) => {
    const value = String(id || "").trim();
    if (!value) return;
    and.push({
      $expr: { $eq: [{ $toString: { $ifNull: [`$${path}`, ""] } }, value] },
    });
  };
  matchId("brand._id", brand);
  matchId("category._id", category);
  matchId("subCategory._id", query.subCategory);
  matchId("collectionName._id", query.collection);
  matchId("createdBy._id", query.vendor);
  if (availability === "out") and.push({ "overrides.outOfStock": true });
  if (availability === "in") and.push({ "overrides.outOfStock": { $ne: true } });

  const priceConds = [];
  if (minPrice != null) priceConds.push({ $gte: [sellingPriceExpr, minPrice] });
  if (maxPrice != null) priceConds.push({ $lte: [sellingPriceExpr, maxPrice] });
  if (priceConds.length === 1) and.push({ $expr: priceConds[0] });
  else if (priceConds.length > 1) and.push({ $expr: { $and: priceConds } });

  return and.length ? { $and: and } : {};
}

function facetName(name) {
  if (typeof name === "string") {
    const value = name.trim();
    return { en: value, ku: value, ar: value };
  }
  if (name && typeof name === "object") {
    const fallback = String(name.en || name.ku || name.ar || "").trim();
    return {
      en: String(name.en || fallback),
      ku: String(name.ku || fallback),
      ar: String(name.ar || fallback),
    };
  }
  return { en: "", ku: "", ar: "" };
}

function mapFacetRows(rows) {
  return (rows || [])
    .map((row) => ({
      id: String(row?._id || "").trim(),
      name: facetName(row?.name),
    }))
    .filter((row) => row.id)
    .sort((a, b) =>
      (a.name.en || a.id).localeCompare(b.name.en || b.id, "en", { sensitivity: "base" })
    );
}

function facetIdMatch(path, id) {
  const value = String(id || "").trim();
  if (!value) return null;
  return {
    $expr: { $eq: [{ $toString: { $ifNull: [`$${path}`, ""] } }, value] },
  };
}

function facetMatches(query, pairs) {
  const stages = [];
  for (const [key, path] of pairs) {
    const match = facetIdMatch(path, query?.[key]);
    if (match) stages.push({ $match: match });
  }
  return stages;
}

function facetBranch(matches, idPath, namePath) {
  return [
    ...matches,
    { $match: { [idPath]: { $exists: true, $nin: [null, ""] } } },
    {
      $group: {
        _id: { $toString: { $ifNull: [`$${idPath}`, ""] } },
        name: { $first: `$${namePath}` },
      },
    },
  ];
}

async function platformCatalogFacets(query = {}) {
  const [row] = await Product.aggregate([
    {
      $project: {
        "createdBy._id": 1,
        "createdBy.name": 1,
        "brand._id": 1,
        "brand.name": 1,
        "category._id": 1,
        "category.name": 1,
        "subCategory._id": 1,
        "subCategory.name": 1,
        "collectionName._id": 1,
        "collectionName.name": 1,
      },
    },
    {
      $facet: {
        vendors: facetBranch([], "createdBy._id", "createdBy.name"),
        brands: facetBranch(
          facetMatches(query, [["vendor", "createdBy._id"]]),
          "brand._id",
          "brand.name"
        ),
        categories: facetBranch(
          facetMatches(query, [
            ["vendor", "createdBy._id"],
            ["brand", "brand._id"],
          ]),
          "category._id",
          "category.name"
        ),
        subcategories: facetBranch(
          facetMatches(query, [
            ["vendor", "createdBy._id"],
            ["brand", "brand._id"],
            ["category", "category._id"],
          ]),
          "subCategory._id",
          "subCategory.name"
        ),
        collections: facetBranch(
          facetMatches(query, [
            ["vendor", "createdBy._id"],
            ["brand", "brand._id"],
            ["category", "category._id"],
            ["subCategory", "subCategory._id"],
          ]),
          "collectionName._id",
          "collectionName.name"
        ),
      },
    },
  ]);
  return {
    vendors: mapFacetRows(row?.vendors),
    brands: mapFacetRows(row?.brands),
    categories: mapFacetRows(row?.categories),
    subcategories: mapFacetRows(row?.subcategories),
    collections: mapFacetRows(row?.collections),
  };
}

async function productFacets() {
  const catalog = await platformCatalogFacets({});
  return { brands: catalog.brands, categories: catalog.categories };
}

const PLATFORM_PRODUCT_PAGE_DEFAULT = 50;
const PLATFORM_PRODUCT_PAGE_MAX = 100;

function platformProductLimit(value) {
  const requested = Math.floor(Number(value));
  if (!Number.isFinite(requested) || requested < 1) return PLATFORM_PRODUCT_PAGE_DEFAULT;
  return Math.min(PLATFORM_PRODUCT_PAGE_MAX, requested);
}

function includePlatformFacets(query) {
  const flag = String(query?.facets ?? "1").trim().toLowerCase();
  return flag !== "0" && flag !== "false" && flag !== "no";
}

function productPageMeta(page, limit, total) {
  const pages = Math.max(1, Math.ceil(total / limit) || 1);
  const from = total === 0 ? 0 : (page - 1) * limit + 1;
  const to = total === 0 ? 0 : Math.min(total, page * limit);
  const past = from > total;
  return {
    page,
    limit,
    total,
    pages,
    hasNext: !past && page < pages,
    hasPrev: page > 1 && total > 0,
    from: past ? 0 : from,
    to: past ? 0 : to,
  };
}

adminRouter.get("/products", async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const filter = adminProductFilter(req.query);

    const [items, total, facets] = await Promise.all([
      Product.find(filter)
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Product.countDocuments(filter),
      productFacets(),
    ]);

    res.json({
      products: items.map(toAdminProduct),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit) || 1,
      },
      facets,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load admin products" });
  }
});

adminRouter.get("/activity", async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const group = String(req.query.group || "").trim();
    const filter = activityFilter(group);
    const [items, total] = await Promise.all([
      Activity.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Activity.countDocuments(filter),
    ]);
    res.json({
      activities: items.map(toAdminActivity),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load activity" });
  }
});

adminRouter.get("/products/:id", async (req, res) => {
  try {
    const product =
      (await Product.findById(req.params.id).catch(() => null)) ||
      (await Product.findOne({ ibsherId: req.params.id }));
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }
    res.json({ product: toAdminProduct(product) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load product" });
  }
});

adminRouter.patch("/products/:id", async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ message: "Product not found" });
    }

    const prev = product.overrides && typeof product.overrides === "object" ? product.overrides : {};
    const next = mergeOverridePatch(prev, req.body);
    const before = toResolvedProduct(product);
    product.overrides = next;
    product.markModified("overrides");
    const after = toResolvedProduct(product);
    const changes = overrideChanges(before, after);

    await product.save();
    if (changes.length) {
      await logActivity(req, "product.update", {
        productId: product._id.toString(),
        name: localizedName(product.name),
        sku: after.sku || product.itemCode || "",
        changes,
      });
    }
    res.json({ product: toAdminProduct(product) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ message: err.message || "Failed to update product" });
  }
});

adminRouter.put("/categories/order", async (req, res) => {
  try {
    const requested = Array.isArray(req.body.ids) ? req.body.ids.map((id) => String(id)) : [];
    const categories = await adminCategoryQuery();
    const known = new Set(categories.map((category) => category.ibsherId));
    const ordered = requested.filter((id) => known.has(id));
    for (const category of categories) {
      if (!ordered.includes(category.ibsherId)) ordered.push(category.ibsherId);
    }
    await Promise.all(
      ordered.map((id, index) =>
        Category.updateOne({ ibsherId: id }, { $set: { displayOrder: index + 1 } })
      )
    );
    await logActivity(req, "category.reorder", { count: ordered.length });
    const saved = await adminCategoryQuery();
    res.json({ categories: saved.map(toAdminCategory) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to save category order" });
  }
});

adminRouter.post("/categories/sync", async (req, res) => {
  const decision = manualCatalogSyncAllowed({
    pauseFileExists: defaultPauseFileExists,
    body: req.body,
  });
  if (!decision.allowed) {
    console.warn("IBSHER catalog sync is paused. Category refresh was refused.");
    await logActivity(req, "catalog.sync_refused", {
      paused: true,
      authorized: false,
      route: "categories",
    });
    res.status(409).json({
      message: "IBSHER catalog sync is paused. Category refresh was not run.",
      paused: true,
    });
    return;
  }
  try {
    const result = await syncCategoriesFromIbsher();
    await logActivity(req, "category.sync", {
      categories: result.categories,
      removed: result.removed,
      quarantined: result.quarantined,
      referenced: result.referenced,
      pausedAuthorization: decision.authorized,
      actorId: String(req.user?._id || ""),
    });
    const [categories, settings] = await Promise.all([
      adminCategoryQuery(),
      getSiteSettings(),
    ]);
    res.json({
      message: "Sync complete",
      synced: result.categories,
      removed: result.removed,
      quarantined: result.quarantined,
      awaitingApproval: result.awaitingApproval,
      referenced: result.referenced,
      absenceMode: result.absenceMode,
      layout: settings.categoryLayout || "mosaic",
      categoryLimit: Number(settings.categoryLimit) || 0,
      categories: categories.map(toAdminCategory),
    });
  } catch (err) {
    console.error(err);
    res.status(502).json({ message: err.message || "Sync failed" });
  }
});

adminRouter.get("/categories", async (_req, res) => {
  try {
    const [categories, settings] = await Promise.all([
      adminCategoryQuery(),
      getSiteSettings(),
    ]);
    res.json({
      layout: settings.categoryLayout || "mosaic",
      categoryLimit: Number(settings.categoryLimit) || 0,
      layouts: CATEGORY_LAYOUTS,
      categories: categories.map(toAdminCategory),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load categories" });
  }
});

adminRouter.patch("/settings", async (req, res) => {
  try {
    const settings = await getSiteSettings();
    if ("categoryLayout" in req.body) {
      const layout = String(req.body.categoryLayout || "");
      if (!CATEGORY_LAYOUTS.includes(layout)) {
        return res.status(400).json({ message: "Invalid layout" });
      }
      settings.categoryLayout = layout;
    }
    if ("categoryLimit" in req.body) {
      const n = Number(req.body.categoryLimit);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(400).json({ message: "Invalid limit" });
      }
      settings.categoryLimit = Math.floor(n);
    }
    await settings.save();
    await logActivity(req, "settings.update", {
      categoryLayout: settings.categoryLayout,
      categoryLimit: settings.categoryLimit || 0,
    });
    res.json({
      layout: settings.categoryLayout,
      categoryLimit: settings.categoryLimit || 0,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to save settings" });
  }
});

adminRouter.patch("/categories/:id", async (req, res) => {
  try {
    const category = await Category.findOne({ ibsherId: req.params.id });
    if (!category) {
      return res.status(404).json({ message: "Category not found" });
    }
    const next = {
      ...(category.overrides?.toObject?.() || category.overrides || {}),
      name: {
        ku: category.overrides?.name?.ku || "",
        en: category.overrides?.name?.en || "",
        ar: category.overrides?.name?.ar || "",
      },
      image: category.overrides?.image || "",
    };
    if (req.body.name && typeof req.body.name === "object") {
      next.name = {
        ku: String(req.body.name.ku ?? next.name.ku ?? "").trim(),
        en: String(req.body.name.en ?? next.name.en ?? "").trim(),
        ar: String(req.body.name.ar ?? next.name.ar ?? "").trim(),
      };
    }
    if (req.body.clearImage) {
      removeLocalCategoryImage(next.image);
      next.image = "";
    }
    category.overrides = next;
    await category.save();
    await logActivity(req, "category.update", {
      categoryId: category.ibsherId,
      name: localizedName(
        next.name?.ku || next.name?.en || next.name?.ar ? next.name : category.name
      ),
      clearedImage: Boolean(req.body.clearImage),
    });
    res.json({ category: toAdminCategory(category) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update category" });
  }
});

adminRouter.post("/categories/:id/image", async (req, res) => {
  try {
    const category = await Category.findOne({ ibsherId: req.params.id });
    if (!category) {
      return res.status(404).json({ message: "Category not found" });
    }
    const stored = saveCategoryImageFile(category.ibsherId, req.body.image);
    const next = {
      ...(category.overrides?.toObject?.() || category.overrides || {}),
      name: {
        ku: category.overrides?.name?.ku || "",
        en: category.overrides?.name?.en || "",
        ar: category.overrides?.name?.ar || "",
      },
      image: stored,
    };
    removeLocalCategoryImage(category.overrides?.image);
    category.overrides = next;
    await category.save();
    await logActivity(req, "category.image", {
      categoryId: category.ibsherId,
      name: localizedName(category.name),
    });
    res.json({ category: toAdminCategory(category) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ message: err.message || "Failed to upload image" });
  }
});

adminRouter.get("/banners", async (_req, res) => {
  try {
    const docs = await ensureBanners();
    res.json({ banners: docs.map(toAdminBanner) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load banners" });
  }
});

adminRouter.post("/banners/:slot/image", async (req, res) => {
  try {
    const slot = isBannerSlot(req.params.slot);
    if (!slot) return res.status(400).json({ message: "Slot must be 1 to 5" });
    const docs = await ensureBanners();
    const banner = docs.find((doc) => doc.slot === slot);
    const stored = saveBannerImageFile(slot, req.body.image);
    removeLocalBannerImage(banner.image);
    banner.image = stored;
    await banner.save();
    await logActivity(req, "banner.image", { slot });
    res.json({ banner: toAdminBanner(banner), banners: (await Banner.find().sort({ slot: 1 })).map(toAdminBanner) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ message: err.message || "Failed to upload banner" });
  }
});

adminRouter.delete("/banners/:slot/image", async (req, res) => {
  try {
    const slot = isBannerSlot(req.params.slot);
    if (!slot) return res.status(400).json({ message: "Slot must be 1 to 5" });
    const docs = await ensureBanners();
    const banner = docs.find((doc) => doc.slot === slot);
    removeLocalBannerImage(banner.image);
    banner.image = "";
    await banner.save();
    await logActivity(req, "banner.image", { slot, cleared: true });
    res.json({ banner: toAdminBanner(banner), banners: (await Banner.find().sort({ slot: 1 })).map(toAdminBanner) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to remove banner" });
  }
});

adminRouter.patch("/banners/:slot", async (req, res) => {
  try {
    const from = isBannerSlot(req.params.slot);
    if (!from) return res.status(400).json({ message: "Slot must be 1 to 5" });
    const docs = await ensureBanners();
    const source = docs.find((doc) => doc.slot === from);
    if (req.body.title) source.title = pickLoc(req.body.title, source.title);
    if (req.body.subtitle) source.subtitle = pickLoc(req.body.subtitle, source.subtitle);
    if (isBannerAlign(req.body.textAlign)) source.textAlign = req.body.textAlign;
    if ("link" in req.body) {
      const rawLink = String(req.body.link || "").trim();
      const link = sanitizeBannerLink(rawLink);
      if (rawLink && !link) return res.status(400).json({ message: "Invalid link" });
      source.link = link;
    }
    if ("duration" in req.body) applyDuration(source, req.body.duration);

    const to = isBannerSlot(req.body.slot);
    if (to && to !== from) {
      const target = docs.find((doc) => doc.slot === to);
      const sourceCopy = copyFields(source);
      applyCopy(source, copyFields(target));
      applyCopy(target, sourceCopy);
      await target.save();
    }

    await source.save();
    await logActivity(req, "banner.image", {
      slot: to && to !== from ? to : from,
      from: to && to !== from ? from : undefined,
    });
    res.json({ banners: (await Banner.find().sort({ slot: 1 })).map(toAdminBanner) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update banner" });
  }
});

const catalogJob = createCatalogSyncJob();

function catalogValue(value) {
  if (value == null) return null;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (typeof value === "object" && typeof value.toHexString === "function") return { $id: value.toHexString() };
  if (Array.isArray(value)) return value.map(catalogValue);
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = catalogValue(value[key]);
    return out;
  }
  return value;
}

function sameCatalogValue(left, right) {
  return JSON.stringify(catalogValue(left)) === JSON.stringify(catalogValue(right));
}

export function productSyncTouchesContent(prior, $set) {
  if (!prior) return true;
  for (const [key, value] of Object.entries($set)) {
    if (key === "lastSyncedAt") continue;
    const current = key.startsWith("overrides.")
      ? prior.overrides?.[key.slice("overrides.".length)]
      : prior[key];
    if (!sameCatalogValue(current, value)) return true;
  }
  return false;
}

export async function upsertProducts(items, syncedAt) {
  const mappedItems = [];
  for (const item of items) {
    const mapped = mapIbsherProduct(item);
    if (!mapped.ibsherId) continue;
    mapped.lastSyncedAt = syncedAt;
    delete mapped.overrides;
    mappedItems.push(mapped);
  }

  const existing = await Product.find({
    ibsherId: { $in: mappedItems.map((item) => item.ibsherId) },
  }).lean();
  const previous = new Map(existing.map((doc) => [doc.ibsherId, doc]));

  let updated = 0;
  let refreshed = 0;
  const ops = mappedItems.map((mapped) => {
    const prior = previous.get(mapped.ibsherId);
    const $set = { ...mapped };
    const manualDiscount = prior?.overrides?.discountPrice;
    const clearImportedDiscount = matchesImportedDiscount(manualDiscount, [
      mapped.ibsherDiscountPrice,
      prior?.discountPrice,
      prior?.ibsherDiscountPrice,
    ]);
    if (clearImportedDiscount) $set["overrides.discountPrice"] = null;
    const contentChanged = productSyncTouchesContent(prior, $set);
    if (prior && !contentChanged) {
      refreshed += 1;
      return {
        updateOne: {
          filter: { ibsherId: mapped.ibsherId },
          update: { $set: { lastSyncedAt: mapped.lastSyncedAt } },
          upsert: false,
          timestamps: false,
        },
      };
    }
    if (prior) updated += 1;
    const update = { $set };
    if (!clearImportedDiscount) {
      update.$setOnInsert = { overrides: emptyOverrides() };
    }
    return {
      updateOne: {
        filter: { ibsherId: mapped.ibsherId },
        update,
        upsert: true,
      },
    };
  });

  let inserted = 0;
  for (let i = 0; i < ops.length; i += 200) {
    const write = await Product.bulkWrite(ops.slice(i, i + 200), { ordered: false });
    inserted += write.upsertedCount || 0;
  }

  return { inserted, updated, refreshed };
}

function ibsherProductId(item) {
  return String(item?._id || item?.id || "").trim();
}

function syncDiagnostics(summary) {
  return {
    endpoint: summary.endpoint || BROWNSTORE_PRODUCTS_PATH,
    source: "brownstore",
    limited: false,
    statusFilter: null,
    remoteTotal: Number(summary.remoteTotal) || 0,
    received: Number(summary.received) || 0,
    uniqueProducts: Number(summary.uniqueProducts) || 0,
    totalPages: Number(summary.totalPages) || 0,
    localTotalAfterSync: Number(summary.localTotalAfterSync) || 0,
  };
}

function abortSync(message, summary) {
  const err = new Error(message);
  err.diagnostics = syncDiagnostics(summary);
  return err;
}

function logCatalogSync(summary, aborted = "") {
  const diagnostics = syncDiagnostics(summary);
  console.log(`BrownStore IBSHER sync endpoint: ${diagnostics.endpoint}`);
  console.log(`Remote total: ${diagnostics.remoteTotal}`);
  console.log(`Pages fetched: ${Number(summary.pagesCompleted) || 0}`);
  console.log(`Products received: ${diagnostics.received}`);
  console.log(`Unique products: ${diagnostics.uniqueProducts}`);
  console.log(`Local total after sync: ${diagnostics.localTotalAfterSync}`);
  console.log(`Inserted: ${summary.inserted}`);
  console.log(`Updated: ${summary.updated}`);
  console.log(`Refreshed without content change: ${Number(summary.refreshed) || 0}`);
  console.log(`Quarantined without deletion: ${Number(summary.quarantined) || 0}`);
  console.log(`Awaiting deletion approval: ${Number(summary.awaitingApproval) || 0}`);
  console.log(`Catalog absence mode: ${summary.absenceMode || "none"}`);
  console.log(`Removed: ${summary.removed}`);
  console.log(`Categories quarantined without deletion: ${Number(summary.categoriesQuarantined) || 0}`);
  console.log(`Categories awaiting deletion approval: ${Number(summary.categoriesAwaitingApproval) || 0}`);
  console.log(`Categories kept because products reference them: ${Number(summary.categoriesReferenced) || 0}`);
  if (aborted) console.error(`Catalog sync aborted: ${aborted}`);
}

async function runCatalogSync() {
  const syncedAt = new Date();
  const seen = new Set();
  const pagesFetched = new Set();
  let inserted = 0;
  let updated = 0;
  let refreshed = 0;
  let receivedRows = 0;
  let pageMeta = { totalPages: 0, remoteTotal: 0 };

  let result;
  try {
    result = await streamIbsherCatalog(async (items, meta) => {
      if (meta?.page) pagesFetched.add(meta.page);
      if (meta) pageMeta = meta;
      receivedRows += Array.isArray(items) ? items.length : 0;
      const fresh = [];
      for (const item of items) {
        const id = ibsherProductId(item);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        fresh.push(item);
      }
      if (fresh.length) {
        const write = await upsertProducts(fresh, syncedAt);
        inserted += write.inserted;
        updated += write.updated;
        refreshed += write.refreshed;
      }
      catalogJob.noteProgress({
        pagesCompleted: pagesFetched.size,
        totalPages: Number(pageMeta.totalPages) || 0,
        uniqueProducts: seen.size,
        remoteTotal: Number(pageMeta.remoteTotal) || 0,
      });
    });
  } catch (err) {
    const reason = String(err.message || "Catalog sync failed");
    const aborted = reason.includes("Stale products were kept")
      ? reason
      : `${reason} Stale products were kept.`;
    const summary = {
      endpoint: BROWNSTORE_PRODUCTS_PATH,
      remoteTotal: Number(pageMeta.remoteTotal) || 0,
      totalPages: Number(pageMeta.totalPages) || 0,
      pagesCompleted: pagesFetched.size,
      received: receivedRows,
      uniqueProducts: seen.size,
      inserted,
      updated,
      refreshed,
      removed: 0,
      localTotalAfterSync: await Product.countDocuments(),
    };
    logCatalogSync(summary, aborted);
    throw abortSync(aborted, summary);
  }

  const uniqueProducts = seen.size;
  const remoteTotal = Number(result.remoteTotal) || 0;
  const report = {
    source: result.source,
    limited: false,
    statusFilter: null,
    endpoint: result.endpoint || BROWNSTORE_PRODUCTS_PATH,
    remoteTotal,
    received: Number(result.received) || 0,
    uniqueProducts,
    products: uniqueProducts,
    totalPages: Number(result.totalPages) || 0,
    pagesCompleted: Number(result.pagesCompleted) || 0,
    inserted,
    updated,
    refreshed,
  };

  const incomplete =
    !report.totalPages || report.pagesCompleted !== report.totalPages
      ? `Incomplete catalog sync: fetched ${report.pagesCompleted} of ${report.totalPages} pages. Stale products were kept.`
      : remoteTotal !== uniqueProducts
        ? `Incomplete catalog sync (${uniqueProducts} unique of ${remoteTotal} remote). Stale products were kept.`
        : !uniqueProducts
          ? "Incomplete catalog sync: no products received. Stale products were kept."
          : "";

  if (incomplete) {
    report.removed = 0;
    report.localTotalAfterSync = await Product.countDocuments();
    report.categories = 0;
    logCatalogSync(report, incomplete);
    throw abortSync(incomplete, report);
  }

  const categoryResult = await upsertRemoteCategories(result.categories);
  const absence = await applyCatalogAbsence({
    seenIds: [...seen],
    remoteTotal,
    syncedAt,
  });
  const summary = {
    ...report,
    categories: categoryResult.categories,
    categoriesQuarantined: categoryResult.quarantined,
    categoriesAwaitingApproval: categoryResult.awaitingApproval,
    categoriesReferenced: categoryResult.referenced,
    categoryAbsenceMode: categoryResult.absenceMode,
    removed: absence.removed,
    quarantined: absence.quarantined,
    awaitingApproval: absence.awaitingApproval,
    absenceMode: absence.mode,
    localTotalAfterSync: await Product.countDocuments(),
  };
  logCatalogSync(summary);
  await runTaxonomyCheck();
  return summary;
}

let categoryWrite = Promise.resolve();

function withCategoryWrite(task) {
  const run = categoryWrite.then(task, task);
  categoryWrite = run.then(
    () => {},
    () => {}
  );
  return run;
}

function adminCategoryQuery() {
  return Category.find({ isActive: { $ne: false } }).sort(categoryListSort);
}

async function upsertRemoteCategories(categories) {
  return withCategoryWrite(() => syncRemoteCategories(categories));
}

export function syncCategoriesFromIbsher() {
  return upsertRemoteCategoriesFetch();
}

async function upsertRemoteCategoriesFetch() {
  const categories = await fetchIbsherCategories();
  return upsertRemoteCategories(categories);
}

export function syncFromIbsher() {
  return catalogJob.start(() => runCatalogSync()).promise;
}

function catalogJobResponse() {
  const snap = catalogJob.snapshot();
  const result = snap.result && typeof snap.result === "object" ? snap.result : {};
  return {
    ...catalogSyncMeta(),
    ...result,
    status: snap.status,
    running: snap.status === "running",
    startedAt: snap.startedAt,
    finishedAt: snap.finishedAt,
    progress: snap.progress,
    message:
      snap.status === "failed"
        ? snap.error || "Sync failed"
        : snap.status === "complete"
          ? "Sync complete"
          : snap.status === "running"
            ? "Sync started"
            : "",
  };
}

adminRouter.get("/sync/status", (_req, res) => {
  res.json(catalogJobResponse());
});

adminRouter.post("/sync", async (req, res) => {
  const decision = manualCatalogSyncAllowed({
    pauseFileExists: defaultPauseFileExists,
    body: req.body,
  });
  if (!decision.allowed) {
    console.warn("IBSHER catalog sync is paused. Refresh Products was refused.");
    await logActivity(req, "catalog.sync_refused", {
      paused: true,
      authorized: false,
      route: "catalog",
    });
    res.status(409).json({
      message: "IBSHER catalog sync is paused. Refresh Products was not run.",
      paused: true,
    });
    return;
  }
  const alreadyRunning = catalogJob.isRunning();
  const pending = syncFromIbsher();
  if (!alreadyRunning) {
    pending
      .then((result) =>
        logActivity(req, "catalog.sync", {
          products: result.uniqueProducts,
          categories: result.categories,
          source: result.source,
          remoteTotal: result.remoteTotal,
          limited: result.limited,
          pausedAuthorization: decision.authorized,
          actorId: String(req.user?._id || ""),
        })
      )
      .catch((err) => {
        console.error("Catalog sync failed:", err.message);
      });
  }
  res.status(202).json({
    ...catalogJobResponse(),
    message: alreadyRunning ? "Sync already running" : "Sync started",
  });
});

function parsePercentage(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < -99 || n > 500) return null;
  return Math.round(n * 100) / 100;
}

async function loadPartnerOr404(slug, res) {
  const value = String(slug || "").toLowerCase();
  if (!isPartnerSlug(value)) {
    res.status(400).json({ message: "Unknown partner" });
    return null;
  }
  const partner = await Partner.findOne({ slug: value });
  if (!partner) {
    res.status(404).json({ message: "Partner not found" });
    return null;
  }
  return partner;
}

function wantsCustomizedOnly(query) {
  return ["1", "true", "yes"].includes(String(query?.customized || "").trim().toLowerCase());
}

function customizedProductMatches(product, overrides, q) {
  const name = product.name || {};
  const overName = overrides.name || {};
  const hay = [
    name.ku,
    name.en,
    name.ar,
    product.itemCode,
    product.overrides?.sku,
    overrides.sku,
    overName.ku,
    overName.en,
    overName.ar,
  ];
  return hay.some((value) => String(value || "").toLowerCase().includes(q));
}

async function partnerCounts() {
  try {
    await reconcileOpenTaxonomyNotices();
  } catch (err) {
    console.error("Taxonomy notice resolve failed:", err?.message || err);
  }
  const [ruleCounts, customRows, noticeRows] = await Promise.all([
    Commission.aggregate([{ $group: { _id: "$partner", rules: { $sum: 1 } } }]),
    PlatformProduct.find({}, { partner: 1, overrides: 1 }).lean(),
    PlatformTaxonomyNotice.aggregate([
      { $match: { status: "open" } },
      { $group: { _id: "$partner", count: { $sum: 1 } } },
    ]),
  ]);
  const customized = {};
  for (const row of customRows) {
    if (!hasCustomOverrides(row.overrides)) continue;
    customized[row.partner] = (customized[row.partner] || 0) + 1;
  }
  return {
    rules: Object.fromEntries(ruleCounts.map((row) => [row._id, row.rules])),
    customized,
    taxonomyNotices: Object.fromEntries(noticeRows.map((row) => [row._id, row.count])),
  };
}

function withPartnerCounts(doc, req, counts) {
  return toAdminPartner(doc, req, {
    rulesCount: counts.rules[doc.slug] || 0,
    customizedCount: counts.customized[doc.slug] || 0,
    taxonomyNotices: counts.taxonomyNotices?.[doc.slug] || 0,
  });
}

adminRouter.get("/partners", async (req, res) => {
  try {
    const [partners, counts] = await Promise.all([
      Partner.find().sort({ name: 1 }),
      partnerCounts(),
    ]);
    res.json({
      partners: partners.map((doc) => withPartnerCounts(doc, req, counts)),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load partners" });
  }
});

function orderedPlatforms(partners) {
  const bySlug = new Map(partners.map((doc) => [doc.slug, doc]));
  const fixed = PARTNER_SLUGS.map((slug) => bySlug.get(slug)).filter(Boolean);
  const unknown = partners.filter((doc) => !PARTNER_SLUGS.includes(doc.slug));
  return { fixed, unknown };
}

adminRouter.get("/platforms", async (req, res) => {
  try {
    const [partners, counts] = await Promise.all([
      Partner.find().sort({ name: 1 }),
      partnerCounts(),
    ]);
    const { fixed, unknown } = orderedPlatforms(partners);
    res.json({
      platforms: fixed.map((doc) => withPartnerCounts(doc, req, counts)),
      unknownPlatforms: unknown.map((doc) => withPartnerCounts(doc, req, counts)),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load platforms" });
  }
});

adminRouter.post("/platforms", (_req, res) => {
  res.status(403).json({
    message: "Platforms are defined in code and cannot be created from admin.",
  });
});

adminRouter.patch("/platforms/:slug", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    if ("name" in req.body) {
      const name = String(req.body.name || "").trim();
      if (!name) return res.status(400).json({ message: "Name is required" });
      partner.name = name;
    }
    if ("isActive" in req.body) partner.isActive = Boolean(req.body.isActive);
    if (req.body.clearImage) {
      removeLocalPartnerImage(partner.image);
      partner.image = "";
    }
    if (req.body.image) {
      const stored = savePartnerImageFile(partner.slug, req.body.image);
      removeLocalPartnerImage(partner.image);
      partner.image = stored;
    }
    await partner.save();
    await logActivity(req, "platform.update", {
      partner: partner.slug,
      partnerName: partner.name,
    });
    res.json({ platform: toAdminPartner(partner, req) });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ message: err.message || "Failed to update platform" });
  }
});

adminRouter.delete("/platforms/:slug", (_req, res) => {
  res.status(403).json({
    message: "Platforms cannot be deleted from admin.",
  });
});

adminRouter.get("/platforms/:slug", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    const [items, targets, counts] = await Promise.all([
      Commission.find({ partner: partner.slug }),
      commissionTargets(),
      partnerCounts(),
    ]);
    const dto = withPartnerCounts(partner, req, counts);
    res.json({
      platform: dto,
      partner: dto,
      commissions: sortCommissions(items.map(toAdminCommission)),
      targets,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load platform" });
  }
});

function toPlatformProductDto(product, extra, rules) {
  const preview = partnerPricePreview(product, rules, extra);
  return {
    ...toAdminProduct(product, extra),
    platformOverrides: snapshotOverrides(extra),
    customized: hasCustomOverrides(extra),
    commissionRate: preview.rate,
    storePrice: preview.storePrice,
    rawPrice: preview.rawPrice,
    platformPrice: preview.price,
    customPrice: preview.customPrice,
    commission: preview.commission,
  };
}

adminRouter.put("/platforms/:slug/excel-columns", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    partner.excelColumns = savedExcelOrder(req.body?.columns);
    partner.excelColumnsSet = true;
    await partner.save();
    res.json({ columns: excelColumnList(partner.excelColumns, true) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to save Excel columns" });
  }
});

adminRouter.get("/platforms/:slug/excel", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    const lang = ["ku", "en", "ar"].includes(String(req.query.lang)) ? String(req.query.lang) : "en";
    if (String(req.query.meta || "") === "1") {
      const summary = await platformDashboard(partner);
      return res.json({
        total: summary.exportReady,
        columns: excelColumnList(partner.excelColumns, partner.excelColumnsSet),
        summary,
      });
    }
    const rules = await Commission.find({ partner: partner.slug, isActive: { $ne: false } });
    const { workbook } = await buildCommissionWorkbook(partner, rules, lang);
    const filename = `${partner.slug}-commission.xlsx`;
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ message: "Failed to build Excel" });
  }
});

function decoratePlatformProduct(product, overrides, rules, context) {
  return {
    ...toPlatformProductDto(product, overrides, rules),
    platformActive: !context.inactive.product.has(String(product._id)),
    eligibility: evaluatePlatformEligibility(product, context),
    taxonomy: taxonomyValuesForProduct(product, context),
  };
}

function matchesEligibilityList(product, context, mode) {
  const normalized = String(mode || "all").trim().toLowerCase();
  if (!normalized || normalized === "all") return true;
  const result = evaluatePlatformEligibility(product, context);
  if (normalized === "ready") return result.eligible;
  if (normalized === "blocked") return !result.eligible;
  if (normalized === "unmapped" || normalized === "missing_setup") {
    return eligibilityBucket(result) === "missing_setup";
  }
  if (normalized === "inactive" || normalized === "excluded") {
    return eligibilityBucket(result) === "inactive";
  }
  return true;
}

adminRouter.get("/platforms/:slug/products", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = platformProductLimit(req.query.limit);
    const context = await loadEligibilityContext(partner.slug);
    const filter = combineFilters(
      adminProductFilter(req.query),
      eligibilityMongoFilter(context, req.query.eligibility)
    );
    const withFacets = includePlatformFacets(req.query);
    const [facets, rules] = await Promise.all([
      withFacets ? platformCatalogFacets(req.query) : null,
      Commission.find({ partner: partner.slug, isActive: { $ne: false } }),
    ]);

    if (wantsCustomizedOnly(req.query)) {
      const q = String(req.query.q || "").trim().toLowerCase();
      const customRows = await PlatformProduct.find({ partner: partner.slug }).sort({
        updatedAt: -1,
      });
      const edited = customRows.filter((row) => hasCustomOverrides(row.overrides));
      if (!edited.length) {
        return res.json({
          platform: toAdminPartner(partner, req),
          products: [],
          pagination: productPageMeta(page, limit, 0),
          facets,
        });
      }
      const matched = await Product.find({
        _id: { $in: edited.map((row) => row.product) },
      });
      const matchedMap = new Map(matched.map((item) => [String(item._id), item]));
      const ordered = edited
        .map((row) => {
          const item = matchedMap.get(String(row.product));
          if (!item) return null;
          if (q && !customizedProductMatches(item, row.overrides || {}, q)) return null;
          if (!matchesEligibilityList(item, context, req.query.eligibility)) return null;
          return { item, overrides: row.overrides || {} };
        })
        .filter(Boolean);
      const total = ordered.length;
      const pageItems = ordered.slice((page - 1) * limit, page * limit);
      return res.json({
        platform: toAdminPartner(partner, req),
        products: pageItems.map(({ item, overrides }) =>
          decoratePlatformProduct(item, overrides, rules, context)
        ),
        pagination: productPageMeta(page, limit, total),
        facets,
      });
    }

    const [items, total] = await Promise.all([
      Product.find(filter)
        .sort({ updatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Product.countDocuments(filter),
    ]);
    const rows = await PlatformProduct.find({
      partner: partner.slug,
      product: { $in: items.map((item) => item._id) },
    });
    const map = new Map(rows.map((row) => [String(row.product), row.overrides || {}]));
    res.json({
      platform: toAdminPartner(partner, req),
      products: items.map((item) =>
        decoratePlatformProduct(item, map.get(String(item._id)) || {}, rules, context)
      ),
      pagination: productPageMeta(page, limit, total),
      facets,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load platform products" });
  }
});

adminRouter.get("/platforms/:slug/products/:id", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    const product =
      (await Product.findById(req.params.id).catch(() => null)) ||
      (await Product.findOne({ ibsherId: req.params.id }));
    if (!product) return res.status(404).json({ message: "Product not found" });
    const [row, rules, extra] = await Promise.all([
      PlatformProduct.findOne({ partner: partner.slug, product: product._id }),
      Commission.find({ partner: partner.slug, isActive: { $ne: false } }),
      productEligibility(partner.slug, product),
    ]);
    res.json({
      platform: toAdminPartner(partner, req),
      product: {
        ...toPlatformProductDto(product, row?.overrides || {}, rules),
        ...extra,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load platform product" });
  }
});

adminRouter.patch("/platforms/:slug/products/:id", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: "Product not found" });
    if (
      "price" in req.body ||
      "discountPrice" in req.body ||
      (Array.isArray(req.body?.reset) &&
        req.body.reset.some((key) => key === "price" || key === "discountPrice"))
    ) {
      return res.status(410).json({
        message: "Per-product platform prices have been removed. Use the selling price and commission rules.",
      });
    }
    if ("platformActive" in req.body) {
      await applyAvailability({
        partner: partner.slug,
        scope: "product",
        targetIds: [String(product._id)],
        isActive: req.body.platformActive !== false,
      });
    }
    const existing = await PlatformProduct.findOne({
      partner: partner.slug,
      product: product._id,
    });
    const next = mergeOverridePatch(existing?.overrides || {}, req.body);
    next.price = null;
    next.discountPrice = null;
    const row = await PlatformProduct.findOneAndUpdate(
      { partner: partner.slug, product: product._id },
      { $set: { partner: partner.slug, product: product._id, overrides: next } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    const [rules, extra] = await Promise.all([
      Commission.find({ partner: partner.slug, isActive: { $ne: false } }),
      productEligibility(partner.slug, product),
    ]);
    await logActivity(req, "platform.product", {
      partner: partner.slug,
      partnerName: partner.name,
      productId: product._id.toString(),
      name: localizedName(product.name),
    });
    res.json({
      product: {
        ...toPlatformProductDto(product, row.overrides || {}, rules),
        ...extra,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({
      message: err.message || "Failed to update platform product",
    });
  }
});

adminRouter.delete("/platforms/:slug/products/:id", async (req, res) => {
  try {
    const partner = await loadPartnerOr404(req.params.slug, res);
    if (!partner) return;
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ message: "Product not found" });
    await PlatformProduct.deleteOne({ partner: partner.slug, product: product._id });
    const [rules, extra] = await Promise.all([
      Commission.find({ partner: partner.slug, isActive: { $ne: false } }),
      productEligibility(partner.slug, product),
    ]);
    res.json({
      product: {
        ...toPlatformProductDto(product, {}, rules),
        ...extra,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to reset platform product" });
  }
});

adminRouter.post("/partners/:slug/api-key", async (req, res) => {
  try {
    if (!isPrimaryAdmin(req.user)) {
      return res.status(403).json({ message: "Only the primary admin can manage API keys" });
    }
    if (!verifyApiKeyPin(req.body?.pin)) {
      return res.status(403).json({ message: "Invalid PIN" });
    }
    const partner = await loadPartnerOr404(String(req.params.slug || "").toLowerCase(), res);
    if (!partner) return;
    const hadKey = Boolean(partner.apiKeyHash);
    const generated = generateApiKey(partner.slug);
    partner.apiKeyHash = generated.hash;
    partner.apiKeyPrefix = generated.prefix;
    partner.apiKeyEnc = generated.enc;
    partner.apiKeyRevealable = true;
    await partner.save();
    await logActivity(req, "partner.api_key", {
      partner: partner.slug,
      partnerName: partnerDisplayName(partner.slug),
      regenerated: hadKey,
    });
    res.json({
      partner: toAdminPartner(partner, req),
      apiKey: generated.key,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to generate API key" });
  }
});

adminRouter.post("/partners/:slug/api-key/reveal", async (req, res) => {
  try {
    if (!verifyApiKeyPin(req.body?.pin)) {
      return res.status(403).json({ message: "Invalid PIN" });
    }
    const slug = String(req.params.slug || "").toLowerCase();
    if (!isPartnerSlug(slug)) {
      return res.status(400).json({ message: "Unknown partner" });
    }
    const partner = await Partner.findOne({ slug }).select("+apiKeyEnc");
    if (!partner) return res.status(404).json({ message: "Partner not found" });
    if (!partner.apiKeyEnc) {
      return res.status(409).json({ message: "API key must be regenerated before it can be shown" });
    }
    const apiKey = decryptApiKey(partner.apiKeyEnc);
    await logActivity(req, "partner.api_key_view", {
      partner: partner.slug,
      partnerName: partnerDisplayName(partner.slug),
    });
    res.json({ apiKey });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to show API key" });
  }
});

adminRouter.get("/commissions", async (req, res) => {
  try {
    const partnerSlug = String(req.query.partner || "").toLowerCase();
    if (!partnerSlug) {
      const [partners, counts] = await Promise.all([
        Partner.find().sort({ name: 1 }),
        partnerCounts(),
      ]);
      return res.json({
        partners: partners.map((doc) => withPartnerCounts(doc, req, counts)),
      });
    }

    const partner = await loadPartnerOr404(partnerSlug, res);
    if (!partner) return;

    const [items, targets] = await Promise.all([
      Commission.find({ partner: partner.slug }),
      commissionTargets(),
    ]);
    res.json({
      partner: toAdminPartner(partner, req),
      platform: toAdminPartner(partner, req),
      commissions: sortCommissions(items.map(toAdminCommission)),
      targets,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load commissions" });
  }
});

adminRouter.get("/commissions/filter-options", async (req, res) => {
  try {
    const options = await filterCommissionOptions(req.query);
    res.json(options);
  } catch (err) {
    if (err instanceof CommissionInputError) {
      return res.status(err.status || 400).json({ message: err.message });
    }
    console.error(err);
    res.status(500).json({ message: "Failed to load filter options" });
  }
});

adminRouter.post("/commissions", async (req, res) => {
  try {
    const partnerSlug = String(req.body.partner || req.query.partner || "").toLowerCase();
    const partner = await loadPartnerOr404(partnerSlug, res);
    if (!partner) return;

    const scope = String(req.body.scope || "");
    const percentage = parsePercentage(req.body.percentage);
    if (!COMMISSION_SCOPES.includes(scope)) {
      return res.status(400).json({ message: "Invalid scope" });
    }
    if (percentage == null) {
      return res.status(400).json({ message: "Invalid percentage" });
    }

    if (scope === "filter") {
      try {
        const item = await saveFilterCommission({
          partner: partner.slug,
          vendorId: req.body.vendorId,
          brandId: req.body.brandId,
          categoryId: req.body.categoryId,
          subCategoryId: req.body.subCategoryId,
          collectionId: req.body.collectionId,
          percentage,
          isActive: req.body.isActive !== false,
        });
        await logActivity(req, "commission.save", {
          partner: partner.slug,
          partnerName: partnerDisplayName(partner.slug),
          scope,
          targetName: localizedName(item.targetName),
          percentage: item.percentage,
          isActive: item.isActive !== false,
        });
        return res.json({ commission: toAdminCommission(item) });
      } catch (err) {
        if (err instanceof CommissionInputError) {
          return res.status(err.status || 400).json({ message: err.message });
        }
        throw err;
      }
    }

    let targetId = String(req.body.targetId || "").trim();
    if (scope === "all") targetId = ALL_TARGET_ID;
    if (!targetId) {
      return res.status(400).json({ message: "Select a target" });
    }

    const targets = await commissionTargets();
    const target = findTarget(targets, scope, targetId);
    if (!target) {
      return res.status(404).json({ message: "Target not found" });
    }

    const categoryId =
      scope === "all" ? "" : scope === "category" ? target.id : target.categoryId || "";
    const subCategoryId =
      scope === "collection"
        ? target.subCategoryId || ""
        : scope === "subcategory"
          ? target.id
          : "";

    const item = await Commission.findOneAndUpdate(
      { partner: partner.slug, scope, targetId },
      {
        $set: {
          partner: partner.slug,
          scope,
          targetId,
          targetName: scope === "all" ? ALL_TARGET_NAME : target.name,
          categoryId,
          subCategoryId,
          percentage,
          isActive: req.body.isActive !== false,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    await logActivity(req, "commission.save", {
      partner: partner.slug,
      partnerName: partnerDisplayName(partner.slug),
      scope,
      targetName: localizedName(scope === "all" ? ALL_TARGET_NAME : target.name),
      percentage,
      isActive: item.isActive !== false,
    });

    res.json({ commission: toAdminCommission(item) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to save commission" });
  }
});

adminRouter.patch("/commissions/:id", async (req, res) => {
  try {
    const item = await Commission.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ message: "Commission not found" });
    }
    if ("percentage" in req.body) {
      const percentage = parsePercentage(req.body.percentage);
      if (percentage == null) {
        return res.status(400).json({ message: "Invalid percentage" });
      }
      item.percentage = percentage;
    }
    if ("isActive" in req.body) {
      item.isActive = Boolean(req.body.isActive);
    }
    await item.save();
    await logActivity(req, "commission.toggle", {
      partner: item.partner,
      partnerName: partnerDisplayName(item.partner),
      scope: item.scope,
      targetName: localizedName(item.scope === "all" ? ALL_TARGET_NAME : item.targetName),
      percentage: item.percentage,
      isActive: item.isActive !== false,
    });
    res.json({ commission: toAdminCommission(item) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update commission" });
  }
});

adminRouter.delete("/commissions/:id", async (req, res) => {
  try {
    const item = await Commission.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ message: "Commission not found" });
    }
    const snapshot = {
      partner: item.partner,
      partnerName: partnerDisplayName(item.partner),
      scope: item.scope,
      targetName: localizedName(item.scope === "all" ? ALL_TARGET_NAME : item.targetName),
      percentage: item.percentage,
    };
    await item.deleteOne();
    await logActivity(req, "commission.delete", snapshot);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete commission" });
  }
});

adminRouter.get("/accounts", async (req, res) => {
  try {
    const users = await User.find().sort({ createdAt: 1 });
    const primary = isPrimaryAdmin(req.user);
    res.json({
      canCreate: primary,
      canDelete: primary,
      accounts: users.map(toAdminAccount),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load accounts" });
  }
});

adminRouter.post("/accounts", async (req, res) => {
  try {
    if (!isPrimaryAdmin(req.user)) {
      return res.status(403).json({ message: "Only the primary admin can create accounts" });
    }
    const email = String(req.body.email || "").toLowerCase().trim();
    const password = String(req.body.password || "");
    if (!email || !email.includes("@")) {
      return res.status(400).json({ message: "Invalid email" });
    }
    if (password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters" });
    }
    const exists = await User.findOne({ email });
    if (exists) {
      return res.status(409).json({ message: "Email already exists" });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({ email, passwordHash, role: "admin" });
    await logActivity(req, "account.create", { email });
    res.status(201).json({ account: toAdminAccount(user) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to create account" });
  }
});

adminRouter.delete("/accounts/:id", async (req, res) => {
  try {
    if (!isPrimaryAdmin(req.user)) {
      return res.status(403).json({ message: "Only the primary admin can delete accounts" });
    }
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ message: "Account not found" });
    }
    if (isPrimaryAdmin(user)) {
      return res.status(400).json({ message: "The primary admin cannot be deleted" });
    }
    const email = String(user.email || "").toLowerCase();
    await user.deleteOne();
    await logActivity(req, "account.delete", { email });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete account" });
  }
});
