import assert from "node:assert";
import test from "node:test";
import {
  DEFAULT_EXERCISE_MODELS,
  closeSessionSafe,
  computeExitCode,
  exerciseModel,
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
} = {}) {
  const sessions = [];
  const createAgent = () => ({
    session() {
      const s = {
        closed: 0,
        signal: null,
        async initialize() {
          if (initError) {
            throw initError;
          }
        },
        async *sendStream(_prompt, signal) {
          s.signal = signal;
          if (hang) {
            // Never yields and ignores the abort signal, like a wedged SDK stream.
            await new Promise(() => {});
          }
          for (const c of chunks) {
            yield c;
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
      await closeSessionSafe({
        close: async () => {
          throw new Error("already closed");
        },
      });
    },
  );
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
      t2.mock.method(fsp.default, "writeFile", async () => {});
      try {
        const summary = await main({
          models: ["a", "b"],
          exercise: async () => {
            throw new Error("down");
          },
        });
        assert.strictEqual(summary.failed.length, 2);
        assert.strictEqual(process.exitCode, 1);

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
