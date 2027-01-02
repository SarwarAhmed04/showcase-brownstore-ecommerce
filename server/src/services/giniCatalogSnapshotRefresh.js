import mongoose from "mongoose";
import { GiniChangedSyncCampaign } from "../models/GiniChangedSyncCampaign.js";
import { GiniChangedSyncCampaignItem } from "../models/GiniChangedSyncCampaignItem.js";
import { GiniChangedSyncCampaignConfirmation } from "../models/GiniChangedSyncCampaignConfirmation.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { GiniRemoteCatalogSnapshot } from "../models/GiniRemoteCatalogSnapshot.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniClientError } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { catalogScopeFingerprint, isCatalogCampaignScope } from "./giniCatalogCampaignScope.js";
import { catalogPageContext, remoteMatchForSku } from "./giniCatalogCampaignRevalidation.js";
import {
  fetchCatalogSnapshot,
  snapshotCanProveAbsence,
  snapshotNeedsRefresh,
} from "./giniRemoteCatalogSnapshot.js";
import { isGiniRateLimited, rateLimitCooldownMs } from "./giniRateLimit.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";

const REFRESHABLE_STATUSES = ["prepared", "confirmed", "paused", "interrupted", "failed", "reconciliation_required"];
const ACTIVE_REFRESH_STATUSES = ["fetching", "revalidating"];

let refreshWorker = null;
let refreshSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let refreshGate = null;

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

