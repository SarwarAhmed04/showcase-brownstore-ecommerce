import crypto from "node:crypto";
import mongoose from "mongoose";
import { Product } from "../models/Product.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import { GiniSyncOnePreview } from "../models/GiniSyncOnePreview.js";
import { loadGiniCommissionRules, previewGiniProductPrice, previewGiniVariantPrices } from "../utils/giniPricing.js";
import { effectiveParentSku, productAvailability } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku, productDisplayName } from "../utils/giniSkuMatch.js";
import {
  classifyProductShape,
  isSupportedVariantShape,
  planProductVariants,
  validateGiniSku,
  variantShapeRequiresColor,
  variantShapeRequiresSize,
} from "../utils/giniVariantPlan.js";
import { plannedSourceRows } from "../utils/giniVariantRows.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { GiniClientError, giniGetProduct, giniListProducts, giniPatchProductStock } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { compareRemoteCategoryMapping, evaluateGiniCollectionEligibility } from "./giniCollectionMapping.js";
import { evaluateGiniVendorEligibility } from "./giniVendorMapping.js";
import { loadEligibilityContext } from "./giniVariantMapping.js";
import { giniSyncOneLockOwner } from "./giniSyncOne.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { assertGiniSkuWriteAllowed } from "./giniUnresolvedWriteLock.js";
import { persistVerifiedSyncOneUpdate } from "./giniVerifiedPersistence.js";
import {
  claimReadyGiniPreview,
  expireGiniPreviewAfterLookupFailure,
  isUncertainGiniWrite,
  lookupFailureFields,
  releaseGiniPreviewClaim,
  withGiniReadRetry,
} from "../utils/giniRetry.js";
import { collectVariantImageIntegrity, compareVariantImageIntegrity } from "../utils/giniImageIntegrity.js";
import {
  listAllGiniProductVariants,
  parentDerivedFromVariants,
  remoteParentDerivedFromVariants,
  remoteVariantColor,
  remoteVariantSize,
  resolveExistingVariantIdentities,
} from "./giniVariantIdentity.js";

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const APPROVED_FIELDS = ["variant.price", "variant.quantity"];
const VARIANT_QTY_MAX = 10000;
const updateLocks = new Set();

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function asInt(value) {
  const amount = Number(value);
  return Number.isInteger(amount) ? amount : null;
}

function asMoney(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(amount) : null;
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
    operation: row.operation || "update_variants",
    requestStatus: row.requestStatus,
    verificationResult: row.verificationResult || "",
    verificationEvidence: row.verificationEvidence || {},
    errorMessage: row.errorMessage || "",
    before: row.before || {},
    after: row.after || {},
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before syncing a product.", 409, "not_connected");
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

async function loadSourceProduct(productId) {
  const id = String(productId || "").trim();
  if (!id) fail("Select exactly one BrownStore product.", 400, "missing_product");
  const product = mongoose.isValidObjectId(id)
    ? await Product.findById(id).lean()
    : await Product.findOne({ $or: [{ ibsherId: id }, { itemCode: id }, { sku: id }] }).lean();
  if (!product) fail("BrownStore product was not found.", 404, "missing_product");
  return product;
}

async function latestAudit(merchantId, sku, productId) {
  const job = await GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).lean();
  if (!job?._id) return null;
  const key = normalizeGiniSku(sku);
  const rows = await GiniCatalogAuditProduct.find({
    merchantId,
    auditId: String(job._id),
    $or: [{ skuNormalized: key }, { brownstoreProductId: String(productId) }],
  })
    .limit(4)
    .lean();
  return rows[0] || null;
}

function colorRowsFromPlan(plan, context, variantPricing) {
  const rows = [];
  for (const row of plannedSourceRows(plan)) {
    const mapping = context.colorByKey?.get(row.colorKey) || null;
    const sizeMapping = context.sizeByKey?.get(row.sizeKey) || null;
    const mappedValue = mapping?.status === "active" ? String(mapping.giniColorValue || "") : "";
    const mappedSize = sizeMapping?.status === "active" ? String(sizeMapping.giniSizeValue || "") : "";
    const approved = context.skuByIdentity.get(`${plan.productId}:${row.variantId}:${row.sizeId}`);
    const approvedSku = String(approved?.approvedSku || "").trim();
    const priced =
      variantPricing.rows.find((item) => item.variantId === row.variantId && item.sizeId === row.sizeId) ||
      variantPricing.rows.find((item) => item.variantId === row.variantId) ||
      {};
    rows.push({
      variantId: row.variantId,
      sizeId: row.sizeId,
      colorKey: row.colorKey,
      sizeKey: row.sizeKey,
      sizeLabel: row.sizeLabel,
      sourceColor: row.colorLabels,
      mappedColor: mappedValue,
      mappedSize,
      mappingStatus: mapping?.status || "unmapped",
      sizeMappingStatus: sizeMapping?.status || "unmapped",
      approvedSku,
      skuApproved: approved?.status === "approved" && Boolean(approvedSku) && validateGiniSku(approvedSku).ok,
      stock: row.stock,
      image: row.image,
      sourcePrice: priced.sourcePrice ?? null,
      finalPrice: priced.finalPrice ?? null,
      commissionPercentage: priced.commissionPercentage ?? null,
      winningRule: priced.winningRule || null,
      priceReview: Boolean(priced.priceReview),
    });
  }
  return rows;
}

