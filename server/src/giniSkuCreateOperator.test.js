import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import {
  assessApprovalStat,
  assessDirectoryStat,
  assessSocketStat,
  operatorExchange,
  parseApprovalFile,
  parsePeerLine,
  phraseMatches,
  readConcealedLine,
  resetSkuCreateOperator,
  startSkuCreateOperator,
  stopSkuCreateOperator,
  submitOperatorCommand,
} from "./utils/giniSkuCreateOperator.js";

const PREVIEW_PHRASE = "preview-approval-phrase-local-only";
const CREATE_PHRASE = "create-approval-phrase-local-only";

function hash(phrase) {
  return crypto.createHash("sha256").update(phrase, "utf8").digest("hex");
}

function fileStat(mode, uid, { file = true, link = false } = {}) {
  return {
    uid,
    mode,
    isFile: () => file,
    isDirectory: () => !file,
    isSocket: () => false,
    isSymbolicLink: () => link,
  };
}

describe("SKU create operator controls", () => {
  after(async () => {
    await stopSkuCreateOperator();
  });

  it("accepts only a private approval file owned by the server uid", () => {
    assert.equal(assessApprovalStat(fileStat(0o100600, 1000), 1000).ok, true);
    assert.equal(assessApprovalStat(fileStat(0o100600, 0), 0).ok, true);
    assert.equal(assessApprovalStat(fileStat(0o100600, 0), 1000).reason, "approval_file_owner_mismatch");
    assert.equal(assessApprovalStat(fileStat(0o100640, 1000), 1000).reason, "approval_file_rejected");
    assert.equal(assessApprovalStat(fileStat(0o100600, 1000, { link: true }), 1000).reason, "approval_file_rejected");
    assert.equal(assessDirectoryStat({ ...fileStat(0o40700, 1000, { file: false }), isDirectory: () => true }, 1000).ok, true);
    assert.equal(assessSocketStat({ ...fileStat(0o140600, 1000), isSocket: () => true, isDirectory: () => false }, 1000).ok, true);
    const same = hash(PREVIEW_PHRASE);
    assert.equal(parseApprovalFile(`preview ${same}\ncreate ${same}\n`).ok, false);
    assert.equal(parseApprovalFile(`preview ${hash(PREVIEW_PHRASE)}\ncreate ${hash(CREATE_PHRASE)}\n`).ok, true);
    assert.equal(phraseMatches(PREVIEW_PHRASE, hash(CREATE_PHRASE)), false);
    assert.equal(phraseMatches(CREATE_PHRASE, hash(CREATE_PHRASE)), true);
    assert.equal(parsePeerLine("15 1000 1000\n").uid, 1000);
    assert.equal(parsePeerLine("uid 1000").ok, false);
  });

  it("does not echo concealed approval input or accept command arguments", async () => {
    const input = new PassThrough();
    const output = { writes: "", write(chunk) { this.writes += String(chunk); } };
    input.write(`${PREVIEW_PHRASE}\n`);
    const hidden = await readConcealedLine(input, output);
    assert.equal(hidden, PREVIEW_PHRASE);
    assert.equal(output.writes.includes(PREVIEW_PHRASE), false);
    const tty = new PassThrough();
    tty.isTTY = true;
    tty.setRawMode = () => {};
    const sink = { writes: "", write(chunk) { this.writes += String(chunk); } };
    const pending = readConcealedLine(tty, sink);
    tty.write("secret-approval");
    tty.write("\n");
    assert.equal(await pending, "secret-approval");
    assert.equal(sink.writes.includes("secret-approval"), false);
    const rejected = await submitOperatorCommand({
      stream: new PassThrough(),
      output,
      socketPath: "unused",
      args: ["preview", PREVIEW_PHRASE],
    });
    assert.equal(rejected.code, "arguments_rejected");
    assert.equal(output.writes.includes(PREVIEW_PHRASE), false);
  });

  it("fails closed when Linux peer verification is unavailable and rejects a different uid", async () => {
    const unavailable = await startSkuCreateOperator();
    assert.equal(unavailable.listening, false);
    if (process.platform !== "linux") assert.equal(unavailable.reason, "peer_verification_unavailable");
    const approval = path.join(os.tmpdir(), `brownstore-operator-approval-${process.pid}.txt`);
    fs.writeFileSync(approval, `preview ${hash(PREVIEW_PHRASE)}\ncreate ${hash(CREATE_PHRASE)}\n`);
    let posts = 0;
    const started = await startSkuCreateOperator({
      approvalFile: approval,
      directory: path.join(os.tmpdir(), `brownstore-operator-peer-${process.pid}`),
      socketPath: `\\\\.\\pipe\\brownstore-operator-peer-${process.pid}`,
      euid: 1000,
      statApprovalFile: () => fileStat(0o100600, 1000),
      readPeer: async () => ({ ok: true, uid: 0, gid: 0, pid: 1 }),
      sendCreate: async () => {
        posts += 1;
        return { ok: true, sentToGini: 1, sku: "8096", productId: "6ab76c9bf5a4cb275fae3e9d" };
      },
    });
    assert.equal(started.listening, true);
    const rejected = await operatorExchange(started.socketPath, { action: "create", approval: CREATE_PHRASE });
    assert.equal(rejected.json.code, "peer_rejected");
    assert.equal(posts, 0);
    assert.equal(rejected.raw.includes(CREATE_PHRASE), false);
    fs.rmSync(approval, { force: true });
    await stopSkuCreateOperator();
    resetSkuCreateOperator();
  });

  it("keeps the operator startup call free of a peer bypass", () => {
    const source = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");
    const call = source.slice(source.indexOf("startSkuCreateOperator("), source.indexOf("GINI_SKU_CREATE_OPERATOR"));
    assert.equal(call.includes("readPeer"), false);
    assert.equal(call.includes("statApprovalFile"), false);
    assert.equal(source.includes("BROWNSTORE_SKU_CREATE_APPROVAL_FILE"), false);
  });
});
