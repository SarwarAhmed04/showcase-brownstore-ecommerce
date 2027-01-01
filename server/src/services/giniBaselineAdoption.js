import { GiniBaselineAdoption } from "../models/GiniBaselineAdoption.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniSyncOneAttempt } from "../models/GiniSyncOneAttempt.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import { GiniClientError } from "./giniClient.js";
import { verifyGiniSyncOneRemote } from "./giniSyncOne.js";
import { PRODUCT_SELECT, refreshAdoptionInspectionContext, sourceFingerprint } from "./giniFullSyncReadiness.js";
import { persistIdentityIfSafe, persistVerifiedSyncOneUpdate } from "./giniVerifiedPersistence.js";
import { acquireGiniProductWriteLock, releaseGiniProductWriteLock } from "./giniProductWriteLock.js";
import { assertGiniBaselineAdoptionAllowed } from "./giniBulkExecutionGate.js";
import { isOperationallyExcludedSku } from "./giniOperationalExclusions.js";
import { inspectCollectionMapping } from "./giniCollectionMapping.js";
import { evaluateProductVendorEligibility } from "./giniVendorMapping.js";
import { Product } from "../models/Product.js";
import { loadGiniCommissionRules, previewGiniProductPrice } from "../utils/giniPricing.js";
import {
  effectiveParentSku,
  productAvailability,
  productImage,
  productStock,
} from "../utils/giniSkuGroups.js";
import { productHasGenuineVariants } from "../utils/giniVariantPlan.js";
import { normalizeGiniSku, productDisplayName, vendorFromProduct } from "../utils/giniSkuMatch.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import {
  ADOPTION_EVIDENCE_VERSION,
  buildScopedAdoptionEvidence,
} from "./giniScopedAdoptionEvidence.js";

const PREVIEW_TTL_MS = 10 * 60 * 1000;
export const BASELINE_ADOPTION_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function fail(message, status = 400, code = "", details) {
  throw new GiniClientError(message, { status, code, details });
}

function asNumber(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function visibilityValue(value) {
  if (value == null || value === "") return null;
  if (value === true || value === 1 || value === "1") return 1;
  if (value === false || value === 0 || value === "0") return 0;
  return value;
}

function valuesMatch(left, right) {
  return asNumber(left) != null && asNumber(right) != null && Number(left) === Number(right);
}

function lockOwner(productId) {
  return `baseline_adopt:${String(productId || "")}`;
}

function publicAdoption(row) {
  if (!row) return null;
  return {
    previewId: String(row._id),
    merchantId: row.merchantId,
    brownstoreProductId: row.brownstoreProductId,
    sku: row.sku,
    giniProductId: row.giniProductId,
    remoteSku: row.remoteSku,
    localApprovedPrice: row.localApprovedPrice,
    localApprovedStock: row.localApprovedStock,
    remotePrice: row.remotePrice,
    remoteStock: row.remoteStock,
    remoteVisibility: row.remoteVisibility,
    proposedPrice: row.proposedPrice,
    proposedStock: row.proposedStock,
    result: row.result,
    blockers: row.blockers || [],
    blocked: row.result === "blocked" || row.status === "blocked",
    status: row.status,
    verifiedAt: row.verifiedAt,
    expiresAt: row.expiresAt,
    adoptedAt: row.adoptedAt,
    identityPersisted: row.identityPersisted === true,
    snapshotPersisted: row.snapshotPersisted === true,
    remoteWrites: 0,
    noRemoteWrite: true,
    fingerprint: row.fingerprint,
    evidence: row.evidence || {},
  };
}

function ownershipBlockersFromRows(identities, productId, remoteId, sku) {
  const blockers = [];
  const productKey = String(productId);
  const remoteKey = String(remoteId || "");
  const rows = Array.isArray(identities) ? identities : [];
  const byProduct = rows.find((row) => String(row.brownstoreProductId) === productKey) || null;
  const byRemote = remoteKey ? rows.find((row) => String(row.giniProductId) === remoteKey) || null : null;
  if (byProduct && remoteKey && String(byProduct.giniProductId) !== remoteKey) {
    blockers.push("identity_owned_by_product");
  }
  if (byRemote && String(byRemote.brownstoreProductId) !== productKey) {
    blockers.push("identity_owned_by_remote");
  }
  const skuKey = normalizeGiniSku(sku);
  if (skuKey) {
    const conflict = rows.find(
      (row) =>
        normalizeGiniSku(row.sku) === skuKey &&
        (String(row.brownstoreProductId) !== productKey || (remoteKey && String(row.giniProductId) !== remoteKey))
    );
    if (conflict) blockers.push("duplicate_sku_identity");
  }
  return { blockers, byProduct, byRemote };
}

async function ownershipBlockers(merchantId, productId, remoteId, sku) {
  const identities = await GiniProductIdentity.find({ merchantId }).select("brownstoreProductId giniProductId sku").lean();
  return ownershipBlockersFromRows(identities, productId, remoteId, sku);
}

let adoptionInspectionStats = emptyAdoptionInspectionStats();

function emptyAdoptionInspectionStats() {
  return {
    localValidations: 0,
    contextReuses: 0,
    contextReloads: 0,
    remoteGets: 0,
  };
}

export function adoptionInspectionPerformanceStats() {
  return { ...adoptionInspectionStats };
}

export function resetAdoptionInspectionPerformanceStats() {
  adoptionInspectionStats = emptyAdoptionInspectionStats();
}

function localizedText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value.trim();
  return String(value.en || value.ku || value.ar || "").trim();
}