export function setGiniCatalogSnapshotRefreshSleep(fn) {
  refreshSleep = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function setGiniCatalogSnapshotRefreshGate(fn) {
  refreshGate = typeof fn === "function" ? fn : null;
}

export function waitForGiniCatalogSnapshotRefresh() {
  return refreshWorker || Promise.resolve();
}

function refreshPreviewJobId(campaignId) {
  return `campaign-refresh:${campaignId}:${new mongoose.Types.ObjectId()}`;
}

async function touchRefresh(campaignId, patch = {}) {
  await GiniChangedSyncCampaign.updateOne(
    { _id: campaignId },
    { $set: { lastActivityAt: new Date(), heartbeatAt: new Date(), ...patch } }
  );
}

async function loadRefreshControl(campaignId) {
  return GiniChangedSyncCampaign.findById(campaignId).lean();
}

async function refreshShouldStop(campaignId, { automatic = false } = {}) {
  if (typeof refreshGate === "function") {
    const gate = await refreshGate(await loadRefreshControl(campaignId));
    if (gate === "cancel") return "cancelled";
    if (gate === "pause") return "paused";
    if (gate === "interrupt") return "interrupted";
  }
  const live = await loadRefreshControl(campaignId);
  if (!live) return "interrupted";
  if (live.cancelRequested || live.status === "cancelled") return "cancelled";
  if (automatic && (live.pauseRequested || live.status === "pausing")) return "paused";
  return "";
}

async function waitForRefreshRateLimit(campaignId, snapshot, automatic) {
  const waitMs = rateLimitCooldownMs(snapshot?.retryAfter);
  await touchRefresh(campaignId, {
    snapshotRefreshStatus: "fetching",
    snapshotRefreshError: "Gini rate limit reached. Snapshot refresh will continue after Retry-After.",
    rateLimitCooldownUntil: new Date(Date.now() + waitMs),
    rateLimitRetryAfter: String(snapshot?.retryAfter || ""),
  });
  await refreshSleep(waitMs);
  const stopped = await refreshShouldStop(campaignId, { automatic });
  if (stopped) return stopped;
  await touchRefresh(campaignId, {
    rateLimitCooldownUntil: null,
    snapshotRefreshError: "",
  });
  return "";
}

async function fetchFreshCampaignSnapshot(campaign, { automatic = false } = {}) {
  const credentials = await resolveGiniCredentials();
  let previewJobId = String(campaign.snapshotRefreshSnapshotId || "").startsWith("pending:")
    ? String(campaign.snapshotRefreshSnapshotId).slice("pending:".length)
    : "";
  if (!previewJobId) {
    previewJobId = refreshPreviewJobId(campaign._id);
    await touchRefresh(campaign._id, {
      snapshotRefreshStatus: "fetching",
      snapshotRefreshSnapshotId: `pending:${previewJobId}`,
      snapshotRefreshError: "",
    });
  }

  while (true) {
    const stopped = await refreshShouldStop(campaign._id, { automatic });
    if (stopped) return { stopped, snapshot: null };
    const result = await fetchCatalogSnapshot({
      merchantId: campaign.merchantId,
      previewJobId,
      credentials,
      shouldStop: async () => refreshShouldStop(campaign._id, { automatic }),
      onProgress: async (snapshot) => {
        await GiniRemoteCatalogSnapshot.updateOne(
          { _id: snapshot._id },
          {
            $set: {
              campaignId: String(campaign._id),
              purpose: "campaign_refresh",
              sourcePreviewJobId: String(campaign.previewJobId || ""),
            },
          }
        );
        await touchRefresh(campaign._id, {
          snapshotRefreshStatus: "fetching",
          snapshotRefreshError: snapshot.lastError || "",
        });
      },
    });
    if (result.stopped) return { stopped: result.stopped, snapshot: result.snapshot };
    const snapshot = result.snapshot || (await GiniRemoteCatalogSnapshot.findOne({ previewJobId }).lean());
    if (snapshot && snapshotCanProveAbsence(snapshot)) return { stopped: "", snapshot };
    const rateLimited =
      snapshot?.errorClassification === "rate_limited" ||
      /rate[- ]limit/i.test(snapshot?.lastError || "") ||
      isGiniRateLimited({ code: snapshot?.errorClassification });
    if (rateLimited) {
      const waited = await waitForRefreshRateLimit(campaign._id, snapshot, automatic);
      if (waited) return { stopped: waited, snapshot };
      continue;
    }
    fail(
      snapshot?.lastError || "A completed, consistent remote catalog snapshot is required before catalog campaign discovery.",
      409,
      "catalog_snapshot_incomplete"
    );
  }
}

function frozenItemDriftReason(item, match, identity) {
  if (!match.ok) return match.reason;
  const remote = match.remote;
  const requested = String(item.requestedAction || "");
  if (requested.startsWith("READY_TO_CREATE")) {
    if (identity?.giniProductId) return "stale_create_identity";
    if (remote) return "create_target_already_exists";
    return "";
  }
  if (requested.startsWith("READY_TO_UPDATE")) {
    if (!identity?.giniProductId) return "missing_verified_identity";
    if (!remote) return "update_target_missing";
    const expected = String(item.remoteGiniId || item.expectedRemoteProductId || identity.giniProductId || "");
    if (String(identity.giniProductId) !== expected) return "identity_mismatch";
    if (String(remote.giniProductId) !== expected) return "identity_mismatch";
    return "";
  }
  return "not_eligible";
}

async function revalidateFrozenCampaignItems(campaign, snapshot, { automatic = false } = {}) {
  let lastId = "";
  let reviewCount = 0;
  while (true) {
    const stopped = await refreshShouldStop(campaign._id, { automatic });
    if (stopped) return { reviewCount, stopped };
    const items = await GiniChangedSyncCampaignItem.find({
      campaignId: String(campaign._id),
      status: "pending",
      ...(lastId ? { _id: { $gt: lastId } } : {}),
    })
      .sort({ _id: 1 })
      .limit(100)
      .lean();
    if (!items.length) break;
    const productIds = items.map((item) => String(item.brownstoreProductId));
    const identities = await GiniProductIdentity.find({
      merchantId: campaign.merchantId,
      brownstoreProductId: { $in: productIds },
    }).lean();
    const identityByProduct = new Map(identities.map((row) => [String(row.brownstoreProductId), row]));
    const pageContext = await catalogPageContext(
      campaign.merchantId,
      String(snapshot._id),
      items.map((item) => ({ _id: item.brownstoreProductId, sku: item.sku, itemCode: item.sku }))
    );
    for (const item of items) {
      const match = remoteMatchForSku(item.sku, pageContext.snapshotIndex);
      const identity = identityByProduct.get(String(item.brownstoreProductId)) || null;
      const reason = frozenItemDriftReason(item, match, identity);
      if (!reason) continue;
      const updated = await GiniChangedSyncCampaignItem.updateOne(
        { _id: item._id, status: "pending" },
        { $set: { status: "requires_revalidation", reason, finishedAt: new Date() } }
      );
      if (updated.modifiedCount) reviewCount += 1;
    }
    lastId = String(items[items.length - 1]._id);
  }
  return { reviewCount, stopped: "" };
}

async function bindFreshSnapshot(campaign, snapshot, reviewCount) {
  const previousSnapshotId = String(campaign.catalogSnapshotId || campaign.approvalScope?.catalogSnapshotId || "");
  const nextScope = {
    ...(campaign.approvalScope || {}),
    catalogSnapshotId: String(snapshot._id),
  };
  nextScope.scopeFingerprint = catalogScopeFingerprint(nextScope);
  const bound = await GiniChangedSyncCampaign.findOneAndUpdate(
    {
      _id: campaign._id,
      catalogSnapshotId: previousSnapshotId,
      status: { $in: [...REFRESHABLE_STATUSES, "queued", "running", "pausing"] },
      cancelRequested: { $ne: true },
    },
    {
      $set: {
        catalogSnapshotId: String(snapshot._id),
        approvalScope: nextScope,
        scopeFingerprint: nextScope.scopeFingerprint,
        catalogSnapshotFetchedAt: snapshot.fetchedAt || new Date(),
        snapshotRefreshedAt: new Date(),
        snapshotRefreshStatus: "completed",
        snapshotRefreshSnapshotId: String(snapshot._id),
        snapshotRefreshError: "",
        snapshotRefreshReviewCount: reviewCount,
        lastActivityAt: new Date(),
        heartbeatAt: new Date(),
      },
    },
    { new: true }
  );
  if (!bound) {
    fail("The fresh catalog snapshot could not be bound to the frozen campaign.", 409, "catalog_snapshot_incomplete");
  }
  if (bound.confirmationId) {
    const confirmation = await GiniChangedSyncCampaignConfirmation.findOneAndUpdate(
      {
        _id: bound.confirmationId,
        campaignId: String(bound._id),
        manifestFingerprint: bound.manifestFingerprint,
      },
      { $set: { scopeFingerprint: nextScope.scopeFingerprint } },
      { new: true }
    );
    if (!confirmation || confirmation.scopeFingerprint !== nextScope.scopeFingerprint) {
      await GiniChangedSyncCampaign.updateOne(
        { _id: bound._id, catalogSnapshotId: String(snapshot._id) },
        {
          $set: {
            catalogSnapshotId: previousSnapshotId,
            approvalScope: campaign.approvalScope,
            scopeFingerprint: campaign.scopeFingerprint || campaign.approvalScope?.scopeFingerprint || "",
            catalogSnapshotFetchedAt: campaign.catalogSnapshotFetchedAt || null,
            snapshotRefreshedAt: campaign.snapshotRefreshedAt || null,
            snapshotRefreshStatus: "failed",
            snapshotRefreshSnapshotId: campaign.snapshotRefreshSnapshotId || "",
            snapshotRefreshError: "The frozen campaign confirmation could not be rebound to the fresh catalog snapshot.",
            snapshotRefreshReviewCount: campaign.snapshotRefreshReviewCount || 0,
          },
        }
      );
      fail("The frozen campaign confirmation could not be rebound to the fresh catalog snapshot.", 409, "catalog_snapshot_incomplete");
    }
  }
  return bound;
}

export async function refreshGiniChangedSyncCampaignSnapshot(campaignId, { automatic = false } = {}) {
  const campaign = await GiniChangedSyncCampaign.findById(campaignId);
  if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
  if (!isCatalogCampaignScope(campaign.approvalScope)) {
    fail("Catalog snapshot refresh is available only for catalog campaigns.", 409, "catalog_scope_required");
  }
  if (campaign.manifestFrozen !== true) {
    fail("A frozen campaign manifest is required before catalog snapshot refresh.", 409, "partial_manifest");
  }
  if (!automatic && !REFRESHABLE_STATUSES.includes(campaign.status)) {
    fail("Catalog snapshot refresh is available only for prepared, confirmed, paused, or interrupted campaigns.", 409, "refresh_not_allowed");
  }
  if (campaign.cancelRequested || campaign.status === "cancelled") {
    fail("A cancelled campaign cannot refresh its catalog snapshot.", 409, "cancelled_campaign");
  }

  await touchRefresh(campaign._id, {
    snapshotRefreshStatus: "fetching",
    snapshotRefreshError: "",
  });

  try {
    const fetched = await fetchFreshCampaignSnapshot(campaign, { automatic });
    if (fetched.stopped === "cancelled") {
      await touchRefresh(campaign._id, {
        snapshotRefreshStatus: "cancelled",
        snapshotRefreshError: "Catalog snapshot refresh was cancelled.",
      });
      return { stopped: "cancelled", reviewCount: 0, snapshot: null };
    }
    if (fetched.stopped === "paused" || fetched.stopped === "interrupted") {
      await touchRefresh(campaign._id, {
        snapshotRefreshStatus: fetched.stopped,
        snapshotRefreshError: "Catalog snapshot refresh stopped before the fresh snapshot was bound.",
      });
      return { stopped: fetched.stopped, reviewCount: 0, snapshot: null };
    }
    if (!fetched.snapshot || !snapshotCanProveAbsence(fetched.snapshot)) {
      fail(
        "A completed, consistent remote catalog snapshot is required before catalog campaign discovery.",
        409,
        "catalog_snapshot_incomplete"
      );
    }

    await touchRefresh(campaign._id, { snapshotRefreshStatus: "revalidating" });
    const live = await GiniChangedSyncCampaign.findById(campaign._id).lean();
    const reviewed = await revalidateFrozenCampaignItems(live, fetched.snapshot, { automatic });
    if (reviewed.stopped) {
      await touchRefresh(campaign._id, {
        snapshotRefreshStatus: reviewed.stopped,
        snapshotRefreshError: "Catalog snapshot refresh stopped before the fresh snapshot was bound.",
      });
      return { stopped: reviewed.stopped, reviewCount: reviewed.reviewCount, snapshot: null };
    }
    const { recountCampaign } = await import("./giniChangedSyncCampaign.js");
    await recountCampaign(campaign._id);
    const current = await GiniChangedSyncCampaign.findById(campaign._id).lean();
    const bound = await bindFreshSnapshot(current, fetched.snapshot, reviewed.reviewCount);
    return { stopped: "", reviewCount: reviewed.reviewCount, snapshot: fetched.snapshot, campaign: bound };
  } catch (err) {
    await touchRefresh(campaign._id, {
      snapshotRefreshStatus: "failed",
      snapshotRefreshError: sanitizeGiniText(err?.message || "Catalog snapshot refresh failed."),
    });
    throw err;
  }
}

export async function ensureFreshCampaignCatalogSnapshot(campaign, { automatic = true } = {}) {
  if (!campaign || !isCatalogCampaignScope(campaign.approvalScope) || campaign.manifestFrozen !== true) {
    return campaign;
  }
  const snapshotId = String(campaign.catalogSnapshotId || campaign.approvalScope?.catalogSnapshotId || "");
  const snapshot = snapshotId ? await GiniRemoteCatalogSnapshot.findById(snapshotId).lean() : null;
  if (!snapshotNeedsRefresh(snapshot)) return campaign;
  const result = await refreshGiniChangedSyncCampaignSnapshot(campaign._id, { automatic });
  if (result.stopped === "cancelled" || result.stopped === "paused" || result.stopped === "interrupted") {
    return GiniChangedSyncCampaign.findById(campaign._id);
  }
  return GiniChangedSyncCampaign.findById(campaign._id);
}

export async function startGiniChangedSyncCampaignSnapshotRefresh(input = {}, administrator = {}) {
  if (!String(administrator?.id || "").trim()) fail("Administrator authorization is required.", 403, "admin_required");
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) fail("Test the Gini connection before refreshing a catalog snapshot.", 409, "not_connected");
  const campaign = await GiniChangedSyncCampaign.findOne({ _id: input.campaignId, merchantId });
  if (!campaign) fail("Changed Sync campaign was not found.", 404, "missing_campaign");
  if (refreshWorker) fail("A catalog snapshot refresh is already running.", 409, "snapshot_refresh_running");
  if (ACTIVE_REFRESH_STATUSES.includes(campaign.snapshotRefreshStatus)) {
    fail("A catalog snapshot refresh is already running.", 409, "snapshot_refresh_running");
  }
  await touchRefresh(campaign._id, {
    snapshotRefreshStatus: "fetching",
    snapshotRefreshError: "",
  });
  refreshWorker = refreshGiniChangedSyncCampaignSnapshot(campaign._id, { automatic: false })
    .catch(() => {})
    .finally(() => {
      refreshWorker = null;
    });
  return {
    campaignId: String(campaign._id),
    snapshotRefreshStatus: "fetching",
    executionStarted: false,
  };
}

export async function markInterruptedCatalogSnapshotRefreshes() {
  await GiniChangedSyncCampaign.updateMany(
    { snapshotRefreshStatus: { $in: ACTIVE_REFRESH_STATUSES } },
    {
      $set: {
        snapshotRefreshStatus: "interrupted",
        snapshotRefreshError: "Catalog snapshot refresh interrupted before the fresh snapshot was bound.",
      },
    }
  );
}
