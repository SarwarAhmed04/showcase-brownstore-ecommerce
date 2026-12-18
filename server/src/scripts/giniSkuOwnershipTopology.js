/**
 * Prints the read-only ownership topology plan.
 * This command does not connect to production and does not create indexes.
 */
import { beginOwnershipTopologyRead, describeOwnershipTopologyCommand } from "../utils/giniSkuOwnershipTopology.js";

const isolated = process.argv.includes("--isolated-harness");
const plan = describeOwnershipTopologyCommand();

if (!isolated) {
  console.log(JSON.stringify(plan));
  process.exit(process.argv.includes("--describe") ? 0 : 2);
}

const report = await beginOwnershipTopologyRead(process.argv, process.env);
console.log(JSON.stringify(report));
process.exit(report.exitCode ?? 3);
