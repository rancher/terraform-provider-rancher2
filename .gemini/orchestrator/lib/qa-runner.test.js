import assert from "node:assert";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

import {
  isFileInReviewScope,
  parseOrchestratorArgs,
  stageAndCommit,
  stageReviewedFiles,
} from "../orchestrator.js";
import {
  DEFAULT_FIXER_COMMAND,
  DEFAULT_QA_COMMANDS,
  runQAPipeline,
  shellQuote,
} from "./qa-runner.js";

test("runQAPipeline execution flow and concurrency rules", async (t) => {
  await t.test(
    "runs test suite and linter commands concurrently when fix is false",
    async () => {
      const executedCommands = [];
      const mockExec = async (cmd) => {
        executedCommands.push(cmd);
        return { stdout: `ok: ${cmd}`, stderr: "" };
      };

      const result = await runQAPipeline({ fix: false, execFn: mockExec });

      assert.strictEqual(result.success, true);
      assert.deepStrictEqual(
        executedCommands.sort(),
        [...DEFAULT_QA_COMMANDS].sort(),
      );
    },
  );

  await t.test(
    "runs fixer sequentially before validation suites when fix is true",
    async () => {
      const callOrder = [];
      let fixerCompleted = false;

      const mockExec = async (cmd) => {
        callOrder.push(cmd);
        if (cmd.includes("--fix")) {
          fixerCompleted = true;
          return { stdout: "fixed files", stderr: "" };
        }
        assert.strictEqual(
          fixerCompleted,
          true,
          "Validation commands must run only after fixer completes",
        );
        return { stdout: `passed: ${cmd}`, stderr: "" };
      };

      const result = await runQAPipeline({ fix: true, execFn: mockExec });

      assert.strictEqual(result.success, true);
      assert.strictEqual(callOrder[0], DEFAULT_FIXER_COMMAND);
      assert.strictEqual(callOrder.length, 3);
      assert.ok(result.stdout.includes("fixed files"));
    },
  );

  await t.test("supports custom fixerCommand when fix is true", async () => {
    const callOrder = [];
    const mockExec = async (cmd) => {
      callOrder.push(cmd);
      return { stdout: `ran: ${cmd}`, stderr: "" };
    };

    const result = await runQAPipeline({
      fix: true,
      execFn: mockExec,
      fixerCommand: "npm run lint -- --fix",
      commands: ["npm test"],
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(callOrder[0], "npm run lint -- --fix");
    assert.strictEqual(callOrder[1], "npm test");
  });

  await t.test(
    "handles fixer failure and reports failure without throwing",
    async () => {
      const mockExec = async (cmd) => {
        if (cmd.includes("--fix")) {
          const err = new Error("Fixer failed");
          err.stdout = "";
          err.stderr = "Syntax error preventing automatic fix";
          throw err;
        }
        return { stdout: "ok", stderr: "" };
      };

      const result = await runQAPipeline({ fix: true, execFn: mockExec });

      assert.strictEqual(result.success, false);
      assert.ok(
        result.stderr.includes("Syntax error preventing automatic fix"),
      );
    },
  );

  await t.test(
    "safely string-casts Buffer or non-string stdout and stderr error properties",
    async () => {
      const mockExec = async (cmd) => {
        if (cmd.includes("--fix")) {
          const err = new Error("Process exited with code 1");
          err.stdout = Buffer.from("fix stdout buffer");
          err.stderr = Buffer.from("fix stderr buffer");
          throw err;
        }
        const err = new Error("Validation failed");
        err.stdout = 12345;
        err.stderr = null;
        throw err;
      };

      const result = await runQAPipeline({ fix: true, execFn: mockExec });

      assert.strictEqual(result.success, false);
      assert.ok(result.stdout.includes("fix stdout buffer"));
      assert.ok(result.stderr.includes("fix stderr buffer"));
      assert.ok(result.stderr.includes("Validation failed"));
    },
  );

  await t.test(
    "safely handles nullish or primitive errors without throwing TypeError",
    async () => {
      const mockExec = async (cmd) => {
        if (cmd.includes("--fix")) {
          throw null;
        }
        throw undefined;
      };

      const result = await runQAPipeline({ fix: true, execFn: mockExec });

      assert.strictEqual(result.success, false);
      assert.strictEqual(typeof result.stdout, "string");
      assert.strictEqual(typeof result.stderr, "string");
    },
  );
});

test("parseOrchestratorArgs CLI argument parsing", async (t) => {
  await t.test(
    "enables autoCommit and disables noCommit when --non-interactive and --auto-commit are combined",
    () => {
      const opts = parseOrchestratorArgs([
        "-u",
        "1",
        "--non-interactive",
        "--auto-commit",
      ]);
      assert.strictEqual(opts.useCase, "1");
      assert.strictEqual(opts.nonInteractive, true);
      assert.strictEqual(opts.autoCommit, true);
      assert.strictEqual(opts.noCommit, false);
      assert.strictEqual(opts.approvePlan, true);
    },
  );

  await t.test(
    "defaults noCommit to true when --non-interactive is used without --auto-commit",
    () => {
      const opts = parseOrchestratorArgs(["-u", "1", "--non-interactive"]);
      assert.strictEqual(opts.nonInteractive, true);
      assert.strictEqual(opts.noCommit, true);
      assert.strictEqual(opts.autoCommit, false);
    },
  );

  await t.test(
    "rejects conflicting --no-commit and --auto-commit flags with error",
    () => {
      const opts = parseOrchestratorArgs([
        "-u",
        "1",
        "--no-commit",
        "--auto-commit",
      ]);
      assert.ok(
        opts.error &&
          opts.error.includes(
            "Cannot specify both --no-commit and --auto-commit simultaneously",
          ),
      );
    },
  );

  await t.test(
    "rejects conflicting --skip-commit and --auto-commit flags with error",
    () => {
      const opts = parseOrchestratorArgs([
        "-u",
        "1",
        "--skip-commit",
        "--auto-commit",
      ]);
      assert.ok(
        opts.error &&
          opts.error.includes(
            "Cannot specify both --no-commit and --auto-commit simultaneously",
          ),
      );
    },
  );

  await t.test(
    "keeps nonInteractive false when --yes or --no-commit is passed without --non-interactive",
    () => {
      const optsYes = parseOrchestratorArgs(["-u", "1", "--yes"]);
      assert.strictEqual(optsYes.nonInteractive, false);
      assert.strictEqual(optsYes.approvePlan, true);

      const optsNoCommit = parseOrchestratorArgs(["-u", "1", "--no-commit"]);
      assert.strictEqual(optsNoCommit.nonInteractive, false);
      assert.strictEqual(optsNoCommit.noCommit, true);
    },
  );
});

test("isFileInReviewScope review scope filtering", async (t) => {
  await t.test("returns true when scope is null or undefined", () => {
    assert.strictEqual(isFileInReviewScope("any/file.js", null), true);
    assert.strictEqual(isFileInReviewScope("any/file.js", undefined), true);
  });

  await t.test("matches exact file paths in scope", () => {
    const scope = new Set(["src/index.js", "README.md"]);
    assert.strictEqual(isFileInReviewScope("src/index.js", scope), true);
    assert.strictEqual(isFileInReviewScope("README.md", scope), true);
    assert.strictEqual(isFileInReviewScope("src/other.js", scope), false);
  });

  await t.test(
    "matches descendant files under directory tokens with trailing slash",
    () => {
      const scope = new Set(["new-skill/"]);
      assert.strictEqual(
        isFileInReviewScope("new-skill/SKILL.md", scope),
        true,
      );
      assert.strictEqual(
        isFileInReviewScope("new-skill/scripts/run.js", scope),
        true,
      );
      assert.strictEqual(
        isFileInReviewScope("other-skill/SKILL.md", scope),
        false,
      );
    },
  );

  await t.test(
    "matches descendant files under directory tokens without trailing slash",
    () => {
      const scope = new Set(["new-skill"]);
      assert.strictEqual(
        isFileInReviewScope("new-skill/SKILL.md", scope),
        true,
      );
      assert.strictEqual(
        isFileInReviewScope("new-skill/scripts/run.js", scope),
        true,
      );
    },
  );

  await t.test(
    "prevents false positive substring matches on similarly named paths",
    () => {
      const scope = new Set(["new-skill", "test/dir/"]);
      assert.strictEqual(
        isFileInReviewScope("new-skill-extra/file.js", scope),
        false,
      );
      assert.strictEqual(
        isFileInReviewScope("test/dir-other/file.js", scope),
        false,
      );
    },
  );

  await t.test(
    "detects descendant files under out-of-scope untracked directory tokens",
    () => {
      const initialUnstagedPaths = new Set(["unrelated-dir/"]);
      assert.strictEqual(
        isFileInReviewScope("unrelated-dir/subfile.js", initialUnstagedPaths),
        true,
      );
      assert.strictEqual(
        isFileInReviewScope(
          "unrelated-dir/nested/deep.txt",
          initialUnstagedPaths,
        ),
        true,
      );
      assert.strictEqual(
        isFileInReviewScope("related-dir/file.js", initialUnstagedPaths),
        false,
      );
    },
  );
});

test("runQAPipeline runs every command from the repository root", async (t) => {
  await t.test(
    "defaults cwd to the git repository root, not the caller cwd",
    async () => {
      const { getRepoRoot } = await import("./utils.js");
      const expectedRoot = await getRepoRoot();
      const seen = [];
      const mockExec = async (cmd, opts) => {
        seen.push(opts?.cwd);
        return { stdout: "", stderr: "" };
      };
      await runQAPipeline({ fix: true, execFn: mockExec });
      assert.strictEqual(seen.length, 3);
      assert.ok(seen.every((cwd) => cwd === expectedRoot));
    },
  );

  await t.test(
    "honors an explicit cwd override for fixer and validators",
    async () => {
      const seen = [];
      const mockExec = async (cmd, opts) => {
        seen.push(opts?.cwd);
        return { stdout: "", stderr: "" };
      };
      await runQAPipeline({ fix: true, execFn: mockExec, cwd: "/some/repo" });
      assert.deepStrictEqual(seen, ["/some/repo", "/some/repo", "/some/repo"]);
    },
  );
});

test("qa-runner default commands use the active Node runtime", async (t) => {
  await t.test(
    "defaults invoke process.execPath, shell-quoted, rather than a bare node",
    () => {
      const prefix = `${shellQuote(process.execPath)} `;
      for (const cmd of [...DEFAULT_QA_COMMANDS, DEFAULT_FIXER_COMMAND]) {
        assert.ok(
          cmd.startsWith(prefix),
          `expected ${cmd} to start with ${prefix}`,
        );
        assert.ok(!cmd.startsWith("node "));
      }
      assert.ok(DEFAULT_FIXER_COMMAND.endsWith("lint.js all --fix"));
    },
  );

  await t.test("shellQuote produces a single POSIX shell word", () => {
    assert.strictEqual(shellQuote("/usr/bin/node"), "'/usr/bin/node'");
    assert.strictEqual(
      shellQuote("/opt/my node/bin/node"),
      "'/opt/my node/bin/node'",
    );
    assert.strictEqual(shellQuote("/it's/node"), "'/it'\\''s/node'");
  });
});

/**
 * Creates a throwaway git repository with one committed tracked file and local identity
 * settings so commits work without global git configuration or signing.
 * @returns {Promise<{dir: string, run: (cmd: string, args: Array<string>) => string}>}
 */
async function makeTempRepo(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const run = (cmd, args) =>
    execFileSync(cmd, args, { cwd: dir, encoding: "utf8" });
  run("git", ["init", "-q", "-b", "feature/test"]);
  run("git", ["config", "user.email", "t@t"]);
  run("git", ["config", "user.name", "t"]);
  run("git", ["config", "commit.gpgsign", "false"]);
  await fs.writeFile(path.join(dir, "tracked.txt"), "v1\n");
  run("git", ["add", "tracked.txt"]);
  run("git", ["commit", "-q", "-m", "init"]);
  return { dir, run };
}

const lines = (out) => out.split("\n").filter(Boolean).sort();

test("orchestrator stages and commits reviewed paths literally", async (t) => {
  await t.test(
    "stage-files.js CLI stages flag-like paths after -- literally",
    async () => {
      const { dir, run } = await makeTempRepo("stage-cli-");
      try {
        // A tracked modification that `--all` (-A) would stage if `-A` were parsed as an option.
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        await fs.writeFile(path.join(dir, "-A"), "flag-like\n");
        await fs.writeFile(path.join(dir, "--force"), "flag-like\n");

        const script = fileURLToPath(
          new URL("../../skills/git/scripts/stage-files.js", import.meta.url),
        );
        run(process.execPath, [script, "--", "-A", "--force"]);

        assert.deepStrictEqual(
          lines(run("git", ["diff", "--cached", "--name-only"])),
          ["--force", "-A"],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stageReviewedFiles stages flag-like paths without touching other changes",
    async () => {
      const { dir, run } = await makeTempRepo("stage-reviewed-");
      try {
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        await fs.writeFile(path.join(dir, "-A"), "flag-like\n");
        const staged = await stageReviewedFiles(dir, ["-A"]);
        assert.deepStrictEqual(staged, ["-A"]);
        assert.deepStrictEqual(
          lines(run("git", ["diff", "--cached", "--name-only"])),
          ["-A"],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stageAndCommit commits exactly the reviewed paths, including flag-like names",
    async () => {
      const { dir, run } = await makeTempRepo("stage-commit-");
      try {
        // Unreviewed changes: a tracked modification and a separately staged file. Neither may
        // be committed, and `--amend` must not rewrite the initial commit.
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        await fs.writeFile(path.join(dir, "pre-staged.txt"), "staged\n");
        run("git", ["add", "pre-staged.txt"]);
        await fs.writeFile(path.join(dir, "-A"), "flag-like\n");
        await fs.writeFile(path.join(dir, "--amend"), "flag-like\n");

        // The temp repo has no signing key; commits are signed by default, so opt out explicitly.
        await stageAndCommit(
          "docs: add flag-like files",
          dir,
          ["-A", "--amend"],
          { gpgSign: false },
        );

        assert.strictEqual(
          run("git", ["rev-list", "--count", "HEAD"]).trim(),
          "2",
        );
        assert.deepStrictEqual(
          lines(run("git", ["show", "--name-only", "--format=", "HEAD"])),
          ["--amend", "-A"],
        );
        assert.deepStrictEqual(
          lines(run("git", ["diff", "--cached", "--name-only"])),
          ["pre-staged.txt"],
        );
        assert.deepStrictEqual(lines(run("git", ["diff", "--name-only"])), [
          "tracked.txt",
        ]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stageAndCommit refuses an empty reviewed path list",
    async () => {
      await assert.rejects(
        stageAndCommit("docs: x", "/nonexistent", []),
        /No reviewed files available to stage/,
      );
    },
  );
});
