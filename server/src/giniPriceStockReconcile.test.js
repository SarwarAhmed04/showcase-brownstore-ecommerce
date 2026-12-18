import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { WRITE_GATE_NAMES } from "./utils/giniPriceStockReconcile.js";
import {
  fixtureReconciliationReport,
  fixtureReconciliationSource,
  priceStockWriteGateEnabled,
  reconcilePriceStockCatalog,
} from "./utils/giniPriceStockReconcile.js";

function closed(report) {
  assert.equal(report.liveGets, 0);
  assert.equal(report.writesEnabled, false);
  assert.equal(report.authorizesWrite, false);
  assert.equal(report.automaticRetry, false);
  assert.equal(report.persisted, false);
  assert.equal(report.latchFilesRead, false);
  assert.equal(report.retainedRows, 0);
  assert.equal(report.sku8096LatchCount, 6);
}

test("the fixture catalog reconciles from local evidence without inferring absence", async () => {
  const report = await fixtureReconciliationReport();
  closed(report);
  assert.equal(report.refused, false);
  assert.equal(report.remoteVerification, "not_requested");
  assert.equal(report.categoryTreeSource, "caller_supplied_local");
  assert.equal(report.scanned, 9);
  assert.equal(report.pages, 3);
  assert.equal(report.maxPageLength, 3);
  assert.equal(report.counts.REQUIRES_CREATE, 0);
  assert.equal(report.remoteEvidenceCounts.fresh_remote, 0);
  assert.equal(report.remoteEvidenceCounts.not_requested, 9);
  assert.equal(report.counts.OWNERSHIP_CONFLICT, 2);
  assert.equal(report.counts.MISSING_MAPPING, 1);
  assert.equal(report.counts.BLOCKED, 1);
  assert.ok(report.counts.UNCERTAIN >= 4);
  assert.equal(report.localDeltaCounts.price, 1);
  assert.equal(report.localDeltaCounts.unchanged, 1);
  const codes = new Map(report.examples.map((row) => [row.sku, row.code]));
  assert.equal(codes.get("11819"), "create_pilot_refused");
  assert.equal(codes.get("HB-632"), "historical_sku_hold");
  assert.equal(codes.get("AUDIT-1"), "update_uncertain");
  assert.equal(codes.get("SAFE-3"), "missing_mapping");
  assert.equal(codes.get("SAFE-1"), "lookup_evidence_missing");
  assert.equal(codes.get("SAFE-2"), "confirmed_send_unverified");
  assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
  assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
});

test("stored create hashes and allowlists stay unchanged", async () => {
  const source = fixtureReconciliationSource();
  const evidence = await source.readPageEvidence();
  const sku8096 = evidence.sends.find((row) => row.sku === "8096");
  const before = sku8096.createPayloadHash;
  Object.freeze(sku8096);
  const report = await reconcilePriceStockCatalog(source, { pageSize: 3 });
  closed(report);
  assert.equal(sku8096.createPayloadHash, before);
  assert.equal(sku8096.createPayloadHash, sku8096.payloadHash);
});

test("fresh remote evidence is explicit and SKU 11819 never receives it", async () => {
  let lookups = 0;
  const report = await fixtureReconciliationReport({
    freshRemote: {
      get(productId) {
        lookups += 1;
        if (productId === "64b0000000000000000000a1") {
          return { verified: true, found: { exists: false, state: "absent", sku: "SAFE-1" } };
        }
        if (productId === "6ac61c73d59261fbdd385beb") {
          return { verified: true, found: { exists: false, state: "absent", sku: "11819" } };
        }
        return null;
      },
    },
  });
  closed(report);
  assert.equal(report.liveGets, 0);
  assert.equal(report.counts.REQUIRES_CREATE, 1);
  assert.equal(report.remoteEvidenceCounts.fresh_remote, 1);
  const blocked = report.examples.find((row) => row.sku === "11819");
  assert.equal(blocked.code, "create_pilot_refused");
  assert.equal(blocked.remoteVerification, "not_requested");
  assert.equal(blocked.blockedBeforeLookup, true);
  assert.equal(lookups > 0, true);
});

