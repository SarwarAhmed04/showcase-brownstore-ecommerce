/**
 * Index plan and isolated rehearsal for the future ownership collections.
 * Production names and port 27017 are refused. Nothing here enables a save.
 */
import { REQUIRED_OWNERSHIP_INDEXES } from "./giniSkuCoordination.js";

export const REHEARSAL_DATABASE = "ownership-index-rehearsal";

export const OWNERSHIP_INDEX_SPECS = Object.freeze(REQUIRED_OWNERSHIP_INDEXES.map((index) => Object.freeze({
  collection: index.collection,
  name: index.name,
  key: index.key,
  unique: true,
  partialFilterExpression: index.name === "merchant_owner_product_unique"
    ? Object.freeze({ status: "selected", relationship: "duplicate_listing" })
    : null,
})));

export const PRESERVED_REHEARSAL_COLLECTIONS = Object.freeze([
  "giniskucreateattempts",
  "giniproductupdateaudits",
  "ginivariantparentowners",
]);

const OWNED = new Set(OWNERSHIP_INDEX_SPECS.map((index) => index.collection));

function closed(code, extra = {}) {
  return Object.freeze({
    code,
    executed: false,
    indexesCreated: false,
    rolledBack: false,
    writes: 0,
    saveEnabled: false,
    authorizesSend: false,
    productionCollectionsChanged: false,
    ...extra,
  });
}

export function rehearsalTargetAllowed(proof, databaseName) {
  if (databaseName !== REHEARSAL_DATABASE || proof?.database !== REHEARSAL_DATABASE) return "rehearsal_database_required";
  if (proof?.port === 27017 || proof?.host !== "127.0.0.1") return "production_target_rejected";
  if (!Number.isInteger(proof?.port) || proof.port < 1024 || proof.port > 65535) return "production_target_rejected";
  return "";
}

function sameKey(left, right) {
  return JSON.stringify(left || {}) === JSON.stringify(right || {});
}

function indexReady(indexes, spec) {
  return (indexes || []).some((index) => (
    index?.name === spec.name
    && index?.unique === true
    && index?.sparse !== true
    && sameKey(index.key, spec.key)
    && sameKey(index.partialFilterExpression || null, spec.partialFilterExpression)
  ));
}

export function assessOwnershipIndexState({ collections = [] } = {}) {
  const missing = [];
  for (const spec of OWNERSHIP_INDEX_SPECS) {
    const found = collections.find((item) => item.name === spec.collection);
    const indexes = found?.indexes || [];
    if (!indexReady(indexes, spec)) missing.push(spec);
  }
  const duplicates = collections.some((item) => OWNED.has(item.name) && item.duplicateGroups > 0);
  const commands = duplicates ? [] : missing.map((spec) => ({
    collection: spec.collection,
    name: spec.name,
    key: spec.key,
    unique: true,
    partialFilterExpression: spec.partialFilterExpression,
  }));
  return Object.freeze({
    ready: missing.length === 0 && duplicates === false,
    duplicatesWouldPreventIndexCreation: duplicates,
    commands: Object.freeze(commands),
    executed: false,
    indexesCreated: false,
    saveEnabled: false,
    authorizesSend: false,
  });
}

async function duplicateCount(collection, spec) {
  const pipeline = [{ $group: { _id: spec.group, count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $limit: 1 }];
  if (spec.match) pipeline.unshift({ $match: spec.match });
  const rows = await collection.aggregate(pipeline).toArray();
  return rows.length;
}

const DUPLICATE_GROUPS = Object.freeze([
  { collection: "giniskucoordinations", group: { merchantId: "$merchantId", skuKey: "$skuKey" } },
  { collection: "giniskuownerships", group: { merchantId: "$merchantId", skuKey: "$skuKey" } },
  { collection: "giniskuownerships", group: { merchantId: "$merchantId", ownerProductId: "$ownerProductId" }, match: { status: "selected", relationship: "duplicate_listing" } },
  { collection: "giniskuownershipaudits", group: { merchantId: "$merchantId", skuKey: "$skuKey", version: "$version" } },
]);

export async function inspectOwnershipIndexCollections(db) {
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name));
  const collections = [];
  for (const name of OWNED) {
    if (!names.has(name)) {
      collections.push({ name, indexes: [], duplicateGroups: 0 });
      continue;
    }
    const collection = db.collection(name);
    const indexes = await collection.indexes();
    let duplicateGroups = 0;
    for (const spec of DUPLICATE_GROUPS.filter((item) => item.collection === name)) {
      duplicateGroups += await duplicateCount(collection, spec);
    }
    collections.push({ name, indexes, duplicateGroups });
  }
  return assessOwnershipIndexState({ collections });
}

export async function rehearseOwnershipIndexMigration(db, proof) {
  const refused = rehearsalTargetAllowed(proof, db?.databaseName);
  if (refused) return closed(refused);
  const before = await inspectOwnershipIndexCollections(db);
  if (before.duplicatesWouldPreventIndexCreation) {
    return closed("duplicates_block_index_creation", { commands: 0 });
  }
  let created = 0;
  for (const spec of OWNERSHIP_INDEX_SPECS) {
    const collection = db.collection(spec.collection);
    const indexes = await collection.indexes().catch(() => []);
    if (indexReady(indexes, spec)) continue;
    const options = { unique: true, name: spec.name };
    if (spec.partialFilterExpression) options.partialFilterExpression = spec.partialFilterExpression;
    await collection.createIndex({ ...spec.key }, options);
    created += 1;
  }
  const after = await inspectOwnershipIndexCollections(db);
  return Object.freeze({
    code: after.ready ? "rehearsal_indexes_ready" : "rehearsal_indexes_incomplete",
    executed: true,
    indexesCreated: after.ready,
    rolledBack: false,
    writes: created,
    commands: created,
    saveEnabled: false,
    authorizesSend: false,
    productionCollectionsChanged: false,
  });
}

export async function rollbackOwnershipIndexRehearsal(db, proof) {
  const refused = rehearsalTargetAllowed(proof, db?.databaseName);
  if (refused) return closed(refused);
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name));
  for (const name of OWNED) {
    if (!names.has(name)) continue;
    const count = await db.collection(name).countDocuments();
    if (count !== 0) return closed("rollback_refused_documents_present");
  }
  const dropped = [];
  for (const name of OWNED) {
    if (!names.has(name)) continue;
    await db.collection(name).drop();
    dropped.push(name);
  }
  const remaining = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((item) => item.name));
  return Object.freeze({
    code: "rehearsal_rolled_back",
    executed: true,
    indexesCreated: false,
    rolledBack: true,
    writes: dropped.length,
    dropped: Object.freeze(dropped),
    preserved: Object.freeze(PRESERVED_REHEARSAL_COLLECTIONS.filter((name) => remaining.has(name))),
    saveEnabled: false,
    authorizesSend: false,
    productionCollectionsChanged: false,
  });
}
