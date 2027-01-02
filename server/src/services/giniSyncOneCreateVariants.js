import crypto from "node:crypto";
import { Product } from "../models/Product.js";
import { GiniAttributeSnapshot } from "../models/GiniAttributeSnapshot.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniColorMapping } from "../models/GiniColorMapping.js";
import { GiniSizeMapping } from "../models/GiniSizeMapping.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import { GiniSyncOnePreview } from "../models/GiniSyncOnePreview.js";
import { GiniVariantSku } from "../models/GiniVariantSku.js";
import { downloadGiniSourceImage } from "../utils/giniImageDownload.js";
import { loadGiniCommissionRules, previewGiniProductPrice, previewGiniVariantPrices } from "../utils/giniPricing.js";
import { collectProductSkuEntries, effectiveParentSku, productAvailability } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku, productDisplayName, vendorFromProduct } from "../utils/giniSkuMatch.js";
import {
  classifyProductShape,
  isSupportedVariantShape,
  planProductVariants,
  validateGiniSku,
  variantShapeRequiresColor,
  variantShapeRequiresSize,
} from "../utils/giniVariantPlan.js";
import { plannedSourceRows, variantImagesAreValid } from "../utils/giniVariantRows.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import {
  GiniClientError,
  giniCreateProduct,
  giniGetAttribute,
  giniGetProduct,
  giniListAttributes,
  giniListProductBrands,
  giniListProductVariants,
  giniListProducts,
  giniSaveProductVariants,
} from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { evaluateGiniCollectionEligibility } from "./giniCollectionMapping.js";
import { evaluateGiniVendorEligibility } from "./giniVendorMapping.js";
import { loadEligibilityContext, skuConflicts } from "./giniVariantMapping.js";
import { giniSyncOneLockOwner, verifyGiniSyncOneRemote } from "./giniSyncOne.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { acquireGiniCreateLock, releaseGiniCreateLock } from "./giniCreateLock.js";
import {
  assertOperationalCreateAllowed,
  findUnresolvedCreateEvidence,
  isAnyOperationallyExcludedSku,
  isOperationallyExcludedSku,
} from "./giniOperationalExclusions.js";
import { assertGiniSkuWritesAllowed } from "./giniUnresolvedWriteLock.js";
import {
  claimReadyGiniPreview,
  expireGiniPreviewAfterLookupFailure,
  isUncertainGiniWrite,
  releaseGiniPreviewClaim,
  withGiniReadRetry,
} from "../utils/giniRetry.js";

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SECURITY_STOCK = 1;
const PARENT_TEMP_QUANTITY = 0;
const VARIANT_SKU_COVERAGE_NOTE =
  "Existing full remote variant SKU coverage is incomplete. A successful empty parent SKU lookup does not establish complete remote nested-variant SKU absence. Official Gini documentation enforces merchant-wide uniqueness across products and variants, and duplicate SKUs fail validation.";

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function variantCreateSkus(source = {}) {
  const payload = source.createPayload || source.payload || source;
  const parent = String(source.sku || payload?.parent?.sku || payload?.sku || "").trim();
  const variants = (payload?.variants?.variants || payload?.variants || [])
    .map((row) => String(row?.sku || row?.approvedSku || "").trim())
    .filter(Boolean);
  return [...new Set([parent, ...variants].filter(Boolean))];
}

function localizedMap(value) {
  if (value == null) return { ku: "", en: "", ar: "" };
  if (typeof value === "string") {
    const text = value.trim();
    return { ku: text, en: text, ar: text };
  }
  return {
    ku: String(value.ku || "").trim(),
    en: String(value.en || "").trim(),
    ar: String(value.ar || "").trim(),
  };
}

function outgoingText(map) {
  if (map.en) return { language: "en", value: map.en };
  if (map.ku) return { language: "ku", value: map.ku };
  if (map.ar) return { language: "ar", value: map.ar };
  return { language: "", value: "" };
}

