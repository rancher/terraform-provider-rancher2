import assert from "node:assert";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

import {
  autoCommitBlockReason,
  buildCommitMessagePrompt,
  buildSummaryPrompt,
  commitVerifiedPaths,
  formatDeclinedSuggestions,
  getGitDiff,
  getUntrackedSections,
  isFileInReviewScope,
  MAX_COMMIT_PROMPT_DIFF_BYTES,
  parseOrchestratorArgs,
  planApprovalPromptError,
  restageAndHashReviewedDiff,
  restagedMismatchMessage,
  snapshotCommitTree,
  stageAndCommit,
  stageReviewedFiles,
  truncateDiffForPrompt,
  untrackedFingerprint,
  verifiedCommitFailureMessage,
} from "../orchestrator.js";
import { stripDiffMetadata } from "./git-release.js";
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
          new URL(
            "../../../skills/git/scripts/stage-files.js",
            import.meta.url,
          ),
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
    "restageAndHashReviewedDiff sees an edit made after the reviewed diff was staged",
    async () => {
      const { dir, run } = await makeTempRepo("restage-hash-");
      try {
        const getDiff = async (root, scope) =>
          execFileSync("git", ["diff", "--cached", "--", ...scope], {
            cwd: root,
            encoding: "utf8",
          });
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        run("git", ["add", "tracked.txt"]);
        const reviewed = await restageAndHashReviewedDiff(
          dir,
          ["tracked.txt"],
          ["tracked.txt"],
          { getDiff },
        );
        assert.strictEqual(
          await restageAndHashReviewedDiff(
            dir,
            ["tracked.txt"],
            ["tracked.txt"],
            { getDiff },
          ),
          reviewed,
        );
        // An unstaged edit, which a scoped commit of tracked.txt would record, changes the hash
        await fs.writeFile(path.join(dir, "tracked.txt"), "v3\n");
        assert.notStrictEqual(
          await restageAndHashReviewedDiff(
            dir,
            ["tracked.txt"],
            ["tracked.txt"],
            { getDiff },
          ),
          reviewed,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "restagedMismatchMessage says the reviewed paths were staged again and lists them",
    () => {
      const msg = restagedMismatchMessage(["src/a.js", "-A"]);
      assert.match(msg, /Active diff hash changed before auto-commit/);
      assert.match(msg, /staged again/);
      assert.match(msg, /^ {2}- src\/a\.js$/m);
      assert.match(msg, /^ {2}- -A$/m);
      assert.match(msg, /git diff --cached/);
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

test("commitVerifiedPaths commits only the verified content", async (t) => {
  // The temp repos have no signing key, so commit unsigned
  const unsignedCommit = (message, root, paths) =>
    stageAndCommit(message, root, paths, { gpgSign: false });
  const head = (run) => run("git", ["rev-parse", "HEAD"]).trim();

  await t.test(
    "snapshotCommitTree matches the scoped commit tree and leaves the index alone",
    async () => {
      const { dir, run } = await makeTempRepo("snapshot-tree-");
      try {
        await fs.writeFile(path.join(dir, "gone.txt"), "old\n");
        await fs.writeFile(path.join(dir, "unreviewed.txt"), "u1\n");
        run("git", ["add", "gone.txt", "unreviewed.txt"]);
        run("git", ["commit", "-q", "-m", "more"]);
        // Reviewed: a modification, a deletion and a new file. Unreviewed: a tracked edit and a
        // separately staged file, neither of which the scoped commit records.
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        await fs.rm(path.join(dir, "gone.txt"));
        await fs.writeFile(path.join(dir, "new.txt"), "new\n");
        await fs.writeFile(path.join(dir, "unreviewed.txt"), "u2\n");
        await fs.writeFile(path.join(dir, "pre-staged.txt"), "staged\n");
        run("git", ["add", "pre-staged.txt"]);
        const reviewed = ["tracked.txt", "gone.txt", "new.txt"];

        const indexBefore = run("git", ["ls-files", "-s"]);
        const tree = await snapshotCommitTree(dir, reviewed);
        assert.strictEqual(run("git", ["ls-files", "-s"]), indexBefore);

        await unsignedCommit("docs: scoped", dir, reviewed);
        assert.strictEqual(
          run("git", ["rev-parse", "HEAD^{tree}"]).trim(),
          tree,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "commits when the hash matches and nothing changes",
    async () => {
      const { dir, run } = await makeTempRepo("verified-ok-");
      try {
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        const outcome = await commitVerifiedPaths(
          "docs: ok",
          dir,
          ["tracked.txt"],
          async () => true,
          {
            commit: unsignedCommit,
          },
        );
        assert.strictEqual(outcome.committed, true);
        assert.strictEqual(
          run("git", ["rev-list", "--count", "HEAD"]).trim(),
          "2",
        );
        assert.strictEqual(run("git", ["show", "HEAD:tracked.txt"]), "v2\n");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test("does not commit when the hash no longer matches", async () => {
    const { dir, run } = await makeTempRepo("verified-hash-");
    try {
      await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
      const before = head(run);
      let commits = 0;
      const outcome = await commitVerifiedPaths(
        "docs: x",
        dir,
        ["tracked.txt"],
        async () => false,
        {
          commit: async (...args) => {
            commits++;
            return unsignedCommit(...args);
          },
        },
      );
      assert.deepStrictEqual(outcome, { committed: false, reason: "hash" });
      assert.strictEqual(commits, 0);
      assert.strictEqual(head(run), before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "does not commit when the files change while the hash is checked",
    async () => {
      const { dir, run } = await makeTempRepo("verified-changed-");
      try {
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        const before = head(run);
        let commits = 0;
        // The hash check passes, but the file is edited right after it read the diff
        const verify = async () => {
          await fs.writeFile(path.join(dir, "tracked.txt"), "v3\n");
          return true;
        };
        const outcome = await commitVerifiedPaths(
          "docs: x",
          dir,
          ["tracked.txt"],
          verify,
          {
            commit: async (...args) => {
              commits++;
              return unsignedCommit(...args);
            },
          },
        );
        assert.deepStrictEqual(outcome, {
          committed: false,
          reason: "changed",
        });
        assert.strictEqual(commits, 0);
        assert.strictEqual(head(run), before);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "rolls back a commit that records an edit made after the check",
    async () => {
      const { dir, run } = await makeTempRepo("verified-rollback-");
      try {
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
        const before = head(run);
        // An edit while the commit validation runs: the scoped commit records it
        const commit = async (...args) => {
          await fs.writeFile(path.join(dir, "tracked.txt"), "v3\n");
          return unsignedCommit(...args);
        };
        const outcome = await commitVerifiedPaths(
          "docs: x",
          dir,
          ["tracked.txt"],
          async () => true,
          { commit },
        );
        assert.deepStrictEqual(outcome, {
          committed: false,
          reason: "committed-differs",
        });
        assert.strictEqual(head(run), before);
        assert.strictEqual(
          run("git", ["rev-parse", "HEAD^{tree}"]).trim(),
          run("git", ["rev-parse", `${before}^{tree}`]).trim(),
        );
        // The edit itself is left in place for the user to inspect
        assert.strictEqual(
          await fs.readFile(path.join(dir, "tracked.txt"), "utf8"),
          "v3\n",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "rolls back the first commit of an unborn branch by deleting the branch ref",
    async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "verified-unborn-"));
      const run = (cmd, args) =>
        execFileSync(cmd, args, { cwd: dir, encoding: "utf8" });
      try {
        run("git", ["init", "-q", "-b", "feature/test"]);
        run("git", ["config", "user.email", "t@t"]);
        run("git", ["config", "user.name", "t"]);
        run("git", ["config", "commit.gpgsign", "false"]);
        await fs.writeFile(path.join(dir, "a.txt"), "v1\n");
        const commit = async (message, root, paths) => {
          await fs.writeFile(path.join(dir, "a.txt"), "v2\n");
          run("git", ["add", "--", ...paths]);
          run("git", ["commit", "-q", "-m", message, "--", ...paths]);
        };
        const outcome = await commitVerifiedPaths(
          "docs: x",
          dir,
          ["a.txt"],
          async () => true,
          { commit },
        );
        assert.deepStrictEqual(outcome, {
          committed: false,
          reason: "committed-differs",
        });
        assert.throws(() =>
          run("git", ["rev-parse", "--verify", "-q", "HEAD"]),
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test("throws when the commit step creates no commit", async () => {
    const { dir, run } = await makeTempRepo("verified-nocommit-");
    try {
      await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");
      const before = head(run);
      await assert.rejects(
        commitVerifiedPaths("docs: x", dir, ["tracked.txt"], async () => true, {
          commit: async () => ({}),
        }),
        /without creating a commit/,
      );
      assert.strictEqual(head(run), before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("verifiedCommitFailureMessage explains each reason", () => {
    assert.strictEqual(
      verifiedCommitFailureMessage("hash", "HASH MESSAGE"),
      "HASH MESSAGE",
    );
    assert.match(
      verifiedCommitFailureMessage("changed", "x"),
      /changed while the diff was verified\. Nothing was committed/,
    );
    const differs = verifiedCommitFailureMessage("committed-differs", "x");
    assert.match(differs, /rolled back/);
    assert.match(differs, /git diff --cached/);
  });
});

test("autoCommitBlockReason stops auto-commit only for declined critical suggestions", () => {
  assert.strictEqual(autoCommitBlockReason(), "");
  assert.strictEqual(autoCommitBlockReason({}), "");
  assert.strictEqual(
    autoCommitBlockReason({ declined: [{ id: 1, severity: "medium" }] }),
    "",
  );
  const reason = autoCommitBlockReason({
    declined: [
      { id: 2, severity: "critical" },
      { id: 3, severity: "medium", text: "Rename a variable" },
      { id: 1, severity: "critical", text: "Escape the query" },
      { id: 1, severity: "critical", text: "Check the error" },
    ],
  });
  assert.match(
    reason,
    /Auto-commit skipped: the implementer declined 3 critical suggestion\(s\):/,
  );
  assert.match(reason, /The changes are left uncommitted/);
  // IDs restart in each review pass, so each decline is named by its text
  assert.match(reason, /^ {2}- suggestion #2$/m);
  assert.match(reason, /^ {2}- Escape the query$/m);
  assert.match(reason, /^ {2}- Check the error$/m);
  assert.doesNotMatch(reason, /Rename a variable/);
});

test("planApprovalPromptError stops an unattended run only when the plan needs the prompt", () => {
  assert.strictEqual(
    planApprovalPromptError({ autoApproved: true, stdinIsTTY: false }),
    "",
  );
  assert.strictEqual(
    planApprovalPromptError({ autoApproved: false, stdinIsTTY: true }),
    "",
  );
  assert.strictEqual(
    planApprovalPromptError({ autoApproved: true, stdinIsTTY: true }),
    "",
  );
  assert.match(
    planApprovalPromptError({ autoApproved: false, stdinIsTTY: false }),
    /needs an interactive terminal.*--approve-plan.*--non-interactive/,
  );
});

test("formatDeclinedSuggestions lists declines and flags critical ones", () => {
  assert.strictEqual(formatDeclinedSuggestions([]), "");
  assert.strictEqual(formatDeclinedSuggestions(undefined), "");
  const out = formatDeclinedSuggestions([
    {
      id: 1,
      severity: "medium",
      text: "Add a nil check",
      reason: "The caller rejects nil.",
    },
    {
      id: 2,
      severity: "critical",
      text: "Escape the query",
      reason: "Input is a constant.",
    },
  ]);
  assert.match(out, /declined 2 suggestion\(s\)/);
  assert.match(
    out,
    /- \[medium\] Add a nil check\n {4}Declined because: The caller rejects nil\./,
  );
  assert.match(
    out,
    /- \[critical\] Escape the query\n {4}Declined because: Input is a constant\./,
  );
  assert.match(out, /1 declined suggestion\(s\) were rated critical/);
  assert.doesNotMatch(
    formatDeclinedSuggestions([{ id: 3, severity: "minor", reason: "x" }]),
    /rated critical/,
  );
});

test("orchestrator review diff covers untracked files", async (t) => {
  const hash = (text) =>
    crypto.createHash("sha256").update(stripDiffMetadata(text)).digest("hex");

  await t.test(
    "getUntrackedSections shows text, hashes binary and .aiexclude files, skips ignored",
    async () => {
      const { dir } = await makeTempRepo("untracked-sections-");
      try {
        await fs.writeFile(path.join(dir, ".gitignore"), "ignored.txt\n");
        await fs.writeFile(path.join(dir, ".aiexclude"), "secret.txt\n");
        await fs.writeFile(path.join(dir, "ignored.txt"), "never shown\n");
        await fs.writeFile(path.join(dir, "new.txt"), "hello\n");
        await fs.writeFile(path.join(dir, "secret.txt"), "TOP-SECRET\n");
        await fs.writeFile(
          path.join(dir, "blob.bin"),
          Buffer.from([0, 1, 2, 3]),
        );

        const out = await getUntrackedSections(dir);
        assert.match(
          out,
          /=== New untracked file: new\.txt \(fingerprint [0-9a-f]{64}\) ===\nhello/,
        );
        assert.match(
          out,
          /=== New untracked file: blob\.bin \(binary, 4 bytes; fingerprint [0-9a-f]{64}\) ===/,
        );
        assert.match(
          out,
          /=== New untracked file: secret\.txt \(content withheld by \.aiexclude; fingerprint [0-9a-f]{64}\) ===/,
        );
        assert.doesNotMatch(out, /TOP-SECRET/);
        assert.doesNotMatch(
          out,
          /New untracked file: ignored\.txt|never shown/,
        );
        // The withheld file's fingerprint is keyed, so it is not the plain SHA-256 of its content
        // (which would confirm a guessed secret), but it is stable within the process.
        const shown = out.match(
          /secret\.txt \(content withheld by \.aiexclude; fingerprint ([0-9a-f]{64})\)/,
        )[1];
        assert.notStrictEqual(
          shown,
          crypto.createHash("sha256").update("TOP-SECRET\n").digest("hex"),
        );
        assert.strictEqual(shown, untrackedFingerprint("TOP-SECRET\n"));
        assert.strictEqual(await getUntrackedSections(dir), out);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  // root ignores file modes, so chmod 0o000 cannot make a file unreadable there
  const runsAsRoot = process.getuid?.() === 0;
  await t.test(
    "getUntrackedSections reports an unreadable file instead of failing",
    { skip: runsAsRoot && "file modes do not apply to root" },
    async () => {
      const { dir } = await makeTempRepo("untracked-unreadable-");
      const locked = path.join(dir, "locked.txt");
      try {
        await fs.writeFile(locked, "cannot read me\n");
        await fs.writeFile(path.join(dir, "ok.txt"), "fine\n");
        await fs.chmod(locked, 0o000);
        const out = await getUntrackedSections(dir);
        assert.match(
          out,
          /=== New untracked file: locked\.txt \(could not read: EACCES; 15 bytes, mtime [\d.]+\) ===/,
        );
        assert.match(
          out,
          /=== New untracked file: ok\.txt \(fingerprint [0-9a-f]{64}\) ===\nfine/,
        );
      } finally {
        await fs.chmod(locked, 0o644).catch(() => {});
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getUntrackedSections names the commit of a nested repository",
    async () => {
      const { dir } = await makeTempRepo("untracked-nested-");
      const nested = path.join(dir, "vendored");
      const inNested = (...args) =>
        execFileSync("git", args, { cwd: nested, encoding: "utf8" });
      try {
        await fs.mkdir(nested);
        inNested("init", "-q");
        let out = await getUntrackedSections(dir);
        assert.match(
          out,
          /=== New untracked entry: vendored\/ \(nested repository without a commit\) ===/,
        );

        const commit = (msg) =>
          inNested(
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "commit",
            "-q",
            "--allow-empty",
            "--no-gpg-sign",
            "-m",
            msg,
          );
        commit("one");
        const first = inNested("rev-parse", "HEAD").trim();
        out = await getUntrackedSections(dir);
        assert.ok(
          out.includes(
            `=== New untracked entry: vendored/ (nested repository at ${first}) ===`,
          ),
          out,
        );

        // git add would record the new commit, so the reviewed text (and its hash) must change
        commit("two");
        assert.notStrictEqual(hash(await getUntrackedSections(dir)), hash(out));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getUntrackedSections returns an empty string for a clean tree",
    async () => {
      const { dir } = await makeTempRepo("untracked-clean-");
      try {
        assert.strictEqual(await getUntrackedSections(dir), "");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getUntrackedSections caps each preview and the total preview size",
    async () => {
      const { dir } = await makeTempRepo("untracked-caps-");
      try {
        await fs.writeFile(path.join(dir, "a.txt"), "aaaa\n");
        await fs.writeFile(path.join(dir, "b.txt"), "bbbb\n");
        await fs.writeFile(path.join(dir, "big.txt"), "x".repeat(64));
        const limits = { maxFileBytes: 32, maxTotalBytes: 8 };

        const out = await getUntrackedSections(dir, limits);
        assert.match(
          out,
          /=== New untracked file: a\.txt \(fingerprint [0-9a-f]{64}\) ===\naaaa/,
        );
        assert.match(
          out,
          /=== New untracked file: b\.txt \(preview budget used, 5 bytes; fingerprint [0-9a-f]{64}\) ===/,
        );
        assert.doesNotMatch(out, /bbbb/);
        assert.match(
          out,
          /=== New untracked file: big\.txt \(large, 64 bytes; fingerprint [0-9a-f]{64}\) ===/,
        );
        assert.doesNotMatch(out, /xxxx/);

        // The streamed hash of a large file still changes with its content.
        await fs.writeFile(path.join(dir, "big.txt"), "y".repeat(64));
        assert.notStrictEqual(await getUntrackedSections(dir, limits), out);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getGitDiff hash changes when an untracked file is added or edited",
    async () => {
      const { dir } = await makeTempRepo("untracked-hash-");
      try {
        // getGitDiff runs the git skill's diff script from <root>/.gemini; link the real one in
        // and hide the link from git so it is not itself an untracked file.
        const realGemini = fileURLToPath(new URL("../../..", import.meta.url));
        await fs.symlink(realGemini, path.join(dir, ".gemini"));
        await fs.appendFile(
          path.join(dir, ".git", "info", "exclude"),
          ".gemini\n",
        );
        await fs.writeFile(path.join(dir, "tracked.txt"), "v2\n");

        const base = await getGitDiff(dir);
        assert.match(base, /tracked\.txt/);
        assert.doesNotMatch(base, /New untracked file/);

        await fs.writeFile(path.join(dir, "added.txt"), "first\n");
        const withNew = await getGitDiff(dir);
        assert.match(
          withNew,
          /=== New untracked file: added\.txt \(fingerprint [0-9a-f]{64}\) ===\nfirst/,
        );
        assert.notStrictEqual(hash(withNew), hash(base));

        await fs.writeFile(path.join(dir, "added.txt"), "second\n");
        const edited = await getGitDiff(dir);
        assert.notStrictEqual(hash(edited), hash(withNew));

        // Edits the shown text and stripDiffMetadata hide still change the hash: trailing
        // whitespace, line endings, and a line that looks like diff metadata.
        let previous = hash(edited);
        for (const content of [
          "second\n\n\n",
          "second\r\n",
          "second\nindex 1234567..89abcde 100644\n",
          "second\nindex 7654321..89abcde 100644\n",
        ]) {
          await fs.writeFile(path.join(dir, "added.txt"), content);
          const next = hash(await getGitDiff(dir));
          assert.notStrictEqual(
            next,
            previous,
            `hash unchanged for ${JSON.stringify(content)}`,
          );
          previous = next;
        }

        // A symlink's header carries the digest of its target as well
        await fs.symlink("target-a", path.join(dir, "link"));
        const linkA = await getGitDiff(dir);
        assert.match(
          linkA,
          /=== New untracked file: link \(fingerprint [0-9a-f]{64}\) ===\nsymlink -> target-a/,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});

test("buildSummaryPrompt truncates a large diff like the commit-message prompt", () => {
  const small = "diff --git a/x b/x\n+one\n";
  assert.ok(buildSummaryPrompt(small).endsWith(`\n\n${small}`));
  assert.match(buildSummaryPrompt(small), /final summary of all changes made/);
  const large = "diff --git a/x b/x\n" + "+line of text\n".repeat(100);
  const prompt = buildSummaryPrompt(large, 200);
  assert.match(
    prompt,
    /\[Diff truncated: showing the first \d+ of \d+ bytes\.\]/,
  );
  assert.ok(!prompt.includes(large));
  assert.ok(
    Buffer.byteLength(prompt, "utf8") < Buffer.byteLength(large, "utf8"),
  );
});

test("truncateDiffForPrompt keeps a diff of exactly the budget whole", () => {
  const diff = "diff --git a/x b/x\n+abc\n";
  const size = Buffer.byteLength(diff, "utf8");
  assert.strictEqual(truncateDiffForPrompt(diff, size), diff);
  assert.match(truncateDiffForPrompt(diff, size - 1), /\[Diff truncated/);
});

test("buildCommitMessagePrompt keeps small diffs whole and truncates large ones at a line boundary", () => {
  const small = "diff --git a/a b/a\n+one\n";
  const smallPrompt = buildCommitMessagePrompt(small);
  assert.ok(smallPrompt.endsWith(`based strictly on this diff:\n\n${small}`));
  assert.doesNotMatch(smallPrompt, /Diff truncated/);

  const line = "+ünïcödé line of an untracked preview\n";
  const large = line.repeat(
    Math.ceil((MAX_COMMIT_PROMPT_DIFF_BYTES * 3) / Buffer.byteLength(line)),
  );
  const prompt = buildCommitMessagePrompt(large);
  const [, body] = prompt.split("based strictly on this diff:\n\n");
  const kept = body.slice(0, body.indexOf("\n[Diff truncated"));
  assert.ok(
    Buffer.byteLength(kept) <= MAX_COMMIT_PROMPT_DIFF_BYTES,
    "diff kept within the budget",
  );
  assert.ok(kept.length > 0 && kept.endsWith("\n"), "cut at a line boundary");
  assert.ok(large.startsWith(kept));
  assert.doesNotMatch(kept, /\uFFFD/);
  assert.match(
    body,
    new RegExp(
      `\\[Diff truncated: showing the first ${Buffer.byteLength(kept)} of ${Buffer.byteLength(large)} bytes\\.\\]`,
    ),
  );

  // A single oversized line is cut by bytes without leaving a broken character behind
  const oneLine = "é".repeat(100);
  const cut = buildCommitMessagePrompt(oneLine, 51).split("diff:\n\n")[1];
  assert.ok(
    cut.startsWith(
      "é".repeat(25) + "\n[Diff truncated: showing the first 50 of 200 bytes.]",
    ),
  );
});
