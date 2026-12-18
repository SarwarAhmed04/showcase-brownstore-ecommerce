import mongoose from "mongoose";
import { Commission } from "../models/Commission.js";
import { GiniChangedPreviewSnapshot } from "../models/GiniChangedPreviewSnapshot.js";
import { GiniProductUpdateAudit } from "../models/GiniProductUpdateAudit.js";
import { GiniProductUpdateJob } from "../models/GiniProductUpdateJob.js";
import { GiniProductUpdateLock } from "../models/GiniProductUpdateLock.js";
import { GiniSyncJob } from "../models/GiniSyncJob.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { Product } from "../models/Product.js";
import { partnerPricePreview } from "../utils/partnerCatalog.js";
import { evaluatePlatformEligibility, productScopeIds } from "../utils/platformEligibility.js";
import { loadEligibilityContext, taxonomyValuesForProduct } from "../utils/platformTaxonomy.js";
import { holdCatalogStock, loadCatalogBlocks } from "../utils/catalogBlocks.js";
import { toResolvedProduct } from "../utils/productView.js";
import { buildGiniPlanFromParts, isUnresolvedHistoricalGiniSku, mappingFromTree } from "../utils/giniSyncEvaluate.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";
import { prepareGiniPathOwnership } from "../utils/giniSkuOwnershipGuard.js";
import { findExistingGiniProduct } from "./giniSkuLookup.js";
import { loadProtectedVariantSkuKeys } from "../utils/giniVariantGuard.js";
import { confirmedFieldsForSend } from "../utils/giniConfirmedFields.js";
import { giniWriteGateStatus } from "../utils/giniWriteGateStatus.js";
import {
  approvedPinRemoteContract,
  approvedPriceQuantityContract,
  describeApprovedUpdatePin,
  explainGiniPriceQuantityChange,
  giniApprovedPinChanges,
  giniApprovedUpdatePin,
  giniChangedPreviewSignature,
  giniPartialUpdateBody,
  giniPilotReplayRefusal,
  giniLiveCategoryFields,
  giniPilotUpdateViolation,
  giniProductUpdatePath,
  giniVisibilityToken,
  pinnedProductMismatch,
  readGiniProductSnapshot,
  GINI_APPROVED_PRICE_QUANTITY_PIN,
  GINI_PILOT_UPDATE,
  GINI_PRODUCT_UPDATE_CONTENT_TYPE,
  GINI_PRODUCT_UPDATE_METHOD,
  resetGiniApprovedUpdatePinForTests,
  sameUpdateChanges,
} from "../utils/giniProductUpdateContract.js";
import {
  fetchGiniCategoryTree,
  getGiniConnectionPublic,
  GINI_SECRET_UNREADABLE_MESSAGE,
  GiniConnectionError,
  performGiniJsonRequest,
  performGiniRequest,
} from "./giniConnection.js";

const ACTIVE_CREATE = ["preview_running", "running", "paused", "auth_failed", "rate_limited", "edge_blocked"];
const OPEN_AUDIT = ["pending", "uncertain", "rate_limited"];

let beforeSend = null;
let pilotLock = true;

export class GiniUpdateError extends Error {
  constructor(message, { status = 400, code = "gini_update_error" } = {}) {
    super(message);
    this.name = "GiniUpdateError";
    this.status = status;
    this.code = code;
  }
}

export function giniUpdateWritesEnabled() {
  return process.env.GINI_UPDATE_WRITES_ENABLED === "true" && process.env.GINI_ALLOW_LIVE_UPDATE_WRITES === "true";
}

export function setGiniUpdateBeforeSend(fn) {
  beforeSend = typeof fn === "function" ? fn : null;
}

export function giniPilotLockState() {
  if (pilotLock === true) return "locked";
  if (pilotLock === false) return "unlocked";
  return "unverified";
}

export function giniPilotLockEnabled() {
  return giniPilotLockState() === "locked";
}

export function setGiniPilotLockForTests(enabled) {
  if (enabled === true || enabled === false) pilotLock = enabled;
  else pilotLock = null;
}

function assertPilotLockKnown() {
  const state = giniPilotLockState();
  if (state === "locked") return state;
  if (state === "unlocked") {
    fail("The single-product pilot lock is not enabled. Nothing was sent.", "pilot_lock_disabled", 409);
  }
  fail("The GINI pilot lock state cannot be verified. Nothing was sent.", "pilot_lock_unverified", 409);
}

export function resetGiniUpdateForTests() {
  beforeSend = null;
  pilotLock = true;
  resetGiniApprovedUpdatePinForTests();
}

function approvedPinOrRefuse(sku) {
  const pin = describeApprovedUpdatePin(giniApprovedUpdatePin());
  if (!pin.approved || normalizeGiniItemCode(sku) !== pin.sku) {
    fail("This pilot can update only the approved SKU.", "pilot_sku_not_allowed", 409);
  }
  return pin;
}

function assertLockedSkuAllowed(sku) {
  const normalized = normalizeGiniItemCode(sku);
  if (normalized && normalized === GINI_APPROVED_PRICE_QUANTITY_PIN.sku) return;
  approvedPinOrRefuse(normalized);
}

function safeText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

function fail(message, code, status = 409) {
  throw new GiniUpdateError(message, { status, code });
}

function refuseReplay(code) {
  if (code === "historical_pilot_replay_refused") {
    fail("The completed pilot SKU 1035-BLUE cannot be updated again.", code, 409);
  }
  if (code === "blocked_pilot_replay_refused") {
    fail("The blocked pilot SKU WK101AI---WK1100GR cannot be updated.", code, 409);
  }
  if (code === "completed_pilot_replay_refused") {
    fail("A completed pilot cannot be updated again.", code, 409);
  }
}

function publicJob(job) {
  if (!job) return null;
  const raw = typeof job.toObject === "function" ? job.toObject() : job;
  return {
    id: String(raw._id || ""),
    status: raw.status || "",
    sku: raw.sku || "",
    giniProductId: raw.giniProductId || "",
    requestSent: Boolean(raw.requestSent),
    sentToGini: Number(raw.sentToGini) || 0,
    httpStatus: Number(raw.httpStatus) || 0,
    errorCode: raw.errorCode || "",
    errorMessage: raw.errorMessage || "",
    startedAt: raw.startedAt || null,
    finishedAt: raw.finishedAt || null,
    pausedAt: raw.pausedAt || null,
  };
}

function resultOf(job, extras = {}) {
  return {
    ok: Boolean(extras.ok),
    sentToGini: Number(extras.sentToGini) || 0,
    method: GINI_PRODUCT_UPDATE_METHOD,
    contentType: GINI_PRODUCT_UPDATE_CONTENT_TYPE,
    endpoint: extras.endpoint || "",
    sku: extras.sku || job?.sku || "",
    changes: extras.changes || [],
    httpStatus: Number(extras.httpStatus) || 0,
    giniProductId: extras.giniProductId || job?.giniProductId || "",
    code: extras.code || "",
    message: extras.message || "",
    reconciled: Boolean(extras.reconciled),
    updateWritesEnabled: true,
    job: publicJob(job),
  };
}

async function ownersForSku(skuKey) {
  const ids = [];
  const cursor = Product.find({ itemCode: { $type: "string", $ne: "" } }).select("_id itemCode").lean().cursor();
  for await (const doc of cursor) {
    if (giniSkuKey(doc.itemCode) === skuKey) ids.push(String(doc._id));
  }
  return ids;
}

async function readLiveProduct(sku) {
  let response;
  try {
    response = await performGiniRequest({ method: "GET", path: giniProductUpdatePath(sku) });
  } catch (err) {
    if (err instanceof GiniConnectionError) throw err;
    return { state: "uncertain", status: 0, message: safeText(err?.message) };
  }
  if (response.edgeBlocked) return { state: "edge", status: response.status, message: response.safeErrorMessage };
  if (response.status === 401 || response.status === 403) {
    return { state: "auth", status: response.status, message: response.safeErrorMessage };
  }
  if (response.status === 429) {
    return { state: "rate_limited", status: 429, retryAfter: response.retryAfter, message: response.safeErrorMessage };
  }
  if (response.status === 404) return { state: "missing", status: 404, message: response.safeErrorMessage };
  const data = response.json?.data;
  if (response.status !== 200 || !data || typeof data !== "object" || Array.isArray(data)) {
    return { state: "uncertain", status: response.status || 0, message: response.safeErrorMessage };
  }
  return {
    state: "found",
    status: 200,
    giniProductId: data.id == null ? "" : String(data.id).trim(),
    sku: data.sku == null ? "" : String(data.sku),
    price: Number(data.price),
    quantity: Number(data.quantity),
    priceKnown: data.price != null && data.price !== "" && Number.isFinite(Number(data.price)),
    quantityKnown: data.quantity != null && data.quantity !== "" && Number.isFinite(Number(data.quantity)),
    ...giniLiveCategoryFields(data),
  };
}

function assertLiveIdentity(live, skuKey, savedId) {
  if (live.state === "auth") fail(live.message || "GINI rejected the update lookup.", "auth_failed", 401);
  if (live.state === "rate_limited") fail(live.message || "GINI rate limited the update lookup.", "rate_limited", 429);
  if (live.state === "edge") fail(live.message || "GINI edge blocked the update lookup.", "gini_edge_blocked", 403);
  if (live.state === "missing") {
    fail("The live GINI product was not found. Nothing was updated.", "confirmed_send_missing", 409);
  }
  if (live.state !== "found" || !live.giniProductId || !giniSkuKey(live.sku)) {
    fail("The live GINI product could not be confirmed. Nothing was updated.", "confirmed_send_unverified", 409);
  }
  if (giniSkuKey(live.sku) !== skuKey) {
    fail("The live GINI SKU does not match the saved SKU. Nothing was updated.", "confirmed_send_sku_mismatch", 409);
  }
  if (live.giniProductId !== String(savedId)) {
    fail("The live GINI id does not match the saved id. Nothing was updated.", "confirmed_send_id_mismatch", 409);
  }
}