export async function validateGiniSyncOneVariantUpdate(productId) {
  const merchant = await currentMerchant();
  const product = await loadSourceProduct(productId);
  const sku = effectiveParentSku(product);
  const shape = classifyProductShape(product);
  const availability = productAvailability(product);
  const rules = await loadGiniCommissionRules({ activeOnly: true });
  const pricing = previewGiniProductPrice(product, rules);
  const context = await loadEligibilityContext(merchant.merchantId);
  const plan = planProductVariants(product, { assignments: context.assignments, skus: context.skuByIdentity });
  const variantPricing = previewGiniVariantPrices(product, plan, rules);
  const rows = colorRowsFromPlan(plan, context, variantPricing);
  const identity = await GiniProductIdentity.findOne({
    merchantId: merchant.merchantId,
    brownstoreProductId: String(product._id),
  }).lean();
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
  add("parent_identity", Boolean(identity?.giniProductId), "missing_parent_identity");
  add("variant_count", rows.length >= 2, variantShapeRequiresSize(shape) ? "insufficient_variants" : "insufficient_colors");
  add(
    "source_identity",
    rows.every((row) => row.variantId && (!variantShapeRequiresSize(shape) || row.sizeId)),
    "missing_source_id"
  );
  if (variantShapeRequiresColor(shape)) {
    add(
      "color_mapping",
      rows.every((row) => row.mappingStatus === "active" && row.mappedColor),
      rows.find((row) => row.mappingStatus === "stale") ? "stale_color_mapping" : "unmapped_color"
    );
  }
  if (variantShapeRequiresSize(shape)) {
    add(
      "size_mapping",
      rows.every((row) => row.sizeMappingStatus === "active" && row.mappedSize),
      rows.find((row) => row.sizeMappingStatus === "stale") ? "stale_size_mapping" : "unmapped_size"
    );
  }
  add("approved_variant_skus", rows.every((row) => row.skuApproved), "variant_sku_not_approved");
  add(
    "variant_stock",
    rows.every((row) => Number.isInteger(row.stock) && row.stock >= 0 && row.stock <= VARIANT_QTY_MAX),
    "invalid_variant_stock"
  );
  add("variant_prices", rows.every((row) => Number(row.finalPrice) > 0 && !row.priceReview), "invalid_variant_price");
  add(
    "duplicate_variant_skus",
    new Set(rows.map((row) => normalizeGiniSku(row.approvedSku)).filter(Boolean)).size === rows.length,
    "duplicate_variant_sku"
  );

  const blocked = checks.some((check) => !check.ok);
  const derived = parentDerivedFromVariants(rows);
  return {
    merchant,
    product: {
      productId: String(product._id),
      name: productDisplayName(product),
      sku,
    },
    sku,
    identity,
    rows,
    pricing,
    variantPricing,
    derived,
    checks,
    blocked,
    collection,
    noRuleApplies: Boolean(pricing.noRuleApplies),
    requiresNoRuleAcknowledgment: Boolean(pricing.noRuleApplies),
    shape,
  };
}

async function readRemoteParent(credentials, productId) {
  const result = await withGiniReadRetry(() => giniGetProduct({ ...credentials, timeoutMs: 15000 }, productId));
  return result.json?.data || null;
}

