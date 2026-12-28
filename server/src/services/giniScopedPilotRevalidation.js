import crypto from "node:crypto";
import { Product } from "../models/Product.js";
import { GiniFullSyncPreviewJob } from "../models/GiniFullSyncPreviewJob.js";
import { GiniFullSyncPreviewResult } from "../models/GiniFullSyncPreviewResult.js";
import { GiniClientError } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import {
  PRODUCT_SELECT,
  evaluateLocalReadiness,
  loadPreviewContext,
  sourceFingerprint,
  verifyRemoteIdentity,
} from "./giniFullSyncReadiness.js";
import { collectProductSkuEntries, effectiveParentSku } from "../utils/giniSkuGroups.js";
import { colorKeyFromColor, sizeKeyFromSize } from "../utils/giniVariantPlan.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { outboundFingerprint } from "../utils/giniChangeDetection.js";
import {
  CREATE_PILOT_ALLOWED_ACTIONS,
  PILOT_ALLOWED_ACTIONS,
  isCreatePilotScope,
  isFrozenPilotScope,
  isPilotScope,
  pilotPairsFromScope,
} from "./giniCampaignPilotScope.js";

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function mappingStampComponents(context = {}) {
  const eligibility = context.eligibility || context;
  const groups = [...(eligibility.groupsByKey?.values() || [])]
    .map((row) => `${row.groupKey}:${row.fingerprint || ""}:${row.candidateCount || 0}`)
    .sort();
  const vendors = [...(eligibility.vendorByKey?.values() || [])]
    .map((row) => `${row.groupKey}:${row.revision}:${row.status}:${row.selectedProductId}`)
    .sort();
  const collections = [...(eligibility.collectionById?.values() || [])]
    .map((row) => `${row.brownCollectionId}:${row.revision}:${row.status}`)
    .sort();
  const colors = [...(eligibility.colorByKey?.values() || [])]
    .map((row) => `${row.colorKey}:${row.revision}:${row.status}:${row.giniColorValue}`)
    .sort();
  const sizes = [...(eligibility.sizeByKey?.values() || [])]
    .map((row) => `${row.sizeKey}:${row.revision}:${row.status}:${row.giniSizeValue}`)
    .sort();
  const skus = [...(eligibility.skuByIdentity?.values() || [])]
    .map((row) => `${row.productId}:${row.variantId}:${row.sizeId}:${row.status}:${row.approvedSku}:${row.revision}`)
    .sort();
  return {
    groups,
    vendors,
    collections,
    colors,
    sizes,
    skus,
    taxonomy: context.categorySnapshotStamp || "",
  };
}

function productSkuKeys(product) {
  return [...new Set(collectProductSkuEntries(product).map((entry) => entry.key).filter(Boolean))];
}

export function scopedMappingStamp(product, context = {}) {
  const eligibility = context.eligibility || {};
  const keys = productSkuKeys(product);
  const groups = keys
    .map((key) => {
      const group = eligibility.groupsByKey?.get(key);
      if (!group) return `${key}:unique`;
      return `${group.groupKey}:${group.fingerprint || ""}:${group.candidateCount || 0}`;
    })
    .sort();
  const vendors = keys
    .map((key) => {
      const row = eligibility.vendorByKey?.get(key);
      if (!row) return `${key}:none`;
      return `${row.groupKey}:${row.revision}:${row.status}:${row.selectedProductId}`;
    })
    .sort();
  const collectionId = String(product?.collectionName?._id || "").trim();
  const collection = eligibility.collectionById?.get(collectionId);
  const collections = collection
    ? [`${collection.brownCollectionId}:${collection.revision}:${collection.status}`]
    : [`${collectionId || "missing"}:missing`];
  const colorKeys = [
    ...new Set(
      (product?.variants || [])
        .map((variant) => colorKeyFromColor(variant?.color))
        .filter(Boolean)
    ),
  ];
  const colors = colorKeys
    .map((key) => {
      const row = eligibility.colorByKey?.get(key);
      if (!row) return `${key}:none`;
      return `${row.colorKey}:${row.revision}:${row.status}:${row.giniColorValue}`;
    })
    .sort();
  const sizeKeys = [
    ...new Set(
      (product?.variants || []).flatMap((variant) =>
        (variant?.sizes || []).map((size) => sizeKeyFromSize(size?.size)).filter(Boolean)
      )
    ),
  ];
  const sizes = sizeKeys
    .map((key) => {
      const row = eligibility.sizeByKey?.get(key);
      if (!row) return `${key}:none`;
      return `${row.sizeKey}:${row.revision}:${row.status}:${row.giniSizeValue}`;
    })
    .sort();
  const productId = String(product?._id || "");
  const skus = [...(eligibility.skuByIdentity?.values() || [])]
    .filter((row) => String(row.productId) === productId)
    .map((row) => `${row.productId}:${row.variantId}:${row.sizeId}:${row.status}:${row.approvedSku}:${row.revision}`)
    .sort();
  return fingerprintOf({
    groups,
    vendors,
    collections,
    colors,
    sizes,
    skus,
    taxonomy: context.categorySnapshotStamp || "",
  });
}

