import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import {
  codeLabel,
  completedResultLabel,
  confirmationActionVisible,
  confirmationConsumedState,
  isTerminalJobStatus,
  jobStatusLabel,
  recoveryRequired,
  retryFailedAvailable,
  visibilityTransition,
} from "../../client/src/lib/giniFullSyncDisplay.js";

const t = {
  giniHidden: "Hidden",
  giniVisible: "Visible",
  giniWarnZeroStock: "Some selected products have valid zero stock.",
  giniReasonInvalidSignature: "The request signature was invalid.",
};

describe("Gini Full Sync confirmation and visibility display", () => {
  it("shows the actual visibility policy for creates and existing products", () => {
    assert.equal(visibilityTransition(t, { requestedAction: "READY_TO_CREATE_SIMPLE" }), "— → Hidden");
    assert.equal(
      visibilityTransition(t, { requestedAction: "READY_TO_UPDATE_SIMPLE", remoteVisibility: 0, proposedVisibility: null }),
      "Hidden → Hidden"
    );
    assert.equal(
      visibilityTransition(t, { requestedAction: "READY_TO_UPDATE_SIMPLE", remoteVisibility: 1, proposedVisibility: 1 }),
      "Visible → Visible"
    );
  });

  it("hides the confirmation action after execution starts and after refresh", () => {
    const prepared = {
      confirmationToken: "token",
      job: { id: "job-1", status: "awaiting_confirmation" },
    };
    assert.equal(confirmationActionVisible({ prepared, job: { status: "awaiting_confirmation" } }), true);
    assert.equal(confirmationActionVisible({ prepared, job: { status: "awaiting_confirmation" }, confirming: true }), false);
    assert.equal(
      confirmationActionVisible({
        prepared: { ...prepared, confirmationConsumed: true, confirmationToken: "" },
        job: { status: "running", confirmationConsumed: true },
      }),
      false
    );
    assert.equal(
      confirmationActionVisible({
        prepared: null,
        job: { status: "failed", confirmationConsumed: true },
      }),
      false
    );
    assert.equal(confirmationConsumedState({ job: { status: "failed", confirmationConsumed: true } }), true);
  });

  it("translates warning and blocker codes into readable labels", () => {
    assert.equal(codeLabel(t, "zero_stock_products"), "Some selected products have valid zero stock.");
    assert.equal(codeLabel(t, "invalid_signature"), "The request signature was invalid.");
    assert.equal(codeLabel({ ...t, giniUnresolvedDuplicates: "Unresolved duplicate SKUs" }, "unresolved_duplicate"), "Unresolved duplicate SKUs");
  });

  it("hides recovery and retry actions for completed jobs and keeps approved operations visible", () => {
    const completed = {
      id: "job-1",
      status: "completed",
      failedCount: 0,
      failedRequests: 1,
      pendingCount: 0,
      reconciliationRequiredCount: 0,
      partialFailureCount: 0,
      confirmationConsumed: true,
    };
    assert.equal(isTerminalJobStatus("completed"), true);
    assert.equal(recoveryRequired(completed), false);
    assert.equal(retryFailedAvailable(completed), false);
    assert.equal(confirmationActionVisible({ prepared: { confirmationToken: "token" }, job: completed }), false);
    assert.equal(jobStatusLabel({ giniJobCompleted: "Completed" }, "completed"), "Completed");
    assert.equal(
      completedResultLabel(
        { giniCreatedSuccessfully: "Created successfully", giniUpdatedSuccessfully: "Updated successfully" },
        { status: "verified_success", requestedAction: "READY_TO_CREATE_SIMPLE" }
      ),
      "Created successfully"
    );
    assert.equal(
      completedResultLabel(
        { giniCreatedSuccessfully: "Created successfully", giniUpdatedSuccessfully: "Updated successfully" },
        { status: "verified_success", requestedAction: "READY_TO_UPDATE_SIMPLE" }
      ),
      "Updated successfully"
    );
    assert.equal(recoveryRequired({ id: "job-2", status: "failed", pendingCount: 1, reconciliationRequiredCount: 1 }), true);
    assert.equal(retryFailedAvailable({ id: "job-3", status: "failed", failedCount: 1 }), true);
  });

  it("labels Full Sync Preview variant counters as sellable variants and total stock", () => {
    const source = fs.readFileSync(
      new URL("../../client/src/components/admin/platform/GiniFullSyncPreview.jsx", import.meta.url),
      "utf8"
    );
    assert.match(source, /t\.giniSellableVariants\}: \{detail\.variantPreview\.variantCount\}/);
    assert.match(source, /t\.giniTotalStock\}: \{detail\.variantPreview\.totalStock\}/);
    assert.doesNotMatch(source, /parentSku\} · \{detail\.variantPreview\.variantCount\} · \{detail\.variantPreview\.totalStock\}/);
  });

  it("keeps Full Sync pages and adds the Changed Sync two-button workflow", () => {
    const sidebar = fs.readFileSync(
      new URL("../../client/src/components/admin/platform/PlatformSidebar.jsx", import.meta.url),
      "utf8"
    );
    const changed = fs.readFileSync(
      new URL("../../client/src/components/admin/platform/GiniChangedSync.jsx", import.meta.url),
      "utf8"
    );
    assert.match(sidebar, /\["fullSyncPreview", "giniFullSyncPreview"\]/);
    assert.match(sidebar, /\["fullSync", "giniFullSync"\]/);
    assert.match(sidebar, /\["changedSync", "giniChangedSync"\]/);
    assert.match(changed, /t\.giniRunChangedPreview/);
    assert.match(changed, /t\.giniStartChangedSync/);
    assert.match(changed, /t\.giniStartNextBatch/);
    assert.match(changed, /api\.prepareNextGiniChangedSync/);
    assert.match(changed, /t\.giniRemainingEligible/);
    assert.match(changed, /prepared\?\.job\?\.status === "awaiting_confirmation" \? prepared\.job : job/);
    assert.match(changed, /confirmationJob\?\.confirmationConsumed \|\| prepared\?\.confirmationConsumed/);
    assert.match(changed, /api\.restoreGiniChangedSync/);
    assert.match(changed, /t\.giniCreatedSuccessfully/);
    assert.match(changed, /t\.giniUpdatedSuccessfully/);
    assert.match(changed, /t\.giniPendingProducts/);
    assert.match(changed, /t\.giniSkippedProducts/);
    assert.match(changed, /t\.giniCurrentlyFailedProducts/);
    assert.match(changed, /t\.giniElapsedTime/);
    assert.match(changed, /completedResultLabel/);
    assert.match(changed, /job\.manifest/);
    assert.match(changed, /t\.giniReadyCreateSimple/);
    assert.match(changed, /t\.giniReadyCreateColor/);
    assert.match(changed, /t\.giniReadyCreateSize/);
    assert.match(changed, /t\.giniReadyCreateColorSize/);
    assert.match(changed, /t\.giniReadyUpdateColorSize/);
    assert.doesNotMatch(changed, /giniSelectProduct/);
  });
});
