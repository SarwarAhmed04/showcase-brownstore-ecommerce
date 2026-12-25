import { Product } from "../models/Product.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniClientError, giniGetOrder, giniGetProduct, giniListOrders, giniListProducts } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import {
  buildBrownstoreSkuIndex,
  classifyGiniMatch,
  normalizeGiniSku,
  recommendedActionFor,
} from "../utils/giniSkuMatch.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { waitForGiniRetry } from "../utils/giniRetry.js";
import { lookupGiniVendorMappings } from "./giniVendorMapping.js";

const PER_PAGE = 100;
const PAGE_DELAY_MS = 200;
const MAX_RETRIES = 4;
const VARIANT_CONCURRENCY = 2;
const STALE_HEARTBEAT_MS = 120000;
const PROGRESS_EVERY = 10;

let worker = null;
let sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function setGiniAuditSleep(fn) {
  sleepImpl = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function waitForGiniAuditWorker() {
  return worker || Promise.resolve();
}

function sleep(ms) {
  return sleepImpl(ms);
}

async function currentMerchantId() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  return String(stored?.merchantId || "").trim();
}

function elapsedMs(job) {
  if (!job?.startedAt) return 0;
  const running = job.status === "running";
  const end = job.finishedAt
    ? new Date(job.finishedAt).getTime()
    : running
      ? Date.now()
      : new Date(job.lastActivityAt || job.updatedAt || job.startedAt).getTime();
  return Math.max(0, end - new Date(job.startedAt).getTime());
}

function publicJob(job, extras = {}) {
  if (!job) {
    return {
      status: "idle",
      complete: false,
      catalogReady: false,
      reviewState: "incomplete",
      ...extras,
    };
  }
  const catalogReady = Boolean(job.catalogReady || (job.page > 0 && job.lastPage > 0 && job.page >= job.lastPage && job.uniqueCount > 0));
  return {
    id: String(job._id),
    merchantId: job.merchantId,
    status: job.status,
    phase: job.phase,
    page: job.page,
    lastPage: job.lastPage,
    perPage: job.perPage,
    remoteTotal: job.remoteTotal,
    fetchedCount: job.fetchedCount,
    uniqueCount: job.uniqueCount,
    duplicateRemoteIds: job.duplicateRemoteIds,
    matched: job.matched,
    unmatched: job.unmatched,
    ambiguous: job.ambiguous,
    protectedCount: job.protectedCount,
    unknownProtection: job.unknownProtection,
    orderPage: job.orderPage,
    orderLastPage: job.orderLastPage,
    ordersScanned: job.ordersScanned,
    ordersChecked: job.ordersChecked || job.ordersScanned || 0,
    orderScanComplete: Boolean(job.orderScanComplete),
    catalogComplete: Boolean(job.catalogComplete || catalogReady),
    matchingComplete: Boolean(job.matchingComplete || catalogReady),
    catalogReady,
    variantStatus: job.variantStatus || (job.phase === "variants" ? "running" : "pending"),
    orderStatus: job.orderStatus || (job.phase === "orders" ? "running" : "pending"),
    variantsChecked: job.variantsChecked || 0,
    variantsDiscovered: job.variantsDiscovered || 0,
    variantRequests: job.variantRequests || 0,
    variantFailed: job.variantFailed || 0,
    orderRequests: job.orderRequests || 0,
    failedRequests: job.failedRequests || 0,
    heartbeatAt: job.heartbeatAt || job.updatedAt || null,
    lastActivityAt: job.lastActivityAt || job.updatedAt || null,
    stageStartedAt: job.stageStartedAt || null,
    stageCheckedStart: job.stageCheckedStart || 0,
    reviewState: job.complete ? "verified" : catalogReady ? "provisional" : "incomplete",
    complete: Boolean(job.complete),
    lastError: job.lastError || "",
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    elapsedMs: elapsedMs(job),
    lastSuccessfulAuditId: job.lastSuccessfulAuditId || "",
    ...extras,
  };
}

