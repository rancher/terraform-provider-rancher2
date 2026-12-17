import assert from "node:assert";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers";
import {
  DEFAULT_EXERCISE_MODELS,
  closeSessionSafe,
  computeExitCode,
  exerciseModel,
  exerciseWithRetry,
  main,
  parseExerciseModels,
} from "../exercise-agents.js";

/**
 * Builds a fake agent factory whose session streams the given chunks.
 * @param {object} behavior
 * @returns {{createAgent: Function, sessions: Array}}
 */
function fakeAgent({
  chunks = [{ type: "content", value: "hi" }],
  hang = false,
  initError = null,
  initDelayMs = 0,
  streamDelayMs = 0,
} = {}) {
  const sessions = [];
  const createAgent = () => ({
    session() {
      const s = {
        closed: 0,
        signal: null,
        streamStarted: false,
        streamFinalized: false,
        async initialize() {
          if (initDelayMs) {
            await new Promise((resolve) => setTimeout(resolve, initDelayMs));
          }
          if (initError) {
            throw initError;
          }
        },
        async *sendStream(_prompt, signal) {
          s.signal = signal;
          s.streamStarted = true;
          try {
            if (hang) {
              // Never yields and ignores the abort signal, like a wedged SDK stream.
              await new Promise(() => {});
            }
            if (streamDelayMs) {
              // Ignores the abort signal and yields late, after the deadline.
              await new Promise((resolve) =>
                setTimeout(resolve, streamDelayMs),
              );
            }
            for (const c of chunks) {
              yield c;
            }
          } finally {
            s.streamFinalized = true;
          }
        },
        async close() {
          s.closed++;
        },
      };
      sessions.push(s);
      return s;
    },
  });
  return { createAgent, sessions };
}

test("exercise-agents - parseExerciseModels", () => {
  assert.deepStrictEqual(
    parseExerciseModels(undefined),
    DEFAULT_EXERCISE_MODELS,
  );
  assert.deepStrictEqual(parseExerciseModels(" a , ,b "), ["a", "b"]);
  assert.deepStrictEqual(parseExerciseModels(" , "), DEFAULT_EXERCISE_MODELS);
  assert.deepStrictEqual(parseExerciseModels(null), DEFAULT_EXERCISE_MODELS);
  assert.deepStrictEqual(parseExerciseModels(""), DEFAULT_EXERCISE_MODELS);
  assert.deepStrictEqual(parseExerciseModels("   "), DEFAULT_EXERCISE_MODELS);
});

