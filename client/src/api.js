const API_URL = String(import.meta.env.VITE_API_URL || "").replace(/\/$/, "");

function apiUrl(path) {
  return `${API_URL}${path}`;
}

async function request(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !(options.body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }

  let res;
  try {
    res = await fetch(apiUrl(path), { ...options, headers, credentials: "include" });
  } catch (err) {
    const size = typeof options.body === "string" ? options.body.length : 0;
    if (size > 700000) throw new Error("Image too large");
    throw err;
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const parts = [json.message || `Request failed (${res.status})`];
    if (json.operation) parts.push(`Operation: ${json.operation}`);
    else if (json.method || json.endpoint) {
      parts.push(`Operation: ${[json.method, json.endpoint].filter(Boolean).join(" ")}`);
    }
    if (json.miswagHttpStatus) parts.push(`Miswag HTTP ${json.miswagHttpStatus}`);
    const err = new Error(parts.join(" · "));
    err.status = res.status;
    err.details = json.details;
    err.code = json.code;
    err.endpoint = json.endpoint;
    err.method = json.method;
    err.operation = json.operation;
    err.miswagHttpStatus = json.miswagHttpStatus;
    throw err;
  }
  return json;
}

async function downloadFile(path, filename) {
  const res = await fetch(apiUrl(path), { credentials: "include" });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(json.message || `Request failed (${res.status})`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Start the catalog sync, then poll. The POST itself stays short so a live proxy does not cut it off. */
async function syncCatalog(onProgress) {
  const started = await request("/api/admin/sync", { method: "POST" });
  const startedAt = started.startedAt || "";
  const deadline = Date.now() + 60 * 60 * 1000;
  let status = started;
  while (status.status === "running") {
    if (typeof onProgress === "function") onProgress(status);
    if (Date.now() > deadline) {
      const err = new Error("Catalog sync is still running.");
      err.code = "still_running";
      throw err;
    }
    await wait(3000);
    status = await request("/api/admin/sync/status");
    if (status.status === "idle" || (startedAt && status.startedAt && status.startedAt !== startedAt)) {
      const err = new Error("Catalog sync stopped before it finished.");
      err.code = "sync_stopped";
      throw err;
    }
  }
  if (status.status === "failed") throw new Error(status.message || "Sync failed");
  return status;
}

export const api = {
  products: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === "" || value == null || value === false) continue;
      if (Array.isArray(value)) {
        value.filter((item) => item !== "" && item != null).forEach((item) => qs.append(key, String(item)));
      } else {
        qs.set(key, String(value));
      }
    }
    return request(`/api/products?${qs}`);
  },
  product: (id) => request(`/api/products/${id}`),
  categories: () => request("/api/categories"),
  login: (email, password) =>
    request("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request("/api/auth/logout", { method: "POST" }),
  me: () => request("/api/auth/me"),
  adminProducts: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(
        Object.entries(params).filter(([, v]) => v !== "" && v != null)
      )
    );
    return request(`/api/admin/products?${qs}`);
  },
  adminProduct: (id) => request(`/api/admin/products/${encodeURIComponent(id)}`),
  patchProduct: (id, body) =>
    request(`/api/admin/products/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  sync: (onProgress) => syncCatalog(onProgress),
  syncCategories: () => request("/api/admin/categories/sync", { method: "POST" }),
  reorderCategories: (ids) =>
    request("/api/admin/categories/order", {
      method: "PUT",
      body: JSON.stringify({ ids }),
    }),
  adminStats: () => request("/api/admin/stats"),
  adminCategories: () => request("/api/admin/categories"),
  patchCategory: (id, body) =>
    request(`/api/admin/categories/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  uploadCategoryImage: (id, image) =>
    request(`/api/admin/categories/${encodeURIComponent(id)}/image`, {
      method: "POST",
      body: JSON.stringify({ image }),
    }),
  patchSettings: (body) =>
    request("/api/admin/settings", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  adminAccounts: () => request("/api/admin/accounts"),
  createAdminAccount: (body) =>
    request("/api/admin/accounts", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  deleteAdminAccount: (id) =>
    request(`/api/admin/accounts/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  adminPartners: () => request("/api/admin/partners"),
  adminCommissions: (partner) =>
    request(
      partner
        ? `/api/admin/commissions?partner=${encodeURIComponent(partner)}`
        : "/api/admin/commissions"
    ),
  commissionFilterOptions: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(
        Object.entries(params).filter(([, v]) => v !== "" && v != null)
      )
    );
    const suffix = qs.toString();
    return request(`/api/admin/commissions/filter-options${suffix ? `?${suffix}` : ""}`);
  },
  saveCommission: (body) =>
    request("/api/admin/commissions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchCommission: (id, body) =>
    request(`/api/admin/commissions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteCommission: (id) =>
    request(`/api/admin/commissions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  regeneratePartnerApiKey: (slug, pin) =>
    request(`/api/admin/partners/${encodeURIComponent(slug)}/api-key`, {
      method: "POST",
      body: JSON.stringify({ pin }),
    }),
  revealPartnerApiKey: (slug, pin) =>
    request(`/api/admin/partners/${encodeURIComponent(slug)}/api-key/reveal`, {
      method: "POST",
      body: JSON.stringify({ pin }),
    }),
  vendorControls: (params = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set("q", String(params.q));
    const suffix = qs.toString();
    return request(`/api/admin/vendor-controls${suffix ? `?${suffix}` : ""}`);
  },
  setVendorControl: (vendorId, body) =>
    request(`/api/admin/vendor-controls/vendors/${encodeURIComponent(vendorId)}`, {
      method: "PUT",
      body: JSON.stringify(body || {}),
    }),
  setVendorBrandControl: (vendorId, brandId, body) =>
    request(
      `/api/admin/vendor-controls/vendors/${encodeURIComponent(vendorId)}/brands/${encodeURIComponent(brandId)}`,
      {
        method: "PUT",
        body: JSON.stringify(body || {}),
      }
    ),
  adminPlatforms: () => request("/api/admin/platforms"),
  adminPlatform: (slug) => request(`/api/admin/platforms/${encodeURIComponent(slug)}`),
  platformExcelMeta: (slug) =>
    request(`/api/admin/platforms/${encodeURIComponent(slug)}/excel?meta=1`),
  savePlatformExcelColumns: (slug, columns) =>
    request(`/api/admin/platforms/${encodeURIComponent(slug)}/excel-columns`, {
      method: "PUT",
      body: JSON.stringify({ columns }),
    }),
  downloadPlatformExcel: (slug, lang) =>
    downloadFile(
      `/api/admin/platforms/${encodeURIComponent(slug)}/excel?lang=${encodeURIComponent(lang || "en")}`,
      `${slug}-commission.xlsx`
    ),
  createPlatform: (body) =>
    request("/api/admin/platforms", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchPlatform: (slug, body) =>
    request(`/api/admin/platforms/${encodeURIComponent(slug)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deletePlatform: (slug) =>
    request(`/api/admin/platforms/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    }),
  platformDashboard: (slug) =>
    request(`/api/admin/platforms/${encodeURIComponent(slug)}/dashboard`),
  platformAvailability: (slug, params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))
    );
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/${encodeURIComponent(slug)}/availability${suffix ? `?${suffix}` : ""}`
    );
  },
  setPlatformAvailability: (slug, body) =>
    request(`/api/admin/platforms/${encodeURIComponent(slug)}/availability`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  categorySetup: (slug, params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))
    );
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/${encodeURIComponent(slug)}/category-setup${suffix ? `?${suffix}` : ""}`
    );
  },
  saveCategorySetup: (slug, brownCollectionId, body) =>
    request(
      `/api/admin/platforms/${encodeURIComponent(slug)}/category-setup/${encodeURIComponent(brownCollectionId)}`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      }
    ),
  taxonomyNotices: (slug) =>
    request(`/api/admin/platforms/${encodeURIComponent(slug)}/taxonomy-notices`),
  giniCategories: ({ refresh = false } = {}) =>
    request(`/api/admin/platforms/gini/categories${refresh ? "?refresh=1" : ""}`),
  giniSyncOneSearch: (q = "", limit = 20) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    return request(`/api/admin/platforms/gini/sync-one/products?${qs}`);
  },
  giniSyncOnePreview: (productId) =>
    request("/api/admin/platforms/gini/sync-one/preview", {
      method: "POST",
      body: JSON.stringify({ productId }),
    }),
  giniSyncOneSend: (body) =>
    request("/api/admin/platforms/gini/sync-one/send", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniSkuCreatePreview: (body) =>
    request("/api/admin/platforms/gini/sku-create/preview", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniSkuCreateSend: (body) =>
    request("/api/admin/platforms/gini/sku-create/send", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniVariantTestPreview: (productId) =>
    request("/api/admin/platforms/gini/variant-test/preview", {
      method: "POST",
      body: JSON.stringify({ productId }),
    }),
  giniVariantTestStageA: (productId, confirm) =>
    request("/api/admin/platforms/gini/variant-test/stage-a", {
      method: "POST",
      body: JSON.stringify({ productId, confirm: confirm === true }),
    }),
  giniVariantSync: (status = "", page = 1) => {
    const qs = new URLSearchParams({ status, page: String(page) });
    return request(`/api/admin/platforms/gini/variant-sync?${qs}`);
  },
  giniTwoColorBatch: (skus = null) => {
    if (skus == null) return request("/api/admin/platforms/gini/variant-sync/two-color-batch");
    return request(`/api/admin/platforms/gini/variant-sync/two-color-batch?skus=${encodeURIComponent(skus.join(","))}`);
  },
  giniVariantApproveSkus: (body) =>
    request("/api/admin/platforms/gini/variant-sync/approve-skus", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniVariantPilot: () => request("/api/admin/platforms/gini/variant-sync/pilot"),
  giniVariantChangedPreview: () => request("/api/admin/platforms/gini/variant-sync/changed-preview"),
  giniSkuOwnershipReview: ({ q = "", filter = "", cursor = "", pageSize = 20 } = {}) => {
    const qs = new URLSearchParams({ q, filter, cursor, pageSize: String(pageSize) });
    return request(`/api/admin/platforms/gini/sku-ownership?${qs}`);
  },
  giniVariantOwnershipGroups: ({ query = "", page = 1, pageSize = 10, signal } = {}) => {
    const qs = new URLSearchParams({ query, page: String(page), pageSize: String(pageSize) });
    return request(`/api/admin/platforms/gini/variant-sync/ownership?${qs}`, { signal });
  },
  giniVariantOwnershipPreview: (body, { signal } = {}) =>
    request("/api/admin/platforms/gini/variant-sync/ownership/preview", {
      method: "POST",
      signal,
      body: JSON.stringify({
        parentSku: body?.parentSku,
        productId: body?.productId,
        confirm: body?.confirm === true,
      }),
    }),
  giniVariantOwnershipSave: async (body) => {
    const res = await fetch(apiUrl("/api/admin/platforms/gini/variant-sync/ownership/save"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        parentSku: body?.parentSku,
        productId: body?.productId,
        vendorId: body?.vendorId,
        sourceItemId: body?.sourceItemId,
        snapshotId: body?.snapshotId,
        confirm: body?.confirm === true,
        confirmOwnershipSave: body?.confirmOwnershipSave === true,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(json.message || `Request failed (${res.status})`);
      err.status = res.status;
      err.code = json.code;
      err.apiMessage = typeof json.message === "string" ? json.message : "";
      err.windowClosed = json.windowClosed;
      err.databaseRechecked = json.databaseRechecked;
      throw err;
    }
    return json;
  },
  giniVariantPricePilotApprove: (body) =>
    request("/api/admin/platforms/gini/variant-sync/price-pilot/approve", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniKe20PricePatchPreview: () => request("/api/admin/platforms/gini/variant-sync/ke20-price-patch"),
  giniKe20PricePatch: (body) =>
    request("/api/admin/platforms/gini/variant-sync/ke20-price-patch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniEi8888PricePatchPreview: () => request("/api/admin/platforms/gini/variant-sync/ei8888-price-patch"),
  giniEi8888CommissionSnapshot: (body) =>
    request("/api/admin/platforms/gini/variant-sync/ei8888-price-patch/commission-snapshot", {
      method: "POST",
      body: JSON.stringify({ confirm: body?.confirm === true }),
    }),
  giniEi8888PricePatch: (body) =>
    request("/api/admin/platforms/gini/variant-sync/ei8888-price-patch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniVariantStockPatchPreview: () => request("/api/admin/platforms/gini/variant-sync/stock-patch"),
  giniVariantStockPatch: (body) =>
    request("/api/admin/platforms/gini/variant-sync/stock-patch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniVariantPilotStage: (body) =>
    request("/api/admin/platforms/gini/variant-sync/pilot/stage", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniVariantReadBack: () => request("/api/admin/platforms/gini/variant-test/read-back"),
  giniVariantTestStageB: (productId, confirm, acceptUnprovenVariantSkuUniqueness) =>
    request("/api/admin/platforms/gini/variant-test/stage-b", {
      method: "POST",
      body: JSON.stringify({
        productId,
        confirm: confirm === true,
        acceptUnprovenVariantSkuUniqueness: acceptUnprovenVariantSkuUniqueness === true,
      }),
    }),
  giniSyncAllStatus: () => request("/api/admin/platforms/gini/sync-all"),
  giniUnifiedSyncStatus: ({ page = 1, group = "" } = {}) => {
    const params = new URLSearchParams({ page: String(page) });
    if (group) params.set("group", group);
    return request(`/api/admin/platforms/gini/sync-all/unified?${params}`);
  },
  giniUnifiedSyncPreview: () =>
    request("/api/admin/platforms/gini/sync-all/unified/preview", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniUnifiedSyncStart: (previewJobId, productIds) =>
    request("/api/admin/platforms/gini/sync-all/unified/start", {
      method: "POST",
      body: JSON.stringify({
        confirm: true,
        previewJobId,
        ...(Array.isArray(productIds) ? { productIds } : {}),
      }),
    }),
  giniSyncAllPreview: () =>
    request("/api/admin/platforms/gini/sync-all/preview", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniChangedPreview: () =>
    request("/api/admin/platforms/gini/sync-all/changed-preview", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniChangedPreviewStatus: () => request("/api/admin/platforms/gini/sync-all/changed-preview"),
  giniChangedSyncStart: (body) =>
    request("/api/admin/platforms/gini/sync-all/changed-sync/start", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniChangedSyncPause: () =>
    request("/api/admin/platforms/gini/sync-all/changed-sync/pause", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniChangedSyncResume: () =>
    request("/api/admin/platforms/gini/sync-all/changed-sync/resume", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniChangedSyncStop: () =>
    request("/api/admin/platforms/gini/sync-all/changed-sync/stop", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniImageReplacementStart: (body) =>
    request("/api/admin/platforms/gini/sync-all/image-replacement/start", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniImageReplacementReconcile: (body) =>
    request("/api/admin/platforms/gini/sync-all/image-replacement/reconcile", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniImageReplacementResolve: (body) =>
    request("/api/admin/platforms/gini/sync-all/image-replacement/resolve", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniSyncAllStart: (body) =>
    request("/api/admin/platforms/gini/sync-all/start", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniSyncAllPause: () =>
    request("/api/admin/platforms/gini/sync-all/pause", { method: "POST", body: JSON.stringify({}) }),
  giniSyncAllResume: () =>
    request("/api/admin/platforms/gini/sync-all/resume", { method: "POST", body: JSON.stringify({}) }),
  giniSyncAllStop: () =>
    request("/api/admin/platforms/gini/sync-all/stop", { method: "POST", body: JSON.stringify({}) }),
  giniResyncStatus: () => request("/api/admin/platforms/gini/resync"),
  giniResyncPreview: () =>
    request("/api/admin/platforms/gini/resync/preview", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniResyncStart: (body) =>
    request("/api/admin/platforms/gini/resync/start", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniResyncReconcile: (body) =>
    request("/api/admin/platforms/gini/resync/reconcile", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniConnection: () => request("/api/admin/platforms/gini/connection"),
  saveGiniConnection: (body) =>
    request("/api/admin/platforms/gini/connection", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testGiniConnection: async (body) => {
    const res = await fetch(apiUrl("/api/admin/platforms/gini/connection/test"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body || {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(json.message || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return json;
  },
  elryanConnection: () => request("/api/admin/platforms/elryan/connection"),
  saveElryanConnection: (body) =>
    request("/api/admin/platforms/elryan/connection", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testElryanConnection: async (body) => {
    const res = await fetch(apiUrl("/api/admin/platforms/elryan/connection/test"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body || {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 409) {
      const err = new Error(json.message || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return json;
  },
  elryanCategories: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") qs.set(key, String(value));
    }
    const suffix = qs.toString();
    return request(`/api/admin/platforms/elryan/categories${suffix ? `?${suffix}` : ""}`);
  },
  elryanCategoryChildren: (id, params = {}) => {
    const qs = new URLSearchParams(params);
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/elryan/categories/${encodeURIComponent(id)}/children${suffix ? `?${suffix}` : ""}`
    );
  },
  elryanCategoryCatalogStatus: () => request("/api/admin/platforms/elryan/category-catalog/status"),
  elryanCategoryCatalog: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") qs.set(key, String(value));
    }
    const suffix = qs.toString();
    return request(`/api/admin/platforms/elryan/category-catalog${suffix ? `?${suffix}` : ""}`);
  },
  elryanCategoryCatalogSync: (body) =>
    request("/api/admin/platforms/elryan/category-catalog/sync", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  elryanCategoryCatalogCancel: () =>
    request("/api/admin/platforms/elryan/category-catalog/cancel", { method: "POST" }),
  elryanMappingPreview: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") qs.set(key, String(value));
    }
    const suffix = qs.toString();
    return request(`/api/admin/platforms/elryan/mapping-preview${suffix ? `?${suffix}` : ""}`);
  },
  elryanMappingSnapshotSearch: (params = {}) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") qs.set(key, String(value));
    }
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/elryan/mapping/snapshot-search${suffix ? `?${suffix}` : ""}`
    );
  },
  elryanMappingPreviewSave: (body) =>
    request("/api/admin/platforms/elryan/mapping/preview-save", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  elryanMappingSave: (body) =>
    request("/api/admin/platforms/elryan/mapping/save", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  elryanCategoryAttributeCompatibility: (id) =>
    request(
      `/api/admin/platforms/elryan/categories/${encodeURIComponent(id)}/attribute-compatibility`
    ),
  elryanAttributeValues: (attribute, params = {}) => {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value != null && value !== "") qs.set(key, String(value));
    }
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/elryan/attribute-values/${encodeURIComponent(attribute)}${suffix ? `?${suffix}` : ""}`
    );
  },
  elryanAttributeValueById: (id) =>
    request(`/api/admin/platforms/elryan/attribute-values/id/${encodeURIComponent(id)}`),
  elryanAttributeValueVerify: (body) =>
    request("/api/admin/platforms/elryan/attribute-values/verify", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  elryanPairMapping: (kind, params = {}) => {
    const qs = new URLSearchParams({ kind: String(kind || "") });
    for (const [key, value] of Object.entries(params || {})) {
      if (value === "" || value == null) continue;
      qs.set(key, String(value));
    }
    return request(`/api/admin/platforms/elryan/pair-mapping?${qs}`);
  },
  elryanValueMappings: (kind) => {
    const qs = kind ? `?kind=${encodeURIComponent(kind)}` : "";
    return request(`/api/admin/platforms/elryan/value-mappings${qs}`);
  },
  saveElryanValueMapping: (body) =>
    request("/api/admin/platforms/elryan/value-mappings", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  elryanWarrantyMapping: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, value]) => value !== "" && value != null))
    );
    const suffix = qs.toString();
    return request(`/api/admin/platforms/elryan/warranty-mapping${suffix ? `?${suffix}` : ""}`);
  },
  saveElryanWarrantyMapping: (body) =>
    request("/api/admin/platforms/elryan/warranty-mapping", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  deleteElryanValueMapping: (kind, brownKey) =>
    request(
      `/api/admin/platforms/elryan/value-mappings/${encodeURIComponent(kind)}/${encodeURIComponent(brownKey)}`,
      { method: "DELETE" }
    ),
  elryanSyncOneSearch: (q = "", limit = 20) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    return request(`/api/admin/platforms/elryan/sync-one/products?${qs}`);
  },
  elryanSyncOnePreview: (productId, extras = {}) =>
    request("/api/admin/platforms/elryan/sync-one/preview", {
      method: "POST",
      body: JSON.stringify({ productId, ...extras }),
    }),
  elryanWritesGate: () => request("/api/admin/platforms/elryan/writes-gate"),
  elryanSendAttempt: (productId) =>
    request(`/api/admin/platforms/elryan/sync-one/send-attempt?productId=${encodeURIComponent(productId || "")}`),
  elryanSyncOneSend: (body) =>
    request("/api/admin/platforms/elryan/sync-one/send", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanProductionCreate: (body) =>
    request("/api/admin/platforms/elryan/sync-one/production-create", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanProductionUpdatePreview: (body) =>
    request("/api/admin/platforms/elryan/sync-one/production-update/preview", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanProductionUpdate: (body) =>
    request("/api/admin/platforms/elryan/sync-one/production-update", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanProductionPriceUpdate: (body) =>
    request("/api/admin/platforms/elryan/sync-one/production-price-update", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanSyncAllStatus: () => request("/api/admin/platforms/elryan/sync-all"),
  elryanSyncAllPreview: (strategy = "full") =>
    request("/api/admin/platforms/elryan/sync-all/preview", {
      method: "POST",
      body: JSON.stringify({ strategy: strategy === "changed" ? "changed" : "full" }),
    }),
  elryanSyncAllPause: () =>
    request("/api/admin/platforms/elryan/sync-all/pause", { method: "POST", body: "{}" }),
  elryanSyncAllResume: () =>
    request("/api/admin/platforms/elryan/sync-all/resume", { method: "POST", body: "{}" }),
  elryanSyncAllStop: () =>
    request("/api/admin/platforms/elryan/sync-all/stop", { method: "POST", body: "{}" }),
  elryanProductionSelection: ({ page = 1, pageSize = 50 } = {}) => {
    const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    return request(`/api/admin/platforms/elryan/sync-all/production-selection?${qs}`);
  },
  elryanSendProductionSelection: (body) =>
    request("/api/admin/platforms/elryan/sync-all/production-selection/send", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanProductionSendAll: (previewId) =>
    request(
      `/api/admin/platforms/elryan/sync-all/production-selection/send-all?previewId=${encodeURIComponent(previewId || "")}`
    ),
  elryanStartProductionSendAll: (body) =>
    request("/api/admin/platforms/elryan/sync-all/production-selection/send-all", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanCollectionDimensions: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, value]) => value !== "" && value != null))
    );
    const suffix = qs.toString();
    return request(`/api/admin/platforms/elryan/collection-dimensions${suffix ? `?${suffix}` : ""}`);
  },
  elryanCollectionDimensionDetail: (brownCollectionId) =>
    request(
      `/api/admin/platforms/elryan/collection-dimensions/detail?brownCollectionId=${encodeURIComponent(brownCollectionId || "")}`
    ),
  elryanCollectionDimensionExceptions: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, value]) => value !== "" && value != null))
    );
    const suffix = qs.toString();
    return request(`/api/admin/platforms/elryan/collection-dimensions/exceptions${suffix ? `?${suffix}` : ""}`);
  },
  saveElryanCollectionDimension: (body) =>
    request("/api/admin/platforms/elryan/collection-dimensions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanDimensionExclusion: (body) =>
    request("/api/admin/platforms/elryan/collection-dimensions/exclusions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanStagingDimensions: (body) =>
    request("/api/admin/platforms/elryan/staging-dimensions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  elryanApprovePrice: (productId, reviewedPrice) =>
    request("/api/admin/platforms/elryan/staging-price-approvals", {
      method: "POST",
      body: JSON.stringify({ productId, confirm: true, reviewedPrice }),
    }),
  elryanProductWarranty: (body) =>
    request("/api/admin/platforms/elryan/product-warranty-mapping", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  miswagConnection: () => request("/api/admin/platforms/miswag/connection"),
  saveMiswagConnection: (body) =>
    request("/api/admin/platforms/miswag/connection", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testMiswagConnection: async (body) => {
    const res = await fetch(apiUrl("/api/admin/platforms/miswag/connection/test"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(body || {}),
    });
    const json = await res.json().catch(() => ({}));
    // 401 is a valid connection-test outcome (auth failed), not a session error here.
    if (!res.ok && res.status !== 401) {
      const err = new Error(json.message || `Request failed (${res.status})`);
      err.status = res.status;
      err.details = json.details;
      throw err;
    }
    return json;
  },
  miswagSyncOneSearch: (q = "", limit = 20) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    return request(`/api/admin/platforms/miswag/sync-one/products?${qs}`);
  },
  miswagSyncOnePreview: (productId, params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))
    );
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/miswag/sync-one/preview/${encodeURIComponent(productId)}${suffix ? `?${suffix}` : ""}`
    );
  },
  miswagSyncOneSend: (body) =>
    request("/api/admin/platforms/miswag/sync-one/send", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  miswagFindCategories: (q = "", limit = 20) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    return request(`/api/admin/platforms/miswag/sync-one/categories?${qs}`);
  },
  miswagMappingCategories: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))
    );
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/miswag/mapping-categories${suffix ? `?${suffix}` : ""}`
    );
  },
  saveMiswagMappingCategory: (brownCollectionId, body) =>
    request(
      `/api/admin/platforms/miswag/mapping-categories/${encodeURIComponent(brownCollectionId)}`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      }
    ),
  miswagMappingBrands: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))
    );
    const suffix = qs.toString();
    return request(`/api/admin/platforms/miswag/mapping-brands${suffix ? `?${suffix}` : ""}`);
  },
  saveMiswagMappingBrand: (brownKey, body) =>
    request(`/api/admin/platforms/miswag/mapping-brands/${encodeURIComponent(brownKey)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  resetMiswagMappingBrand: (brownKey) =>
    request(`/api/admin/platforms/miswag/mapping-brands/${encodeURIComponent(brownKey)}`, {
      method: "DELETE",
    }),
  miswagMappingColors: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(Object.entries(params).filter(([, v]) => v !== "" && v != null))
    );
    const suffix = qs.toString();
    return request(`/api/admin/platforms/miswag/mapping-colors${suffix ? `?${suffix}` : ""}`);
  },
  saveMiswagMappingColor: (brownKey, body) =>
    request(`/api/admin/platforms/miswag/mapping-colors/${encodeURIComponent(brownKey)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  resetMiswagMappingColor: (brownKey) =>
    request(`/api/admin/platforms/miswag/mapping-colors/${encodeURIComponent(brownKey)}`, {
      method: "DELETE",
    }),
  miswagFindBrands: (q = "", limit = 20) => {
    const qs = new URLSearchParams({ q, limit: String(limit) });
    return request(`/api/admin/platforms/miswag/sync-one/brands?${qs}`);
  },
  miswagSyncAllStatus: () => request("/api/admin/platforms/miswag/sync-all"),
  miswagSyncAllChangedPreview: () => request("/api/admin/platforms/miswag/sync-all/changed-preview"),
  miswagSyncAllPreviewStatus: (jobId) =>
    request(`/api/admin/platforms/miswag/sync-all/preview/${encodeURIComponent(jobId)}`),
  miswagSyncAllPreview: (strategy = "full") =>
    request("/api/admin/platforms/miswag/sync-all/preview", {
      method: "POST",
      body: JSON.stringify({ strategy: strategy === "changed" ? "changed" : "full" }),
    }),
  miswagSyncAllStart: (confirm = false, strategy = "full", previewJobId) => {
    const normalized = strategy === "changed" ? "changed" : "full";
    const body = {
      confirm: confirm === true,
      strategy: normalized,
    };
    if (normalized === "changed") body.previewJobId = previewJobId ? String(previewJobId) : "";
    return request("/api/admin/platforms/miswag/sync-all/start", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },
  miswagSyncAllPause: () =>
    request("/api/admin/platforms/miswag/sync-all/pause", { method: "POST", body: "{}" }),
  miswagSyncAllResume: () =>
    request("/api/admin/platforms/miswag/sync-all/resume", { method: "POST", body: "{}" }),
  miswagSyncAllStop: () =>
    request("/api/admin/platforms/miswag/sync-all/stop", { method: "POST", body: "{}" }),
  adminPlatformProducts: (slug, params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(
        Object.entries(params).filter(([, v]) => v !== "" && v != null)
      )
    );
    const suffix = qs.toString();
    return request(
      `/api/admin/platforms/${encodeURIComponent(slug)}/products${suffix ? `?${suffix}` : ""}`
    );
  },
  adminPlatformProduct: (slug, id) =>
    request(
      `/api/admin/platforms/${encodeURIComponent(slug)}/products/${encodeURIComponent(id)}`
    ),
  patchPlatformProduct: (slug, id, body) =>
    request(
      `/api/admin/platforms/${encodeURIComponent(slug)}/products/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      }
    ),
  resetPlatformProduct: (slug, id) =>
    request(
      `/api/admin/platforms/${encodeURIComponent(slug)}/products/${encodeURIComponent(id)}`,
      { method: "DELETE" }
    ),
  createEnquiry: (body) =>
    request("/api/enquiries", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  adminActivity: (params = {}) => {
    const qs = new URLSearchParams(
      Object.fromEntries(
        Object.entries(params).filter(([, v]) => v !== "" && v != null)
      )
    );
    const suffix = qs.toString();
    return request(`/api/admin/activity${suffix ? `?${suffix}` : ""}`);
  },
  banners: () => request("/api/banners"),
  adminBanners: () => request("/api/admin/banners"),
  uploadBannerImage: (slot, image) =>
    request(`/api/admin/banners/${encodeURIComponent(slot)}/image`, {
      method: "POST",
      body: JSON.stringify({ image }),
    }),
  removeBannerImage: (slot) =>
    request(`/api/admin/banners/${encodeURIComponent(slot)}/image`, {
      method: "DELETE",
    }),
  moveBanner: (slot, nextSlot) =>
    request(`/api/admin/banners/${encodeURIComponent(slot)}`, {
      method: "PATCH",
      body: JSON.stringify({ slot: nextSlot }),
    }),
  patchBanner: (slot, body) =>
    request(`/api/admin/banners/${encodeURIComponent(slot)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
};