async function latestSuccessfulJob(merchantId) {
  return GiniCatalogAuditJob.findOne({ merchantId, status: "complete", complete: true })
    .sort({ finishedAt: -1, createdAt: -1 })
    .lean();
}

async function latestJob(merchantId) {
  return GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).lean();
}

async function recount(auditId, merchantId) {
  const [
    matched,
    unmatched,
    ambiguous,
    protectedCount,
    unknownProtection,
    uniqueCount,
    variantsChecked,
    variantsDiscovered,
    variantFailed,
  ] = await Promise.all([
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId, matchStatus: "matched" }),
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId, matchStatus: "unmatched" }),
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId, matchStatus: "ambiguous" }),
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId, protectionStatus: "protected" }),
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId, protectionStatus: "unknown" }),
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId }),
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId, variantStatus: "checked" }),
    GiniCatalogAuditProduct.countDocuments({
      merchantId,
      auditId,
      variantStatus: "checked",
      "variantSkus.0": { $exists: true },
    }),
    GiniCatalogAuditProduct.countDocuments({ merchantId, auditId, variantStatus: "failed" }),
  ]);
  return {
    matched,
    unmatched,
    ambiguous,
    protectedCount,
    unknownProtection,
    uniqueCount,
    variantsChecked,
    variantsDiscovered,
    variantFailed,
  };
}

async function touchJob(jobId, patch = {}) {
  const now = new Date();
  await GiniCatalogAuditJob.updateOne(
    { _id: jobId },
    { $set: { heartbeatAt: now, lastActivityAt: now, ...patch } }
  );
}

async function markStaleJobs(merchantId) {
  const cutoff = new Date(Date.now() - STALE_HEARTBEAT_MS);
  await GiniCatalogAuditJob.updateMany(
    {
      merchantId,
      status: "running",
      $or: [{ heartbeatAt: { $lt: cutoff } }, { heartbeatAt: null, updatedAt: { $lt: cutoff } }],
    },
    {
      $set: {
        status: "incomplete",
        complete: false,
        lastError: "Audit heartbeat went stale before completion.",
      },
    }
  );
}

export async function getGiniAuditStatus() {
  const merchantId = await currentMerchantId();
  if (!merchantId) {
    return publicJob(null, { merchantId: "", successful: null, display: null });
  }
  if (!worker) await markStaleJobs(merchantId);
  const [current, successful] = await Promise.all([latestJob(merchantId), latestSuccessfulJob(merchantId)]);
  let liveCounts = {};
  if (current?._id) {
    liveCounts = await recount(String(current._id), merchantId);
  }
  const currentPublic = current ? publicJob({ ...current, ...liveCounts }) : null;
  const successfulPublic = successful ? publicJob(successful) : null;
  const display =
    currentPublic?.catalogReady || currentPublic?.uniqueCount
      ? currentPublic
      : successfulPublic || currentPublic;
  return {
    ...(currentPublic || publicJob(null)),
    merchantId,
    successful: successfulPublic,
    display,
  };
}

