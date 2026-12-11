/**
 * Read-only choice of one simple Brown Store SKU for a later verification pilot.
 * A local product is not treated as present on Gini. This module does not write,
 * connect, seed, migrate, or build indexes.
 * Fixture callers supply products. A production read requires a verified
 * Hostinger identity, the brownstore database, and a read-only query reader.
 */
import { planIncrementalSimpleSync } from "../utils/giniIncrementalSyncPlan.js";
import { buildGiniPlanFromParts } from "../utils/giniSyncEvaluate.js";
import { verifyPilotSkuProductionAccess } from "../utils/giniPilotSkuAccess.js";
import { giniPilotReplayRefusal } from "../utils/giniProductUpdateContract.js";
import { giniSkuKey, normalizeGiniItemCode } from "../utils/giniSyncOnePlan.js";

export const PILOT_SKU_SCAN_LIMIT = 25;
export const PILOT_SKU_PRODUCTION_IDENTITY = "hostinger-brownstore";
export const PILOT_SKU_DATABASE_NAME = "brownstore";
export const PILOT_SKU_DATABASE_SOURCE = "hostinger";

const RESULT_KEYS = Object.freeze(["selected", "productId", "sku", "blocker", "remotePresence"]);

const DATA_BLOCKERS = new Set([
  "missing_sku",
  "missing_mapping",
  "missing_brand",
  "missing_name",
  "missing_description",
  "name_too_long",
  "description_too_long",
  "price_needs_review",
  "invalid_price",
  "invalid_quantity",
  "missing_image",
  "invalid_image",
  "product_inactive",
  "product_not_found",
  "gini_variant_mapping_required",
  "variant_parent_protected",
  "duplicate_brownstore_sku",
]);

const JOB_QUERIES = Object.freeze([
  Object.freeze({ collection: "ginisyncjobs", statuses: Object.freeze(["preview_running", "running", "paused", "auth_failed", "rate_limited", "edge_blocked"]) }),
  Object.freeze({ collection: "ginichangedpreviewjobs", statuses: Object.freeze(["running", "rate_limited"]) }),
  Object.freeze({ collection: "giniunifiedsyncjobs", statuses: Object.freeze(["scanning", "running", "paused"]) }),
  Object.freeze({ collection: "giniproductupdatejobs", statuses: Object.freeze(["running", "paused"]) }),
  Object.freeze({ collection: "giniresyncjobs", statuses: Object.freeze(["running", "paused"]) }),
]);

const OPEN_CREATE = new Set(["in_progress", "uncertain"]);
const OPEN_AUDIT = Object.freeze(["pending", "uncertain", "rate_limited", "pending_verification"]);
const REMOTE_UNKNOWN_CODES = new Set(["lookup_uncertain", "confirmed_send_unverified"]);
const READ_FIELDS = new Set(["collection", "filter", "projection", "sort", "limit"]);

function result(fields = {}) {
  const view = {
    selected: fields.selected === true,
    productId: fields.selected === true ? String(fields.productId || "") : "",
    sku: fields.selected === true ? String(fields.sku || "") : "",
    blocker: fields.selected === true ? "" : String(fields.blocker || "no_eligible_candidate"),
    remotePresence: "unknown",
  };
  return Object.fromEntries(RESULT_KEYS.map((key) => [key, view[key]]));
}

function reject(blocker) {
  return result({ blocker });
}

function candidateSku(plan) {
  const sku = normalizeGiniItemCode(plan?.sku);
  if (!sku || /[,\s]/.test(sku)) return "";
  return sku;
}

function scanLimit(value) {
  const requested = Number(value);
  if (!Number.isInteger(requested) || requested < 1) return PILOT_SKU_SCAN_LIMIT;
  return Math.min(requested, PILOT_SKU_SCAN_LIMIT);
}

/**
 * A model read is refused until the existing Hostinger checks and a classified
 * privilege list both pass. readOnly: true is not that list. This function
 * does not open a connection.
 */
export function authorizePilotSkuModelRead(authorization = {}) {
  const access = verifyPilotSkuProductionAccess(authorization);
  if (!access.ready) return { ok: false, blocker: access.blocker };
  return { ok: true, blocker: "" };
}