function pilotLiveValues(live, side) {
  const target = GINI_PILOT_UPDATE;
  if (!live || live.state !== "found") return false;
  const price = side === "new" ? target.plannedPrice : target.confirmedPrice;
  return String(live.giniProductId || "") === target.giniProductId
    && giniSkuKey(live.sku) === giniSkuKey(target.sku)
    && live.priceKnown === true
    && Number(live.price) === price
    && live.quantityKnown === true
    && Number(live.quantity) === target.quantity
    && live.categoryKnown === true
    && live.subcategoryKnown === true
    && String(live.categoryId) === String(target.categoryId)
    && String(live.subcategoryId) === String(target.subcategoryId);
}

function valuesMatch(live, changes, side) {
  if (live.state !== "found") return false;
  for (const change of changes || []) {
    const expected = Number(side === "new" ? change.new : change.old);
    const known = change.field === "price" ? live.priceKnown : live.quantityKnown;
    const actual = change.field === "price" ? live.price : live.quantity;
    if (!known || actual !== expected) return false;
  }
  return true;
}

function responseVerified(response, { skuKey, giniProductId, changes }) {
  if (!response || response.edgeBlocked || response.status !== 200) return false;
  const data = response.json?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const id = data.id == null ? "" : String(data.id).trim();
  if (!id || id !== String(giniProductId) || giniSkuKey(data.sku) !== skuKey) return false;
  for (const change of changes) {
    const actual = Number(data[change.field]);
    if (!Number.isFinite(actual) || actual !== Number(change.new)) return false;
  }
  return true;
}

async function confirmHash(state, audit) {
  const patch = {
    payloadHash: audit.nextPayloadHash,
    lastUpdateConfirmedAt: new Date(),
    lastUpdateAuditId: String(audit._id),
  };
  if (!state.createPayloadHash) patch.createPayloadHash = audit.previousPayloadHash;
  const updated = await GiniSyncSendState.updateOne(
    {
      _id: state._id,
      payloadHash: audit.previousPayloadHash,
      giniProductId: state.giniProductId,
      skuKey: state.skuKey,
      jobId: state.jobId,
    },
    { $set: patch }
  );
  return updated.matchedCount > 0;
}

async function confirmFieldsOnly(state, audit) {
  const updated = await GiniSyncSendState.updateOne(
    {
      _id: state._id,
      payloadHash: state.payloadHash,
      giniProductId: state.giniProductId,
      skuKey: state.skuKey,
      jobId: state.jobId,
    },
    { $set: { lastUpdateConfirmedAt: new Date(), lastUpdateAuditId: String(audit._id) } }
  );
  return updated.matchedCount > 0;
}

async function storeVerifiedUpdate(state, audit) {
  if (audit.confirmsPayloadHash === false) return confirmFieldsOnly(state, audit);
  return confirmHash(state, audit);
}

async function loadPrepared(job) {
  const sku = normalizeGiniItemCode(job.sku);
  const skuKey = giniSkuKey(sku);
  if (!sku || !skuKey) fail("Choose one SKU to update.", "invalid_sku", 400);
  if (isUnresolvedHistoricalGiniSku(sku)) {
    fail("This historical SKU is unresolved and cannot be updated.", "historical_sku_unresolved", 409);
  }
  if (!mongoose.isValidObjectId(String(job.previewId || ""))) {
    fail("Finish Changed Preview before updating.", "preview_required", 409);
  }
  const snapshot = await GiniChangedPreviewSnapshot.findById(job.previewId).lean();
  if (!snapshot || snapshot.partner !== "gini") fail("Finish Changed Preview before updating.", "preview_required", 409);
  if (!snapshot.expiresAt || new Date(snapshot.expiresAt).getTime() <= Date.now()) {
    fail("This Changed Preview expired. Run it again.", "preview_stale", 409);
  }
  if (!job.previewSignature || job.previewSignature !== snapshot.signature) {
    fail("This Changed Preview does not match the stored preview.", "preview_mismatch", 409);
  }
  if (giniChangedPreviewSignature(snapshot.rows) !== snapshot.signature) {
    fail("The stored Changed Preview is not intact.", "preview_stale", 409);
  }
  const row = (snapshot.rows || []).find((item) => giniSkuKey(item.sku) === skuKey);
  if (!row || row.classification !== "CHANGED" || row.updateEligible !== true || row.identityMatched !== true) {
    fail("This SKU is not an eligible Changed Preview update.", "not_update_eligible", 409);
  }
  if (!sameUpdateChanges(job.expectedChanges, row.updateChanges)) {
    fail("The confirmed field changes do not match this Changed Preview.", "preview_mismatch", 409);
  }

  const connection = await getGiniConnectionPublic();
  if (connection.secretUnreadable) fail(GINI_SECRET_UNREADABLE_MESSAGE, "secret_unreadable", 409);
  if (connection.status !== "connected") fail("Connect GINI API first.", "connection_required", 409);
  const activeCreate = await GiniSyncJob.findOne({ partner: "gini", status: { $in: ACTIVE_CREATE } }).select("_id").lean();
  if (activeCreate) fail("A GINI create sync is active. Stop it before updating a product.", "sync_active", 409);
  const liveTree = await fetchGiniCategoryTree();
  if (liveTree.connectionRequired) fail("Connect GINI API first.", "connection_required", 409);

  const doc = mongoose.isValidObjectId(row.productId) ? await Product.findById(row.productId).lean() : null;
  if (!doc) fail("The BrownStore product for this SKU was not found.", "not_update_eligible", 409);
  const [rules, eligibility, owners] = await Promise.all([
    Commission.find({ partner: "gini", isActive: { $ne: false } }).lean(),
    loadEligibilityContext("gini"),
    ownersForSku(skuKey),
  ]);
  const resolved = toResolvedProduct(holdCatalogStock(doc, eligibility.catalogBlocks));
  const decision = evaluatePlatformEligibility(doc, eligibility);
  const reasons = (decision.reasons || []).filter((reason) => reason.code !== "taxonomy_config_missing");
  if (!resolved || resolved.isActive === false || reasons.length) {
    fail("This product is no longer eligible for GINI. Nothing was updated.", "not_update_eligible", 409);
  }
  const collectionId = productScopeIds(doc).collection || "";
  const protectedKeys = await loadProtectedVariantSkuKeys();
  const plan = buildGiniPlanFromParts({
    doc,
    resolved,
    priced: partnerPricePreview(doc, rules),
    duplicateProductIds: owners,
    mapping: mappingFromTree(taxonomyValuesForProduct(doc, eligibility), liveTree.categories),
    existing: null,
    protectedVariantSku: protectedKeys.has(skuKey),
  });
  const blockers = (plan.blockers || []).filter((code) => code && code !== "existing_gini_product");
  if (blockers.length || giniSkuKey(plan.sku) !== skuKey) {
    fail("This product is no longer eligible for GINI. Nothing was updated.", "not_update_eligible", 409);
  }
  const state = await GiniSyncSendState.findOne({ partner: "gini", skuKey, productId: String(doc._id) });
  if (!state?.giniProductId || !state.payloadHash) {
    fail("The confirmed GINI send record is missing. Nothing was updated.", "not_update_eligible", 409);
  }
  if (String(state.giniProductId) !== String(row.giniProductId) || giniSkuKey(state.sku) !== skuKey) {
    fail("The saved GINI id and SKU do not match this preview. Nothing was updated.", "confirmed_send_id_mismatch", 409);
  }
  if (String(state.payloadHash) !== String(row.savedHash)) {
    fail("The confirmed payload hash changed after this preview. Run Changed Preview again.", "payload_hash_mismatch", 409);
  }
  const confirmed = await confirmedFieldsForSend(state);
  const explained = explainGiniPriceQuantityChange({
    savedHash: state.payloadHash,
    currentPayload: plan.payloadPreview,
    savedPrice: confirmed?.giniPrice,
    savedQuantity: confirmed?.quantity,
  });
  if (!explained.ok || explained.currentHash !== row.currentHash || !sameUpdateChanges(explained.changes, row.updateChanges)) {
    fail("The BrownStore payload changed after this preview. Run Changed Preview again.", "preview_stale", 409);
  }
  if (!sameUpdateChanges(explained.changes, job.expectedChanges)) {
    fail("The confirmed field changes do not match the current payload.", "preview_mismatch", 409);
  }

  const live = await readLiveProduct(sku);
  assertLiveIdentity(live, skuKey, state.giniProductId);
  const rawBody = giniPartialUpdateBody(explained.changes);
  const parsed = JSON.parse(rawBody);
  if (!Object.keys(parsed).length) fail("There is no supported field to update.", "not_update_eligible", 409);
  return {
    sku,
    skuKey,
    doc,
    state,
    explained,
    rawBody,
    parsed,
    path: giniProductUpdatePath(sku),
    giniProductId: String(state.giniProductId),
    categoryId: plan.payloadPreview?.category_id,
    subcategoryId: plan.payloadPreview?.subcategory_id,
  };
}

async function markJob(jobId, patch) {
  await GiniProductUpdateJob.updateOne({ _id: jobId }, { $set: patch });
  return GiniProductUpdateJob.findById(jobId);
}

