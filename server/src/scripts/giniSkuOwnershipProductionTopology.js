/**
 * Prints the production topology plan.
 * A normal run does not connect. --production-read is the separately approved command.
 */
import { beginProductionTopologyRead, describeProductionTopologyCommand } from "../utils/giniSkuOwnershipProductionTopology.js";

const productionRead = process.argv.includes("--production-read");
const harness = process.argv.includes("--isolated-harness");
if (!productionRead && !harness) {
  console.log(JSON.stringify(describeProductionTopologyCommand()));
  process.exit(process.argv.includes("--describe") ? 0 : 2);
}

const report = await beginProductionTopologyRead(process.argv, process.env);
console.log(JSON.stringify(report));
process.exit(report.exitCode ?? 3);
