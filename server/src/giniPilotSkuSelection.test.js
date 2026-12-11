import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { decidePilotCandidate, selectPilotSkuCandidate } from "./services/giniPilotSkuSelection.js";

const FIRST_ID = "64b000000000000000000010";
const SECOND_ID = "64b000000000000000000020";
const KEYS = Object.freeze(["selected", "productId", "sku", "blocker", "remotePresence"]);

function plan(sku, extra = {}) {
  return {
    productId: extra.productId || FIRST_ID,
    sku,
    giniMode: extra.giniMode === undefined ? "SIMPLE_PRODUCT" : extra.giniMode,
    blockers: extra.blockers || [],
    duplicateProductIds: extra.owners || [extra.productId || FIRST_ID],
    lookupState: "skipped",
  };
}

function candidate(sku, extra = {}) {
  const body = plan(sku, extra);
  return {
    _id: body.productId,
    plan: body,
    owners: extra.owners || body.duplicateProductIds,
    openUncertainWrite: extra.openUncertainWrite === true,
    updateInProgress: extra.updateInProgress === true,
    createStatus: extra.createStatus,
    send: extra.send,
    activeJob: extra.activeJob === true,
  };
}

function assertShape(view) {
  assert.deepEqual(Object.keys(view), [...KEYS]);
  assert.equal(view.remotePresence, "unknown");
}

test("an eligible simple product is selected without claiming a Gini record", async () => {
  const savedId = "4242";
  const first = candidate("SAFE-2", {
    send: { sku: "SAFE-2", giniProductId: savedId, payloadHash: "abc" },
  });
  const second = candidate("SAFE-3", { productId: SECOND_ID, owners: [SECOND_ID] });
  let inspected = 0;
  const selected = await selectPilotSkuCandidate({
    products: [second, first],
    inspect: async (item) => {
      inspected += 1;
      return item;
    },
  });
  assertShape(selected);
  assert.equal(selected.selected, true);
  assert.equal(selected.productId, FIRST_ID);
  assert.equal(selected.sku, "SAFE-2");
  assert.equal(selected.blocker, "");
  assert.equal(JSON.stringify(selected).includes(savedId), false);
  assert.equal(inspected, 1);
});

test("a variant product is rejected", () => {
  const decision = decidePilotCandidate(candidate("SAFE-2", { giniMode: null }));
  assertShape(decision);
  assert.equal(decision.selected, false);
  assert.equal(decision.blocker, "variant_sync_not_in_scope");
  assert.equal(decision.sku, "");
});

test("a duplicate SKU is rejected", () => {
  const decision = decidePilotCandidate(candidate("SAFE-2", {
    owners: [FIRST_ID, SECOND_ID],
  }));
  assertShape(decision);
  assert.equal(decision.blocker, "duplicate_brownstore_sku");
});

test("a completed pilot is rejected", () => {
  const decision = decidePilotCandidate(candidate("TSF01PBEU"));
  assertShape(decision);
  assert.equal(decision.blocker, "completed_pilot_replay_refused");
});

test("a blocked pilot is rejected", () => {
  const decision = decidePilotCandidate(candidate("WK101AI---WK1100GR"));
  assertShape(decision);
  assert.equal(decision.blocker, "blocked_pilot_replay_refused");
});

test("SKU 38104 is rejected", () => {
  const decision = decidePilotCandidate(candidate("38104"));
  assertShape(decision);
  assert.equal(decision.blocker, "ownership_conflict");
});

test("an uncertain write or unresolved create is rejected", () => {
  const write = decidePilotCandidate(candidate("SAFE-2", { openUncertainWrite: true }));
  const created = decidePilotCandidate(candidate("SAFE-2", { createStatus: "uncertain" }));
  assert.equal(write.blocker, "update_uncertain");
  assert.equal(created.blocker, "unresolved_create");
  assert.equal(write.selected, false);
  assert.equal(created.selected, false);
});

test("an active synchronization job blocks selection before products are read", async () => {
  let reads = 0;
  const decision = await selectPilotSkuCandidate({
    activeJob: true,
    readProducts: async () => {
      reads += 1;
      return [candidate("SAFE-2")];
    },
  });
  assertShape(decision);
  assert.equal(decision.blocker, "active_sync_job");
  assert.equal(reads, 0);
});

test("an invalid SKU is rejected", () => {
  const empty = decidePilotCandidate(candidate(""));
  const listed = decidePilotCandidate(candidate("BAD,SKU"));
  assert.equal(empty.blocker, "invalid_sku");
  assert.equal(listed.blocker, "invalid_sku");
});

test("missing category mapping is rejected", () => {
  const decision = decidePilotCandidate(candidate("SAFE-2", { blockers: ["missing_mapping"] }));
  assertShape(decision);
  assert.equal(decision.blocker, "missing_mapping");
});

test("no eligible candidate returns a blocker", async () => {
  const decision = await selectPilotSkuCandidate({ products: [] });
  assertShape(decision);
  assert.equal(decision.selected, false);
  assert.equal(decision.blocker, "no_eligible_candidate");
  assert.equal(decision.productId, "");
});

test("a database read failure returns a blocker and the scan stays capped", async () => {
  const failed = await selectPilotSkuCandidate({
    readProducts: async () => {
      throw new Error("read failed");
    },
  });
  assertShape(failed);
  assert.equal(failed.blocker, "database_read_failed");

  let seen = 0;
  const capped = await selectPilotSkuCandidate({
    scanLimit: 1,
    products: [candidate(""), candidate("SAFE-3", { productId: SECOND_ID, owners: [SECOND_ID] })],
    inspect: async (item) => {
      seen += 1;
      return item;
    },
  });
  assert.equal(capped.blocker, "no_eligible_candidate");
  assert.equal(seen, 1);

  const source = fs.readFileSync(new URL("./services/giniPilotSkuSelection.js", import.meta.url), "utf8");
  assert.equal(source.includes("performGiniRequest"), false);
  assert.equal(source.includes("updateOne"), false);
  assert.equal(source.includes(".create("), false);
  assert.equal(source.includes("modelReads === true"), true);
});
