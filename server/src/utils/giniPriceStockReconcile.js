/**
 * Read-only price/stock reconciliation.
 * Pages local catalog evidence into the Phase 1 classifier.
 * It does not call Gini, write a database, or authorize a send.
 */
import { CREATE_GATE_NAMES, NON_CREATE_GATE_NAMES } from "./giniSkuCreateGates.js";
import { holdCatalogStock } from "./catalogBlocks.js";
import { confirmedFieldsFromRecords } from "./giniConfirmedFields.js";
import {
  PRICE_STOCK_CLASSES,
  SKU_8096_OPERATION_LATCHES,
  classifyGiniPriceStockEligibility,
} from "./giniPriceStockEligibility.js";
import { buildGiniPlanFromParts, mappingFromTree } from "./giniSyncEvaluate.js";
import { variantParentProtected } from "./giniVariantGuard.js";
import { giniSkuKey, normalizeGiniItemCode } from "./giniSyncOnePlan.js";
import { partnerPricePreview } from "./partnerCatalog.js";
import { toResolvedProduct } from "./productView.js";
import { isBlockedCreatePilot } from "../services/giniSkuCreate.js";

export const RECONCILIATION_PAGE_SIZE = 50;
export const RECONCILIATION_PAGE_MAX = 100;
export const WRITE_GATE_NAMES = Object.freeze([...CREATE_GATE_NAMES, ...NON_CREATE_GATE_NAMES]);
const OPEN_AUDIT = new Set(["pending", "uncertain", "rate_limited"]);
const OPEN_CREATE = new Set(["in_progress", "uncertain"]);

function emptyCounts() {
  return Object.fromEntries(PRICE_STOCK_CLASSES.map((name) => [name, 0]));
}

function cursorText(id) {
  if (id && typeof id.toHexString === "function") return id.toHexString();
  return String(id ?? "");
}

function clampPageSize(value) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return RECONCILIATION_PAGE_SIZE;
  return Math.min(number, RECONCILIATION_PAGE_MAX);
}

export function priceStockWriteGateEnabled(env = process.env) {
  return WRITE_GATE_NAMES.some((name) => env?.[name] === "true");
}

function whole(value, minimum) {
  if (typeof value === "boolean" || value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum) return null;
  return number;
}

function localDelta(confirmed, current) {
  if (!confirmed?.giniProductId) return "no_stored_id";
  const price = whole(confirmed.price, 1);
  const quantity = whole(confirmed.quantity, 0);
  const nextPrice = whole(current?.price, 1);
  const nextQuantity = whole(current?.quantity, 0);
  if (price == null || quantity == null || nextPrice == null || nextQuantity == null) return "baseline_incomplete";
  const priceChanged = price !== nextPrice;
  const quantityChanged = quantity !== nextQuantity;
  if (priceChanged && quantityChanged) return "price_and_quantity";
  if (priceChanged) return "price";
  if (quantityChanged) return "quantity";
  return "unchanged";
}

function indexBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows || []) {
    const key = keyFn(row);
    if (!key) continue;
    const list = map.get(key) || [];
    list.push(row);
    map.set(key, list);
  }
  return map;
}

/**
 * Attach remote evidence only when the caller already verified it.
 * A missing record stays not_requested. SKU 11819 never receives it.
 */
export function remoteEvidenceFor(product, freshRemote) {
  const sku = normalizeGiniItemCode(product?.itemCode || product?.sku || "");
  const productId = String(product?._id || product?.productId || "");
  if (isBlockedCreatePilot(sku, productId)) {
    return { found: undefined, remoteVerification: "not_requested", blockedBeforeLookup: true };
  }
  const supplied = freshRemote?.get?.(productId) || freshRemote?.[productId] || null;
  if (!supplied || supplied.verified !== true || supplied.found == null) {
    return { found: undefined, remoteVerification: "not_requested", blockedBeforeLookup: false };
  }
  return { found: supplied.found, remoteVerification: "fresh_remote", blockedBeforeLookup: false };
}

