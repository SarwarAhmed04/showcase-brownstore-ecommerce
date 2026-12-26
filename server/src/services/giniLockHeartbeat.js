import { GiniClientError } from "./giniClient.js";
import { heartbeatGiniProductWriteLock } from "./giniProductWriteLock.js";
import { heartbeatGiniCreateLock } from "./giniCreateLock.js";

const DEFAULT_HEARTBEAT_MS = 15000;

let heartbeatMs = DEFAULT_HEARTBEAT_MS;

export function setGiniLockHeartbeatMs(value) {
  const next = Number(value);
  heartbeatMs = Number.isFinite(next) && next > 0 ? next : DEFAULT_HEARTBEAT_MS;
}

export function giniLockHeartbeatMs() {
  return heartbeatMs;
}

export function startGiniLockHeartbeat({
  renewWorker,
  merchantId,
  brownstoreProductId,
  owner,
  sku = "",
} = {}) {
  let lost = false;
  let stopped = false;
  const tick = async () => {
    if (stopped || lost) return;
    try {
      if (typeof renewWorker === "function") await renewWorker();
      if (merchantId && brownstoreProductId && owner) {
        await heartbeatGiniProductWriteLock({ merchantId, brownstoreProductId, owner });
      }
      if (merchantId && sku && owner) {
        await heartbeatGiniCreateLock({ merchantId, sku, owner });
      }
    } catch {
      lost = true;
    }
  };
  const timer = setInterval(() => {
    tick().catch(() => {
      lost = true;
    });
  }, heartbeatMs);
  if (typeof timer.unref === "function") timer.unref();
  return {
    lostOwnership() {
      return lost;
    },
    async assertOwned() {
      await tick();
      if (lost) {
        throw new GiniClientError("Gini lock ownership was lost.", {
          status: 409,
          code: "lost_lock_ownership",
        });
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
