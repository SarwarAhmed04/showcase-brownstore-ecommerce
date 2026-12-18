/**
 * Local fixture runner for price/stock reconciliation.
 * This command does not connect to a database and does not call Gini.
 * Production execution is intentionally unavailable.
 */
import { fixtureReconciliationReport } from "../utils/giniPriceStockReconcile.js";
import { describeReadOnlyAdapter } from "../utils/giniPriceStockReconcileMongo.js";
import { beginLimitedVerify, beginProductionReconcile } from "../utils/giniPriceStockProduction.js";

const fixtures = process.argv.includes("--fixtures");
const describe = process.argv.includes("--describe");
const production = process.argv.includes("--read-only-reconcile");
const limited = process.argv.includes("--limited-verify");

if (production && limited) {
  console.log(JSON.stringify({
    refused: true,
    code: "approval_rejected",
    connected: false,
    message: "Production execution is not approved. This command does not connect.",
  }));
  process.exit(3);
}

if (limited) {
  const decision = await beginLimitedVerify(process.argv, process.env);
  console.log(JSON.stringify(decision));
  process.exit(decision.exitCode ?? 3);
}

if (production) {
  const decision = await beginProductionReconcile(process.argv, process.env);
  console.log(JSON.stringify(decision));
  process.exit(decision.exitCode ?? 3);
}

if (describe) {
  console.log(JSON.stringify(describeReadOnlyAdapter(), null, 2));
  process.exit(0);
}

if (!fixtures) {
  console.log("Refusing to connect. Run with --fixtures for the local fixture report, or --describe for the read-only adapter requirements. Production execution is not enabled.");
  process.exit(2);
}

const report = await fixtureReconciliationReport();
console.log(JSON.stringify(report, null, 2));