function mappingEvidence(taxonomy, categories) {
  if (!taxonomy || (!taxonomy.categoryId && !taxonomy.subcategoryId)) {
    return { mapping: { blockers: ["missing_mapping"], category: null, subcategory: null } };
  }
  if (!categories) return {};
  const mapped = mappingFromTree(taxonomy, categories);
  return { mapping: mapped, savedMapping: taxonomy, categories };
}

function openAudit(audit) {
  return audit?.requestSent === true && OPEN_AUDIT.has(String(audit.status || ""));
}

/**
 * One local product plus the stored rows already loaded for its page.
 * Does not add remote absence.
 */
export function buildLocalReconciliationInput({
  product,
  rules = [],
  ownerIds = [],
  send = null,
  attempt = null,
  audits = [],
  createResults = [],
  taxonomy = null,
  categories = null,
  blocks = null,
  protectedKeys = new Set(),
  freshRemote = null,
  confirmedPayload = null,
} = {}) {
  const sku = normalizeGiniItemCode(product?.itemCode || "");
  const productId = String(product?._id || "");
  const remote = remoteEvidenceFor(product, freshRemote);
  const resolved = toResolvedProduct(holdCatalogStock(product, blocks));
  const priced = partnerPricePreview(product, rules);
  const owners = ownerIds.length ? [...ownerIds] : productId ? [productId] : [];
  const mapInput = mappingEvidence(taxonomy, categories);
  const protectedSku = variantParentProtected(giniSkuKey(sku), protectedKeys);
  const plan = buildGiniPlanFromParts({
    doc: product,
    resolved,
    priced,
    duplicateProductIds: owners,
    mapping: mapInput.mapping || { blockers: [], category: null, subcategory: null },
    existing: null,
    protectedVariantSku: protectedSku,
  });
  const snapshot = send ? confirmedFieldsFromRecords(send, createResults, audits) : null;
  const confirmed = send?.giniProductId
    ? {
        giniProductId: String(send.giniProductId),
        sku: send.sku || sku,
        productId: String(send.productId || productId),
        payloadHash: String(send.payloadHash || ""),
        price: snapshot?.giniPrice ?? null,
        quantity: snapshot?.quantity ?? null,
      }
    : null;
  const input = {
    sku,
    productId,
    product,
    commissionRules: rules,
    priced,
    currentPayload: plan.payloadPreview,
    blockers: plan.blockers,
    duplicateProductIds: owners,
    inactive: product?.isActive === false || plan.blockers?.includes("product_inactive") === true,
    unresolvedClaim: Boolean(attempt && OPEN_CREATE.has(String(attempt.status || ""))),
    openUncertainWrite: (audits || []).some((audit) => openAudit(audit) && audit.kind !== "image_replacement"),
    imageHold: (audits || []).some((audit) => audit.kind === "image_replacement" && openAudit(audit)),
    flow: plan.giniMode === "SIMPLE_PRODUCT" ? "simple" : "variant",
    ownershipConflict: protectedSku,
    ...mapInput,
  };
  if (confirmed) input.confirmed = confirmed;
  if (confirmedPayload && confirmed && typeof confirmedPayload === "object") input.confirmedPayload = confirmedPayload;
  if (remote.found !== undefined) input.found = remote.found;
  return {
    input,
    remoteVerification: remote.remoteVerification,
    blockedBeforeLookup: remote.blockedBeforeLookup === true,
    localDelta: localDelta(confirmed, plan.payloadPreview),
    createPayloadHash: send?.createPayloadHash || "",
  };
}

function emptyLocalDelta() {
  return {
    no_stored_id: 0,
    baseline_incomplete: 0,
    unchanged: 0,
    price: 0,
    quantity: 0,
    price_and_quantity: 0,
  };
}

function emptyRemoteCounts() {
  return { not_requested: 0, fresh_remote: 0 };
}

