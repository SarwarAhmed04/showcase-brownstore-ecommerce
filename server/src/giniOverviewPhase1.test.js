import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { placeOverviewFirst } from "../../client/src/utils/platformSectionOrder.js";
import { elryanPlatformSectionEntries, withElryanSharedSections } from "../../client/src/utils/elryanCategoryMappingPage.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (relative) => fs.readFileSync(path.join(root, relative), "utf8");

const SHARED = [
  ["overview", "overviewTab"],
  ["mapping", "categoryMapping"],
  ["availability", "availabilityTab"],
  ["commissions", "existingCommissions"],
  ["products", "products"],
  ["excel", "excelTab"],
  ["api", "partnerApi"],
];

describe("platform overview phase 1", () => {
  it("puts Overview first for GINI, Miswag, and Elryan", () => {
    const gini = placeOverviewFirst([
      ["connection", "giniApiConnection"],
      ["syncOne", "giniSyncOneTitle"],
      ["variantSync", "giniVariantSyncTitle"],
      ["syncAll", "giniSyncAllTitle"],
      ...SHARED,
    ]).map(([id]) => id);
    const miswag = placeOverviewFirst([
      ["connection", "miswagApiConnection"],
      ["syncAll", "miswagSyncAllTitle"],
      ["mappingCategories", "miswagMappingCategories"],
      ...SHARED.filter(([id]) => id !== "mapping"),
    ]).map(([id]) => id);
    const elryan = withElryanSharedSections(elryanPlatformSectionEntries(), SHARED).map(([id]) => id);

    for (const ids of [gini, miswag, elryan]) {
      assert.equal(ids[0], "overview");
      assert.equal(ids.filter((id) => id === "overview").length, 1);
    }
    assert.equal(gini.includes("variantSync"), true);
    assert.equal(gini.includes("mapping"), true);
    assert.equal(miswag.includes("mappingCategories"), true);
    assert.equal(miswag.includes("mapping"), false);
    assert.equal(elryan.includes("elryanCategoryMapping"), true);
    assert.equal(elryan.includes("mapping"), false);

    const sidebar = read("client/src/components/admin/platform/PlatformSidebar.jsx");
    assert.equal(sidebar.split("placeOverviewFirst(").length, 3);
  });

  it("keeps GINI overview read-only and leaves sync actions disabled", () => {
    const overview = read("client/src/components/admin/platform/GiniPlatformOverview.jsx");
    const i18n = read("client/src/i18n.js");
    for (const key of [
      "giniOverviewTotal",
      "giniOverviewReady",
      "giniOverviewBlocked",
      "giniOverviewVerified",
      "giniOverviewFullPreview",
      "giniOverviewChangedPreview",
      "giniOverviewFullSync",
      "giniOverviewChangedSync",
      "giniOverviewUnifiedRegular",
      "giniOverviewUnifiedVariants",
      "giniOverviewUnifiedVendors",
    ]) {
      assert.equal(overview.includes(key), true, key);
      assert.equal((i18n.match(new RegExp(`${key}:`, "g")) || []).length, 3, key);
    }
    assert.equal(overview.includes('id: "full-sync"'), true);
    assert.equal(overview.includes('id: "changed-sync"'), true);
    assert.match(overview, /enabled: false/);
    assert.equal(overview.includes("giniSyncAllPreview"), false);
    assert.equal(overview.includes("giniSyncAllStart"), false);
    assert.equal(overview.includes("giniChangedPreview"), false);
    assert.equal(overview.includes("giniChangedSync"), false);
    assert.equal(overview.includes("giniUnifiedSyncStart"), false);
    assert.equal(overview.includes("performGiniRequest"), false);
    assert.match(overview, /data-gini-unified-lane-state="unavailable"/);
    assert.match(overview, /job\.mode !== "preview" \|\| job\.status !== "preview"/);
  });
});