export async function verifyGiniSyncOneVariantUpdateRemote(productId) {
  const local = await validateGiniSyncOneVariantUpdate(productId);
  const credentials = await resolveGiniCredentials();
  const identity = local.identity;
  if (!identity?.giniProductId) {
    return {
      ...local,
      remoteIdentity: {
        verified: false,
        status: "missing_parent_identity",
        reason: "missing_parent_identity",
        operatingMode: "blocked",
        remoteProductId: "",
        remoteSku: "",
      },
      remoteDetail: null,
      remoteVariants: [],
      resolution: { ok: false, blockers: ["missing_parent_identity"], rows: [] },
    };
  }

  let listed;
  try {
    listed = await withGiniReadRetry(() =>
      giniListProducts({ ...credentials, timeoutMs: 15000 }, { sku: local.sku, per_page: 5 })
    );
  } catch (err) {
    return {
      ...local,
      remoteIdentity: {
        verified: false,
        lookupFailed: true,
        status: "lookup_failed",
        reason: err.code || "lookup_failed",
        operatingMode: "blocked",
        remoteProductId: identity.giniProductId,
        remoteSku: "",
        ...lookupFailureFields(err),
      },
      remoteDetail: null,
      remoteVariants: [],
      resolution: { ok: false, blockers: ["failed_remote_lookup"], rows: [] },
    };
  }
  const matches = (Array.isArray(listed.json?.data) ? listed.json.data : []).filter((row) => String(row?.sku || "") === local.sku);
  if (matches.length !== 1) {
    return {
      ...local,
      remoteIdentity: {
        verified: false,
        status: matches.length > 1 ? "ambiguous" : "missing",
        reason: matches.length > 1 ? "ambiguous_remote_match" : "missing_remote_product",
        operatingMode: "blocked",
        remoteProductId: identity.giniProductId,
        remoteSku: "",
      },
      remoteDetail: null,
      remoteVariants: [],
      resolution: { ok: false, blockers: [matches.length > 1 ? "parent_identity_ambiguous" : "missing_remote_product"], rows: [] },
    };
  }
  if (String(matches[0].id) !== String(identity.giniProductId)) {
    return {
      ...local,
      remoteIdentity: {
        verified: false,
        status: "mismatch",
        reason: "parent_identity_ambiguous",
        operatingMode: "blocked",
        remoteProductId: String(matches[0].id),
        remoteSku: matches[0].sku || "",
      },
      remoteDetail: null,
      remoteVariants: [],
      resolution: { ok: false, blockers: ["parent_identity_ambiguous"], rows: [] },
    };
  }

  let detail;
  let remoteVariants;
  try {
    detail = await readRemoteParent(credentials, identity.giniProductId);
    remoteVariants = await withGiniReadRetry(() => listAllGiniProductVariants(credentials, identity.giniProductId));
  } catch (err) {
    return {
      ...local,
      remoteIdentity: {
        verified: false,
        lookupFailed: true,
        status: "lookup_failed",
        reason: err.code || "lookup_failed",
        operatingMode: "blocked",
        remoteProductId: identity.giniProductId,
        remoteSku: local.sku,
        ...lookupFailureFields(err),
      },
      remoteDetail: null,
      remoteVariants: [],
      resolution: { ok: false, blockers: ["failed_remote_lookup"], rows: [] },
    };
  }

  const resolution = resolveExistingVariantIdentities({
    identity,
    parentSku: local.sku,
    remoteParent: detail,
    sourceRows: local.rows,
    remoteVariants,
    shape: local.shape,
  });
  const audit = await latestAudit(local.merchant.merchantId, local.sku, local.product.productId);
  const protectionStatus = audit?.protectionStatus === "protected" ? "protected" : "unknown";
  const verified = Boolean(detail) && resolution.ok && !local.blocked;
  return {
    ...local,
    blocked: local.blocked || !resolution.ok,
    checks: [
      ...local.checks,
      { id: "remote_identity", ok: resolution.ok, reason: resolution.ok ? "" : resolution.primaryBlocker },
    ],
    remoteIdentity: {
      verified,
      lookupFailed: false,
      status: verified ? "verified" : "blocked",
      reason: verified ? "" : resolution.primaryBlocker || local.checks.find((check) => !check.ok)?.reason || "blocked",
      operatingMode: verified ? "update_variants" : "blocked",
      merchantId: local.merchant.merchantId,
      merchantName: local.merchant.merchantName,
      remoteProductId: detail?.id != null ? String(detail.id) : identity.giniProductId,
      remoteSku: detail?.sku || "",
      remoteName: detail?.name || "",
      remoteVariants: remoteVariants.length,
      visibility: detail?.is_visible,
      protectionStatus,
      orderHistory: protectionStatus === "protected" ? "Protected" : "Unknown",
      identifiedByName: false,
    },
    remoteDetail: detail,
    remoteVariants,
    resolution,
  };
}

