import assert from "node:assert";
import test from "node:test";
import {
  backoffDelayMs,
  isRetryableModelError,
  JITTER_RATIO,
  MAX_DELAY_MS,
  MIN_DELAY_MS,
  MODEL_MAX_RETRIES,
  RETRYABLE_HTTP_STATUSES,
  RETRYABLE_NETWORK_CODES,
  RETRYABLE_PHRASES,
  RETRYABLE_STATUS_NAMES,
  sleep,
} from "../lib/backoff.js";

test("backoff constants", () => {
  assert.strictEqual(MIN_DELAY_MS, 3000);
  assert.strictEqual(MAX_DELAY_MS, 60000);
  assert.strictEqual(MODEL_MAX_RETRIES, 5);
  assert.strictEqual(JITTER_RATIO, 0.25);
  assert.deepStrictEqual(
    [...RETRYABLE_HTTP_STATUSES],
    [408, 409, 429, 500, 502, 503, 504],
  );
  assert.ok(Object.isFrozen(RETRYABLE_HTTP_STATUSES));
});

test("backoffDelayMs", async (t) => {
  await t.test("doubles from 3 seconds without jitter", () => {
    const delays = [0, 1, 2, 3, 4].map((retry) =>
      backoffDelayMs(retry, () => 0),
    );
    assert.deepStrictEqual(delays, [3000, 6000, 12000, 24000, 48000]);
  });

  await t.test("adds up to 25% jitter", () => {
    assert.strictEqual(
      backoffDelayMs(0, () => 0.5),
      3375,
    );
    assert.strictEqual(
      backoffDelayMs(0, () => 1),
      3750,
    );
  });

  await t.test("caps at 60 seconds, jitter included", () => {
    assert.strictEqual(
      backoffDelayMs(4, () => 1),
      MAX_DELAY_MS,
    );
    assert.strictEqual(
      backoffDelayMs(5, () => 0),
      MAX_DELAY_MS,
    );
    assert.strictEqual(
      backoffDelayMs(1e9, () => 0.9),
      MAX_DELAY_MS,
    );
  });

  await t.test("never waits less than 3 seconds for odd input", () => {
    assert.strictEqual(
      backoffDelayMs(-2, () => 0),
      MIN_DELAY_MS,
    );
    assert.strictEqual(
      backoffDelayMs("x", () => 0),
      MIN_DELAY_MS,
    );
    assert.strictEqual(
      backoffDelayMs(0, () => -1),
      MIN_DELAY_MS,
    );
    assert.strictEqual(
      backoffDelayMs(0, () => NaN),
      MIN_DELAY_MS,
    );
    assert.strictEqual(
      backoffDelayMs(0, () => 7),
      3750,
    );
  });

  await t.test("uses Math.random by default", () => {
    const delay = backoffDelayMs(0);
    assert.ok(delay >= MIN_DELAY_MS && delay <= 3750);
  });
});

test("sleep waits for the given time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let done = false;
  const pending = sleep(3000).then(() => {
    done = true;
  });
  t.mock.timers.tick(2999);
  await Promise.resolve();
  assert.strictEqual(done, false);
  t.mock.timers.tick(1);
  await pending;
  assert.strictEqual(done, true);
});

test("isRetryableModelError", async (t) => {
  await t.test(
    "retries every listed HTTP status in status, code, response and cause",
    () => {
      for (const status of RETRYABLE_HTTP_STATUSES) {
        assert.strictEqual(
          isRetryableModelError({ status }),
          true,
          `status ${status}`,
        );
        assert.strictEqual(
          isRetryableModelError({ code: String(status) }),
          true,
          `code ${status}`,
        );
        assert.strictEqual(
          isRetryableModelError({ response: { status } }),
          true,
          `response ${status}`,
        );
        assert.strictEqual(
          isRetryableModelError({ cause: { status } }),
          true,
          `cause.status ${status}`,
        );
        assert.strictEqual(
          isRetryableModelError({ cause: { code: status } }),
          true,
          `cause.code ${status}`,
        );
      }
    },
  );

  await t.test(
    "retries Google status names and network codes in fields",
    () => {
      for (const name of RETRYABLE_STATUS_NAMES) {
        assert.strictEqual(
          isRetryableModelError({ status: ` ${name} ` }),
          true,
          name,
        );
      }
      for (const code of RETRYABLE_NETWORK_CODES) {
        assert.strictEqual(
          isRetryableModelError(Object.assign(new Error("boom"), { code })),
          true,
          code,
        );
      }
    },
  );

  await t.test(
    "fails fast on an unlisted HTTP status even when the message looks retryable",
    () => {
      assert.strictEqual(
        isRetryableModelError(
          Object.assign(new Error("429 rate limit"), { status: 400 }),
        ),
        false,
      );
      assert.strictEqual(isRetryableModelError({ status: 404 }), false);
    },
  );

  await t.test(
    "ignores fields that are not statuses and falls back to the message",
    () => {
      assert.strictEqual(
        isRetryableModelError(
          Object.assign(new Error("503 Service Unavailable"), { code: "X" }),
        ),
        true,
      );
      assert.strictEqual(
        isRetryableModelError(
          Object.assign(new Error("plain"), { status: 99, code: 1.5 }),
        ),
        false,
      );
      assert.strictEqual(
        isRetryableModelError(
          Object.assign(new Error("plain"), { status: 600 }),
        ),
        false,
      );
    },
  );

  await t.test(
    "matches status codes, names, network codes and phrases in messages",
    () => {
      for (const status of RETRYABLE_HTTP_STATUSES) {
        assert.strictEqual(
          isRetryableModelError(new Error(`[${status}] failed`)),
          true,
          `message ${status}`,
        );
      }
      for (const name of [
        ...RETRYABLE_STATUS_NAMES,
        ...RETRYABLE_NETWORK_CODES,
      ]) {
        assert.strictEqual(
          isRetryableModelError(new Error(`got ${name}`)),
          true,
          name,
        );
      }
      for (const phrase of RETRYABLE_PHRASES) {
        assert.strictEqual(
          isRetryableModelError(new Error(`Error: ${phrase.toUpperCase()}`)),
          true,
          phrase,
        );
      }
      assert.strictEqual(isRetryableModelError("ABORTED by server"), true);
    },
  );

  await t.test(
    "does not match lower-case status names or digits inside numbers",
    () => {
      assert.strictEqual(
        isRetryableModelError(new Error("session aborted by user")),
        false,
      );
      assert.strictEqual(
        isRetryableModelError(new Error("unavailable tool")),
        false,
      );
      assert.strictEqual(
        isRetryableModelError(new Error("id 14290 failed")),
        false,
      );
    },
  );

  await t.test("never retries an abort, an empty error or a non-error", () => {
    const abort = new Error("503");
    abort.name = "AbortError";
    assert.strictEqual(isRetryableModelError(abort), false);
    assert.strictEqual(isRetryableModelError(null), false);
    assert.strictEqual(isRetryableModelError(undefined), false);
    assert.strictEqual(isRetryableModelError(""), false);
    assert.strictEqual(isRetryableModelError(42), false);
    assert.strictEqual(isRetryableModelError({ message: 42 }), false);
  });

  await t.test("survives throwing getters", () => {
    const err = {};
    for (const prop of [
      "name",
      "status",
      "code",
      "response",
      "cause",
      "message",
    ]) {
      Object.defineProperty(err, prop, {
        get() {
          throw new Error("getter");
        },
      });
    }
    assert.strictEqual(isRetryableModelError(err), false);
    const fn = () => {};
    fn.status = 503;
    assert.strictEqual(isRetryableModelError(fn), true);
  });
});
