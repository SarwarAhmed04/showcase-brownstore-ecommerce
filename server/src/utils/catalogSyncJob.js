function idleState() {
  return {
    status: "idle",
    startedAt: null,
    finishedAt: null,
    result: null,
    error: null,
    progress: null,
  };
}

/**
 * One in-process catalog sync. The HTTP handler returns immediately and
 * readers poll snapshot() so a reverse proxy can close the first request.
 */
export function createCatalogSyncJob() {
  let active = null;
  let state = idleState();

  function snapshot() {
    return {
      status: state.status,
      running: state.status === "running",
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      progress: state.progress ? { ...state.progress } : null,
      result: state.result,
      error: state.error,
    };
  }

  function noteProgress(progress) {
    if (state.status !== "running") return;
    state = { ...state, progress: { ...progress } };
  }

  function start(run) {
    if (active) return { started: false, promise: active };
    const startedAt = new Date().toISOString();
    state = {
      status: "running",
      startedAt,
      finishedAt: null,
      result: null,
      error: null,
      progress: { pagesCompleted: 0, totalPages: 0, uniqueProducts: 0, remoteTotal: 0 },
    };
    const promise = Promise.resolve()
      .then(() => run({ noteProgress }))
      .then((result) => {
        state = {
          status: "complete",
          startedAt,
          finishedAt: new Date().toISOString(),
          result,
          error: null,
          progress: state.progress,
        };
        return result;
      })
      .catch((err) => {
        state = {
          status: "failed",
          startedAt,
          finishedAt: new Date().toISOString(),
          result: err?.diagnostics || null,
          error: err?.message || "Sync failed",
          progress: state.progress,
        };
        throw err;
      })
      .finally(() => {
        active = null;
      });
    active = promise;
    return { started: true, promise };
  }

  return {
    snapshot,
    noteProgress,
    start,
    isRunning: () => Boolean(active),
  };
}