async function requestWithRetry(fn, secrets, jobId) {
  let attempt = 0;
  while (true) {
    try {
      const result = await fn();
      const remaining = Number(result?.rateLimitRemaining);
      if (Number.isFinite(remaining) && remaining <= 2) {
        await sleep(1500);
      }
      return result;
    } catch (err) {
      attempt += 1;
      if (jobId) {
        await GiniCatalogAuditJob.updateOne({ _id: jobId }, { $inc: { failedRequests: 1 } });
      }
      const retryable =
        err?.code === "rate_limited" ||
        err?.code === "timeout" ||
        err?.code === "network_error" ||
        err?.code === "server_error";
      if (!retryable || attempt > MAX_RETRIES) {
        const message = sanitizeGiniText(err?.message || "Gini catalog request failed.", secrets);
        const wrapped = new GiniClientError(message, {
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
        const message = sanitizeGiniText(err?.message || "Gini catalog request failed.", secrets);
        const wrapped = new GiniClientError(message, {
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

async function loadBrownstoreIndex() {
  const products = [];
  const cursor = Product.find()
    .select("_id ibsherId itemCode name createdBy variants overrides")
    .lean()
    .cursor();
  for await (const doc of cursor) products.push(doc);
  return buildBrownstoreSkuIndex(products);
}

function visibilityLabel(value) {
  if (value === 1 || value === "1" || value === true || value === "visible") return "visible";
  if (value === 0 || value === "0" || value === false || value === "hidden") return "hidden";
  return String(value || "");
}

function applyMatchFields(classified) {
  const unique = classified.candidates[0];
  const matched = classified.matchStatus === "matched";
  return {
    matchStatus: classified.matchStatus,
    brownstoreProductId: matched ? unique.productId : "",
    brownstoreIbsherId: matched ? unique.ibsherId : "",
    brownstoreSku: matched ? unique.sku : "",
    brownstoreName: matched ? unique.name : "",
    vendorId: matched ? unique.vendorId : "",
    vendorName: matched ? unique.vendorName : "",
    matchCandidates: classified.candidates,
    recommendedAction: recommendedActionFor({
      matchStatus: classified.matchStatus,
      protectionStatus: "unknown",
    }),
  };
}

async function persistPageProducts({ merchantId, auditId, rows, index, seenIds }) {
  const ops = [];
  let duplicates = 0;
  for (const row of rows) {
    const giniProductId = String(row?.id ?? "");
    if (!giniProductId) continue;
    const duplicateRemoteId = seenIds.has(giniProductId);
    if (duplicateRemoteId) duplicates += 1;
    seenIds.add(giniProductId);
    const classified = classifyGiniMatch({
      sku: row.sku,
      variantSkus: [],
      index,
      duplicateRemoteId,
    });
    ops.push({
      updateOne: {
        filter: { merchantId, auditId, giniProductId },
        update: {
          $set: {
            merchantId,
            auditId,
            giniProductId,
            name: String(row.name || ""),
            sku: String(row.sku || ""),
            skuNormalized: normalizeGiniSku(row.sku),
            slug: String(row.slug || ""),
            price: Number(row.final_price ?? row.price) || 0,
            quantity: Number(row.quantity) || 0,
            visibility: visibilityLabel(row.is_visible),
            image: String(row.thumb_image || row.image || ""),
            protectionStatus: "unknown",
            duplicateRemoteId,
            variantStatus: "pending",
            ...applyMatchFields(classified),
          },
        },
        upsert: true,
      },
    });
  }
  if (ops.length) await GiniCatalogAuditProduct.bulkWrite(ops, { ordered: false });
  return duplicates;
}

async function markGiniSkuCollisions(merchantId, auditId) {
  const rows = await GiniCatalogAuditProduct.find({ merchantId, auditId })
    .select("giniProductId skuNormalized")
    .lean();
  const groups = new Map();
  for (const row of rows) {
    const key = row.skuNormalized;
    if (!key) continue;
    const list = groups.get(key) || [];
    list.push(row.giniProductId);
    groups.set(key, list);
  }
  const collided = [];
  for (const ids of groups.values()) {
    if (ids.length > 1) collided.push(...ids);
  }
  if (!collided.length) return;
  await GiniCatalogAuditProduct.updateMany(
    { merchantId, auditId, giniProductId: { $in: collided } },
    {
      $set: {
        matchStatus: "ambiguous",
        vendorId: "",
        vendorName: "",
        recommendedAction: "review_duplicate",
      },
    }
  );
}

async function mapPool(items, concurrency, workerFn) {
  let index = 0;
  const runners = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      await workerFn(items[current], current);
    }
  });
  await Promise.all(runners);
}

async function verifyVariants({ job, credentials, index, secrets }) {
  const merchantId = job.merchantId;
  const auditId = String(job._id);
  await GiniCatalogAuditProduct.updateMany(
    {
      merchantId,
      auditId,
      $or: [{ variantStatus: { $exists: false } }, { variantStatus: { $in: [null, ""] } }],
    },
    { $set: { variantStatus: "pending" } }
  );

  const pending = await GiniCatalogAuditProduct.find({
    merchantId,
    auditId,
    variantStatus: { $ne: "checked" },
  })
    .select("giniProductId sku matchStatus variantStatus")
    .sort({ matchStatus: 1, giniProductId: 1 })
    .lean();

  pending.sort((left, right) => {
    const rank = (status) => (status === "unmatched" ? 0 : status === "matched" ? 1 : 2);
    return rank(left.matchStatus) - rank(right.matchStatus);
  });

  let processed = 0;
  await mapPool(pending, VARIANT_CONCURRENCY, async (row) => {
    const current = await GiniCatalogAuditJob.findById(job._id).lean();
    if (current?.cancelRequested) return;
    try {
      const detail = await requestWithRetry(
        () => giniGetProduct({ ...credentials, timeoutMs: 15000 }, row.giniProductId),
        secrets,
        job._id
      );
      const variants = Array.isArray(detail.json?.data?.variants) ? detail.json.data.variants : [];
      const variantSkus = variants.map((item) => String(item.sku || "")).filter(Boolean);
      const classified = classifyGiniMatch({
        sku: row.sku,
        variantSkus,
        index,
        duplicateRemoteId: false,
      });
      const nextMatch =
        row.matchStatus === "ambiguous"
          ? { matchStatus: "ambiguous" }
          : applyMatchFields(classified);
      await GiniCatalogAuditProduct.updateOne(
        { merchantId, auditId, giniProductId: row.giniProductId },
        {
          $set: {
            variantSkus,
            variantStatus: "checked",
            variantCheckedAt: new Date(),
            ...nextMatch,
          },
        }
      );
      await GiniCatalogAuditJob.updateOne(
        { _id: job._id },
        { $inc: { variantRequests: 1, variantsChecked: 1, variantsDiscovered: variantSkus.length } }
      );
    } catch {
      await GiniCatalogAuditProduct.updateOne(
        { merchantId, auditId, giniProductId: row.giniProductId },
        { $set: { variantStatus: "failed" } }
      );
      await GiniCatalogAuditJob.updateOne(
        { _id: job._id },
        { $inc: { variantRequests: 1, variantFailed: 1 } }
      );
    }
    processed += 1;
    if (processed % PROGRESS_EVERY === 0) {
      const counts = await recount(auditId, merchantId);
      await touchJob(job._id, {
        phase: "variants",
        variantStatus: "running",
        catalogReady: true,
        reviewState: "provisional",
        ...counts,
      });
    }
    await sleep(PAGE_DELAY_MS);
  });

  const latest = await GiniCatalogAuditJob.findById(job._id).lean();
  if (latest?.cancelRequested) return { cancelled: true, complete: false };
  const remaining = await GiniCatalogAuditProduct.countDocuments({
    merchantId,
    auditId,
    variantStatus: { $ne: "checked" },
  });
  const counts = await recount(auditId, merchantId);
  await touchJob(job._id, {
    phase: "variants",
    variantStatus: remaining === 0 ? "complete" : "pending",
    catalogReady: true,
    reviewState: "provisional",
    ...counts,
  });
  return { cancelled: false, complete: remaining === 0 };
}

async function persistProtectedProducts(merchantId, auditId, productIds) {
  const ids = [...productIds].filter(Boolean);
  if (!ids.length) return;
  await GiniCatalogAuditProduct.updateMany(
    { merchantId, auditId, giniProductId: { $in: ids } },
    { $set: { protectionStatus: "protected", recommendedAction: "preserve_protected" } }
  );
}

async function scanOrderProtection({ job, credentials, secrets }) {
  const merchantId = job.merchantId;
  const auditId = String(job._id);
  let page = Number(job.orderPage) > 0 ? Number(job.orderPage) + 1 : 1;
  let lastPage = Number(job.orderLastPage) || 1;
  const alreadyProtected = await GiniCatalogAuditProduct.find({
    merchantId,
    auditId,
    protectionStatus: "protected",
  })
    .select("giniProductId")
    .lean();
  const protectedIds = new Set(alreadyProtected.map((row) => row.giniProductId));

  try {
    while (true) {
      const current = await GiniCatalogAuditJob.findById(job._id).lean();
      if (current?.cancelRequested) return { cancelled: true, complete: false };
      const listed = await requestWithRetry(
        () => giniListOrders({ ...credentials, timeoutMs: 15000 }, { page, per_page: PER_PAGE }),
        secrets,
        job._id
      );
      await GiniCatalogAuditJob.updateOne({ _id: job._id }, { $inc: { orderRequests: 1 } });
      if (!Array.isArray(listed.json?.data) || !listed.json?.meta) {
        return { cancelled: false, complete: false };
      }
      const rows = listed.json.data;
      const meta = listed.json.meta;
      lastPage = Number(meta.last_page) || page;
      const pageProtected = new Set();
      for (const order of rows) {
        const latest = await GiniCatalogAuditJob.findById(job._id).lean();
        if (latest?.cancelRequested) return { cancelled: true, complete: false };
        const detail = await requestWithRetry(
          () => giniGetOrder({ ...credentials, timeoutMs: 15000 }, order.id),
          secrets,
          job._id
        );
        await GiniCatalogAuditJob.updateOne({ _id: job._id }, { $inc: { orderRequests: 1 } });
        const items = Array.isArray(detail.json?.data?.items) ? detail.json.data.items : [];
        for (const item of items) {
          const productId = String(item.product_id || item.product?.id || "");
          if (productId) {
            protectedIds.add(productId);
            pageProtected.add(productId);
          }
        }
        await sleep(PAGE_DELAY_MS);
      }
      await persistProtectedProducts(merchantId, auditId, pageProtected);
      const counts = await recount(auditId, merchantId);
      await touchJob(job._id, {
        phase: "orders",
        orderStatus: "running",
        orderPage: page,
        orderLastPage: lastPage,
        ordersScanned: (Number(current?.ordersScanned) || 0) + rows.length,
        ordersChecked: (Number(current?.ordersChecked) || Number(current?.ordersScanned) || 0) + rows.length,
        catalogReady: true,
        reviewState: "provisional",
        ...counts,
      });
      if (page >= lastPage) break;
      page += 1;
      await sleep(PAGE_DELAY_MS);
    }
  } catch {
    return { cancelled: false, complete: false };
  }

  await persistProtectedProducts(merchantId, auditId, protectedIds);
  return { cancelled: false, complete: true };
}

async function fetchProductPages({ job, credentials, secrets, index, seenIds }) {
  let page = Number(job.page) > 0 ? Number(job.page) + 1 : 1;
  if (job.page > 0 && job.lastPage > 0 && job.page >= job.lastPage) {
    return { cancelled: false };
  }

  while (true) {
    const current = await GiniCatalogAuditJob.findById(job._id).lean();
    if (current?.cancelRequested) return { cancelled: true };
    const listed = await requestWithRetry(
      () => giniListProducts({ ...credentials, timeoutMs: 15000 }, { page, per_page: PER_PAGE }),
      secrets,
      job._id
    );
    if (!Array.isArray(listed.json?.data) || !listed.json?.meta) {
      throw new GiniClientError("Gini catalog page was incomplete.", { code: "incomplete_catalog" });
    }
    const rows = listed.json.data;
    const meta = listed.json.meta;
    const lastPage = Number(meta.last_page) || page;
    const remoteTotal = Number(meta.total);
    if (!Number.isFinite(remoteTotal)) {
      throw new GiniClientError("Gini catalog total was missing.", { code: "incomplete_catalog" });
    }
    const duplicates = await persistPageProducts({
      merchantId: job.merchantId,
      auditId: String(job._id),
      rows,
      index,
      seenIds,
    });
    const counts = await recount(String(job._id), job.merchantId);
    await touchJob(job._id, {
      phase: "products",
      page,
      lastPage,
      remoteTotal,
      fetchedCount: seenIds.size,
      uniqueCount: seenIds.size,
      catalogComplete: page >= lastPage,
      ...counts,
    });
    await GiniCatalogAuditJob.updateOne({ _id: job._id }, { $inc: { duplicateRemoteIds: duplicates } });
    if (page >= lastPage) break;
    page += 1;
    await sleep(PAGE_DELAY_MS);
  }
  return { cancelled: false };
}

async function runAudit(jobId) {
  const job = await GiniCatalogAuditJob.findById(jobId);
  if (!job) return;
  const credentials = await resolveGiniCredentials();
  const secrets = [credentials.clientId, credentials.clientSecret];
  const index = await loadBrownstoreIndex();
  const seenIds = new Set(
    (
      await GiniCatalogAuditProduct.find({ merchantId: job.merchantId, auditId: String(job._id) })
        .select("giniProductId")
        .lean()
    ).map((row) => row.giniProductId)
  );

  try {
    await touchJob(job._id, { status: "running", phase: job.phase || "products" });
    const catalogAlreadyFetched = Number(job.page) > 0 && Number(job.lastPage) > 0 && Number(job.page) >= Number(job.lastPage);
    if (!job.catalogComplete && !catalogAlreadyFetched) {
      const fetched = await fetchProductPages({ job, credentials, secrets, index, seenIds });
      if (fetched.cancelled) {
        await touchJob(job._id, { status: "cancelled", complete: false, finishedAt: new Date() });
        return;
      }
    }

    const afterFetch = await GiniCatalogAuditJob.findById(job._id).lean();
    const uniqueCount = await GiniCatalogAuditProduct.countDocuments({
      merchantId: job.merchantId,
      auditId: String(job._id),
    });
    if (Number(afterFetch?.remoteTotal) > 0 && uniqueCount === 0) {
      throw new GiniClientError("Gini catalog fetch finished without products.", { code: "incomplete_catalog" });
    }
    if (Number(afterFetch?.page) < Number(afterFetch?.lastPage)) {
      throw new GiniClientError("Gini catalog fetch stopped before the last page.", { code: "incomplete_catalog" });
    }
    if (
      Number(afterFetch?.remoteTotal) > 0 &&
      uniqueCount + Number(afterFetch?.duplicateRemoteIds || 0) < Number(afterFetch.remoteTotal)
    ) {
      throw new GiniClientError("Gini catalog fetch was incomplete.", { code: "incomplete_catalog" });
    }

    await touchJob(job._id, { phase: "matching", catalogComplete: true });
    await markGiniSkuCollisions(job.merchantId, String(job._id));
    const matchedCounts = await recount(String(job._id), job.merchantId);
    await touchJob(job._id, {
      phase: "matching",
      catalogComplete: true,
      matchingComplete: true,
      catalogReady: true,
      reviewState: "provisional",
      variantStatus: afterFetch?.variantStatus === "complete" ? "complete" : "pending",
      orderStatus: afterFetch?.orderScanComplete ? "complete" : "pending",
      ...matchedCounts,
    });

    if (afterFetch?.variantStatus !== "complete") {
      const variantCounts = await recount(String(job._id), job.merchantId);
      await touchJob(job._id, {
        phase: "variants",
        variantStatus: "running",
        stageStartedAt: new Date(),
        stageCheckedStart: variantCounts.variantsChecked || 0,
      });
      const variantResult = await verifyVariants({ job: afterFetch, credentials, index, secrets });
      if (variantResult.cancelled) {
        await touchJob(job._id, { status: "cancelled", complete: false, finishedAt: new Date() });
        return;
      }
      if (!variantResult.complete) {
        await touchJob(job._id, {
          status: "incomplete",
          complete: false,
          catalogReady: true,
          reviewState: "provisional",
          lastError: "Variant verification is incomplete. Catalog matches remain provisional.",
          finishedAt: new Date(),
        });
        return;
      }
      await markGiniSkuCollisions(job.merchantId, String(job._id));
    }

    const beforeOrders = await GiniCatalogAuditJob.findById(job._id).lean();
    await touchJob(job._id, {
      phase: "orders",
      orderStatus: "running",
      stageStartedAt: new Date(),
      stageCheckedStart: Number(beforeOrders?.ordersChecked) || Number(beforeOrders?.ordersScanned) || 0,
    });
    const orderResult = await scanOrderProtection({ job: beforeOrders, credentials, secrets });
    if (orderResult.cancelled) {
      await touchJob(job._id, { status: "cancelled", complete: false, finishedAt: new Date() });
      return;
    }

    const counts = await recount(String(job._id), job.merchantId);
    const fullyVerified = Boolean(orderResult.complete);
    await touchJob(job._id, {
      status: fullyVerified ? "complete" : "incomplete",
      complete: fullyVerified,
      phase: fullyVerified ? "done" : "orders",
      finishedAt: new Date(),
      lastSuccessfulAuditId: fullyVerified ? String(job._id) : beforeOrders?.lastSuccessfulAuditId || "",
      orderScanComplete: Boolean(orderResult.complete),
      orderStatus: orderResult.complete ? "complete" : "pending",
      variantStatus: "complete",
      catalogReady: true,
      reviewState: fullyVerified ? "verified" : "provisional",
      lastError: fullyVerified ? "" : "Order history could not be fully verified. Protection remains unknown.",
      ...counts,
    });
  } catch (err) {
    await touchJob(job._id, {
      status: "failed",
      complete: false,
      lastError: sanitizeGiniText(err?.message || "Gini catalog audit failed.", secrets),
      finishedAt: new Date(),
    });
  } finally {
    worker = null;
  }
}

export async function startGiniCatalogAudit() {
  const merchantId = await currentMerchantId();
  if (!merchantId) {
    throw new GiniClientError("Test the Gini connection before scanning products.", {
      status: 409,
      code: "not_connected",
    });
  }
  await resolveGiniCredentials();
  if (worker) {
    throw new GiniClientError("A Gini catalog audit is already running.", {
      status: 409,
      code: "audit_running",
    });
  }
  await markStaleJobs(merchantId);
  const running = await GiniCatalogAuditJob.findOne({ merchantId, status: "running" }).lean();
  if (running) {
    throw new GiniClientError("A Gini catalog audit is already running.", {
      status: 409,
      code: "audit_running",
    });
  }

  const resumable = await GiniCatalogAuditJob.findOne({
    merchantId,
    status: { $in: ["incomplete", "cancelled", "failed"] },
    complete: false,
  })
    .sort({ createdAt: -1 })
    .lean();

  let job;
  if (resumable && (resumable.page > 0 || resumable.orderPage > 0 || resumable.catalogReady || resumable.uniqueCount > 0)) {
    job = await GiniCatalogAuditJob.findOneAndUpdate(
      { _id: resumable._id, status: { $ne: "running" } },
      {
        $set: {
          status: "running",
          cancelRequested: false,
          lastError: "",
          finishedAt: null,
          heartbeatAt: new Date(),
          lastActivityAt: new Date(),
        },
      },
      { new: true }
    );
  } else {
    const previous = await latestSuccessfulJob(merchantId);
    job = await GiniCatalogAuditJob.create({
      merchantId,
      status: "running",
      phase: "products",
      page: 0,
      perPage: PER_PAGE,
      startedAt: new Date(),
      heartbeatAt: new Date(),
      lastActivityAt: new Date(),
      lastSuccessfulAuditId: previous ? String(previous._id) : "",
    });
  }

  if (!job) {
    throw new GiniClientError("A Gini catalog audit is already running.", {
      status: 409,
      code: "audit_running",
    });
  }

  worker = runAudit(job._id);
  return getGiniAuditStatus();
}

export async function cancelGiniCatalogAudit() {
  const merchantId = await currentMerchantId();
  const running = await GiniCatalogAuditJob.findOne({ merchantId, status: "running" });
  if (!running) return getGiniAuditStatus();
  running.cancelRequested = true;
  await running.save();
  return getGiniAuditStatus();
}

function displayAuditId(status) {
  if (status?.display?.id) return status.display.id;
  if (status?.successful?.id) return status.successful.id;
  if (status?.id && status?.status !== "idle") return status.id;
  return "";
}

export async function listGiniAuditProducts(query = {}) {
  const status = await getGiniAuditStatus();
  const merchantId = status.merchantId;
  const auditId = displayAuditId(status);
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  if (!merchantId || !auditId) {
    return { products: [], pagination: { page, limit, total: 0, pages: 0 }, audit: status };
  }
  const filter = { merchantId, auditId };
  if (query.matchStatus) filter.matchStatus = String(query.matchStatus);
  if (query.protectionStatus) filter.protectionStatus = String(query.protectionStatus);
  if (query.visibility) filter.visibility = String(query.visibility);
  const q = String(query.q || "").trim();
  if (q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ sku: rx }, { name: rx }, { giniProductId: rx }, { brownstoreSku: rx }];
  }
  const total = await GiniCatalogAuditProduct.countDocuments(filter);
  const products = await GiniCatalogAuditProduct.find(filter)
    .sort({ name: 1, giniProductId: 1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();
  const mappings = await lookupGiniVendorMappings(
    merchantId,
    products.map((row) => row.skuNormalized || row.sku)
  );
  return {
    products: products.map((row) => {
      const mapping = mappings.get(normalizeGiniSku(row.skuNormalized || row.sku)) || null;
      return {
      id: String(row._id),
      giniProductId: row.giniProductId,
      name: row.name,
      sku: row.sku,
      price: row.price,
      quantity: row.quantity,
      visibility: row.visibility,
      image: row.image,
      matchStatus: row.matchStatus,
      protectionStatus: row.protectionStatus,
      variantStatus: row.variantStatus || "pending",
      brownstoreProductId: row.brownstoreProductId,
      brownstoreSku: row.brownstoreSku,
      brownstoreName: row.brownstoreName,
      vendorId: row.vendorId,
      vendorName: row.vendorName,
      recommendedAction: row.recommendedAction,
      variantSkus: row.variantSkus || [],
      matchCandidates: row.matchCandidates || [],
      vendorMapping: mapping
        ? {
            status: mapping.status,
            selectedProductId: mapping.selectedProductId,
            selectedVendorId: mapping.selectedVendorId,
            selectedVendorName: mapping.selectedVendorName,
          }
        : null,
    };
    }),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) || 0 },
    audit: status,
  };
}

export async function getGiniAuditProduct(id) {
  const status = await getGiniAuditStatus();
  const auditId = displayAuditId(status);
  const row = await GiniCatalogAuditProduct.findOne({
    _id: id,
    merchantId: status.merchantId,
    auditId,
  }).lean();
  if (!row) {
    const err = new Error("Audit product not found");
    err.status = 404;
    throw err;
  }
  const mappings = await lookupGiniVendorMappings(status.merchantId, [row.skuNormalized || row.sku]);
  const mapping = mappings.get(normalizeGiniSku(row.skuNormalized || row.sku)) || null;
  return {
    product: {
      ...row,
      variantStatus: row.variantStatus || "pending",
      vendorMapping: mapping
        ? {
            status: mapping.status,
            selectedProductId: mapping.selectedProductId,
            selectedVendorId: mapping.selectedVendorId,
            selectedVendorName: mapping.selectedVendorName,
          }
        : null,
    },
    audit: status,
  };
}

export async function exportGiniAuditCsv() {
  const status = await getGiniAuditStatus();
  const auditId = displayAuditId(status);
  const header = [
    "giniProductId",
    "name",
    "sku",
    "price",
    "quantity",
    "visibility",
    "matchStatus",
    "variantStatus",
    "protectionStatus",
    "brownstoreSku",
    "vendorName",
    "recommendedAction",
  ];
  if (!auditId) return `${header.join(",")}\n`;
  const rows = await GiniCatalogAuditProduct.find({ merchantId: status.merchantId, auditId })
    .sort({ name: 1 })
    .lean();
  const escape = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
  return [
    header.join(","),
    ...rows.map((row) =>
      header
        .map((key) => escape(key === "variantStatus" ? row.variantStatus || "pending" : row[key]))
        .join(",")
    ),
  ].join("\n");
}

export async function markInterruptedGiniAudits() {
  await GiniCatalogAuditJob.updateMany(
    { status: "running" },
    { $set: { status: "incomplete", complete: false, lastError: "Audit interrupted before completion." } }
  );
}
