import { giniGetProduct, giniListProducts } from "./giniClient.js";
import { withGiniReadRetry } from "../utils/giniRetry.js";

const LOOKUP_PER_PAGE = 20;
const LOOKUP_PAGE_LIMIT = 25;

function failLookup(message, code = "lookup_failed") {
  const err = new Error(message);
  err.code = code;
  err.status = 502;
  throw err;
}

export async function lookupExactSkuComplete(credentials, sku) {
  const expected = String(sku || "");
  if (!expected) failLookup("An exact SKU is required for remote verification.", "lookup_failed");
  const exact = [];
  const seenIds = new Set();
  let page = 1;
  let lastPage = 1;
  while (page <= lastPage) {
    if (page > LOOKUP_PAGE_LIMIT) {
      failLookup("The Gini SKU lookup exceeded the bounded page limit.", "lookup_incomplete");
    }
    const listed = await withGiniReadRetry(() =>
      giniListProducts({ ...credentials, timeoutMs: 15000 }, { sku: expected, page, per_page: LOOKUP_PER_PAGE })
    );
    const rows = Array.isArray(listed.json?.data) ? listed.json.data : Array.isArray(listed.json) ? listed.json : null;
    if (!rows) failLookup("The Gini SKU lookup returned an incomplete response.", "lookup_failed");
    const meta = listed.json?.meta;
    if (!meta || meta.last_page == null) {
      if (rows.length >= LOOKUP_PER_PAGE) {
        failLookup("The Gini SKU lookup did not return complete pagination evidence.", "lookup_incomplete");
      }
      lastPage = page;
    } else {
      lastPage = Math.max(1, Number(meta.last_page) || 1);
      if (meta.current_page != null && Number(meta.current_page) !== page) {
        failLookup("The Gini SKU lookup returned an unexpected page.", "lookup_incomplete");
      }
    }
    for (const row of rows) {
      if (String(row?.sku || "") !== expected) continue;
      const id = String(row?.id || "");
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      exact.push(row);
    }
    page += 1;
  }
  return exact;
}

export async function readExactRemoteProduct(credentials, productId) {
  const got = await withGiniReadRetry(() => giniGetProduct({ ...credentials, timeoutMs: 15000 }, productId));
  return got.json?.data || null;
}