async function acquire(skuKey, jobId) {
  const existing = await GiniProductUpdateLock.findOne({ skuKey });
  if (existing) {
    const other = await GiniProductUpdateJob.findById(existing.jobId);
    if (other && ["running", "paused"].includes(other.status)) {
      fail(
        other.status === "paused"
          ? "A GINI update is paused. Resume or stop it before starting another."
          : "A GINI update is already running.",
        other.status === "paused" ? "update_paused" : "update_in_progress",
        409
      );
    }
    await GiniProductUpdateLock.deleteOne({ _id: existing._id, jobId: existing.jobId });
  }
  try {
    await GiniProductUpdateLock.create({ skuKey, jobId: String(jobId) });
  } catch (err) {
    if (err?.code === 11000) fail("A GINI update is already running.", "update_in_progress", 409);
    throw err;
  }
}

async function releaseIfIdle(jobId) {
  const fresh = await GiniProductUpdateJob.findById(jobId).select("status").lean();
  if (!fresh || !["running", "paused"].includes(fresh.status)) {
    await GiniProductUpdateLock.deleteOne({ jobId: String(jobId) });
  }
}

async function openAudit(skuKey) {
  return GiniProductUpdateAudit.findOne({ partner: "gini", skuKey, status: { $in: OPEN_AUDIT }, requestSent: true }).sort({
    createdAt: -1,
  });
}

async function settlePilotAudit(audit, live) {
  if (pilotLiveValues(live, "new")) {
    if (audit.confirmsPayloadHash !== true || !audit.nextPayloadHash) {
      await GiniProductUpdateAudit.updateOne(
        { _id: audit._id },
        { $set: { status: "uncertain", errorCode: "full_hash_unconfirmed" } }
      );
      return { done: true, ok: false, reconciled: true, code: "full_hash_unconfirmed" };
    }
    const state = await GiniSyncSendState.findOne({
      partner: "gini",
      skuKey: audit.skuKey,
      giniProductId: String(audit.giniProductId || ""),
    });
    const stored = state ? await confirmHash(state, audit) : false;
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: stored ? "reconciled_applied" : "uncertain", errorCode: stored ? "" : "hash_not_stored" } }
    );
    return { done: true, ok: stored, reconciled: true, code: stored ? "" : "hash_not_stored" };
  }
  if (pilotLiveValues(live, "old")) {
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "reconciled_not_applied", errorCode: "update_not_applied" } }
    );
    return { done: true, ok: false, reconciled: true, code: "update_not_applied" };
  }
  await GiniProductUpdateAudit.updateOne(
    { _id: audit._id },
    { $set: { status: "uncertain", errorCode: "update_uncertain" } }
  );
  return { done: true, ok: false, reconciled: true, code: "update_uncertain" };
}

async function settleOpenAudit(audit, live) {
  const lockState = giniPilotLockState();
  if (lockState !== "locked") {
    const code = lockState === "unlocked" ? "pilot_lock_disabled" : "pilot_lock_unverified";
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "uncertain", errorCode: code } }
    );
    return { done: true, ok: false, reconciled: true, code };
  }
  return settlePilotAudit(audit, live);
}

function remoteFailureCode(remote) {
  if (remote?.failure === "duplicate") return "duplicate_remote_sku";
  if (remote?.failure === "auth") return "auth_failed";
  if (remote?.failure === "rate_limited") return "rate_limited";
  if (remote?.failure === "edge") return "gini_edge_blocked";
  if (remote?.exists === false && remote?.error !== true) return "confirmed_send_missing";
  return "confirmed_send_unverified";
}

async function readExactRemoteSku(sku) {
  let remote;
  try {
    remote = await findExistingGiniProduct(sku);
  } catch (err) {
    if (err instanceof GiniConnectionError) throw err;
    fail("The live GINI product could not be confirmed. Nothing was updated.", "confirmed_send_unverified", 409);
  }
  if (remote?.exists === true && remote.giniProductId && giniSkuKey(remote.sku) === giniSkuKey(sku)) return remote;
  const code = remoteFailureCode(remote);
  const status = code === "auth_failed" ? 401 : code === "rate_limited" ? 429 : 409;
  fail("The live GINI product is not one exact SKU match. Nothing was updated.", code, status);
}

const PINNED_PUT_UNCONFIRMED = "The confirming read did not match the pinned remote id, SKU, price 27000, quantity 1, and visibility 0. The PUT may already have occurred. No retry and no rollback PUT were sent.";

function refusePinnedRead(code) {
  const status = code === "auth_failed" ? 401 : code === "rate_limited" ? 429 : code === "gini_edge_blocked" ? 403 : 409;
  fail("The pinned GINI product did not match the approved id, SKU, price, quantity, and visibility. Nothing was updated.", code, status);
}

async function readPinnedProduct(path) {
  let response;
  try {
    response = await performGiniRequest({ method: "GET", path });
  } catch (err) {
    if (err instanceof GiniConnectionError) throw err;
    return { ok: false, code: "pilot_live_unverified" };
  }
  return readGiniProductSnapshot(response);
}

function pinnedExpected(contract, price) {
  return {
    giniProductId: contract.giniProductId,
    sku: contract.sku,
    price,
    quantity: contract.expectedQuantity,
    isVisible: contract.expectedVisibility,
  };
}

/**
 * The approved price pin. The GET and PUT use the pinned remote id, never an id taken from another product.
 * One PUT. A failed confirming GET does not send another PUT.
 */