export function scopedEvidenceFingerprint(evidence = {}) {
  const pairs = [...(evidence.pairs || [])]
    .map((pair) => ({
      productId: String(pair.productId || ""),
      sku: String(pair.sku || ""),
      skuNormalized: normalizeGiniSku(pair.skuNormalized || pair.sku),
      operation: String(pair.operation || ""),
      sourceFingerprint: String(pair.sourceFingerprint || ""),
      scopedMappingStamp: String(pair.scopedMappingStamp || ""),
      commissionRevisionStamp: String(pair.commissionRevisionStamp || ""),
      mappingDocumentStamp: String(pair.mappingDocumentStamp || ""),
      approvedPrice: pair.approvedPrice ?? null,
      approvedStock: pair.approvedStock ?? null,
      remoteSkuAbsent: pair.remoteSkuAbsent === true,
      identityPresent: pair.identityPresent === true,
    }))
    .sort((left, right) => left.productId.localeCompare(right.productId) || left.skuNormalized.localeCompare(right.skuNormalized));
  return fingerprintOf({
    previewJobId: String(evidence.previewJobId || ""),
    mappingDocumentStamp: String(evidence.mappingDocumentStamp || ""),
    commissionRevisionStamp: String(evidence.commissionRevisionStamp || ""),
    pairs,
  });
}

export async function candidateChangedPreview(merchantId) {
  const job = await GiniFullSyncPreviewJob.findOne({ merchantId, strategy: "changed" }).sort({ createdAt: -1 }).lean();
  if (!job) fail("Run a completed Changed Preview before preparing a Changed Sync campaign.", 409, "preview_missing");
  if (!(job.status === "completed" || job.complete === true)) {
    fail("The Changed Preview is incomplete. Incomplete results cannot prepare a campaign.", 409, "preview_incomplete");
  }
  return job;
}

function allowedActions(scope) {
  if (isCreatePilotScope(scope)) return CREATE_PILOT_ALLOWED_ACTIONS;
  if (isPilotScope(scope)) return PILOT_ALLOWED_ACTIONS;
  return [];
}