function comparisonFrom(verified) {
  const remote = verified.remoteDetail;
  const derived = verified.derived;
  const remoteDerived = remoteParentDerivedFromVariants(verified.resolution.rows);
  const categoryCheck = compareRemoteCategoryMapping({
    remoteAvailable: Boolean(remote),
    remoteCategoryId: remote?.category_id ?? remote?.category?.id,
    remoteSubcategoryId: remote?.subcategory_id ?? remote?.subcategory?.id,
    mappedCategoryId: verified.collection?.giniCategoryId,
    mappedSubcategoryId: verified.collection?.giniSubcategoryId,
  });
  return [
    { field: "parentName", current: remote?.name ?? null, proposed: verified.product.name, writable: false, preserved: true },
    { field: "sku", current: remote?.sku ?? null, proposed: verified.sku, writable: false, preserved: true },
    { field: "giniProductId", current: remote?.id ?? null, proposed: remote?.id ?? null, writable: false, preserved: true },
    { field: "variantCount", current: verified.remoteVariants.length, proposed: verified.resolution.rows.length, writable: false, preserved: true },
    { field: "parentPrice", current: remote?.price ?? remoteDerived.price, proposed: derived.price, writable: false },
    { field: "parentQuantity", current: remote?.quantity ?? remoteDerived.quantity, proposed: derived.quantity, writable: false },
    { field: "securityStock", current: remote?.security_stock ?? null, proposed: remote?.security_stock ?? null, writable: false, preserved: true },
    { field: "visibility", current: remote?.is_visible ?? null, proposed: remote?.is_visible ?? null, writable: false, preserved: true },
    {
      field: "category",
      current: remote?.category_id ?? null,
      proposed: remote?.category_id ?? null,
      mapped: verified.collection?.giniCategoryId || null,
      writable: false,
      preserved: true,
      changed: categoryCheck.state === "mismatch" && categoryCheck.categoryMatch === false,
      verification: categoryCheck.state,
    },
    {
      field: "subcategory",
      current: remote?.subcategory_id ?? null,
      proposed: remote?.subcategory_id ?? null,
      mapped: verified.collection?.giniSubcategoryId || null,
      writable: false,
      preserved: true,
      changed: categoryCheck.state === "mismatch" && categoryCheck.subcategoryMatch === false,
      verification: categoryCheck.state,
    },
  ];
}

function preservedIdCheck(beforeValue, afterValue) {
  if (beforeValue == null || beforeValue === "" || afterValue == null || afterValue === "") return "unavailable";
  return String(beforeValue) === String(afterValue) ? "verified" : "changed";
}

function previewFingerprint(verified) {
  return fingerprintOf({
    merchantId: verified.merchant.merchantId,
    productId: verified.product.productId,
    sku: verified.sku,
    parentId: verified.remoteIdentity.remoteProductId,
    collectionRevision: verified.collection?.revision || 0,
    collectionCategoryId: verified.collection?.giniCategoryId || "",
    collectionSubcategoryId: verified.collection?.giniSubcategoryId || "",
    visibility: verified.remoteDetail?.is_visible ?? null,
    securityStock: verified.remoteDetail?.security_stock ?? null,
    variants: verified.resolution.rows.map((row) => ({
      variantId: row.variantId,
      sizeId: row.sizeId,
      giniVariantId: row.giniVariantId,
      sku: row.giniSku,
      mappedColor: row.mappedColor,
      mappedSize: row.mappedSize,
      currentPrice: row.currentPrice,
      currentQuantity: row.currentQuantity,
      proposedPrice: row.proposedPrice,
      proposedQuantity: row.proposedQuantity,
      image: row.image,
    })),
  });
}

