import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ObjectId } from "mongodb";

/** The finished production preview. A completed scan is stored as status "preview". */
export const COMPLETED_PREVIEW = Object.freeze({
  partner: "gini",
  status: "preview",
  mode: "preview",
  scanned: 49588,
  total: 49588,
  previewTotal: 49534,
  excluded: 54,
  create: 0,
  update: 3602,
  unchanged: 22099,
  blocked: 23833,
  lanes: Object.freeze({
    regular: 25698,
    variants: 3,
    vendors: 0,
    blocked: 23833,
    excluded: 54,
  }),
  confirmedMissingGroup: 25700,
  confirmedGroupChanges: Object.freeze({
    regular: 25697,
    variants: 3,
    vendors: 0,
  }),
});

const READY = new Set(["CREATE", "UPDATE", "UNCHANGED"]);
const APPROVED = new Set(["approved", "verified_remote"]);
const LANES = ["regular", "variants", "vendors", "blocked", "excluded"];
const ITEM_PROJECTION = Object.freeze({
  _id: 0,
  productId: 1,
  sku: 1,
  skuKey: 1,
  action: 1,
  flow: 1,
  group: 1,
  counted: 1,
  reasons: 1,
  verified: 1,
  giniProductId: 1,
});

export function emptyPreviewGroup() {
  return { total: 0, ready: 0, new: 0, changed: 0, unchanged: 0, blocked: 0, verified: 0 };
}

function skuKeyOf(row) {
  return typeof row?.skuKey === "string" ? row.skuKey.trim() : "";
}

function remoteIdOf(value) {
  if (value === undefined || value === null) return "";
  return String(value);
}