async function revalidatePair({ merchantId, previewJobId, pair, scope, context, credentials, mappingDocumentStamp }) {
  const previewRow = await GiniFullSyncPreviewResult.findOne({
    merchantId: String(merchantId),
    jobId: String(previewJobId),
    brownstoreProductId: pair.productId,
  }).lean();
  if (!previewRow) {
    fail("An approved pilot product is missing from the completed Changed Preview.", 409, "pilot_product_missing");
  }
  const product = await Product.findById(pair.productId).select(PRODUCT_SELECT).lean();
  if (!product) fail("An approved pilot product is missing.", 409, "pilot_product_missing");
  const liveSku = effectiveParentSku(product);
  if (normalizeGiniSku(liveSku) !== pair.skuNormalized) {
    fail("Each approved BrownStore product ID must match its actual approved normalized outbound SKU.", 409, "pilot_pair_mismatch");
  }
  const local = evaluateLocalReadiness(product, context);
  const remote = await verifyRemoteIdentity({ result: local, credentials, context });
  if (remote.lookupFailed) {
    fail("The live Gini SKU lookup failed during scoped revalidation.", 502, "lookup_failed");
  }
  const operation = String(remote.proposedAction || local.proposedAction || "");
  if (!allowedActions(scope).includes(operation)) {
    fail("The selected pilot product is not eligible for the approved scoped operation.", 409, remote.primaryBlocker || local.primaryBlocker || "scoped_pilot_ineligible");
  }
  if (isCreatePilotScope(scope) && (remote.remoteGiniId || context.identityByProduct.get(pair.productId))) {
    fail("The approved create-pilot SKU already exists in Gini.", 409, "duplicate_sku_conflict");
  }
  if (isPilotScope(scope) && !context.identityByProduct.get(pair.productId)?.giniProductId) {
    fail("Pilot products require a verified remote identity.", 409, "missing_verified_identity");
  }
  const approvedPrice = remote.proposedPrice ?? local.proposedPrice;
  const approvedStock = remote.proposedStock ?? local.proposedStock;
  if (approvedPrice == null || approvedStock == null || !Number.isFinite(Number(approvedPrice)) || !Number.isFinite(Number(approvedStock))) {
    fail("The create pilot requires valid approved price and stock values.", 409, "invalid_approved_values");
  }
  const identity = context.identityByProduct.get(pair.productId) || null;
  return {
    productId: pair.productId,
    sku: liveSku,
    skuNormalized: pair.skuNormalized,
    operation,
    sourceFingerprint: sourceFingerprint(product),
    scopedMappingStamp: scopedMappingStamp(product, context),
    commissionRevisionStamp: context.commissionRevisionStamp,
    mappingDocumentStamp,
    approvedPrice,
    approvedStock,
    remoteSkuAbsent: !remote.remoteGiniId,
    identityPresent: Boolean(identity?.giniProductId),
    remoteGiniId: remote.remoteGiniId || identity?.giniProductId || "",
    previewResultId: String(previewRow._id),
    catalogRowStale: previewRow.stale === true,
    local,
    remote,
    product,
    outboundFingerprint: outboundFingerprint(
      { ...local, ...remote, proposedPrice: approvedPrice, proposedStock: approvedStock },
      { commissionRevisionStamp: context.commissionRevisionStamp, mappingRevisionStamp: scopedMappingStamp(product, context) }
    ),
  };
}

export async function revalidateScopedPilot({
  merchantId,
  scope,
  previewJobId,
  mappingDocumentStamp = "",
} = {}) {
  if (!isFrozenPilotScope(scope)) {
    fail("Scoped revalidation is limited to explicitly selected pilot products.", 409, "pilot_scope_required");
  }
  const preview = await candidateChangedPreview(merchantId);
  if (previewJobId && String(preview._id) !== String(previewJobId)) {
    fail("This campaign belongs to a previous Changed Preview.", 409, "stale_preview");
  }
  const context = await loadPreviewContext(merchantId, { liveDuplicateGroups: true });
  const credentials = await resolveGiniCredentials();
  const pairs = [];
  for (const pair of pilotPairsFromScope(scope)) {
    pairs.push(
      await revalidatePair({
        merchantId,
        previewJobId: String(preview._id),
        pair,
        scope,
        context,
        credentials,
        mappingDocumentStamp,
      })
    );
  }
  const evidence = {
    previewJobId: String(preview._id),
    catalogPreviewStale: preview.stale === true,
    mappingDocumentStamp,
    commissionRevisionStamp: context.commissionRevisionStamp,
    revalidatedAt: new Date().toISOString(),
    pairs: pairs.map((pair) => ({
      productId: pair.productId,
      sku: pair.sku,
      skuNormalized: pair.skuNormalized,
      operation: pair.operation,
      sourceFingerprint: pair.sourceFingerprint,
      scopedMappingStamp: pair.scopedMappingStamp,
      commissionRevisionStamp: pair.commissionRevisionStamp,
      mappingDocumentStamp: pair.mappingDocumentStamp,
      approvedPrice: pair.approvedPrice,
      approvedStock: pair.approvedStock,
      remoteSkuAbsent: pair.remoteSkuAbsent,
      identityPresent: pair.identityPresent,
      remoteGiniId: pair.remoteGiniId,
      previewResultId: pair.previewResultId,
      catalogRowStale: pair.catalogRowStale,
    })),
  };
  evidence.evidenceFingerprint = scopedEvidenceFingerprint(evidence);
  return { preview, context, evidence, livePairs: pairs };
}

export function publicScopedEvidence(evidence = {}) {
  if (!evidence || !Array.isArray(evidence.pairs)) return null;
  return {
    previewJobId: evidence.previewJobId || "",
    catalogPreviewStale: evidence.catalogPreviewStale === true,
    mappingDocumentStamp: evidence.mappingDocumentStamp || "",
    commissionRevisionStamp: evidence.commissionRevisionStamp || "",
    evidenceFingerprint: evidence.evidenceFingerprint || "",
    revalidatedAt: evidence.revalidatedAt || null,
    pairs: evidence.pairs.map((pair) => ({
      productId: pair.productId,
      sku: pair.sku,
      operation: pair.operation,
      sourceFingerprint: pair.sourceFingerprint,
      scopedMappingStamp: pair.scopedMappingStamp,
      commissionRevisionStamp: pair.commissionRevisionStamp,
      mappingDocumentStamp: pair.mappingDocumentStamp,
      approvedPrice: pair.approvedPrice,
      approvedStock: pair.approvedStock,
      remoteSkuAbsent: pair.remoteSkuAbsent === true,
      identityPresent: pair.identityPresent === true,
    })),
  };
}

