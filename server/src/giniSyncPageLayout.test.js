import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { translations } from "../../client/src/i18n.js";
import { UNIFIED_BLOCKER_KEYS, storedCount, unifiedActionLabel, unifiedBlockerLines, unifiedRowLane, unifiedRowReady, unifiedStageLabel } from "../../client/src/components/admin/platform/giniSyncAllDisplay.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const page = fs.readFileSync(path.join(root, "client/src/components/admin/platform/GiniSyncAll.jsx"), "utf8");
const i18n = fs.readFileSync(path.join(root, "client/src/i18n.js"), "utf8");

describe("GINI sync page layout", () => {
  it("keeps two primary cards and does not enable a closed send action", () => {
    assert.match(page, /data-gini-full-sync-card="true"/);
    assert.match(page, /data-gini-changed-sync-card="true"/);
    assert.match(page, /data-gini-advanced="true"/);
    assert.match(page, /disabled=\{!canStartCatalog\}/);
    assert.match(page, /disabled=\{!canStartChangedSync\}/);
    assert.match(page, /disabled=\{!canSend \|\| !limitOk\}/);
    assert.match(page, /disabled=\{!canReplaceImage\}/);
    assert.match(page, /unified\?\.writesEnabled !== true/);
    assert.equal(page.includes("process.env"), false);
    assert.equal(page.includes('scope: "changed"'), false);
    for (const key of ["giniFullSyncCardHint", "giniChangedSyncCardHint", "giniAdvancedTitle", "giniSyncSummaryReadyNote", "giniUnifiedLaneVendors", "giniUnifiedFilterCanonical", "giniUnifiedFilterExcluded", "giniBlockerOwnershipUnverified", "giniBlockerMissingVariantApproval", "giniBlockerMissingMapping", "giniBlockerLookupUncertain"]) {
      assert.equal((i18n.match(new RegExp(`${key}:`, "g")) || []).length, 3, key);
    }
    for (const filter of ["canonical", "regular", "variants", "vendors", "blocked", "excluded"]) {
      assert.match(page, new RegExp(`data-gini-unified-filter=\\{id\\}`));
      assert.match(page, new RegExp(`"${filter}"`));
    }
    assert.match(page, /data-gini-canonical-total=/);
    assert.match(page, /data-gini-excluded-total=/);
    assert.match(page, /giniUnifiedSyncStatus\(\{ page, group \}\)/);
  });

  it("does not treat an ownership or missing SKU blocker as ready", () => {
    assert.equal(unifiedRowReady({ action: "CREATE", reasons: [] }), true);
    assert.equal(unifiedRowReady({ action: "UPDATE", reasons: [] }), true);
    assert.equal(unifiedRowReady({ action: "CREATE", reasons: ["ownership_unverified"] }), false);
    assert.equal(unifiedRowReady({ action: "UPDATE", reasons: ["missing_variant_sku_approval"] }), false);
    assert.equal(unifiedRowReady({ action: "BLOCKED", reasons: [] }), false);
    assert.equal(unifiedRowLane({ flow: "simple", reasons: [] }), "regular");
    assert.equal(unifiedRowLane({ flow: "variant", reasons: ["missing_variant_sku_approval"] }), "variants");
    assert.equal(unifiedRowLane({ flow: "variant", reasons: ["ownership_unverified"] }), "vendors");
    assert.equal(storedCount({ readyCreate: 0 }, "readyCreate"), 0);
    assert.equal(storedCount({ readyCreate: 12 }, "missing"), null);
    assert.equal(storedCount(null, "total"), null);
    const lines = unifiedBlockerLines({
      reasons: ["ownership_unverified", "missing_variant_sku_approval", "missing_mapping", "lookup_uncertain"],
      messages: ["stored ownership", "stored approval", "stored mapping", "stored identity"],
    }, {
      giniBlockerOwnershipUnverified: "No verified owner.",
      giniBlockerMissingVariantApproval: "Missing variant approval.",
      giniBlockerMissingMapping: "Missing category mapping.",
      giniBlockerLookupUncertain: "Remote identity was not confirmed.",
    });
    assert.deepEqual(lines, [
      "No verified owner.",
      "Missing variant approval.",
      "Missing category mapping.",
      "Remote identity was not confirmed.",
    ]);
  });

  it("translates every unified preview blocker and status in Kurdish, English, and Arabic", () => {
    const highlighted = [
      "duplicate_parent_sku",
      "duplicate_parent_not_counted",
      "ownership_unverified",
      "other_vendor_owns_parent",
      "missing_variant_sku_approval",
      "missing_mapping",
      "lookup_uncertain",
      "missing_attribute",
      "size_attribute_unverified",
    ];
    for (const lang of ["ku", "en", "ar"]) {
      const t = translations[lang];
      assert.equal(typeof t.giniBlockerUnknown, "string", lang);
      assert.equal(typeof t.giniUnifiedStagePending, "string", lang);
      for (const key of Object.values(UNIFIED_BLOCKER_KEYS)) {
        assert.equal(typeof t[key], "string", `${lang} ${key}`);
        assert.equal(/^[a-z0-9_]+$/.test(t[key]), false, `${lang} ${key}`);
      }
      const lines = unifiedBlockerLines({
        reasons: [...highlighted, "not_a_real_code"],
        messages: ["not_a_real_code"],
      }, t);
      assert.equal(lines.length, highlighted.length + 1);
      assert.equal(lines.includes("not_a_real_code"), false);
      assert.equal(lines.some((line) => /^[a-z0-9_]+$/.test(line)), false);
      assert.equal(lines.at(-1), t.giniBlockerUnknown);
      assert.equal(unifiedActionLabel("CREATE", t), t.giniUnifiedCreate);
      assert.equal(unifiedActionLabel("BLOCKED", t), t.giniUnifiedBlocked);
      assert.equal(unifiedActionLabel("mystery", t), "");
      assert.equal(unifiedStageLabel("pending", t), t.giniUnifiedStagePending);
      assert.equal(unifiedStageLabel("blocked", t), t.giniUnifiedBlocked);
    }
    assert.match(page, /unifiedActionLabel\(row\.action, t\)/);
    assert.match(page, /data-gini-unified-action=\{row\.action\}/);
    assert.match(page, /data-gini-unified-reasons=/);
  });
});