test("exercise-agents - exerciseModel timeout and cleanup", async (t) => {
  await t.test("returns streamed text and closes the session", async () => {
    const { createAgent, sessions } = fakeAgent({
      chunks: [
        { type: "content", value: "Good " },
        { type: "content", value: "morning" },
      ],
    });
    const text = await exerciseModel("m", { createAgent, timeoutMs: 1000 });
    assert.strictEqual(text, "Good morning");
    assert.strictEqual(sessions[0].closed, 1);
  });

  await t.test(
    "a stalled stream that ignores abort is bounded by the timeout and the session is closed",
    async () => {
      const { createAgent, sessions } = fakeAgent({ hang: true });
      const started = Date.now();
      await assert.rejects(
        exerciseModel("m", { createAgent, timeoutMs: 50 }),
        /timed out/,
      );
      assert.ok(Date.now() - started < 2000);
      assert.strictEqual(sessions[0].signal.aborted, true);
      assert.strictEqual(sessions[0].closed, 1);
    },
  );

  await t.test(
    "late chunks after the timeout are dropped and the stream generator is closed",
    async () => {
      const { createAgent, sessions } = fakeAgent({
        streamDelayMs: 80,
        chunks: [
          { type: "content", value: "late " },
          { type: "content", value: "reply" },
        ],
      });
      const texts = [];
      await assert.rejects(
        exerciseModel("m", {
          createAgent,
          timeoutMs: 20,
          onText: (text) => texts.push(text),
        }),
        /timed out/,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.deepStrictEqual(texts, []);
      assert.strictEqual(sessions[0].signal.aborted, true);
      assert.strictEqual(sessions[0].streamFinalized, true);
    },
  );

  await t.test(
    "an initialize that finishes after the timeout never opens a stream",
    async () => {
      const { createAgent, sessions } = fakeAgent({ initDelayMs: 80 });
      const texts = [];
      await assert.rejects(
        exerciseModel("m", {
          createAgent,
          timeoutMs: 20,
          onText: (text) => texts.push(text),
        }),
        /timed out/,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.strictEqual(sessions[0].streamStarted, false);
      assert.deepStrictEqual(texts, []);
    },
  );

  await t.test(
    "empty responses and init errors still close the session",
    async () => {
      const empty = fakeAgent({ chunks: [{ type: "content", value: "  " }] });
      await assert.rejects(
        exerciseModel("m", { createAgent: empty.createAgent, timeoutMs: 1000 }),
        /empty response/,
      );
      assert.strictEqual(empty.sessions[0].closed, 1);

      const broken = fakeAgent({ initError: new Error("quota exhausted") });
      await assert.rejects(
        exerciseModel("m", {
          createAgent: broken.createAgent,
          timeoutMs: 1000,
        }),
        /quota exhausted/,
      );
      assert.strictEqual(broken.sessions[0].closed, 1);
    },
  );

  await t.test(
    "closeSessionSafe tolerates missing sessions and close failures",
    async () => {
      await closeSessionSafe(undefined);
      await closeSessionSafe({});
      let failingCloseCalls = 0;
      await closeSessionSafe({
        close: async () => {
          failingCloseCalls++;
          throw new Error("already closed");
        },
      });
      assert.strictEqual(failingCloseCalls, 1);
    },
  );

  await t.test("closeSessionSafe invokes close exactly once", async () => {
    let calls = 0;
    await closeSessionSafe({
      close: async () => {
        calls++;
      },
    });
    assert.strictEqual(calls, 1);
  });
});

test("exercise-agents - exit code", async (t) => {
  await t.test(
    "computeExitCode fails only when models were requested and none passed",
    () => {
      assert.strictEqual(computeExitCode({ passed: [] }, 3), 1);
      assert.strictEqual(computeExitCode({ passed: ["a"] }, 3), 0);
      assert.strictEqual(computeExitCode({ passed: [] }, 0), 0);
    },
  );

  await t.test(
    "main sets a non-zero process.exitCode when every model fails",
    async (t2) => {
      const originalExitCode = process.exitCode;
      t2.mock.method(console, "log", () => {});
      t2.mock.method(console, "error", () => {});
      t2.mock.method(process.stdout, "write", () => true);
      const fsp = await import("node:fs/promises");
      t2.mock.method(fsp.default, "mkdir", async () => {});
      const writeFileMock = t2.mock.method(
        fsp.default,
        "writeFile",
        async () => {},
      );
      try {
        const summary = await main({
          models: ["a", "b"],
          exercise: async () => {
            throw new Error("down");
          },
        });
        assert.strictEqual(summary.failed.length, 2);
        assert.strictEqual(process.exitCode, 1);
        const logPath = writeFileMock.mock.calls[0].arguments[0];
        assert.ok(
          logPath.endsWith(path.join(".gemini", "tmp", "exercise-agents.log")),
          `log should be written under .gemini/tmp, got ${logPath}`,
        );

        await main({
          models: ["a", "b"],
          exercise: async (m) =>
            m === "a" ? "ok" : Promise.reject(new Error("x")),
        });
        assert.strictEqual(process.exitCode, 0);
      } finally {
        process.exitCode = originalExitCode;
      }
    },
  );
});

test("exercise-agents - retries", async (t) => {
  /** Builds an exercise that fails with the given errors, then answers. */
  const failThenAnswer = (...errors) => {
    const calls = [];
    const exercise = async (model, options) => {
      calls.push({ model, options });
      if (calls.length <= errors.length) {
        throw errors[calls.length - 1];
      }
      return "hello";
    };
    return { calls, exercise };
  };

  await t.test(
    "exerciseWithRetry backs off from 3 seconds on retryable errors",
    async () => {
      const { calls, exercise } = failThenAnswer(
        Object.assign(new Error("conflict"), { status: 409 }),
        new Error("429 Too Many Requests"),
      );
      const delays = [];
      const messages = [];
      const exerciseOptions = { onText: () => {} };
      const result = await exerciseWithRetry("m", {
        exercise,
        exerciseOptions,
        sleep: async (ms) => delays.push(ms),
        random: () => 0,
        onRetry: (msg) => messages.push(msg),
      });
      assert.strictEqual(result, "hello");
      assert.deepStrictEqual(delays, [3000, 6000]);
      assert.strictEqual(calls.length, 3);
      assert.ok(
        calls.every((c) => c.model === "m" && c.options === exerciseOptions),
      );
      assert.match(
        messages[0],
        /m returned a retryable error \(conflict\)\. Retry 1\/5 in 3000ms/,
      );
    },
  );

  await t.test(
    "exerciseWithRetry gives up after MODEL_MAX_RETRIES retries",
    async () => {
      const busy = new Error("503 Service Unavailable");
      const { calls, exercise } = failThenAnswer(
        busy,
        busy,
        busy,
        busy,
        busy,
        busy,
        busy,
      );
      const delays = [];
      await assert.rejects(
        exerciseWithRetry("m", {
          exercise,
          exerciseOptions: {},
          sleep: async (ms) => delays.push(ms),
          random: () => 0,
        }),
        /503/,
      );
      assert.deepStrictEqual(delays, [3000, 6000, 12000, 24000, 48000]);
      assert.strictEqual(calls.length, 6);
    },
  );

  await t.test(
    "exerciseWithRetry fails fast on timeouts and other errors",
    async () => {
      for (const err of [
        new Error("Model quota exercise request timed out after 60s."),
        new Error("Received empty response from model."),
      ]) {
        const { calls, exercise } = failThenAnswer(err);
        await assert.rejects(
          exerciseWithRetry("m", { exercise, exerciseOptions: {} }),
          err,
        );
        assert.strictEqual(calls.length, 1);
      }
    },
  );

  await t.test(
    "exerciseWithRetry uses the real sleep by default",
    async (t2) => {
      t2.mock.timers.enable({ apis: ["setTimeout"] });
      const { calls, exercise } = failThenAnswer(
        new Error("RESOURCE_EXHAUSTED"),
      );
      const pending = exerciseWithRetry("m", { exercise, exerciseOptions: {} });
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(calls.length, 1);
      t2.mock.timers.tick(3750);
      assert.strictEqual(await pending, "hello");
      assert.strictEqual(calls.length, 2);
    },
  );

  await t.test("main retries a model and logs the backoff", async (t2) => {
    const originalExitCode = process.exitCode;
    t2.mock.method(console, "log", () => {});
    const errors = t2.mock.method(console, "error", () => {});
    const write = t2.mock.method(process.stdout, "write", () => true);
    const fsp = await import("node:fs/promises");
    t2.mock.method(fsp.default, "mkdir", async () => {});
    t2.mock.method(fsp.default, "writeFile", async () => {});
    const delays = [];
    let attempts = 0;
    try {
      const summary = await main({
        models: ["a"],
        exercise: async (_model, { onText }) => {
          attempts++;
          if (attempts === 1) {
            throw Object.assign(new Error("busy"), { status: 503 });
          }
          onText("hi");
          return "hi";
        },
        retryBackoff: { sleep: async (ms) => delays.push(ms), random: () => 0 },
      });
      assert.deepStrictEqual(summary.passed, ["a"]);
      assert.deepStrictEqual(delays, [3000]);
      assert.ok(
        errors.mock.calls.some((c) =>
          /Retry 1\/5 in 3000ms/.test(c.arguments[0]),
        ),
      );
      assert.ok(write.mock.calls.some((c) => c.arguments[0] === "hi"));
    } finally {
      process.exitCode = originalExitCode;
    }
  });
});