export async function previewGiniSyncOneUpdateVariants(productId, administrator = {}) {
  const verified = await verifyGiniSyncOneVariantUpdateRemote(productId);
  const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
  await assertRejectedAdoptionWriteAllowed(verified.merchant?.merchantId, {
    productId,
    sku: verified.sku,
    remoteGiniId: verified.remoteIdentity?.giniProductId || "",
  });
  const upToDate = verified.resolution.ok && verified.resolution.rows.every((row) => !row.changed);
  const blocked = verified.blocked || !verified.remoteIdentity.verified;
  const payload = {
    variants: verified.resolution.rows
      .filter((row) => row.changed)
      .map((row) => ({
        variant_id: Number(row.giniVariantId),
        price: row.proposedPrice,
        quantity: row.proposedQuantity,
        sku: row.giniSku,
      })),
  };
  const fingerprint = previewFingerprint(verified);
  const expiresAt = new Date(Date.now() + PREVIEW_TTL_MS);
  const status = blocked ? "preview_only" : upToDate ? "up_to_date" : "ready_for_confirmation";
  const preview = await GiniSyncOnePreview.create({
    merchantId: verified.merchant.merchantId,
    brownstoreProductId: verified.product.productId,
    remoteProductId: verified.remoteIdentity.remoteProductId,
    sku: verified.sku,
    fingerprint,
    status,
    payload,
    comparison: comparisonFrom(verified),
    localValidation: {
      checks: verified.checks,
      blocked,
      pricing: verified.pricing,
      rows: verified.resolution.rows,
    },
    remoteIdentity: verified.remoteIdentity,
    operation: "update_variants",
    expiresAt,
    createdBy: String(administrator.id || ""),
  });
  const attempt = await GiniSyncOneAttempt.create({
    merchantId: verified.merchant.merchantId,
    brownstoreProductId: verified.product.productId,
    remoteProductId: verified.remoteIdentity.remoteProductId,
    sku: verified.sku,
    previewId: String(preview._id),
    operation: "update_variants",
    previewTimestamp: preview.createdAt,
    approvedFields: [],
    before: {
      price: verified.remoteDetail?.price ?? null,
      quantity: verified.remoteDetail?.quantity ?? null,
      visibility: verified.remoteDetail?.is_visible ?? null,
      variants: verified.resolution.rows.map((row) => ({
        id: row.giniVariantId,
        sku: row.giniSku,
        price: row.currentPrice,
        quantity: row.currentQuantity,
        color: row.mappedColor,
        image: row.image,
      })),
    },
    after: {
      price: verified.derived.price,
      quantity: verified.derived.quantity,
      visibility: verified.remoteDetail?.is_visible ?? null,
      variants: verified.resolution.rows.map((row) => ({
        id: row.giniVariantId,
        sku: row.giniSku,
        price: row.proposedPrice,
        quantity: row.proposedQuantity,
      })),
    },
    requestStatus: blocked ? "preview_only" : upToDate ? "preview_only" : "ready_for_confirmation",
    verificationResult: blocked ? "blocked" : upToDate ? "up_to_date" : "preview_ready",
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    startedAt: new Date(),
    finishedAt: new Date(),
  });

  return {
    previewId: String(preview._id),
    expiresAt,
    status,
    blocked,
    upToDate,
    operation: "update_variants",
    merchant: verified.merchant,
    product: verified.product,
    checks: verified.checks,
    pricing: verified.pricing,
    noRuleApplies: verified.noRuleApplies,
    requiresNoRuleAcknowledgment: verified.requiresNoRuleAcknowledgment,
    remoteIdentity: verified.remoteIdentity,
    comparison: comparisonFrom(verified),
    remoteCategoryCheck: compareRemoteCategoryMapping({
      remoteAvailable: Boolean(verified.remoteDetail),
      remoteCategoryId: verified.remoteDetail?.category_id ?? verified.remoteDetail?.category?.id,
      remoteSubcategoryId: verified.remoteDetail?.subcategory_id ?? verified.remoteDetail?.subcategory?.id,
      mappedCategoryId: verified.collection?.giniCategoryId,
      mappedSubcategoryId: verified.collection?.giniSubcategoryId,
    }),
    payload,
    variants: verified.resolution.rows,
    approvedFields: APPROVED_FIELDS,
    visibilityUnchanged: true,
    createsProduct: false,
    blockers: verified.resolution.blockers,
    warnings: upToDate ? ["up_to_date"] : [],
    confirmation: {
      merchantId: verified.merchant.merchantId,
      merchantName: verified.merchant.merchantName,
      brownstoreProductId: verified.product.productId,
      brownstoreName: verified.product.name,
      remoteProductId: verified.remoteIdentity.remoteProductId,
      sku: verified.sku,
      variantCount: verified.resolution.rows.length,
      currentPrice: verified.remoteDetail?.price ?? null,
      proposedPrice: verified.derived.price,
      currentStock: verified.remoteDetail?.quantity ?? null,
      proposedStock: verified.derived.quantity,
      visibility: verified.remoteDetail?.is_visible ?? null,
      noNewProduct: true,
      visibilityUnchanged: true,
    },
    attempt: publicAttempt(attempt),
  };
}

async function loadFreshPreview(previewId) {
  const preview = await GiniSyncOnePreview.findById(previewId);
  if (!preview) fail("Update preview was not found.", 404, "missing_preview");
  if (preview.consumedAt) fail("This preview was already used.", 409, "duplicate_submission");
  if (preview.expiresAt.getTime() <= Date.now()) fail("This preview has expired. Generate a new preview.", 409, "expired_preview");
  if (preview.operation !== "update_variants") fail("This preview is not a variant update.", 409, "preview_not_ready");
  if (preview.status === "up_to_date") fail("This product is already up to date.", 409, "already_up_to_date");
  if (preview.status !== "ready_for_confirmation") fail("This preview is not ready for confirmation.", 409, "preview_not_ready");
  return preview;
}

async function readBackState(credentials, remoteProductId) {
  const parent = await readRemoteParent(credentials, remoteProductId);
  const variants = parent ? await withGiniReadRetry(() => listAllGiniProductVariants(credentials, remoteProductId)) : [];
  return { parent, variants };
}