async function executePinnedRemoteUpdate(job, pin, contract, doc) {
  const before = await readPinnedProduct(contract.path);
  if (!before.ok) refusePinnedRead(before.code);
  const beforeMismatch = pinnedProductMismatch(before, pinnedExpected(contract, contract.confirmedPrice));
  if (beforeMismatch) refusePinnedRead(beforeMismatch);

  const proposed = giniApprovedPinChanges(pin, { price: before.price, quantity: before.quantity });
  if (!proposed.ok) {
    fail("The pinned price and quantity do not describe a sendable change. Nothing was updated.", proposed.code, 409);
  }
  if (!sameUpdateChanges(job.expectedChanges, proposed.changes)) {
    fail("The confirmed field changes do not match the live product and the approved pin.", "preview_mismatch", 409);
  }
  if (proposed.rawBody !== contract.rawBody || contract.rawBody !== "{\"price\":27000}") {
    fail("The pinned update is not the approved price-only body. Nothing was updated.", "pilot_body_rejected", 409);
  }

  const remoteId = contract.giniProductId;
  const skuKey = giniSkuKey(pin.sku);
  const saved = await GiniSyncSendState.findOne({
    partner: "gini",
    $or: [{ skuKey }, { productId: String(doc._id) }],
  });
  if (saved && (String(saved.giniProductId) !== remoteId || String(saved.productId) !== String(doc._id) || giniSkuKey(saved.sku) !== skuKey)) {
    fail("The saved GINI id conflicts with the pinned product. Nothing was updated.", "confirmed_send_id_mismatch", 409);
  }
  let state = saved;
  if (!state) {
    try {
      state = await GiniSyncSendState.create({
        partner: "gini",
        productId: String(doc._id),
        sku: pin.sku,
        skuKey,
        giniProductId: remoteId,
        originalGiniProductId: remoteId,
        payloadHash: "",
        jobId: String(job._id),
        confirmedAt: new Date(),
      });
    } catch (err) {
      if (err?.code === 11000) fail("The saved GINI id conflicts with the pinned product. Nothing was updated.", "confirmed_send_id_mismatch", 409);
      throw err;
    }
  }

  const imageHold = await GiniProductUpdateAudit.findOne({
    partner: "gini",
    skuKey,
    kind: "image_replacement",
    requestSent: true,
    status: { $in: ["pending_verification", "uncertain", "rate_limited"] },
  }).lean();
  if (imageHold) {
    fail("An image replacement for this SKU is still unverified. Reconcile it before another GINI write.", "image_pending_verification", 409);
  }

  await GiniProductUpdateJob.updateOne(
    { _id: job._id },
    { $set: { productId: String(doc._id), giniProductId: remoteId } }
  );
  const claimed = await GiniProductUpdateJob.updateOne(
    { _id: job._id, status: "running", requestSent: false },
    { $set: { requestSent: true, sentToGini: 1 } }
  );
  if (!claimed.matchedCount) {
    const fresh = await GiniProductUpdateJob.findById(job._id);
    return resultOf(fresh, {
      ok: false,
      sku: pin.sku,
      code: fresh?.status === "stopped" ? "stopped" : "paused",
      message: "The GINI update was stopped or paused before it was sent.",
    });
  }

  const parsed = JSON.parse(contract.rawBody);
  const audit = await GiniProductUpdateAudit.create({
    partner: "gini",
    jobId: String(job._id),
    productId: String(doc._id),
    sku: pin.sku,
    skuKey,
    giniProductId: remoteId,
    createJobId: state.jobId || "",
    method: "PUT",
    path: contract.path,
    contentType: GINI_PRODUCT_UPDATE_CONTENT_TYPE,
    body: parsed,
    changes: proposed.changes,
    previousPayloadHash: state.payloadHash || "",
    nextPayloadHash: "",
    confirmsPayloadHash: false,
    status: "pending",
    requestSent: true,
  });

  let response = null;
  try {
    response = await performGiniJsonRequest({
      method: "PUT",
      path: contract.path,
      rawBody: contract.rawBody,
    });
  } catch (err) {
    let afterTimeout;
    try {
      afterTimeout = await readPinnedProduct(contract.path);
    } catch (readErr) {
      afterTimeout = { ok: false, code: readErr?.code || "pilot_live_unverified" };
    }
    const timeoutMismatch = !afterTimeout.ok
      ? afterTimeout.code
      : pinnedProductMismatch(afterTimeout, pinnedExpected(contract, contract.plannedPrice));
    if (!timeoutMismatch) {
      const stored = await confirmFieldsOnly(state, audit);
      await GiniProductUpdateAudit.updateOne(
        { _id: audit._id },
        { $set: { status: stored ? "updated" : "uncertain", errorCode: stored ? "" : "hash_not_stored" } }
      );
      const confirmedJob = await markJob(job._id, {
        status: stored ? "completed" : "uncertain",
        finishedAt: new Date(),
        httpStatus: 0,
        sentToGini: 1,
        errorCode: stored ? "" : "hash_not_stored",
        errorMessage: stored ? "" : "GINI accepted the update, but the confirmation could not be stored.",
      });
      return resultOf(confirmedJob, {
        ok: stored,
        sentToGini: 1,
        endpoint: contract.path,
        sku: pin.sku,
        changes: proposed.changes,
        giniProductId: remoteId,
        code: stored ? "" : "hash_not_stored",
        message: stored
          ? "The PUT response was lost. The confirming read matched the pinned product. No second PUT was sent."
          : "The confirming read matched, but the confirmation was not stored. No second PUT was sent.",
      });
    }
    const code = err?.code || "update_timeout";
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "uncertain", errorCode: timeoutMismatch || code } }
    );
    const finished = await markJob(job._id, {
      status: "uncertain",
      finishedAt: new Date(),
      httpStatus: 0,
      errorCode: timeoutMismatch || code,
      errorMessage: PINNED_PUT_UNCONFIRMED,
      sentToGini: 1,
    });
    return resultOf(finished, {
      ok: false,
      sentToGini: 1,
      sku: pin.sku,
      changes: proposed.changes,
      giniProductId: remoteId,
      code: timeoutMismatch || code,
      reconciled: true,
      message: PINNED_PUT_UNCONFIRMED,
    });
  }

  let after;
  try {
    after = await readPinnedProduct(contract.path);
  } catch (err) {
    after = { ok: false, code: err?.code || "pilot_live_unverified" };
  }
  const afterMismatch = !after.ok
    ? after.code
    : pinnedProductMismatch(after, pinnedExpected(contract, contract.plannedPrice));
  const responseOk = responseVerified(response, {
    skuKey,
    giniProductId: remoteId,
    changes: proposed.changes,
  });
  if (afterMismatch || !responseOk) {
    const code = afterMismatch || "post_put_unverified";
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "uncertain", httpStatus: response.status, errorCode: code } }
    );
    const unfinished = await markJob(job._id, {
      status: "uncertain",
      finishedAt: new Date(),
      httpStatus: response.status,
      sentToGini: 1,
      errorCode: code,
      errorMessage: PINNED_PUT_UNCONFIRMED,
    });
    return resultOf(unfinished, {
      ok: false,
      sentToGini: 1,
      endpoint: contract.path,
      sku: pin.sku,
      changes: proposed.changes,
      httpStatus: response.status,
      giniProductId: remoteId,
      code,
      reconciled: true,
      message: PINNED_PUT_UNCONFIRMED,
    });
  }

  const stored = await confirmFieldsOnly(state, audit);
  await GiniProductUpdateAudit.updateOne(
    { _id: audit._id },
    {
      $set: {
        status: stored ? "updated" : "uncertain",
        httpStatus: response.status,
        requestId: response.requestId || "",
        responseGiniProductId: String(response.json?.data?.id || ""),
        responseSku: String(response.json?.data?.sku || ""),
        errorCode: stored ? "" : "hash_not_stored",
      },
    }
  );
  const confirmedJob = await markJob(job._id, {
    status: stored ? "completed" : "uncertain",
    finishedAt: new Date(),
    httpStatus: response.status,
    sentToGini: 1,
    errorCode: stored ? "" : "hash_not_stored",
    errorMessage: stored ? "" : "GINI accepted the update, but the confirmation could not be stored.",
  });
  return resultOf(confirmedJob, {
    ok: stored,
    sentToGini: 1,
    endpoint: contract.path,
    sku: pin.sku,
    changes: proposed.changes,
    httpStatus: response.status,
    giniProductId: remoteId,
    code: stored ? "" : "hash_not_stored",
    message: stored
      ? "Updated the pinned product with one PUT. The confirming read kept id 595503, the same SKU, quantity 1, and visibility 0."
      : "GINI accepted the update, but the confirmation was not stored. No second PUT was sent.",
  });
}

const PRICE_QUANTITY_UNCONFIRMED = "The confirming read did not match Gini id 570278, SKU ZJP00.000BK, price 51000, quantity 7, and the visibility read before the PUT. The PUT may already have occurred. No retry and no rollback PUT were sent.";

/**
 * One frozen price-and-quantity pilot. The numeric id is the only PUT path.
 * Visibility is taken from the pre-PUT GET and is never written.
 * A missing send-state is a refusal, not an insert. The payload hash is not advanced.
 */
