import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { downloadGiniSourceImage, setGiniImageFetch } from "./utils/giniImageDownload.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

describe("Gini image download CDN fallback", () => {
  afterEach(() => {
    setGiniImageFetch(null);
  });

  it("uses the authorized CDN copy when the local upload file is missing", async () => {
    const requested = [];
    setGiniImageFetch(async (url) => {
      requested.push(String(url));
      return {
        status: 200,
        headers: {
          get(name) {
            return String(name || "").toLowerCase() === "content-type" ? "image/png" : null;
          },
        },
        async arrayBuffer() {
          return PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength);
        },
      };
    });
    const image = await downloadGiniSourceImage("/uploads/products/missing-local-copy-09d1.png");
    assert.equal(image.source, "cdn");
    assert.equal(image.sourceUrl, "/uploads/products/missing-local-copy-09d1.png");
    assert.equal(requested[0], "https://cdn.ibsher.com/uploads/products/missing-local-copy-09d1.png");
    assert.equal(image.bytes.length, PNG.length);
  });
});
