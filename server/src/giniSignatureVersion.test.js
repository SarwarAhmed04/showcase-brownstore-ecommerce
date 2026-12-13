import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { describe, it } from "node:test";
import {
  GINI_PING_PATH,
  GINI_SIGNATURE_VERSION,
  canonicalMultipartBody,
  canonicalPairs,
  canonicalQuery,
  giniAuthHeaders,
  sha256Hex,
  signGiniRequest,
} from "./utils/giniSigner.js";

const SECRET = "fixture-secret";
const API_KEY = "fixture-api-key";
const TIMESTAMP = "1739270400";
const PRODUCTS_PATH = "/api/v2.0/third-party/products";

function hmac(signingString) {
  return crypto.createHmac("sha256", SECRET).update(signingString).digest("hex");
}

function fileHash(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

describe("GINI signature version 2", () => {
  it("sends X-SIGNATURE-VERSION 2 and never logs the signature or fixture secret", () => {
    const logs = [];
    const originals = {
      log: console.log,
      error: console.error,
      warn: console.warn,
      info: console.info,
    };
    for (const key of Object.keys(originals)) {
      console[key] = (...args) => logs.push(args.map((item) => String(item)).join(" "));
    }
    try {
      const signed = signGiniRequest({
        method: "GET",
        path: GINI_PING_PATH,
        query: "",
        body: "",
        timestamp: TIMESTAMP,
        clientSecret: SECRET,
      });
      const headers = giniAuthHeaders({
        clientId: API_KEY,
        signature: signed.signature,
        timestamp: signed.timestamp,
      });
      assert.equal(headers["X-SIGNATURE-VERSION"], GINI_SIGNATURE_VERSION);
      assert.equal(headers["X-SIGNATURE-VERSION"], "2");
      assert.equal(headers["X-API-KEY"], API_KEY);
      assert.equal(headers["X-TIMESTAMP"], TIMESTAMP);
      assert.equal(headers["X-SIGNATURE"], signed.signature);
      assert.equal(logs.length, 0);
      assert.equal(logs.some((line) => line.includes(SECRET) || line.includes(signed.signature)), false);
      assert.equal(Object.values(signed).includes(SECRET), false);
      assert.equal("clientSecret" in signed, false);
    } finally {
      Object.assign(console, originals);
    }
  });

  it("always puts ? in the signing string, including an empty query", () => {
    const signed = signGiniRequest({
      method: "GET",
      path: GINI_PING_PATH,
      query: "",
      body: "{\"ignored\":true}",
      timestamp: TIMESTAMP,
      clientSecret: SECRET,
    });
    const signingString = `GET${GINI_PING_PATH}?${TIMESTAMP}`;
    assert.equal(signingString.includes("?"), true);
    assert.equal(signed.query, "");
    assert.equal(signed.body, "");
    assert.equal(signed.signature, hmac(signingString));
    assert.notEqual(signed.signature, hmac(`GET${GINI_PING_PATH}${TIMESTAMP}`));
  });

  it("canonicalizes query strings the way the merchant docs describe", () => {
    assert.equal(canonicalQuery("?search=red+shirt&per_page=20"), "per_page=20&search=red%20shirt");
    assert.equal(canonicalQuery("?per_page=20&search=red%20shirt"), "per_page=20&search=red%20shirt");
    assert.equal(canonicalQuery(""), "");
    assert.equal(canonicalQuery("?"), "");
    assert.equal(canonicalQuery("?types[]=shirt&types[]=hat"), "types%5B%5D=hat&types%5B%5D=shirt");
    assert.equal(canonicalQuery("?types[]=shirt").includes("types%5B0%5D"), false);
    const signed = signGiniRequest({
      method: "GET",
      path: PRODUCTS_PATH,
      query: "?search=red+shirt&per_page=20",
      timestamp: TIMESTAMP,
      clientSecret: SECRET,
    });
    const signingString = `GET${PRODUCTS_PATH}?per_page=20&search=red%20shirt${TIMESTAMP}`;
    assert.equal(signed.signature, hmac(signingString));
    assert.equal(signed.body, "");
  });

  it("signs the exact JSON body after the question mark", () => {
    const body = "{\"price\":2750,\"quantity\":65}";
    const signed = signGiniRequest({
      method: "PATCH",
      path: `${PRODUCTS_PATH}/KE20/stock`,
      query: "",
      body,
      timestamp: TIMESTAMP,
      clientSecret: SECRET,
    });
    const signingString = `PATCH${PRODUCTS_PATH}/KE20/stock?${body}${TIMESTAMP}`;
    assert.equal(signed.body, body);
    assert.equal(signed.query, "");
    assert.equal(signingString.includes("?"), true);
    assert.equal(signed.signature, hmac(signingString));
    assert.notEqual(
      signed.signature,
      signGiniRequest({
        method: "PATCH",
        path: `${PRODUCTS_PATH}/KE20/stock`,
        query: "",
        body: "",
        timestamp: TIMESTAMP,
        clientSecret: SECRET,
      }).signature
    );
  });

  it("canonicalizes multipart text and hashes files with SHA-256", async () => {
    assert.equal(sha256Hex(Buffer.alloc(0)), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert.equal(canonicalPairs([["name", "My Product"], ["sku", "A+B"]]), "name=My%20Product&sku=A%2BB");
    assert.equal(canonicalPairs([["note", "a!b~c"]]), "note=a%21b~c");
    const image = Buffer.from("image-bytes");
    const imageSha = fileHash(image);
    const form = new FormData();
    form.append("price", "15000");
    form.append("name", "My Product");
    form.append("quantity", "10");
    form.append("images[]", new Blob([image], { type: "image/jpeg" }), "image.jpg");
    const body = await canonicalMultipartBody(form);
    const expectedBody = `images%5B0%5D=${imageSha}&name=My%20Product&price=15000&quantity=10`;
    assert.equal(body, expectedBody);
    const sentAgain = [...form.entries()];
    assert.equal(sentAgain.find((entry) => entry[0] === "images[]")[1].size, image.length);
    const signingString = `POST${PRODUCTS_PATH}?${expectedBody}${TIMESTAMP}`;
    const signed = signGiniRequest({
      method: "POST",
      path: PRODUCTS_PATH,
      query: "",
      body,
      timestamp: TIMESTAMP,
      clientSecret: SECRET,
    });
    assert.equal(signed.signature, hmac(signingString));
    assert.equal(signed.signatureVersion, "2");
  });

  it("signs images[] as images[0], images[1] in send order and matches the transmitted parts", async () => {
    const first = Buffer.from("first-file");
    const second = Buffer.from("second-file");
    const form = new FormData();
    form.append("_method", "PUT");
    form.append("delete_images[]", "https://cdn.example/old.jpg");
    form.append("images[]", new Blob([first], { type: "image/png" }), "first.png");
    form.append("images[]", new Blob([second], { type: "image/png" }), "second.png");
    const body = await canonicalMultipartBody(form);
    const transmitted = [...form.entries()];
    assert.deepEqual(
      transmitted.map((entry) => entry[0]),
      ["_method", "delete_images[]", "images[]", "images[]"]
    );
    assert.equal(transmitted[0][1], "PUT");
    assert.equal(transmitted[1][1], "https://cdn.example/old.jpg");
    const firstSha = fileHash(Buffer.from(await transmitted[2][1].arrayBuffer()));
    const secondSha = fileHash(Buffer.from(await transmitted[3][1].arrayBuffer()));
    assert.equal(firstSha, fileHash(first));
    assert.equal(secondSha, fileHash(second));
    assert.equal(body.includes(`images%5B0%5D=${firstSha}`), true);
    assert.equal(body.includes(`images%5B1%5D=${secondSha}`), true);
    assert.equal(body.includes("images%5B%5D"), false);
    assert.equal(body.includes("delete_images%5B0%5D=https%3A%2F%2Fcdn.example%2Fold.jpg"), true);
    assert.equal(body.includes("_method=PUT"), true);
    const asPost = signGiniRequest({
      method: "POST",
      path: `${PRODUCTS_PATH}/SKU-1`,
      query: "",
      body,
      timestamp: TIMESTAMP,
      clientSecret: SECRET,
    });
    const asPut = signGiniRequest({
      method: "PUT",
      path: `${PRODUCTS_PATH}/SKU-1`,
      query: "",
      body,
      timestamp: TIMESTAMP,
      clientSecret: SECRET,
    });
    assert.notEqual(asPost.signature, asPut.signature);
    assert.equal(asPost.signature, hmac(`POST${PRODUCTS_PATH}/SKU-1?${body}${TIMESTAMP}`));
    const signerSource = fs.readFileSync(new URL("./utils/giniSigner.js", import.meta.url), "utf8");
    assert.equal(signerSource.includes("console."), false);
    assert.equal(signerSource.includes("fetch("), false);
  });
});
