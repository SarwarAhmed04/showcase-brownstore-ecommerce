import "dotenv/config";
import mongoose from "mongoose";

const DEFAULT_CAMPAIGN_ID = "6b32c315849468815f84b690";
const DEFAULT_SKU = "0085715166722";
const DEFAULT_PRODUCT_ID = "6b27bb4f36daa4ec6adefad9";
const DEFAULT_ITEM_ID = "6b32c32d849468815f84b97f";

function argValue(name, fallback = "") {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

function iso(value) {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function publicIndex(index) {
  return {
    name: index.name || "",
    keys: index.key || {},
    unique: Boolean(index.unique),
    sparse: Boolean(index.sparse),
    expireAfterSeconds: index.expireAfterSeconds ?? null,
  };
}

async function main() {
  const url = process.env.MONGO_URL || process.env.MONGODB_URI;
  if (!url) throw new Error("MONGO_URL is required.");
  const campaignId = argValue("--campaign", DEFAULT_CAMPAIGN_ID);
  const sku = argValue("--sku", DEFAULT_SKU);
  const productId = argValue("--product", DEFAULT_PRODUCT_ID);
  const itemId = argValue("--item", DEFAULT_ITEM_ID);

  await mongoose.connect(url, { serverSelectionTimeoutMS: 8000 });
  const db = mongoose.connection.db;
  const previewCollection = db.collection("ginisynconepreviews");
  const indexes = (await previewCollection.indexes()).map(publicIndex);
  const tokenIndex = indexes.find((index) => index.name === "token_1") || null;

  const previewCounts = {
    total: await previewCollection.countDocuments({}),
    tokenMissing: await previewCollection.countDocuments({ token: { $exists: false } }),
    tokenNull: await previewCollection.countDocuments({ token: { $type: "null" } }),
    tokenEmpty: await previewCollection.countDocuments({ token: "" }),
    tokenPresent: await previewCollection.countDocuments({ token: { $type: "string", $ne: "" } }),
  };

  const duplicateTokenGroups = await previewCollection
    .aggregate([
      {
        $group: {
          _id: {
            $cond: [
              { $or: [{ $eq: [{ $type: "$token" }, "missing"] }, { $eq: ["$token", null] }] },
              "__missing_or_null__",
              "$token",
            ],
          },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $project: { _id: 0, tokenState: { $cond: [{ $eq: ["$_id", "__missing_or_null__"] }, "missing_or_null", "present"] }, count: 1 } },
    ])
    .toArray();

  const productPreviews = await previewCollection
    .aggregate([
      { $match: { $or: [{ brownstoreProductId: productId }, { sku }] } },
      { $sort: { createdAt: -1 } },
      { $limit: 20 },
      {
        $project: {
          merchantId: 1,
          brownstoreProductId: 1,
          sku: 1,
          operation: 1,
          status: 1,
          expiresAt: 1,
          consumedAt: 1,
          createdAt: 1,
          tokenState: {
            $switch: {
              branches: [
                { case: { $eq: [{ $type: "$token" }, "missing"] }, then: "missing" },
                { case: { $eq: [{ $type: "$token" }, "null"] }, then: "null" },
                { case: { $eq: ["$token", ""] }, then: "empty" },
              ],
              default: "present",
            },
          },
        },
      },
    ])
    .toArray();

  const campaign = await db.collection("ginichangedsynccampaigns").findOne(
    { _id: new mongoose.Types.ObjectId(campaignId) },
    { projection: { confirmationToken: 0, tokenHash: 0 } }
  );
  const item = await db.collection("ginifullsyncitems").findOne({ _id: new mongoose.Types.ObjectId(itemId) });
  const identity = await db.collection("giniproductidentities").findOne({ brownstoreProductId: productId });
  const attempts = await db
    .collection("ginisynconeattempts")
    .find({ $or: [{ brownstoreProductId: productId }, { sku }] })
    .project({ errorMessage: 1, requestStatus: 1, operation: 1, sku: 1, previewId: 1, createdAt: 1, remoteProductId: 1 })
    .sort({ createdAt: -1 })
    .limit(10)
    .toArray();
  const snapshot = await db.collection("ginisyncsnapshots").findOne({ brownstoreProductId: productId });
  const writeLocks = await db.collection("giniproductwritelocks").countDocuments({
    $or: [{ brownstoreProductId: productId }, { sku }],
  });
  const createLocks = await db.collection("ginisynconecreatelocks").countDocuments({ sku });

  const report = {
    readOnly: true,
    campaignId,
    sku,
    brownstoreProductId: productId,
    fullSyncItemId: itemId,
    previewCollection: "ginisynconepreviews",
    indexes,
    tokenIndex,
    previewCounts,
    duplicateTokenGroups,
    productPreviewSummaries: productPreviews.map((row) => ({
      id: String(row._id),
      merchantId: row.merchantId || "",
      brownstoreProductId: row.brownstoreProductId || "",
      sku: row.sku || "",
      operation: row.operation || "",
      status: row.status || "",
      tokenState: row.tokenState || "missing",
      expiresAt: iso(row.expiresAt),
      consumedAt: iso(row.consumedAt),
      createdAt: iso(row.createdAt),
    })),
    campaign: campaign
      ? {
          id: String(campaign._id),
          status: campaign.status || "",
          mode: campaign.approvalScope?.mode || campaign.mode || "",
          createdCount: campaign.createdCount ?? null,
          verifiedCount: campaign.verifiedCount ?? null,
          failedCount: campaign.failedCount ?? null,
        }
      : null,
    item: item
      ? {
          id: String(item._id),
          status: item.status || "",
          reason: item.reason || "",
          requestedAction: item.requestedAction || "",
          sku: item.sku || "",
          brownstoreProductId: item.brownstoreProductId || "",
          syncOnePreviewId: item.syncOnePreviewId || "",
          syncOneAttemptId: item.syncOneAttemptId || "",
          errorMessage: String(item.errorMessage || "").replace(/token:\s*"[^"]*"/gi, 'token: "[redacted]"'),
        }
      : null,
    identity: identity
      ? {
          giniProductId: identity.giniProductId || "",
          sku: identity.sku || "",
        }
      : null,
    attempts: attempts.map((row) => ({
      id: String(row._id),
      operation: row.operation || "",
      requestStatus: row.requestStatus || "",
      sku: row.sku || "",
      previewId: row.previewId || "",
      remoteProductId: row.remoteProductId || "",
      createdAt: iso(row.createdAt),
    })),
    snapshot: snapshot
      ? {
          status: snapshot.status || "",
          giniProductId: snapshot.giniProductId || "",
          sku: snapshot.sku || "",
          lastJobId: snapshot.lastJobId || "",
          lastAttemptId: snapshot.lastAttemptId || "",
          verifiedAt: iso(snapshot.verifiedAt),
        }
      : null,
    activeWriteLocks: writeLocks,
    activeCreateLocks: createLocks,
  };

  console.log(JSON.stringify(report, null, 2));
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err?.message || err);
  try {
    await mongoose.disconnect();
  } catch {
    // ignore
  }
  process.exit(1);
});
