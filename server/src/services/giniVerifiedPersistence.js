import { Product } from "../models/Product.js";
import { GiniProductIdentity } from "../models/GiniProductIdentity.js";
import { sanitizeGiniText } from "../utils/giniRedact.js";
import { normalizeGiniSku } from "../utils/giniSkuMatch.js";
import {
  PRODUCT_SELECT,
  evaluateLocalReadiness,
  loadPreviewContext,
} from "./giniFullSyncReadiness.js";
import { recordVerifiedGiniSnapshot } from "./giniSyncSnapshot.js";

export async function persistIdentityIfSafe(merchantId, productId, remoteId, sku, attemptId) {
  if (!merchantId || !remoteId || !productId) {
    return { ok: false, reason: "missing_identity_fields" };
  }
  const productKey = String(productId);
  const remoteKey = String(remoteId);
  const skuValue = String(sku || "");
  const byProduct = await GiniProductIdentity.findOne({ merchantId, brownstoreProductId: productKey }).lean();
  const byRemote = await GiniProductIdentity.findOne({ merchantId, giniProductId: remoteKey }).lean();
  if (byProduct && String(byProduct.giniProductId) !== remoteKey) {
    return { ok: false, reason: "identity_owned_by_product" };
  }
  if (byRemote && String(byRemote.brownstoreProductId) !== productKey) {
    return { ok: false, reason: "identity_owned_by_remote" };
  }
  const skuKey = normalizeGiniSku(skuValue);
  if (skuKey) {
    const identities = await GiniProductIdentity.find({ merchantId }).select("brownstoreProductId giniProductId sku").lean();
    const conflict = identities.find(
      (row) =>
        normalizeGiniSku(row.sku) === skuKey &&
        (String(row.brownstoreProductId) !== productKey || String(row.giniProductId) !== remoteKey)
    );
    if (conflict) {
      return { ok: false, reason: "duplicate_sku_identity" };
    }
  }
  const identity = await GiniProductIdentity.findOneAndUpdate(
    { merchantId, brownstoreProductId: productKey },
    {
      $set: {
        merchantId,
        brownstoreProductId: productKey,
        giniProductId: remoteKey,
        sku: skuValue || byProduct?.sku || "",
        createdByAttemptId: attemptId || byProduct?.createdByAttemptId || "",
      },
    },
    { upsert: true, new: true }
  );
  return { ok: true, identity };
}

export async function persistVerifiedSyncOneUpdate({
  merchantId,
  productId,
  remoteGiniId,
  sku,
  attemptId = "",
  action = "update_existing",
} = {}) {
  try {
    const identity = await persistIdentityIfSafe(merchantId, productId, remoteGiniId, sku, attemptId);
    if (!identity.ok) {
      return { persisted: false, reason: identity.reason || "identity_persist_failed" };
    }
    const product = await Product.findById(productId).select(PRODUCT_SELECT).lean();
    if (!product) {
      return { persisted: false, reason: "missing_source_product" };
    }
    const context = await loadPreviewContext(merchantId, { liveDuplicateGroups: true });
    const local = evaluateLocalReadiness(product, context);
    const snapshot = await recordVerifiedGiniSnapshot({
      merchantId,
      local,
      remoteGiniId: String(remoteGiniId || ""),
      action,
      attemptId: String(attemptId || ""),
      context,
    });
    if (!snapshot || snapshot.status !== "verified") {
      return { persisted: false, reason: "snapshot_persist_failed" };
    }
    return {
      persisted: true,
      giniProductId: String(identity.identity?.giniProductId || remoteGiniId || ""),
      snapshotId: String(snapshot._id),
      lastAttemptId: String(snapshot.lastAttemptId || ""),
    };
  } catch (err) {
    return {
      persisted: false,
      reason: "persistence_failed",
      error: sanitizeGiniText(err?.message || "Verified identity or snapshot persistence failed."),
    };
  }
}