function verifyUpdatedState(before, expectedRows, parent, variants, visibility) {
  if (!parent) return { ok: false, uncertain: true, reason: "readback_missing", checks: {} };
  const byId = new Map(variants.map((row) => [String(row.id), row]));
  const checks = {
    parentId: String(parent.id) === String(before.parentId),
    parentSku: String(parent.sku || "") === String(before.parentSku),
    variantCount: variants.length === expectedRows.length,
    visibility: parent.is_visible === visibility || String(parent.is_visible) === String(visibility),
    securityStock: Number(parent.security_stock) === Number(before.securityStock),
    category: preservedIdCheck(before.categoryId, parent.category_id ?? parent.category?.id) !== "changed",
    subcategory: preservedIdCheck(before.subcategoryId, parent.subcategory_id ?? parent.subcategory?.id) !== "changed",
    categoryVerification: preservedIdCheck(before.categoryId, parent.category_id ?? parent.category?.id),
    subcategoryVerification: preservedIdCheck(before.subcategoryId, parent.subcategory_id ?? parent.subcategory?.id),
    parentPrice: Number(parent.price) === Math.min(...expectedRows.map((row) => Number(row.proposedPrice))),
    parentQuantity: Number(parent.quantity) === expectedRows.reduce((sum, row) => sum + Number(row.proposedQuantity), 0),
    variants: expectedRows.map((row) => {
      const found = byId.get(String(row.giniVariantId));
      return {
        giniVariantId: row.giniVariantId,
        found: Boolean(found),
        idUnchanged: Boolean(found) && String(found.id) === String(row.giniVariantId),
        skuUnchanged: Boolean(found) && String(found.sku || "") === String(row.giniSku),
        colorUnchanged: Boolean(found) && (!row.mappedColor || remoteVariantColor(found) === String(row.mappedColor)),
        sizeUnchanged: Boolean(found) && (!row.mappedSize || remoteVariantSize(found) === String(row.mappedSize)),
        imageUnchanged: Boolean(found) && String(found.image || "") === String(row.image || ""),
        priceOk: Boolean(found) && asMoney(found.price) === asMoney(row.proposedPrice),
        quantityOk: Boolean(found) && asInt(found.quantity) === asInt(row.proposedQuantity),
      };
    }),
  };
  const variantsOk = checks.variants.every(
    (row) => row.found && row.idUnchanged && row.skuUnchanged && row.colorUnchanged && row.sizeUnchanged && row.imageUnchanged && row.priceOk && row.quantityOk
  );
  const preserved =
    checks.parentId &&
    checks.parentSku &&
    checks.variantCount &&
    checks.visibility &&
    checks.securityStock &&
    checks.category &&
    checks.subcategory;
  const pricesOk = checks.parentPrice && checks.parentQuantity && variantsOk;
  return {
    ok: preserved && pricesOk,
    uncertain: false,
    partial: preserved && !pricesOk,
    reason: preserved && pricesOk ? "verified" : preserved ? "partial_variant_mismatch" : "preservation_mismatch",
    checks,
    parent,
    variants,
  };
}

async function attachImageIntegrity(readback, beforeIntegrity, parent, variants) {
  const afterIntegrity = await collectVariantImageIntegrity(parent, variants);
  const imageIntegrity = compareVariantImageIntegrity(beforeIntegrity, afterIntegrity);
  const checks = { ...(readback.checks || {}), imageIntegrity };
  if (!imageIntegrity.complete) {
    return {
      ...readback,
      ok: false,
      uncertain: true,
      partial: Boolean(readback.ok || readback.partial),
      reason: "image_hash_unavailable",
      imageIntegrityStatus: "incomplete",
      checks,
      imageIntegrity,
    };
  }
  if (!imageIntegrity.ok) {
    return {
      ...readback,
      ok: false,
      partial: false,
      reason: "image_bytes_changed",
      imageIntegrityStatus: "mismatch",
      checks,
      imageIntegrity,
    };
  }
  return { ...readback, imageIntegrityStatus: "verified", checks, imageIntegrity };
}

function classifyWriteOutcome(readback, expectedRows) {
  if (!readback.parent) return "reconciliation_required";
  if (readback.ok) return "verified_success";
  const matched = (readback.checks?.variants || []).filter((row) => row.priceOk && row.quantityOk).length;
  if (matched > 0 && matched < expectedRows.length) return "partial_failure";
  if (readback.partial) return "partial_failure";
  return "reconciliation_required";
}

async function persistVerifiedVariantUpdateBaseline(preview, attempt) {
  if (attempt?.requestStatus !== "verified_success") {
    return { persisted: false, reason: "not_verified" };
  }
  return persistVerifiedSyncOneUpdate({
    merchantId: preview.merchantId,
    productId: preview.brownstoreProductId,
    remoteGiniId: preview.remoteProductId,
    sku: preview.sku,
    attemptId: String(attempt._id),
    action: "update_variants",
  });
}

