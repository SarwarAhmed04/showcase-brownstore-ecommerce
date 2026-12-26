import { Product } from "../models/Product.js";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniAttributeSnapshot } from "../models/GiniAttributeSnapshot.js";
import { GiniColorMapping } from "../models/GiniColorMapping.js";
import { GiniSizeMapping } from "../models/GiniSizeMapping.js";
import { GiniVariantSku } from "../models/GiniVariantSku.js";
import { GiniCollectionMapping } from "../models/GiniCollectionMapping.js";
import { loadLiveVendorMappingContext } from "./giniVendorMapping.js";
import { GiniCatalogAuditProduct } from "../models/GiniCatalogAuditProduct.js";
import { GiniCatalogAuditJob } from "../models/GiniCatalogAuditJob.js";
import { GiniClientError, giniGetAttribute, giniListAttributes } from "./giniClient.js";
import { resolveGiniCredentials } from "./giniConnection.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { waitForGiniRetry } from "../utils/giniRetry.js";
import { collectProductSkuEntries, effectiveParentSku, productVariants } from "../utils/giniSkuGroups.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import {
  canonicalColorKey,
  colorKeyFromColor,
  colorSwatch,
  localizedLabels,
  planProductVariants,
  previewMultipartPayload,
  productHasGenuineSizeDimension,
  sizeKeyFromSize,
  validateGiniSku,
} from "../utils/giniVariantPlan.js";
import { loadGiniCommissionRules, previewGiniProductPrice, previewGiniVariantPrices } from "../utils/giniPricing.js";
import { invalidateGiniPreviewContext } from "./giniPreviewFreshness.js";

const MAX_RETRIES = 3;
const ATTRIBUTE_PAGE_SIZE = 15;
const CACHE_MS = process.env.NODE_TEST_CONTEXT ? 0 : 20000;
let refreshInFlight = null;
let colorCache = null;
let sizeCache = null;
let variantCache = null;

