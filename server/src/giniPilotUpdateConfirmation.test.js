import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { partnerPricePreview } from "./utils/partnerCatalog.js";
import { GINI_COMPLETED_PILOT_UPDATE } from "./utils/giniProductUpdateContract.js";
import {
  PILOT_CONFIRMATION_REPORT_KEYS,
  assessPilotUpdateConfirmation,
  parsePilotConfirmationArgs,
} from "./scripts/giniPilotUpdateConfirmation.js";

const TARGET = GINI_COMPLETED_PILOT_UPDATE;
const SAVED_HASH = "saved-confirmation-hash";
const OTHER_HASH = "previous-create-hash";

function product(price = 8000) {
  return {
    _id: TARGET.productId,
    ibsherId: "ibs-nj",
    itemCode: TARGET.sku,
    isActive: true,
    price,
    name: { en: "Night Cream", ar: "كريم", ku: "کرێم" },
    description: { en: "English description.", ar: "وصف", ku: "وەسف" },
  };
}

function rule(percentage) {
  return { scope: "all", percentage, isActive: true };
}

function pricedFor(percentage, price = 8000) {
  return partnerPricePreview(product(price), [rule(percentage)]);
}

function ready(extra = {}) {
  const priced = extra.priced || pricedFor(25);
  const payload = extra.payload || {
    sku: TARGET.sku,
    price: priced.price,
    quantity: TARGET.quantity,
    category_id: 9,
    subcategory_id: 21,
  };
  return assessPilotUpdateConfirmation({
    product: extra.product || product(8000),
    priced,
    payload,
    send: {
      productId: TARGET.productId,
      sku: TARGET.sku,
      giniProductId: TARGET.giniProductId,
      payloadHash: SAVED_HASH,
    },
    sendCount: 1,
    confirmed: { giniPrice: TARGET.plannedPrice, quantity: TARGET.quantity },
    ownerIds: [TARGET.productId],
    createRows: [{ giniPrice: TARGET.confirmedPrice, quantity: TARGET.quantity }],
    latestAudit: {
      status: "updated",
      requestSent: true,
      confirmsPayloadHash: true,
      httpStatus: 200,
      responseGiniProductId: TARGET.giniProductId,
      previousPayloadHash: OTHER_HASH,
      nextPayloadHash: SAVED_HASH,
      changes: [{ field: "price", old: TARGET.confirmedPrice, new: TARGET.plannedPrice }],
      body: { price: TARGET.plannedPrice },
    },
    job: { status: "completed", requestSent: true, sentToGini: 1, errorCode: "" },
    claimedPreviewCount: 1,
    unresolvedAudits: 0,
    activeUpdateLocks: 0,
    incompleteUpdateJobs: 0,
    currentHash: SAVED_HASH,
    savedHash: SAVED_HASH,
    ...extra.input,
  });
}

test("a 25 percent commission explains 8000 becoming the confirmed GINI price", () => {
  const priced = pricedFor(25);
  assert.equal(priced.storePrice, 8000);
  assert.equal(priced.rate, 25);
  assert.equal(priced.rawPrice, 10000);
  assert.equal(priced.price, 10000);
  const report = ready({ priced });
  assert.equal(report.rawProductPrice, 8000);
  assert.equal(report.sellingPrice, 8000);
  assert.equal(report.commissionRate, 25);
  assert.equal(report.preRoundingPrice, 10000);
  assert.equal(report.localPlanPrice, 10000);
  assert.equal(report.confirmedPrice, 10000);
  assert.equal(report.confirmedQuantity, 10);
  assert.equal(report.createResultPrice, 9500);
  assert.equal(report.currentHashMatchesSavedConfirmation, true);
  assert.equal(report.auditStatus, "updated");
  assert.equal(report.jobStatus, "completed");
  assert.equal(report.jobSentToGini, 1);
  assert.equal(report.previewClaimed, true);
  assert.equal(report.unresolvedAudits, 0);
  assert.equal(report.activeUpdateLocks, 0);
  assert.equal(report.confirmationComplete, true);
  assert.equal(JSON.stringify(report).includes(SAVED_HASH), false);
  assert.deepEqual(Object.keys(report), [...PILOT_CONFIRMATION_REPORT_KEYS]);
});

