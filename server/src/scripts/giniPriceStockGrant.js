/**
 * One-time verify-role find grant.
 * Each mode requires its own approval value. This file does not connect
 * unless that value is present, and it does not print credentials.
 */
import { beginGrant } from "../utils/giniPriceStockProduction.js";

const flags = ["--dry-run", "--grant", "--verify", "--rollback"].filter((flag) => process.argv.includes(flag));
const mode = flags.length === 1 ? flags[0].slice(2) : "";

if (!mode) {
  console.log(JSON.stringify({
    refused: true,
    code: "approval_rejected",
    connected: false,
    message: "Production execution is not approved. This command does not connect.",
  }));
  process.exit(3);
}

const decision = await beginGrant(mode, process.env, { argv: process.argv });
console.log(JSON.stringify(decision));
process.exit(decision.exitCode ?? 3);
