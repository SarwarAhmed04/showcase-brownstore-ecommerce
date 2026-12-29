const BLOCKED_PLATFORM_SECTIONS = [
  /^\/platforms\/[^/]+\/connection(?:\/|$)/,
  /^\/platforms\/gini\/audit(?:\/|$)/,
  /^\/platforms\/gini\/vendor-mapping(?:\/|$)/,
  /^\/platforms\/gini\/collection-mapping(?:\/|$)/,
  /^\/platforms\/gini\/color-mapping(?:\/|$)/,
  /^\/platforms\/gini\/size-mapping(?:\/|$)/,
  /^\/platforms\/gini\/variants(?:\/|$)/,
  /^\/platforms\/gini\/attributes(?:\/|$)/,
  /^\/platforms\/gini\/commissions(?:\/|$)/,
  /^\/platforms\/gini\/sync-one(?:\/|$)/,
  /^\/platforms\/gini\/baseline-adoption(?:\/|$)/,
  /^\/platforms\/gini\/full-sync-preview(?:\/|$)/,
  /^\/platforms\/gini\/full-sync(?:\/|$)/,
  /^\/platforms\/[^/]+\/availability(?:\/|$)/,
  /^\/platforms\/[^/]+\/excel(?:-columns)?(?:\/|$)/,
  /^\/platforms\/[^/]+\/products(?:\/|$)/,
  /^\/platforms\/[^/]+\/sync-all(?:\/|$)/,
  /^\/platforms\/[^/]+\/sync(?:\/|$)/,
  /^\/platforms\/[^/]+\/variant-sync(?:\/|$)/,
  /^\/platforms\/[^/]+\/sku-ownership(?:\/|$)/,
  /^\/platforms\/[^/]+\/variant-test(?:\/|$)/,
  /^\/platforms\/[^/]+\/sku-create(?:\/|$)/,
  /^\/platforms\/[^/]+\/resync(?:\/|$)/,
  /^\/platforms\/[^/]+\/writes-gate(?:\/|$)/,
  /^\/platforms\/[^/]+\/bulk-design(?:\/|$)/,
  /^\/platforms\/[^/]+\/health(?:\/|$)/,
  /^\/platforms\/[^/]+\/sku-exists(?:\/|$)/,
  /^\/platforms\/[^/]+\/staging-overrides(?:\/|$)/,
  /^\/platforms\/[^/]+\/staging-price-approvals(?:\/|$)/,
  /^\/platforms\/elryan\/sync-one(?:\/|$)/,
  /^\/platforms\/miswag\/sync-one\/(?:products|preview|send)(?:\/|$)/,
];

export function isRegularAdminPlatformBlocked(method, path) {
  const verb = String(method || "GET").toUpperCase();
  const target = String(path || "").split("?")[0];
  if (BLOCKED_PLATFORM_SECTIONS.some((pattern) => pattern.test(target))) return true;
  if (verb !== "GET" && verb !== "HEAD" && (target === "/platforms" || /^\/platforms\/[^/]+$/.test(target))) {
    return true;
  }
  if (verb !== "GET" && verb !== "HEAD" && /^\/commissions(?:\/|$)/.test(target)) return true;
  return false;
}
