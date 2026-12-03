import { performGiniRequest } from "./giniConnection.js";
import { loadVariantCatalog } from "./giniVariantSync.js";
import { giniSkuKey } from "../utils/giniSyncOnePlan.js";
import { readRemoteParent } from "../utils/giniVariantChangedPlan.js";
import { TWO_COLOR_OWNERSHIP_REVIEW_SKUS, buildTwoColorBatch } from "../utils/giniTwoColorBatch.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withLiveParent(products, remoteBySku) {
  return (products || []).map((row) => {
    const state = remoteBySku[giniSkuKey(row.parentSku)];
    if (state === "present") {
      return {
        ...row,
        remoteParent: { ...(row.remoteParent || {}), giniProductId: row.remoteParent?.giniProductId || "live" },
        blockers: [...new Set([...(row.blockers || []), "existing_remote_listing"])],
      };
    }
    if (state === "uncertain") {
      return { ...row, blockers: [...new Set([...(row.blockers || []), "parent_lookup_uncertain"])] };
    }
    return row;
  });
}

async function readReviewParents(perform) {
  const remoteBySku = {};
  let index = 0;
  for (const sku of TWO_COLOR_OWNERSHIP_REVIEW_SKUS) {
    if (index) await sleep(200);
    index += 1;
    try {
      const response = await perform({
        method: "GET",
        path: `/api/v2.0/third-party/products/${encodeURIComponent(sku)}`,
      });
      const parent = readRemoteParent(response, sku);
      remoteBySku[giniSkuKey(sku)] = parent.state === "present" ? "present" : parent.state === "absent" ? "absent" : "uncertain";
    } catch {
      remoteBySku[giniSkuKey(sku)] = "uncertain";
    }
  }
  return remoteBySku;
}

export async function previewTwoColorBatch({ selectedSkus = null, perform = performGiniRequest } = {}) {
  const catalog = await loadVariantCatalog();
  const getOnly = async (request) => {
    if (String(request?.method || "GET").toUpperCase() !== "GET") throw new Error("write_method_blocked");
    return perform({ method: "GET", path: request.path });
  };
  const remoteBySku = await readReviewParents(getOnly);
  const plan = buildTwoColorBatch({
    products: withLiveParent(catalog.products, remoteBySku),
    selectedSkus,
    writesEnabled: false,
  });
  return {
    ...plan,
    canSend: false,
    sentToGini: 0,
    writesEnabled: false,
    bulkSyncEnabled: false,
    giniMethods: ["GET"],
    parentLookups: remoteBySku,
  };
}
