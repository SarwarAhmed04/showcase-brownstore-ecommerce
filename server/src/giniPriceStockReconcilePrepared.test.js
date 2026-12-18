import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import mongoose from "mongoose";
import { MongoClient } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { SKU_8096_OPERATION_LATCHES } from "./utils/giniPriceStockEligibility.js";
import { GINI_PILOT_ALLOWLIST } from "./utils/giniProductUpdateContract.js";
import { WRITE_GATE_NAMES } from "./utils/giniPriceStockReconcile.js";
import { GINI_VERIFY_PRIVILEGES, executeReadOnlyReconcile, readOnlyClientOptions } from "./utils/giniPriceStockReconcileMongo.js";
import { VERIFY_GRANT_PRIVILEGES } from "./utils/giniPriceStockVerifyGrantPlan.js";

const BLOCKED_PRODUCT_ID = "6ac61c73d59261fbdd385beb";
const PIN_8096 = "6ab76c9bf5a4cb275fae3e9d";
const ROOT_USER = "local-root";
const ROOT_PWD = "local-root-only";
const VERIFY_PWD = "local-verify-only";
const APP_PWD = "local-app-only";
const SEEDED = 1000;

function gatesOff() {
  return [{ name: "server", pm2_env: Object.fromEntries(WRITE_GATE_NAMES.map((name) => [name, "false"])) }];
}

function hexId(index) {
  return index.toString(16).padStart(24, "0");
}

function plain(item) {
  return { resource: { db: item.resource.db, collection: item.resource.collection }, actions: [...item.actions] };
}