async function currentAdoptionMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  return {
    merchantId,
    merchantName: String(stored?.merchantName || ""),
    connected: stored?.lastStatus === "connected" && stored?.lastAuthOk === true,
  };
}

function collectionEligibilityFromContext(product, context) {
  const collectionId = String(product?.collectionName?._id || product?.collectionId || "").trim();
  if (!collectionId) {
    return { eligible: false, blocked: true, reason: "missing_collection", review: "manual" };
  }
  if (!context?.merchantId) {
    return { eligible: false, blocked: true, reason: "not_connected" };
  }
  const mapping = context.eligibility?.collectionById?.get(collectionId) || null;
  if (!mapping || mapping.status === "cleared") {
    return { eligible: false, blocked: true, reason: "unmapped_collection" };
  }
  const source = context.brownCollections?.get?.(collectionId) || null;
  const inspected = inspectCollectionMapping(mapping, source, context.categorySnapshot);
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

function mappedTaxonomyFromContext(product, collection, context) {
  const snapshot = context?.categorySnapshot || null;
  const category = (snapshot?.categories || []).find((row) => String(row.id) === String(collection?.giniCategoryId || ""));
  const subcategory = (category?.subcategories || []).find(
    (row) => String(row.id) === String(collection?.giniSubcategoryId || "")
  );
  return {
    giniCategoryId: collection?.giniCategoryId || "",
    giniCategoryName: category?.name || "",
    giniSubcategoryId: collection?.giniSubcategoryId || "",
    giniSubcategoryName: subcategory?.name || "",
    brownCollectionId: String(product?.collectionName?._id || ""),
  };
}

async function validateAdoptionLocalProduct(product, merchant, context) {
  adoptionInspectionStats.localValidations += 1;
  const sku = effectiveParentSku(product);
  const availability = productAvailability(product);
  const stock = productStock(product);
  const image = productImage(product);
  const genuineVariants = productHasGenuineVariants(product);
  const rules = Array.isArray(context?.rules) ? context.rules : await loadGiniCommissionRules({ activeOnly: true });
  const pricing = previewGiniProductPrice(product, rules);
  const checks = [];
  const add = (id, ok, reason = "") => {
    checks.push({ id, ok: Boolean(ok), reason: ok ? "" : reason });
  };

  add("api_connection", merchant.connected, "not_connected");
  let vendor;
  try {
    vendor = evaluateProductVendorEligibility(product, context?.eligibility || {});
  } catch (err) {
    vendor = { eligible: false, reason: err.code || "vendor_mapping" };
  }
  add("vendor_mapping", vendor.eligible, vendor.reason || "vendor_mapping");

  let collection;
  try {
    collection = collectionEligibilityFromContext(product, context);
  } catch (err) {
    collection = { eligible: false, reason: err.code || "collection_mapping" };
  }
  add("collection_mapping", collection.eligible, collection.reason || "collection_mapping");
  add("availability", availability.available, "unavailable");
  add("sku", Boolean(sku), "missing_sku");
  add("price", !pricing.priceReview && Number(pricing.finalPrice) > 0, pricing.priceReviewReason || "invalid_price");
  add(
    "stock",
    Number.isInteger(Number(stock)) && Number(stock) >= 0 && Number(stock) <= 500000,
    "invalid_stock"
  );
  add("image", Boolean(image), "missing_image");
  add("simple_product", !genuineVariants, "genuine_variants");
  add("commission", !pricing.priceReview, pricing.priceReviewReason || "price_review");

  const vendorCard = vendorFromProduct(product);
  return {
    merchant,
    product: {
      productId: String(product._id),
      ibsherId: String(product.ibsherId || ""),
      name: productDisplayName(product),
      sku,
      itemCode: String(product.itemCode || ""),
      vendorId: vendorCard.vendorId,
      vendorName: vendorCard.vendorName,
      image,
      stock,
      available: availability.available,
      isActive: availability.isActive,
      description: localizedText(product?.overrides?.description || product.description),
      title: productDisplayName(product),
    },
    sku,
    stock: Number(stock),
    image,
    genuineVariants,
    vendor,
    collection,
    taxonomy: mappedTaxonomyFromContext(product, collection, context),
    pricing,
    noRuleApplies: Boolean(pricing.noRuleApplies),
    requiresNoRuleAcknowledgment: Boolean(pricing.noRuleApplies),
    checks,
    blocked: checks.some((check) => !check.ok),
    colorMappingRequired: false,
    sizeMappingRequired: false,
  };
}

export async function inspectGiniBaselineAdoption(productId, options = {}) {
  return inspectBaseline(productId, options);
}

async function inspectBaseline(productId, options = {}) {
  const merchant = await currentAdoptionMerchant();
  const merchantId = String(merchant.merchantId || "");
  if (!merchantId) fail("Test the Gini connection before baseline adoption.", 409, "not_connected");
  const product = await Product.findById(productId).select(PRODUCT_SELECT).lean();
  if (!product) fail("BrownStore product was not found.", 404, "missing_product");

  const previousStamp = options.previewContext?.adoptionBaseStamp || "";
  const context = merchantId
    ? await refreshAdoptionInspectionContext(merchantId, options.previewContext || null)
    : options.previewContext || {};
  if (options.contextHolder) options.contextHolder.previewContext = context;
  if (previousStamp && context.adoptionBaseStamp === previousStamp) adoptionInspectionStats.contextReuses += 1;
  else adoptionInspectionStats.contextReloads += 1;
  const startGeneration = Number(context.adoptionGeneration || 0);
  const startStamp = String(context.adoptionStamp || "");
  const startSource = sourceFingerprint(product);

  const local = await validateAdoptionLocalProduct(product, merchant, context);
  const blockers = [];
  if (!merchantId) blockers.push("not_connected");
  if (local.merchant?.connected !== true) blockers.push("not_connected");
  if (isOperationallyExcludedSku(local.sku)) blockers.push("operational_sku_excluded");
  if (local.genuineVariants) blockers.push("genuine_variants");
  for (const check of local.checks || []) {
    if (!check.ok) blockers.push(check.reason || check.id);
  }

  const liveSourceFingerprint = product ? sourceFingerprint(product) : "";

  let remote = null;
  if (local.sku && !isOperationallyExcludedSku(local.sku)) {
    remote = await verifyGiniSyncOneRemote(productId, { local, product });
    adoptionInspectionStats.remoteGets += Number(remote?.remoteGetCount || 0);
  }

  const remoteIdentity = remote?.remoteIdentity || {};
  const remoteDetail = remote?.remoteDetail || null;
  if (remoteIdentity.lookupFailed) blockers.push("failed_remote_lookup");
  else if (remoteIdentity.status === "ambiguous") blockers.push("ambiguous_remote_match");
  else if (remoteIdentity.status === "normalization_collision") blockers.push("normalization_collision");
  else if (remoteIdentity.verified !== true) blockers.push(remoteIdentity.reason || "remote_not_verified");
  if (remoteIdentity.merchantId && merchantId && String(remoteIdentity.merchantId) !== merchantId) {
    blockers.push("merchant_mismatch");
  }
  if (remoteDetail && String(remoteDetail.sku || "") !== String(local.sku || "")) {
    blockers.push("remote_sku_mismatch");
  }

  const remoteId = String(remoteIdentity.remoteProductId || remoteDetail?.id || "");
  const liveContext = merchantId
    ? await refreshAdoptionInspectionContext(merchantId, context)
    : context;
  if (options.contextHolder) options.contextHolder.previewContext = liveContext;
  const productAfter = await Product.findById(productId).select(PRODUCT_SELECT).lean();
  const dependenciesChanged =
    !productAfter ||
    liveContext.adoptionReliable !== true ||
    Number(liveContext.adoptionGeneration || 0) !== startGeneration ||
    String(liveContext.adoptionStamp || "") !== startStamp ||
    sourceFingerprint(productAfter) !== startSource;
  if (dependenciesChanged) {
    if (options.freshnessRetry === true) {
      blockers.push("adoption_context_changed");
    } else {
      return inspectBaseline(productId, {
        previewContext: liveContext,
        contextHolder: options.contextHolder,
        freshnessRetry: true,
      });
    }
  }
  const identityRows = liveContext.identities || context.identities || null;
  const ownership = merchantId
    ? identityRows
      ? ownershipBlockersFromRows(identityRows, local.product.productId, remoteId, local.sku)
      : await ownershipBlockers(merchantId, local.product.productId, remoteId, local.sku)
    : { blockers: ["not_connected"] };
  blockers.push(...ownership.blockers);

  const localApprovedPrice = asNumber(local.pricing?.finalPrice);
  const localApprovedStock = asNumber(local.stock);
  const remotePrice = asNumber(remoteDetail?.price);
  const remoteStock = asNumber(remoteDetail?.quantity);
  const remoteVisibility = visibilityValue(remoteDetail?.is_visible ?? remoteIdentity.visibility);
  const priceAndStockMatch =
    valuesMatch(localApprovedPrice, remotePrice) && valuesMatch(localApprovedStock, remoteStock);

  const uniqueBlockers = [...new Set(blockers.filter(Boolean))];
  let result = "blocked";
  if (!uniqueBlockers.length && remoteIdentity.verified === true && remoteId) {
    result = priceAndStockMatch ? "identity_and_snapshot" : "identity_only";
  }

  const verifiedAt = new Date();
  const remoteSku = String(remoteDetail?.sku || remoteIdentity.remoteSku || "");
  const scoped = buildScopedAdoptionEvidence({
    product: productAfter || product || { _id: local.product.productId },
    context: liveContext,
    merchantId,
    brownstoreProductId: String(local.product.productId),
    sku: String(local.sku || ""),
    sourceFingerprint: liveSourceFingerprint,
    localApprovedPrice,
    localApprovedStock,
    giniProductId: remoteId,
    remoteSku,
    remotePrice,
    remoteStock,
    remoteVisibility,
    result,
    blockers: uniqueBlockers,
  });
  const fingerprint = scoped.fingerprint;

  return {
    merchantId,
    brownstoreProductId: String(local.product.productId),
    sku: String(local.sku || ""),
    skuNormalized: normalizeGiniSku(local.sku),
    giniProductId: remoteId,
    remoteSku,
    localApprovedPrice,
    localApprovedStock,
    remotePrice,
    remoteStock,
    remoteVisibility,
    proposedPrice: localApprovedPrice,
    proposedStock: localApprovedStock,
    result,
    blockers: uniqueBlockers,
    fingerprint,
    evidenceVersion: ADOPTION_EVIDENCE_VERSION,
    scopedMappingStamp: scoped.scopedMappingStamp,
    scopedCommissionStamp: scoped.scopedCommissionStamp,
    sourceFingerprint: liveSourceFingerprint,
    mappingRevisionStamp: String(context.mappingRevisionStamp || ""),
    commissionRevisionStamp: String(context.commissionRevisionStamp || ""),
    verifiedAt,
    local,
    remote,
    scopedDependencies: scoped.dependencies,
    evidence: {
      lookupFailed: remoteIdentity.lookupFailed === true,
      confirmedAbsent: remoteIdentity.confirmedAbsent === true,
      remoteStatus: remoteIdentity.status || "",
      remoteReason: remoteIdentity.reason || "",
      retryAfter: remoteIdentity.retryAfter || "",
      merchantId,
      merchantName: local.merchant?.merchantName || "",
      catalogAuditUsed: false,
      provisionalCatalogEvidence: false,
      priceAndStockMatch,
      remoteWrites: 0,
      remoteGetCount: Number(remote?.remoteGetCount || 0),
      evidenceVersion: ADOPTION_EVIDENCE_VERSION,
      scopedDependencies: scoped.dependencies,
    },
  };
}

export async function previewGiniBaselineAdoption(productId, administrator = {}) {
  const inspection = await inspectBaseline(productId);
  await GiniBaselineAdoption.updateMany(
    {
      merchantId: inspection.merchantId,
      brownstoreProductId: inspection.brownstoreProductId,
      status: { $in: ["ready_for_confirmation", "confirming"] },
      consumedAt: null,
    },
    { $set: { status: "superseded" } }
  );
  const status = inspection.result === "blocked" ? "blocked" : "ready_for_confirmation";
  const created = await GiniBaselineAdoption.create({
    ...inspection,
    status,
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
    administratorId: String(administrator.id || ""),
    administratorEmail: String(administrator.email || ""),
    remoteWrites: 0,
  });
  return {
    ...publicAdoption(created),
    localValidation: {
      blocked: inspection.local.blocked,
      checks: inspection.local.checks,
      sku: inspection.local.sku,
      stock: inspection.local.stock,
      pricing: inspection.local.pricing,
    },
    remoteIdentity: inspection.remote?.remoteIdentity || null,
    comparison: {
      brownstoreProductId: inspection.brownstoreProductId,
      brownstoreSku: inspection.sku,
      giniProductId: inspection.giniProductId,
      giniSku: inspection.remoteSku,
      localApprovedPrice: inspection.localApprovedPrice,
      localApprovedStock: inspection.localApprovedStock,
      remotePrice: inspection.remotePrice,
      remoteStock: inspection.remoteStock,
      remoteVisibility: inspection.remoteVisibility,
      verifiedAt: inspection.verifiedAt,
      proposedResult: inspection.result,
    },
  };
}

async function claimAdoptionPreview(previewId) {
  const claimed = await GiniBaselineAdoption.findOneAndUpdate(
    {
      _id: previewId,
      consumedAt: null,
      status: "ready_for_confirmation",
      expiresAt: { $gt: new Date() },
    },
    { $set: { status: "confirming" } },
    { new: true }
  );
  if (claimed) return claimed;
  const latest = await GiniBaselineAdoption.findById(previewId);
  if (!latest) fail("Adoption preview was not found.", 404, "missing_preview");
  if (latest.consumedAt || latest.status === "adopted") {
    fail("This adoption preview was already used.", 409, "duplicate_submission");
  }
  if (latest.expiresAt && latest.expiresAt.getTime() <= Date.now()) {
    fail("This adoption preview has expired. Verify the product again.", 409, "expired_preview");
  }
  if (latest.status === "blocked" || latest.result === "blocked") {
    fail("This adoption preview is blocked and cannot be confirmed.", 409, "adoption_blocked");
  }
  fail("This adoption preview is not ready for confirmation.", 409, "preview_not_ready");
}

export async function confirmGiniBaselineAdoption(input = {}, administrator = {}) {
  assertGiniBaselineAdoptionAllowed();
  if (input.confirm !== true) fail("Administrator confirmation is required.", 400, "confirmation_required");
  if (input.acknowledgeNoRemoteWrite !== true) {
    fail("Confirm that no remote Gini product update will occur.", 400, "no_remote_write_acknowledgment_required");
  }
  if (input.acknowledgeLocalPersistenceOnly !== true) {
    fail("Confirm that this action persists local identity evidence only.", 400, "local_persistence_acknowledgment_required");
  }
  const previewId = String(input.previewId || "").trim();
  if (!previewId) fail("Select an adoption preview.", 400, "missing_preview");

  const preview = await claimAdoptionPreview(previewId);
  const owner = lockOwner(preview.brownstoreProductId);
  try {
    await acquireGiniProductWriteLock({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      sku: preview.sku,
      owner,
    });
    const persisted = await persistInspectedBaselineAdoption({
      expected: preview,
      administrator,
      createdAt: preview.createdAt,
      inspectOptions: {},
    });
    preview.status = "adopted";
    preview.consumedAt = new Date();
    preview.adoptedAt = new Date();
    preview.identityPersisted = true;
    preview.snapshotPersisted = persisted.snapshotPersisted === true;
    preview.remoteWrites = 0;
    preview.verifiedAt = persisted.live.verifiedAt;
    preview.remotePrice = persisted.live.remotePrice;
    preview.remoteStock = persisted.live.remoteStock;
    preview.remoteVisibility = persisted.live.remoteVisibility;
    preview.administratorId = String(administrator.id || preview.administratorId || "");
    preview.administratorEmail = String(administrator.email || preview.administratorEmail || "");
    preview.evidence = {
      ...(preview.evidence || {}),
      ...persisted.live.evidence,
      confirmedFingerprint: persisted.live.fingerprint,
      remoteWrites: 0,
    };
    await preview.save();
    return publicAdoption(preview);
  } catch (err) {
    if (preview.status === "confirming") {
      const abortCodes = new Set([
        "failed_remote_lookup",
        "rate_limited",
        "adoption_evidence_changed",
        "adoption_blocked",
        "identity_persist_failed",
        "identity_owned_by_product",
        "identity_owned_by_remote",
        "duplicate_sku_identity",
        "snapshot_persist_failed",
        "mismatched_verified_snapshot",
      ]);
      if (err instanceof GiniClientError && abortCodes.has(err.code)) {
        preview.status = err.code === "adoption_blocked" ? "blocked" : "aborted";
        preview.consumedAt = new Date();
        if (err.code === "adoption_blocked") preview.blockers = preview.blockers || [];
      } else {
        preview.status = "ready_for_confirmation";
      }
      await preview.save();
    }
    if (err instanceof GiniClientError) throw err;
    fail(sanitizeGiniText(err?.message || "Baseline adoption failed."), 500, "adoption_failed");
  } finally {
    await releaseGiniProductWriteLock({
      merchantId: preview.merchantId,
      brownstoreProductId: preview.brownstoreProductId,
      owner,
    });
  }
}

function mappingDependencyDiff(expected = {}, live = {}) {
  const before = expected.scopedDependencies || expected.evidence?.scopedDependencies || {};
  const after = live.scopedDependencies || live.evidence?.scopedDependencies || {};
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return keys.filter((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null));
}

export function adoptionEvidenceDiff(expected = {}, live = {}) {
  const fields = [];
  const note = (name, changed) => {
    if (changed) fields.push(name);
  };
  note("fingerprint", live.fingerprint !== expected.fingerprint);
  note("result", live.result !== expected.result);
  note("giniProductId", String(live.giniProductId || "") !== String(expected.giniProductId || ""));
  note("sku", live.sku !== expected.sku);
  note("remoteSku", String(live.remoteSku || "") !== String(expected.remoteSku || ""));
  note("remotePrice", !valuesMatch(live.remotePrice, expected.remotePrice));
  note("remoteStock", !valuesMatch(live.remoteStock, expected.remoteStock));
  note(
    "remoteVisibility",
    visibilityValue(live.remoteVisibility) !== visibilityValue(expected.remoteVisibility)
  );
  note("sourceFingerprint", live.sourceFingerprint !== expected.sourceFingerprint);
  const expectedVersion = Number(expected.evidenceVersion || 0);
  const liveVersion = Number(live.evidenceVersion || 0);
  if (expectedVersion && liveVersion && expectedVersion !== liveVersion) note("evidenceVersion", true);
  if (expectedVersion >= ADOPTION_EVIDENCE_VERSION && liveVersion >= ADOPTION_EVIDENCE_VERSION) {
    note("scopedMappingStamp", String(live.scopedMappingStamp || "") !== String(expected.scopedMappingStamp || ""));
    note(
      "scopedCommissionStamp",
      String(live.scopedCommissionStamp || "") !== String(expected.scopedCommissionStamp || "")
    );
  } else {
    note("mappingRevisionStamp", live.mappingRevisionStamp !== expected.mappingRevisionStamp);
    note("commissionRevisionStamp", live.commissionRevisionStamp !== expected.commissionRevisionStamp);
  }
  return {
    changed: fields.length > 0,
    fields,
    expectedFingerprint: String(expected.fingerprint || ""),
    liveFingerprint: String(live.fingerprint || ""),
    expectedEvidenceHash: String(expected.fingerprint || ""),
    liveEvidenceHash: String(live.fingerprint || ""),
    liveBlockers: live.blockers || [],
    mappingDependencyDiffs: mappingDependencyDiff(expected, live),
  };
}

export function adoptionEvidenceChanged(expected = {}, live = {}) {
  return adoptionEvidenceDiff(expected, live).changed;
}

export async function persistInspectedBaselineAdoption({
  expected,
  administrator = {},
  createdAt = null,
  inspectOptions = {},
  persistAdoptionRecord = false,
} = {}) {
  assertGiniBaselineAdoptionAllowed();
  const live = await inspectBaseline(expected.brownstoreProductId, inspectOptions);
  if (live.evidence.lookupFailed) {
    if (live.evidence.remoteReason === "rate_limited") {
      fail("Gini rate-limited the ownership lookup. Adoption paused without treating the product as absent.", 409, "rate_limited");
    }
    fail("Remote lookup failed. Failed lookup is never treated as absence.", 409, "failed_remote_lookup");
  }
  if (adoptionEvidenceChanged(expected, live)) {
    const diff = adoptionEvidenceDiff(expected, live);
    fail("Verification evidence changed before confirmation. Review a fresh adoption preview.", 409, "adoption_evidence_changed", {
      changedFields: diff.fields,
      expectedFingerprint: diff.expectedFingerprint,
      liveFingerprint: diff.liveFingerprint,
      expectedEvidenceHash: diff.expectedEvidenceHash,
      liveEvidenceHash: diff.liveEvidenceHash,
      liveBlockers: diff.liveBlockers,
      mappingDependencyDiffs: diff.mappingDependencyDiffs,
    });
  }
  if (live.result === "blocked") {
    fail("Baseline adoption is blocked.", 409, live.blockers[0] || "adoption_blocked");
  }

  const identity = await persistIdentityIfSafe(live.merchantId, live.brownstoreProductId, live.giniProductId, live.sku, "");
  if (!identity.ok) {
    fail("Identity ownership checks blocked baseline adoption.", 409, identity.reason || "identity_persist_failed");
  }

  let snapshotPersisted = false;
  if (live.result === "identity_and_snapshot") {
    const persisted = await persistVerifiedSyncOneUpdate({
      merchantId: live.merchantId,
      productId: live.brownstoreProductId,
      remoteGiniId: live.giniProductId,
      sku: live.sku,
      attemptId: "",
      action: "baseline_adopt",
    });
    if (!persisted.persisted) {
      fail("Verified snapshot persistence failed.", 409, persisted.reason || "snapshot_persist_failed");
    }
    snapshotPersisted = true;
  } else {
    const existingSnapshot = await GiniSyncSnapshot.findOne({
      merchantId: live.merchantId,
      brownstoreProductId: live.brownstoreProductId,
      status: "verified",
    }).lean();
    if (existingSnapshot) {
      fail("Mismatched remote values cannot keep or fabricate a verified snapshot.", 409, "mismatched_verified_snapshot");
    }
  }

  const verifiedSuccess = await GiniSyncOneAttempt.countDocuments({
    merchantId: live.merchantId,
    brownstoreProductId: live.brownstoreProductId,
    requestStatus: "verified_success",
    ...(createdAt ? { createdAt: { $gte: createdAt } } : {}),
  });
  if (verifiedSuccess > 0) {
    fail("Baseline adoption must not create a verified-success Sync One attempt.", 500, "fabricated_verified_success");
  }

  let adoptionRecord = null;
  if (persistAdoptionRecord) {
    const existing = await GiniBaselineAdoption.findOne({
      merchantId: live.merchantId,
      brownstoreProductId: live.brownstoreProductId,
      status: "adopted",
      giniProductId: live.giniProductId,
      sku: live.sku,
      result: live.result,
    })
      .sort({ adoptedAt: -1, createdAt: -1 })
      .lean();
    if (
      existing &&
      valuesMatch(existing.remotePrice, live.remotePrice) &&
      valuesMatch(existing.remoteStock, live.remoteStock) &&
      visibilityValue(existing.remoteVisibility) === visibilityValue(live.remoteVisibility)
    ) {
      adoptionRecord = existing;
    } else {
      await GiniBaselineAdoption.updateMany(
        {
          merchantId: live.merchantId,
          brownstoreProductId: live.brownstoreProductId,
          status: { $in: ["ready_for_confirmation", "confirming"] },
          consumedAt: null,
        },
        { $set: { status: "superseded" } }
      );
      adoptionRecord = await GiniBaselineAdoption.create({
        ...live,
        status: "adopted",
        expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
        consumedAt: new Date(),
        adoptedAt: new Date(),
        identityPersisted: true,
        snapshotPersisted,
        remoteWrites: 0,
        administratorId: String(administrator.id || ""),
        administratorEmail: String(administrator.email || ""),
        evidence: {
          ...(live.evidence || {}),
          confirmedFingerprint: live.fingerprint,
          remoteWrites: 0,
          bulkAdoption: true,
        },
      });
    }
  }

  return { live, snapshotPersisted, adoptionRecord };
}

export async function latestAdoptedBaseline(merchantId, productId) {
  if (!merchantId || !productId) return null;
  return GiniBaselineAdoption.findOne({
    merchantId: String(merchantId),
    brownstoreProductId: String(productId),
    status: "adopted",
  })
    .sort({ adoptedAt: -1, createdAt: -1 })
    .lean();
}

export async function adoptionsForPage(merchantId, productIds = []) {
  if (!productIds.length) return new Map();
  const rows = await GiniBaselineAdoption.find({
    merchantId: String(merchantId),
    brownstoreProductId: { $in: productIds.map(String) },
    status: "adopted",
  })
    .sort({ adoptedAt: -1, createdAt: -1 })
    .lean();
  const map = new Map();
  for (const row of rows) {
    const key = String(row.brownstoreProductId);
    if (!map.has(key)) map.set(key, row);
  }
  return map;
}

export function isFreshAdoptedBaseline(adoption, { merchantId, productId, sku, giniProductId } = {}) {
  const bound = adoptedBaselineBinding(adoption, { merchantId, productId, sku, giniProductId });
  if (!bound.ok) return bound;
  const verifiedAt = adoption.verifiedAt || adoption.adoptedAt;
  const age = verifiedAt ? Date.now() - new Date(verifiedAt).getTime() : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(age) || age > BASELINE_ADOPTION_MAX_AGE_MS) {
    return { ok: false, reason: "stale_adoption_evidence" };
  }
  return { ok: true };
}

