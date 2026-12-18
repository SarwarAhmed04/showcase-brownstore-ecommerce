/**
 * Reads one named password from the existing protected credential file.
 * The file is JSON with a users object. This module returns one allowed
 * identity and clears the parsed object. It never prints the file or the password.
 */
import fs from "node:fs";

export const VERIFY_USERNAME = "brownstore-gini-verify";
export const GRANT_USERNAME = "brownstore-admin";
const ALLOWED = new Set([VERIFY_USERNAME, GRANT_USERNAME]);

export function assessCredentialFile(stat, uid) {
  if (!stat || typeof stat.isFile !== "function" || typeof stat.isSymbolicLink !== "function") return "credential-file-invalid";
  if (stat.isSymbolicLink() || !stat.isFile()) return "credential-file-invalid";
  if ((stat.mode & 0o777) !== 0o600 || stat.uid !== uid) return "credential-file-invalid";
  if (!Number.isInteger(stat.size) || stat.size < 40 || stat.size > 8192) return "credential-file-invalid";
  return "";
}

export function selectCredential(parsed, username) {
  if (!ALLOWED.has(username)) return { code: "credential_identity_rejected" };
  const users = parsed?.users;
  const password = users?.[username];
  if (users && typeof users === "object") {
    for (const key of Object.keys(users)) users[key] = "";
  }
  if (typeof password !== "string" || password.length < 24 || password.length > 256 || /[\r\n\u0000]/.test(password)) {
    return { code: "credential-file-invalid" };
  }
  return { code: "", username, password };
}

export function loadCredential({ file, username, uid, io = fs } = {}) {
  if (!ALLOWED.has(username)) return { code: "credential_identity_rejected" };
  let stat;
  try {
    stat = io.lstatSync(file);
  } catch {
    return { code: "credential-file-invalid" };
  }
  const statCode = assessCredentialFile(stat, uid);
  if (statCode) return { code: statCode };
  let parsed;
  try {
    parsed = JSON.parse(io.readFileSync(file, "utf8"));
  } catch {
    return { code: "credential-file-invalid" };
  }
  return selectCredential(parsed, username);
}