/**
 * Decide one already loaded candidate. Remote presence stays unknown.
 * The incremental planner supplies the local block codes.
 */
export function decidePilotCandidate(input = {}) {
  if (input.activeJob === true) return reject("active_sync_job");
  const plan = input.plan || {};
  const sku = candidateSku(plan);
  if (!sku) return reject("invalid_sku");
  if (giniSkuKey(sku) === giniSkuKey("38104")) return reject("ownership_conflict");
  const replay = giniPilotReplayRefusal({
    sku,
    productId: plan.productId,
    giniProductId: input.send?.giniProductId,
  });
  if (replay) return reject(replay);
  if (OPEN_CREATE.has(String(input.createStatus || ""))) return reject("unresolved_create");
  if (input.openUncertainWrite === true || input.updateInProgress === true) return reject("update_uncertain");
  const sendSku = input.send?.sku ? giniSkuKey(input.send.sku) : "";
  if (sendSku && sendSku !== giniSkuKey(sku)) return reject("uncertain_identity");
  if (input.send?.giniProductId && !String(input.send.payloadHash || "").trim()) return reject("uncertain_identity");
  const owners = [...new Set((input.owners || plan.duplicateProductIds || []).map(String).filter(Boolean))];
  if (owners.length === 0) return reject("uncertain_ownership");
  if (owners.length !== 1) return reject("duplicate_brownstore_sku");
  if (plan.giniMode !== "SIMPLE_PRODUCT") return reject("variant_sync_not_in_scope");
  const dataBlocker = (plan.blockers || []).find((code) => DATA_BLOCKERS.has(code));
  if (dataBlocker) return reject(dataBlocker);
  const planned = planIncrementalSimpleSync({
    plan: { ...plan, lookupState: "skipped", existingGiniProductId: "" },
    duplicateProductIds: owners,
    inactive: input.inactive === true,
    flow: "simple",
    found: { error: true, state: "uncertain" },
  });
  if (planned.classification === "BLOCKED") return reject(planned.code || "blocked");
  if (!REMOTE_UNKNOWN_CODES.has(planned.code)) return reject(planned.code || "uncertain_identity");
  return result({ selected: true, productId: plan.productId, sku });
}

function identityOf(item) {
  return String(item?._id || item?.plan?.productId || "");
}

/**
 * Pick the lowest product id that passes the local rules, inside the scan cap.
 * Fixture callers supply products. modelReads uses a bounded read-only reader.
 */
export async function selectPilotSkuCandidate(deps = {}) {
  try {
    if (deps.modelReads === true) {
      const gate = authorizePilotSkuModelRead(deps.authorization);
      if (!gate.ok) return reject(gate.blocker);
      if (typeof deps.reader?.find !== "function") return reject("database_source_unverified");
      return await selectFromReader(deps.reader, scanLimit(deps.scanLimit));
    }
    if (typeof deps.readActiveJob === "function" && await deps.readActiveJob()) return reject("active_sync_job");
    if (deps.activeJob === true) return reject("active_sync_job");
    const loaded = typeof deps.readProducts === "function" ? await deps.readProducts() : deps.products;
    if (!Array.isArray(loaded)) return reject("database_read_failed");
    const ordered = [...loaded].sort((left, right) => identityOf(left).localeCompare(identityOf(right)));
    const limited = ordered.slice(0, scanLimit(deps.scanLimit));
    for (const item of limited) {
      const inspected = typeof deps.inspect === "function" ? await deps.inspect(item) : item;
      const decision = decidePilotCandidate(inspected);
      if (decision.selected) return decision;
    }
    return reject("no_eligible_candidate");
  } catch {
    return result({ blocker: "database_read_failed" });
  }
}

function itemCodeForms(value) {
  const raw = String(value ?? "").trim();
  const normalized = normalizeGiniItemCode(raw);
  return [...new Set([raw, normalized, normalized.toLowerCase(), normalized.toUpperCase()].filter(Boolean))];
}

async function boundedFind(reader, query) {
  const limit = Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > PILOT_SKU_SCAN_LIMIT) {
    throw new Error("unbounded read");
  }
  const unexpected = Object.keys(query).filter((key) => !READ_FIELDS.has(key));
  if (unexpected.length) throw new Error("write rejected");
  const rows = await reader.find(query);
  if (!Array.isArray(rows) || rows.length > limit) throw new Error("unbounded read");
  return rows;
}