async function executePriceQuantityPilot(job) {
  if (!giniUpdateWritesEnabled()) fail("GINI update writes are disabled.", "update_writes_disabled", 409);
  if (giniWriteGateStatus().otherWriteGateEnabled) {
    fail("Another write gate is enabled. Nothing was updated.", "foreign_write_gate", 409);
  }
  const contract = approvedPriceQuantityContract();
  if (!contract?.ok) fail("The price-and-quantity pilot is incomplete. Nothing was updated.", "pilot_body_rejected", 409);
  refuseReplay(giniPilotReplayRefusal({
    sku: contract.sku,
    productId: contract.productId,
    giniProductId: contract.giniProductId,
  }));
  if (normalizeGiniItemCode(job.sku) !== contract.sku) {
    fail("This pilot can update only the approved SKU.", "pilot_sku_not_allowed", 409);
  }
  if (!sameUpdateChanges(job.expectedChanges, contract.changes)) {
    fail("The confirmed field changes do not match the approved price and quantity.", "preview_mismatch", 409);
  }
  if (contract.rawBody !== "{\"price\":51000,\"quantity\":7}" || contract.rawBody.includes("is_visible")) {
    fail("The pinned update is not the approved price-and-quantity body. Nothing was updated.", "pilot_body_rejected", 409);
  }

  const connection = await getGiniConnectionPublic();
  if (connection.secretUnreadable) fail(GINI_SECRET_UNREADABLE_MESSAGE, "secret_unreadable", 409);
  if (connection.status !== "connected") fail("Connect GINI API first.", "connection_required", 409);
  const activeCreate = await GiniSyncJob.findOne({ partner: "gini", status: { $in: ACTIVE_CREATE } }).select("_id").lean();
  if (activeCreate) fail("A GINI create sync is active. Stop it before updating a product.", "sync_active", 409);

  const skuKey = giniSkuKey(contract.sku);
  const doc = mongoose.isValidObjectId(contract.productId) ? await Product.findById(contract.productId).lean() : null;
  if (!doc || String(doc._id) !== contract.productId || giniSkuKey(doc.itemCode) !== skuKey) {
    fail("The approved product does not own this SKU. Nothing was updated.", "not_update_eligible", 409);
  }
  const owners = await ownersForSku(skuKey);
  if (owners.length !== 1 || owners[0] !== contract.productId) {
    fail("This SKU does not have exactly one Brown Store owner. Nothing was updated.", "duplicate_brownstore_sku", 409);
  }

  const rules = await Commission.find({ partner: "gini", isActive: { $ne: false } }).lean();
  const priced = partnerPricePreview(doc, rules);
  if (priced?.priceReview || priced?.price !== contract.price) {
    fail("The BrownStore commission price does not match the approved Gini price. Nothing was updated.", "pilot_price_mismatch", 409);
  }
  const blocks = await loadCatalogBlocks();
  const resolved = toResolvedProduct(holdCatalogStock(doc, blocks));
  const localStock = Number(resolved?.stock);
  if (!Number.isInteger(localStock) || localStock !== contract.quantity) {
    fail("The BrownStore stock does not match the approved Gini quantity. Nothing was updated.", "pilot_stock_mismatch", 409);
  }

  const state = await GiniSyncSendState.findOne({ partner: "gini", productId: contract.productId, skuKey });
  if (!state?.confirmedAt) {
    fail("The confirmed GINI send record is missing. Nothing was updated.", "confirmed_send_missing", 409);
  }
  if (String(state.giniProductId) !== contract.giniProductId || giniSkuKey(state.sku || state.skuKey) !== skuKey) {
    fail("The saved GINI id conflicts with the pinned product. Nothing was updated.", "confirmed_send_id_mismatch", 409);
  }

  const imageHold = await GiniProductUpdateAudit.findOne({
    partner: "gini",
    skuKey,
    kind: "image_replacement",
    requestSent: true,
    status: { $in: ["pending_verification", "uncertain", "rate_limited"] },
  }).lean();
  if (imageHold) {
    fail("An image replacement for this SKU is still unverified. Reconcile it before another GINI write.", "image_pending_verification", 409);
  }
  const pending = await openAudit(skuKey);
  if (pending) {
    fail("An earlier update is still uncertain. No second PUT was sent.", "update_uncertain", 409);
  }

  const before = await readPinnedProduct(contract.path);
  if (!before.ok) refusePinnedRead(before.code);
  const beforeIdentity = pinnedProductMismatch(before, {
    giniProductId: contract.giniProductId,
    sku: contract.sku,
    price: contract.currentPrice,
    quantity: contract.currentQuantity,
    isVisible: before.isVisible,
  });
  if (beforeIdentity) refusePinnedRead(beforeIdentity);
  const visibility = giniVisibilityToken(before.isVisible);
  if (!visibility) fail("GINI did not return visibility. Nothing was updated.", "visibility_unreadable", 409);

  await GiniProductUpdateJob.updateOne(
    { _id: job._id },
    { $set: { productId: contract.productId, giniProductId: contract.giniProductId } }
  );
  const claimed = await GiniProductUpdateJob.updateOne(
    { _id: job._id, status: "running", requestSent: false },
    { $set: { requestSent: true, sentToGini: 1 } }
  );
  if (!claimed.matchedCount) {
    const fresh = await GiniProductUpdateJob.findById(job._id);
    return resultOf(fresh, {
      ok: false,
      sku: contract.sku,
      code: fresh?.status === "stopped" ? "stopped" : "paused",
      message: "The GINI update was stopped or paused before it was sent.",
    });
  }

  const audit = await GiniProductUpdateAudit.create({
    partner: "gini",
    jobId: String(job._id),
    productId: contract.productId,
    sku: contract.sku,
    skuKey,
    giniProductId: contract.giniProductId,
    createJobId: state.jobId || "",
    method: GINI_PRODUCT_UPDATE_METHOD,
    path: contract.path,
    contentType: GINI_PRODUCT_UPDATE_CONTENT_TYPE,
    body: JSON.parse(contract.rawBody),
    changes: contract.changes,
    previousPayloadHash: state.payloadHash || "",
    nextPayloadHash: "",
    confirmsPayloadHash: false,
    status: "pending",
    requestSent: true,
  });

  const confirmedShape = {
    giniProductId: contract.giniProductId,
    sku: contract.sku,
    price: contract.price,
    quantity: contract.quantity,
    isVisible: before.isVisible,
  };

  let response = null;
  try {
    response = await performGiniJsonRequest({
      method: GINI_PRODUCT_UPDATE_METHOD,
      path: contract.path,
      rawBody: contract.rawBody,
    });
  } catch (err) {
    let afterTimeout;
    try {
      afterTimeout = await readPinnedProduct(contract.path);
    } catch (readErr) {
      afterTimeout = { ok: false, code: readErr?.code || "pilot_live_unverified" };
    }
    const timeoutMismatch = !afterTimeout.ok ? afterTimeout.code : pinnedProductMismatch(afterTimeout, confirmedShape);
    if (!timeoutMismatch) {
      const stored = await confirmFieldsOnly(state, audit);
      await GiniProductUpdateAudit.updateOne(
        { _id: audit._id },
        { $set: { status: stored ? "updated" : "uncertain", errorCode: stored ? "" : "hash_not_stored" } }
      );
      const confirmedJob = await markJob(job._id, {
        status: stored ? "completed" : "uncertain",
        finishedAt: new Date(),
        httpStatus: 0,
        sentToGini: 1,
        errorCode: stored ? "" : "hash_not_stored",
        errorMessage: stored ? "" : "GINI accepted the update, but the confirmation could not be stored.",
      });
      return resultOf(confirmedJob, {
        ok: stored,
        sentToGini: 1,
        endpoint: contract.path,
        sku: contract.sku,
        changes: contract.changes,
        giniProductId: contract.giniProductId,
        code: stored ? "" : "hash_not_stored",
        message: stored
          ? "The PUT response was lost. The confirming read matched id 570278, the SKU, price 51000, quantity 7, and the same visibility. No second PUT was sent."
          : "The confirming read matched, but the confirmation was not stored. No second PUT was sent.",
      });
    }
    const code = err?.code || "update_timeout";
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "uncertain", errorCode: timeoutMismatch || code } }
    );
    const finished = await markJob(job._id, {
      status: "uncertain",
      finishedAt: new Date(),
      httpStatus: 0,
      errorCode: timeoutMismatch || code,
      errorMessage: PRICE_QUANTITY_UNCONFIRMED,
      sentToGini: 1,
    });
    return resultOf(finished, {
      ok: false,
      sentToGini: 1,
      sku: contract.sku,
      changes: contract.changes,
      giniProductId: contract.giniProductId,
      code: timeoutMismatch || code,
      reconciled: true,
      message: PRICE_QUANTITY_UNCONFIRMED,
    });
  }

  let after;
  try {
    after = await readPinnedProduct(contract.path);
  } catch (err) {
    after = { ok: false, code: err?.code || "pilot_live_unverified" };
  }
  const afterMismatch = !after.ok ? after.code : pinnedProductMismatch(after, confirmedShape);
  const responseOk = responseVerified(response, {
    skuKey,
    giniProductId: contract.giniProductId,
    changes: contract.changes,
  });
  if (afterMismatch || !responseOk) {
    const code = afterMismatch || "post_put_unverified";
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "uncertain", httpStatus: response.status, errorCode: code } }
    );
    const unfinished = await markJob(job._id, {
      status: "uncertain",
      finishedAt: new Date(),
      httpStatus: response.status,
      sentToGini: 1,
      errorCode: code,
      errorMessage: PRICE_QUANTITY_UNCONFIRMED,
    });
    return resultOf(unfinished, {
      ok: false,
      sentToGini: 1,
      endpoint: contract.path,
      sku: contract.sku,
      changes: contract.changes,
      httpStatus: response.status,
      giniProductId: contract.giniProductId,
      code,
      reconciled: true,
      message: PRICE_QUANTITY_UNCONFIRMED,
    });
  }

  const stored = await confirmFieldsOnly(state, audit);
  await GiniProductUpdateAudit.updateOne(
    { _id: audit._id },
    {
      $set: {
        status: stored ? "updated" : "uncertain",
        httpStatus: response.status,
        requestId: response.requestId || "",
        responseGiniProductId: String(response.json?.data?.id || ""),
        responseSku: String(response.json?.data?.sku || ""),
        errorCode: stored ? "" : "hash_not_stored",
      },
    }
  );
  const confirmedJob = await markJob(job._id, {
    status: stored ? "completed" : "uncertain",
    finishedAt: new Date(),
    httpStatus: response.status,
    sentToGini: 1,
    errorCode: stored ? "" : "hash_not_stored",
    errorMessage: stored ? "" : "GINI accepted the update, but the confirmation could not be stored.",
  });
  return resultOf(confirmedJob, {
    ok: stored,
    sentToGini: 1,
    endpoint: contract.path,
    sku: contract.sku,
    changes: contract.changes,
    httpStatus: response.status,
    giniProductId: contract.giniProductId,
    code: stored ? "" : "hash_not_stored",
    message: stored
      ? "Updated ZJP00.000BK with one PUT. The confirming read kept id 570278, the same SKU, price 51000, quantity 7, and the visibility read before the PUT."
      : "GINI accepted the update, but the confirmation was not stored. No second PUT was sent.",
  });
}

/**
 * One approved Excel SKU. The remote id is stored only after a single owner and a single exact match.
 * The PUT body is the existing price/quantity builder. Visibility is read and must stay unchanged.
 */
