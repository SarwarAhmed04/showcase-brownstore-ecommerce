/**
 * Admin read loader for duplicate SKU review.
 * A disconnected process returns unavailable evidence and does not open a socket.
 * Finds do not create collections or indexes.
 */
import mongoose from "mongoose";
import { GiniConnection } from "../models/GiniConnection.js";
import { GiniSkuOwnership } from "../models/GiniSkuOwnership.js";
import { GiniSyncSendState } from "../models/GiniSyncSendState.js";
import { Product } from "../models/Product.js";
import { reviewDuplicateSkuGroups } from "../utils/giniSkuOwnershipReview.js";

const PRODUCT_FIELDS = "_id itemCode price name createdBy variants";

export async function loadSkuOwnershipCatalog({ merchantId = "" } = {}) {
  if (mongoose.connection.readyState !== 1) {
    return {
      merchantId: String(merchantId || "").trim(),
      products: null,
      ownerships: null,
      remoteLinks: null,
      connected: false,
    };
  }
  const merchant = String(merchantId || "").trim() || await readMerchantId();
  const products = [];
  const cursor = Product.find({ itemCode: { $type: "string", $ne: "" } }).select(PRODUCT_FIELDS).lean().cursor();
  for await (const doc of cursor) products.push(doc);
  const ownerships = await readIfPresent(GiniSkuOwnership.collection.collectionName, () => (
    GiniSkuOwnership.find({ merchantId: merchant }).select("merchantId skuKey relationship status ownerProductId ownerVendorId version candidateFingerprint candidates").lean()
  ));
  const remoteLinks = await readIfPresent(GiniSyncSendState.collection.collectionName, () => (
    GiniSyncSendState.find({}).select("productId giniProductId").lean()
  ));
  return { merchantId: merchant, products, ownerships, remoteLinks, connected: true };
}

export async function readSkuOwnershipReview(query = {}, deps = {}) {
  const load = deps.loadCatalog || loadSkuOwnershipCatalog;
  const loaded = await load({ merchantId: query.merchantId || "" });
  return reviewDuplicateSkuGroups({
    merchantId: loaded.merchantId,
    products: loaded.products,
    ownerships: loaded.ownerships,
    remoteLinks: loaded.remoteLinks,
    search: query.search || query.q || query.query || "",
    filter: query.filter || "",
    cursor: query.cursor || "",
    pageSize: query.pageSize,
  });
}

async function readMerchantId() {
  const row = await GiniConnection.findOne({}).select("singletonKey").lean();
  return String(row?.singletonKey || "");
}

async function readIfPresent(name, read) {
  const existing = await mongoose.connection.db.listCollections({ name }, { nameOnly: true }).toArray();
  if (!existing.length) return null;
  return read();
}