export async function assertScopedPilotEvidenceCurrent(
  campaign,
  { mappingDocumentStamp = "", liveRemoteCheck = false, postCreate = false } = {}
) {
  const frozen = campaign?.scopedRevalidation || {};
  if (!frozen?.evidenceFingerprint || !Array.isArray(frozen.pairs) || !frozen.pairs.length) {
    fail("Scoped pilot authorization requires fresh revalidation evidence.", 409, "scoped_revalidation_required");
  }
  if (frozen.evidenceFingerprint !== scopedEvidenceFingerprint(frozen)) {
    fail("The frozen scoped pilot evidence changed after revalidation.", 409, "scoped_evidence_changed");
  }
  if (postCreate) {
    const context = await loadPreviewContext(campaign.merchantId, { liveDuplicateGroups: true });
    for (const pair of frozen.pairs) {
      const product = await Product.findById(pair.productId).select(PRODUCT_SELECT).lean();
      if (!product) fail("An approved pilot product is missing.", 409, "pilot_product_missing");
      if (sourceFingerprint(product) !== pair.sourceFingerprint || effectiveParentSku(product) !== pair.sku) {
        fail("The selected pilot product changed after scoped revalidation.", 409, "scoped_pilot_drift");
      }
      if (scopedMappingStamp(product, context) !== pair.scopedMappingStamp) {
        fail("The selected pilot product changed after scoped revalidation.", 409, "scoped_pilot_drift");
      }
    }
    if (mappingDocumentStamp && frozen.mappingDocumentStamp && mappingDocumentStamp !== frozen.mappingDocumentStamp) {
      fail("Mapping changed during campaign preparation.", 409, "stale_preview");
    }
    if (context.commissionRevisionStamp !== frozen.commissionRevisionStamp) {
      fail("Commission changed during campaign preparation.", 409, "stale_preview");
    }
    return { preview: null, context, evidence: frozen, livePairs: [] };
  }
  const live = await revalidateScopedPilot({
    merchantId: campaign.merchantId,
    scope: campaign.approvalScope,
    previewJobId: campaign.previewJobId,
    mappingDocumentStamp,
  });
  if (mappingDocumentStamp && frozen.mappingDocumentStamp && mappingDocumentStamp !== frozen.mappingDocumentStamp) {
    fail("Mapping changed during campaign preparation.", 409, "stale_preview");
  }
  if (live.evidence.commissionRevisionStamp !== frozen.commissionRevisionStamp) {
    fail("Commission changed during campaign preparation.", 409, "stale_preview");
  }
  if (live.evidence.mappingDocumentStamp && frozen.mappingDocumentStamp && live.evidence.mappingDocumentStamp !== frozen.mappingDocumentStamp) {
    fail("Mapping changed during campaign preparation.", 409, "stale_preview");
  }
  const frozenById = new Map(frozen.pairs.map((pair) => [String(pair.productId), pair]));
  for (const pair of live.evidence.pairs) {
    const previous = frozenById.get(String(pair.productId));
    if (!previous) fail("The frozen scoped pilot evidence changed after revalidation.", 409, "scoped_evidence_changed");
    if (
      previous.sku !== pair.sku ||
      previous.operation !== pair.operation ||
      previous.sourceFingerprint !== pair.sourceFingerprint ||
      previous.scopedMappingStamp !== pair.scopedMappingStamp ||
      Number(previous.approvedPrice) !== Number(pair.approvedPrice) ||
      Number(previous.approvedStock) !== Number(pair.approvedStock)
    ) {
      fail("The selected pilot product changed after scoped revalidation.", 409, "scoped_pilot_drift");
    }
    if (liveRemoteCheck && isCreatePilotScope(campaign.approvalScope) && pair.remoteSkuAbsent !== true) {
      fail("The approved create-pilot SKU already exists in Gini.", 409, "duplicate_sku_conflict");
    }
  }
  return live;
}
