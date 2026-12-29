import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isRegularAdminPlatformBlocked } from "./utils/platformAccess.js";

describe("regular admin platform access", () => {
  it("keeps mapping reads and writes open", () => {
    const allowed = [
      ["GET", "/platforms/miswag/category-setup"],
      ["PUT", "/platforms/miswag/category-setup/col-1"],
      ["GET", "/platforms/miswag/taxonomy-notices"],
      ["GET", "/platforms/miswag"],
      ["GET", "/platforms"],
      ["GET", "/stats"],
      ["GET", "/products"],
      ["GET", "/platforms/miswag/mapping-categories"],
      ["PUT", "/platforms/miswag/mapping-categories/col-1"],
      ["GET", "/platforms/miswag/sync-one/categories"],
      ["GET", "/platforms/miswag/sync-one/brands"],
      ["POST", "/platforms/elryan/mapping/save"],
      ["PUT", "/platforms/elryan/value-mappings"],
      ["POST", "/platforms/elryan/warranty-mapping"],
      ["POST", "/platforms/elryan/collection-dimensions"],
      ["POST", "/platforms/elryan/staging-dimensions"],
      ["POST", "/platforms/elryan/category-catalog/sync"],
    ];
    for (const [method, path] of allowed) {
      assert.equal(isRegularAdminPlatformBlocked(method, path), false, `${method} ${path}`);
    }
  });

  it("blocks the other platform sections", () => {
    const blocked = [
      ["PUT", "/platforms/miswag/connection"],
      ["POST", "/platforms/elryan/sync-all/start"],
      ["POST", "/platforms/miswag/sync-one/send"],
      ["GET", "/platforms/miswag/sync-one/products"],
      ["GET", "/platforms/miswag/availability"],
      ["POST", "/platforms/miswag/availability"],
      ["GET", "/platforms/miswag/excel"],
      ["PUT", "/platforms/miswag/excel-columns"],
      ["GET", "/platforms/miswag/products"],
      ["PATCH", "/platforms/miswag/products/abc"],
      ["PATCH", "/platforms/miswag"],
      ["POST", "/platforms"],
      ["POST", "/commissions"],
      ["DELETE", "/commissions/abc"],
      ["POST", "/platforms/elryan/staging-price-approvals"],
      ["GET", "/platforms/gini/color-mapping"],
      ["GET", "/platforms/gini/size-mapping"],
      ["GET", "/platforms/gini/variants"],
      ["POST", "/platforms/gini/attributes/refresh"],
      ["GET", "/platforms/gini/commissions"],
      ["POST", "/platforms/gini/commissions"],
      ["GET", "/platforms/gini/sync-one/products"],
      ["POST", "/platforms/gini/sync-one/confirm"],
      ["GET", "/platforms/gini/baseline-adoption"],
      ["POST", "/platforms/gini/baseline-adoption/start"],
      ["GET", "/platforms/gini/full-sync-preview"],
      ["POST", "/platforms/gini/full-sync-preview/generate"],
      ["POST", "/platforms/gini/full-sync-preview/verify-remote"],
      ["GET", "/platforms/gini/full-sync"],
      ["POST", "/platforms/gini/full-sync/confirm"],
      ["POST", "/platforms/gini/full-sync/reconcile"],
      ["POST", "/platforms/gini/full-sync/recover"],
    ];
    for (const [method, path] of blocked) {
      assert.equal(isRegularAdminPlatformBlocked(method, path), true, `${method} ${path}`);
    }
    assert.equal(isRegularAdminPlatformBlocked("GET", "/commissions"), false);
  });
});
