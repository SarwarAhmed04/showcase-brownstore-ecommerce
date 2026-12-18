import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { operatorExchange, startSkuCreateOperator, stopSkuCreateOperator } from "./utils/giniSkuCreateOperator.js";

const linux = process.platform === "linux" && typeof process.geteuid === "function";
const PREVIEW_PHRASE = "preview-approval-phrase-linux-only";
const CREATE_PHRASE = "create-approval-phrase-linux-only";

function hash(phrase) {
  return crypto.createHash("sha256").update(phrase, "utf8").digest("hex");
}

describe("real Linux operator socket", { skip: linux ? false : "Real Linux peer and permission tests were not run on this host" }, () => {
  const directory = path.join(os.tmpdir(), `brownstore-linux-operator-${process.pid}`);
  const approval = path.join(directory, "approval");

  after(async () => {
    await stopSkuCreateOperator();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("verifies the peer uid and private socket permissions", async () => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(approval, `preview ${hash(PREVIEW_PHRASE)}\ncreate ${hash(CREATE_PHRASE)}\n`, { mode: 0o644 });
    const loose = await startSkuCreateOperator({ approvalFile: approval, directory });
    assert.equal(loose.listening, false);
    assert.equal(loose.reason, "approval_file_rejected");
    fs.chmodSync(approval, 0o600);
    const started = await startSkuCreateOperator({ approvalFile: approval, directory });
    assert.equal(started.listening, true);
    const dirStat = fs.lstatSync(directory);
    const sockStat = fs.lstatSync(started.socketPath);
    assert.equal(dirStat.isSymbolicLink(), false);
    assert.equal(dirStat.uid, process.geteuid());
    assert.equal(dirStat.mode & 0o777, 0o700);
    assert.equal(sockStat.isSocket(), true);
    assert.equal(sockStat.uid, process.geteuid());
    assert.equal(sockStat.mode & 0o777, 0o600);
    const rejected = await operatorExchange(started.socketPath, { action: "create", approval: "wrong-approval-phrase-value" });
    assert.equal(rejected.json.code, "approval_rejected");
    assert.equal(rejected.raw.includes(CREATE_PHRASE), false);
    assert.equal(rejected.raw.includes(PREVIEW_PHRASE), false);
  });
});