function invalidateCatalogCache() {
  colorCache = null;
  sizeCache = null;
  variantCache = null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function currentMerchant() {
  const stored = await GiniConnection.findOne({ singletonKey: "default" }).lean();
  const merchantId = String(stored?.merchantId || "").trim();
  if (!merchantId) {
    throw new GiniClientError("Test the Gini connection before mapping colors or variants.", {
      status: 409,
      code: "not_connected",
    });
  }
  return { merchantId, merchantName: String(stored?.merchantName || "") };
}

function parseAttributes(payload) {
  const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
  return rows
    .map((row) => ({
      id: String(row?.id ?? "").trim(),
      name: String(row?.name || "").trim(),
      type: String(row?.type || "").trim(),
      values: (Array.isArray(row?.values) ? row.values : []).map((value) => String(value || "").trim()).filter(Boolean),
    }))
    .filter((row) => row.id);
}

function findColorAttribute(attributes) {
  return (
    attributes.find((row) => row.type === "color") ||
    attributes.find((row) => /color|colour|لون|ڕەنگ/i.test(row.name)) ||
    null
  );
}

function findSizeAttribute(attributes) {
  return attributes.find((row) => /size|مقاس|قەبارە/i.test(row.name)) || null;
}

async function requestSignedGet(run) {
  const credentials = await resolveGiniCredentials();
  let attempt = 0;
  while (true) {
    try {
      return await run({ clientId: credentials.clientId, clientSecret: credentials.clientSecret });
    } catch (err) {
      attempt += 1;
      const retryable =
        err?.code === "rate_limited" ||
        err?.code === "timeout" ||
        err?.code === "network_error" ||
        err?.code === "server_error";
      if (!retryable || attempt > MAX_RETRIES) {
        const wrapped = new GiniClientError(
          sanitizeGiniText(err?.message || "Gini attribute request failed.", [
            credentials.clientId,
            credentials.clientSecret,
          ]),
          { status: err?.status || 502, code: err?.code || "request_failed", httpStatus: err?.httpStatus || 0 }
        );
        wrapped.retryAfter = err?.retryAfter;
        wrapped.retryAt = err?.retryAt;
        throw wrapped;
      }
      const waited = await waitForGiniRetry(err, attempt, sleep);
      if (!waited) {
        const wrapped = new GiniClientError(
          sanitizeGiniText(err?.message || "Gini attribute request failed.", [
            credentials.clientId,
            credentials.clientSecret,
          ]),
          { status: err?.status || 429, code: err?.code || "rate_limited", httpStatus: err?.httpStatus || 429 }
        );
        wrapped.retryAfter = err?.retryAfter;
        wrapped.retryAt = err?.retryAt;
        throw wrapped;
      }
    }
  }
}

async function requestAttributePage(page) {
  return requestSignedGet((credentials) => giniListAttributes(credentials, { page }));
}

async function requestAttributeDetail(attributeId) {
  return requestSignedGet((credentials) => giniGetAttribute(credentials, attributeId));
}

async function hydrateAttribute(attribute) {
  if (attribute.values.length) return attribute;
  const detail = await requestAttributeDetail(attribute.id);
  const parsed = parseAttributes(detail.json?.data ? [detail.json.data] : detail.json);
  return parsed[0] || attribute;
}

export async function refreshGiniAttributes() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = refreshGiniAttributesNow().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function refreshGiniAttributesNow() {
  const { merchantId } = await currentMerchant();
  const existing = await GiniAttributeSnapshot.findOne({ merchantId });
  try {
    const listed = [];
    for (let page = 1; page <= 40; page += 1) {
      const result = await requestAttributePage(page);
      const rows = parseAttributes(result.json);
      listed.push(...rows);
      if (rows.length < ATTRIBUTE_PAGE_SIZE) break;
    }
    const attributes = [];
    for (const row of listed) {
      const needsValues = !row.values.length && (row.type === "color" || /color|colour|size|لون|ڕەنگ|مقاس|قەبارە/i.test(row.name));
      attributes.push(needsValues ? await hydrateAttribute(row) : row);
    }
    const color = findColorAttribute(attributes);
    const size = findSizeAttribute(attributes);
    await GiniAttributeSnapshot.findOneAndUpdate(
      { merchantId },
      {
        $set: {
          merchantId,
          attributes,
          colorAttributeId: color?.id || "",
          sizeAttributeId: size?.id || "",
          colorConfigurationRequired: !color,
          sizeConfigurationRequired: !size,
          refreshedAt: new Date(),
          lastAttemptAt: new Date(),
          lastError: "",
        },
      },
      { upsert: true, new: true }
    );
    await revalidateColorMappings(merchantId);
    await revalidateSizeMappings(merchantId);
    invalidateCatalogCache();
    return getGiniAttributeSnapshot();
  } catch (err) {
    await GiniAttributeSnapshot.findOneAndUpdate(
      { merchantId },
      {
        $set: {
          merchantId,
          lastAttemptAt: new Date(),
          lastError: sanitizeGiniText(err?.message || "Gini attribute refresh failed."),
        },
        $setOnInsert: {
          attributes: existing?.attributes || [],
          colorAttributeId: existing?.colorAttributeId || "",
          sizeAttributeId: existing?.sizeAttributeId || "",
          colorConfigurationRequired: existing?.colorConfigurationRequired !== false,
          sizeConfigurationRequired: existing?.sizeConfigurationRequired !== false,
          refreshedAt: existing?.refreshedAt || null,
        },
      },
      { upsert: true }
    );
    throw err;
  }
}

export async function getGiniAttributeSnapshot() {
  const { merchantId } = await currentMerchant();
  const snapshot = await GiniAttributeSnapshot.findOne({ merchantId }).lean();
  const color = findColorAttribute(snapshot?.attributes || []);
  const size = findSizeAttribute(snapshot?.attributes || []);
  return {
    merchantId,
    refreshedAt: snapshot?.refreshedAt || null,
    lastError: snapshot?.lastError || "",
    attributes: snapshot?.attributes || [],
    colorAttribute: color,
    sizeAttribute: size,
    colorConfigurationRequired: !color,
    sizeConfigurationRequired: !size,
  };
}

export async function loadBrownstoreColors() {
  const merchantId = String((await GiniConnection.findOne({ singletonKey: "default" }).lean())?.merchantId || "");
  if (colorCache && colorCache.merchantId === merchantId && Date.now() - colorCache.at < CACHE_MS) return colorCache.rows;
  const products = await Product.find().select("variants overrides").lean();
  const colors = new Map();
  for (const product of products) {
    const seen = new Set();
    const variants = Array.isArray(product?.overrides?.variants) ? product.overrides.variants : product.variants || [];
    for (const variant of variants) {
      const key = colorKeyFromColor(variant?.color);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const labels = localizedLabels(variant.color);
      const current = colors.get(key) || {
        colorKey: key,
        sourceColorId: String(variant?.color?._id || variant?.color?.id || ""),
        labels,
        swatch: colorSwatch(labels),
        productCount: 0,
      };
      current.productCount += 1;
      colors.set(key, current);
    }
  }
  const rows = [...colors.values()].sort((left, right) =>
    (left.labels.en || left.labels.ku || left.colorKey).localeCompare(right.labels.en || right.labels.ku || right.colorKey)
  );
  colorCache = { at: Date.now(), merchantId, rows };
  return rows;
}

function sizeLabelsFromValue(size) {
  if (size && typeof size === "object" && (size.en || size.ku || size.ar || size.name)) {
    return localizedLabels(size.name || size);
  }
  const text = String(size?.size || size || "").trim();
  return { ku: text, en: text, ar: text };
}

export async function loadBrownstoreSizes() {
  const merchantId = String((await GiniConnection.findOne({ singletonKey: "default" }).lean())?.merchantId || "");
  if (sizeCache && sizeCache.merchantId === merchantId && Date.now() - sizeCache.at < CACHE_MS) return sizeCache.rows;
  const products = await Product.find().select("variants overrides").lean();
  const sizes = new Map();
  for (const product of products) {
    if (!productHasGenuineSizeDimension(product)) continue;
    const seen = new Set();
    const variants = Array.isArray(product?.overrides?.variants) ? product.overrides.variants : product.variants || [];
    for (const variant of variants) {
      for (const size of variant?.sizes || []) {
        const key = sizeKeyFromSize(size?.size);
        if (!key) continue;
        const labels = sizeLabelsFromValue(size);
        const current = sizes.get(key) || {
          sizeKey: key,
          sourceSize: String(size.size || "").trim(),
          labels,
          sourceSizeIds: [],
          sourceVariantIds: [],
          productCount: 0,
        };
        if (!seen.has(key)) {
          seen.add(key);
          current.productCount += 1;
        }
        const sizeId = String(size?._id || size?.id || "").trim();
        const variantId = String(variant?._id || variant?.id || "").trim();
        if (sizeId && !current.sourceSizeIds.includes(sizeId)) current.sourceSizeIds.push(sizeId);
        if (variantId && !current.sourceVariantIds.includes(variantId)) current.sourceVariantIds.push(variantId);
        sizes.set(key, current);
      }
    }
  }
  const rows = [...sizes.values()].sort((left, right) => left.sourceSize.localeCompare(right.sourceSize));
  sizeCache = { at: Date.now(), merchantId, rows };
  return rows;
}

function mappingPublic(mapping) {
  if (!mapping) return null;
  return {
    id: String(mapping._id),
    status: mapping.status,
    giniAttributeId: mapping.giniAttributeId || "",
    giniColorValue: mapping.giniColorValue || "",
    giniSizeValue: mapping.giniSizeValue || "",
    staleReasons: mapping.staleReasons || [],
    revision: mapping.revision || 1,
  };
}

async function persistStale(model, mapping, reasons) {
  if (!mapping || mapping.status === "cleared" || !reasons.length) return mapping;
  mapping.status = "stale";
  mapping.staleReasons = reasons;
  await mapping.save();
  return mapping;
}

async function revalidateColorMappings(merchantId) {
  const snapshot = await GiniAttributeSnapshot.findOne({ merchantId }).lean();
  const color = findColorAttribute(snapshot?.attributes || []);
  const values = new Set(color?.values || []);
  const mappings = await GiniColorMapping.find({ merchantId, platform: "gini" });
  for (const mapping of mappings) {
    if (mapping.status === "cleared") continue;
    const reasons = [];
    if (!color) reasons.push("color_attribute_missing");
    else if (!values.has(mapping.giniColorValue)) reasons.push("gini_color_unavailable");
    await persistStale(GiniColorMapping, mapping, reasons);
  }
}

async function revalidateSizeMappings(merchantId) {
  const snapshot = await GiniAttributeSnapshot.findOne({ merchantId }).lean();
  const size = findSizeAttribute(snapshot?.attributes || []);
  const values = new Set(size?.values || []);
  const mappings = await GiniSizeMapping.find({ merchantId, platform: "gini" });
  for (const mapping of mappings) {
    if (mapping.status === "cleared") continue;
    const reasons = [];
    if (!size) reasons.push("size_attribute_missing");
    else if (!values.has(mapping.giniSizeValue)) reasons.push("gini_size_unavailable");
    await persistStale(GiniSizeMapping, mapping, reasons);
  }
}

function mappingStatus(mapping) {
  if (!mapping || mapping.status === "cleared") return "unmapped";
  if (mapping.status === "stale") return "stale";
  return "mapped";
}

export async function getGiniColorMappingSummary() {
  const { merchantId } = await currentMerchant();
  await revalidateColorMappings(merchantId);
  const [colors, mappings, attributes] = await Promise.all([
    loadBrownstoreColors(),
    GiniColorMapping.find({ merchantId, platform: "gini" }).lean(),
    getGiniAttributeSnapshot(),
  ]);
  const byKey = new Map(mappings.map((row) => [row.colorKey, row]));
  let mapped = 0;
  let unmapped = 0;
  let stale = 0;
  for (const color of colors) {
    const status = mappingStatus(byKey.get(color.colorKey));
    if (status === "mapped") mapped += 1;
    else if (status === "stale") stale += 1;
    else unmapped += 1;
  }
  return {
    totalColors: colors.length,
    mappedColors: mapped,
    unmappedColors: unmapped,
    staleColors: stale,
    attributes,
  };
}

export async function listGiniColorMappings(query = {}) {
  const { merchantId } = await currentMerchant();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(24, Math.max(1, Number(query.limit) || 12));
  const q = String(query.q || "").trim().toLowerCase();
  const status = String(query.status || "").trim();
  await revalidateColorMappings(merchantId);
  const [colors, mappings, attributes] = await Promise.all([
    loadBrownstoreColors(),
    GiniColorMapping.find({ merchantId, platform: "gini" }).lean(),
    getGiniAttributeSnapshot(),
  ]);
  const byKey = new Map(mappings.map((row) => [row.colorKey, row]));
  const filtered = colors.filter((color) => {
    const mapping = byKey.get(color.colorKey);
    if (status && mappingStatus(mapping) !== status) return false;
    if (!q) return true;
    return `${color.colorKey} ${color.labels.en} ${color.labels.ku} ${color.labels.ar}`.toLowerCase().includes(q);
  });
  const slice = filtered.slice((page - 1) * limit, page * limit);
  return {
    colors: slice.map((color) => {
      const mapping = byKey.get(color.colorKey) || null;
      return { ...color, mappingStatus: mappingStatus(mapping), mapping: mappingPublic(mapping) };
    }),
    pagination: { page, limit, total: filtered.length, pages: Math.ceil(filtered.length / limit) || 0 },
    summary: await getGiniColorMappingSummary(),
    attributes,
  };
}

async function saveMappedValue({
  Model,
  keyField,
  key,
  valueField,
  value,
  attributeId,
  extra,
  revision,
}) {
  const { merchantId } = await currentMerchant();
  const existing = await Model.findOne({ merchantId, platform: "gini", [keyField]: key });
  if (existing && revision != null && Number(revision) !== Number(existing.revision)) {
    throw new GiniClientError("This mapping was updated by another request. Reload and try again.", {
      status: 409,
      code: "mapping_conflict",
    });
  }
  const payload = {
    merchantId,
    platform: "gini",
    [keyField]: key,
    giniAttributeId: attributeId,
    [valueField]: value,
    status: "active",
    staleReasons: [],
    ...extra,
  };
  if (existing) {
    const saved = await Model.findOneAndUpdate(
      { _id: existing._id, revision: existing.revision },
      { $set: payload, $inc: { revision: 1 } },
      { new: true }
    );
    if (!saved) {
      throw new GiniClientError("This mapping was updated by another request. Reload and try again.", {
        status: 409,
        code: "mapping_conflict",
      });
    }
    invalidateCatalogCache();
    await invalidateGiniPreviewContext("variant_mapping_changed");
    return mappingPublic(saved);
  }
  try {
    invalidateCatalogCache();
    const created = mappingPublic(await Model.create({ ...payload, revision: 1 }));
    await invalidateGiniPreviewContext("variant_mapping_changed");
    return created;
  } catch (err) {
    if (err?.code !== 11000) throw err;
    const raced = await Model.findOne({ merchantId, platform: "gini", [keyField]: key });
    const saved = await Model.findOneAndUpdate(
      { _id: raced._id, revision: raced.revision },
      { $set: payload, $inc: { revision: 1 } },
      { new: true }
    );
    if (!saved) {
      throw new GiniClientError("This mapping was updated by another request. Reload and try again.", {
        status: 409,
        code: "mapping_conflict",
      });
    }
    invalidateCatalogCache();
    await invalidateGiniPreviewContext("variant_mapping_changed");
    return mappingPublic(saved);
  }
}

export async function saveGiniColorMapping({ colorKey, giniColorValue, revision } = {}) {
  const key = String(colorKey || "").trim();
  const value = String(giniColorValue || "").trim();
  if (!key || !value) {
    throw new GiniClientError("Select a BrownStore color and a Gini color.", { status: 400, code: "invalid_mapping" });
  }
  const colors = await loadBrownstoreColors();
  const source = colors.find((row) => row.colorKey === key);
  if (!source) throw new GiniClientError("BrownStore color was not found.", { status: 404, code: "color_not_found" });
  const attributes = await getGiniAttributeSnapshot();
  if (!attributes.colorAttribute) {
    throw new GiniClientError("The Gini merchant has no Color attribute. Configuration is required.", {
      status: 409,
      code: "color_attribute_required",
    });
  }
  if (!attributes.colorAttribute.values.includes(value)) {
    throw new GiniClientError("Selected Gini color is not in the current merchant attribute catalog.", {
      status: 400,
      code: "invalid_gini_color",
    });
  }
  return saveMappedValue({
    Model: GiniColorMapping,
    keyField: "colorKey",
    key,
    valueField: "giniColorValue",
    value,
    attributeId: attributes.colorAttribute.id,
    extra: { sourceColorId: source.sourceColorId, labels: source.labels },
    revision,
  });
}

export async function clearGiniColorMapping(colorKey) {
  const { merchantId } = await currentMerchant();
  const existing = await GiniColorMapping.findOne({ merchantId, platform: "gini", colorKey: String(colorKey || "") });
  if (!existing) throw new GiniClientError("Color mapping was not found.", { status: 404, code: "mapping_not_found" });
  existing.status = "cleared";
  existing.staleReasons = [];
  existing.revision = Number(existing.revision || 1) + 1;
  await existing.save();
  invalidateCatalogCache();
  await invalidateGiniPreviewContext("color_mapping_changed");
  return mappingPublic(existing);
}

export async function getGiniSizeMappingSummary() {
  const { merchantId } = await currentMerchant();
  await revalidateSizeMappings(merchantId);
  const [sizes, mappings, attributes] = await Promise.all([
    loadBrownstoreSizes(),
    GiniSizeMapping.find({ merchantId, platform: "gini" }).lean(),
    getGiniAttributeSnapshot(),
  ]);
  const byKey = new Map(mappings.map((row) => [row.sizeKey, row]));
  let mapped = 0;
  let unmapped = 0;
  let stale = 0;
  for (const size of sizes) {
    const status = mappingStatus(byKey.get(size.sizeKey));
    if (status === "mapped") mapped += 1;
    else if (status === "stale") stale += 1;
    else unmapped += 1;
  }
  return {
    totalSizes: sizes.length,
    mappedSizes: mapped,
    unmappedSizes: unmapped,
    staleSizes: stale,
    attributes,
  };
}

export async function listGiniSizeMappings(query = {}) {
  const { merchantId } = await currentMerchant();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(48, Math.max(1, Number(query.limit) || 12));
  const q = String(query.q || "").trim().toLowerCase();
  const status = String(query.status || "").trim();
  await revalidateSizeMappings(merchantId);
  const [sizes, mappings, attributes] = await Promise.all([
    loadBrownstoreSizes(),
    GiniSizeMapping.find({ merchantId, platform: "gini" }).lean(),
    getGiniAttributeSnapshot(),
  ]);
  const byKey = new Map(mappings.map((row) => [row.sizeKey, row]));
  const filtered = sizes.filter((size) => {
    const mapping = byKey.get(size.sizeKey);
    if (status && mappingStatus(mapping) !== status) return false;
    if (!q) return true;
    return `${size.sizeKey} ${size.sourceSize} ${size.labels?.en || ""} ${size.labels?.ku || ""} ${size.labels?.ar || ""} ${(size.sourceSizeIds || []).join(" ")}`
      .toLowerCase()
      .includes(q);
  });
  const slice = query.page || query.limit || query.q || query.status ? filtered.slice((page - 1) * limit, page * limit) : filtered;
  return {
    sizes: slice.map((size) => {
      const mapping = byKey.get(size.sizeKey) || null;
      return { ...size, mappingStatus: mappingStatus(mapping), mapping: mappingPublic(mapping) };
    }),
    pagination: { page, limit, total: filtered.length, pages: Math.ceil(filtered.length / limit) || 0 },
    summary: await getGiniSizeMappingSummary(),
    attributes,
  };
}

export async function saveGiniSizeMapping({ sizeKey, giniSizeValue, revision } = {}) {
  const key = String(sizeKey || "").trim();
  const value = String(giniSizeValue || "").trim();
  if (!key || !value) {
    throw new GiniClientError("Select a BrownStore size and a Gini size.", { status: 400, code: "invalid_mapping" });
  }
  const sizes = await loadBrownstoreSizes();
  const source = sizes.find((row) => row.sizeKey === key);
  if (!source) {
    throw new GiniClientError("BrownStore size was not found.", { status: 404, code: "size_not_found" });
  }
  const attributes = await getGiniAttributeSnapshot();
  if (!attributes.sizeAttribute) {
    throw new GiniClientError("The Gini merchant has no Size attribute. Configuration is required.", {
      status: 409,
      code: "size_attribute_required",
    });
  }
  if (!attributes.sizeAttribute.values.includes(value)) {
    throw new GiniClientError("Selected Gini size is not in the current merchant attribute catalog.", {
      status: 400,
      code: "invalid_gini_size",
    });
  }
  return saveMappedValue({
    Model: GiniSizeMapping,
    keyField: "sizeKey",
    key,
    valueField: "giniSizeValue",
    value,
    attributeId: attributes.sizeAttribute.id,
    extra: { sourceSize: source.sourceSize || key, labels: source.labels, sourceSizeIds: source.sourceSizeIds || [] },
    revision,
  });
}

export async function clearGiniSizeMapping(sizeKey) {
  const { merchantId } = await currentMerchant();
  const existing = await GiniSizeMapping.findOne({ merchantId, platform: "gini", sizeKey: String(sizeKey || "") });
  if (!existing) throw new GiniClientError("Size mapping was not found.", { status: 404, code: "mapping_not_found" });
  existing.status = "cleared";
  existing.revision = Number(existing.revision || 1) + 1;
  await existing.save();
  invalidateCatalogCache();
  await invalidateGiniPreviewContext("size_mapping_changed");
  return mappingPublic(existing);
}

async function latestAuditIdForEligibility(merchantId) {
  const current = await GiniCatalogAuditJob.findOne({ merchantId }).sort({ createdAt: -1 }).lean();
  if (current?._id && (current.catalogReady || current.uniqueCount > 0 || current.page > 0)) {
    return String(current._id);
  }
  return "";
}

export async function loadEligibilityContext(merchantId) {
  const [live, collectionMappings, colorMappings, sizeMappings, skuRows, auditProducts] =
    await Promise.all([
      loadLiveVendorMappingContext(merchantId),
      GiniCollectionMapping.find({ merchantId, platform: "gini" }).lean(),
      GiniColorMapping.find({ merchantId, platform: "gini" }).lean(),
      GiniSizeMapping.find({ merchantId, platform: "gini" }).lean(),
      GiniVariantSku.find({ merchantId, platform: "gini" }).lean(),
      latestAuditIdForEligibility(merchantId).then((auditId) =>
        auditId
          ? GiniCatalogAuditProduct.find({ merchantId, auditId })
              .select("sku skuNormalized variantStatus variantSkus brownstoreProductId")
              .lean()
          : []
      ),
    ]);
  const auditSkus = new Map();
  for (const row of auditProducts) {
    const owner = String(row.brownstoreProductId || "");
    for (const value of [row.skuNormalized, row.sku, ...(row.variantSkus || [])]) {
      const key = normalizeGiniSku(value);
      if (!key) continue;
      const owners = auditSkus.get(key) || [];
      owners.push({ owner, variantStatus: String(row.variantStatus || "pending") });
      auditSkus.set(key, owners);
    }
  }
  return {
    groupsByKey: live.groupsByKey,
    vendorByKey: live.vendorByKey,
    identityBySku: live.identityBySku,
    productsById: live.productsById,
    collectionById: new Map(collectionMappings.map((row) => [row.brownCollectionId, row])),
    colorByKey: (() => {
      const colorByKey = new Map();
      for (const row of colorMappings) {
        colorByKey.set(row.colorKey, row);
        const canon = canonicalColorKey(row.colorKey);
        if (canon && !colorByKey.has(canon)) colorByKey.set(canon, row);
      }
      return colorByKey;
    })(),
    sizeByKey: new Map(sizeMappings.map((row) => [row.sizeKey, row])),
    skuByIdentity: new Map(skuRows.map((row) => [`${row.productId}:${row.variantId}:${row.sizeId}`, row])),
    assignments: new Map(skuRows.map((row) => [`${row.productId}:${row.variantId}`, row])),
    auditByProduct: new Map(
      auditProducts.filter((row) => row.brownstoreProductId).map((row) => [String(row.brownstoreProductId), row])
    ),
    auditSkus,
  };
}

export function vendorEligibility(product, context) {
  const keys = [...new Set(collectProductSkuEntries(product).map((entry) => entry.key))];
  const productId = String(product._id);
  for (const key of keys) {
    const identity = context.identityBySku?.get(key);
    if (identity && String(identity.brownstoreProductId) !== productId) {
      return { eligible: false, reason: "local_identity_sku" };
    }
  }
  for (const key of keys) {
    const group = context.groupsByKey.get(key);
    if (!group) continue;
    const mapping = context.vendorByKey.get(key);
    if (!mapping || mapping.status !== "active") {
      return { eligible: false, reason: mapping?.status === "stale" ? "stale_mapping" : "unresolved_duplicate" };
    }
    if (mapping.selectedProductId !== productId) {
      return { eligible: false, reason: "blocked_for_gini" };
    }
  }
  return { eligible: true, reason: "unique_or_selected" };
}

export function collectionEligibility(product, context) {
  const collectionId = String(product?.collectionName?._id || "").trim();
  if (!collectionId) return { eligible: false, reason: "missing_collection" };
  const mapping = context.collectionById.get(collectionId);
  if (!mapping || mapping.status === "cleared") return { eligible: false, reason: "unmapped_collection" };
  if (mapping.status !== "active") return { eligible: false, reason: "stale_collection_mapping" };
  return { eligible: true, reason: "mapped_collection" };
}

export function skuConflicts(plan, context, parentSkus, candidateOwners) {
  const conflicts = [];
  const seen = new Set();
  for (const row of plan.rows) {
    const sku = normalizeGiniSku(row.approvedSku || row.candidateSku);
    if (!sku) {
      conflicts.push("missing_sku");
      continue;
    }
    if (seen.has(sku)) conflicts.push("sku_conflict");
    seen.add(sku);
    const owners = parentSkus.get(sku) || [];
    if (owners.some((id) => id !== plan.productId)) conflicts.push("sku_conflict");
    const localOwners = candidateOwners.get(sku) || [];
    if (localOwners.some((id) => id !== `${plan.productId}:${row.variantId}:${row.sizeId}`)) {
      conflicts.push("sku_conflict");
    }
    if (plan.genuineVariants && sku === normalizeGiniSku(plan.parentSku) && plan.rows.length > 1) {
      conflicts.push("sku_conflict");
    }
    const remoteOwners = context.auditSkus.get(sku) || [];
    if (
      remoteOwners.some(
        (row) => row.variantStatus === "checked" && row.owner && row.owner !== plan.productId
      )
    ) {
      conflicts.push("sku_conflict");
    }
  }
  return [...new Set(conflicts)];
}

async function ensurePlannedSkus(merchantId, plan) {
  for (const row of plan.rows) {
    const identity = {
      merchantId,
      platform: "gini",
      productId: plan.productId,
      variantId: row.variantId,
      sizeId: row.sizeId,
    };
    const existing = await GiniVariantSku.findOne(identity);
    if (existing) continue;
    try {
      await GiniVariantSku.create({
        ...identity,
        candidateSku: row.candidateSku,
        status: "planned",
        revision: 1,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
  }
}

export function readinessFor(plan, context, vendor, collection, conflicts) {
  const filters = [];
  if (!vendor.eligible || !collection.eligible) filters.push("other_invalid");
  const needsColor =
    plan.genuineVariants &&
    plan.rows.some((row) => {
      const mapping = context.colorByKey.get(row.colorKey);
      return !row.colorKey || !mapping || mapping.status !== "active";
    });
  const needsSize =
    plan.genuineSize &&
    plan.rows.some((row) => {
      if (!row.sizeKey) return true;
      const mapping = context.sizeByKey.get(row.sizeKey);
      return !mapping || mapping.status !== "active";
    });
  if (needsColor) filters.push("needs_color");
  if (needsSize) filters.push("needs_size");
  if (plan.issues.includes("missing_image") || plan.issues.includes("invalid_image_format") || plan.issues.includes("image_too_large")) {
    filters.push("missing_image");
  }
  if (plan.issues.includes("missing_sku") || plan.rows.some((row) => !validateGiniSku(row.approvedSku || row.candidateSku).ok)) {
    filters.push("missing_sku");
  }
  if (plan.issues.includes("missing_stock") || plan.rows.some((row) => row.stock == null)) filters.push("missing_stock");
  if (conflicts.length) filters.push("sku_conflict");
  if (
    plan.issues.includes("missing_color") ||
    plan.issues.includes("missing_variants") ||
    plan.issues.includes("missing_source_id") ||
    plan.shape === "ambiguous"
  ) {
    filters.push("other_invalid");
  }
  if (!filters.length) filters.push("ready");
  return filters;
}

async function buildVariantRows(merchantId) {
  if (variantCache && variantCache.merchantId === merchantId && Date.now() - variantCache.at < CACHE_MS) {
    return variantCache.rows;
  }
  const products = await Product.find()
    .select("_id ibsherId itemCode sku name price discountPrice variants overrides createdBy collectionName isActive")
    .lean();
  const context = await loadEligibilityContext(merchantId);
  const parentSkus = new Map();
  const plans = [];
  for (const product of products) {
    const sku = normalizeGiniSku(effectiveParentSku(product));
    if (sku) {
      const owners = parentSkus.get(sku) || [];
      owners.push(String(product._id));
      parentSkus.set(sku, owners);
    }
    plans.push({
      product,
      plan: planProductVariants(product, { skus: context.skuByIdentity, assignments: context.assignments }),
    });
  }
  const candidateOwners = new Map();
  for (const { plan } of plans) {
    for (const row of plan.rows) {
      const sku = normalizeGiniSku(row.approvedSku || row.candidateSku);
      if (!sku) continue;
      const identity = `${plan.productId}:${row.variantId}:${row.sizeId}`;
      const owners = candidateOwners.get(sku) || [];
      owners.push(identity);
      candidateOwners.set(sku, owners);
    }
  }
  const rows = [];
  for (const { product, plan } of plans) {
    const vendor = vendorEligibility(product, context);
    const collection = collectionEligibility(product, context);
    const conflicts = skuConflicts(plan, context, parentSkus, candidateOwners);
    const filters = readinessFor(plan, context, vendor, collection, conflicts);
    const audit = context.auditByProduct.get(String(product._id));
    rows.push({
      ...plan,
      vendorEligibility: vendor,
      collectionEligibility: collection,
      filters,
      validationStatus: filters.includes("ready") ? "ready" : filters[0],
      remoteVariantStatus: audit?.variantStatus === "checked" ? "checked" : "unverified",
      searchText: `${plan.parentSku} ${plan.name} ${plan.vendor.vendorName} ${plan.ibsherId}`.toLowerCase(),
    });
  }
  variantCache = { at: Date.now(), merchantId, rows };
  return rows;
}

export async function getGiniVariantSummary() {
  const { merchantId } = await currentMerchant();
  const rows = await buildVariantRows(merchantId);
  return summarizeVariantRows(rows);
}

export async function listGiniVariantProducts(query = {}) {
  const { merchantId } = await currentMerchant();
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(24, Math.max(1, Number(query.limit) || 12));
  const q = String(query.q || "").trim().toLowerCase();
  const status = String(query.status || "").trim();
  const genuineOnly = String(query.genuineOnly || "") === "1";
  const rows = await buildVariantRows(merchantId);
  const filtered = rows.filter((row) => {
    if (genuineOnly && !row.genuineVariants) return false;
    if (status && !row.filters.includes(status)) return false;
    if (q && !row.searchText.includes(q)) return false;
    return true;
  });
  const slice = filtered.slice((page - 1) * limit, page * limit);
  const pageIds = slice.map((row) => row.productId);
  const [pageProducts, rules] = await Promise.all([
    pageIds.length ? Product.find({ _id: { $in: pageIds } }).lean() : [],
    loadGiniCommissionRules(),
  ]);
  const productById = new Map(pageProducts.map((product) => [String(product._id), product]));
  return {
    products: slice.map((row) => {
      const product = productById.get(row.productId);
      const pricing = product ? previewGiniProductPrice(product, rules) : null;
      return {
      productId: row.productId,
      ibsherId: row.ibsherId,
      name: row.name,
      parentSku: row.parentSku,
      vendorName: row.vendor.vendorName,
      image: row.image,
      variantCount: row.variantCount,
      childCount: row.childCount,
      shape: row.shape,
      genuineVariants: row.genuineVariants,
      colors: [...new Set(row.rows.map((item) => item.colorLabels.en || item.colorLabels.ku || item.colorKey))],
      sizes: [...new Set(row.rows.map((item) => item.sizeLabel).filter(Boolean))],
      images: row.rows.map((item) => item.image).filter(Boolean).slice(0, 4),
      skus: row.rows.map((item) => item.approvedSku || item.candidateSku),
      price: row.price,
      stock: row.rows.reduce((sum, item) => sum + (Number(item.stock) || 0), 0),
      validationStatus: row.validationStatus,
      filters: row.filters,
      remoteVariantStatus: row.remoteVariantStatus,
      vendorBlocked: row.vendorEligibility.eligible !== true,
      collectionBlocked: row.collectionEligibility.eligible !== true,
      pricing,
      };
    }),
    pagination: { page, limit, total: filtered.length, pages: Math.ceil(filtered.length / limit) || 0 },
    summary: summarizeVariantRows(rows),
  };
}

function summarizeVariantRows(rows) {
  const count = (filter) => rows.filter((row) => row.filters.includes(filter)).length;
  return {
    totalProducts: rows.length,
    genuineVariantProducts: rows.filter((row) => row.genuineVariants).length,
    colorOnlyProducts: rows.filter((row) => row.shape === "color_only").length,
    colorSizeProducts: rows.filter((row) => row.shape === "color_size").length,
    sizeOnlyProducts: rows.filter((row) => row.shape === "size_only").length,
    ambiguousProducts: rows.filter((row) => row.shape === "ambiguous").length,
    ready: count("ready"),
    needsColor: count("needs_color"),
    needsSize: count("needs_size"),
    missingImage: count("missing_image"),
    missingSku: count("missing_sku"),
    missingStock: count("missing_stock"),
    skuConflict: count("sku_conflict"),
    otherInvalid: count("other_invalid"),
  };
}

export async function getGiniVariantPreview(productId) {
  const { merchantId } = await currentMerchant();
  const product = await Product.findById(productId).lean();
  if (!product) throw new GiniClientError("Product was not found.", { status: 404, code: "product_not_found" });
  const context = await loadEligibilityContext(merchantId);
  const plan = planProductVariants(product, { skus: context.skuByIdentity, assignments: context.assignments });
  await ensurePlannedSkus(merchantId, plan);
  const attributes = await getGiniAttributeSnapshot();
  const colors = new Map(
    [...context.colorByKey.entries()]
      .filter(([, mapping]) => mapping.status === "active")
      .map(([key, mapping]) => [key, mapping.giniColorValue])
  );
  const sizes = new Map(
    [...context.sizeByKey.entries()]
      .filter(([, mapping]) => mapping.status === "active")
      .map(([key, mapping]) => [key, mapping.giniSizeValue])
  );
  const rules = await loadGiniCommissionRules();
  const pricing = previewGiniProductPrice(product, rules);
  const variantPricing = previewGiniVariantPrices(product, plan, rules);
  const payloadPreview = previewMultipartPayload(plan, {
    colorAttributeId: attributes.colorAttribute?.id || "",
    sizeAttributeId: attributes.sizeAttribute?.id || "",
    colors,
    sizes,
  });
  payloadPreview.variants = payloadPreview.variants.map((item, index) => {
    const priced = variantPricing.rows[index];
    return {
      ...item,
      price: priced?.priceReview ? null : priced?.finalPrice ?? null,
      sourcePrice: priced?.sourcePrice ?? null,
      priceReview: Boolean(priced?.priceReview),
    };
  });
  return {
    plan,
    vendorEligibility: vendorEligibility(product, context),
    collectionEligibility: collectionEligibility(product, context),
    remoteVariantStatus: context.auditByProduct.get(String(product._id))?.variantStatus === "checked" ? "checked" : "unverified",
    pricing,
    variantPricing,
    payloadPreview,
  };
}

async function assertApprovedSkuAvailable(merchantId, identity, sku) {
  const normalized = normalizeGiniSku(sku);
  const approved = await GiniVariantSku.find({
    merchantId,
    platform: "gini",
    approvedSku: { $gt: "" },
  }).lean();
  for (const row of approved) {
    const sameIdentity =
      row.productId === identity.productId && row.variantId === identity.variantId && row.sizeId === identity.sizeId;
    if (!sameIdentity && normalizeGiniSku(row.approvedSku) === normalized) {
      throw new GiniClientError("This SKU is already approved for another variant.", {
        status: 409,
        code: "sku_conflict",
      });
    }
  }
  const products = await Product.find().select("_id ibsherId itemCode sku overrides").lean();
  for (const product of products) {
    if (String(product._id) === identity.productId) continue;
    if (normalizeGiniSku(effectiveParentSku(product)) === normalized) {
      throw new GiniClientError("This SKU conflicts with another product parent SKU.", {
        status: 409,
        code: "sku_conflict",
      });
    }
  }
}

export async function approveGiniVariantSku({ productId, variantId, sizeId, sku, revision } = {}) {
  const { merchantId } = await currentMerchant();
  const check = validateGiniSku(sku);
  if (!check.ok) throw new GiniClientError("Variant SKU is missing or invalid.", { status: 400, code: check.reason });
  const identity = {
    merchantId,
    platform: "gini",
    productId: String(productId || ""),
    variantId: String(variantId || ""),
    sizeId: String(sizeId || ""),
  };
  const existing = await GiniVariantSku.findOne(identity);
  if (existing && revision != null && Number(revision) !== Number(existing.revision)) {
    throw new GiniClientError("This SKU assignment was updated by another request. Reload and try again.", {
      status: 409,
      code: "mapping_conflict",
    });
  }
  await assertApprovedSkuAvailable(merchantId, identity, check.sku);
  let saved;
  try {
    saved = await GiniVariantSku.findOneAndUpdate(
      identity,
      { $set: { approvedSku: check.sku, candidateSku: existing?.candidateSku || check.sku, status: "approved" }, $inc: { revision: 1 } },
      { upsert: true, new: true }
    );
  } catch (err) {
    if (err?.code === 11000) {
      throw new GiniClientError("This SKU is already approved for another variant.", {
        status: 409,
        code: "sku_conflict",
      });
    }
    throw err;
  }
  invalidateCatalogCache();
  return {
    productId: saved.productId,
    variantId: saved.variantId,
    sizeId: saved.sizeId,
    approvedSku: saved.approvedSku,
    revision: saved.revision,
  };
}

export async function assignGiniVariantLocal({ productId, variantId, colorKey, imageUrl } = {}) {
  const { merchantId } = await currentMerchant();
  const product = await Product.findById(productId)
    .select("_id ibsherId itemCode sku variants overrides")
    .lean();
  if (!product) throw new GiniClientError("Product was not found.", { status: 404, code: "product_not_found" });
  const variant = productVariants(product).find((row) => String(row._id || row.id) === String(variantId || ""));
  if (!variant) throw new GiniClientError("Source variant was not found.", { status: 404, code: "variant_not_found" });
  const images = (variant.images || []).map((image) => String(image?.url || "")).filter(Boolean);
  if (imageUrl && !images.includes(String(imageUrl))) {
    throw new GiniClientError("Assigned image must belong to the selected source variant.", {
      status: 400,
      code: "invalid_image_assignment",
    });
  }
  let rows = await GiniVariantSku.find({ merchantId, productId: String(productId), variantId: String(variantId) });
  if (!rows.length) {
    await ensurePlannedSkus(merchantId, planProductVariants(product));
    rows = await GiniVariantSku.find({ merchantId, productId: String(productId), variantId: String(variantId) });
  }
  for (const row of rows) {
    if (colorKey) row.assignedColorKey = String(colorKey);
    if (imageUrl) row.assignedImageUrl = String(imageUrl);
    await row.save();
  }
  invalidateCatalogCache();
  return { productId: String(productId), variantId: String(variantId), updated: rows.length };
}