function adoptedBaselineBinding(adoption, { merchantId, productId, sku, giniProductId } = {}) {
  if (!adoption || adoption.status !== "adopted") return { ok: false, reason: "missing_adoption_evidence" };
  if (String(adoption.merchantId) !== String(merchantId || adoption.merchantId)) {
    return { ok: false, reason: "merchant_mismatch" };
  }
  if (productId && String(adoption.brownstoreProductId) !== String(productId)) {
    return { ok: false, reason: "adoption_product_mismatch" };
  }
  if (sku && normalizeGiniSku(adoption.sku) !== normalizeGiniSku(sku)) {
    return { ok: false, reason: "adoption_sku_mismatch" };
  }
  if (giniProductId && String(adoption.giniProductId) !== String(giniProductId)) {
    return { ok: false, reason: "adoption_identity_mismatch" };
  }
  if (!adoption.giniProductId || !adoption.sku) return { ok: false, reason: "missing_adoption_evidence" };
  if (adoption.remotePrice == null || adoption.remoteStock == null || adoption.remoteVisibility == null) {
    return { ok: false, reason: "incomplete_adoption_evidence" };
  }
  return { ok: true };
}

export async function revalidateAdoptedBaselineFreshness(adoption, pair = {}) {
  const fresh = isFreshAdoptedBaseline(adoption, pair);
  if (fresh.ok) return fresh;
  if (fresh.reason !== "stale_adoption_evidence") return fresh;
  const bound = adoptedBaselineBinding(adoption, pair);
  if (!bound.ok) return bound;
  const live = await inspectBaseline(adoption.brownstoreProductId);
  if (live.evidence?.lookupFailed) {
    if (live.evidence.remoteReason === "rate_limited") {
      const err = new GiniClientError("Gini rate limit reached. Try again shortly.", {
        status: 429,
        code: "rate_limited",
        httpStatus: 429,
      });
      err.retryAfter = live.evidence.retryAfter || "";
      throw err;
    }
    return { ok: false, reason: "failed_remote_lookup" };
  }
  if (live.result === "blocked") {
    return { ok: false, reason: live.blockers?.[0] || "adoption_blocked" };
  }
  if (String(live.giniProductId) !== String(adoption.giniProductId) || live.sku !== adoption.sku) {
    return { ok: false, reason: "adoption_identity_mismatch" };
  }
  if (
    adoptedRemoteEvidenceChanged(adoption, {
      remoteGiniId: live.giniProductId,
      remoteSku: live.remoteSku,
      remotePrice: live.remotePrice,
      remoteStock: live.remoteStock,
      remoteVisibility: live.remoteVisibility,
    })
  ) {
    return { ok: false, reason: "adopted_remote_evidence_changed" };
  }
  return { ok: true, liveRevalidated: true, verifiedAt: live.verifiedAt };
}