async function executeApprovedExcelUpdate(job, pin) {
  refuseReplay(giniPilotReplayRefusal({
    sku: pin.sku,
    productId: pin.productId,
    giniProductId: job.giniProductId,
  }));
  const connection = await getGiniConnectionPublic();
  if (connection.secretUnreadable) fail(GINI_SECRET_UNREADABLE_MESSAGE, "secret_unreadable", 409);
  if (connection.status !== "connected") fail("Connect GINI API first.", "connection_required", 409);
  const activeCreate = await GiniSyncJob.findOne({ partner: "gini", status: { $in: ACTIVE_CREATE } }).select("_id").lean();
  if (activeCreate) fail("A GINI create sync is active. Stop it before updating a product.", "sync_active", 409);

  const skuKey = giniSkuKey(pin.sku);
  const doc = mongoose.isValidObjectId(pin.productId) ? await Product.findById(pin.productId).lean() : null;
  if (!doc || giniSkuKey(doc.itemCode) !== skuKey) {
    fail("The approved product does not own this SKU. Nothing was updated.", "not_update_eligible", 409);
  }
  const owners = await ownersForSku(skuKey);
  if (owners.length !== 1 || owners[0] !== String(doc._id)) {
    fail("This SKU does not have exactly one Brown Store owner. Nothing was updated.", "duplicate_brownstore_sku", 409);
  }

  const pinnedContract = approvedPinRemoteContract();
  if (pinnedContract) {
    if (pinnedContract.ok !== true) {
      fail("The pinned remote product is incomplete. Nothing was updated.", "pilot_live_unverified", 409);
    }
    return executePinnedRemoteUpdate(job, pin, pinnedContract, doc);
  }

  const remote = await readExactRemoteSku(pin.sku);
  if (giniSkuKey(remote.sku) !== skuKey) {
    fail("The live GINI SKU does not match the approved SKU. Nothing was updated.", "confirmed_send_sku_mismatch", 409);
  }
  const visibility = giniVisibilityToken(remote.isVisible);
  if (!visibility) {
    fail("GINI did not return visibility. Nothing was updated.", "visibility_unreadable", 409);
  }
  const proposed = giniApprovedPinChanges(pin, remote);
  if (!proposed.ok) fail("The pinned price and quantity do not describe a sendable change. Nothing was updated.", proposed.code, 409);
  if (!sameUpdateChanges(job.expectedChanges, proposed.changes)) {
    fail("The confirmed field changes do not match the live product and the approved pin.", "preview_mismatch", 409);
  }
  const rawBody = proposed.rawBody;
  if (rawBody.includes("is_visible")) {
    fail("Visibility is not part of this update.", "visibility_write_blocked", 409);
  }

  const remoteId = String(remote.giniProductId);
  const saved = await GiniSyncSendState.findOne({
    partner: "gini",
    $or: [{ skuKey }, { productId: String(doc._id) }],
  });
  if (saved && (String(saved.giniProductId) !== remoteId || String(saved.productId) !== String(doc._id) || giniSkuKey(saved.sku) !== skuKey)) {
    fail("The saved GINI id conflicts with the live product. Nothing was updated.", "confirmed_send_id_mismatch", 409);
  }
  let state = saved;
  if (!state) {
    try {
      state = await GiniSyncSendState.create({
        partner: "gini",
        productId: String(doc._id),
        sku: pin.sku,
        skuKey,
        giniProductId: remoteId,
        originalGiniProductId: remoteId,
        payloadHash: "",
        jobId: String(job._id),
        confirmedAt: new Date(),
      });
    } catch (err) {
      if (err?.code === 11000) fail("The saved GINI id conflicts with the live product. Nothing was updated.", "confirmed_send_id_mismatch", 409);
      throw err;
    }
  }

  const imageHold = await GiniProductUpdateAudit.findOne({
    partner: "gini",
    skuKey,
    kind: "image_replacement",
    requestSent: true,
    status: { $in: ["pending_verification", "uncertain", "rate_limited"] },
  }).lean();
  if (imageHold) {
    fail("An image replacement for this SKU is still unverified. Reconcile it before another GINI write.", "image_pending_verification", 409);
  }

  await GiniProductUpdateJob.updateOne(
    { _id: job._id },
    { $set: { productId: String(doc._id), giniProductId: remoteId } }
  );
  const claimed = await GiniProductUpdateJob.updateOne(
    { _id: job._id, status: "running", requestSent: false },
    { $set: { requestSent: true, sentToGini: 1 } }
  );
  if (!claimed.matchedCount) {
    const fresh = await GiniProductUpdateJob.findById(job._id);
    return resultOf(fresh, {
      ok: false,
      sku: pin.sku,
      code: fresh?.status === "stopped" ? "stopped" : "paused",
      message: "The GINI update was stopped or paused before it was sent.",
    });
  }

  const parsed = JSON.parse(rawBody);
  const audit = await GiniProductUpdateAudit.create({
    partner: "gini",
    jobId: String(job._id),
    productId: String(doc._id),
    sku: pin.sku,
    skuKey,
    giniProductId: remoteId,
    createJobId: state.jobId || "",
    method: "PUT",
    path: giniProductUpdatePath(pin.sku),
    contentType: GINI_PRODUCT_UPDATE_CONTENT_TYPE,
    body: parsed,
    changes: proposed.changes,
    previousPayloadHash: state.payloadHash || "",
    nextPayloadHash: "",
    confirmsPayloadHash: false,
    status: "pending",
    requestSent: true,
  });

  let response = null;
  try {
    response = await performGiniJsonRequest({
      method: "PUT",
      path: giniProductUpdatePath(pin.sku),
      rawBody,
    });
  } catch (err) {
    const finished = await markJob(job._id, {
      status: "uncertain",
      finishedAt: new Date(),
      httpStatus: 0,
      errorCode: err?.code || "update_timeout",
      errorMessage: safeText(err?.message),
      sentToGini: 1,
    });
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "uncertain", errorCode: err?.code || "update_timeout" } }
    );
    return resultOf(finished, {
      ok: false,
      sentToGini: 1,
      sku: pin.sku,
      changes: proposed.changes,
      giniProductId: remoteId,
      code: err?.code || "update_timeout",
      reconciled: true,
      message: "The update response was lost. No second PUT was sent.",
    });
  }

  const readBack = await readExactRemoteSku(pin.sku).catch((err) => {
    if (err instanceof GiniUpdateError) return { failureCode: err.code };
    return { failureCode: "confirmed_send_unverified" };
  });
  const priceOk = proposed.changes.every((change) => Number(readBack?.[change.field]) === Number(change.new));
  const untouchedOk = (pin.price == null || proposed.changes.some((change) => change.field === "price") || Number(readBack?.price) === Number(remote.price))
    && (pin.quantity == null || proposed.changes.some((change) => change.field === "quantity") || Number(readBack?.quantity) === Number(remote.quantity));
  const sameVisibility = giniVisibilityToken(readBack?.isVisible) === visibility;
  const sameIdentity = String(readBack?.giniProductId || "") === remoteId && giniSkuKey(readBack?.sku) === skuKey;
  const responseOk = responseVerified(response, {
    skuKey,
    giniProductId: remoteId,
    changes: proposed.changes,
  });
  if (!responseOk || !sameIdentity || !priceOk || !untouchedOk || !sameVisibility || readBack?.failureCode) {
    const code = readBack?.failureCode || (!sameVisibility ? "visibility_changed" : "post_put_unverified");
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      { $set: { status: "uncertain", httpStatus: response.status, errorCode: code } }
    );
    const unfinished = await markJob(job._id, {
      status: "uncertain",
      finishedAt: new Date(),
      httpStatus: response.status,
      sentToGini: 1,
      errorCode: code,
      errorMessage: "The follow-up read did not confirm the same product, price, quantity, and visibility.",
    });
    return resultOf(unfinished, {
      ok: false,
      sentToGini: 1,
      endpoint: giniProductUpdatePath(pin.sku),
      sku: pin.sku,
      changes: proposed.changes,
      httpStatus: response.status,
      giniProductId: remoteId,
      code,
      reconciled: true,
      message: "The follow-up read did not confirm the update. No second PUT was sent.",
    });
  }

  const stored = await confirmFieldsOnly(state, audit);
  await GiniProductUpdateAudit.updateOne(
    { _id: audit._id },
    {
      $set: {
        status: stored ? "updated" : "uncertain",
        httpStatus: response.status,
        requestId: response.requestId || "",
        responseGiniProductId: String(response.json?.data?.id || ""),
        responseSku: String(response.json?.data?.sku || ""),
        errorCode: stored ? "" : "hash_not_stored",
      },
    }
  );
  const confirmedJob = await markJob(job._id, {
    status: stored ? "completed" : "uncertain",
    finishedAt: new Date(),
    httpStatus: response.status,
    sentToGini: 1,
    errorCode: stored ? "" : "hash_not_stored",
    errorMessage: stored ? "" : "GINI accepted the update, but the confirmation could not be stored.",
  });
  return resultOf(confirmedJob, {
    ok: stored,
    sentToGini: 1,
    endpoint: giniProductUpdatePath(pin.sku),
    sku: pin.sku,
    changes: proposed.changes,
    httpStatus: response.status,
    giniProductId: remoteId,
    code: stored ? "" : "hash_not_stored",
    message: stored
      ? `Updated ${pin.sku} with one PUT. The follow-up read kept the same id and visibility.`
      : "GINI accepted the update, but the confirmation was not stored. No second PUT was sent.",
  });
}

