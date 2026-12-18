import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import mongoose from "mongoose";
import { productsRouter } from "./routes/products.js";
import { categoriesRouter } from "./routes/categories.js";
import { authRouter } from "./routes/auth.js";
import { adminRouter, syncFromIbsher } from "./routes/admin.js";
import { partnersRouter } from "./routes/partners.js";
import { enquiriesRouter } from "./routes/enquiries.js";
import { bannersRouter } from "./routes/banners.js";
import { mediaRouter } from "./routes/media.js";
import { seedAdmin } from "./seedAdmin.js";
import { seedPartners } from "./seedPartners.js";
import { Product } from "./models/Product.js";
import { Category } from "./models/Category.js";
import { startIbsherAutoSync } from "./utils/ibsherAutoSync.js";
import { maybeArmOwnershipWindow } from "./utils/giniOwnershipAuthorizationWindow.js";
import { OWNERSHIP_SAVE_INDEXES_READY, OWNERSHIP_SAVE_RELEASED } from "./utils/giniVariantOwnershipAudit.js";
import { securityHeaders } from "./middleware/securityHeaders.js";
import { productionSecretError } from "./utils/productionSecrets.js";
import {
  consumeSafeStartupControl,
  databaseConnectionOptions,
  maintenanceStartupControlPath,
  persistentConnectionRequired,
  prepareSafeDatabaseConnection,
  readStartupControls,
  runStartup,
  safeStartupControlPath,
} from "./utils/safeStartup.js";
import { formatGiniWriteGateStartupLine } from "./utils/giniWriteGateStatus.js";
import { formatGiniSkuCreateWriteGateStartupLine } from "./utils/giniSkuCreateGates.js";
import { startSkuCreateOperator } from "./utils/giniSkuCreateOperator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT) || 5000;
const isProd = process.env.NODE_ENV === "production";

if (isProd) app.set("trust proxy", 1);

function allowedOrigins() {
  const listed = String(process.env.CLIENT_ORIGIN || "http://localhost:5173")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (process.env.RENDER_EXTERNAL_URL) listed.push(process.env.RENDER_EXTERNAL_URL);
  return [...new Set(listed)];
}

app.use(securityHeaders);
app.use((req, res, next) => {
  if (req.path.startsWith("/api/partners")) {
    return cors({
      origin: true,
      credentials: true,
      allowedHeaders: ["Content-Type", "X-API-Key", "Authorization"],
    })(req, res, next);
  }
  return cors({ origin: allowedOrigins(), credentials: true })(req, res, next);
});
app.use(cookieParser());
app.use(express.json({ limit: "8mb" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "brownstore" });
});

app.use("/api/products", productsRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/auth", authRouter);
app.use("/api/admin", adminRouter);
app.use("/api/partners", partnersRouter);
app.use("/api/enquiries", enquiriesRouter);
app.use("/api/banners", bannersRouter);
app.use("/api/media", mediaRouter);
app.use("/media", mediaRouter);

const clientDist = path.resolve(__dirname, "../../client/dist");
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get(/^(?!\/api(?:\/|$)|\/media(?:\/|$)).*/, (_req, res) => {
    res.sendFile(path.join(clientDist, "index.html"));
  });
}

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ message: "Server error" });
});

function armClosedOwnershipWindow() {
  const ownershipWindow = maybeArmOwnershipWindow({
    supervise: OWNERSHIP_SAVE_RELEASED === true && OWNERSHIP_SAVE_INDEXES_READY === true,
  });
  if (ownershipWindow.armed === true) {
    console.log(`Ownership save window closes at ${ownershipWindow.expiresAt}`);
  }
}