function storedGroup(value) {
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

const EXCLUSION_REASON = "duplicate_parent_not_counted";

function hasReason(row, code) {
  return Array.isArray(row?.reasons) && row.reasons.includes(code);
}

/** Explicit saved evidence that this copy is outside the canonical total. */
function exclusionMarker(row) {
  return row?.counted === false || storedGroup(row?.group) === "excluded" || hasReason(row, EXCLUSION_REASON);
}

function countedSignalsConflict(row) {
  const counted = row?.counted;
  const group = storedGroup(row?.group);
  const ready = READY.has(row?.action);
  const marked = group === "excluded" || hasReason(row, EXCLUSION_REASON);
  if (counted !== undefined && counted !== null && counted !== true && counted !== false) return true;
  if (counted === true && marked) return true;
  if (counted === false && (ready || group === "regular" || group === "variants" || group === "vendors")) return true;
  if ((counted === undefined || counted === null) && ready && marked) return true;
  return false;
}

/**
 * Rows saved before counted existed omit the field. A missing value is canonical
 * only when a ready action, a stored lane, a unique SKU, or one remaining sibling
 * decides it. Conflicting or duplicate legacy rows stay unresolved.
 */
export function resolveCounted(row, siblings = []) {
  if (countedSignalsConflict(row)) return { status: "ambiguous", counted: null };
  if (row?.counted === true || row?.counted === false) return { status: "stored", counted: row.counted };
  if (exclusionMarker(row)) return { status: "legacy", counted: false };
  if (READY.has(row?.action)) return { status: "legacy", counted: true };
  const group = storedGroup(row?.group);
  if (group === "regular" || group === "variants" || group === "vendors" || group === "blocked") return { status: "legacy", counted: true };
  const copies = Array.isArray(siblings) ? siblings.length : 0;
  if (!skuKeyOf(row) || copies <= 1) return { status: "legacy", counted: true };
  const kept = siblings.filter((sibling) => !exclusionMarker(sibling));
  if (kept.length === 1 && String(kept[0]?.productId || "") === String(row?.productId || "")) return { status: "legacy", counted: true };
  return { status: "ambiguous", counted: null };
}

/**
 * The read-only audit rule. counted false is excluded before action is considered.
 * A BLOCKED action stays blocked. Vendors require a duplicate SKU and an approved owner.
 */
export function reconstructGroup(row, copies, owner) {
  if (row?.counted === false || (row?.counted !== true && exclusionMarker(row))) return "excluded";
  if (!READY.has(row?.action)) return row?.action === "BLOCKED" ? "blocked" : "undecided";
  const skuKey = skuKeyOf(row);
  if (!skuKey) return "undecided";
  const approvedOwner = Boolean(
    owner &&
      String(owner.productId || "") === String(row.productId || "") &&
      APPROVED.has(owner.status)
  );
  if (copies > 1 && approvedOwner) return "vendors";
  if (row.flow === "variant") return "variants";
  if (row.flow === "simple") return "regular";
  return "undecided";
}

export function groupOnlyUpdate(nextGroup) {
  if (!LANES.includes(nextGroup)) throw new Error("invalid_group");
  return { $set: { group: nextGroup } };
}

function changeClass(change) {
  const ready = READY.has(change.action);
  if (ready && change.previousGroup === null && (change.nextGroup === "regular" || change.nextGroup === "variants" || change.nextGroup === "vendors")) {
    return "confirmed";
  }
  if (change.action === "BLOCKED" && change.counted !== false && change.previousGroup === null && change.nextGroup === "blocked") {
    return "blocked_fill";
  }
  if (change.counted === false && change.previousGroup === null && change.nextGroup === "excluded") {
    return "excluded_fill";
  }
  return "unexpected";
}

export function planGroupRepair(items, owners = []) {
  const ownerBySku = new Map();
  for (const owner of owners || []) {
    const skuKey = skuKeyOf(owner);
    if (skuKey && !ownerBySku.has(skuKey)) ownerBySku.set(skuKey, owner);
  }
  const copies = new Map();
  const rowsBySku = new Map();
  const productIds = new Set();
  let duplicateProductIds = 0;
  for (const item of items || []) {
    const skuKey = skuKeyOf(item);
    if (skuKey) {
      copies.set(skuKey, (copies.get(skuKey) || 0) + 1);
      const list = rowsBySku.get(skuKey) || [];
      list.push(item);
      rowsBySku.set(skuKey, list);
    }
    const productId = String(item?.productId || "");
    if (productIds.has(productId)) duplicateProductIds += 1;
    productIds.add(productId);
  }
  const lanes = { regular: 0, variants: 0, vendors: 0, blocked: 0, excluded: 0, undecided: 0 };
  const actionTotals = { create: 0, update: 0, unchanged: 0, blocked: 0 };
  const confirmedGroupChanges = { regular: 0, variants: 0, vendors: 0 };
  const changes = [];
  let confirmedMissingGroup = 0;
  let countedMissing = 0;
  let countedAmbiguous = 0;
  let resolvedCanonical = 0;
  let resolvedExcluded = 0;
  let blockedRetargeted = 0;
  let readyLaneRewrites = 0;
  let blockedGroupFills = 0;
  let excludedGroupFills = 0;
  let unexpectedChanges = 0;
  let preservedBlockedMissing = 0;
  const ambiguousProductIds = new Set();
  for (const item of items || []) {
    const skuKey = skuKeyOf(item);
    const resolution = resolveCounted(item, skuKey ? rowsBySku.get(skuKey) || [] : []);
    if (resolution.status === "ambiguous") {
      countedAmbiguous += 1;
      lanes.undecided += 1;
      ambiguousProductIds.add(String(item?.productId || ""));
      continue;
    }
    if (resolution.status === "legacy") countedMissing += 1;
    if (resolution.counted === false) resolvedExcluded += 1;
    else resolvedCanonical += 1;
    const nextGroup = resolution.counted === false
      ? "excluded"
      : reconstructGroup(item, skuKey ? copies.get(skuKey) || 0 : 0, skuKey ? ownerBySku.get(skuKey) : null);
    lanes[nextGroup] += 1;
    if (resolution.counted !== false && item?.action === "CREATE") actionTotals.create += 1;
    else if (resolution.counted !== false && item?.action === "UPDATE") actionTotals.update += 1;
    else if (resolution.counted !== false && item?.action === "UNCHANGED") actionTotals.unchanged += 1;
    else if (resolution.counted !== false && item?.action === "BLOCKED") actionTotals.blocked += 1;
    const previousGroup = storedGroup(item?.group);
    if (previousGroup === null && READY.has(item?.action)) confirmedMissingGroup += 1;
    // A missing group is already the blocked lane. Writing "blocked" would touch rows that stay BLOCKED.
    const missingBlockedLane = previousGroup === null && nextGroup === "blocked" && item?.action === "BLOCKED" && resolution.counted !== false;
    if (missingBlockedLane) preservedBlockedMissing += 1;
    if (previousGroup === nextGroup || missingBlockedLane) continue;
    const change = {
      productId: String(item?.productId || ""),
      previousGroup,
      nextGroup,
      action: item?.action || "",
      flow: item?.flow || "",
      counted: item?.counted,
      sku: item?.sku === undefined || item?.sku === null ? "" : String(item.sku),
      skuKey,
      remoteId: remoteIdOf(item?.giniProductId),
      updateKeys: ["group"],
    };
    const kind = changeClass(change);
    if (kind === "confirmed") confirmedGroupChanges[nextGroup] += 1;
    else if (kind === "blocked_fill") blockedGroupFills += 1;
    else if (kind === "excluded_fill") excludedGroupFills += 1;
    else unexpectedChanges += 1;
    if (change.action === "BLOCKED" && ["regular", "variants", "vendors"].includes(nextGroup)) blockedRetargeted += 1;
    if (["regular", "variants", "vendors"].includes(previousGroup) && previousGroup !== nextGroup) readyLaneRewrites += 1;
    changes.push(change);
  }
  return {
    items: (items || []).length,
    ownersRead: ownerBySku.size,
    lanes,
    undecided: lanes.undecided,
    actionTotals,
    confirmedMissingGroup,
    confirmedGroupChanges,
    countedMissing,
    countedAmbiguous,
    resolvedCanonical,
    resolvedExcluded,
    duplicateProductIds,
    blockedRetargeted,
    readyLaneRewrites,
    blockedGroupFills,
    excludedGroupFills,
    unexpectedChanges,
    preservedBlockedMissing,
    wouldChange: changes.length,
    changes,
    ambiguousProductIds,
  };
}

/** Same lane arithmetic the preview seal uses, after each row wears its repaired group. */
export function groupCountsFor(items, changes = []) {
  const next = new Map(changes.map((change) => [change.productId, change.nextGroup]));
  const groupCounts = {
    regular: emptyPreviewGroup(),
    variants: emptyPreviewGroup(),
    vendors: emptyPreviewGroup(),
    blocked: emptyPreviewGroup(),
  };
  const totals = { create: 0, update: 0, unchanged: 0, blocked: 0, ready: 0, previewNew: 0, verified: 0, previewTotal: 0, excluded: 0 };
  for (const row of items || []) {
    const group = next.get(String(row?.productId || "")) || row?.group;
    if (row?.counted === false || group === "excluded") {
      totals.excluded += 1;
      continue;
    }
    const bucket = groupCounts[group] || groupCounts.blocked;
    bucket.total += 1;
    totals.previewTotal += 1;
    if (row?.action === "CREATE") {
      totals.create += 1;
      totals.previewNew += 1;
      totals.ready += 1;
      bucket.new += 1;
      bucket.ready += 1;
    } else if (row?.action === "UPDATE") {
      totals.update += 1;
      totals.ready += 1;
      bucket.changed += 1;
      bucket.ready += 1;
    } else if (row?.action === "UNCHANGED") {
      totals.unchanged += 1;
      bucket.unchanged += 1;
    } else {
      totals.blocked += 1;
      bucket.blocked += 1;
    }
    if (row?.verified === true) {
      totals.verified += 1;
      bucket.verified += 1;
    }
  }
  return { ...totals, groupCounts };
}

/** Badge fields the Sync page reads. Canonical and excluded stay on the job counters. */
export function uiLaneTotals(job) {
  const total = (lane) => {
    const source = job?.groupCounts?.[lane];
    if (!source || !Object.prototype.hasOwnProperty.call(source, "total")) return null;
    const value = source.total;
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  const number = (field) => (typeof job?.[field] === "number" && Number.isFinite(job[field]) ? job[field] : null);
  return {
    canonical: number("previewTotal"),
    regular: total("regular"),
    variants: total("variants"),
    vendors: total("vendors"),
    blocked: total("blocked"),
    excluded: number("excluded"),
    create: number("create"),
    update: number("update"),
    unchanged: number("unchanged"),
    blockedAction: number("blocked"),
  };
}

function check(checks, id, pass, detail = "") {
  checks.push({ id, pass: Boolean(pass), detail: String(detail) });
}

function sameLanes(left, right) {
  return ["regular", "variants", "vendors", "blocked", "excluded"].every((lane) => left?.[lane] === right?.[lane]);
}

export function evaluateRepairPlan(job, plan, { production = true, expected = null, execute = false, scanningJobs = 0, initialShape = true } = {}) {
  const checks = [];
  const lanes = production ? COMPLETED_PREVIEW.lanes : expected?.lanes;
  check(checks, "status_preview", job?.status === "preview", job?.status || "");
  check(checks, "mode_preview", job?.mode === "preview", job?.mode || "");
  check(checks, "partner_gini", job?.partner === "gini");
  check(checks, "writes_disabled", job?.writesEnabled !== true && job?.productionWritesEnabled !== true);
  check(checks, "undecided_zero", plan.undecided === 0, String(plan.undecided));
  check(checks, "duplicate_product_ids", plan.duplicateProductIds === 0, String(plan.duplicateProductIds));
  check(checks, "blocked_actions_stay_blocked", plan.blockedRetargeted === 0, String(plan.blockedRetargeted));
  check(checks, "ready_lanes_not_rewritten", plan.readyLaneRewrites === 0, String(plan.readyLaneRewrites));
  check(checks, "unexpected_changes", plan.unexpectedChanges === 0, String(plan.unexpectedChanges));
  check(checks, "blocked_rows_not_written", plan.changes.every((change) => change.action !== "BLOCKED"));
  check(checks, "group_only_updates", plan.changes.every((change) => change.updateKeys.length === 1 && change.updateKeys[0] === "group"));
  check(checks, "counted_present", plan.countedAmbiguous === 0 && (!production || (plan.resolvedCanonical === COMPLETED_PREVIEW.previewTotal && plan.resolvedExcluded === COMPLETED_PREVIEW.excluded)), plan.countedAmbiguous > 0 ? String(plan.countedAmbiguous) : `${plan.resolvedCanonical}:${plan.resolvedExcluded}`);
  check(checks, "lanes", sameLanes(plan.lanes, lanes));
  check(checks, "actions_match_job", plan.actionTotals.create === Number(job?.create) && plan.actionTotals.update === Number(job?.update) && plan.actionTotals.unchanged === Number(job?.unchanged) && plan.actionTotals.blocked === Number(job?.blocked));
  if (production) {
    check(checks, "scanned", Number(job?.scanned) === COMPLETED_PREVIEW.scanned && plan.items === COMPLETED_PREVIEW.scanned);
    check(checks, "total", Number(job?.total) === COMPLETED_PREVIEW.total);
    check(checks, "preview_total", Number(job?.previewTotal) === COMPLETED_PREVIEW.previewTotal);
    check(checks, "excluded", Number(job?.excluded) === COMPLETED_PREVIEW.excluded);
    check(checks, "create_zero", Number(job?.create) === 0 && plan.actionTotals.create === 0);
    if (initialShape) {
      check(checks, "confirmed_missing_group", plan.confirmedMissingGroup === COMPLETED_PREVIEW.confirmedMissingGroup, String(plan.confirmedMissingGroup));
      check(checks, "confirmed_regular_changes", plan.confirmedGroupChanges.regular === COMPLETED_PREVIEW.confirmedGroupChanges.regular, String(plan.confirmedGroupChanges.regular));
      check(checks, "confirmed_variant_changes", plan.confirmedGroupChanges.variants === COMPLETED_PREVIEW.confirmedGroupChanges.variants, String(plan.confirmedGroupChanges.variants));
      check(checks, "confirmed_vendor_changes", plan.confirmedGroupChanges.vendors === 0, String(plan.confirmedGroupChanges.vendors));
      check(checks, "would_change_exact", plan.wouldChange === COMPLETED_PREVIEW.confirmedMissingGroup, String(plan.wouldChange));
      check(checks, "blocked_fills_zero", plan.blockedGroupFills === 0, String(plan.blockedGroupFills));
      check(checks, "excluded_fills_zero", plan.excludedGroupFills === 0, String(plan.excludedGroupFills));
    }
  }
  check(checks, "no_scanning_job", !execute || scanningJobs === 0, String(scanningJobs));
  return { ok: checks.every((entry) => entry.pass), checks };
}

/**
 * Separate gate for --scope confirmed-ready. It does not change evaluateRepairPlan.
 * Missing groups on unresolved BLOCKED rows stay in the blocked lane through the recount.
 */
export function evaluateConfirmedReadyScope(job, plan, recounted, { execute = false, scanningJobs = 0, initialShape = true } = {}) {
  const checks = [];
  const changes = plan?.changes || [];
  const ids = changes.map((change) => change.productId);
  const readyChange = (change) => READY.has(change.action)
    && change.previousGroup === null
    && (change.nextGroup === "regular" || change.nextGroup === "variants")
    && change.action !== "BLOCKED"
    && Array.isArray(change.updateKeys)
    && change.updateKeys.length === 1
    && change.updateKeys[0] === "group";
  const split = plan?.confirmedGroupChanges?.regular === COMPLETED_PREVIEW.confirmedGroupChanges.regular
    && plan?.confirmedGroupChanges?.variants === COMPLETED_PREVIEW.confirmedGroupChanges.variants
    && plan?.confirmedGroupChanges?.vendors === 0;
  const exactTargets = plan?.wouldChange === COMPLETED_PREVIEW.confirmedMissingGroup && split && changes.every(readyChange);
  const alreadyRepaired = plan?.wouldChange === 0;
  const partialResume = !initialShape && plan?.wouldChange > 0 && plan?.wouldChange < COMPLETED_PREVIEW.confirmedMissingGroup && changes.every(readyChange);
  const lanes = {
    regular: recounted?.groupCounts?.regular?.total,
    variants: recounted?.groupCounts?.variants?.total,
    vendors: recounted?.groupCounts?.vendors?.total,
    blocked: recounted?.groupCounts?.blocked?.total,
    excluded: recounted?.excluded,
  };
  check(checks, "status_preview", job?.status === "preview", job?.status || "");
  check(checks, "mode_preview", job?.mode === "preview", job?.mode || "");
  check(checks, "partner_gini", job?.partner === "gini");
  check(checks, "writes_disabled", job?.writesEnabled !== true && job?.productionWritesEnabled !== true);
  check(checks, "scanned", Number(job?.scanned) === COMPLETED_PREVIEW.scanned && plan?.items === COMPLETED_PREVIEW.scanned);
  check(checks, "total", Number(job?.total) === COMPLETED_PREVIEW.total);
  check(checks, "preview_total", Number(job?.previewTotal) === COMPLETED_PREVIEW.previewTotal);
  check(checks, "excluded", Number(job?.excluded) === COMPLETED_PREVIEW.excluded);
  check(checks, "create_zero", Number(job?.create) === 0);
  check(checks, "update_total", Number(job?.update) === COMPLETED_PREVIEW.update);
  check(checks, "unchanged_total", Number(job?.unchanged) === COMPLETED_PREVIEW.unchanged);
  check(checks, "blocked_action_total", Number(job?.blocked) === COMPLETED_PREVIEW.blocked);
  check(checks, "no_scanning_job", !execute || scanningJobs === 0, String(scanningJobs));
  check(checks, "confirmed_ready_exact", exactTargets || alreadyRepaired || partialResume, String(plan?.wouldChange ?? ""));
  check(checks, "targets_missing_group", changes.every((change) => change.previousGroup === null));
  check(checks, "targets_regular_or_variants", changes.every((change) => change.nextGroup === "regular" || change.nextGroup === "variants"));
  check(checks, "blocked_actions_not_written", changes.every((change) => change.action !== "BLOCKED"));
  check(checks, "duplicate_target_product_ids", new Set(ids).size === ids.length, String(ids.length - new Set(ids).size));
  check(checks, "ambiguous_not_in_writes", changes.every((change) => !plan?.ambiguousProductIds?.has(change.productId)));
  check(checks, "group_only_updates", changes.every((change) => change.updateKeys?.length === 1 && change.updateKeys[0] === "group"));
  check(checks, "action_totals_unchanged", recounted?.create === Number(job?.create) && recounted?.update === Number(job?.update) && recounted?.unchanged === Number(job?.unchanged) && recounted?.blocked === Number(job?.blocked));
  check(checks, "canonical_total", recounted?.previewTotal === COMPLETED_PREVIEW.previewTotal, String(recounted?.previewTotal ?? ""));
  check(checks, "excluded_total", recounted?.excluded === COMPLETED_PREVIEW.excluded, String(recounted?.excluded ?? ""));
  check(checks, "blocked_action_recount", recounted?.blocked === COMPLETED_PREVIEW.blocked, String(recounted?.blocked ?? ""));
  check(checks, "group_totals", sameLanes(lanes, COMPLETED_PREVIEW.lanes));
  return { ok: checks.every((entry) => entry.pass), checks };
}

export function backupPathAllowed(file, serverRoot) {
  if (typeof file !== "string" || !path.isAbsolute(file) || !file.toLowerCase().endsWith(".json")) return false;
  if (file.toLowerCase().includes(".env")) return false;
  const resolved = path.resolve(file);
  const relative = path.relative(path.resolve(serverRoot), resolved);
  if (relative === "") return false;
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return false;
  return true;
}

export function parseRepairArgs(argv) {
  const parsed = {
    execute: false,
    rollback: false,
    confirmProduction: false,
    allowLoopback: false,
    jobId: "",
    backup: "",
    scope: "",
    help: false,
    error: "",
  };
  const args = [...(argv || [])];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--execute") parsed.execute = true;
    else if (arg === "--rollback") parsed.rollback = true;
    else if (arg === "--confirm-production") parsed.confirmProduction = true;
    else if (arg === "--allow-verified-production-loopback") parsed.allowLoopback = true;
    else if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--job-id") parsed.jobId = String(args[++index] || "");
    else if (arg === "--backup") parsed.backup = String(args[++index] || "");
    else if (arg === "--scope") {
      parsed.scope = String(args[++index] || "");
      if (parsed.scope !== "confirmed-ready") parsed.error = parsed.error || "unknown_scope";
    }
    else parsed.error = "unknown_argument";
  }
  if (parsed.help) return parsed;
  if (!parsed.error && !/^[a-f0-9]{24}$/i.test(parsed.jobId)) parsed.error = "job_id_required";
  if (!parsed.error && parsed.execute && !parsed.confirmProduction) parsed.error = "confirmation_required";
  if (!parsed.error && parsed.execute && !parsed.backup) parsed.error = "backup_required";
  if (!parsed.error && parsed.rollback && !parsed.backup) parsed.error = "backup_required";
  return parsed;
}

function fingerprintOf(job) {
  return {
    partner: job.partner,
    status: job.status,
    mode: job.mode,
    scanned: Number(job.scanned),
    total: Number(job.total),
    previewTotal: Number(job.previewTotal),
    excluded: Number(job.excluded),
    create: Number(job.create),
    update: Number(job.update),
    unchanged: Number(job.unchanged),
    blocked: Number(job.blocked),
  };
}

function jobFilter(job) {
  return {
    _id: job._id,
    partner: "gini",
    status: "preview",
    mode: "preview",
    scanned: Number(job.scanned),
    total: Number(job.total),
    previewTotal: Number(job.previewTotal),
    excluded: Number(job.excluded),
    create: Number(job.create),
    update: Number(job.update),
    unchanged: Number(job.unchanged),
    blocked: Number(job.blocked),
    writesEnabled: { $ne: true },
    productionWritesEnabled: { $ne: true },
  };
}

function countedMatch(counted) {
  if (counted === true || counted === false) return { counted };
  return { $or: [{ counted: { $exists: false } }, { counted: null }] };
}

function sameCounted(left, right) {
  const normalize = (value) => (value === undefined || value === null ? null : value);
  return normalize(left) === normalize(right);
}

function itemFilter(jobId, change) {
  const filter = {
    jobId,
    productId: change.productId,
    action: change.action,
    flow: change.flow,
    sku: change.sku,
    skuKey: change.skuKey,
  };
  const identity = [countedMatch(change.counted)];
  if (change.remoteId === "") identity.push({ $or: [{ giniProductId: "" }, { giniProductId: null }, { giniProductId: { $exists: false } }] });
  else identity.push({ giniProductId: change.remoteId });
  if (change.previousGroup === null) identity.push({ $or: [{ group: { $exists: false } }, { group: null }, { group: "" }] });
  else identity.push({ group: change.previousGroup });
  filter.$and = identity;
  return filter;
}

function identityIntact(current, change) {
  if (!current) return false;
  return current.action === change.action
    && (current.flow || "") === change.flow
    && sameCounted(current.counted, change.counted)
    && (current.sku === undefined || current.sku === null ? "" : String(current.sku)) === change.sku
    && skuKeyOf(current) === change.skuKey
    && remoteIdOf(current.giniProductId) === change.remoteId;
}

async function collectionNames(db) {
  const listed = await db.listCollections({}, { nameOnly: true }).toArray();
  return new Map(listed.map((entry) => [String(entry.name).toLowerCase(), entry.name]));
}

async function readOwners(db, names) {
  const name = names.get("ginivariantparentowners");
  if (!name) return [];
  return db.collection(name).find({}, { projection: { _id: 0, skuKey: 1, productId: 1, status: 1 } }).toArray();
}

async function readItems(items, jobId) {
  return items.find({ jobId }, { projection: ITEM_PROJECTION }).toArray();
}

function publicPlan(plan, recounted) {
  return {
    items: plan.items,
    ownersRead: plan.ownersRead,
    wouldChange: plan.wouldChange,
    confirmedMissingGroup: plan.confirmedMissingGroup,
    confirmedGroupChanges: plan.confirmedGroupChanges,
    blockedGroupFills: plan.blockedGroupFills,
    excludedGroupFills: plan.excludedGroupFills,
    unexpectedChanges: plan.unexpectedChanges,
    preservedBlockedMissing: plan.preservedBlockedMissing,
    countedMissing: plan.countedMissing,
    countedAmbiguous: plan.countedAmbiguous,
    resolvedCanonical: plan.resolvedCanonical,
    resolvedExcluded: plan.resolvedExcluded,
    lanes: {
      regular: plan.lanes.regular,
      variants: plan.lanes.variants,
      vendors: plan.lanes.vendors,
      blocked: plan.lanes.blocked,
      excluded: plan.lanes.excluded,
    },
    uiLanesAfterRepair: {
      canonical: recounted.previewTotal,
      regular: recounted.groupCounts.regular.total,
      variants: recounted.groupCounts.variants.total,
      vendors: recounted.groupCounts.vendors.total,
      blocked: recounted.groupCounts.blocked.total,
      excluded: recounted.excluded,
      create: recounted.create,
      update: recounted.update,
      unchanged: recounted.unchanged,
      blockedAction: recounted.blocked,
    },
  };
}

function refusal(reason, extra = {}) {
  return { ok: false, reason, execute: false, writesIssued: 0, databaseWrites: false, ...extra };
}

function addResumeChecks(decision, job, plan, saved, rows, { production, expected }) {
  const fingerprintOk = JSON.stringify(fingerprintOf(job)) === JSON.stringify(saved.fingerprint);
  check(decision.checks, "backup_fingerprint", fingerprintOk);
  const expectedCount = production ? COMPLETED_PREVIEW.confirmedMissingGroup : expected?.wouldChange;
  check(decision.checks, "backup_change_count", Array.isArray(saved.changes) && saved.changes.length === expectedCount, String(saved.changes?.length ?? ""));
  const savedById = new Map((saved.changes || []).map((change) => [change.productId, change]));
  const remainingKnown = plan.changes.every((change) => {
    const savedChange = savedById.get(change.productId);
    return Boolean(savedChange && savedChange.nextGroup === change.nextGroup && savedChange.action === change.action && savedChange.flow === change.flow);
  });
  check(decision.checks, "remaining_in_backup", remainingKnown);
  const currentById = new Map(rows.map((row) => [String(row.productId), row]));
  let drifted = 0;
  for (const savedChange of saved.changes || []) {
    const current = currentById.get(savedChange.productId);
    const group = storedGroup(current?.group);
    if (!current || current.action !== savedChange.action || (group !== savedChange.previousGroup && group !== savedChange.nextGroup)) drifted += 1;
  }
  check(decision.checks, "no_group_drift", drifted === 0, String(drifted));
  if (!fingerprintOk || saved.changes?.length !== expectedCount || !remainingKnown || drifted !== 0) decision.ok = false;
}

function backupDocument(job, plan, token, scope = "") {
  return {
    kind: "gini-unified-preview-group-repair",
    version: 1,
    jobId: String(job._id),
    lockToken: token,
    ...(scope ? { scope } : {}),
    createdAt: new Date().toISOString(),
    fingerprint: fingerprintOf(job),
    previousGroupCounts: job.groupCounts || {},
    changes: plan.changes.map((change) => ({
      productId: change.productId,
      previousGroup: change.previousGroup,
      nextGroup: change.nextGroup,
      action: change.action,
      flow: change.flow,
      counted: change.counted,
    })),
  };
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function applyItemChanges(items, jobId, changes, maxChanges) {
  let itemGroupsWritten = 0;
  for (const change of changes) {
    if (itemGroupsWritten >= maxChanges) return { ok: false, reason: "interrupted", itemGroupsWritten };
    const update = groupOnlyUpdate(change.nextGroup);
    const result = await items.updateOne(itemFilter(jobId, change), update, { upsert: false });
    if (result.matchedCount === 1) {
      itemGroupsWritten += 1;
      continue;
    }
    const current = await items.findOne({ jobId, productId: change.productId }, { projection: ITEM_PROJECTION });
    if (current?.group === change.nextGroup && identityIntact(current, change)) continue;
    return { ok: false, reason: "item_conflict", itemGroupsWritten, productId: change.productId };
  }
  return { ok: true, itemGroupsWritten };
}

export async function repairUnifiedPreviewGroups(db, options = {}) {
  const execute = options.execute === true;
  const production = options.productionIdentity !== false;
  const maxChanges = Number.isInteger(options.maxChanges) ? options.maxChanges : Number.POSITIVE_INFINITY;
  if (db?.databaseName !== "brownstore") return refusal("database_name", { database: db?.databaseName || "" });
  if (execute && options.confirmProduction !== true) return refusal("confirmation_required");
  if (execute && options.target?.loopback === true && options.allowLoopback !== true) return refusal("loopback_not_authorized");
  if (!/^[a-f0-9]{24}$/i.test(String(options.jobId || ""))) return refusal("job_id_required");
  const names = await collectionNames(db);
  const jobName = names.get("giniunifiedsyncjobs");
  const itemName = names.get("giniunifiedsyncitems");
  if (!jobName || !itemName) return refusal("collection_missing");
  const jobs = db.collection(jobName);
  const items = db.collection(itemName);
  const scanningJobs = await jobs.countDocuments({ status: "scanning" });
  let jobId;
  try {
    jobId = new ObjectId(String(options.jobId));
  } catch {
    return refusal("job_id_required");
  }
  const job = await jobs.findOne({ _id: jobId });
  if (!job) return refusal("job_not_found");
  if (String(job._id) !== String(options.jobId)) return refusal("job_id_mismatch");
  const owners = await readOwners(db, names);
  const rows = await readItems(items, job._id);
  const plan = planGroupRepair(rows, owners);
  const scope = options.scope === "confirmed-ready" ? "confirmed-ready" : "";
  if (options.scope && !scope) return refusal("unknown_scope");
  const existingLock = job.groupRepairLock?.token || "";
  let savedBackup = null;
  if (existingLock) {
    const backupFile = options.backup && fs.existsSync(options.backup) ? options.backup : `${options.backup}.${existingLock}.tmp`;
    if (!options.backup || !fs.existsSync(backupFile)) return refusal("repair_lock_held");
    savedBackup = JSON.parse(fs.readFileSync(backupFile, "utf8"));
    if (savedBackup.kind !== "gini-unified-preview-group-repair" || savedBackup.jobId !== String(job._id) || savedBackup.lockToken !== existingLock) {
      return refusal("backup_mismatch");
    }
    savedBackup.file = backupFile;
    if (Boolean(scope) !== (savedBackup.scope === "confirmed-ready")) return refusal("backup_mismatch");
    if (scope) {
      const backupChanges = savedBackup.changes || [];
      const regular = backupChanges.filter((change) => change.nextGroup === "regular").length;
      const variants = backupChanges.filter((change) => change.nextGroup === "variants").length;
      const readyOnly = backupChanges.every((change) => READY.has(change.action) && (change.nextGroup === "regular" || change.nextGroup === "variants"));
      if (backupChanges.length !== COMPLETED_PREVIEW.confirmedMissingGroup || regular !== COMPLETED_PREVIEW.confirmedGroupChanges.regular || variants !== COMPLETED_PREVIEW.confirmedGroupChanges.variants || !readyOnly) {
        return refusal("backup_mismatch");
      }
    }
  }
  const recounted = groupCountsFor(rows, plan.changes);
  const decision = scope
    ? evaluateConfirmedReadyScope(job, plan, recounted, { execute, scanningJobs, initialShape: !existingLock })
    : evaluateRepairPlan(job, plan, {
      production,
      expected: options.expected,
      execute,
      scanningJobs,
      initialShape: !existingLock,
    });
  if (savedBackup) addResumeChecks(decision, job, plan, savedBackup, rows, { production, expected: options.expected });
  const actionCountersHold = recounted.create === Number(job.create)
    && recounted.update === Number(job.update)
    && recounted.unchanged === Number(job.unchanged)
    && recounted.blocked === Number(job.blocked)
    && recounted.previewTotal === Number(job.previewTotal)
    && recounted.excluded === Number(job.excluded);
  check(decision.checks, "action_counters_hold", actionCountersHold);
  if (!actionCountersHold) decision.ok = false;
  const summary = publicPlan(plan, recounted);
  const resultScope = scope || "full";
  if (!decision.ok) {
    return { ok: false, reason: "safety_checks_failed", scope: resultScope, execute, writesIssued: 0, databaseWrites: false, scanningJobs, checks: decision.checks, plan: summary };
  }
  if (!execute) {
    return { ok: true, reason: "dry_run", scope: resultScope, execute: false, writesIssued: 0, databaseWrites: false, scanningJobs, checks: decision.checks, plan: summary };
  }
  if (!backupPathAllowed(options.backup, options.serverRoot)) {
    return refusal("backup_path_rejected", { checks: decision.checks, plan: summary });
  }
  let token = existingLock;
  const resume = Boolean(existingLock);
  if (resume && savedBackup.file !== options.backup) fs.renameSync(savedBackup.file, options.backup);
  const sameBadges = JSON.stringify(job.groupCounts || {}) === JSON.stringify(recounted.groupCounts);
  if (!resume && plan.wouldChange === 0 && sameBadges) {
    return { ok: true, reason: "already_repaired", scope: resultScope, execute: true, writesIssued: 0, databaseWrites: false, scanningJobs, checks: decision.checks, plan: summary };
  }
  if (!resume && fs.existsSync(options.backup)) {
    return refusal("backup_exists", { checks: decision.checks, plan: summary });
  }
  let lockWrites = 0;
  if (!resume) {
    token = randomUUID();
    if (plan.wouldChange > 0) writeJson(`${options.backup}.${token}.tmp`, backupDocument(job, plan, token, scope));
    const locked = await jobs.findOneAndUpdate(
      { ...jobFilter(job), groupRepairLock: { $exists: false } },
      { $set: { groupRepairLock: { token, startedAt: new Date().toISOString() } } },
      { returnDocument: "after" }
    );
    if (!locked) {
      const temporary = `${options.backup}.${token}.tmp`;
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      return refusal("lock_not_acquired", { checks: decision.checks, plan: summary });
    }
    lockWrites += 1;
    if (plan.wouldChange > 0) fs.renameSync(`${options.backup}.${token}.tmp`, options.backup);
  }
  const applied = await applyItemChanges(items, job._id, plan.changes, maxChanges);
  if (!applied.ok) {
    return {
      ok: false,
      reason: applied.reason,
      execute: true,
      writesIssued: lockWrites + applied.itemGroupsWritten,
      databaseWrites: lockWrites + applied.itemGroupsWritten > 0,
      itemGroupsWritten: applied.itemGroupsWritten,
      lockToken: token,
      scanningJobs,
      checks: decision.checks,
      plan: summary,
    };
  }
  const after = await readItems(items, job._id);
  const sealed = groupCountsFor(after.map((row) => ({ ...row, productId: String(row.productId) })), []);
  const sealedHolds = sealed.create === Number(job.create)
    && sealed.update === Number(job.update)
    && sealed.unchanged === Number(job.unchanged)
    && sealed.blocked === Number(job.blocked)
    && sealed.previewTotal === Number(job.previewTotal)
    && sealed.excluded === Number(job.excluded)
    && sameLanes({
      regular: sealed.groupCounts.regular.total,
      variants: sealed.groupCounts.variants.total,
      vendors: sealed.groupCounts.vendors.total,
      blocked: sealed.groupCounts.blocked.total,
      excluded: sealed.excluded,
    }, production ? COMPLETED_PREVIEW.lanes : options.expected.lanes);
  if (!sealedHolds) {
    return refusal("recount_mismatch", {
      execute: true,
      writesIssued: lockWrites + applied.itemGroupsWritten,
      databaseWrites: true,
      itemGroupsWritten: applied.itemGroupsWritten,
      checks: decision.checks,
      plan: summary,
    });
  }
  const written = await jobs.updateOne(
    { ...jobFilter(job), "groupRepairLock.token": token },
    { $set: { groupCounts: sealed.groupCounts }, $unset: { groupRepairLock: "" } }
  );
  if (written.matchedCount !== 1) {
    return refusal("job_totals_changed", {
      execute: true,
      writesIssued: lockWrites + applied.itemGroupsWritten,
      databaseWrites: true,
      itemGroupsWritten: applied.itemGroupsWritten,
      checks: decision.checks,
      plan: summary,
    });
  }
  return {
    ok: true,
    reason: resume ? "resumed" : "repaired",
    scope: resultScope,
    execute: true,
    writesIssued: lockWrites + applied.itemGroupsWritten + 1,
    databaseWrites: true,
    itemGroupsWritten: applied.itemGroupsWritten,
    jobGroupCountsWritten: true,
    scanningJobs,
    checks: decision.checks,
    plan: { ...summary, uiLanesAfterRepair: uiLaneTotals({ ...job, groupCounts: sealed.groupCounts, excluded: sealed.excluded, previewTotal: sealed.previewTotal }) },
  };
}

export async function rollbackUnifiedPreviewGroups(db, options = {}) {
  const execute = options.execute === true;
  if (db?.databaseName !== "brownstore") return refusal("database_name");
  if (execute && options.confirmProduction !== true) return refusal("confirmation_required");
  if (execute && options.target?.loopback === true && options.allowLoopback !== true) return refusal("loopback_not_authorized");
  if (!backupPathAllowed(options.backup, options.serverRoot) || !fs.existsSync(options.backup)) return refusal("backup_path_rejected");
  const saved = JSON.parse(fs.readFileSync(options.backup, "utf8"));
  if (saved.kind !== "gini-unified-preview-group-repair" || saved.version !== 1) return refusal("backup_mismatch");
  if (saved.jobId !== String(options.jobId || "")) return refusal("job_id_mismatch");
  const names = await collectionNames(db);
  const jobs = db.collection(names.get("giniunifiedsyncjobs") || "");
  const items = db.collection(names.get("giniunifiedsyncitems") || "");
  const job = await jobs.findOne({ _id: new ObjectId(saved.jobId) });
  if (!job) return refusal("job_not_found");
  const fingerprint = fingerprintOf(job);
  const sameJob = JSON.stringify(fingerprint) === JSON.stringify(saved.fingerprint);
  if (!sameJob || job.writesEnabled === true || job.productionWritesEnabled === true) return refusal("fingerprint_mismatch");
  const currentRows = new Map((await readItems(items, job._id)).map((row) => [String(row.productId), row]));
  let wouldRestore = 0;
  const conflicts = [];
  for (const change of saved.changes || []) {
    const current = currentRows.get(change.productId);
    if (!current || current.action !== change.action || (current.flow || "") !== change.flow || !sameCounted(current.counted, change.counted)) {
      conflicts.push(change.productId);
      continue;
    }
    const group = storedGroup(current.group);
    if (group === change.nextGroup) wouldRestore += 1;
    else if (group === change.previousGroup) continue;
    else conflicts.push(change.productId);
  }
  if (conflicts.length) return refusal("rollback_conflict", { wouldRestore: 0, writesIssued: 0, conflicts: conflicts.length });
  const badgesDiffer = JSON.stringify(job.groupCounts || {}) !== JSON.stringify(saved.previousGroupCounts || {});
  if (!execute) return { ok: true, reason: "rollback_dry_run", execute: false, writesIssued: 0, databaseWrites: false, wouldRestore };
  if (wouldRestore === 0 && !badgesDiffer && !job.groupRepairLock) {
    return { ok: true, reason: "rollback_already_done", execute: true, writesIssued: 0, databaseWrites: false, wouldRestore: 0, itemGroupsWritten: 0 };
  }
  let itemGroupsWritten = 0;
  for (const change of saved.changes || []) {
    const current = currentRows.get(change.productId);
    if (storedGroup(current.group) !== change.nextGroup) continue;
    const filter = {
      jobId: job._id,
      productId: change.productId,
      action: change.action,
      flow: change.flow,
      group: change.nextGroup,
      $and: [countedMatch(change.counted)],
    };
    const update = change.previousGroup === null ? { $unset: { group: "" } } : groupOnlyUpdate(change.previousGroup);
    const result = await items.updateOne(filter, update, { upsert: false });
    if (result.matchedCount !== 1) return refusal("rollback_conflict", { writesIssued: itemGroupsWritten, databaseWrites: itemGroupsWritten > 0, itemGroupsWritten });
    itemGroupsWritten += 1;
  }
  let jobWrites = 0;
  if (badgesDiffer || job.groupRepairLock) {
    const restored = await jobs.updateOne(jobFilter(job), {
      $set: { groupCounts: saved.previousGroupCounts || {} },
      $unset: { groupRepairLock: "" },
    });
    if (restored.matchedCount !== 1) return refusal("fingerprint_mismatch", { writesIssued: itemGroupsWritten, databaseWrites: itemGroupsWritten > 0, itemGroupsWritten });
    jobWrites = 1;
  }
  return { ok: true, reason: "rolled_back", execute: true, writesIssued: itemGroupsWritten + jobWrites, databaseWrites: itemGroupsWritten + jobWrites > 0, itemGroupsWritten, wouldRestore };
}