async function executeUpdate(job) {
  const current = await GiniProductUpdateJob.findById(job._id);
  if (!current || current.status === "stopped") {
    return resultOf(current, { ok: false, code: "stopped", message: "The GINI update was stopped before it was sent." });
  }
  if (current.status === "paused") {
    return resultOf(current, { ok: false, code: "paused", message: "The GINI update is paused. Nothing was sent." });
  }
  refuseReplay(giniPilotReplayRefusal({
    sku: current.sku,
    productId: current.productId,
    giniProductId: current.giniProductId,
  }));
  const lockState = assertPilotLockKnown();
  if (lockState === "locked") {
    if (normalizeGiniItemCode(current.sku) === GINI_APPROVED_PRICE_QUANTITY_PIN.sku) {
      return executePriceQuantityPilot(current);
    }
    const pin = approvedPinOrRefuse(current.sku);
    return executeApprovedExcelUpdate(current, pin);
  }
  const prepared = await loadPrepared(current);
  refuseReplay(giniPilotReplayRefusal({
    sku: prepared.sku,
    productId: String(prepared.doc?._id || ""),
    giniProductId: prepared.giniProductId,
  }));
  if (lockState === "locked" && normalizeGiniItemCode(prepared.sku) !== GINI_PILOT_UPDATE.sku) {
    fail(`This pilot can update only SKU ${GINI_PILOT_UPDATE.sku}.`, "pilot_sku_not_allowed", 409);
  }
  const imageHold = await GiniProductUpdateAudit.findOne({
    partner: "gini",
    skuKey: prepared.skuKey,
    kind: "image_replacement",
    requestSent: true,
    status: { $in: ["pending_verification", "uncertain", "rate_limited"] },
  }).lean();
  if (imageHold) {
    fail("An image replacement for this SKU is still unverified. Reconcile it before another GINI write.", "image_pending_verification", 409);
  }
  await GiniProductUpdateJob.updateOne(
    { _id: current._id },
    { $set: { productId: String(prepared.doc._id), giniProductId: prepared.giniProductId } }
  );
  if (beforeSend) await beforeSend({ sku: prepared.sku, productId: String(prepared.doc._id) });
  const afterHook = await GiniProductUpdateJob.findById(current._id);
  if (!afterHook || afterHook.status === "stopped") {
    return resultOf(afterHook, {
      ok: false,
      sku: prepared.sku,
      code: "stopped",
      message: "The GINI update was stopped before it was sent.",
    });
  }
  if (afterHook.status === "paused") {
    return resultOf(afterHook, {
      ok: false,
      sku: prepared.sku,
      code: "paused",
      message: "The GINI update is paused. Nothing was sent.",
    });
  }

  const pending = await openAudit(prepared.skuKey);
  if (pending) {
    if (pending.status === "rate_limited" && pending.retryUntil && new Date(pending.retryUntil).getTime() > Date.now()) {
      fail("GINI rate limited this update. Wait for Retry-After before trying again.", "rate_limited", 429);
    }
    const live = await readLiveProduct(prepared.sku);
    if (live.state === "auth") fail(live.message || "GINI rejected the reconciliation lookup.", "auth_failed", 401);
    if (live.state === "rate_limited") fail(live.message || "GINI rate limited the reconciliation lookup.", "rate_limited", 429);
    const settled = await settleOpenAudit(pending, live);
    if (settled.done) {
      const finished = await markJob(current._id, {
        status: settled.ok ? "completed" : "uncertain",
        finishedAt: new Date(),
        errorCode: settled.code || "",
        errorMessage: settled.ok
          ? "The earlier update was confirmed from the live product. No second PUT was sent."
          : "The earlier update is still uncertain. No second PUT was sent.",
      });
      return resultOf(finished, {
        ok: settled.ok,
        sentToGini: 0,
        sku: prepared.sku,
        changes: prepared.explained.changes,
        giniProductId: prepared.giniProductId,
        code: settled.code || "",
        reconciled: true,
        message: settled.ok
          ? "The earlier update was confirmed from the live GINI product. No second PUT was sent."
          : "The earlier update could not be confirmed. No second PUT was sent.",
      });
    }
  }

  if (lockState === "locked") {
    const liveNow = await readLiveProduct(prepared.sku);
    const violation = giniPilotUpdateViolation({
      sku: prepared.sku,
      productId: String(prepared.doc._id),
      giniProductId: prepared.giniProductId,
      changes: prepared.explained.changes,
      rawBody: prepared.rawBody,
      live: liveNow,
      categoryId: prepared.categoryId,
      subcategoryId: prepared.subcategoryId,
    });
    if (violation) fail("The live GINI product does not match this pilot price update. Nothing was sent.", violation, 409);
    if (prepared.explained.confirmFullHash !== true) {
      fail("The full payload hash is not confirmed. Nothing was sent.", "full_hash_unconfirmed", 409);
    }
    const claimedPreview = await GiniChangedPreviewSnapshot.updateOne(
      {
        _id: current.previewId,
        partner: "gini",
        signature: current.previewSignature,
        pilotUpdateClaimedAt: null,
      },
      { $set: { pilotUpdateClaimedAt: new Date() } }
    );
    if (!claimedPreview.matchedCount) {
      fail("This signed preview was already used. No second PUT was sent.", "pilot_preview_used", 409);
    }
  }

  const claimed = await GiniProductUpdateJob.updateOne(
    { _id: current._id, status: "running", requestSent: false },
    { $set: { requestSent: true, sentToGini: 1 } }
  );
  if (!claimed.matchedCount) {
    const fresh = await GiniProductUpdateJob.findById(current._id);
    return resultOf(fresh, {
      ok: false,
      sku: prepared.sku,
      code: fresh?.status === "stopped" ? "stopped" : "paused",
      message: "The GINI update was stopped or paused before it was sent.",
    });
  }

  const audit = await GiniProductUpdateAudit.create({
    partner: "gini",
    jobId: String(current._id),
    productId: String(prepared.doc._id),
    sku: prepared.sku,
    skuKey: prepared.skuKey,
    giniProductId: prepared.giniProductId,
    createJobId: prepared.state.jobId || "",
    method: "PUT",
    path: prepared.path,
    contentType: GINI_PRODUCT_UPDATE_CONTENT_TYPE,
    body: prepared.parsed,
    changes: prepared.explained.changes,
    previousPayloadHash: prepared.explained.previousHash,
    nextPayloadHash: prepared.explained.confirmFullHash ? prepared.explained.nextHash : "",
    confirmsPayloadHash: prepared.explained.confirmFullHash === true,
    status: "pending",
    requestSent: true,
  });

  let response = null;
  try {
    response = await performGiniJsonRequest({ method: "PUT", path: prepared.path, rawBody: prepared.rawBody });
  } catch (err) {
    const live = await readLiveProduct(prepared.sku).catch(() => ({ state: "uncertain" }));
    const settled = await settleOpenAudit(audit, live);
    const status = settled.ok ? "completed" : "uncertain";
    const finished = await markJob(current._id, {
      status,
      finishedAt: new Date(),
      httpStatus: 0,
      errorCode: settled.ok ? "" : settled.code || err?.code || "update_timeout",
      errorMessage: safeText(err?.message),
      sentToGini: 1,
    });
    return resultOf(finished, {
      ok: settled.ok,
      sentToGini: 1,
      endpoint: prepared.path,
      sku: prepared.sku,
      changes: prepared.explained.changes,
      giniProductId: prepared.giniProductId,
      code: settled.ok ? "" : settled.code || err?.code || "update_timeout",
      reconciled: true,
      message: settled.ok
        ? "The update response was lost, and the live product matched the sent values. No second PUT was sent."
        : "The update response was lost. It was reconciled and no second PUT was sent.",
    });
  }

  if (
    responseVerified(response, {
      skuKey: prepared.skuKey,
      giniProductId: prepared.giniProductId,
      changes: prepared.explained.changes,
    })
  ) {
    if (lockState === "locked") {
      const readBack = await readLiveProduct(prepared.sku);
      if (!pilotLiveValues(readBack, "new") || prepared.explained.confirmFullHash !== true) {
        const code = prepared.explained.confirmFullHash === true ? "post_put_unverified" : "full_hash_unconfirmed";
        await GiniProductUpdateAudit.updateOne(
          { _id: audit._id },
          {
            $set: {
              status: "uncertain",
              httpStatus: response.status,
              requestId: response.requestId || "",
              errorCode: code,
            },
          }
        );
        const unfinished = await markJob(current._id, {
          status: "uncertain",
          finishedAt: new Date(),
          httpStatus: response.status,
          sentToGini: 1,
          errorCode: code,
          errorMessage: "The post-update read did not confirm the sent price and quantity.",
        });
        return resultOf(unfinished, {
          ok: false,
          sentToGini: 1,
          endpoint: prepared.path,
          sku: prepared.sku,
          changes: prepared.explained.changes,
          httpStatus: response.status,
          giniProductId: prepared.giniProductId,
          code,
          reconciled: true,
          message: "The post-update read did not confirm the sent price and quantity. No second PUT was sent.",
        });
      }
      const storedHash = await confirmHash(prepared.state, audit);
      await GiniProductUpdateAudit.updateOne(
        { _id: audit._id },
        {
          $set: {
            status: storedHash ? "updated" : "uncertain",
            httpStatus: response.status,
            requestId: response.requestId || "",
            responseGiniProductId: String(response.json?.data?.id || ""),
            responseSku: String(response.json?.data?.sku || ""),
            errorCode: storedHash ? "" : "hash_not_stored",
          },
        }
      );
      const confirmedJob = await markJob(current._id, {
        status: storedHash ? "completed" : "uncertain",
        finishedAt: new Date(),
        httpStatus: response.status,
        sentToGini: 1,
        errorCode: storedHash ? "" : "hash_not_stored",
        errorMessage: storedHash ? "" : "GINI accepted the update, but the confirmed hash could not be stored.",
      });
      return resultOf(confirmedJob, {
        ok: storedHash,
        sentToGini: 1,
        endpoint: prepared.path,
        sku: prepared.sku,
        changes: prepared.explained.changes,
        httpStatus: response.status,
        giniProductId: prepared.giniProductId,
        code: storedHash ? "" : "hash_not_stored",
        message: storedHash
          ? `Updated ${prepared.sku} with one PUT. The new payload hash was stored after the live price and quantity matched.`
          : "GINI accepted the update, but the confirmed hash was not stored. No second PUT was sent.",
      });
    }
    const fieldOnly = prepared.explained.confirmFullHash !== true;
    const stored = await storeVerifiedUpdate(prepared.state, audit);
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      {
        $set: {
          status: stored ? "updated" : "uncertain",
          httpStatus: response.status,
          requestId: response.requestId || "",
          responseGiniProductId: String(response.json?.data?.id || ""),
          responseSku: String(response.json?.data?.sku || ""),
          errorCode: stored ? (fieldOnly ? "fields_confirmed_hash_kept" : "") : "hash_not_stored",
        },
      }
    );
    const finished = await markJob(current._id, {
      status: stored ? "completed" : "uncertain",
      finishedAt: new Date(),
      httpStatus: response.status,
      sentToGini: 1,
      errorCode: stored ? (fieldOnly ? "fields_confirmed_hash_kept" : "") : "hash_not_stored",
      errorMessage: stored ? "" : "GINI accepted the update, but the confirmed hash could not be stored.",
    });
    return resultOf(finished, {
      ok: stored,
      sentToGini: 1,
      endpoint: prepared.path,
      sku: prepared.sku,
      changes: prepared.explained.changes,
      httpStatus: response.status,
      giniProductId: prepared.giniProductId,
      code: stored ? (fieldOnly ? "fields_confirmed_hash_kept" : "") : "hash_not_stored",
      message: stored
        ? fieldOnly
          ? `Updated ${prepared.sku} with one PUT. The confirmed payload hash was kept because another field is still unsynced.`
          : `Updated ${prepared.sku} with one PUT. The new payload hash was stored after the live id matched.`
        : "GINI accepted the update, but the confirmed hash was not stored. No second PUT was sent.",
    });
  }

  if (response.status === 429) {
    const retryUntil =
      Number.isFinite(Number(response.retryAfter)) && Number(response.retryAfter) >= 0
        ? new Date(Date.now() + Number(response.retryAfter) * 1000)
        : null;
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      {
        $set: {
          status: "rate_limited",
          httpStatus: 429,
          errorCode: "rate_limited",
          errorMessage: safeText(response.safeErrorMessage),
          requestId: response.requestId || "",
          retryAfter: response.retryAfter,
          retryUntil,
        },
      }
    );
    const finished = await markJob(current._id, {
      status: "rate_limited",
      finishedAt: new Date(),
      httpStatus: 429,
      sentToGini: 1,
      errorCode: "rate_limited",
      errorMessage: safeText(response.safeErrorMessage) || "GINI rate limited the update.",
    });
    return resultOf(finished, {
      ok: false,
      sentToGini: 1,
      endpoint: prepared.path,
      sku: prepared.sku,
      changes: prepared.explained.changes,
      httpStatus: 429,
      giniProductId: prepared.giniProductId,
      code: "rate_limited",
      message: "GINI rate limited the update. No second PUT was sent.",
    });
  }

  const authFailed = response.status === 401 || (response.status === 403 && !response.edgeBlocked);
  const edge = Boolean(response.edgeBlocked);
  const lost = !response.status || response.status >= 500 || response.status === 200;
  if (!lost) {
    const code = authFailed ? "auth_failed" : edge ? "gini_edge_blocked" : "update_rejected";
    const status = authFailed ? "auth_failed" : edge ? "edge_blocked" : "failed";
    await GiniProductUpdateAudit.updateOne(
      { _id: audit._id },
      {
        $set: {
          status,
          httpStatus: response.status,
          errorCode: code,
          errorMessage: safeText(response.safeErrorMessage),
          requestId: response.requestId || "",
        },
      }
    );
    const finished = await markJob(current._id, {
      status,
      finishedAt: new Date(),
      httpStatus: response.status,
      sentToGini: 1,
      errorCode: code,
      errorMessage: safeText(response.safeErrorMessage),
    });
    return resultOf(finished, {
      ok: false,
      sentToGini: 1,
      endpoint: prepared.path,
      sku: prepared.sku,
      changes: prepared.explained.changes,
      httpStatus: response.status,
      giniProductId: prepared.giniProductId,
      code,
      message: safeText(response.safeErrorMessage) || "GINI rejected the update. No second PUT was sent.",
    });
  }

  const live = await readLiveProduct(prepared.sku).catch(() => ({ state: "uncertain" }));
  const settled = await settleOpenAudit(audit, live);
  const finished = await markJob(current._id, {
    status: settled.ok ? "completed" : "uncertain",
    finishedAt: new Date(),
    httpStatus: response.status,
    sentToGini: 1,
    errorCode: settled.ok ? "" : settled.code || "update_uncertain",
    errorMessage: safeText(response.safeErrorMessage),
  });
  return resultOf(finished, {
    ok: settled.ok,
    sentToGini: 1,
    endpoint: prepared.path,
    sku: prepared.sku,
    changes: prepared.explained.changes,
    httpStatus: response.status,
    giniProductId: prepared.giniProductId,
    code: settled.ok ? "" : settled.code || "update_uncertain",
    reconciled: true,
    message: settled.ok
      ? "The live product matched the sent values. No second PUT was sent."
      : "The update was not confirmed. No second PUT was sent.",
  });
}