async function connectDatabase(mode) {
  const { setMongoMode } = await import("./utils/dbMode.js");
  const configured = process.env.MONGO_URL || process.env.MONGODB_URI || "";
  const uri = configured || "mongodb://127.0.0.1:27017/brownstore";
  const options = databaseConnectionOptions(mode, { serverSelectionTimeoutMS: isProd ? 8000 : 2500 });
  try {
    await mongoose.connect(uri, options);
    setMongoMode("persistent");
    console.log("MongoDB connected");
    return;
  } catch (err) {
    if (persistentConnectionRequired(err, { production: isProd, configured: Boolean(configured) })) {
      console.error("MongoDB connection failed");
      throw new Error("MongoDB connection failed");
    }
    console.warn("Local MongoDB unavailable");
  }

  const { MongoMemoryServer } = await import("mongodb-memory-server");
  const memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri("brownstore"), databaseConnectionOptions(mode, {}));
  setMongoMode("memory");
  console.warn(
    "MongoDB Memory Server connected — credentials, sync jobs, and barcodes are temporary until local MongoDB is available"
  );
}

function stripMeta(doc) {
  if (!doc || typeof doc !== "object") return doc;
  const { _id, save, toObject, __v, ...rest } = doc;
  return rest;
}

async function importFileCache() {
  const file = path.resolve(__dirname, "../data/store.json");
  if (!fs.existsSync(file)) return false;
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const products = (parsed.products || []).map(stripMeta);
  const categories = (parsed.categories || []).map(stripMeta);
  if (!products.length) return false;
  if (categories.length) {
    await Category.insertMany(categories, { ordered: false }).catch(() => {});
  }
  await Product.insertMany(products, { ordered: false }).catch(() => {});
  console.log(`Imported ${products.length} products from local cache into MongoDB`);
  return true;
}

const safeStartupFile = safeStartupControlPath();
const maintenanceStartupFile = maintenanceStartupControlPath();

async function start() {
  console.log(formatGiniWriteGateStartupLine());
  console.log(formatGiniSkuCreateWriteGateStartupLine());
  let operator = { listening: false, reason: "operator_unavailable" };
  try {
    operator = await startSkuCreateOperator();
  } catch {
    operator = { listening: false, reason: "operator_unavailable" };
  }
  console.log(`GINI_SKU_CREATE_OPERATOR ${JSON.stringify({
    listening: operator.listening === true,
    reason: typeof operator.reason === "string" ? operator.reason : "operator_unavailable",
  })}`);
  await runStartup({
    readControl: () => readStartupControls({
      safePath: safeStartupFile,
      maintenancePath: maintenanceStartupFile,
    }),
    consumeControl: async () => {
      const removed = await consumeSafeStartupControl(safeStartupFile);
      if (!removed.consumed) {
        console.warn("Safe startup control could not be removed. The next boot stays in safe startup until that file is removed.");
      }
    },
    armOwnershipWindow: armClosedOwnershipWindow,
    productionSecretError: () => productionSecretError(),
    prepareDatabase: () => prepareSafeDatabaseConnection(mongoose),
    report: (message) => console.warn(message),
    connectDatabase,
    seedAdmin,
    seedPartners,
    resumeProductionSendAll: async () => {
      const { resumeElryanProductionSendAll } = await import("./services/elryanSyncAll.js");
      resumeElryanProductionSendAll().catch((err) => {
        console.error("Failed to resume Elryan Production send-all", err?.message || err);
      });
    },
    listen: () => {
      const server = app.listen(port, "0.0.0.0", () => {
        console.log(`BrownStore listening on port ${port}`);
      });
      return server;
    },
    importEmptyCatalogIfNeeded: async () => {
      const count = await Product.countDocuments();
      if (count === 0) {
        const imported = await importFileCache();
        if (imported) console.log("Imported local cache; refreshing the live catalog");
        else console.log("No products yet — syncing catalog");
      } else {
        console.log(`Loaded ${count} products from MongoDB`);
      }
    },
    startCatalogSync: () => startIbsherAutoSync({ sync: syncFromIbsher }),
  });
}

process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err);
});

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