describe("prepared read-only reconciliation against an isolated database", () => {
  let memory;
  let root;
  let verify;
  let app;
  let database;

  after(async () => {
    await verify?.close().catch(() => {});
    await app?.close().catch(() => {});
    await root?.close().catch(() => {});
    await memory?.stop().catch(() => {});
  });

  it("scans seeded documents with the authenticated verify identity", { timeout: 180000 }, async () => {
    memory = await MongoMemoryServer.create({
      auth: { enable: true, customRootName: ROOT_USER, customRootPwd: ROOT_PWD },
    });
    const address = memory.instanceInfo;
    const host = address.ip === "0.0.0.0" ? "127.0.0.1" : address.ip;
    const base = `mongodb://${host}:${address.port}`;
    const options = readOnlyClientOptions();
    root = new MongoClient(`${base}/admin`, { ...options, auth: { username: ROOT_USER, password: ROOT_PWD }, authSource: "admin", monitorCommands: false });
    await root.connect();
    database = root.db("brownstore");
    await database.command({
      createRole: "giniVerifyParent",
      privileges: VERIFY_GRANT_PRIVILEGES.map(plain),
      roles: [],
    });
    await database.command({
      createRole: "brownstoreGiniVerify",
      privileges: GINI_VERIFY_PRIVILEGES.map(plain),
      roles: [{ role: "giniVerifyParent", db: "brownstore" }],
    });
    await database.command({
      createUser: "brownstore-gini-verify",
      pwd: VERIFY_PWD,
      roles: [{ role: "brownstoreGiniVerify", db: "brownstore" }],
    });
    await database.command({
      createUser: "brownstore-app",
      pwd: APP_PWD,
      roles: [{ role: "readWrite", db: "brownstore" }],
    });

    const products = Array.from({ length: SEEDED }, (_, index) => ({
      _id: hexId(index + 1),
      itemCode: `B${index}`,
      price: 1000,
      isActive: true,
      variants: [],
    }));
    products.push(
      { _id: hexId(20001), itemCode: "DUP", price: 1000, isActive: true, variants: [] },
      { _id: hexId(20002), itemCode: "DUP", price: 1000, isActive: true, variants: [] },
      { _id: BLOCKED_PRODUCT_ID, itemCode: "11819", price: 1000, isActive: true, variants: [] },
      {
        _id: PIN_8096,
        itemCode: "8096",
        price: 3000,
        isActive: true,
        variants: [{ color: "", images: [{ url: "https://example.test/a.jpg" }], sizes: [{ size: "One Size", stockQuantity: 13 }] }],
      }
    );
    await database.collection("products").insertMany(products);
    const send = {
      _id: "send-8096",
      productId: PIN_8096,
      sku: "8096",
      skuKey: "8096",
      giniProductId: "stored-8096",
      payloadHash: "hash-8096",
      createPayloadHash: "hash-8096-create",
      originalGiniProductId: "stored-8096",
    };
    const attempt = {
      _id: "attempt-11819",
      sku: "11819",
      skuKey: "11819",
      productId: BLOCKED_PRODUCT_ID,
      status: "uncertain",
      giniProductId: "",
    };
    await database.collection("ginisyncsendstates").insertOne(send);
    await database.collection("giniskucreateattempts").insertOne(attempt);
    await database.collection("ginisyncproductresults").insertMany([
      {
        _id: "result-8096",
        jobId: "job-8096",
        productId: PIN_8096,
        skuKey: "8096",
        giniProductId: "stored-8096",
        classification: "CREATED",
        giniPrice: 3750,
        quantity: 13,
        imageCount: 1,
        payloadHash: "hash-8096-create",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        _id: "result-other",
        jobId: "job-other",
        productId: "other",
        skuKey: "OTHER",
        giniProductId: "stored-other",
        classification: "CREATED",
        giniPrice: 2500,
        quantity: 1,
        imageCount: 0,
        payloadHash: "hash-other",
        createdAt: new Date("2026-01-02T00:00:00Z"),
      },
    ]);
    await database.collection("commissions").insertOne({
      _id: "rule",
      partner: "gini",
      scope: "all",
      percentage: 25,
      isActive: true,
      targetId: "all",
    });
    await database.collection("ginisyncproductresults").createIndex({ jobId: 1, productId: 1 }, { unique: true });
    await database.collection("ginisyncsendstates").createIndex({ productId: 1 }, { unique: true });
    await database.collection("giniskucreateattempts").createIndex({ skuKey: 1 }, { unique: true });

    verify = new MongoClient(`${base}/brownstore`, {
      ...options,
      auth: { username: "brownstore-gini-verify", password: VERIFY_PWD },
      authSource: "brownstore",
      monitorCommands: true,
    });
    await verify.connect();
    const commands = [];
    const resultFilters = [];
    verify.on("commandStarted", (event) => {
      commands.push(event.commandName);
      if (event.commandName === "find" && event.command?.find === "ginisyncproductresults" && event.command.explain !== true) {
        resultFilters.push(Object.keys(event.command.filter || {}).sort().join(","));
      }
    });

    const beforeAuto = mongoose.get("autoIndex");
    const ready = { client: verify, pm2List: gatesOff(), safety: async () => "", privileges: [{ resource: { db: "brownstore", collection: "" }, actions: ["insert", "update", "remove"] }] };
    const report = await executeReadOnlyReconcile({ ...ready, pageSize: 50 });
    assert.equal(mongoose.get("autoIndex"), beforeAuto);
    assert.equal(report.refused, false);
    assert.equal(report.scanned, SEEDED + 4);
    assert.equal(report.catalogDrift, false);
    assert.equal(report.consistentPagination, true);
    assert.equal(report.ownershipConflictCount, 2);
    assert.equal(report.liveGets, 0);
    assert.equal(report.giniRequests, 0);
    assert.equal(report.databaseWrites, 0);
    assert.equal(report.resultLookup, "id_scan");
    assert.equal(report.perProductResultQueries, 0);
    assert.equal(report.resultIndexEntries, 2);
    assert.equal(report.queryPlan.chosen, "_id_scan");
    assert.equal(report.queryPlan.indexCreated, false);
    assert.equal(report.queryPlan.rejectedStages.includes("COLLSCAN"), true);
    assert.equal(report.queryPlan.acceptedStages.includes("IXSCAN"), true);
    assert.equal(resultFilters.every((filter) => filter === "" || filter === "_id"), true);
    assert.equal(commands.includes("insert"), false);
    assert.equal(commands.includes("update"), false);
    assert.equal(commands.includes("delete"), false);
    assert.equal(commands.includes("createIndexes"), false);
    assert.equal(report.identity.user, "brownstore-gini-verify");
    assert.equal(report.identity.classification, "read_only");
    assert.equal(JSON.stringify(report).includes("hash-8096"), false);
    assert.equal(JSON.stringify(report).includes(VERIFY_PWD), false);
    const blocked = report.examples.find((item) => item.sku === "11819");
    assert.equal(blocked.code, "create_pilot_refused");
    assert.equal(blocked.blockedBeforeLookup, true);
    const stored = await database.collection("ginisyncsendstates").findOne({ _id: "send-8096" });
    const storedAttempt = await database.collection("giniskucreateattempts").findOne({ _id: "attempt-11819" });
    assert.equal(stored.payloadHash, "hash-8096");
    assert.equal(stored.createPayloadHash, "hash-8096-create");
    assert.equal(stored.originalGiniProductId, "stored-8096");
    assert.equal(storedAttempt.status, "uncertain");
    assert.equal(report.latchFilesRead, false);
    assert.equal(report.sku8096LatchCount, SKU_8096_OPERATION_LATCHES.length);
    assert.equal(GINI_PILOT_ALLOWLIST.length, 1);
    assert.equal(GINI_PILOT_ALLOWLIST[0].sku, "TSF01PBEU");
    console.log(JSON.stringify({
      scanned: report.scanned,
      runtimeMs: report.runtimeMs,
      heapBefore: report.memory.heapBefore,
      peakHeap: report.memory.peakHeap,
      heapAfter: report.memory.heapAfter,
      pages: report.pages,
    }));

    app = new MongoClient(`${base}/brownstore`, {
      ...options,
      auth: { username: "brownstore-app", password: APP_PWD },
      authSource: "brownstore",
      monitorCommands: true,
    });
    await app.connect();
    const appCommands = [];
    app.on("commandStarted", (event) => appCommands.push(event.commandName));
    const refused = await executeReadOnlyReconcile({
      client: app,
      pm2List: gatesOff(),
      safety: async () => "",
      privileges: GINI_VERIFY_PRIVILEGES,
    });
    assert.equal(refused.refused, true);
    assert.equal(refused.code, "privileged_account");
    assert.equal(refused.scanned, 0);
    assert.equal(appCommands.includes("find"), false);
    assert.equal(appCommands.includes("insert"), false);
  });
});
