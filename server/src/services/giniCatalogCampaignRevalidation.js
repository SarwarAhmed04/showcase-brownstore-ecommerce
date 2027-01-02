import crypto from "node:crypto";
import { Product } from "../models/Product.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniRemoteCatalogProduct } from "../models/GiniRemoteCatalogProduct.js";
import { GiniSyncSnapshot } from "../models/GiniSyncSnapshot.js";
import {
  PRODUCT_SELECT,
  evaluateLocalReadiness,
  loadPreviewContext,
  sourceFingerprint,
} from "./giniFullSyncReadiness.js";
import { scopedMappingStamp } from "./giniScopedPilotRevalidation.js";
import { snapshotsForPage, identityOnlyAdoptionAllowedLive } from "./giniCampaignPilotScope.js";
import {
  adoptionsForPage,
  catalogIdentityOnlyAdoptionEvidence,
  copiedAdoptedRemoteEvidenceComplete,
  latestAdoptedBaseline,
} from "./giniBaselineAdoption.js";
import { findUnresolvedCreateEvidence, isAnyOperationallyExcludedSku } from "./giniOperationalExclusions.js";
import { findHeldUnresolvedWriteLock } from "./giniUnresolvedWriteLock.js";
import { rejectedAdoptionExclusionMatch } from "./giniAdoptionCompletionReview.js";
import { CATALOG_SIMPLE_ACTIONS } from "./giniCatalogCampaignScope.js";
import { collectProductSkuEntries, effectiveParentSku } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { outboundFingerprint } from "../utils/giniChangeDetection.js";

const MANUAL_REVIEW_REASONS = new Set([
  "missing_verified_identity",
  "identity_mismatch",
  "ambiguous_remote_identity",
  "normalization_collision",
  "snapshot_identity_mismatch",
  "uncertain_snapshot",
  "missing_adoption_evidence",
  "unowned_remote_sku",
  "stale_identity",
  "remote_sku_mismatch",
]);

