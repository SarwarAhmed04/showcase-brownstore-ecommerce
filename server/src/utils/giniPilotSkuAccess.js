/**
 * Decides whether a later SKU selection may read the Hostinger catalog.
 * It reuses the existing loopback identity check and privilege classifier.
 * It does not connect, read an environment file, or issue a database command.
 */
import { OWNERSHIP_PRODUCTION_PREVIEW } from "./giniOwnershipProductionContext.js";
import { classifyPhase14Privileges } from "./giniReadOnlyPrivileges.js";
import { evaluateLoopbackAuthorization } from "../scripts/giniProductionPreflight.js";

const RESULT_KEYS = Object.freeze([
  "ready",
  "blocker",
  "databaseName",
  "writesIssued",
  "indexesCreated",
  "applicationStartup",
]);

const WRITE_COMMANDS = new Set([
  "insert",
  "update",
  "delete",
  "findAndModify",
  "createIndexes",
  "dropIndexes",
  "create",
  "drop",
  "collMod",
]);

function verdict(blocker, databaseName = "") {
  const view = {
    ready: blocker === "",
    blocker,
    databaseName: blocker === "" ? databaseName : "",
    writesIssued: 0,
    indexesCreated: 0,
    applicationStartup: false,
  };
  return Object.fromEntries(RESULT_KEYS.map((key) => [key, view[key]]));
}

function commandList(observation) {
  const commands = Array.isArray(observation?.commands) ? observation.commands : [];
  return commands.map((command) => String(command || ""));
}

/**
 * Fail closed unless the existing Hostinger fingerprint and a classified
 * read-only privilege list both match. A readOnly flag is not that list.
 */
export function verifyPilotSkuProductionAccess(observation) {
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) {
    return verdict("authorization_missing");
  }
  if (observation.uri || observation.mongoUrl || observation.connectionString) {
    return verdict("authorization_missing");
  }
  if (observation.error || observation.databaseError) return verdict("database_read_failed");
  if (observation.applicationStartup === true || observation.seeding === true || observation.backgroundSync === true) {
    return verdict("application_startup_rejected");
  }
  const commands = commandList(observation);
  if (commands.some((command) => command === "createIndexes" || command === "dropIndexes")) {
    return verdict("index_creation_rejected");
  }
  if (commands.some((command) => WRITE_COMMANDS.has(command))) return verdict("write_rejected");
  if (observation.confirmProduction !== true) return verdict("authorization_missing");
  if (observation.databaseName !== "brownstore" || observation.databaseSource !== "hostinger") {
    return verdict("database_source_unverified");
  }
  const identity = evaluateLoopbackAuthorization({
    confirmProduction: true,
    allowLoopback: observation.allowLoopback === true,
    loopback: true,
    databaseName: observation.databaseName,
    deployment: observation.deployment,
    merchant: observation.merchant,
    preview: observation.preview,
  });
  if (identity.reason !== "verified_production_loopback") return verdict("production_identity_unverified");
  if (observation.readOnly === false || observation.canWrite === true) return verdict("read_only_unverified");
  const privileges = classifyPhase14Privileges(observation.authInfo);
  if (privileges.classification !== "read_only") return verdict("read_only_unverified");
  const preview = observation.preview || {};
  const countsMatch = Object.entries(OWNERSHIP_PRODUCTION_PREVIEW).every((entry) => Number(preview[entry[0]]) === entry[1]);
  if (!countsMatch) return verdict("production_identity_unverified");
  return verdict("", "brownstore");
}
