/**
 * Checklist for a possible authenticated standalone-to-replica-set migration.
 * Nothing in this module connects, changes configuration, or authorizes a restart.
 */
export function officialManualFor(version) {
  const match = /^(\d+)\.(\d+)\.\d+$/.exec(String(version || ""));
  if (!match) return Object.freeze({ applicable: false, code: "server_version_required", convertStandalone: "", keyFileAccessControl: "" });
  const tag = `${match[1]}.${match[2]}`;
  return Object.freeze({
    applicable: true,
    code: "manual_selected",
    versionTag: tag,
    convertStandalone: `https://www.mongodb.com/docs/v${tag}/tutorial/convert-standalone-to-replica-set/`,
    keyFileAccessControl: `https://www.mongodb.com/docs/v${tag}/tutorial/deploy-replica-set-with-keyfile-access-control/`,
    stopIfPageMissing: true,
  });
}

export function ownershipMigrationRunbook() {
  return Object.freeze({
    executed: false,
    productionChanges: false,
    migrationAuthorized: false,
    saveEnabled: false,
    assumesSingleRestart: false,
    promisesDowntime: false,
    downtime: "unmeasured",
    authentication: Object.freeze({
      staysEnabled: true,
      disableAuthentication: false,
      elevateBrownstoreAdmin: false,
      clientMechanism: "SCRAM-SHA-256",
      authSource: "admin",
      internalAuthentication: "keyFile or x509, chosen from the official manual for the reported server version",
      keyFileInRepository: false,
    }),
    network: Object.freeze({
      bindIp: "127.0.0.1",
      addPublicBind: false,
    }),
    versionSource: "buildInfo.version from the production topology verifier",
    prerequisites: Object.freeze([
      "The production topology verifier has been separately approved and its sanitized report is recorded.",
      "The report includes an exact server version, standalone topology, and transactionSupported false.",
      "The official manual for that exact major.minor version is the only configuration source.",
      "A consistent backup of the whole data directory, authorization metadata, and server configuration has been restored in an isolated environment of the same server version.",
      "All 28 write gates and the IBSHER pause state are recorded and remain unchanged.",
      "Pinned pilot-script hashes are compared again on the deployed host.",
      "Replica-set initiation is assigned to a principal that already holds replSetConfigure.",
      "The five missing find permissions stay on their own administration track.",
    ]),
    proposedCommands: Object.freeze([
      Object.freeze({ id: "describe", command: "node src/scripts/giniSkuOwnershipProductionTopology.js --describe", connects: false }),
      Object.freeze({ id: "read", command: "node src/scripts/giniSkuOwnershipProductionTopology.js", connects: false, approval: "separate", credential: "existing brownstore-gini-verify credential file" }),
    ]),
    checkpoints: Object.freeze([
      "Record the verifier report before any configuration edit.",
      "Record PM2 process state and the 28 gate booleans. Do not restart PM2.",
      "Record whether the IBSHER pause file or pause setting is present. Leave it unchanged.",
      "Stop mongod only after the backup is known to restore.",
      "Keep security.authorization enabled. Add internal authentication required by that version. Keep net.bindIp at 127.0.0.1.",
      "Start mongod with the existing dbPath. Confirm the previous users still authenticate.",
      "A separately authorized principal runs rs.initiate for one member at 127.0.0.1:27017.",
      "Run the verifier again. Proceed only if it reports a replica set, sessions, wire version 7 or newer, and a writable primary.",
      "Observe application reads and PM2 status. A process restart is a separate approval.",
      "Rehearse an abort-only ownership transaction. Leave Save disabled.",
      "Create the four unique indexes only under a later approval, and only after the duplicate preflight is clean.",
    ]),
    rollbackConditions: Object.freeze([
      "mongod does not become healthy",
      "an existing database user cannot authenticate",
      "authorization is disabled or bindIp is no longer loopback",
      "the verifier does not show the approved replica-set name and a writable primary",
      "any of the 28 write gates changes",
      "the IBSHER pause state changes",
      "the application read path does not recover",
      "the restore rehearsal for this backup did not succeed",
    ]),
    rollback: Object.freeze([
      "Stop mongod under its own approval.",
      "Restore the full data directory and the previous server configuration from the backup.",
      "Start mongod as the previous authenticated standalone, without a replica-set name.",
      "Run the topology verifier and confirm standalone, the same user, and transactionSupported false.",
      "Confirm the 28 gates and the IBSHER pause match the recorded values.",
      "Do not drop databases and do not restart PM2 unless that restart is separately approved.",
    ]),
    backup: Object.freeze({
      sufficientScope: "complete data directory, admin authorization data, local database, and the mongod configuration and service definition",
      brownstoreOnlyDump: false,
      consistentMethod: "copy the data directory and configuration while mongod is stopped",
      restoreRehearsal: "same server version, authorization enabled, a port other than 27017, and a separate data directory",
    }),
    indexes: Object.freeze({
      separateApproval: true,
      collections: Object.freeze(["giniskuownerships", "giniskuownershipaudits", "giniskucoordinations"]),
      createBeforeTransactionProof: false,
    }),
    permissions: Object.freeze({
      separateApproval: true,
      unreadCollections: Object.freeze([
        "commissions",
        "giniproductupdateaudits",
        "ginisyncproductresults",
        "ginivariantparentowners",
        "catalogblocks",
      ]),
      action: "an existing principal with grantRole on admin and grantRole plus revokeRole on brownstore grants find only",
      changeBrownstoreAdmin: false,
    }),
  });
}