test("a paged catalog keeps one page and records runtime", async () => {
  const total = 400;
  const pageSize = 20;
  const products = Array.from({ length: total }, (_unused, index) => {
    const id = `64b00000000000000000${String(index).padStart(4, "0")}`;
    return {
      _id: id,
      itemCode: `BULK-${index}`,
      price: 2000,
      isActive: true,
      collectionId: "collection-care",
      collectionName: { _id: "collection-care" },
      brand: { name: "COSRX" },
      name: { en: "Bulk", ar: "منتج" },
      description: { ar: "وصف" },
      variants: [{ color: { en: "blue" }, images: [{ url: "/uploads/products/patch.webp" }], sizes: [{ size: "one", stockQuantity: 2 }] }],
    };
  });
  const pageOf = (afterId, limit) => products.filter((row) => String(row._id) > String(afterId || "")).slice(0, limit);
  const source = {
    async loadShared() {
      return {
        commissionRules: [{ scope: "all", percentage: 0, isActive: true, targetId: "all" }],
        categories: [{ id: "9", name: "Care", isActive: true, subcategories: [{ id: "21", name: "Skin", isActive: true }] }],
        protectedKeys: new Set(),
      };
    },
    async readIdPage({ afterId, limit }) {
      return pageOf(afterId, limit).map((row) => ({ _id: row._id, itemCode: row.itemCode }));
    },
    async readProductPage({ afterId, limit }) {
      return pageOf(afterId, limit);
    },
    async readPageEvidence() {
      return { sends: [], attempts: [], audits: [], createResults: [], taxonomy: [{ brownCollectionId: "collection-care", values: { categoryId: "9", subcategoryId: "21" } }] };
    },
  };
  const report = await reconcilePriceStockCatalog(source, { pageSize });
  closed(report);
  assert.equal(report.scanned, total);
  assert.equal(report.pages, total / pageSize);
  assert.equal(report.maxPageLength, pageSize);
  assert.equal(report.ownerIndexEntries, total);
  assert.equal(report.counts.REQUIRES_CREATE, 0);
  assert.equal(report.memory.maxPageLength, pageSize);
  assert.ok(report.runtimeMs >= 0);
  assert.ok(report.memory.heapAfter > 0);
  assert.ok(report.runtimeMs < 10000);
});

test("an enabled write gate refuses the run before scanning", async () => {
  assert.equal(WRITE_GATE_NAMES.length, 28);
  assert.equal(priceStockWriteGateEnabled({}), false);
  const previous = process.env.GINI_UPDATE_WRITES_ENABLED;
  process.env.GINI_UPDATE_WRITES_ENABLED = "true";
  try {
    const report = await fixtureReconciliationReport();
    closed(report);
    assert.equal(report.refused, true);
    assert.equal(report.code, "write_gates_enabled");
    assert.equal(report.scanned, 0);
    assert.equal(report.liveGets, 0);
  } finally {
    if (previous === undefined) delete process.env.GINI_UPDATE_WRITES_ENABLED;
    else process.env.GINI_UPDATE_WRITES_ENABLED = previous;
  }
});

test("the reconciler and runner have no write or live request path", () => {
  const source = fs.readFileSync(new URL("./utils/giniPriceStockReconcile.js", import.meta.url), "utf8");
  const runner = fs.readFileSync(new URL("./scripts/giniPriceStockReconcile.js", import.meta.url), "utf8");
  for (const token of ["performGini", "updateOne", "insertOne", "deleteOne", "findOneAndUpdate", "mongoose"]) {
    assert.equal(source.includes(token), false, token);
    assert.equal(runner.includes(token), false, token);
  }
  assert.equal(runner.includes("Production execution is not enabled"), true);
  assert.equal(runner.includes("--fixtures"), true);
});