function refusedReport(pageSize) {
  return Object.freeze({
    mode: "local_reconciliation",
    refused: true,
    code: "write_gates_enabled",
    remoteVerification: "not_requested",
    liveGets: 0,
    writesEnabled: false,
    authorizesWrite: false,
    automaticRetry: false,
    persisted: false,
    latchFilesRead: false,
    sku8096LatchCount: SKU_8096_OPERATION_LATCHES.length,
    pageSize,
    pages: 0,
    scanned: 0,
    retainedRows: 0,
    counts: Object.freeze(emptyCounts()),
    localDeltaCounts: Object.freeze(emptyLocalDelta()),
    remoteEvidenceCounts: Object.freeze(emptyRemoteCounts()),
    reasons: Object.freeze([]),
    examples: Object.freeze([]),
  });
}

/**
 * Walk every product page. Only counts, reason totals, and one example per reason are retained.
 */
export async function reconcilePriceStockCatalog(source, options = {}) {
  const pageSize = clampPageSize(options.pageSize ?? source.pageSize);
  if (priceStockWriteGateEnabled(options.env)) return refusedReport(pageSize);
  const started = performance.now();
  const heapBefore = process.memoryUsage().heapUsed;
  let peakHeap = heapBefore;
  const shared = typeof source.loadShared === "function" ? await source.loadShared() : {};
  const rules = shared.commissionRules || [];
  const categories = shared.categories || null;
  const blocks = shared.blocks || null;
  const protectedKeys = shared.protectedKeys instanceof Set ? shared.protectedKeys : new Set(shared.protectedKeys || []);
  const freshRemote = options.freshRemote || null;
  const owners = new Map();
  let ownerAfter = "";
  for (;;) {
    const idPage = await source.readIdPage({ afterId: ownerAfter, limit: pageSize });
    if (!idPage?.length) break;
    for (const row of idPage) {
      const key = giniSkuKey(row.itemCode);
      const id = String(row._id || "");
      if (!key || !id) continue;
      const entry = owners.get(key) || { count: 0, ids: [] };
      entry.count += 1;
      if (entry.ids.length < 2 && !entry.ids.includes(id)) entry.ids.push(id);
      owners.set(key, entry);
    }
    const nextRaw = idPage[idPage.length - 1]._id;
    const next = cursorText(nextRaw);
    if (!next || next === cursorText(ownerAfter)) break;
    ownerAfter = nextRaw;
    if (idPage.length < pageSize) break;
  }

  const counts = emptyCounts();
  const localDeltaCounts = emptyLocalDelta();
  const remoteEvidenceCounts = emptyRemoteCounts();
  const reasons = new Map();
  const examples = new Map();
  let scanned = 0;
  let pages = 0;
  let maxPageLength = 0;
  let afterId = "";
  for (;;) {
    const products = await source.readProductPage({ afterId, limit: pageSize });
    if (!products?.length) break;
    pages += 1;
    maxPageLength = Math.max(maxPageLength, products.length);
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    const evidence = typeof source.readPageEvidence === "function" ? await source.readPageEvidence(products) : {};
    const sends = indexBy(evidence.sends, (row) => String(row.productId || ""));
    const attempts = indexBy(evidence.attempts, (row) => giniSkuKey(row.sku));
    const audits = indexBy(evidence.audits, (row) => giniSkuKey(row.sku));
    const results = indexBy(evidence.createResults, (row) => String(row.giniProductId || ""));
    const taxonomy = indexBy(evidence.taxonomy, (row) => String(row.brownCollectionId || row.collectionId || ""));
    for (const product of products) {
      const skuKey = giniSkuKey(product.itemCode);
      const owner = owners.get(skuKey);
      const send = (sends.get(String(product._id)) || [])[0] || null;
      const built = buildLocalReconciliationInput({
        product,
        rules,
        ownerIds: owner?.ids || [],
        send,
        attempt: (attempts.get(skuKey) || [])[0] || null,
        audits: audits.get(skuKey) || [],
        createResults: send ? results.get(String(send.giniProductId)) || [] : [],
        taxonomy: (taxonomy.get(String(product.collectionId || product.collectionName?._id || "")) || [])[0]?.values
          || (taxonomy.get(String(product.collectionId || product.collectionName?._id || "")) || [])[0]
          || null,
        categories,
        blocks,
        protectedKeys,
        freshRemote,
        confirmedPayload: evidence.confirmedPayloads?.get?.(String(product._id)) || null,
      });
      const classified = classifyGiniPriceStockEligibility(built.input);
      const classification = PRICE_STOCK_CLASSES.includes(classified.classification) ? classified.classification : "UNCERTAIN";
      counts[classification] += 1;
      localDeltaCounts[built.localDelta] = (localDeltaCounts[built.localDelta] || 0) + 1;
      remoteEvidenceCounts[built.remoteVerification] = (remoteEvidenceCounts[built.remoteVerification] || 0) + 1;
      const reasonKey = `${classification}:${classified.code || ""}`;
      reasons.set(reasonKey, (reasons.get(reasonKey) || 0) + 1);
      if (!examples.has(reasonKey)) {
        examples.set(reasonKey, Object.freeze({
          sku: classified.sku,
          productId: classified.productId,
          classification,
          code: classified.code || "",
          remoteVerification: built.remoteVerification,
          localDelta: built.localDelta,
          blockedBeforeLookup: built.blockedBeforeLookup,
        }));
      }
      scanned += 1;
    }
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    const nextRaw = products[products.length - 1]._id;
    const next = cursorText(nextRaw);
    if (!next || next === cursorText(afterId)) break;
    afterId = nextRaw;
    if (products.length < pageSize) break;
  }

  const reasonRows = [...reasons.entries()]
    .map(([key, count]) => {
      const splitAt = key.indexOf(":");
      return { classification: key.slice(0, splitAt), code: key.slice(splitAt + 1), count };
    })
    .sort((left, right) => left.classification.localeCompare(right.classification) || left.code.localeCompare(right.code));

  return Object.freeze({
    mode: "local_reconciliation",
    refused: false,
    code: "",
    remoteVerification: "not_requested",
    categoryTreeSource: categories ? "caller_supplied_local" : "not_loaded",
    liveGets: 0,
    writesEnabled: false,
    authorizesWrite: false,
    automaticRetry: false,
    persisted: false,
    latchFilesRead: false,
    sku8096LatchCount: SKU_8096_OPERATION_LATCHES.length,
    pageSize,
    pages,
    scanned,
    retainedRows: 0,
    maxPageLength,
    ownerIndexEntries: owners.size,
    counts: Object.freeze(counts),
    localDeltaCounts: Object.freeze(localDeltaCounts),
    remoteEvidenceCounts: Object.freeze(remoteEvidenceCounts),
    reasons: Object.freeze(reasonRows),
    examples: Object.freeze([...examples.values()].sort((left, right) => left.code.localeCompare(right.code) || left.sku.localeCompare(right.sku))),
    runtimeMs: Math.round(performance.now() - started),
    memory: Object.freeze({
      heapBefore,
      heapAfter: process.memoryUsage().heapUsed,
      peakHeap,
      maxPageLength,
    }),
  });
}

