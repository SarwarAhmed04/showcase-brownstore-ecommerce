import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { GiniClientError } from "./services/giniClient.js";
import {
  parseRetryAfterMs,
  retryWaitMs,
  setGiniRetrySleep,
  waitForGiniRetry,
  withGiniReadRetry,
} from "./utils/giniRetry.js";

describe("Gini Retry-After parsing and bounded read retries", () => {
  afterEach(() => {
    setGiniRetrySleep(null);
  });

  it("parses Retry-After seconds and HTTP-date values", () => {
    assert.equal(parseRetryAfterMs("2"), 2000);
    assert.equal(parseRetryAfterMs("0"), 0);
    const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
    assert.equal(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:05 GMT", now), 5000);
    assert.equal(parseRetryAfterMs("not-a-date"), null);
  });

  it("never waits less than Retry-After and uses bounded backoff when it is absent", () => {
    assert.equal(retryWaitMs({ retryAfter: "3" }, 1), 3000);
    assert.equal(retryWaitMs({}, 1), 400);
    assert.equal(retryWaitMs({}, 2), 800);
  });

  it("retries safe reads after HTTP 429 and stops after retry exhaustion", async () => {
    const waits = [];
    setGiniRetrySleep(async (ms) => {
      waits.push(ms);
    });
    let calls = 0;
    await assert.rejects(
      () =>
        withGiniReadRetry(async () => {
          calls += 1;
          const err = new GiniClientError("Gini rate limit reached. Try again shortly.", {
            status: 429,
            code: "rate_limited",
            httpStatus: 429,
          });
          err.retryAfter = "0";
          throw err;
        }),
      (err) => err.code === "rate_limited"
    );
    assert.equal(calls, 4);
    assert.deepEqual(waits, [0, 0, 0]);
  });

  it("does not retry earlier than a long Retry-After", async () => {
    const waits = [];
    setGiniRetrySleep(async (ms) => {
      waits.push(ms);
    });
    const err = new GiniClientError("slow down", { status: 429, code: "rate_limited", httpStatus: 429 });
    err.retryAfter = "60";
    const waited = await waitForGiniRetry(err, 1, async (ms) => {
      waits.push(ms);
    });
    assert.equal(waited, false);
    assert.deepEqual(waits, []);
  });
});