function fingerprintOf(parts) {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function isManualReviewReason(reason) {
  return MANUAL_REVIEW_REASONS.has(String(reason || ""));
}

export function catalogItemEvidenceFingerprint(item = {}) {
  return fingerprintOf({
    brownstoreProductId: String(item.brownstoreProductId || ""),
    sku: String(item.sku || ""),
    requestedAction: String(item.requestedAction || ""),
    approvedPrice: item.approvedPrice ?? null,
    approvedStock: item.approvedStock ?? null,
    remoteGiniId: String(item.remoteGiniId || ""),
    sourceFingerprint: String(item.sourceFingerprint || ""),
    scopedMappingStamp: String(item.mappingRevisionStamp || item.verificationEvidence?.scopedMappingStamp || ""),
    commissionRevisionStamp: String(item.commissionRevisionStamp || ""),
    mappingDocumentStamp: String(item.verificationEvidence?.mappingDocumentStamp || ""),
    visibilityPolicy: String(item.visibilityPolicy || ""),
    proposedVisibility: item.proposedVisibility ?? null,
  });
}

async function snapshotMatchesForSkus(snapshotId, skus) {
  const keys = [...new Set((skus || []).map((sku) => normalizeGiniSku(sku)).filter(Boolean))];
  if (!snapshotId || !keys.length) return new Map();
  const rows = await GiniRemoteCatalogProduct.find({
    snapshotId: String(snapshotId),
    skuNormalized: { $in: keys },
  })
    .select("giniProductId sku skuNormalized price quantity visibility")
    .lean();
  const bySku = new Map();
  for (const row of rows) {
    const key = row.skuNormalized || normalizeGiniSku(row.sku);
    const list = bySku.get(key) || [];
    list.push(row);
    bySku.set(key, list);
  }
  return bySku;
}

function snapshotIndexFromMatches(matchesBySku) {
  const exactBySku = new Map();
  const normalizedBySku = new Map();
  for (const [key, rows] of matchesBySku.entries()) {
    normalizedBySku.set(key, rows);
    for (const row of rows) {
      const exact = String(row.sku || "");
      if (!exact) continue;
      const list = exactBySku.get(exact) || [];
      list.push(row);
      exactBySku.set(exact, list);
    }
  }
  return { exactBySku, normalizedBySku };
}

export function remoteMatchForSku(sku, index) {
  const exact = index.exactBySku.get(String(sku || "")) || [];
  const normalized = index.normalizedBySku.get(normalizeGiniSku(sku)) || [];
  if (exact.length > 1 || (exact.length === 0 && normalized.length > 1)) {
    return { ok: false, reason: "ambiguous_remote_identity" };
  }
  if (exact.length === 0 && normalized.length === 1 && String(normalized[0].sku) !== String(sku)) {
    return { ok: false, reason: "normalization_collision" };
  }
  if (exact.length === 1) return { ok: true, remote: exact[0] };
  if (normalized.length === 1) return { ok: true, remote: normalized[0] };
  return { ok: true, remote: null };
}

function snapshotOwnershipBlocker(snapshot, identity) {
  if (!snapshot) return "";
  if (snapshot.status !== "verified") return "uncertain_snapshot";
  if (snapshot.giniProductId && identity?.giniProductId && String(snapshot.giniProductId) !== String(identity.giniProductId)) {
    return "snapshot_identity_mismatch";
  }
  return "";
}

export async function catalogPageContext(merchantId, snapshotId, products) {
  const productIds = products.map((row) => String(row._id));
  const skus = products.flatMap((product) => collectProductSkuEntries(product).map((entry) => entry.raw));
  const [identities, snapshots, adoptions, matches] = await Promise.all([
    productIds.length
      ? GiniProductIdentity.find({
          merchantId,
          $or: [{ brownstoreProductId: { $in: productIds } }, { sku: { $in: skus } }],
        })
          .select("brownstoreProductId giniProductId sku variants merchantId")
          .lean()
      : [],
    snapshotsForPage(merchantId, productIds),
    adoptionsForPage(merchantId, productIds),
    snapshotMatchesForSkus(snapshotId, skus),
  ]);
  return {
    identitiesByProduct: new Map(identities.map((row) => [String(row.brownstoreProductId), row])),
    identityBySku: new Map(identities.map((row) => [normalizeGiniSku(row.sku), row])),
    snapshots,
    adoptions,
    snapshotIndex: snapshotIndexFromMatches(matches),
  };
}

export async function evaluateCatalogCandidate({
  merchantId,
  row,
  product,
  previewContext,
  pageContext,
  mappingDocumentStamp,
  campaign,
  exclusionContext = null,
}) {
  if (!product) return { include: false, reason: "missing_source_product" };
  const sku = effectiveParentSku(product);
  if (isAnyOperationallyExcludedSku([sku, row.sku])) {
    return { include: false, reason: "operational_sku_excluded" };
  }
  if ((await findHeldUnresolvedWriteLock(merchantId, sku)) || (row.sku && (await findHeldUnresolvedWriteLock(merchantId, row.sku)))) {
    return { include: false, reason: "unresolved_write_lock", manualReview: true };
  }
  const rejected = await rejectedAdoptionExclusionMatch(
    merchantId,
    {
      productId: String(product._id),
      sku,
      remoteGiniId: row.remoteGiniId || "",
    },
    exclusionContext
  );
  if (rejected.excluded) return { include: false, reason: "adoption_rejected_excluded", manualReview: true };
  const liveFingerprint = sourceFingerprint(product);
  const local = evaluateLocalReadiness(product, previewContext);
  if (String(local.productType || row.productType || "simple") !== "simple") {
    return { include: false, reason: "unsupported_variant_structure" };
  }
  if (local.localEligible !== true) {
    return { include: false, reason: local.primaryBlocker || "blocked" };
  }
  if (row.proposedAction && !CATALOG_SIMPLE_ACTIONS.includes(String(row.proposedAction || ""))) {
    return { include: false, reason: "not_eligible" };
  }
  const identity = pageContext.identitiesByProduct.get(String(product._id)) || null;
  const snapshot = pageContext.snapshots.get(String(product._id)) || null;
  const adoption = pageContext.adoptions.get(String(product._id)) || null;
  const match = remoteMatchForSku(sku, pageContext.snapshotIndex);
  if (!match.ok) return { include: false, reason: match.reason, manualReview: true };
  const remote = match.remote;
  const requestedAction = remote ? "READY_TO_UPDATE_SIMPLE" : "READY_TO_CREATE_SIMPLE";
  if (row.proposedAction && CATALOG_SIMPLE_ACTIONS.includes(row.proposedAction) && row.proposedAction !== requestedAction) {
    return { include: false, reason: "action_changed", manualReview: requestedAction === "READY_TO_UPDATE_SIMPLE" };
  }
  if (requestedAction === "READY_TO_CREATE_SIMPLE") {
    if (identity?.giniProductId) return { include: false, reason: "stale_create_identity", manualReview: true };
    if (remote) return { include: false, reason: "unowned_remote_sku", manualReview: true };
    const unresolved = await findUnresolvedCreateEvidence(merchantId, sku);
    if (unresolved) return { include: false, reason: "uncertain_create_requires_reconciliation", manualReview: true };
  } else {
    if (!identity?.giniProductId) {
      return { include: false, reason: remote ? "unowned_remote_sku" : "missing_verified_identity", manualReview: true };
    }
    if (!remote) return { include: false, reason: "update_target_missing", manualReview: true };
    if (String(identity.giniProductId) !== String(remote.giniProductId)) {
      return { include: false, reason: "identity_mismatch", manualReview: true };
    }
    if (row.remoteGiniId && String(row.remoteGiniId) !== String(identity.giniProductId)) {
      return { include: false, reason: "identity_mismatch", manualReview: true };
    }
    const snapshotBlocker = snapshotOwnershipBlocker(snapshot, identity);
    if (snapshotBlocker) return { include: false, reason: snapshotBlocker, manualReview: true };
    if (!snapshot || snapshot.status !== "verified") {
      const allowed = await identityOnlyAdoptionAllowedLive(adoption, identity, {
        productId: String(product._id),
        sku,
      });
      if (!allowed.ok) return { include: false, reason: allowed.reason || "missing_adoption_evidence", manualReview: true };
    }
  }
  const approvedPrice = local.proposedPrice ?? row.proposedPrice;
  const approvedStock = local.proposedStock ?? row.proposedStock;
  if (approvedPrice == null || approvedStock == null || !Number.isFinite(Number(approvedPrice)) || !Number.isFinite(Number(approvedStock))) {
    return { include: false, reason: "invalid_approved_values" };
  }
  if (row.proposedPrice != null && Number(row.proposedPrice) !== Number(approvedPrice)) {
    return { include: false, reason: "source_changed" };
  }
  if (row.proposedStock != null && Number(row.proposedStock) !== Number(approvedStock)) {
    return { include: false, reason: "source_changed" };
  }
  const scopedStamp = scopedMappingStamp(product, previewContext);
  const item = {
    brownstoreProductId: String(product._id),
    previewResultId: String(row._id || ""),
    sku: String(sku || row.sku || ""),
    skuNormalized: normalizeGiniSku(sku || row.sku),
    productType: "simple",
    requestedAction,
    approvedPrice,
    approvedStock,
    remoteGiniId: identity?.giniProductId || remote?.giniProductId || "",
    expectedRemoteProductId: identity?.giniProductId || remote?.giniProductId || "",
    expectedVariantIds: [],
    variantSkus: [],
    sourceFingerprint: liveFingerprint,
    outboundFingerprint: outboundFingerprint(
      { ...local, proposedAction: requestedAction, proposedPrice: approvedPrice, proposedStock: approvedStock, sku },
      { commissionRevisionStamp: previewContext.commissionRevisionStamp, mappingRevisionStamp: scopedStamp }
    ),
    commissionPercentage: Number(local.commissionPercentage || row.commissionPercentage || 0),
    commissionRevisionStamp: previewContext.commissionRevisionStamp,
    mappingRevisionStamp: scopedStamp,
    commissionRule: local.commissionRule || row.commissionRule || null,
    remoteVisibility: remote?.visibility ?? row.remoteVisibility ?? null,
    proposedVisibility: requestedAction === "READY_TO_CREATE_SIMPLE" ? 0 : remote?.visibility ?? row.remoteVisibility ?? null,
    visibilityPolicy: requestedAction === "READY_TO_CREATE_SIMPLE" ? "create_hidden" : "preserve_existing",
    verificationEvidence: {
      catalogCampaign: true,
      scopedMappingStamp: scopedStamp,
      commissionRevisionStamp: previewContext.commissionRevisionStamp,
      mappingDocumentStamp,
      sourceFingerprint: liveFingerprint,
      catalogSnapshotId: String(campaign.approvalScope?.catalogSnapshotId || ""),
      remoteSkuAbsent: !remote,
      identityPresent: Boolean(identity?.giniProductId),
      remoteGiniId: identity?.giniProductId || remote?.giniProductId || "",
      approvedPrice,
      approvedStock,
      visibilityPolicy: requestedAction === "READY_TO_CREATE_SIMPLE" ? "create_hidden" : "preserve_existing",
      ...catalogIdentityOnlyAdoptionEvidence(adoption, snapshot),
    },
    status: "pending",
  };
  return { include: true, item };
}

export async function revalidateCatalogCampaignItem(
  item,
  {
    merchantId,
    mappingDocumentStamp = "",
    previewContext: providedContext = null,
    product: providedProduct = null,
    identity: providedIdentity,
    snapshot: providedSnapshot,
    exclusionContext = null,
  } = {}
) {
  const product = providedProduct || (await Product.findById(item.brownstoreProductId).select(PRODUCT_SELECT).lean());
  if (!product) return { ok: false, reason: "missing_source_product" };
  const rejected = await rejectedAdoptionExclusionMatch(
    merchantId,
    {
      productId: String(item.brownstoreProductId),
      sku: item.sku,
      remoteGiniId: item.remoteGiniId,
    },
    exclusionContext
  );
  if (rejected.excluded) return { ok: false, reason: "adoption_rejected_excluded" };
  const previewContext = providedContext || (await loadPreviewContext(merchantId, { liveDuplicateGroups: true }));
  if (mappingDocumentStamp && item.verificationEvidence?.mappingDocumentStamp && mappingDocumentStamp !== item.verificationEvidence.mappingDocumentStamp) {
    return { ok: false, reason: "mapping_changed", campaignStop: true };
  }
  if (item.commissionRevisionStamp && previewContext.commissionRevisionStamp !== item.commissionRevisionStamp) {
    return { ok: false, reason: "commission_changed", campaignStop: true };
  }
  if (sourceFingerprint(product) !== item.sourceFingerprint || effectiveParentSku(product) !== item.sku) {
    return { ok: false, reason: "source_changed" };
  }
  if (scopedMappingStamp(product, previewContext) !== (item.verificationEvidence?.scopedMappingStamp || item.mappingRevisionStamp)) {
    return { ok: false, reason: "scoped_mapping_changed" };
  }
  const identity =
    providedIdentity !== undefined
      ? providedIdentity
      : await GiniProductIdentity.findOne({
          merchantId,
          brownstoreProductId: String(item.brownstoreProductId),
        }).lean();
  if (String(item.requestedAction || "").startsWith("READY_TO_CREATE") && identity?.giniProductId) {
    return { ok: false, reason: "create_target_already_exists" };
  }
  if (String(item.requestedAction || "").startsWith("READY_TO_UPDATE")) {
    if (!identity?.giniProductId) return { ok: false, reason: "missing_verified_identity" };
    if (item.remoteGiniId && String(identity.giniProductId) !== String(item.remoteGiniId)) {
      return { ok: false, reason: "identity_mismatch" };
    }
    const snapshot =
      providedSnapshot !== undefined
        ? providedSnapshot
        : await GiniSyncSnapshot.findOne({
            merchantId,
            brownstoreProductId: String(item.brownstoreProductId),
          }).lean();
    const adoption = item.verificationEvidence?.baselineAdoptionId
      ? await latestAdoptedBaseline(merchantId, item.brownstoreProductId)
      : null;
    if ((!snapshot || snapshot.status !== "verified") && item.verificationEvidence?.identityOnlyBaseline) {
      const allowed = await identityOnlyAdoptionAllowedLive(adoption, identity, {
        productId: String(item.brownstoreProductId),
        sku: item.sku,
      });
      if (!allowed.ok) return { ok: false, reason: allowed.reason || "missing_adoption_evidence" };
    }
    if (item.verificationEvidence?.identityOnlyBaseline || item.verificationEvidence?.baselineAdoptionId) {
      if (!copiedAdoptedRemoteEvidenceComplete(item.verificationEvidence)) {
        return { ok: false, reason: "incomplete_adoption_evidence" };
      }
    }
  }
  const local = evaluateLocalReadiness(product, previewContext);
  if (Number(local.proposedPrice) !== Number(item.approvedPrice) || Number(local.proposedStock) !== Number(item.approvedStock)) {
    return { ok: false, reason: "approved_price_or_stock_changed" };
  }
  return { ok: true, product, local, previewContext };
}

export async function loadCatalogPreviewContext(merchantId) {
  return loadPreviewContext(merchantId, { liveDuplicateGroups: true });
}