export async function confirmGiniSyncOneUpdateVariants(input = {}, administrator = {}, options = {}) {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeNoCreate !== true) fail("Confirm that no new Gini product will be created.", 400, "confirmation_required");
  if (input.acknowledgeVisibilityUnchanged !== true) {
    fail("Confirm that visibility will remain unchanged.", 400, "confirmation_required");
  }
  if (input.acknowledgePreserveVariants !== true) {
    fail("Confirm that existing variants, images, and SKUs will be preserved.", 400, "confirmation_required");
  }

  let preview = await loadFreshPreview(input.previewId);
  const merchant = await currentMerchant();
  if (merchant.merchantId !== preview.merchantId) fail("Merchant isolation check failed.", 409, "merchant_mismatch");

  const lockKey = `${preview.merchantId}:${preview.brownstoreProductId}`;
  if (updateLocks.has(lockKey)) fail("An update for this product is already in progress.", 409, "concurrent_update");
  updateLocks.add(lockKey);
  const lockOwner = String(options.lockOwner || giniSyncOneLockOwner(preview.brownstoreProductId));
  let writeLock;
  let claimedPreview = preview;
  let attempt;
  try {
    const sending = await GiniSyncOneAttempt.findOne({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      requestStatus: "sending",
    }).lean();
    if (sending) fail("An update for this product is already in progress.", 409, "concurrent_update");
    writeLock = await acquireGiniProductWriteLock({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      sku: preview.sku,
      owner: lockOwner,
      jobId: options.jobId || "",
    });
    claimedPreview = await claimReadyGiniPreview(preview._id);
    preview = claimedPreview;
    const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
    await assertRejectedAdoptionWriteAllowed(preview.merchantId, {
      productId: preview.brownstoreProductId,
      sku: preview.sku,
      remoteGiniId: preview.remoteGiniId || preview.giniProductId || "",
    });
    await assertGiniSkuWriteAllowed(preview.merchantId, preview.sku);
    const verified = await verifyGiniSyncOneVariantUpdateRemote(preview.brownstoreProductId);
    if (verified.remoteIdentity?.lookupFailed) {
      await expireGiniPreviewAfterLookupFailure(claimedPreview);
      const lookupErr = new GiniClientError("Remote lookup failed. Generate a new preview after revalidation.", {
        status: 409,
        code: verified.remoteIdentity.reason === "rate_limited" ? "rate_limited" : "lookup_failed",
      });
      lookupErr.retryAfter = verified.remoteIdentity.retryAfter;
      lookupErr.retryAt = verified.remoteIdentity.retryAt;
      throw lookupErr;
    }
    if (verified.blocked || !verified.remoteIdentity.verified) {
      fail("Remote variant identity could not be revalidated.", 409, "identity_failed");
    }
    if (
      verified.remoteIdentity.remoteProductId !== preview.remoteProductId ||
      verified.sku !== preview.sku ||
      verified.remoteIdentity.remoteSku !== preview.sku
    ) {
      fail("Remote product identity changed after the preview.", 409, "identity_changed");
    }
    if (verified.noRuleApplies && input.acknowledgeNoCommissionRule !== true) {
      fail("Acknowledge the 0% commission before this update.", 400, "no_rule_acknowledgment_required");
    }
    const fingerprint = previewFingerprint(verified);
    if (fingerprint !== preview.fingerprint) {
      fail("The preview is no longer current. Generate a new preview.", 409, "preview_changed");
    }
    const changed = verified.resolution.rows.filter((row) => row.changed);
    if (!changed.length) fail("This product is already up to date.", 409, "already_up_to_date");
    const previewIds = (preview.payload?.variants || []).map((row) => String(row.variant_id)).sort().join(",");
    const liveIds = changed.map((row) => String(row.giniVariantId)).sort().join(",");
    if (previewIds !== liveIds) fail("The approved variant payload changed after the preview.", 409, "preview_changed");

    claimedPreview.consumedAt = new Date();
    claimedPreview.status = "sending";
    await claimedPreview.save();
    preview.consumedAt = claimedPreview.consumedAt;
    preview.status = claimedPreview.status;

    const before = {
      parentId: String(verified.remoteDetail.id),
      parentSku: verified.remoteDetail.sku,
      visibility: verified.remoteDetail.is_visible,
      securityStock: verified.remoteDetail.security_stock,
      categoryId: verified.remoteDetail.category_id,
      subcategoryId: verified.remoteDetail.subcategory_id,
      price: verified.remoteDetail.price,
      quantity: verified.remoteDetail.quantity,
      variants: verified.resolution.rows,
    };

    attempt = await GiniSyncOneAttempt.create({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      remoteProductId: preview.remoteProductId,
      sku: preview.sku,
      previewId: String(preview._id),
      operation: "update_variants",
      previewTimestamp: preview.createdAt,
      approvedFields: APPROVED_FIELDS,
      before,
      after: {
        price: verified.derived.price,
        quantity: verified.derived.quantity,
        visibility: verified.remoteDetail.is_visible,
        variants: changed,
      },
      requestStatus: "sending",
      administratorId: String(administrator.id || ""),
      administratorEmail: String(administrator.email || ""),
      startedAt: new Date(),
    });

    const credentials = await resolveGiniCredentials();
    const beforeIntegrity = await collectVariantImageIntegrity(verified.remoteDetail, verified.remoteVariants);
    attempt.before = { ...before, imageIntegrity: beforeIntegrity };
    await attempt.save();
    const applied = [];
    try {
      for (const row of changed) {
        const body = {
          variant_id: Number(row.giniVariantId),
          price: row.proposedPrice,
          quantity: row.proposedQuantity,
        };
        await assertGiniSkuWriteAllowed(preview.merchantId, preview.sku);
        if (row.giniSku || row.sku) await assertGiniSkuWriteAllowed(preview.merchantId, row.giniSku || row.sku);
        await giniPatchProductStock({ ...credentials, timeoutMs: 15000 }, preview.remoteProductId, body);
        applied.push(body);
      }
    } catch (err) {
      const timedOut = isUncertainGiniWrite(err);
      const state = await readBackState(credentials, preview.remoteProductId).catch(() => ({ parent: null, variants: [] }));
      const readback = await attachImageIntegrity(
        verifyUpdatedState(before, verified.resolution.rows, state.parent, state.variants, before.visibility),
        beforeIntegrity,
        state.parent,
        state.variants
      );
      const status = timedOut || applied.length ? classifyWriteOutcome(readback, verified.resolution.rows) : "failed";
      attempt.requestStatus = status === "verified_success" ? "verified_success" : status === "failed" ? "failed" : status;
      attempt.verificationResult = timedOut ? (readback.ok ? "verified_after_timeout" : "uncertain_timeout") : readback.reason;
      attempt.verificationEvidence = {
        checks: readback.checks,
        applied,
        imageIntegrity: readback.imageIntegrity,
        imageIntegrityStatus: readback.imageIntegrityStatus || (readback.imageIntegrity?.complete ? (readback.imageIntegrity?.ok ? "verified" : "mismatch") : "incomplete"),
        error: sanitizeGiniText(err.message),
      };
      attempt.errorMessage = sanitizeGiniText(err.message);
      attempt.finishedAt = new Date();
      if (state.parent) {
        attempt.after = {
          price: state.parent.price,
          quantity: state.parent.quantity,
          visibility: state.parent.is_visible,
          variants: state.variants,
        };
      }
      await attempt.save();
      claimedPreview.status = attempt.requestStatus;
      await claimedPreview.save();
      preview.status = claimedPreview.status;
      if (status === "failed") throw err;
      const persistence = await persistVerifiedVariantUpdateBaseline(preview, attempt);
      return {
        status: attempt.requestStatus,
        verified: attempt.requestStatus === "verified_success",
        retried: false,
        operation: "update_variants",
        remoteProductId: preview.remoteProductId,
        variantCount: verified.resolution.rows.length,
        evidence: attempt.verificationEvidence,
        persisted: persistence.persisted === true,
        persistence,
        attempt: publicAttempt(attempt),
      };
    }

    const state = await readBackState(credentials, preview.remoteProductId);
    const readback = await attachImageIntegrity(
      verifyUpdatedState(before, verified.resolution.rows, state.parent, state.variants, before.visibility),
      beforeIntegrity,
      state.parent,
      state.variants
    );
    if (readback.ok) {
      attempt.requestStatus = "verified_success";
      attempt.verificationResult = "verified";
    } else {
      attempt.requestStatus = classifyWriteOutcome(readback, verified.resolution.rows);
      attempt.verificationResult = readback.reason;
      attempt.errorMessage = "The remote variants were re-read, but the applied prices, quantities, or preserved fields did not match.";
    }
    attempt.verificationEvidence = {
      checks: readback.checks,
      applied,
      imageIntegrity: readback.imageIntegrity,
      imageIntegrityStatus: readback.imageIntegrityStatus || (readback.imageIntegrity?.complete ? (readback.imageIntegrity?.ok ? "verified" : "mismatch") : "incomplete"),
    };
    attempt.after = {
      price: state.parent?.price ?? null,
      quantity: state.parent?.quantity ?? null,
      visibility: state.parent?.is_visible ?? null,
      variants: state.variants,
    };
    attempt.finishedAt = new Date();
    await attempt.save();
    claimedPreview.status = attempt.requestStatus;
    await claimedPreview.save();
    preview.status = claimedPreview.status;
    const persistence = await persistVerifiedVariantUpdateBaseline(preview, attempt);
    return {
      status: attempt.requestStatus,
      verified: attempt.requestStatus === "verified_success",
      retried: false,
      operation: "update_variants",
      remoteProductId: preview.remoteProductId,
      variantCount: verified.resolution.rows.length,
      evidence: attempt.verificationEvidence,
      persisted: persistence.persisted === true,
      persistence,
      attempt: publicAttempt(attempt),
    };
  } catch (err) {
    if (attempt && attempt.requestStatus === "sending") {
      attempt.requestStatus = "failed";
      attempt.errorMessage = sanitizeGiniText(err.message);
      attempt.finishedAt = new Date();
      await attempt.save();
    }
    throw err;
  } finally {
    await releaseGiniPreviewClaim(claimedPreview);
    updateLocks.delete(lockKey);
    if (writeLock && writeLock.created !== false) {
      await releaseGiniProductWriteLock({
        merchantId: preview.merchantId,
        brownstoreProductId: preview.brownstoreProductId,
        owner: lockOwner,
      });
    }
  }
}

export function resetGiniSyncOneVariantUpdateLocks() {
  updateLocks.clear();
}
