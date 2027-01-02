export function isGiniEdgeBlocked(err) {
  return String(err?.code || "") === "edge_blocked" || String(err?.classification || "") === "edge_blocked";
}

export function edgeBlockRetryAfter(err) {
  return String(err?.retryAfter || "");
}

export function rethrowIfEdgeBlocked(err) {
  if (isGiniEdgeBlocked(err)) throw err;
}
