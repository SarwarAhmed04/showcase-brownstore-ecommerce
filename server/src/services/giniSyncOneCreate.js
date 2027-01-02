import crypto from "node:crypto";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import { GiniSyncOnePreview } from "../models/GiniSyncOnePreview.js";
import { GiniVariantSku } from "../models/GiniVariantSku.js";
import { downloadGiniSourceImage, productImageUrls } from "../utils/giniImageDownload.js";
import { collectProductSkuEntries } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { GiniClientError, giniCreateProduct, giniGetProduct, giniListProductBrands, giniListProducts } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { giniSyncOneLockOwner, verifyGiniSyncOneRemote } from "./giniSyncOne.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { acquireGiniCreateLock, releaseGiniCreateLock } from "./giniCreateLock.js";
import {
  assertOperationalCreateAllowed,
  findUnresolvedCreateEvidence,
  isAnyOperationallyExcludedSku,
  isOperationallyExcludedSku,
} from "./giniOperationalExclusions.js";
import { assertGiniSkuWriteAllowed } from "./giniUnresolvedWriteLock.js";
import {
  claimReadyGiniPreview,
  expireGiniPreviewAfterLookupFailure,
  isUncertainGiniWrite,
  releaseGiniPreviewClaim,
  withGiniReadRetry,
} from "../utils/giniRetry.js";

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SECURITY_STOCK = 1;

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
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

function publicAttempt(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    merchantId: row.merchantId,
    brownstoreProductId: row.brownstoreProductId,
    remoteProductId: row.remoteProductId || "",
    sku: row.sku || "",
    previewId: row.previewId || "",
    operation: row.operation || "create_new",
    previewTimestamp: row.previewTimestamp,
    approvedFields: row.approvedFields || [],
    before: row.before || {},
    after: row.after || {},
    verificationEvidence: row.verificationEvidence || {},
    requestStatus: row.requestStatus,
    verificationResult: row.verificationResult || "",
    errorMessage: row.errorMessage || "",
    administratorId: row.administratorId || "",
    administratorEmail: row.administratorEmail || "",
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
  };
}

function sourceBrandName(product) {
  const brand = product?.brand;
  if (!brand) return "";
  if (typeof brand === "string") return brand.trim();
  return String(brand.name?.en || brand.name || brand.en || "").trim();
}