test("a commission that rounds up to 10000 is reported before rounding", () => {
  const priced = pricedFor(22);
  assert.equal(priced.rawPrice, 9760);
  assert.equal(priced.price, 10000);
  const report = ready({ priced });
  assert.equal(report.rawProductPrice, 8000);
  assert.equal(report.sellingPrice, 8000);
  assert.equal(report.commissionRate, 22);
  assert.equal(report.preRoundingPrice, 9760);
  assert.equal(report.localPlanPrice, 10000);
  assert.equal(report.planPriceMatchesCommission, true);
  assert.equal(report.confirmationComplete, true);
});

test("a commission that does not produce 10000 keeps the confirmation incomplete", () => {
  const priced = pricedFor(10);
  assert.equal(priced.storePrice, 8000);
  assert.equal(priced.rawPrice, 8800);
  assert.equal(priced.price, 9000);
  const report = ready({
    priced,
    payload: { sku: TARGET.sku, price: priced.price, quantity: 10, category_id: 9, subcategory_id: 21 },
  });
  assert.equal(report.localPlanPrice, 9000);
  assert.equal(report.commissionRate, 10);
  assert.equal(report.preRoundingPrice, 8800);
  assert.equal(report.confirmationComplete, false);
});

test("hash, audit, job, replay, quantity, and identity failures stay incomplete", () => {
  assert.equal(ready({ input: { currentHash: "different-hash" } }).confirmationComplete, false);
  assert.equal(ready({ input: { latestAudit: { status: "uncertain", requestSent: true, confirmsPayloadHash: true, previousPayloadHash: OTHER_HASH, nextPayloadHash: SAVED_HASH, changes: [{ field: "price", old: 9500, new: 10000 }], body: { price: 10000 } } } }).confirmationComplete, false);
  assert.equal(ready({ input: { job: { status: "running", requestSent: true, sentToGini: 1, errorCode: "" } } }).confirmationComplete, false);
  assert.equal(ready({ input: { claimedPreviewCount: 0 } }).confirmationComplete, false);
  assert.equal(ready({ input: { unresolvedAudits: 1 } }).confirmationComplete, false);
  assert.equal(ready({ input: { activeUpdateLocks: 1 } }).confirmationComplete, false);
  assert.equal(ready({ input: { incompleteUpdateJobs: 1 } }).confirmationComplete, false);
  assert.equal(ready({ input: { ownerIds: [TARGET.productId, "6ac1f5e7d59261fbdd381674"] } }).confirmationComplete, false);
  assert.equal(assessPilotUpdateConfirmation({
    product: product(),
    priced: pricedFor(25),
    payload: { sku: TARGET.sku, price: 10000, quantity: 9 },
    send: { productId: TARGET.productId, sku: TARGET.sku, giniProductId: TARGET.giniProductId },
    sendCount: 1,
    confirmed: { giniPrice: 10000, quantity: 10 },
    ownerIds: [TARGET.productId],
    latestAudit: {
      status: "updated",
      requestSent: true,
      confirmsPayloadHash: true,
      previousPayloadHash: OTHER_HASH,
      nextPayloadHash: SAVED_HASH,
      responseGiniProductId: TARGET.giniProductId,
      httpStatus: 200,
      changes: [{ field: "price", old: 9500, new: 10000 }],
      body: { price: 10000 },
    },
    job: { status: "completed", requestSent: true, sentToGini: 1 },
    claimedPreviewCount: 1,
    currentHash: SAVED_HASH,
    savedHash: SAVED_HASH,
  }).confirmationComplete, false);
});

test("the diagnostic accepts only this pilot and cannot write", () => {
  const source = fs.readFileSync(new URL("./scripts/giniPilotUpdateConfirmation.js", import.meta.url), "utf8");
  assert.equal(source.includes("performGiniRequest"), false);
  assert.equal(source.includes("rawProductPrice ==="), false);
  assert.equal(source.includes("product.price === 10000"), false);
  assert.equal(source.includes("localPlanPrice === target.plannedPrice"), true);
  assert.equal(/GiniSyncSendState\.(update|delete)/.test(source), false);
  assert.equal(/Product\.(update|updateOne|findOneAndUpdate)/.test(source), false);
  assert.equal(parsePilotConfirmationArgs(["--confirm-production"]).confirmProduction, true);
  assert.equal(parsePilotConfirmationArgs(["--sku=NJ---138"]).error, "");
  assert.equal(parsePilotConfirmationArgs(["--sku=WK101AI---WK1100GR"]).error, "sku_not_allowed");
  assert.equal(parsePilotConfirmationArgs(["--sku=1035-BLUE"]).error, "sku_not_allowed");
  assert.equal(parsePilotConfirmationArgs(["--execute"]).error, "execute_refused");
});
