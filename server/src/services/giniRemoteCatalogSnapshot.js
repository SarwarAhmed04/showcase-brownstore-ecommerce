import { GiniRemoteCatalogSnapshot } from "../models/GiniRemoteCatalogSnapshot.js";
import { GiniRemoteCatalogProduct } from "../models/GiniRemoteCatalogProduct.js";
import { GiniClientError, giniListProducts } from "./giniClient.js";
import { compareRemoteCategoryMapping } from "./giniCollectionMapping.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import { waitForGiniRetry } from "../utils/giniRetry.js";
import { isSupportedVariantShape } from "../utils/giniVariantPlan.js";

export const CATALOG_PER_PAGE = 100;
export const CATALOG_PAGE_DELAY_MS = 200;
export const SNAPSHOT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const SNAPSHOT_REFRESH_MARGIN_MS = 30 * 60 * 1000;
const MAX_RETRIES = 4;

let sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function setGiniCatalogSnapshotSleep(fn) {
  sleepImpl = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

function sleep(ms) {
  return sleepImpl(ms);
}

function finiteNumber(value) {
  if (value == null || value === "") return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

export function snapshotProductFromListRow(row = {}, fetchedAt = new Date()) {
  const giniProductId = String(row?.id ?? "").trim();
  const price = finiteNumber(row.price ?? row.final_price);
  const quantity = finiteNumber(row.quantity);
  const visibility = row.is_visible;
  const categoryRaw = row.category_id ?? row.category?.id;
  const subcategoryRaw = row.subcategory_id ?? row.subcategory?.id;
  const variants = Array.isArray(row.variants) ? row.variants : null;
  const variantSkus = variants ? variants.map((item) => String(item?.sku || "").trim()).filter(Boolean) : [];
  return {
    giniProductId,
    sku: String(row.sku || ""),
    skuNormalized: normalizeGiniSku(row.sku),
    price,
    quantity,
    visibility: visibility === undefined ? null : visibility,
    hasPrice: price != null,
    hasStock: quantity != null,
    hasVisibility: visibility !== undefined && visibility !== null && visibility !== "",
    categoryId: categoryRaw == null || categoryRaw === "" ? "" : String(categoryRaw),
    subcategoryId: subcategoryRaw == null || subcategoryRaw === "" ? "" : String(subcategoryRaw),
    categoryAvailable: categoryRaw != null && categoryRaw !== "",
    subcategoryAvailable: subcategoryRaw != null && subcategoryRaw !== "",
    productType: String(row.product_type || row.type || ""),
    variantCount: variants ? variants.length : null,
    variantsAvailable: Array.isArray(row.variants),
    variantSkus,
    fetchedAt,
  };
}

export function snapshotIsFresh(snapshot, now = Date.now()) {
  if (!snapshot?.fetchedAt) return false;
  return now - new Date(snapshot.fetchedAt).getTime() <= SNAPSHOT_MAX_AGE_MS;
}

export function snapshotNeedsRefresh(snapshot, now = Date.now()) {
  if (!snapshotCanProveAbsence(snapshot)) return true;
  return now - new Date(snapshot.fetchedAt).getTime() >= SNAPSHOT_MAX_AGE_MS - SNAPSHOT_REFRESH_MARGIN_MS;
}

export function snapshotCanProveAbsence(snapshot) {
  const uniqueCount = Number(snapshot?.uniqueCount);
  const expectedTotal = Number(snapshot?.expectedTotal);
  return Boolean(
    snapshot?.complete === true &&
      snapshot?.status === "complete" &&
      snapshotIsFresh(snapshot) &&
      Number(snapshot?.duplicateRemoteIds || 0) === 0 &&
      Number(snapshot?.missingIdentityCount || 0) === 0 &&
      !(snapshot?.failedPages || []).length &&
      Number.isFinite(uniqueCount) &&
      Number.isFinite(expectedTotal) &&
      uniqueCount === expectedTotal
  );
}

async function requestWithRetry(fn) {
  let attempt = 0;
  while (true) {
    try {
      const result = await fn();
      const remaining = Number(result?.rateLimitRemaining);
      if (Number.isFinite(remaining) && remaining <= 2) await sleep(1500);
      return { result, retryCount: attempt };
    } catch (err) {
      attempt += 1;
      if (err && typeof err === "object") err.retryCount = attempt;
      const retryable = ["rate_limited", "timeout", "network_error", "server_error"].includes(err?.code);
      if (!retryable || attempt > MAX_RETRIES) throw err;
      const waited = await waitForGiniRetry(err, attempt, sleep);
      if (!waited) throw err;
    }
  }
}

function failureTelemetry(err, page) {
  return {
    failedPage: page,
    httpStatus: Number(err?.httpStatus) || 0,
    errorClassification: String(err?.classification || err?.code || "request_failed"),
    retryCount: Number(err?.retryCount) || 0,
    rateLimitRemaining: err?.rateLimitRemaining == null ? "" : String(err.rateLimitRemaining),
    retryAfter: err?.retryAfter == null ? "" : String(err.retryAfter),
    lastError: err?.message || "Gini catalog page failed.",
  };
}

async function persistPage({ snapshot, rows, seenIds, fetchedAt, listPage }) {
  const ops = [];
  const pageIds = new Set();
  let duplicates = 0;
  for (const raw of rows) {
    const mapped = snapshotProductFromListRow(raw, fetchedAt);
    if (!mapped.giniProductId) continue;
    const duplicateInPage = pageIds.has(mapped.giniProductId);
    const existingPage = seenIds.has(mapped.giniProductId) ? seenIds.get(mapped.giniProductId) : null;
    const duplicateAcrossPages =
      existingPage != null &&
      ((Number(existingPage) > 0 && Number(existingPage) !== Number(listPage)) || (Number(existingPage) === 0 && Number(listPage) > 1));
    const duplicateRemoteId = duplicateInPage || duplicateAcrossPages;
    if (duplicateRemoteId) duplicates += 1;
    pageIds.add(mapped.giniProductId);
    seenIds.set(mapped.giniProductId, Number(listPage) || existingPage || 0);
    ops.push({
      updateOne: {
        filter: { snapshotId: String(snapshot._id), giniProductId: mapped.giniProductId },
        update: {
          $set: {
            merchantId: snapshot.merchantId,
            snapshotId: String(snapshot._id),
            previewJobId: snapshot.previewJobId,
            ...mapped,
            listPage: Number(listPage) || 0,
            duplicateRemoteId,
          },
        },
        upsert: true,
      },
    });
  }
  if (ops.length) await GiniRemoteCatalogProduct.bulkWrite(ops, { ordered: false });
  return { duplicates, accepted: ops.length };
}

async function recountSnapshotProducts(snapshotId) {
  const rows = await GiniRemoteCatalogProduct.find({ snapshotId: String(snapshotId) })
    .select("giniProductId sku quantity visibility hasVisibility hasStock duplicateRemoteId listPage")
    .lean();
  let hiddenCount = 0;
  let zeroStockCount = 0;
  let missingIdentityCount = 0;
  let duplicateRemoteIds = 0;
  const seen = new Map();
  for (const row of rows) {
    if (!String(row.sku || "").trim()) missingIdentityCount += 1;
    if (row.duplicateRemoteId) duplicateRemoteIds += 1;
    if (row.hasVisibility && (row.visibility === 0 || row.visibility === "0" || row.visibility === false || row.visibility === "hidden")) {
      hiddenCount += 1;
    }
    if (row.hasStock && row.quantity === 0) zeroStockCount += 1;
    seen.set(String(row.giniProductId), Number(row.listPage) || 0);
  }
  return {
    uniqueCount: rows.length,
    hiddenCount,
    zeroStockCount,
    missingIdentityCount,
    duplicateRemoteIds,
    seenIds: seen,
  };
}

export async function inspectSnapshotConsistency(snapshot, { merchantId } = {}) {
  const reasons = [];
  if (!snapshot) {
    return { ok: false, reasons: ["missing_snapshot"], freshFetchRequired: true, uniqueCount: 0 };
  }
  if (merchantId && String(snapshot.merchantId) !== String(merchantId)) reasons.push("merchant_scope_mismatch");
  if (snapshot.catalogScope && snapshot.catalogScope !== "entire_merchant_catalog") reasons.push("catalog_scope_mismatch");
  if (snapshot.includesHidden === false || snapshot.includesZeroStock === false) reasons.push("catalog_scope_mismatch");
  if ((Number(snapshot.page) || 0) > 0 && !snapshotIsFresh(snapshot)) reasons.push("stale_snapshot");

  const snapshotId = String(snapshot._id || snapshot.id || "");
  const counts = snapshotId ? await recountSnapshotProducts(snapshotId) : { uniqueCount: 0, duplicateRemoteIds: 0, seenIds: new Map() };
  const uniqueCount = counts.uniqueCount;
  const page = Number(snapshot.page) || 0;
  const lastPage = Number(snapshot.lastPage) || 0;
  const perPage = Number(snapshot.perPage) || CATALOG_PER_PAGE;
  const expectedTotal = Number(snapshot.expectedTotal) || 0;

  if (uniqueCount !== Number(snapshot.uniqueCount || 0) && page > 0) reasons.push("stored_row_count_mismatch");
  if (Number(snapshot.duplicateRemoteIds || 0) > 0 || counts.duplicateRemoteIds > 0) reasons.push("duplicate_remote_ids");
  if (page > 0 && lastPage > 0 && page > lastPage) reasons.push("page_ahead_of_last_page");
  if (page > 0 && lastPage > 0 && page < lastPage) {
    const expectedThroughPage = page * perPage;
    if (uniqueCount !== expectedThroughPage) reasons.push("missing_rows_or_boundary_mismatch");
    if (expectedTotal && expectedTotal <= (page - 1) * perPage) reasons.push("total_inconsistent_with_page");
    if (expectedTotal && expectedTotal < uniqueCount) reasons.push("unique_count_exceeds_total");
  }
  if (page > 0 && lastPage > 0 && page >= lastPage && expectedTotal && uniqueCount !== expectedTotal) {
    reasons.push("complete_page_total_mismatch");
  }
  if (page > 1 && uniqueCount > 0) {
    const unpaged = await GiniRemoteCatalogProduct.countDocuments({
      snapshotId,
      $or: [{ listPage: 0 }, { listPage: { $exists: false } }, { listPage: null }],
    });
    const paged = await GiniRemoteCatalogProduct.countDocuments({ snapshotId, listPage: { $gt: 0 } });
    if (paged > 0) {
      const pages = (await GiniRemoteCatalogProduct.distinct("listPage", { snapshotId, listPage: { $gt: 0 } }))
        .map(Number)
        .filter((value) => value > 0)
        .sort((a, b) => a - b);
      const firstPaged = pages[0] || 1;
      if (unpaged > 0 && firstPaged > 1 && unpaged !== (firstPaged - 1) * perPage) {
        reasons.push("missing_rows_or_boundary_mismatch");
      }
      const expectedStart = unpaged > 0 ? firstPaged : 1;
      for (let index = 0; index < pages.length; index += 1) {
        if (pages[index] !== expectedStart + index) {
          reasons.push("pagination_ordering_gap");
          break;
        }
      }
      const lastPaged = pages[pages.length - 1] || 0;
      if (lastPaged && page && lastPaged !== page) reasons.push("pagination_ordering_gap");
    }
  }

  const freshFetchRequired = reasons.some((reason) =>
    ["merchant_scope_mismatch", "catalog_scope_mismatch", "stale_snapshot", "duplicate_remote_ids", "missing_rows_or_boundary_mismatch", "pagination_ordering_gap", "stored_row_count_mismatch"].includes(reason)
  );
  return { ok: reasons.length === 0, reasons, uniqueCount, freshFetchRequired };
}

function resumeStartPage(snapshot) {
  const failed = (snapshot?.failedPages || []).map(Number).filter((page) => page > 0);
  const next = Number(snapshot?.page) > 0 ? Number(snapshot.page) + 1 : 1;
  if (!failed.length) return Math.max(1, next);
  return Math.max(1, Math.min(next, ...failed));
}

export async function ensureCatalogSnapshot({ merchantId, previewJobId }) {
  const existing = await GiniRemoteCatalogSnapshot.findOne({ previewJobId: String(previewJobId) });
  if (existing) return existing;
  return GiniRemoteCatalogSnapshot.create({
    merchantId: String(merchantId),
    previewJobId: String(previewJobId),
    status: "fetching",
    complete: false,
    perPage: CATALOG_PER_PAGE,
    catalogScope: "entire_merchant_catalog",
    includesHidden: true,
    includesZeroStock: true,
  });
}

async function markSnapshotFailure(snapshot, { page, failedPages, telemetry, status = "failed", reasons = [], needsFreshFetch = false }) {
  snapshot.status = status;
  snapshot.complete = false;
  snapshot.failedPages = failedPages;
  snapshot.failedPage = telemetry?.failedPage || page || 0;
  snapshot.httpStatus = telemetry?.httpStatus || 0;
  snapshot.errorClassification = telemetry?.errorClassification || "";
  snapshot.retryCount = telemetry?.retryCount || 0;
  snapshot.rateLimitRemaining = telemetry?.rateLimitRemaining || "";
  snapshot.retryAfter = telemetry?.retryAfter || "";
  snapshot.lastError = telemetry?.lastError || snapshot.lastError || "Gini catalog snapshot is incomplete.";
  snapshot.consistencyReasons = reasons;
  snapshot.needsFreshFetch = Boolean(needsFreshFetch);
  await snapshot.save();
  return snapshot.toObject();
}

export async function fetchCatalogSnapshot({
  merchantId,
  previewJobId,
  credentials,
  shouldStop = async () => "",
  onProgress = async () => {},
} = {}) {
  const snapshot = await ensureCatalogSnapshot({ merchantId, previewJobId });
  if (snapshot.complete && snapshotIsFresh(snapshot)) {
    const consistency = await inspectSnapshotConsistency(snapshot, { merchantId });
    if (consistency.ok && snapshotCanProveAbsence(snapshot)) {
      return { snapshot: snapshot.toObject ? snapshot.toObject() : snapshot, stopped: "", failed: false };
    }
  }

  if ((Number(snapshot.page) || 0) > 0 || (snapshot.failedPages || []).length) {
    const consistency = await inspectSnapshotConsistency(snapshot, { merchantId });
    if (!consistency.ok) {
      const failed = await markSnapshotFailure(snapshot, {
        page: snapshot.failedPage || snapshot.page || 0,
        failedPages: snapshot.failedPages || [],
        telemetry: {
          failedPage: snapshot.failedPage || 0,
          lastError: `Catalog snapshot cannot be reused: ${consistency.reasons.join(", ")}. A fresh fetch is necessary.`,
          errorClassification: consistency.reasons[0] || "inconsistent_snapshot",
        },
        status: consistency.reasons.includes("stale_snapshot") ? "stale" : "incomplete",
        reasons: consistency.reasons,
        needsFreshFetch: true,
      });
      await onProgress(failed);
      return { snapshot: failed, stopped: "", failed: true, paused: true, needsFreshFetch: true };
    }
  }

  const recounted = await recountSnapshotProducts(snapshot._id);
  const seenIds = recounted.seenIds;
  let page = resumeStartPage(snapshot);
  let lastPage = Number(snapshot.lastPage) || 0;
  let expectedTotal = Number(snapshot.expectedTotal) || 0;
  let failedPages = [...(snapshot.failedPages || [])].map(Number).filter((value) => value > 0);

  snapshot.status = "fetching";
  snapshot.complete = false;
  snapshot.needsFreshFetch = false;
  snapshot.consistencyReasons = [];
  await snapshot.save();

  while (true) {
    const stop = await shouldStop();
    if (stop) return { snapshot: await GiniRemoteCatalogSnapshot.findById(snapshot._id).lean(), stopped: stop };
    let listed;
    let retryCount = 0;
    try {
      const fetched = await requestWithRetry(() =>
        giniListProducts({ ...credentials, timeoutMs: 15000 }, { page, per_page: CATALOG_PER_PAGE })
      );
      listed = fetched.result;
      retryCount = fetched.retryCount;
    } catch (err) {
      if (!failedPages.includes(page)) failedPages.push(page);
      const failed = await markSnapshotFailure(snapshot, {
        page,
        failedPages,
        telemetry: { ...failureTelemetry(err, page), retryCount: Number(err?.retryCount) || retryCount },
      });
      await onProgress(failed);
      return { snapshot: failed, stopped: "", failed: true, paused: true };
    }

    const failPage = async (message, classification) => {
      if (!failedPages.includes(page)) failedPages.push(page);
      const failed = await markSnapshotFailure(snapshot, {
        page,
        failedPages,
        telemetry: {
          failedPage: page,
          httpStatus: Number(listed?.httpStatus) || 200,
          errorClassification: classification,
          retryCount,
          rateLimitRemaining: listed?.rateLimitRemaining == null ? "" : String(listed.rateLimitRemaining),
          retryAfter: "",
          lastError: message,
        },
        status: "incomplete",
      });
      await onProgress(failed);
      return { snapshot: failed, stopped: "", failed: true, paused: true };
    };

    if (!Array.isArray(listed.json?.data) || !listed.json?.meta) {
      return failPage("Gini catalog page was incomplete.", "incomplete_catalog");
    }

    const rows = listed.json.data;
    const meta = listed.json.meta;
    const pageLast = Number(meta.last_page);
    const pageTotal = Number(meta.total);
    const currentPage = Number(meta.current_page) || page;
    if (!Number.isFinite(pageLast) || pageLast < 1 || !Number.isFinite(pageTotal) || pageTotal < 0) {
      return failPage("Gini catalog total or last page was missing.", "incomplete_catalog");
    }
    if (currentPage !== page) {
      return failPage("Gini catalog page number did not match the requested page.", "pagination_order_mismatch");
    }
    if (lastPage && pageLast !== lastPage) {
      return failPage("Gini catalog last page changed during pagination.", "catalog_drift");
    }
    if (expectedTotal && pageTotal !== expectedTotal) {
      return failPage("Gini catalog total changed during pagination.", "catalog_drift");
    }
    if (!rows.length && page < pageLast) {
      return failPage("Gini catalog page was missing before the last page.", "missing_page");
    }
    if (page < pageLast && rows.length !== CATALOG_PER_PAGE) {
      return failPage("Gini catalog page boundary was inconsistent.", "boundary_mismatch");
    }

    lastPage = pageLast;
    expectedTotal = pageTotal;
    const fetchedAt = new Date();
    await GiniRemoteCatalogProduct.deleteMany({ snapshotId: String(snapshot._id), listPage: page });
    const afterDelete = await recountSnapshotProducts(snapshot._id);
    seenIds.clear();
    for (const [id, storedPage] of afterDelete.seenIds.entries()) seenIds.set(id, storedPage);
    await persistPage({ snapshot, rows, seenIds, fetchedAt, listPage: page });
    const counts = await recountSnapshotProducts(snapshot._id);
    failedPages = failedPages.filter((value) => value !== page);

    snapshot.page = page;
    snapshot.lastPage = lastPage;
    snapshot.expectedTotal = expectedTotal;
    snapshot.uniqueCount = counts.uniqueCount;
    snapshot.fetchedCount = counts.uniqueCount;
    snapshot.duplicateRemoteIds = counts.duplicateRemoteIds;
    snapshot.missingIdentityCount = counts.missingIdentityCount;
    snapshot.hiddenCount = counts.hiddenCount;
    snapshot.zeroStockCount = counts.zeroStockCount;
    snapshot.failedPages = failedPages;
    snapshot.failedPage = failedPages[0] || 0;
    snapshot.httpStatus = Number(listed.httpStatus) || 200;
    snapshot.errorClassification = "";
    snapshot.retryCount = retryCount;
    snapshot.rateLimitRemaining = listed.rateLimitRemaining == null ? "" : String(listed.rateLimitRemaining);
    snapshot.retryAfter = "";
    snapshot.fetchedAt = fetchedAt;
    snapshot.lastError = "";
    await snapshot.save();
    await onProgress(snapshot.toObject());

    if (page >= lastPage) break;
    page += 1;
    await sleep(CATALOG_PAGE_DELAY_MS);
  }

  const counts = await recountSnapshotProducts(snapshot._id);
  const complete =
    snapshot.page >= snapshot.lastPage &&
    snapshot.lastPage > 0 &&
    failedPages.length === 0 &&
    counts.duplicateRemoteIds === 0 &&
    counts.missingIdentityCount === 0 &&
    counts.uniqueCount === expectedTotal &&
    counts.uniqueCount === snapshot.uniqueCount;
  snapshot.uniqueCount = counts.uniqueCount;
  snapshot.fetchedCount = counts.uniqueCount;
  snapshot.complete = complete;
  snapshot.status = complete ? "complete" : "incomplete";
  snapshot.fetchedAt = new Date();
  snapshot.failedPages = failedPages;
  if (!complete && !snapshot.lastError) {
    snapshot.lastError = "Gini catalog snapshot did not match the expected total or unique product count.";
  }
  if (complete) {
    snapshot.lastError = "";
    snapshot.failedPage = 0;
    snapshot.needsFreshFetch = false;
    snapshot.consistencyReasons = [];
  }
  await snapshot.save();
  const consistency = await inspectSnapshotConsistency(snapshot, { merchantId });
  if (complete && !consistency.ok) {
    snapshot.complete = false;
    snapshot.status = "incomplete";
    snapshot.consistencyReasons = consistency.reasons;
    snapshot.needsFreshFetch = consistency.freshFetchRequired;
    snapshot.lastError = `Catalog snapshot cannot be reused: ${consistency.reasons.join(", ")}. A fresh fetch is necessary.`;
    await snapshot.save();
  }
  await onProgress(snapshot.toObject());
  return { snapshot: snapshot.toObject(), stopped: "", failed: !snapshot.complete, paused: !snapshot.complete };
}

export async function loadCatalogSnapshotIndex(snapshotId) {
  const rows = await GiniRemoteCatalogProduct.find({ snapshotId: String(snapshotId) }).lean();
  const exactBySku = new Map();
  const normalizedBySku = new Map();
  const byId = new Map();
  for (const row of rows) {
    byId.set(String(row.giniProductId), row);
    const exact = String(row.sku || "");
    if (exact) {
      const list = exactBySku.get(exact) || [];
      list.push(row);
      exactBySku.set(exact, list);
    }
    const normalized = row.skuNormalized || normalizeGiniSku(row.sku);
    if (normalized) {
      const list = normalizedBySku.get(normalized) || [];
      list.push(row);
      normalizedBySku.set(normalized, list);
    }
  }
  return { rows, exactBySku, normalizedBySku, byId };
}

function blocked(result, blocker, state = "ambiguous_match") {
  return {
    remoteVerificationState: state,
    proposedAction: "BLOCKED",
    blockers: [...new Set([...(result.blockers || []), blocker])],
    primaryBlocker: blocker,
    remoteComplete: true,
    provisional: false,
    verificationBasis: "catalog_snapshot",
    needsLiveVerification: false,
  };
}

function needsLive(result, reason) {
  return {
    remoteVerificationState: "remote_verification_pending",
    proposedAction: result.proposedAction === "UNSUPPORTED_OPERATION" ? "UNSUPPORTED_OPERATION" : "REMOTE_VERIFICATION_REQUIRED",
    blockers: result.blockers || [],
    primaryBlocker: result.primaryBlocker || "",
    remoteComplete: false,
    provisional: true,
    verificationBasis: reason,
    needsLiveVerification: true,
  };
}

export function classifyAgainstCatalogSnapshot({ result, snapshot, index, identity = null } = {}) {
  const sku = String(result?.sku || "");
  if (!sku) {
    return blocked(result, "missing_sku", "remote_verification_pending");
  }
  if (!snapshot?.complete || snapshot?.status !== "complete" || !snapshotIsFresh(snapshot)) {
    return needsLive(result, snapshot?.status === "stale" || (snapshot?.complete && !snapshotIsFresh(snapshot)) ? "stale_snapshot" : "incomplete_snapshot");
  }

  const exact = index.exactBySku.get(sku) || [];
  const normalized = index.normalizedBySku.get(normalizeGiniSku(sku)) || [];
  if (exact.length > 1 || (exact.length === 0 && normalized.length > 1)) {
    return blocked(result, "ambiguous_remote_identity");
  }
  if (exact.length === 0 && normalized.length === 1 && String(normalized[0].sku) !== sku) {
    return blocked(result, "normalization_collision");
  }

  if (exact.length === 1) {
    const remote = exact[0];
    if (identity?.giniProductId && String(identity.giniProductId) !== String(remote.giniProductId)) {
      return needsLive(result, "identity_conflict");
    }
    if (result.productType !== "simple" || isSupportedVariantShape(result.productType)) {
      return needsLive(result, "variant_detail_required");
    }
    if (remote.variantsAvailable && Number(remote.variantCount) > 0) {
      return needsLive(result, "variant_detail_required");
    }
    if (!remote.hasPrice || !remote.hasStock) {
      return needsLive(result, "missing_snapshot_fields");
    }
    const remotePrice = Number(remote.price);
    const remoteStock = Number(remote.quantity);
    const priceSame = remotePrice === Number(result.proposedPrice);
    const stockSame = remoteStock === Number(result.proposedStock);
    const categoryCheck = compareRemoteCategoryMapping({
      remoteAvailable: Boolean(remote.categoryAvailable && remote.subcategoryAvailable),
      remoteCategoryId: remote.categoryId,
      remoteSubcategoryId: remote.subcategoryId,
      mappedCategoryId: result?.mappingStatus?.collection?.giniCategoryId,
      mappedSubcategoryId: result?.mappingStatus?.collection?.giniSubcategoryId,
    });
    return {
      remoteVerificationState: "snapshot_compared",
      remoteGiniId: String(remote.giniProductId),
      remoteSku: remote.sku || sku,
      remotePrice,
      remoteStock,
      priceDifference: result.proposedPrice != null ? Number(result.proposedPrice) - remotePrice : null,
      remoteVisibility: remote.hasVisibility ? remote.visibility : null,
      proposedVisibility: remote.hasVisibility ? remote.visibility : result.proposedVisibility,
      visibilityPolicy: "preserve_existing",
      visibilityChangeProposed: false,
      proposedAction: priceSame && stockSame ? "UP_TO_DATE" : "READY_TO_UPDATE_SIMPLE",
      blockers: result.blockers || [],
      primaryBlocker: "",
      remoteComplete: true,
      remoteVerifiedAt: null,
      provisional: true,
      verificationBasis: "catalog_snapshot",
      needsLiveVerification: false,
      remoteCategoryId: remote.categoryId || "",
      remoteSubcategoryId: remote.subcategoryId || "",
      remoteCategoryCheck: categoryCheck,
    };
  }

  if (identity?.giniProductId) {
    return needsLive(result, "identity_conflict");
  }
  if (!snapshotCanProveAbsence(snapshot)) {
    return needsLive(result, "incomplete_snapshot");
  }
  if (result.productType !== "simple") {
    return needsLive(result, "variant_detail_required");
  }
  if (!result.localEligible) {
    return {
      ...needsLive(result, "catalog_snapshot"),
      proposedAction: "BLOCKED",
      remoteComplete: true,
      needsLiveVerification: false,
    };
  }
  const categoryCheck = compareRemoteCategoryMapping({
    remoteAvailable: false,
    mappedCategoryId: result?.mappingStatus?.collection?.giniCategoryId,
    mappedSubcategoryId: result?.mappingStatus?.collection?.giniSubcategoryId,
  });
  return {
    remoteVerificationState: "snapshot_create_candidate",
    remoteGiniId: "",
    remoteSku: "",
    remotePrice: null,
    remoteStock: null,
    priceDifference: null,
    remoteVisibility: null,
    proposedVisibility: 0,
    visibilityPolicy: "new_products_hidden",
    visibilityChangeProposed: false,
    proposedAction: "READY_TO_CREATE_SIMPLE",
    blockers: result.blockers || [],
    primaryBlocker: "",
    remoteComplete: true,
    remoteVerifiedAt: null,
    provisional: true,
    verificationBasis: "complete_snapshot_absence",
    needsLiveVerification: false,
    remoteCategoryCheck: categoryCheck,
  };
}

export function buildCatalogIndexFromRows(rows = []) {
  const exactBySku = new Map();
  const normalizedBySku = new Map();
  const byId = new Map();
  for (const row of rows) {
    byId.set(String(row.giniProductId), row);
    const exact = String(row.sku || "");
    if (exact) {
      const list = exactBySku.get(exact) || [];
      list.push(row);
      exactBySku.set(exact, list);
    }
    const normalized = row.skuNormalized || normalizeGiniSku(row.sku);
    if (normalized) {
      const list = normalizedBySku.get(normalized) || [];
      list.push(row);
      normalizedBySku.set(normalized, list);
    }
  }
  return { rows, exactBySku, normalizedBySku, byId };
}