function planForDocument(doc, owners) {
  if (doc?.plan) {
    return {
      ...doc.plan,
      productId: String(doc._id || doc.plan.productId || ""),
      sku: candidateSku({ sku: doc.itemCode }) || candidateSku(doc.plan),
    };
  }
  if (!doc?.resolved || !doc?.priced) {
    return {
      productId: String(doc?._id || ""),
      sku: candidateSku({ sku: doc?.itemCode }),
      giniMode: "SIMPLE_PRODUCT",
      blockers: ["missing_mapping"],
      duplicateProductIds: owners,
    };
  }
  return buildGiniPlanFromParts({
    doc,
    resolved: doc.resolved,
    priced: doc.priced,
    duplicateProductIds: owners,
    mapping: doc.mapping || { blockers: ["missing_mapping"], category: null, subcategory: null },
    existing: null,
  });
}

async function selectFromReader(reader, limit) {
  for (const job of JOB_QUERIES) {
    const active = await boundedFind(reader, {
      collection: job.collection,
      filter: { partner: "gini", status: { $in: [...job.statuses] } },
      projection: { _id: 1 },
      limit: 1,
    });
    if (active.length) return reject("active_sync_job");
  }
  const page = await boundedFind(reader, {
    collection: "products",
    filter: { itemCode: { $gt: "" } },
    projection: { _id: 1, itemCode: 1 },
    sort: { _id: 1 },
    limit,
  });
  const ordered = [...page].sort((left, right) => identityOf(left).localeCompare(identityOf(right)));
  const seen = new Map();
  for (const doc of ordered) {
    const sku = candidateSku({ sku: doc.itemCode });
    if (!sku) continue;
    const key = giniSkuKey(sku);
    const ids = seen.get(key) || [];
    ids.push(String(doc._id));
    seen.set(key, ids);
  }
  for (const doc of ordered) {
    const sku = candidateSku({ sku: doc.itemCode });
    if (!sku || giniSkuKey(sku) === giniSkuKey("38104") || giniPilotReplayRefusal({ sku, productId: doc._id })) continue;
    const key = giniSkuKey(sku);
    const matches = await boundedFind(reader, {
      collection: "products",
      filter: { itemCode: { $in: itemCodeForms(doc.itemCode) } },
      projection: { _id: 1, itemCode: 1 },
      limit: 2,
    });
    const owners = new Set(seen.get(key) || []);
    for (const match of matches) {
      if (giniSkuKey(match.itemCode) === key) owners.add(String(match._id));
    }
    const [sendRows, auditRows, lockRows, createRows] = await Promise.all([
      boundedFind(reader, {
        collection: "ginisyncsendstates",
        filter: { partner: "gini", productId: String(doc._id) },
        projection: { sku: 1, giniProductId: 1, payloadHash: 1 },
        limit: 1,
      }),
      boundedFind(reader, {
        collection: "giniproductupdateaudits",
        filter: { partner: "gini", skuKey: key, status: { $in: [...OPEN_AUDIT] } },
        projection: { status: 1, requestSent: 1 },
        limit: 1,
      }),
      boundedFind(reader, {
        collection: "giniproductupdatelocks",
        filter: { skuKey: key },
        projection: { _id: 1 },
        limit: 1,
      }),
      boundedFind(reader, {
        collection: "giniskucreateattempts",
        filter: { productId: String(doc._id), status: { $in: [...OPEN_CREATE] } },
        projection: { status: 1 },
        limit: 1,
      }),
    ]);
    const audit = auditRows[0];
    const decision = decidePilotCandidate({
      plan: planForDocument(doc, [...owners]),
      owners: [...owners],
      openUncertainWrite: Boolean(audit && audit.requestSent === true),
      updateInProgress: lockRows.length > 0 || Boolean(audit && audit.requestSent !== true),
      createStatus: createRows[0]?.status,
      send: sendRows[0] || null,
    });
    if (decision.selected) return decision;
  }
  return reject("no_eligible_candidate");
}