async function localSkuConflicts(merchantId, sku, productId) {
  const key = normalizeGiniSku(sku);
  const [identity, variantSku, auditVariant, priorCreate] = await Promise.all([
    GiniProductIdentity.findOne({ merchantId, sku }).lean(),
    GiniVariantSku.findOne({
      merchantId,
      $or: [{ approvedSku: sku }, { candidateSku: sku }, { approvedSku: key }, { candidateSku: key }],
    }).lean(),
    GiniCatalogAuditProduct.findOne({
      merchantId,
      variantSkus: { $in: [sku, key] },
    }).lean(),
    GiniSyncOneAttempt.findOne({
      merchantId,
      sku,
      operation: "create_new",
      requestStatus: { $in: ["verified_success", "creating", "uncertain_outcome", "accepted_or_queued"] },
    }).lean(),
  ]);
  const conflicts = [];
  if (identity && identity.brownstoreProductId === String(productId)) conflicts.push("already_created");
  if (identity && identity.brownstoreProductId !== String(productId)) conflicts.push("local_identity_sku");
  if (variantSku && String(variantSku.productId) !== String(productId)) conflicts.push("local_variant_sku");
  if (auditVariant) conflicts.push("audit_variant_sku");
  if (priorCreate && priorCreate.brownstoreProductId === String(productId) && priorCreate.requestStatus === "verified_success") {
    conflicts.push("already_created");
  }
  if (priorCreate && ["uncertain_outcome", "creating", "accepted_or_queued"].includes(priorCreate.requestStatus)) {
    conflicts.push("uncertain_create_requires_reconciliation");
  }
  const unresolved = await findUnresolvedCreateEvidence(merchantId, sku);
  if (unresolved) conflicts.push("uncertain_create_requires_reconciliation");
  if (isOperationallyExcludedSku(sku)) conflicts.push("operational_sku_excluded");
  return {
    conflicts,
    identity,
    priorCreate,
    variantSkuUnverified: true,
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

async function loadCreateImages(product) {
  const urls = productImageUrls(product);
  if (!urls.length) return { ok: false, reason: "missing_image", images: [] };
  const images = [];
  for (const [index, url] of urls.entries()) {
    try {
      const file = await downloadGiniSourceImage(url);
      images.push({
        index,
        sourceUrl: url,
        filename: `image-${index}.${file.ext}`,
        contentType: file.contentType,
        size: file.size,
        cover: index === 0,
        bytes: file.bytes,
      });
    } catch (err) {
      return { ok: false, reason: err.code || "invalid_image", images: [] };
    }
  }
  return { ok: true, reason: "", images };
}

function createChecks(local, extras) {
  const checks = [...(local.checks || [])];
  const add = (id, ok, reason = "") => checks.push({ id, ok: Boolean(ok), reason: ok ? "" : reason });
  add("title", Boolean(extras.title), "missing_title");
  add("description", Boolean(extras.description) && extras.wordCount <= 1000, extras.description ? "description_too_long" : "missing_description");
  add("images", extras.imagesOk, extras.imageReason || "missing_image");
  add("security_stock", Number.isInteger(extras.securityStock) && extras.securityStock >= 0, "invalid_security_stock");
  add("sku_absent", extras.confirmedAbsent, extras.absentReason || "sku_not_confirmed_absent");
  add("local_sku_conflicts", extras.localConflicts.length === 0, extras.localConflicts[0] || "local_sku_conflict");
  add("hidden_default", true, "");
  return checks;
}

async function loadSourceProduct(productId) {
  const { Product } = await import("../models/Product.js");
  return Product.findById(productId).lean();
}

async function previewCreateFromVerified(verified, administrator, options, { persist = true } = {}) {
  const { assertRejectedAdoptionWriteAllowed } = await import("./giniAdoptionCompletionReview.js");
  await assertRejectedAdoptionWriteAllowed(verified.merchant?.merchantId, {
    productId: verified.product?.productId,
    sku: verified.sku,
    remoteGiniId: verified.remoteIdentity?.giniProductId || "",
  });
  const source = await loadSourceProduct(verified.product.productId);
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
  if (verified.taxonomy?.giniCategoryId) {
    try {
      brand = await resolveBrand(credentials, verified.taxonomy.giniCategoryId, brandName);
    } catch (err) {
      brand = { matched: false, omitted: true, reason: err.code || "brand_lookup_failed", brand: null };
    }
  }
  const images = await loadCreateImages(source);
  const local = await localSkuConflicts(verified.merchant.merchantId, verified.sku, verified.product.productId);
  if (source && isAnyOperationallyExcludedSku(collectProductSkuEntries(source).map((entry) => entry.raw))) {
    local.conflicts.push("operational_sku_excluded");
  }
  const confirmedAbsent = Boolean(verified.remoteIdentity?.confirmedAbsent) && !verified.remoteIdentity?.lookupFailed;
  const checks = createChecks(verified, {
    title: outgoingName.value,
    description: outgoingDescription.value,
    wordCount: wordCount(outgoingDescription.value),
    imagesOk: images.ok,
    imageReason: images.reason,
    securityStock,
    confirmedAbsent,
    absentReason: verified.remoteIdentity?.lookupFailed
      ? "lookup_failed"
      : verified.remoteIdentity?.status || "sku_not_confirmed_absent",
    localConflicts: local.conflicts,
  });
  const blocked = checks.some((check) => !check.ok) || verified.blocked;
  const payloadSummary = {
    name: outgoingName.value,
    description: outgoingDescription.value,
    sku: verified.sku,
    price: verified.pricing.finalPrice,
    quantity: verified.stock,
    security_stock: securityStock,
    category_id: verified.taxonomy.giniCategoryId || "",
    subcategory_id: verified.taxonomy.giniSubcategoryId || "",
    product_brand_id: brand.brand?.id || null,
    is_visible: 0,
    is_used: 0,
    is_gini_partner: 0,
    allow_multiple_addons: 0,
    images: images.images.map((image) => ({
      field: `images[${image.index}]`,
      filename: image.filename,
      contentType: image.contentType,
      size: image.size,
      cover: image.cover,
      sourceUrl: image.sourceUrl,
    })),
  };
  const fingerprint = fingerprintOf({
    merchantId: verified.merchant.merchantId,
    productId: verified.product.productId,
    sku: verified.sku,
    payload: payloadSummary,
    brand: brand.brand?.id || "",
    imageSizes: images.images.map((image) => image.size),
    finalPrice: verified.pricing.finalPrice,
    stock: verified.stock,
  });
  const idempotencyKey = persist ? crypto.randomUUID() : options.idempotencyKey || "";
  const responseBase = {
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
    status: blocked ? "preview_only" : "ready_for_confirmation",
    blocked,
    operation: "create_new",
    merchant: verified.merchant,
    taxonomy: verified.taxonomy,
    collection: verified.collection,
    vendor: verified.vendor,
    product: {
      ...verified.product,
      sourceNames: nameMap,
      sourceDescriptions: descriptionMap,
      sourceBrand: brandName,
    },
    checks,
    pricing: verified.pricing,
    noRuleApplies: verified.noRuleApplies,
    requiresNoRuleAcknowledgment: verified.requiresNoRuleAcknowledgment,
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
    images: payloadSummary.images,
    payload: payloadSummary,
    createsProduct: true,
    visibilityHidden: true,
    confirmation: {
      merchantId: verified.merchant.merchantId,
      merchantName: verified.merchant.merchantName,
      brownstoreProductId: verified.product.productId,
      sku: verified.sku,
      price: payloadSummary.price,
      quantity: payloadSummary.quantity,
      imageCount: payloadSummary.images.length,
      hidden: true,
      noExistingUpdateOrDelete: true,
    },
  };
  if (!persist) return { ...responseBase, fingerprint, imageFiles: images.images };
  const preview = await GiniSyncOnePreview.create({
    merchantId: verified.merchant.merchantId,
    brownstoreProductId: verified.product.productId,
    remoteProductId: "",
    sku: verified.sku,
    fingerprint,
    status: blocked ? "preview_only" : "ready_for_confirmation",
    operation: "create_new",
    idempotencyKey,
    securityStock,
    payload: payloadSummary,
    createPayload: payloadSummary,
    comparison: [],
    localValidation: { checks, blocked, pricing: verified.pricing },
    remoteIdentity: verified.remoteIdentity,
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
    createdBy: String(administrator.id || ""),
  });
  const attempt = await GiniSyncOneAttempt.create({
    merchantId: verified.merchant.merchantId,
    brownstoreProductId: verified.product.productId,
    remoteProductId: "",
    sku: verified.sku,
    previewId: String(preview._id),
    operation: "create_new",
    idempotencyKey,
    previewTimestamp: preview.createdAt,
    approvedFields: [],
    before: {},
    after: payloadSummary,
    requestStatus: blocked ? "preview_only" : "ready_for_confirmation",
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

export async function previewGiniSyncOneCreateFromRequest(productId, administrator, options) {
  return previewCreateFromVerified(await verifyGiniSyncOneRemote(productId), administrator, options);
}

async function lookupSku(credentials, sku) {
  const listed = await withGiniReadRetry(() => giniListProducts({ ...credentials, timeoutMs: 15000 }, { sku, per_page: 5 }));
  if (!Array.isArray(listed.json?.data) && !Array.isArray(listed.json)) {
    fail("The Gini SKU lookup returned an incomplete response.", 502, "lookup_failed");
  }
  const rows = Array.isArray(listed.json?.data) ? listed.json.data : listed.json;
  return rows.filter((row) => String(row?.sku || "") === sku);
}

async function readCreated(credentials, productId) {
  const result = await withGiniReadRetry(() => giniGetProduct({ ...credentials, timeoutMs: 15000 }, productId));
  return result.json?.data || null;
}

function imagesPresent(detail) {
  return Boolean(detail?.image || (Array.isArray(detail?.images) && detail.images.length));
}

async function verifyCreated(credentials, productId, payload) {
  const detail = await readCreated(credentials, productId);
  if (!detail) return { ok: false, pendingImages: false, detail: null, reason: "readback_missing" };
  const idOk = String(detail.id || "") === String(productId);
  const skuOk = String(detail.sku || "") === String(payload.sku);
  const titleOk = String(detail.name || "") === String(payload.name);
  const priceOk = Number(detail.price) === Number(payload.price);
  const qtyOk = Number(detail.quantity) === Number(payload.quantity);
  const categoryOk = String(detail.category_id || "") === String(payload.category_id);
  const subcategoryOk = String(detail.subcategory_id || "") === String(payload.subcategory_id);
  const hiddenOk = detail.is_visible === 0 || detail.is_visible === false || detail.is_visible === "0";
  const imagesOk = imagesPresent(detail);
  const coreOk = idOk && skuOk && titleOk && priceOk && qtyOk && categoryOk && subcategoryOk && hiddenOk;
  return {
    ok: coreOk && imagesOk,
    pendingImages: coreOk && !imagesOk,
    detail,
    reason: coreOk ? (imagesOk ? "verified" : "images_pending") : "readback_mismatch",
  };
}

async function acquireCreateLock(merchantId, sku, previewId, idempotencyKey, owner = "") {
  return acquireGiniCreateLock({ merchantId, sku, previewId, idempotencyKey, owner });
}

export async function confirmGiniSyncOneCreate(input = {}, administrator = {}, options = {}) {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeCreateOne !== true) fail("Confirm that exactly one new Gini product will be created.", 400, "confirmation_required");
  if (input.acknowledgeSkuPriceStockImages !== true) {
    fail("Confirm that the SKU, price, stock, and images are correct.", 400, "confirmation_required");
  }
  if (input.acknowledgeHidden !== true) fail("Confirm that the product will initially be Hidden.", 400, "confirmation_required");
  if (input.acknowledgeNoUpdateOrDelete !== true) {
    fail("Confirm that no existing Gini products will be updated or deleted.", 400, "confirmation_required");
  }

  let preview = await GiniSyncOnePreview.findById(input.previewId);
  if (!preview) fail("Create preview was not found.", 404, "missing_preview");
  if (preview.operation !== "create_new") fail("This preview is not a create preview.", 409, "wrong_operation");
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
  const verified = await verifyGiniSyncOneRemote(preview.brownstoreProductId);
  if (verified.remoteIdentity?.lookupFailed) {
    await expireGiniPreviewAfterLookupFailure(claimedPreview);
    fail(
      "Remote SKU lookup failed. Creation is blocked. Generate a new preview after revalidation.",
      409,
      verified.remoteIdentity.reason === "rate_limited" ? "rate_limited" : "lookup_failed"
    );
  }
  if (!verified.remoteIdentity?.confirmedAbsent) fail("The SKU is not confirmed absent from Gini.", 409, "sku_not_absent");
  await assertGiniSkuWriteAllowed(preview.merchantId, preview.sku);
  const unresolvedCreate = await findUnresolvedCreateEvidence(preview.merchantId, preview.sku);
  if (unresolvedCreate) {
    fail(
      "A prior uncertain, creating, or queued create exists for this SKU. An absent remote SKU is not sufficient authorization to retry.",
      409,
      "uncertain_create_requires_reconciliation"
    );
  }
  const sourceProduct = await loadSourceProduct(preview.brownstoreProductId);
  assertOperationalCreateAllowed(
    [preview.sku, ...(sourceProduct ? collectProductSkuEntries(sourceProduct).map((entry) => entry.raw) : [])],
    preview.merchantId
  );
  if (verified.blocked) fail("Local validation failed. Generate a new preview.", 409, "validation_failed");
  if (verified.noRuleApplies && input.acknowledgeNoCommissionRule !== true) {
    fail("Acknowledge the 0% commission before creating this product.", 400, "no_rule_acknowledgment_required");
  }

  const rebuilt = await previewCreateFromVerified(
    verified,
    administrator,
    { securityStock: preview.securityStock, idempotencyKey: preview.idempotencyKey },
    { persist: false }
  );
  if (rebuilt.blocked) fail("Create validation failed. Generate a new preview.", 409, "validation_failed");
  if (rebuilt.fingerprint !== preview.fingerprint) {
    fail("The create preview is no longer current. Generate a new preview.", 409, "preview_changed");
  }
  if (rebuilt.requiresBrandReview && input.acknowledgeBrandOmitted !== true) {
    fail("Review and acknowledge that the optional Gini brand will be omitted.", 400, "brand_review_required");
  }
  if (input.acknowledgeSecurityStock !== true) {
    fail("Confirm the reviewed security stock value.", 400, "security_stock_acknowledgment_required");
  }

  const images = { ok: rebuilt.imageFiles?.length > 0, images: rebuilt.imageFiles || [] };
  if (!images.ok) fail("A valid product image is required.", 409, "invalid_image");

  const credentials = await resolveGiniCredentials();
  const existing = await lookupSku(credentials, preview.sku);
  if (existing.length) fail("The SKU already exists in Gini. Creation stopped.", 409, "duplicate_sku_conflict");
  assertOperationalCreateAllowed(
    [preview.sku, ...(sourceProduct ? collectProductSkuEntries(sourceProduct).map((entry) => entry.raw) : [])],
    preview.merchantId
  );

  await acquireCreateLock(preview.merchantId, preview.sku, String(preview._id), preview.idempotencyKey, lockOwner);
  claimedPreview.consumedAt = new Date();
  claimedPreview.status = "creating";
  await claimedPreview.save();
  preview.consumedAt = claimedPreview.consumedAt;
  preview.status = claimedPreview.status;

  const payload = preview.createPayload || preview.payload;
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

  const attempt = await GiniSyncOneAttempt.create({
    merchantId: preview.merchantId,
    brownstoreProductId: preview.brownstoreProductId,
    sku: preview.sku,
    previewId: String(preview._id),
    operation: "create_new",
    idempotencyKey: preview.idempotencyKey,
    previewTimestamp: preview.createdAt,
    approvedFields: fields.map(([key]) => key).concat(images.images.map((image) => `images[${image.index}]`)),
    before: {},
    after: payload,
    requestStatus: "creating",
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    startedAt: new Date(),
  });

  try {
    let created;
    try {
      await assertGiniSkuWriteAllowed(preview.merchantId, preview.sku);
      created = await giniCreateProduct(
        { ...credentials, timeoutMs: 20000 },
        {
          fields,
          files: images.images.map((image) => ({
            field: `images[${image.index}]`,
            bytes: image.bytes,
            filename: image.filename,
            contentType: image.contentType,
          })),
          idempotencyKey: preview.idempotencyKey,
        }
      );
    } catch (err) {
      const duplicate = err.httpStatus === 422 && /sku|unique|already/i.test(err.details?.upstream || err.message || "");
      if (duplicate) {
        attempt.requestStatus = "duplicate_sku_conflict";
        attempt.verificationResult = "duplicate_sku_conflict";
        attempt.errorMessage = "Gini rejected the SKU as a duplicate. The SKU was not renamed and no existing product was updated.";
        attempt.finishedAt = new Date();
        await attempt.save();
        claimedPreview.status = attempt.requestStatus;
        await claimedPreview.save();
        preview.status = claimedPreview.status;
        return { status: attempt.requestStatus, verified: false, retried: false, attempt: publicAttempt(attempt) };
      }
      const timedOut = isUncertainGiniWrite(err);
      if (timedOut) {
        const found = await lookupSku(credentials, preview.sku).catch(() => null);
        if (found?.length === 1) {
          const readback = await verifyCreated(credentials, found[0].id, payload);
          attempt.remoteProductId = String(found[0].id);
          attempt.requestStatus = readback.ok ? "verified_success" : readback.pendingImages ? "accepted_or_queued" : "uncertain_outcome";
          attempt.verificationResult = readback.ok ? "verified_after_timeout" : readback.reason;
          attempt.finishedAt = new Date();
          await attempt.save();
          if (readback.ok) {
            await GiniProductIdentity.findOneAndUpdate(
              { merchantId: preview.merchantId, brownstoreProductId: preview.brownstoreProductId },
              {
                merchantId: preview.merchantId,
                brownstoreProductId: preview.brownstoreProductId,
                giniProductId: String(found[0].id),
                sku: preview.sku,
                createdByAttemptId: String(attempt._id),
              },
              { upsert: true }
            );
          }
          claimedPreview.status = attempt.requestStatus;
          await claimedPreview.save();
          preview.status = claimedPreview.status;
          return {
            status: attempt.requestStatus,
            verified: readback.ok,
            retried: false,
            remoteProductId: attempt.remoteProductId,
            attempt: publicAttempt(attempt),
          };
        }
        attempt.requestStatus = "uncertain_outcome";
        attempt.verificationResult = err?.code === "edge_blocked" ? "uncertain_edge_blocked" : "uncertain_timeout";
        attempt.errorMessage = sanitizeGiniText(err.message);
        attempt.finishedAt = new Date();
        await attempt.save();
        claimedPreview.status = attempt.requestStatus;
        await claimedPreview.save();
        preview.status = claimedPreview.status;
        return { status: attempt.requestStatus, verified: false, retried: false, attempt: publicAttempt(attempt) };
      }
      attempt.requestStatus = "failed";
      attempt.verificationResult = "create_failed";
      attempt.errorMessage = sanitizeGiniText(err.message);
      attempt.finishedAt = new Date();
      await attempt.save();
      claimedPreview.status = "failed";
      await claimedPreview.save();
      preview.status = claimedPreview.status;
      err.syncOneAttemptId = String(attempt._id);
      err.syncOnePreviewId = String(preview._id);
      throw err;
    }

    const remoteId = String(created.json?.data?.id || "");
    attempt.remoteProductId = remoteId;
    attempt.requestStatus = "accepted_or_queued";
    attempt.verificationResult = created.idempotencyReplayed ? "idempotency_replayed" : "accepted";
    await attempt.save();

    const readback = remoteId ? await verifyCreated(credentials, remoteId, payload) : { ok: false, pendingImages: false, reason: "missing_remote_id" };
    if (readback.ok) {
      attempt.requestStatus = "verified_success";
      attempt.verificationResult = "verified";
      attempt.after = {
        price: readback.detail.price,
        quantity: readback.detail.quantity,
        visibility: readback.detail.is_visible,
      };
      attempt.verificationEvidence = {
        after: attempt.after,
        hidden: readback.detail.is_visible === 0 || readback.detail.is_visible === false || readback.detail.is_visible === "0",
      };
    } else if (readback.pendingImages) {
      attempt.requestStatus = "accepted_or_queued";
      attempt.verificationResult = "images_pending";
    } else {
      attempt.requestStatus = "failed";
      attempt.verificationResult = readback.reason;
      attempt.errorMessage = "The created product was re-read, but the verified values did not match the approved payload.";
    }
    attempt.finishedAt = new Date();
    await attempt.save();
    claimedPreview.status = attempt.requestStatus;
    await claimedPreview.save();
    preview.status = claimedPreview.status;
    if (remoteId && attempt.requestStatus === "verified_success") {
      await GiniProductIdentity.findOneAndUpdate(
        { merchantId: preview.merchantId, brownstoreProductId: preview.brownstoreProductId },
        {
          merchantId: preview.merchantId,
          brownstoreProductId: preview.brownstoreProductId,
          giniProductId: remoteId,
          sku: preview.sku,
          createdByAttemptId: String(attempt._id),
        },
        { upsert: true }
      );
    }
    return {
      status: attempt.requestStatus,
      verified: attempt.requestStatus === "verified_success",
      retried: false,
      remoteProductId: remoteId,
      attempt: publicAttempt(attempt),
    };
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

export { IDEMPOTENCY_TTL_MS };