function productShape(overrides) {
  return {
    _id: overrides._id,
    itemCode: overrides.itemCode,
    price: overrides.price,
    isActive: overrides.isActive !== false,
    collectionName: { _id: overrides.collectionId || "collection-care" },
    collectionId: overrides.collectionId || "collection-care",
    brand: { name: "COSRX" },
    name: { en: "Acne Patch", ar: "لصقات" },
    description: { ar: "وصف عربي للمنتج" },
    variants: [
      {
        color: { en: "blue" },
        images: [{ url: "/uploads/products/patch.webp" }],
        sizes: [{ size: "one", stockQuantity: overrides.stock ?? 4 }],
      },
    ],
  };
}

/** Small in-memory catalog used by the local fixture runner. No remote reads. */
export function fixtureReconciliationSource() {
  const products = [
    productShape({ _id: "64b0000000000000000000a1", itemCode: "SAFE-1", price: 2000, stock: 4 }),
    productShape({ _id: "64b0000000000000000000a2", itemCode: "SAFE-2", price: 3200, stock: 4 }),
    productShape({ _id: "64b0000000000000000000a3", itemCode: "SAFE-3", price: 2000, stock: 4, collectionId: "collection-missing" }),
    productShape({ _id: "64b0000000000000000000a4", itemCode: "DUP-1", price: 2000, stock: 4 }),
    productShape({ _id: "64b0000000000000000000a5", itemCode: "DUP-1", price: 2000, stock: 4 }),
    productShape({ _id: "6ac61c73d59261fbdd385beb", itemCode: "11819", price: 2000, stock: 4 }),
    productShape({ _id: "6ab76c9bf5a4cb275fae3e9d", itemCode: "8096", price: 3000, stock: 13 }),
    productShape({ _id: "64b0000000000000000000a8", itemCode: "HB-632", price: 2000, stock: 4 }),
    productShape({ _id: "64b0000000000000000000a9", itemCode: "AUDIT-1", price: 2000, stock: 4 }),
  ];
  const sends = [
    {
      productId: "64b0000000000000000000a2",
      sku: "SAFE-2",
      skuKey: "safe-2",
      giniProductId: "7002",
      payloadHash: "hash-safe-2",
      createPayloadHash: "hash-safe-2",
    },
    {
      productId: "6ab76c9bf5a4cb275fae3e9d",
      sku: "8096",
      skuKey: "8096",
      giniProductId: "stored-8096",
      payloadHash: "hash-8096-create",
      createPayloadHash: "hash-8096-create",
    },
  ];
  const createResults = [
    { giniProductId: "7002", skuKey: "safe-2", payloadHash: "hash-safe-2", classification: "CREATED", giniPrice: 2500, quantity: 4, imageCount: 1 },
    { giniProductId: "stored-8096", skuKey: "8096", payloadHash: "hash-8096-create", classification: "CREATED", giniPrice: 3750, quantity: 13, imageCount: 1 },
  ];
  const attempts = [{ sku: "11819", skuKey: "11819", productId: "6ac61c73d59261fbdd385beb", status: "uncertain" }];
  const audits = [{ sku: "AUDIT-1", skuKey: "audit-1", requestSent: true, status: "uncertain", kind: "json_put" }];
  const taxonomy = [
    { brownCollectionId: "collection-care", values: { categoryId: "9", subcategoryId: "21" } },
  ];
  const categories = [{
    id: "9",
    name: "Care",
    isActive: true,
    subcategories: [{ id: "21", name: "Skin", isActive: true }],
  }];
  const pageOf = (rows, afterId, limit) => {
    const ordered = [...rows].sort((left, right) => String(left._id).localeCompare(String(right._id)));
    return ordered.filter((row) => String(row._id) > String(afterId || "")).slice(0, limit);
  };
  return {
    pageSize: 3,
    async loadShared() {
      return {
        commissionRules: [{ scope: "all", percentage: 25, isActive: true, targetId: "all" }],
        categories,
        blocks: null,
        protectedKeys: new Set(),
      };
    },
    async readIdPage({ afterId, limit }) {
      return pageOf(products.map((product) => ({ _id: product._id, itemCode: product.itemCode })), afterId, limit);
    },
    async readProductPage({ afterId, limit }) {
      return pageOf(products, afterId, limit);
    },
    async readPageEvidence() {
      return { sends, attempts, audits, createResults, taxonomy };
    },
  };
}

export async function fixtureReconciliationReport(options = {}) {
  return reconcilePriceStockCatalog(fixtureReconciliationSource(), { pageSize: 3, ...options });
}