export function adoptedRemoteEvidenceChanged(adoption, remote = {}) {
  if (!adoption) return true;
  if (remote.remoteGiniId && String(adoption.giniProductId) !== String(remote.remoteGiniId)) return true;
  if (remote.remoteSku && normalizeGiniSku(adoption.remoteSku || adoption.sku) !== normalizeGiniSku(remote.remoteSku)) {
    return true;
  }
  if (remote.remotePrice != null && !valuesMatch(adoption.remotePrice, remote.remotePrice)) return true;
  if (remote.remoteStock != null && !valuesMatch(adoption.remoteStock, remote.remoteStock)) return true;
  if (
    remote.remoteVisibility != null &&
    visibilityValue(adoption.remoteVisibility) !== visibilityValue(remote.remoteVisibility)
  ) {
    return true;
  }
  return false;
}

export function copiedAdoptedRemoteEvidenceComplete(evidence = {}) {
  return Boolean(
    String(evidence.baselineAdoptionId || "").trim() &&
      String(evidence.adoptedGiniProductId || "").trim() &&
      evidence.adoptedRemotePrice != null &&
      evidence.adoptedRemoteStock != null &&
      evidence.adoptedRemoteVisibility != null
  );
}

export function catalogIdentityOnlyAdoptionEvidence(adoption, snapshot) {
  const identityOnly = Boolean(adoption && (!snapshot || snapshot.status !== "verified"));
  if (!identityOnly) {
    return { identityOnlyBaseline: false, baselineAdoptionId: "" };
  }
  return {
    identityOnlyBaseline: true,
    baselineAdoptionId: String(adoption._id || ""),
    adoptedGiniProductId: String(adoption.giniProductId || ""),
    adoptedRemotePrice: adoption.remotePrice ?? null,
    adoptedRemoteStock: adoption.remoteStock ?? null,
    adoptedRemoteVisibility: adoption.remoteVisibility ?? null,
    adoptedVerifiedAt: adoption.verifiedAt || adoption.adoptedAt || null,
  };
}
