/**
 * Read-only deployed pilot hash comparison.
 * A normal run does not read the live server. --compare is the separately approved command.
 * It never writes or replaces deployed files.
 */
import { compareDeployedPilotSources, describePilotHashCompare } from "../utils/giniPilotSourceHashes.js";

if (!process.argv.includes("--compare")) {
  console.log(JSON.stringify(describePilotHashCompare()));
  process.exit(process.argv.includes("--describe") ? 0 : 2);
}

const report = compareDeployedPilotSources(process.env.BROWNSTORE_SERVER_ROOT);
console.log(JSON.stringify(report));
process.exit(report.exitCode ?? 3);
