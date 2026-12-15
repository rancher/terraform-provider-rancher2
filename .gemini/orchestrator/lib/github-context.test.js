import assert from "node:assert";
import test from "node:test";
import { getPRComments, sys } from "./github-context.js";

test("github-context - getPRComments", async (t) => {
  await t.test(
    "executes read_comments.js with arguments and returns formatted comments",
    async () => {
      let capturedCmd = null;
      let capturedArgs = null;
      let capturedOptions = null;

      t.mock.method(sys, "execFileAsync", async (cmd, args, options) => {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedOptions = options;
        return {
          stdout: "=== Comments for PR #448 ===\nSome mock comment text\n",
        };
      });

      const comments = await getPRComments(448);
      assert.strictEqual(typeof comments, "string");
      assert.match(comments, /Comments for PR #448/);
      assert.strictEqual(capturedCmd, process.execPath);
      assert.ok(capturedArgs[0].endsWith("read_comments.js"));
      assert.strictEqual(capturedArgs[1], "448");
      assert.strictEqual(capturedOptions.maxBuffer, 10 * 1024 * 1024);
    },
  );

  await t.test(
    "propagates error message when child process fails",
    async () => {
      t.mock.method(sys, "execFileAsync", async () => {
        const err = new Error("Process exited with code 1");
        err.stderr = "API rate limit exceeded";
        throw err;
      });

      await assert.rejects(
        async () => {
          await getPRComments("448");
        },
        {
          message:
            /Failed to fetch PR comments programmatically: API rate limit exceeded/,
        },
      );
    },
  );

  await t.test("falls back to stdout when stderr is empty", async () => {
    t.mock.method(sys, "execFileAsync", async () => {
      const err = new Error("Process exited with code 1");
      err.stderr = "  \n";
      err.stdout = "Error: PR #448 not found\n";
      throw err;
    });

    await assert.rejects(() => getPRComments("448"), {
      message:
        /Failed to fetch PR comments programmatically: Error: PR #448 not found$/,
    });
  });

  await t.test(
    "falls back to the error message when stderr and stdout are empty",
    async () => {
      t.mock.method(sys, "execFileAsync", async () => {
        const err = new Error("spawn ENOENT");
        err.stderr = "";
        err.stdout = "";
        throw err;
      });

      await assert.rejects(() => getPRComments("448"), {
        message: /Failed to fetch PR comments programmatically: spawn ENOENT$/,
      });
    },
  );
});

test("github-context - repo-root script path and nullish PR targets", async (t) => {
  for (const value of [null, undefined, ""]) {
    await t.test(
      `maps ${JSON.stringify(value) ?? "undefined"} to "current"`,
      async () => {
        let capturedArgs = null;
        t.mock.method(sys, "execFileAsync", async (cmd, args) => {
          capturedArgs = args;
          return { stdout: "" };
        });
        await getPRComments(value, { repoRoot: "/repo" });
        assert.strictEqual(capturedArgs[1], "current");
      },
    );
  }

  await t.test("passes numeric PR targets as strings", async () => {
    let capturedArgs = null;
    t.mock.method(sys, "execFileAsync", async (cmd, args) => {
      capturedArgs = args;
      return { stdout: "" };
    });
    await getPRComments(2719, { repoRoot: "/repo" });
    assert.strictEqual(capturedArgs[1], "2719");
  });

  await t.test(
    "resolves the skill script from the repo root and runs there, not process.cwd()",
    async () => {
      let captured = null;
      t.mock.method(sys, "getRepoRoot", async () => "/resolved/root");
      t.mock.method(sys, "execFileAsync", async (cmd, args, options) => {
        captured = { args, options };
        return { stdout: "" };
      });
      await getPRComments("current");
      assert.strictEqual(
        captured.args[0],
        "/resolved/root/.gemini/skills/github-pr/scripts/read_comments.js",
      );
      assert.strictEqual(captured.options.cwd, "/resolved/root");
    },
  );
});
