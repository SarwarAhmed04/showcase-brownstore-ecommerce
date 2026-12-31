import assert from "node:assert/strict";

const CONFIRM_ACKS = {
  confirm: true,
  acknowledgeVisibility: true,
  acknowledgeUnsupported: true,
  acknowledgeZeroCommission: true,
};

let authSeq = 0;

export async function authorizeCatalogBulkWithMixedCanary({
  call,
  createNew,
  createUpdate,
  seedUpdate,
  mapCollection,
  runChangedPreview,
  waitForPreparation,
  waitForExecution,
  waitForFullSync,
} = {}) {
  const status = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  if (status.json?.catalogReadiness?.bulkExecutionEligible === true) {
    await runChangedPreview();
    return status.json.catalogReadiness;
  }
  authSeq += 1;
  const tag = `AUTH${authSeq}`;
  for (let index = 1; index <= 5; index += 1) {
    await createNew(`${tag}-NEW-${index}`);
    const product = await createUpdate(`${tag}-UPD-${index}`);
    await seedUpdate(product, 97000 + authSeq * 20 + index);
  }
  if (mapCollection) await mapCollection();
  await runChangedPreview();
  const prepared = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/prepare", {
    body: { mode: "catalog_canary" },
  });
  assert.equal(prepared.status, 202, JSON.stringify(prepared.json));
  await waitForPreparation();
  const canary = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  assert.equal(canary.json.campaign.status, "prepared", canary.json.campaign.lastError || JSON.stringify(canary.json.campaign));
  assert.equal(canary.json.campaign.approvedCreateCount, 5);
  assert.equal(canary.json.campaign.approvedUpdateCount, 5);
  const confirmed = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/confirm", {
    body: { ...CONFIRM_ACKS, campaignId: canary.json.campaign.id },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
  const started = await call("POST", "/api/admin/platforms/gini/changed-sync/campaign/start", {
    body: { campaignId: canary.json.campaign.id },
  });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  await waitForExecution();
  await waitForFullSync();
  const done = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  assert.equal(done.json.campaign.status, "completed", done.json.campaign.lastError || JSON.stringify(done.json.campaign));
  assert.equal(done.json.catalogReadiness?.canary?.verificationStatus, "verified_success");
  await runChangedPreview();
  const refreshed = await call("GET", "/api/admin/platforms/gini/changed-sync/campaign");
  assert.equal(refreshed.json.catalogReadiness?.bulkExecutionEligible, true, JSON.stringify(refreshed.json.catalogReadiness));
  return refreshed.json.catalogReadiness;
}
