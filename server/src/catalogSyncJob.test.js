import assert from "node:assert/strict";
import test from "node:test";
import { createCatalogSyncJob } from "./utils/catalogSyncJob.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("a second start joins the running sync instead of starting another", async () => {
  const job = createCatalogSyncJob();
  const gate = deferred();
  const first = job.start(() => gate.promise);
  const second = job.start(() => {
    throw new Error("should not run");
  });
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(second.promise, first.promise);
  assert.equal(job.snapshot().status, "running");
  gate.resolve({ uniqueProducts: 3 });
  assert.deepEqual(await first.promise, { uniqueProducts: 3 });
  assert.equal(job.snapshot().status, "complete");
  assert.equal(job.isRunning(), false);
});

test("failure is remembered for the status poll after the promise rejects", async () => {
  const job = createCatalogSyncJob();
  const run = job.start(async () => {
    const err = new Error("upstream timed out");
    err.diagnostics = { remoteTotal: 10, uniqueProducts: 4 };
    throw err;
  });
  await assert.rejects(run.promise, /upstream timed out/);
  const snap = job.snapshot();
  assert.equal(snap.status, "failed");
  assert.equal(snap.error, "upstream timed out");
  assert.equal(snap.result.uniqueProducts, 4);
  assert.equal(job.isRunning(), false);
});

test("progress updates while running and a later start can run again", async () => {
  const job = createCatalogSyncJob();
  const gate = deferred();
  const first = job.start(() => gate.promise);
  job.noteProgress({ pagesCompleted: 2, totalPages: 9, uniqueProducts: 20, remoteTotal: 90 });
  assert.equal(job.snapshot().progress.pagesCompleted, 2);
  gate.resolve({ uniqueProducts: 20 });
  await first.promise;
  job.noteProgress({ pagesCompleted: 99, totalPages: 99, uniqueProducts: 1, remoteTotal: 1 });
  assert.equal(job.snapshot().progress.pagesCompleted, 2);

  const again = job.start(async () => ({ uniqueProducts: 7 }));
  assert.equal(again.started, true);
  await again.promise;
  assert.equal(job.snapshot().status, "complete");
  assert.equal(job.snapshot().result.uniqueProducts, 7);
});