async function runJob(job) {
  try {
    return await executeUpdate(job);
  } catch (err) {
    const fresh = await GiniProductUpdateJob.findById(job._id);
    if (fresh && fresh.status === "running" && !fresh.requestSent) {
      await markJob(job._id, {
        status: "failed",
        finishedAt: new Date(),
        errorCode: err?.code || "gini_update_error",
        errorMessage: safeText(err?.message),
      });
    }
    throw err;
  } finally {
    await releaseIfIdle(job._id);
  }
}

export async function startGiniChangedSync({
  confirm = false,
  previewId = "",
  previewSignature = "",
  sku = "",
  expectedChanges = null,
  scope = "",
  skus = null,
  all = false,
  ownershipGuard = false,
  merchantId = "",
  products = null,
  ownership = null,
  productId = "",
  ownershipPath = "price",
  variantParentProtected = false,
} = {}) {
  const ownershipDecision = prepareGiniPathOwnership(ownershipPath === "stock" ? "stock" : "price", {
    ownershipGuard,
    merchantId,
    sku,
    products,
    ownership,
    productId,
    variantParentProtected,
  });
  if (ownershipDecision.handled) return ownershipDecision;
  if (scope || skus || all === true) fail("Changed Sync updates one selected SKU.", "single_product_required", 400);
  refuseReplay(giniPilotReplayRefusal(sku));
  if (confirm !== true) fail("Confirm the one-product update after Changed Preview.", "confirm_required", 400);
  if (!giniUpdateWritesEnabled()) {
    fail("GINI update writes are disabled.", "update_writes_disabled", 409);
  }
  const normalized = normalizeGiniItemCode(sku);
  if (!normalized) fail("Choose one SKU to update.", "invalid_sku", 400);
  if (isUnresolvedHistoricalGiniSku(normalized)) {
    fail("This historical SKU is unresolved and cannot be updated.", "historical_sku_unresolved", 409);
  }
  if (!Array.isArray(expectedChanges) || !expectedChanges.length) {
    fail("Confirm the exact changed fields before updating.", "confirm_required", 400);
  }
  const lockState = assertPilotLockKnown();
  if (lockState === "locked") assertLockedSkuAllowed(normalized);
  const skuKey = giniSkuKey(normalized);
  const job = await GiniProductUpdateJob.create({
    partner: "gini",
    status: "running",
    sku: normalized,
    skuKey,
    previewId: String(previewId || ""),
    previewSignature: String(previewSignature || ""),
    expectedChanges,
    requestSent: false,
    startedAt: new Date(),
  });
  try {
    await acquire(skuKey, job._id);
  } catch (err) {
    await markJob(job._id, {
      status: "failed",
      finishedAt: new Date(),
      errorCode: err?.code || "update_in_progress",
      errorMessage: safeText(err?.message),
    });
    throw err;
  }
  return runJob(job);
}

export async function pauseGiniChangedSync() {
  const job = await GiniProductUpdateJob.findOne({
    partner: "gini",
    kind: { $ne: "image_replacement" },
    status: "running",
    requestSent: false,
  }).sort({
    createdAt: -1,
  });
  if (!job) {
    const sent = await GiniProductUpdateJob.findOne({
      partner: "gini",
      kind: { $ne: "image_replacement" },
      status: "running",
      requestSent: true,
    }).sort({
      createdAt: -1,
    });
    if (sent) fail("The PUT was already sent and cannot be paused.", "update_already_sent", 409);
    fail("No running GINI update to pause.", "not_running", 404);
  }
  await GiniProductUpdateJob.updateOne(
    { _id: job._id, status: "running", requestSent: false },
    { $set: { status: "paused", pausedAt: new Date() } }
  );
  const fresh = await GiniProductUpdateJob.findById(job._id);
  return resultOf(fresh, { ok: false, code: "paused", message: "The GINI update is paused. Nothing was sent." });
}

export async function resumeGiniChangedSync() {
  const job = await GiniProductUpdateJob.findOne({
    partner: "gini",
    kind: { $ne: "image_replacement" },
    status: "paused",
    requestSent: false,
  }).sort({
    createdAt: -1,
  });
  if (!job) {
    if (!giniUpdateWritesEnabled()) fail("GINI update writes are disabled.", "update_writes_disabled", 409);
    fail("No paused GINI update to resume.", "not_paused", 404);
  }
  refuseReplay(giniPilotReplayRefusal({
    sku: job.sku,
    productId: job.productId,
    giniProductId: job.giniProductId,
  }));
  if (!giniUpdateWritesEnabled()) fail("GINI update writes are disabled.", "update_writes_disabled", 409);
  const lockState = assertPilotLockKnown();
  if (lockState === "locked") assertLockedSkuAllowed(job.sku);
  const claimed = await GiniProductUpdateJob.updateOne(
    { _id: job._id, status: "paused", requestSent: false },
    { $set: { status: "running", pausedAt: null } }
  );
  if (!claimed.matchedCount) fail("No paused GINI update to resume.", "not_paused", 404);
  const fresh = await GiniProductUpdateJob.findById(job._id);
  return runJob(fresh);
}

export async function stopGiniChangedSync() {
  const job = await GiniProductUpdateJob.findOne({
    partner: "gini",
    kind: { $ne: "image_replacement" },
    status: { $in: ["running", "paused"] },
    requestSent: false,
  }).sort({ createdAt: -1 });
  if (!job) {
    const sent = await GiniProductUpdateJob.findOne({
      partner: "gini",
      kind: { $ne: "image_replacement" },
      status: { $in: ["running", "paused"] },
      requestSent: true,
    }).sort({ createdAt: -1 });
    if (sent) fail("The PUT was already sent and cannot be stopped.", "update_already_sent", 409);
    fail("No active GINI update to stop.", "not_active", 404);
  }
  await GiniProductUpdateJob.updateOne(
    { _id: job._id, requestSent: false },
    { $set: { status: "stopped", finishedAt: new Date() } }
  );
  await GiniProductUpdateLock.deleteOne({ jobId: String(job._id) });
  const fresh = await GiniProductUpdateJob.findById(job._id);
  return resultOf(fresh, { ok: false, code: "stopped", message: "The GINI update was stopped. Nothing was sent." });
}
