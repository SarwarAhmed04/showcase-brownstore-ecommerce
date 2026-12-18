/**
 * Persistence comparison for the accepted three-document ownership commit.
 * This module does not write, connect, or enable a save.
 */
import { assessOwnershipTransactionSupport } from "./giniSkuOwnership.js";
import { REQUIRED_OWNERSHIP_INDEXES, SKU_COORDINATION_ENABLED } from "./giniSkuCoordination.js";

export function assessAtomicOwnershipCommit({ hello = null, indexesVerified = false } = {}) {
  const transaction = assessOwnershipTransactionSupport(hello);
  const closed = {
    accepted: false,
    executed: false,
    writes: 0,
    persisted: false,
    saveEnabled: false,
    authorizesSend: false,
    authorizesRetry: false,
    automaticRelease: false,
    indexesCreated: false,
    enabled: SKU_COORDINATION_ENABLED,
  };
  if (!transaction.supported) return Object.freeze({ ...closed, code: "transaction_unsupported", transactionReady: false });
  if (indexesVerified !== true) return Object.freeze({ ...closed, code: "indexes_unverified", transactionReady: true });
  return Object.freeze({ ...closed, code: "ownership_save_not_enabled", transactionReady: true, indexesVerified: true });
}

export function compareOwnershipPersistence() {
  return Object.freeze({
    recommended: "replica_set_transaction",
    independentWrites: "rejected",
    saveEnabled: false,
    approaches: Object.freeze({
      replicaSet: Object.freeze({
        id: "A",
        commit: "one transaction across giniskuownerships, giniskucoordinations, and giniskuownershipaudits",
        equivalent: true,
        acceptedModel: true,
        requiresReplicaSet: true,
        downtime: "unmeasured; the window stays open until every checkpoint passes or rollback finishes",
        rollback: "restore the full backup and start mongod with the previous standalone configuration; do not drop existing collections",
      }),
      singleDocument: Object.freeze({
        id: "B",
        commit: "one findOneAndUpdate can hold owner, epoch, holder, and an embedded event",
        equivalent: false,
        acceptedModel: false,
        reason: "the append-only audit collection would be a second write and can miss the commit",
        requiresReplicaSet: false,
      }),
    }),
    requiredIndexes: REQUIRED_OWNERSHIP_INDEXES.length,
  });
}