function wordCount(text) {
  return String(text || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function asInt(value) {
  const amount = Number(value);
  return Number.isInteger(amount) ? amount : null;
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function sourceBrandName(product) {
  const brand = product?.brand;
  if (!brand) return "";
  if (typeof brand === "string") return brand.trim();
  return String(brand.name?.en || brand.name || brand.en || "").trim();
}

function hiddenValue(value) {
  return value === 0 || value === false || value === "0";
}

function variantCountFrom(attempt, extra = {}) {
  if (Number.isFinite(Number(extra.variantCount))) return Number(extra.variantCount);
  const checks = extra.evidence?.checks?.variants || attempt?.verificationEvidence?.checks?.variants;
  if (Array.isArray(checks)) return checks.length;
  const payloadVariants = extra.payload?.variants?.variants;
  if (Array.isArray(payloadVariants)) return payloadVariants.length;
  return 0;
}

function variantCreateResult(attempt, extra = {}) {
  return {
    status: extra.status || attempt.requestStatus,
    verified: extra.verified === true,
    retried: false,
    operation: "create_variants",
    remoteProductId: extra.remoteProductId || attempt.remoteProductId || "",
    variantCount: variantCountFrom(attempt, extra),
    verificationStatus: extra.verificationStatus || attempt.verificationResult || attempt.requestStatus,
    resumeRequired: extra.resumeRequired === true,
    attempt: publicAttempt(attempt),
  };
}

function publicAttempt(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    merchantId: row.merchantId,
    brownstoreProductId: row.brownstoreProductId,
    remoteProductId: row.remoteProductId || "",
    sku: row.sku || "",
    previewId: row.previewId || "",
    operation: row.operation || "create_variants",
    previewTimestamp: row.previewTimestamp,
    approvedFields: row.approvedFields || [],
    before: row.before || {},
    after: row.after || {},
    requestStatus: row.requestStatus,
    stage: row.stage || row.requestStatus || "",
    stages: row.stages || [],
    verificationEvidence: row.verificationEvidence || {},
    verificationResult: row.verificationResult || "",
    errorMessage: row.errorMessage || "",
    administratorId: row.administratorId || "",
    administratorEmail: row.administratorEmail || "",
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
  };
}

async function recordStage(attempt, stage, extra = {}) {
  attempt.stage = stage;
  attempt.requestStatus = extra.requestStatus || stage;
  attempt.stages = [...(attempt.stages || []), { stage, at: new Date(), ...extra }];
  if (extra.remoteProductId) attempt.remoteProductId = extra.remoteProductId;
  if (extra.verificationResult) attempt.verificationResult = extra.verificationResult;
  if (extra.errorMessage) attempt.errorMessage = extra.errorMessage;
  if (extra.verificationEvidence) attempt.verificationEvidence = extra.verificationEvidence;
  if (extra.finished) attempt.finishedAt = new Date();
  await attempt.save();
}

function findColorAttribute(attributes) {
  return (
    (attributes || []).find((row) => row.type === "color") ||
    (attributes || []).find((row) => /color|colour|لون|ڕەنگ/i.test(row.name)) ||
    null
  );
}

function findSizeAttribute(attributes) {
  return (attributes || []).find((row) => /size|مقاس|قەبارە|قياس/i.test(row.name)) || null;
}

function parseAttributes(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : payload?.id ? [payload] : [];
  return rows.map((row) => ({
    id: String(row?.id || ""),
    name: String(row?.name || ""),
    type: String(row?.type || ""),
    values: Array.isArray(row?.values)
      ? row.values.map((item) => (typeof item === "string" ? item : String(item?.value || item?.name || ""))).filter(Boolean)
      : [],
  }));
}

async function loadLiveColorAttribute(credentials, merchantId) {
  const snapshot = await GiniAttributeSnapshot.findOne({ merchantId }).lean();
  const snapshotColor = findColorAttribute(snapshot?.attributes || []);
  try {
    let color = snapshotColor;
    if (snapshotColor?.id) {
      const detail = await withGiniReadRetry(() => giniGetAttribute({ ...credentials, timeoutMs: 15000 }, snapshotColor.id));
      const parsed = parseAttributes(detail.json?.data ? detail.json.data : detail.json);
      color = parsed[0] || snapshotColor;
    } else {
      const listed = await withGiniReadRetry(() => giniListAttributes({ ...credentials, timeoutMs: 15000 }, { page: 1 }));
      color = findColorAttribute(parseAttributes(listed.json));
      if (color?.id && !color.values.length) {
        const detail = await withGiniReadRetry(() => giniGetAttribute({ ...credentials, timeoutMs: 15000 }, color.id));
        const parsed = parseAttributes(detail.json?.data ? detail.json.data : detail.json);
        color = parsed[0] || color;
      }
    }
    if (!color?.id) {
      return { ok: false, reason: "color_attribute_missing", attribute: null, values: [] };
    }
    return { ok: true, reason: "", attribute: color, values: color.values || [] };
  } catch (err) {
    return { ok: false, reason: err.code || "attribute_lookup_failed", attribute: snapshotColor, values: snapshotColor?.values || [] };
  }
}

async function loadLiveSizeAttribute(credentials, merchantId) {
  const snapshot = await GiniAttributeSnapshot.findOne({ merchantId }).lean();
  const snapshotSize = findSizeAttribute(snapshot?.attributes || []);
  try {
    let size = snapshotSize;
    if (snapshotSize?.id) {
      const detail = await withGiniReadRetry(() => giniGetAttribute({ ...credentials, timeoutMs: 15000 }, snapshotSize.id));
      const parsed = parseAttributes(detail.json?.data ? detail.json.data : detail.json);
      size = parsed[0] || snapshotSize;
    } else {
      const listed = await withGiniReadRetry(() => giniListAttributes({ ...credentials, timeoutMs: 15000 }, { page: 1 }));
      size = findSizeAttribute(parseAttributes(listed.json));
      if (size?.id && !size.values.length) {
        const detail = await withGiniReadRetry(() => giniGetAttribute({ ...credentials, timeoutMs: 15000 }, size.id));
        const parsed = parseAttributes(detail.json?.data ? detail.json.data : detail.json);
        size = parsed[0] || size;
      }
    }
    if (!size?.id) {
      return { ok: false, reason: "size_attribute_missing", attribute: null, values: [] };
    }
    return { ok: true, reason: "", attribute: size, values: size.values || [] };
  } catch (err) {
    return { ok: false, reason: err.code || "attribute_lookup_failed", attribute: snapshotSize, values: snapshotSize?.values || [] };
  }
}

async function lookupSku(credentials, sku) {
  const listed = await withGiniReadRetry(() => giniListProducts({ ...credentials, timeoutMs: 15000 }, { sku, per_page: 5 }));
  if (!Array.isArray(listed.json?.data) && !Array.isArray(listed.json)) {
    fail("The Gini SKU lookup returned an incomplete response.", 502, "lookup_failed");
  }
  const rows = Array.isArray(listed.json?.data) ? listed.json.data : listed.json;
  return {
    exact: rows.filter((row) => String(row?.sku || "") === sku),
    normalized: rows.filter((row) => normalizeGiniSku(row?.sku) === normalizeGiniSku(sku)),
    rows,
  };
}

async function resolveBrand(credentials, categoryId, sourceBrand) {
  if (!sourceBrand || !categoryId) {
    return { matched: false, omitted: true, reason: "no_source_brand", brand: null };
  }
  const listed = await withGiniReadRetry(() =>
    giniListProductBrands(
      { ...credentials, timeoutMs: 15000 },
      { category_id: categoryId, query: sourceBrand, per_page: 50 }
    )
  );
  const rows = Array.isArray(listed.json?.data) ? listed.json.data : [];
  const exact = rows.filter((row) => String(row?.name || "").trim().toLowerCase() === sourceBrand.toLowerCase());
  if (exact.length === 1 && exact[0].is_active !== 0) {
    return {
      matched: true,
      omitted: false,
      reason: "",
      brand: { id: String(exact[0].id), name: exact[0].name },
    };
  }
  return {
    matched: false,
    omitted: true,
    reason: exact.length > 1 ? "ambiguous_brand" : "brand_not_found",
    brand: null,
  };
}

async function loadSourceProduct(productId) {
  return Product.findById(productId).lean();
}

async function currentMerchant() {
  const { GiniConnection } = await import("../models/GiniConnection.js");
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before syncing a product.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

async function mappedTaxonomy(merchantId, product, collection) {
  const { GiniCollectionMapping } = await import("../models/GiniCollectionMapping.js");
  const { GiniCategorySnapshot } = await import("../models/GiniCategorySnapshot.js");
  const collectionId = String(product?.collectionName?._id || "").trim();
  const mapping = collectionId
    ? await GiniCollectionMapping.findOne({ merchantId, platform: "gini", brownCollectionId: collectionId }).lean()
    : null;
  const snapshot = await GiniCategorySnapshot.findOne({ merchantId }).lean();
  const category = (snapshot?.categories || []).find((row) => String(row.id) === String(mapping?.giniCategoryId || ""));
  const subcategory = (category?.subcategories || []).find(
    (row) => String(row.id) === String(mapping?.giniSubcategoryId || "")
  );
  return {
    brownCategoryId: String(product?.category?._id || ""),
    brownSubcategoryId: String(product?.subCategory?._id || ""),
    brownCollectionId: collectionId,
    giniCategoryId: mapping?.status === "active" ? String(mapping.giniCategoryId || "") : "",
    giniSubcategoryId: mapping?.status === "active" ? String(mapping.giniSubcategoryId || "") : "",
    giniCategoryName: category?.name || "",
    giniSubcategoryName: subcategory?.name || "",
    mappingStatus: mapping?.status || "unmapped",
    collectionEligible: Boolean(collection?.eligible),
  };
}

async function localSkuConflicts(merchantId, sku, productId, { allowOwnIdentity = false } = {}) {
  const key = normalizeGiniSku(sku);
  const [identity, variantSku, auditVariant, products] = await Promise.all([
    GiniProductIdentity.findOne({ merchantId, sku }).lean(),
    GiniVariantSku.findOne({
      merchantId,
      $or: [{ approvedSku: sku }, { candidateSku: sku }, { approvedSku: key }, { candidateSku: key }],
    }).lean(),
    GiniCatalogAuditProduct.findOne({
      merchantId,
      $or: [{ sku }, { skuNormalized: key }, { variantSkus: { $in: [sku, key] } }],
    }).lean(),
    Product.find().select("_id sku itemCode overrides variants").lean(),
  ]);
  const conflicts = [];
  if (identity && identity.brownstoreProductId === String(productId) && !allowOwnIdentity) conflicts.push("already_created");
  if (identity && identity.brownstoreProductId !== String(productId)) conflicts.push("local_identity_sku");
  if (variantSku && String(variantSku.productId) !== String(productId)) conflicts.push("local_variant_sku");
  if (auditVariant && String(auditVariant.brownstoreProductId || "") !== String(productId)) {
    conflicts.push("audit_sku");
  }
  for (const product of products) {
    if (String(product._id) === String(productId)) continue;
    const entries = collectProductSkuEntries(product);
    if (entries.some((entry) => entry.key === key)) {
      conflicts.push("brownstore_sku_conflict");
      break;
    }
  }
  const unresolved = await findUnresolvedCreateEvidence(merchantId, sku);
  if (unresolved) conflicts.push("uncertain_create_requires_reconciliation");
  if (isOperationallyExcludedSku(sku)) conflicts.push("operational_sku_excluded");
  return [...new Set(conflicts)];
}

async function downloadVariantImages(rows, shape = "color_only") {
  const images = [];
  for (const [index, row] of rows.entries()) {
    try {
      const file = await downloadGiniSourceImage(row.image);
      images.push({
        index,
        variantId: row.variantId,
        sizeId: row.sizeId,
        colorKey: row.colorKey,
        sourceUrl: row.image,
        filename: `variant-${index}.${file.ext}`,
        contentType: file.contentType,
        size: file.size,
        bytes: file.bytes,
      });
    } catch (err) {
      return { ok: false, reason: err.code || "invalid_image", images: [] };
    }
  }
  if (!variantImagesAreValid(shape, rows.map((row) => ({ ...row, imageCheck: { ok: true } })))) {
    return { ok: false, reason: shape === "color_only" ? "shared_variant_image" : "invalid_variant_image", images: [] };
  }
  return { ok: true, reason: "", images };
}

export async function validateGiniSyncOneVariantCreate(productId) {
  const merchant = await currentMerchant();
  const product = await loadSourceProduct(productId);
  if (!product) fail("Product was not found.", 404, "product_not_found");
  const sku = effectiveParentSku(product);
  const shape = classifyProductShape(product);
  const availability = productAvailability(product);
  const rules = await loadGiniCommissionRules({ activeOnly: true });
  const pricing = previewGiniProductPrice(product, rules);
  const context = await loadEligibilityContext(merchant.merchantId);
  const plan = planProductVariants(product, { assignments: context.assignments, skus: context.skuByIdentity });
  const variantPricing = previewGiniVariantPrices(product, plan, rules);
  const checks = [];
  const add = (id, ok, reason = "") => checks.push({ id, ok: Boolean(ok), reason: ok ? "" : reason });

  add("api_connection", merchant.connected, "not_connected");
  let vendor;
  try {
    vendor = await evaluateGiniVendorEligibility(String(product._id));
  } catch (err) {
    vendor = { eligible: false, reason: err.code || "vendor_mapping" };
  }
  add("vendor_mapping", vendor.eligible, vendor.reason || "vendor_mapping");

  let collection;
  try {
    collection = await evaluateGiniCollectionEligibility(product);
  } catch (err) {
    collection = { eligible: false, reason: err.code || "collection_mapping" };
  }
  add("collection_mapping", collection.eligible, collection.reason || "collection_mapping");
  add("availability", availability.available, "unavailable");
  add("sku", Boolean(sku), "missing_sku");
  add(
    "supported_variants",
    isSupportedVariantShape(shape),
    shape === "ambiguous" ? "ambiguous_variant_structure" : "unsupported_variant_structure"
  );
  add("commission", !pricing.priceReview && !variantPricing.priceReview, pricing.priceReviewReason || "price_review");

  const colorRows = plannedSourceRows(plan);
  add("variant_count", colorRows.length >= 2, variantShapeRequiresSize(shape) ? "insufficient_variants" : "insufficient_colors");
  add(
    "source_identity",
    colorRows.every((row) => row.variantId && (!variantShapeRequiresSize(shape) || row.sizeId)),
    "missing_source_id"
  );
  add(
    "duplicate_combinations",
    new Set(colorRows.map((row) => `${variantShapeRequiresColor(shape) ? row.colorKey : ""}|${variantShapeRequiresSize(shape) ? row.sizeKey : ""}`)).size ===
      colorRows.length,
    "duplicate_combination"
  );

  const credentials = merchant.connected ? await resolveGiniCredentials() : null;
  const liveColor = credentials && variantShapeRequiresColor(shape)
    ? await loadLiveColorAttribute(credentials, merchant.merchantId)
    : { ok: !variantShapeRequiresColor(shape), reason: variantShapeRequiresColor(shape) ? "not_connected" : "", attribute: null, values: [] };
  const liveSize = credentials && variantShapeRequiresSize(shape)
    ? await loadLiveSizeAttribute(credentials, merchant.merchantId)
    : { ok: !variantShapeRequiresSize(shape), reason: variantShapeRequiresSize(shape) ? "not_connected" : "", attribute: null, values: [] };
  if (variantShapeRequiresColor(shape)) add("color_attribute", liveColor.ok, liveColor.reason || "color_attribute_missing");
  if (variantShapeRequiresSize(shape)) add("size_attribute", liveSize.ok, liveSize.reason || "size_attribute_missing");

  const mappings = [];
  for (const row of colorRows) {
    const mapping = variantShapeRequiresColor(shape)
      ? await GiniColorMapping.findOne({
          merchantId: merchant.merchantId,
          platform: "gini",
          colorKey: row.colorKey,
        }).lean()
      : null;
    const sizeMapping = variantShapeRequiresSize(shape)
      ? await GiniSizeMapping.findOne({
          merchantId: merchant.merchantId,
          platform: "gini",
          sizeKey: row.sizeKey,
        }).lean()
      : null;
    const mappedValue = mapping?.status === "active" ? String(mapping.giniColorValue || "") : "";
    const mappedSize = sizeMapping?.status === "active" ? String(sizeMapping.giniSizeValue || "") : "";
    const liveOk = !variantShapeRequiresColor(shape) || (Boolean(mappedValue) && liveColor.values.some((value) => String(value) === mappedValue));
    const liveSizeOk = !variantShapeRequiresSize(shape) || (Boolean(mappedSize) && liveSize.values.some((value) => String(value) === mappedSize));
    const approved = context.skuByIdentity.get(`${String(product._id)}:${row.variantId}:${row.sizeId}`);
    const approvedSku = String(approved?.approvedSku || "").trim();
    const skuCheck = validateGiniSku(approvedSku);
    const priced =
      variantPricing.rows.find((item) => item.variantId === row.variantId && item.sizeId === row.sizeId) ||
      variantPricing.rows.find((item) => item.variantId === row.variantId) ||
      {};
    mappings.push({
      variantId: row.variantId,
      sizeId: row.sizeId,
      colorKey: row.colorKey,
      sizeKey: row.sizeKey,
      sizeLabel: row.sizeLabel,
      sourceColor: row.colorLabels,
      mappedColor: mappedValue,
      mappedSize,
      mappingStatus: mapping?.status || (variantShapeRequiresColor(shape) ? "unmapped" : "not_required"),
      sizeMappingStatus: sizeMapping?.status || (variantShapeRequiresSize(shape) ? "unmapped" : "not_required"),
      liveValueOk: liveOk,
      liveSizeOk,
      approvedSku,
      skuApproved: approved?.status === "approved" && Boolean(approvedSku) && skuCheck.ok,
      skuLengthOk: skuCheck.ok,
      stock: row.stock,
      image: row.image,
      imageCheck: row.imageCheck,
      sourcePrice: priced.sourcePrice ?? null,
      finalPrice: priced.finalPrice ?? null,
    });
  }

  if (variantShapeRequiresColor(shape)) {
    add(
      "color_mapping",
      mappings.every((row) => row.mappingStatus === "active" && row.mappedColor && row.liveValueOk),
      mappings.find((row) => row.mappingStatus !== "active")
        ? mappings.find((row) => row.mappingStatus === "stale")
          ? "stale_color_mapping"
          : "unmapped_color"
        : "mapped_color_not_on_gini"
    );
  }
  if (variantShapeRequiresSize(shape)) {
    add(
      "size_mapping",
      mappings.every((row) => row.sizeMappingStatus === "active" && row.mappedSize && row.liveSizeOk),
      mappings.find((row) => row.sizeMappingStatus !== "active")
        ? mappings.find((row) => row.sizeMappingStatus === "stale")
          ? "stale_size_mapping"
          : "unmapped_size"
        : "mapped_size_not_on_gini"
    );
  }
  add(
    "approved_variant_skus",
    mappings.every((row) => row.skuApproved),
    "variant_sku_not_approved"
  );
  add(
    "variant_stock",
    mappings.every((row) => Number.isInteger(row.stock) && row.stock >= 0),
    "invalid_variant_stock"
  );
  add("variant_images", variantImagesAreValid(shape, mappings), "invalid_variant_image");
  add(
    "variant_prices",
    mappings.every((row) => Number(row.finalPrice) > 0),
    "invalid_variant_price"
  );

  const parentConflicts = sku ? await localSkuConflicts(merchant.merchantId, sku, product._id) : ["missing_sku"];
  if (isAnyOperationallyExcludedSku(collectProductSkuEntries(product).map((entry) => entry.raw))) {
    parentConflicts.push("operational_sku_excluded");
  }
  const variantConflicts = [];
  for (const row of mappings) {
    if (!row.approvedSku) continue;
    variantConflicts.push(...(await localSkuConflicts(merchant.merchantId, row.approvedSku, product._id)));
    if (normalizeGiniSku(row.approvedSku) === normalizeGiniSku(sku)) variantConflicts.push("variant_sku_matches_parent");
  }
  const planConflicts = skuConflicts(
    {
      ...plan,
      rows: colorRows.map((row) => ({
        ...row,
        approvedSku: mappings.find((item) => item.variantId === row.variantId && item.sizeId === row.sizeId)?.approvedSku || "",
      })),
    },
    context,
    new Map(),
    new Map()
  );
  add("local_sku_conflicts", parentConflicts.length === 0 && variantConflicts.length === 0 && planConflicts.length === 0, parentConflicts[0] || variantConflicts[0] || planConflicts[0] || "sku_conflict");

  const taxonomy = await mappedTaxonomy(merchant.merchantId, product, collection);
  const blocked = checks.some((check) => !check.ok);
  return {
    merchant,
    product: {
      productId: String(product._id),
      name: productDisplayName(product),
      sku,
      vendor: vendorFromProduct(product),
      brand: sourceBrandName(product),
    },
    sku,
    shape,
    genuineVariants: true,
    vendor,
    collection,
    taxonomy,
    pricing,
    variantPricing,
    mappings,
    colorAttribute: liveColor.attribute,
    sizeAttribute: liveSize.attribute,
    liveColorValues: liveColor.values,
    liveSizeValues: liveSize.values,
    plan,
    colorRows,
    checks,
    blocked,
    noRuleApplies: Boolean(pricing.noRuleApplies),
    requiresNoRuleAcknowledgment: Boolean(pricing.noRuleApplies),
    sizeMappingRequired: variantShapeRequiresSize(shape),
    warnings: [VARIANT_SKU_COVERAGE_NOTE],
  };
}

async function remoteSkuChecks(credentials, parentSku, variantSkus) {
  const results = [];
  const parent = await lookupSku(credentials, parentSku);
  results.push({
    sku: parentSku,
    kind: "parent",
    confirmedAbsent: parent.exact.length === 0 && parent.normalized.length === 0,
    lookupFailed: false,
    matches: parent.exact,
  });
  for (const sku of variantSkus) {
    const found = await lookupSku(credentials, sku);
    results.push({
      sku,
      kind: "variant",
      confirmedAbsent: found.exact.length === 0 && found.normalized.length === 0,
      lookupFailed: false,
      matches: found.exact,
      nestedCoverage: "parent_sku_lookup_only",
    });
  }
  return results;
}

async function previewCreateVariantsFromSource(productId, administrator, options, { persist = true } = {}) {
  const verified = await verifyGiniSyncOneRemote(productId);
  const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
  await assertRejectedAdoptionWriteAllowed(verified.merchant?.merchantId, {
    productId,
    sku: verified.sku,
    remoteGiniId: verified.remoteIdentity?.giniProductId || "",
  });
  const local = await validateGiniSyncOneVariantCreate(productId);
  const source = await loadSourceProduct(productId);
  const nameMap = localizedMap(source?.overrides?.name || source?.name);
  const descriptionMap = localizedMap(source?.overrides?.description || source?.description);
  const outgoingName = outgoingText(nameMap);
  const outgoingDescription = outgoingText(descriptionMap);
  const securityStock =
    options.securityStock == null || options.securityStock === ""
      ? DEFAULT_SECURITY_STOCK
      : asInt(options.securityStock);
  const credentials = await resolveGiniCredentials();
  const brandName = sourceBrandName(source);
  let brand = { matched: false, omitted: true, reason: "brand_lookup_skipped", brand: null };
  if (local.taxonomy?.giniCategoryId) {
    try {
      brand = await resolveBrand(credentials, local.taxonomy.giniCategoryId, brandName);
    } catch (err) {
      brand = { matched: false, omitted: true, reason: err.code || "brand_lookup_failed", brand: null };
    }
  }

  const images = await downloadVariantImages(local.mappings, local.shape);
  const parentAbsent = Boolean(verified.remoteIdentity?.confirmedAbsent) && !verified.remoteIdentity?.lookupFailed;
  let skuLookups = [];
  let lookupFailed = Boolean(verified.remoteIdentity?.lookupFailed);
  if (!lookupFailed) {
    try {
      skuLookups = await remoteSkuChecks(
        credentials,
        local.sku,
        local.mappings.map((row) => row.approvedSku).filter(Boolean)
      );
    } catch (err) {
      lookupFailed = true;
      skuLookups = [{ sku: local.sku, kind: "parent", confirmedAbsent: false, lookupFailed: true, reason: err.code || "lookup_failed" }];
    }
  }
  const remoteConflicts = skuLookups.filter((row) => row.matches?.length);
  const checks = [...local.checks];
  const add = (id, ok, reason = "") => checks.push({ id, ok: Boolean(ok), reason: ok ? "" : reason });
  add("title", Boolean(outgoingName.value), "missing_title");
  add(
    "description",
    Boolean(outgoingDescription.value) && wordCount(outgoingDescription.value) <= 1000,
    outgoingDescription.value ? "description_too_long" : "missing_description"
  );
  add("images", images.ok, images.reason || "invalid_image");
  add("security_stock", Number.isInteger(securityStock) && securityStock >= 0, "invalid_security_stock");
  add("parent_sku_absent", parentAbsent, lookupFailed ? "lookup_failed" : verified.remoteIdentity?.status || "sku_not_confirmed_absent");
  add("variant_sku_lookup", !lookupFailed && remoteConflicts.length === 0, lookupFailed ? "lookup_failed" : "remote_sku_conflict");
  add("hidden_default", true, "");
  add("size_mapping_ready", !local.sizeMappingRequired || local.mappings.every((row) => row.mappedSize), "unmapped_size");

  const blocked = checks.some((check) => !check.ok) || local.blocked || verified.remoteIdentity?.lookupFailed;
  const variantPrices = local.mappings.map((row) => Number(row.finalPrice));
  const parentPrice = variantPrices.length ? Math.min(...variantPrices) : local.pricing.finalPrice;
  const totalStock = local.mappings.reduce((sum, row) => sum + (Number(row.stock) || 0), 0);
  const uniqueParentImages = [];
  for (const image of images.images) {
    if (uniqueParentImages.some((row) => row.sourceUrl === image.sourceUrl)) continue;
    uniqueParentImages.push(image);
  }
  const parentImages = uniqueParentImages.map((image, index) => ({
    field: `images[${index}]`,
    filename: image.filename,
    contentType: image.contentType,
    size: image.size,
    cover: index === 0,
    sourceUrl: image.sourceUrl,
    colorKey: image.colorKey,
  }));
  const parentPayload = {
    name: outgoingName.value,
    description: outgoingDescription.value,
    sku: local.sku,
    price: parentPrice,
    quantity: PARENT_TEMP_QUANTITY,
    security_stock: securityStock,
    category_id: local.taxonomy.giniCategoryId || "",
    subcategory_id: local.taxonomy.giniSubcategoryId || "",
    product_brand_id: brand.brand?.id || null,
    is_visible: 0,
    is_used: 0,
    is_gini_partner: 0,
    allow_multiple_addons: 0,
    images: parentImages,
  };
  const variantPayload = {
    method: "POST",
    methodOverride: "PUT",
    path: "/api/v2.0/third-party/products/{id}/variants",
    variants: local.mappings.map((row, index) => ({
      sku: row.approvedSku,
      price: row.finalPrice,
      quantity: row.stock,
      image: {
        field: `variants[${index}][image]`,
        filename: images.images[index]?.filename || "",
        contentType: images.images[index]?.contentType || "",
        size: images.images[index]?.size || 0,
        sourceUrl: row.image,
      },
      attributes: [
        variantShapeRequiresColor(local.shape)
          ? {
              attribute_id: local.colorAttribute?.id || "",
              value: row.mappedColor,
            }
          : null,
        variantShapeRequiresSize(local.shape)
          ? {
              attribute_id: local.sizeAttribute?.id || "",
              value: row.mappedSize,
            }
          : null,
      ].filter(Boolean),
      sourceColor: row.sourceColor,
      colorKey: row.colorKey,
      mappedColor: row.mappedColor,
      sizeKey: row.sizeKey,
      mappedSize: row.mappedSize,
      variantId: row.variantId,
      sizeId: row.sizeId,
    })),
  };
  const fingerprint = fingerprintOf({
    merchantId: local.merchant.merchantId,
    productId: local.product.productId,
    sku: local.sku,
    parentPayload,
    variantPayload: variantPayload.variants.map((row) => ({
      sku: row.sku,
      price: row.price,
      quantity: row.quantity,
      color: row.attributes.find((item) => String(item.attribute_id) === String(local.colorAttribute?.id || ""))?.value || "",
      size: row.attributes.find((item) => String(item.attribute_id) === String(local.sizeAttribute?.id || ""))?.value || "",
      image: row.image.sourceUrl,
      imageSize: row.image.size,
    })),
    brand: brand.brand?.id || "",
    colorAttributeId: local.colorAttribute?.id || "",
    sizeAttributeId: local.sizeAttribute?.id || "",
  });
  const idempotencyKey = persist ? crypto.randomUUID() : options.idempotencyKey || "";
  const responseBase = {
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
    status: blocked ? "preview_only" : "ready_for_confirmation",
    blocked,
    operation: "create_variants",
    merchant: local.merchant,
    taxonomy: local.taxonomy,
    collection: local.collection,
    vendor: local.vendor,
    product: {
      ...local.product,
      sourceNames: nameMap,
      sourceDescriptions: descriptionMap,
      sourceBrand: brandName,
    },
    checks,
    pricing: local.pricing,
    variantPricing: local.variantPricing,
    noRuleApplies: local.noRuleApplies,
    requiresNoRuleAcknowledgment: local.requiresNoRuleAcknowledgment,
    requiresBrandReview: brand.omitted,
    remoteIdentity: verified.remoteIdentity,
    brand,
    securityStock,
    outgoing: {
      language: outgoingName.language,
      name: outgoingName.value,
      descriptionLanguage: outgoingDescription.language,
      description: outgoingDescription.value,
    },
    images: parentImages,
    variants: local.mappings,
    totalStock,
    payload: { parent: parentPayload, variants: variantPayload },
    createsProduct: true,
    createsVariants: true,
    visibilityHidden: true,
    sizeMappingRequired: Boolean(local.sizeMappingRequired),
    warnings: [
      VARIANT_SKU_COVERAGE_NOTE,
      "Parent quantity is sent as 0 until variants are saved. Official Gini documentation states that a product with variants uses the cheapest variant price and the sum of variant quantities.",
      "Variant image URLs may take a few minutes to become publicly visible after upload.",
    ],
    skuLookups,
    confirmation: {
      merchantId: local.merchant.merchantId,
      merchantName: local.merchant.merchantName,
      brownstoreProductId: local.product.productId,
      sku: local.sku,
      parentPrice,
      variantMinPrice: variantPrices.length ? Math.min(...variantPrices) : parentPrice,
      variantMaxPrice: variantPrices.length ? Math.max(...variantPrices) : parentPrice,
      temporaryParentQuantity: PARENT_TEMP_QUANTITY,
      totalStock,
      variantCount: local.mappings.length,
      hidden: true,
      visibility: "hidden",
      noExistingUpdateOrDelete: true,
    },
  };
  if (!persist) return { ...responseBase, fingerprint, imageFiles: images.images };
  const preview = await GiniSyncOnePreview.create({
    merchantId: local.merchant.merchantId,
    brownstoreProductId: local.product.productId,
    remoteProductId: "",
    sku: local.sku,
    fingerprint,
    status: blocked ? "preview_only" : "ready_for_confirmation",
    operation: "create_variants",
    idempotencyKey,
    securityStock,
    payload: responseBase.payload,
    createPayload: responseBase.payload,
    comparison: [],
    localValidation: { checks, blocked, pricing: local.pricing, warnings: responseBase.warnings },
    remoteIdentity: verified.remoteIdentity,
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
    createdBy: String(administrator.id || ""),
  });
  const attempt = await GiniSyncOneAttempt.create({
    merchantId: local.merchant.merchantId,
    brownstoreProductId: local.product.productId,
    remoteProductId: "",
    sku: local.sku,
    previewId: String(preview._id),
    operation: "create_variants",
    idempotencyKey,
    previewTimestamp: preview.createdAt,
    approvedFields: [],
    before: {},
    after: responseBase.payload,
    requestStatus: blocked ? "preview_only" : "ready_for_confirmation",
    stage: blocked ? "preview_only" : "ready_for_confirmation",
    stages: [{ stage: blocked ? "preview_only" : "ready_for_confirmation", at: new Date() }],
    verificationResult: blocked ? "blocked" : "preview_ready",
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    startedAt: new Date(),
    finishedAt: new Date(),
  });
  return {
    ...responseBase,
    previewId: String(preview._id),
    expiresAt: preview.expiresAt,
    attempt: publicAttempt(attempt),
  };
}

export async function previewGiniSyncOneCreateVariants(productId, administrator, options = {}) {
  return previewCreateVariantsFromSource(productId, administrator, options);
}

async function acquireCreateLock(merchantId, sku, previewId, idempotencyKey, owner = "") {
  return acquireGiniCreateLock({ merchantId, sku, previewId, idempotencyKey, owner });
}

async function persistParentIdentity(preview, remoteId, attemptId) {
  const product = await Product.findById(preview.brownstoreProductId).select("ibsherId").lean();
  await GiniProductIdentity.findOneAndUpdate(
    { merchantId: preview.merchantId, brownstoreProductId: preview.brownstoreProductId },
    {
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      giniProductId: String(remoteId),
      sku: preview.sku,
      ibsherProductId: String(product?.ibsherId || ""),
      createdByAttemptId: String(attemptId),
    },
    { upsert: true }
  );
}

async function readParent(credentials, productId) {
  const result = await withGiniReadRetry(() => giniGetProduct({ ...credentials, timeoutMs: 15000 }, productId));
  return result.json?.data || null;
}

async function readVariants(credentials, productId) {
  const listed = await withGiniReadRetry(() =>
    giniListProductVariants({ ...credentials, timeoutMs: 15000 }, productId, { page: 1 })
  );
  if (Array.isArray(listed.json?.data)) return listed.json.data;
  if (Array.isArray(listed.json)) return listed.json;
  fail("The Gini variant lookup returned an incomplete response.", 502, "lookup_failed");
}

function parentCreateFields(payload) {
  const fields = [
    ["name", payload.name],
    ["description", payload.description],
    ["sku", payload.sku],
    ["price", String(payload.price)],
    ["quantity", String(payload.quantity)],
    ["security_stock", String(payload.security_stock)],
    ["category_id", String(payload.category_id)],
    ["subcategory_id", String(payload.subcategory_id)],
    ["is_visible", "0"],
    ["is_used", "0"],
    ["is_gini_partner", "0"],
    ["allow_multiple_addons", "0"],
  ];
  if (payload.product_brand_id) fields.push(["product_brand_id", String(payload.product_brand_id)]);
  return fields;
}

function variantSaveFields(variants) {
  const fields = [];
  variants.forEach((variant, index) => {
    fields.push([`variants[${index}][sku]`, variant.sku]);
    fields.push([`variants[${index}][price]`, String(variant.price)]);
    fields.push([`variants[${index}][quantity]`, String(variant.quantity)]);
    (variant.attributes || []).forEach((attribute, attrIndex) => {
      fields.push([`variants[${index}][attributes][${attrIndex}][attribute_id]`, String(attribute.attribute_id)]);
      fields.push([`variants[${index}][attributes][${attrIndex}][value]`, String(attribute.value)]);
    });
  });
  return fields;
}

async function verifyParent(credentials, remoteId, payload) {
  const detail = await readParent(credentials, remoteId);
  if (!detail) return { ok: false, detail: null, reason: "readback_missing" };
  const ok =
    String(detail.id || "") === String(remoteId) &&
    String(detail.sku || "") === String(payload.sku) &&
    hiddenValue(detail.is_visible);
  return {
    ok,
    detail,
    reason: ok ? "parent_verified" : "parent_readback_mismatch",
    hidden: hiddenValue(detail.is_visible),
  };
}

function variantColor(variant) {
  const attributes = Array.isArray(variant?.attributes) ? variant.attributes : [];
  const color = attributes.find((row) => /color|colour/i.test(row?.name || "") || row?.product_attribute_id || row?.attribute_id);
  return String(color?.value || attributes[0]?.value || "");
}

async function verifyCreatedVariants(credentials, remoteId, payload) {
  const parent = await readParent(credentials, remoteId);
  const variants = await readVariants(credentials, remoteId);
  const expected = payload.variants.variants;
  const checks = {
    parentId: String(parent?.id || "") === String(remoteId),
    parentSku: String(parent?.sku || "") === String(payload.parent.sku),
    hidden: hiddenValue(parent?.is_visible),
    variantCount: variants.length === expected.length,
    parentPrice: Number(parent?.price) === Math.min(...expected.map((row) => Number(row.price))),
    parentQuantity: Number(parent?.quantity) === expected.reduce((sum, row) => sum + Number(row.quantity), 0),
    variants: [],
  };
  for (const row of expected) {
    const found = variants.find((item) => String(item?.sku || "") === String(row.sku));
    const imagePresent = Boolean(found?.image);
    const expectedAttributes = Array.isArray(row.attributes) ? row.attributes : [];
    const colorOk = expectedAttributes.every((attribute) => {
      const remoteAttributes = Array.isArray(found?.attributes) ? found.attributes : [];
      const matched = remoteAttributes.some(
        (item) =>
          String(item.product_attribute_id || item.attribute_id || item.id || "") === String(attribute.attribute_id) &&
          String(item.value || "") === String(attribute.value)
      );
      if (matched) return true;
      return remoteAttributes.some((item) => String(item.value || "") === String(attribute.value));
    });
    const priceOk = Number(found?.price) === Number(row.price);
    const qtyOk = Number(found?.quantity) === Number(row.quantity);
    checks.variants.push({
      sku: row.sku,
      found: Boolean(found),
      giniVariantId: found?.id != null ? String(found.id) : "",
      colorOk,
      priceOk,
      qtyOk,
      imagePresent,
      imageUnverified: Boolean(found) && !imagePresent,
    });
  }
  const variantsOk = checks.variants.every((row) => row.found && row.colorOk && row.priceOk && row.qtyOk && row.imagePresent);
  const ok =
    checks.parentId &&
    checks.parentSku &&
    checks.hidden &&
    checks.variantCount &&
    checks.parentPrice &&
    checks.parentQuantity &&
    variantsOk;
  return {
    ok,
    parent,
    variants,
    checks,
    reason: ok ? "verified" : "readback_mismatch",
  };
}

async function createRemoteVariants(credentials, remoteId, payload, imageFiles, merchantId) {
  assertOperationalCreateAllowed(variantCreateSkus({ payload }), "");
  await assertGiniSkuWritesAllowed(merchantId, variantCreateSkus({ payload }));
  return giniSaveProductVariants(
    { ...credentials, timeoutMs: 20000 },
    remoteId,
    {
      fields: variantSaveFields(payload.variants.variants),
      files: imageFiles.map((image, index) => ({
        field: `variants[${index}][image]`,
        bytes: image.bytes,
        filename: image.filename,
        contentType: image.contentType,
      })),
    }
  );
}

async function finishVerified(preview, attempt, remoteId, evidence) {
  await recordStage(attempt, "verified_success", {
    requestStatus: "verified_success",
    remoteProductId: remoteId,
    verificationResult: "verified",
    verificationEvidence: evidence,
    finished: true,
  });
  preview.status = "verified_success";
  preview.remoteProductId = remoteId;
  await preview.save();
  const payloadBySku = new Map(
    (preview.createPayload?.variants?.variants || []).map((row) => [String(row.sku || ""), row])
  );
  const identityVariants = (evidence.checks?.variants || []).map((row) => {
    const source = payloadBySku.get(String(row.sku || "")) || {};
    return {
      brownstoreVariantId: source.variantId || "",
      brownstoreSizeId: source.sizeId || "",
      giniVariantId: row.giniVariantId,
      sku: row.sku,
      colorKey: source.colorKey || "",
      mappedColor: source.mappedColor || source.attributes?.[0]?.value || "",
      sizeKey: source.sizeKey || "",
      mappedSize: source.mappedSize || "",
    };
  });
  await GiniProductIdentity.findOneAndUpdate(
    { merchantId: preview.merchantId, brownstoreProductId: preview.brownstoreProductId },
    { $set: { variants: identityVariants, giniProductId: remoteId } }
  );
}

export async function confirmGiniSyncOneCreateVariants(input = {}, administrator = {}, options = {}) {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeCreateOneParent !== true) {
    fail("Confirm that exactly one parent product will be created.", 400, "confirmation_required");
  }
  if (input.acknowledgeReviewedVariants !== true) {
    fail("Confirm that only the reviewed variants will be created.", 400, "confirmation_required");
  }
  if (input.acknowledgeHidden !== true) fail("Confirm that the parent will remain Hidden throughout the process.", 400, "confirmation_required");
  if (input.acknowledgeVariantPayload !== true) {
    fail("Confirm that the variant SKUs, images, prices, and quantities are correct.", 400, "confirmation_required");
  }
  if (input.acknowledgeNoUpdateOrDelete !== true) {
    fail("Confirm that no existing Gini products will be changed or deleted.", 400, "confirmation_required");
  }

  let preview = await GiniSyncOnePreview.findById(input.previewId);
  if (!preview) fail("Create preview was not found.", 404, "missing_preview");
  if (preview.operation !== "create_variants") fail("This preview is not a variant create preview.", 409, "wrong_operation");
  if (preview.consumedAt) fail("This preview was already used.", 409, "duplicate_submission");
  if (preview.expiresAt.getTime() <= Date.now()) fail("This preview has expired. Generate a new preview.", 409, "expired_preview");
  if (preview.status !== "ready_for_confirmation") fail("This preview is not ready for confirmation.", 409, "preview_not_ready");

  const lockOwner = String(options.lockOwner || giniSyncOneLockOwner(preview.brownstoreProductId));
  const writeLock = await acquireGiniProductWriteLock({
    merchantId: preview.merchantId,
    brownstoreProductId: preview.brownstoreProductId,
    sku: preview.sku,
    owner: lockOwner,
    jobId: options.jobId || "",
  });
  let claimedPreview = preview;
  try {
  claimedPreview = await claimReadyGiniPreview(preview._id);
  preview = claimedPreview;
  const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
  await assertRejectedAdoptionWriteAllowed(preview.merchantId, {
    productId: preview.brownstoreProductId,
    sku: preview.sku,
    remoteGiniId: preview.remoteGiniId || "",
  });
  const rebuilt = await previewCreateVariantsFromSource(
    preview.brownstoreProductId,
    administrator,
    { securityStock: preview.securityStock, idempotencyKey: preview.idempotencyKey },
    { persist: false }
  );
  if (rebuilt.remoteIdentity?.lookupFailed) {
    await expireGiniPreviewAfterLookupFailure(claimedPreview);
    fail("Remote SKU lookup failed. Creation is blocked. Generate a new preview after revalidation.", 409, "lookup_failed");
  }
  if (!rebuilt.remoteIdentity?.confirmedAbsent) fail("The parent SKU is not confirmed absent from Gini.", 409, "sku_not_absent");
  await assertGiniSkuWritesAllowed(preview.merchantId, [preview.sku, ...(preview.variantSkus || [])]);
  const unresolvedParent = await findUnresolvedCreateEvidence(preview.merchantId, preview.sku);
  if (unresolvedParent) {
    fail(
      "A prior uncertain, creating, or queued create exists for this SKU. An absent remote SKU is not sufficient authorization to retry.",
      409,
      "uncertain_create_requires_reconciliation"
    );
  }
  assertOperationalCreateAllowed(variantCreateSkus(preview), preview.merchantId);
  if (rebuilt.blocked) fail("Create validation failed. Generate a new preview.", 409, "validation_failed");
  if (rebuilt.fingerprint !== preview.fingerprint) {
    fail("The create preview is no longer current. Generate a new preview.", 409, "preview_changed");
  }
  if (rebuilt.noRuleApplies && input.acknowledgeNoCommissionRule !== true) {
    fail("Acknowledge the 0% commission before creating this product.", 400, "no_rule_acknowledgment_required");
  }
  if (rebuilt.requiresBrandReview && input.acknowledgeBrandOmitted !== true) {
    fail("Review and acknowledge that the optional Gini brand will be omitted.", 400, "brand_review_required");
  }
  if (input.acknowledgeSecurityStock !== true) {
    fail("Confirm the reviewed security stock value.", 400, "security_stock_acknowledgment_required");
  }

  const credentials = await resolveGiniCredentials();
  const existing = await lookupSku(credentials, preview.sku);
  if (existing.exact.length || existing.normalized.length) {
    fail("The SKU already exists in Gini. Creation stopped.", 409, "duplicate_sku_conflict");
  }
  assertOperationalCreateAllowed([...variantCreateSkus(preview), ...variantCreateSkus(rebuilt)], preview.merchantId);

  await acquireCreateLock(preview.merchantId, preview.sku, String(preview._id), preview.idempotencyKey, lockOwner);
  claimedPreview.consumedAt = new Date();
  claimedPreview.status = "creating_parent";
  await claimedPreview.save();
  preview.consumedAt = claimedPreview.consumedAt;
  preview.status = claimedPreview.status;

  const payload = preview.createPayload || preview.payload;
  assertOperationalCreateAllowed(variantCreateSkus({ sku: preview.sku, payload, createPayload: payload }), preview.merchantId);
  const images = { images: rebuilt.imageFiles || [] };
  const attempt = await GiniSyncOneAttempt.create({
    merchantId: preview.merchantId,
    brownstoreProductId: preview.brownstoreProductId,
    sku: preview.sku,
    previewId: String(preview._id),
    operation: "create_variants",
    idempotencyKey: preview.idempotencyKey,
    previewTimestamp: preview.createdAt,
    approvedFields: parentCreateFields(payload.parent).map(([key]) => key),
    before: {},
    after: payload,
    requestStatus: "creating_parent",
    stage: "creating_parent",
    stages: [{ stage: "creating_parent", at: new Date() }],
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    startedAt: new Date(),
  });

  try {
    let remoteId = "";
    try {
      await assertGiniSkuWritesAllowed(preview.merchantId, variantCreateSkus(preview));
      const created = await giniCreateProduct(
        { ...credentials, timeoutMs: 20000 },
        {
          fields: parentCreateFields(payload.parent),
          files: images.images.map((image, index) => ({
            field: `images[${index}]`,
            bytes: image.bytes,
            filename: image.filename,
            contentType: image.contentType,
          })),
          idempotencyKey: preview.idempotencyKey,
        }
      );
      remoteId = String(created.json?.data?.id || "");
    } catch (err) {
      const duplicate = err.httpStatus === 422 && /sku|unique|already/i.test(err.details?.upstream || err.message || "");
      if (duplicate) {
        await recordStage(attempt, "duplicate_sku_conflict", {
          requestStatus: "duplicate_sku_conflict",
          verificationResult: "duplicate_sku_conflict",
          errorMessage: "Gini rejected the SKU as a duplicate. The SKU was not renamed and no existing product was updated.",
          finished: true,
        });
        preview.status = attempt.requestStatus;
        await preview.save();
        return variantCreateResult(attempt, { verified: false });
      }
      const timedOut = isUncertainGiniWrite(err);
      if (timedOut) {
        let found = null;
        try {
          found = await lookupSku(credentials, preview.sku);
        } catch {
          found = null;
        }
        if (found?.exact?.length === 1) {
          remoteId = String(found.exact[0].id);
          await persistParentIdentity(preview, remoteId, attempt._id);
          const parentCheck = await verifyParent(credentials, remoteId, payload.parent);
          await recordStage(attempt, parentCheck.ok ? "parent_verified" : "reconciliation_required", {
            requestStatus: parentCheck.ok ? "parent_verified" : "reconciliation_required",
            remoteProductId: remoteId,
            verificationResult: parentCheck.ok ? "parent_verified_after_timeout" : parentCheck.reason,
            errorMessage: parentCheck.ok
              ? "Parent creation timed out, then the Hidden parent was reconciled. Resume variant creation explicitly."
              : "Parent creation timed out and the remote parent could not be fully verified.",
            finished: true,
          });
          preview.status = attempt.requestStatus;
          preview.remoteProductId = remoteId;
          await preview.save();
          return variantCreateResult(attempt, {
            verified: false,
            resumeRequired: true,
            remoteProductId: remoteId,
          });
        }
        await recordStage(attempt, "reconciliation_required", {
          requestStatus: "reconciliation_required",
          verificationResult: "uncertain_timeout",
          errorMessage: "Parent creation timed out and the remote state is not yet known. Do not retry until reconciliation completes.",
          finished: true,
        });
        preview.status = attempt.requestStatus;
        await preview.save();
        return variantCreateResult(attempt, { verified: false, resumeRequired: true });
      }
      await recordStage(attempt, "failed", {
        requestStatus: "failed",
        verificationResult: "create_failed",
        errorMessage: sanitizeGiniText(err.message),
        finished: true,
      });
      preview.status = "failed";
      await preview.save();
      throw err;
    }

    if (!remoteId) {
      await recordStage(attempt, "reconciliation_required", {
        requestStatus: "reconciliation_required",
        verificationResult: "missing_remote_id",
        errorMessage: "Parent creation returned no product ID.",
        finished: true,
      });
      preview.status = attempt.requestStatus;
      await preview.save();
      return variantCreateResult(attempt, { verified: false });
    }

    await persistParentIdentity(preview, remoteId, attempt._id);
    const parentCheck = await verifyParent(credentials, remoteId, payload.parent);
    if (!parentCheck.ok) {
      await recordStage(attempt, "reconciliation_required", {
        requestStatus: "reconciliation_required",
        remoteProductId: remoteId,
        verificationResult: parentCheck.reason,
        errorMessage: "The created parent was re-read, but identity, SKU, or Hidden visibility did not match.",
        finished: true,
      });
      preview.status = attempt.requestStatus;
      preview.remoteProductId = remoteId;
      await preview.save();
      return variantCreateResult(attempt, { verified: false, remoteProductId: remoteId });
    }
    await recordStage(attempt, "parent_verified", {
      requestStatus: "parent_verified",
      remoteProductId: remoteId,
      verificationResult: "parent_verified",
    });

    return completeVariantCreation({ credentials, preview, attempt, remoteId, payload, images });
  } finally {
    await releaseGiniCreateLock({ merchantId: preview.merchantId, sku: preview.sku, owner: lockOwner });
  }
  } finally {
    await releaseGiniPreviewClaim(claimedPreview);
    if (writeLock?.created !== false) {
      await releaseGiniProductWriteLock({
        merchantId: preview.merchantId,
        brownstoreProductId: preview.brownstoreProductId,
        owner: lockOwner,
      });
    }
  }
}

async function completeVariantCreation({ credentials, preview, attempt, remoteId, payload, images }) {
  const identity = await GiniProductIdentity.findOne({
    merchantId: preview.merchantId,
    brownstoreProductId: preview.brownstoreProductId,
  }).lean();
  if (!identity || String(identity.giniProductId) !== String(remoteId) || identity.sku !== preview.sku) {
    fail("Variant creation is blocked because the parent identity is not the newly created product.", 409, "identity_mismatch");
  }
  const parentCheck = await verifyParent(credentials, remoteId, payload.parent);
  if (!parentCheck.ok || !parentCheck.hidden) {
    await recordStage(attempt, "reconciliation_required", {
      requestStatus: "reconciliation_required",
      remoteProductId: remoteId,
      verificationResult: parentCheck.reason || "parent_not_hidden",
      errorMessage: "The parent is not a verified Hidden product belonging to this create.",
      finished: true,
    });
    preview.status = attempt.requestStatus;
    await preview.save();
    return variantCreateResult(attempt, { verified: false, remoteProductId: remoteId });
  }

  await recordStage(attempt, "creating_variants", { requestStatus: "creating_variants", remoteProductId: remoteId });
  try {
    await createRemoteVariants(credentials, remoteId, payload, images.images, preview.merchantId);
  } catch (err) {
    const timedOut = isUncertainGiniWrite(err);
    let remoteVariants = [];
    try {
      remoteVariants = await readVariants(credentials, remoteId);
    } catch {
      remoteVariants = null;
    }
    if (timedOut && Array.isArray(remoteVariants)) {
      const expected = payload.variants.variants.map((row) => row.sku);
      const foundSkus = remoteVariants.map((row) => String(row.sku || ""));
      const allPresent = expected.every((sku) => foundSkus.includes(sku));
      if (allPresent) {
        await recordStage(attempt, "verifying_variants", { requestStatus: "verifying_variants", remoteProductId: remoteId });
        const evidence = await verifyCreatedVariants(credentials, remoteId, payload);
        if (evidence.ok) {
          await finishVerified(preview, attempt, remoteId, evidence);
          return variantCreateResult(attempt, {
            status: "verified_success",
            verified: true,
            remoteProductId: remoteId,
            evidence,
            payload,
          });
        }
      }
    }
    const stage = Array.isArray(remoteVariants) && remoteVariants.length ? "partial_failure" : timedOut ? "reconciliation_required" : "partial_failure";
    await recordStage(attempt, stage, {
      requestStatus: stage,
      remoteProductId: remoteId,
      verificationResult: timedOut ? "variant_timeout" : "variant_create_failed",
      errorMessage: sanitizeGiniText(err.message || "Variant creation failed. The Hidden parent was preserved."),
      verificationEvidence: { remoteVariantCount: Array.isArray(remoteVariants) ? remoteVariants.length : null },
      finished: true,
    });
    preview.status = attempt.requestStatus;
    preview.remoteProductId = remoteId;
    await preview.save();
    return variantCreateResult(attempt, {
      verified: false,
      resumeRequired: true,
      remoteProductId: remoteId,
      payload,
    });
  }

  await recordStage(attempt, "verifying_variants", { requestStatus: "verifying_variants", remoteProductId: remoteId });
  const evidence = await verifyCreatedVariants(credentials, remoteId, payload);
  if (!evidence.ok) {
    await recordStage(attempt, "partial_failure", {
      requestStatus: "partial_failure",
      remoteProductId: remoteId,
      verificationResult: evidence.reason,
      verificationEvidence: evidence,
      errorMessage: "Variants were saved, but read-back verification did not match the approved payload.",
      finished: true,
    });
    preview.status = attempt.requestStatus;
    preview.remoteProductId = remoteId;
    await preview.save();
    return variantCreateResult(attempt, {
      verified: false,
      resumeRequired: true,
      remoteProductId: remoteId,
      evidence,
      payload,
    });
  }
  await finishVerified(preview, attempt, remoteId, evidence);
  return variantCreateResult(attempt, {
    status: "verified_success",
    verified: true,
    remoteProductId: remoteId,
    evidence,
    payload,
  });
}

export async function resumeGiniSyncOneCreateVariants(input = {}, administrator = {}, options = {}) {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to resume.", 400, "confirmation_required");
  if (input.acknowledgeResumeSameParent !== true) {
    fail("Confirm that only variants of the newly created Hidden parent will be resumed.", 400, "confirmation_required");
  }
  const attempt = await GiniSyncOneAttempt.findById(input.attemptId);
  if (!attempt) fail("Create attempt was not found.", 404, "missing_attempt");
  if (attempt.operation !== "create_variants") fail("This attempt is not a variant create.", 409, "wrong_operation");
  if (!["parent_verified", "partial_failure", "reconciliation_required"].includes(attempt.requestStatus)) {
    fail("This attempt is not waiting for variant recovery.", 409, "resume_not_allowed");
  }
  const preview = await GiniSyncOnePreview.findById(attempt.previewId);
  if (!preview) fail("Create preview was not found.", 404, "missing_preview");
  const identity = await GiniProductIdentity.findOne({
    merchantId: attempt.merchantId,
    brownstoreProductId: attempt.brownstoreProductId,
  }).lean();
  if (!identity?.giniProductId) {
    fail("Resume is blocked until the newly created parent identity is known.", 409, "missing_parent_identity");
  }
  if (attempt.remoteProductId && String(attempt.remoteProductId) !== String(identity.giniProductId)) {
    fail("Resume is blocked because the stored parent identity does not match.", 409, "identity_mismatch");
  }

  const rebuilt = await previewCreateVariantsFromSource(
    preview.brownstoreProductId,
    administrator,
    { securityStock: preview.securityStock, idempotencyKey: preview.idempotencyKey },
    { persist: false }
  );
  if (rebuilt.blocked && rebuilt.checks.some((check) => !check.ok && !["parent_sku_absent", "variant_sku_lookup", "local_sku_conflicts"].includes(check.id))) {
    fail("Mappings or source data changed. Resume is blocked.", 409, "validation_failed");
  }

  const credentials = await resolveGiniCredentials();
  const remoteId = String(identity.giniProductId);
  const parent = await readParent(credentials, remoteId);
  if (!parent || String(parent.sku || "") !== preview.sku || !hiddenValue(parent.is_visible)) {
    fail("Resume is blocked because the remote parent is missing, mismatched, or no longer Hidden.", 409, "parent_not_recoverable");
  }
  if (String(parent.id) !== remoteId) fail("Resume is blocked because the remote parent ID does not match.", 409, "identity_mismatch");
  assertOperationalCreateAllowed(variantCreateSkus(preview), preview.merchantId);
  await assertGiniSkuWritesAllowed(preview.merchantId, variantCreateSkus(preview));

  const lockOwner = String(options.lockOwner || giniSyncOneLockOwner(preview.brownstoreProductId));
  const writeLock = await acquireGiniProductWriteLock({
    merchantId: preview.merchantId,
    brownstoreProductId: preview.brownstoreProductId,
    sku: preview.sku,
    owner: lockOwner,
    jobId: options.jobId || "",
  });
  try {
  const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
  await assertRejectedAdoptionWriteAllowed(preview.merchantId, {
    productId: preview.brownstoreProductId,
    sku: preview.sku,
    remoteGiniId: identity.giniProductId || "",
  });
  await acquireCreateLock(preview.merchantId, preview.sku, String(preview._id), preview.idempotencyKey, lockOwner);
    const existingVariants = await readVariants(credentials, remoteId);
    const expected = (preview.createPayload || preview.payload).variants.variants;
    const unexpected = existingVariants.filter((row) => !expected.some((item) => item.sku === String(row.sku || "")));
    if (unexpected.length) {
      fail("Resume is blocked because the parent already has unrelated variants.", 409, "unrelated_variants");
    }
    const missing = expected.filter((row) => !existingVariants.some((item) => String(item.sku || "") === row.sku));
    const images = await downloadVariantImages(
      expected.map((row) => ({ image: row.image.sourceUrl, variantId: row.variantId, colorKey: row.colorKey }))
    );
    if (!images.ok) fail("Variant images could not be revalidated.", 409, images.reason || "invalid_image");

    if (!missing.length) {
      await recordStage(attempt, "verifying_variants", { requestStatus: "verifying_variants", remoteProductId: remoteId });
      const evidence = await verifyCreatedVariants(credentials, remoteId, preview.createPayload || preview.payload);
      if (!evidence.ok) {
        await recordStage(attempt, "partial_failure", {
          requestStatus: "partial_failure",
          remoteProductId: remoteId,
          verificationResult: evidence.reason,
          verificationEvidence: evidence,
          finished: true,
        });
        return variantCreateResult(attempt, { verified: false, remoteProductId: remoteId, evidence });
      }
      await finishVerified(preview, attempt, remoteId, evidence);
      return variantCreateResult(attempt, {
        status: "verified_success",
        verified: true,
        remoteProductId: remoteId,
        evidence,
      });
    }

    if (existingVariants.length) {
      fail("Partial remote variants require manual review before any further write.", 409, "partial_variants_present");
    }

    return completeVariantCreation({
      credentials,
      preview,
      attempt,
      remoteId,
      payload: preview.createPayload || preview.payload,
      images,
    });
  } finally {
    await releaseGiniCreateLock({ merchantId: preview.merchantId, sku: preview.sku, owner: lockOwner });
    if (writeLock?.created !== false) {
      await releaseGiniProductWriteLock({
        merchantId: preview.merchantId,
        brownstoreProductId: preview.brownstoreProductId,
        owner: lockOwner,
      });
    }
  }
}

export { PARENT_TEMP_QUANTITY, VARIANT_SKU_COVERAGE_NOTE };
