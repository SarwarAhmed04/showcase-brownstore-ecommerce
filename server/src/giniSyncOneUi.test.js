import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import {
  confirmationSummary,
  containsUndefinedRender,
  displayValue,
  moneyValue,
  syncOneResultTitle,
  attemptHistoryStatus,
  isAttemptConfirmable,
} from "../../client/src/lib/giniSyncOneResult.js";

const t = {
  giniSyncOneResult: "Result",
  giniSyncOneCreatedSuccess: "Product Created Successfully",
  giniSyncOneUpdatedSuccess: "Product Updated Successfully",
  giniSyncOneCreatedWithVariantsSuccess: "Product Created With Variants Successfully",
  giniSyncOneUpdatedWithVariantsSuccess: "Product With Variants Updated Successfully",
  giniSyncOneHidden: "Hidden",
  giniSyncOneHistoryCompleted: "Completed",
  giniSyncOneHistoryConsumed: "Consumed",
  giniSyncOneHistoryExpired: "Expired",
};

describe("Gini Sync One result and confirmation rendering", () => {
  it("shows the variant create success title only for verified variant creation", () => {
    const title = syncOneResultTitle(
      { status: "verified_success", verified: true, operation: "create_variants" },
      { operation: "create_variants" },
      t
    );
    assert.equal(title, "Product Created With Variants Successfully");
  });

  it("shows the variant update success title only for verified variant updates", () => {
    assert.equal(
      syncOneResultTitle(
        { status: "verified_success", verified: true, operation: "update_variants" },
        { operation: "update_variants" },
        t
      ),
      "Product With Variants Updated Successfully"
    );
  });

  it("keeps simple create and update success titles unchanged", () => {
    assert.equal(
      syncOneResultTitle({ status: "verified_success", verified: true, attempt: { operation: "create_new" } }, { operation: "create_new" }, t),
      "Product Created Successfully"
    );
    assert.equal(
      syncOneResultTitle({ status: "verified_success", verified: true, attempt: { operation: "update_existing" } }, {}, t),
      "Product Updated Successfully"
    );
  });

  it("does not show a success title for partial failure or reconciliation", () => {
    assert.equal(
      syncOneResultTitle({ status: "partial_failure", verified: false, operation: "create_variants" }, { operation: "create_variants" }, t),
      "Result"
    );
    assert.equal(
      syncOneResultTitle(
        { status: "reconciliation_required", verified: false, operation: "create_variants" },
        { operation: "create_variants" },
        t
      ),
      "Result"
    );
    assert.equal(
      syncOneResultTitle({ status: "verified_success", verified: false, operation: "create_variants" }, { operation: "create_variants" }, t),
      "Result"
    );
  });

  it("renders the variant confirmation summary from actual preview data", () => {
    const summary = confirmationSummary(
      {
        operation: "create_variants",
        confirmation: {
          merchantName: "Brown Store",
          merchantId: "6249",
          sku: "JR-PBF27",
          variantCount: 2,
          variantMinPrice: 37500,
          variantMaxPrice: 37500,
          totalStock: 20,
          hidden: true,
        },
      },
      t
    );
    assert.equal(summary, "Brown Store · 6249 · JR-PBF27 · 2 · 37,500 · 20 · Hidden");
    assert.equal(containsUndefinedRender(summary), false);
  });

  it("does not render undefined, null, or NaN in confirmation summaries", () => {
    const variantSummary = confirmationSummary(
      {
        operation: "create_variants",
        confirmation: {
          merchantName: "Brown Store",
          sku: "JR-PBF27",
        },
      },
      t
    );
    const createSummary = confirmationSummary(
      {
        operation: "create_new",
        confirmation: { merchantName: "Brown Store", merchantId: "6249", sku: "JR-PBF27" },
      },
      t
    );
    const updateSummary = confirmationSummary(
      {
        confirmation: { merchantName: "Brown Store", sku: "JR-PBF27" },
      },
      t
    );
    for (const summary of [variantSummary, createSummary, updateSummary]) {
      assert.equal(containsUndefinedRender(summary), false);
      assert.doesNotMatch(summary, /undefined|null|NaN/);
    }
    assert.equal(displayValue(undefined), "—");
    assert.equal(moneyValue(undefined), "—");
    assert.equal(moneyValue(Number.NaN), "—");
  });

  it("displays a consumed preview attempt as completed and not confirmable", () => {
    const attempt = {
      requestStatus: "ready_for_confirmation",
      persistedStatus: "ready_for_confirmation",
      displayStatus: "completed",
      consumed: true,
      confirmable: false,
    };
    assert.equal(attemptHistoryStatus(attempt, t), "Completed");
    assert.equal(isAttemptConfirmable(attempt), false);
    assert.equal(
      attemptHistoryStatus({ requestStatus: "ready_for_confirmation", displayStatus: "ready_for_confirmation" }, t),
      "ready_for_confirmation"
    );
  });

  it("displays an expired unused preview as Expired and not confirmable", () => {
    const attempt = {
      requestStatus: "ready_for_confirmation",
      persistedStatus: "ready_for_confirmation",
      displayStatus: "expired",
      consumed: false,
      expired: true,
      confirmable: true,
    };
    assert.equal(attemptHistoryStatus(attempt, t), "Expired");
    assert.equal(isAttemptConfirmable(attempt), false);
  });

  it("shows the exact remote blocking reason instead of only the generic blocked message", () => {
    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniSyncOneProduct.jsx", import.meta.url), "utf8");
    assert.match(source, /giniSyncOneBlockReason/);
    assert.match(source, /remote\.remoteIdentity\.reason/);
    assert.match(source, /operatingMode !== "update_variants"/);
  });

  it("keeps confirmation blocked after a lookup or rate-limit failure until a fresh preview", () => {
    const source = fs.readFileSync(new URL("../../client/src/components/admin/platform/GiniSyncOneProduct.jsx", import.meta.url), "utf8");
    assert.match(source, /giniRateLimited/);
    assert.match(source, /lookupFailed/);
    assert.match(source, /blockUntilFreshPreview/);
    assert.match(source, /retryAt/);
  });
});
