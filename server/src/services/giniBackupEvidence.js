import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { GiniBackupEvidence } from "../models/GiniBackupEvidence.js";
import { GiniClientError } from "./giniClient.js";

const MAX_BACKUP_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function fail(message, status = 400, code = "") {
  throw new GiniClientError(message, { status, code });
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
      bytes += read;
    }
    return { sha256: hash.digest("hex"), byteSize: bytes };
  } finally {
    fs.closeSync(fd);
  }
}

export const BACKUP_ADMIN_STEPS = [
  "Stop or pause any live Gini Full Sync before taking a backup.",
  "Create a secure MongoDB dump of the BrownStore database with mongodump, including Gini connections, mappings, identities, preview results, and sync history.",
  "Store the dump outside the application directory on encrypted local or offline media. Do not upload the live database to GitHub or any public location.",
  "Compute the SHA-256 checksum of the dump file and keep it with the backup record.",
  "Restore-test the dump on an isolated MongoDB instance, or at minimum verify that the dump files are readable and the checksum matches.",
  "Record the verified backup path and checksum in Gini Full Sync. A GitHub push is not a database backup.",
];

export async function recordGiniBackupEvidence(input = {}, administrator = {}, merchantId = "") {
  if (input.confirm !== true) fail("Explicit administrator confirmation is required to record backup evidence.", 400, "confirmation_required");
  const backupPath = path.resolve(String(input.backupPath || "").trim());
  const expected = String(input.sha256 || "").trim().toLowerCase();
  if (!backupPath) fail("Provide the verified backup file path.", 400, "missing_backup_path");
  if (!/^[a-f0-9]{64}$/.test(expected)) fail("Provide the SHA-256 checksum of the backup file.", 400, "missing_backup_checksum");
  if (!fs.existsSync(backupPath) || !fs.statSync(backupPath).isFile()) {
    fail("The backup file could not be found. Backup status remains unverified.", 409, "backup_missing");
  }
  const actual = sha256File(backupPath);
  if (actual.byteSize <= 0) fail("The backup file is empty. Backup status remains unverified.", 409, "backup_empty");
  if (actual.sha256 !== expected) fail("The backup checksum does not match the file. Backup status remains unverified.", 409, "backup_checksum_mismatch");
  const row = await GiniBackupEvidence.create({
    merchantId: String(merchantId || ""),
    backupPath,
    sha256: actual.sha256,
    byteSize: actual.byteSize,
    verifiedAt: new Date(),
    verifiedById: String(administrator.id || ""),
    verifiedByEmail: String(administrator.email || ""),
    notes: String(input.notes || "").slice(0, 400),
    status: "verified",
  });
  return publicBackup(row);
}

export async function latestVerifiedBackup(merchantId) {
  return GiniBackupEvidence.findOne({ merchantId: String(merchantId || ""), status: "verified" })
    .sort({ verifiedAt: -1 })
    .lean();
}

export async function evaluateGiniBackupPreflight(merchantId) {
  const latest = await latestVerifiedBackup(merchantId);
  if (!latest) {
    return {
      ok: false,
      status: "unverified",
      blocker: "database_backup_unverified",
      message: "Database backup status is unverified. Record a verified backup before the first live batch.",
      evidence: null,
      steps: BACKUP_ADMIN_STEPS,
    };
  }
  if (!fs.existsSync(latest.backupPath) || !fs.statSync(latest.backupPath).isFile()) {
    return {
      ok: false,
      status: "missing",
      blocker: "database_backup_missing",
      message: "The previously verified backup file is no longer available.",
      evidence: publicBackup(latest),
      steps: BACKUP_ADMIN_STEPS,
    };
  }
  const actual = sha256File(latest.backupPath);
  if (actual.sha256 !== latest.sha256) {
    return {
      ok: false,
      status: "changed",
      blocker: "database_backup_changed",
      message: "The backup file changed after verification. Record a new verified backup.",
      evidence: publicBackup(latest),
      steps: BACKUP_ADMIN_STEPS,
    };
  }
  const age = Date.now() - new Date(latest.verifiedAt).getTime();
  if (age > MAX_BACKUP_AGE_MS) {
    return {
      ok: false,
      status: "stale",
      blocker: "database_backup_stale",
      message: "The verified backup is older than seven days. Record a fresh verified backup.",
      evidence: publicBackup(latest),
      steps: BACKUP_ADMIN_STEPS,
    };
  }
  return {
    ok: true,
    status: "verified",
    blocker: "",
    message: "A verified database backup is available.",
    evidence: publicBackup(latest),
    steps: BACKUP_ADMIN_STEPS,
  };
}

function publicBackup(row) {
  if (!row) return null;
  return {
    id: String(row._id),
    backupPath: row.backupPath,
    sha256: row.sha256,
    byteSize: row.byteSize,
    verifiedAt: row.verifiedAt,
    verifiedByEmail: row.verifiedByEmail || "",
    notes: row.notes || "",
    status: row.status,
  };
}
