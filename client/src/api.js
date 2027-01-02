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
    err.retryAfter = json.retryAfter;
    err.retryAt = json.retryAt;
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
  giniConnection: () => request("/api/admin/platforms/gini/connection"),
  saveGiniConnection: (body) =>
    request("/api/admin/platforms/gini/connection", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  testGiniConnection: (body) =>
    request("/api/admin/platforms/gini/connection/test", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  clearGiniConnection: () =>
    request("/api/admin/platforms/gini/connection", {
      method: "DELETE",
    }),
  giniAudit: () => request("/api/admin/platforms/gini/audit"),
  startGiniAudit: () =>
    request("/api/admin/platforms/gini/audit/scan", {
      method: "POST",
    }),
  cancelGiniAudit: () =>
    request("/api/admin/platforms/gini/audit/cancel", {
      method: "POST",
    }),
  giniAuditProducts: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/audit/products${suffix}`);
  },
  giniAuditProduct: (id) =>
    request(`/api/admin/platforms/gini/audit/products/${encodeURIComponent(id)}`),
  downloadGiniAuditCsv: () =>
    downloadFile("/api/admin/platforms/gini/audit/export", "gini-old-products-audit.csv"),
  giniBulkBaselineAdoption: () => request("/api/admin/platforms/gini/baseline-adoption"),
  giniBulkBaselineAdoptionItems: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/baseline-adoption/items${suffix}`);
  },
  startGiniBulkBaselineAdoptionPreview: () =>
    request("/api/admin/platforms/gini/baseline-adoption/preview", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  startGiniBulkBaselineAdoptionRecoveryPreview: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/recovery/preview", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  startGiniBulkBaselineAdoptionRecoveryInventory: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/recovery/inventory", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  prepareGiniBulkBaselineAdoptionPilot: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/pilot/prepare", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  prepareGiniBulkBaselineAdoptionBulk: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/bulk/prepare", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  reviewGiniBulkBaselineAdoption: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/review", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  recoverGiniRejectedAdoptionProducts: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/rejected-recovery", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  repairGiniRejectedAdoptionPersistence: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/rejected-repair", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  confirmGiniBulkBaselineAdoption: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/confirm", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  startGiniBulkBaselineAdoption: (body) =>
    request("/api/admin/platforms/gini/baseline-adoption/start", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  pauseGiniBulkBaselineAdoption: () =>
    request("/api/admin/platforms/gini/baseline-adoption/pause", {
      method: "POST",
    }),
  resumeGiniBulkBaselineAdoption: () =>
    request("/api/admin/platforms/gini/baseline-adoption/resume", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  cancelGiniBulkBaselineAdoption: () =>
    request("/api/admin/platforms/gini/baseline-adoption/cancel", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniVendorMapping: () => request("/api/admin/platforms/gini/vendor-mapping"),
  giniVendorMappingGroups: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/vendor-mapping/groups${suffix}`);
  },
  refreshGiniVendorMapping: () =>
    request("/api/admin/platforms/gini/vendor-mapping/refresh", {
      method: "POST",
    }),
  saveGiniVendorMapping: (groupKey, body) =>
    request(`/api/admin/platforms/gini/vendor-mapping/groups/${encodeURIComponent(groupKey)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  clearGiniVendorMapping: (groupKey) =>
    request(`/api/admin/platforms/gini/vendor-mapping/groups/${encodeURIComponent(groupKey)}`, {
      method: "DELETE",
    }),
  giniCollectionMapping: () => request("/api/admin/platforms/gini/collection-mapping"),
  giniCollectionMappingCollections: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/collection-mapping/collections${suffix}`);
  },
  giniCollectionCategories: () => request("/api/admin/platforms/gini/collection-mapping/categories"),
  refreshGiniCollectionCategories: () =>
    request("/api/admin/platforms/gini/collection-mapping/categories/refresh", {
      method: "POST",
    }),
  saveGiniCollectionMapping: (collectionId, body) =>
    request(`/api/admin/platforms/gini/collection-mapping/collections/${encodeURIComponent(collectionId)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  clearGiniCollectionMapping: (collectionId) =>
    request(`/api/admin/platforms/gini/collection-mapping/collections/${encodeURIComponent(collectionId)}`, {
      method: "DELETE",
    }),
  giniAttributes: () => request("/api/admin/platforms/gini/attributes"),
  refreshGiniAttributes: () =>
    request("/api/admin/platforms/gini/attributes/refresh", {
      method: "POST",
    }),
  giniColorMappingColors: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/color-mapping/colors${suffix}`);
  },
  saveGiniColorMapping: (colorKey, body) =>
    request(`/api/admin/platforms/gini/color-mapping/colors/${encodeURIComponent(colorKey)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  clearGiniColorMapping: (colorKey) =>
    request(`/api/admin/platforms/gini/color-mapping/colors/${encodeURIComponent(colorKey)}`, {
      method: "DELETE",
    }),
  giniVariantProducts: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/variants/products${suffix}`);
  },
  giniVariantSizes: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/variants/sizes${suffix}`);
  },
  giniSizeMappingSizes: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/size-mapping/sizes${suffix}`);
  },
  saveGiniSizeMapping: (sizeKey, body) =>
    request(`/api/admin/platforms/gini/variants/sizes/${encodeURIComponent(sizeKey)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  clearGiniSizeMapping: (sizeKey) =>
    request(`/api/admin/platforms/gini/variants/sizes/${encodeURIComponent(sizeKey)}`, {
      method: "DELETE",
    }),
  giniVariantPreview: (productId) =>
    request(`/api/admin/platforms/gini/variants/products/${encodeURIComponent(productId)}`),
  approveGiniVariantSku: (productId, body) =>
    request(`/api/admin/platforms/gini/variants/products/${encodeURIComponent(productId)}/sku`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  giniCommissions: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/commissions${suffix}`);
  },
  saveGiniCommission: (body) =>
    request("/api/admin/platforms/gini/commissions", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchGiniCommission: (id, body) =>
    request(`/api/admin/platforms/gini/commissions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  deleteGiniCommission: (id) =>
    request(`/api/admin/platforms/gini/commissions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  giniSyncOneProducts: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/sync-one/products${suffix}`);
  },
  validateGiniSyncOne: (productId, options = {}) =>
    request("/api/admin/platforms/gini/sync-one/validate", {
      method: "POST",
      body: JSON.stringify({ productId, ...options }),
    }),
  verifyGiniSyncOneRemote: (productId) =>
    request("/api/admin/platforms/gini/sync-one/verify-remote", {
      method: "POST",
      body: JSON.stringify({ productId }),
    }),
  previewGiniBaselineAdoption: (productId) =>
    request("/api/admin/platforms/gini/sync-one/baseline-adoption/preview", {
      method: "POST",
      body: JSON.stringify({ productId }),
    }),
  confirmGiniBaselineAdoption: (body) =>
    request("/api/admin/platforms/gini/sync-one/baseline-adoption/confirm", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  previewGiniSyncOne: (productId, options = {}) =>
    request("/api/admin/platforms/gini/sync-one/preview", {
      method: "POST",
      body: JSON.stringify({ productId, ...options }),
    }),
  confirmGiniSyncOne: (body) =>
    request("/api/admin/platforms/gini/sync-one/confirm", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  confirmGiniSyncOneCreate: (body) =>
    request("/api/admin/platforms/gini/sync-one/confirm-create", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  confirmGiniSyncOneCreateVariants: (body) =>
    request("/api/admin/platforms/gini/sync-one/confirm-create-variants", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  confirmGiniSyncOneUpdateVariants: (body) =>
    request("/api/admin/platforms/gini/sync-one/confirm-update-variants", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  resumeGiniSyncOneCreateVariants: (body) =>
    request("/api/admin/platforms/gini/sync-one/resume-create-variants", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  giniSyncOneAttempts: () => request("/api/admin/platforms/gini/sync-one/attempts"),
  giniFullSyncPreview: () => request("/api/admin/platforms/gini/full-sync-preview"),
  giniFullSyncPreviewFilters: () => request("/api/admin/platforms/gini/full-sync-preview/filters"),
  generateGiniFullSyncPreview: (body) =>
    request("/api/admin/platforms/gini/full-sync-preview/generate", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  verifyGiniFullSyncPreviewRemote: (body) =>
    request("/api/admin/platforms/gini/full-sync-preview/verify-remote", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  pauseGiniFullSyncPreview: () =>
    request("/api/admin/platforms/gini/full-sync-preview/pause", {
      method: "POST",
    }),
  resumeGiniFullSyncPreview: () =>
    request("/api/admin/platforms/gini/full-sync-preview/resume", {
      method: "POST",
    }),
  cancelGiniFullSyncPreview: () =>
    request("/api/admin/platforms/gini/full-sync-preview/cancel", {
      method: "POST",
    }),
  refreshGiniFullSyncPreview: () =>
    request("/api/admin/platforms/gini/full-sync-preview/refresh", {
      method: "POST",
    }),
  giniFullSyncPreviewProducts: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/full-sync-preview/products${suffix}`);
  },
  giniFullSyncPreviewProduct: (id) =>
    request(`/api/admin/platforms/gini/full-sync-preview/products/${encodeURIComponent(id)}`),
  downloadGiniFullSyncPreviewCsv: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return downloadFile(`/api/admin/platforms/gini/full-sync-preview/export${suffix}`, "gini-full-sync-preview.csv");
  },
  giniChangedSync: () => request("/api/admin/platforms/gini/changed-sync"),
  startGiniChangedPreview: () =>
    request("/api/admin/platforms/gini/changed-sync/preview", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  pauseGiniChangedPreview: () =>
    request("/api/admin/platforms/gini/changed-sync/preview/pause", {
      method: "POST",
    }),
  resumeGiniChangedPreview: () =>
    request("/api/admin/platforms/gini/changed-sync/preview/resume", {
      method: "POST",
    }),
  cancelGiniChangedPreview: () =>
    request("/api/admin/platforms/gini/changed-sync/preview/cancel", {
      method: "POST",
    }),
  giniChangedPreviewProducts: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/changed-sync/products${suffix}`);
  },
  downloadGiniChangedPreviewCsv: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return downloadFile(`/api/admin/platforms/gini/changed-sync/export${suffix}`, "gini-changed-preview.csv");
  },
  prepareGiniChangedSync: () =>
    request("/api/admin/platforms/gini/changed-sync/prepare", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  prepareNextGiniChangedSync: () =>
    request("/api/admin/platforms/gini/changed-sync/prepare-next", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  restoreGiniChangedSync: () =>
    request("/api/admin/platforms/gini/changed-sync/restore", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  giniChangedSyncItems: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/changed-sync/items${suffix}`);
  },
  confirmGiniChangedSync: (body) =>
    request("/api/admin/platforms/gini/changed-sync/confirm", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  pauseGiniChangedSync: () =>
    request("/api/admin/platforms/gini/changed-sync/pause", {
      method: "POST",
    }),
  resumeGiniChangedSync: () =>
    request("/api/admin/platforms/gini/changed-sync/resume", {
      method: "POST",
    }),
  cancelGiniChangedSync: () =>
    request("/api/admin/platforms/gini/changed-sync/cancel", {
      method: "POST",
    }),
  giniChangedSyncCampaign: () => request("/api/admin/platforms/gini/changed-sync/campaign"),
  prepareGiniChangedSyncCampaign: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/prepare", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  cancelGiniChangedSyncCampaignPreparation: () =>
    request("/api/admin/platforms/gini/changed-sync/campaign/prepare/cancel", {
      method: "POST",
    }),
  refreshGiniChangedSyncCampaignSnapshot: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/snapshot/refresh", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  confirmGiniChangedSyncCampaign: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/confirm", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  startGiniChangedSyncCampaign: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/start", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  pauseGiniChangedSyncCampaign: () =>
    request("/api/admin/platforms/gini/changed-sync/campaign/pause", {
      method: "POST",
    }),
  resumeGiniChangedSyncCampaign: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/resume", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  cancelGiniChangedSyncCampaign: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/cancel", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  reconcileGiniChangedSyncCampaign: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/reconcile", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  recoverGiniChangedSyncCampaign: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/recover", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  quarantineGiniChangedSyncCampaignItem: (body) =>
    request("/api/admin/platforms/gini/changed-sync/campaign/quarantine", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  giniChangedSyncCampaignItems: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/changed-sync/campaign/items${suffix}`);
  },
  downloadGiniChangedSyncCampaignCsv: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return downloadFile(`/api/admin/platforms/gini/changed-sync/campaign/export${suffix}`, "gini-changed-sync-campaign.csv");
  },
  giniFullSync: () => request("/api/admin/platforms/gini/full-sync"),
  giniFullSyncPreflight: () => request("/api/admin/platforms/gini/full-sync/preflight"),
  giniFullSyncProducts: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/full-sync/products${suffix}`);
  },
  prepareGiniFullSync: (body) =>
    request("/api/admin/platforms/gini/full-sync/prepare", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  confirmGiniFullSync: (body) =>
    request("/api/admin/platforms/gini/full-sync/confirm", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  pauseGiniFullSync: () =>
    request("/api/admin/platforms/gini/full-sync/pause", {
      method: "POST",
    }),
  resumeGiniFullSync: () =>
    request("/api/admin/platforms/gini/full-sync/resume", {
      method: "POST",
    }),
  cancelGiniFullSync: () =>
    request("/api/admin/platforms/gini/full-sync/cancel", {
      method: "POST",
    }),
  retryFailedGiniFullSync: (body) =>
    request("/api/admin/platforms/gini/full-sync/retry-failed", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  reconcileGiniFullSync: (body) =>
    request("/api/admin/platforms/gini/full-sync/reconcile", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  recoverGiniFullSync: (body) =>
    request("/api/admin/platforms/gini/full-sync/recover", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  recoverGiniFullSyncVariants: (body) =>
    request("/api/admin/platforms/gini/full-sync/recover-variants", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  giniFullSyncItems: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/full-sync/items${suffix}`);
  },
  giniFullSyncHistory: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/full-sync/history${suffix}`);
  },
  downloadGiniFullSyncCsv: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return downloadFile(`/api/admin/platforms/gini/full-sync/export${suffix}`, "gini-full-sync.csv");
  },
  recordGiniFullSyncBackup: (body) =>
    request("/api/admin/platforms/gini/full-sync/backup", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  updateGiniFullSyncBatchLimit: (body) =>
    request("/api/admin/platforms/gini/full-sync/batch-limit", {
      method: "POST",
      body: JSON.stringify(body || {}),
    }),
  giniCommissionPreview: (params = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value == null || value === "") continue;
      query.set(key, String(value));
    }
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return request(`/api/admin/platforms/gini/commissions/preview${suffix}`);
  },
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
