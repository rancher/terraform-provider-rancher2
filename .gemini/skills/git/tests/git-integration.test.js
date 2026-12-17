import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { simpleGit } from "simple-git";
import { amendCommit } from "../scripts/amend.js";
import {
  createCommit,
  LINT_COMMIT_MISSING_PATTERN,
  runLintCommit,
  validateCommit,
} from "../scripts/commit.js";
import {
  fileAffectsProduct,
  resolveProductRoots,
} from "../scripts/product-roots.js";
import { pushBranch } from "../scripts/push.js";
import { stageFiles } from "../scripts/stage-files.js";

// Real-filesystem tests for behavior that mocks previously hid. Every repository lives under
// os.tmpdir() and gets a local identity with signing disabled, so the user's config is irrelevant.

const runGit = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

async function makeTmp(prefix) {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

function configureRepo(dir) {
  runGit(dir, "config", "user.name", "Test");
  runGit(dir, "config", "user.email", "test@example.com");
  runGit(dir, "config", "commit.gpgsign", "false");
  runGit(dir, "config", "tag.gpgsign", "false");
}

async function makeRepo(prefix = "git-skill-") {
  const dir = await makeTmp(prefix);
  runGit(dir, "init", "-q", "-b", "feature");
  configureRepo(dir);
  return dir;
}

async function commitFile(dir, file, content, message) {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), content);
  runGit(dir, "add", "--", file);
  runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", message);
}

/** Built-in checks without make or cspell, so results do not depend on the host. */
const builtinChecks = { lintCommitFn: null, checkSpellingFn: null };

test("git skill - runLintCommit contract", async (t) => {
  await t.test(
    "passes COMMIT_MSG, a NUL-separated COMMIT_FILES_FILE, and the product flag",
    async () => {
      let seen = null;
      let contents = null;
      const execFileFn = async (cmd, args, opts) => {
        const fileArg = args.find((a) => a.startsWith("COMMIT_FILES_FILE="));
        contents = await fs.readFile(
          fileArg.slice("COMMIT_FILES_FILE=".length),
          "utf8",
        );
        seen = { cmd, args, opts, fileArg };
        return { stdout: "", stderr: "" };
      };
      const files = ["internal/a.go", "docs/a b.md"];
      const res = await runLintCommit({
        message: "dev: x",
        files,
        affectsProduct: true,
        repoRoot: "/r",
        execFileFn,
      });
      assert.deepStrictEqual(res, { status: "valid" });
      assert.strictEqual(seen.cmd, "make");
      assert.deepStrictEqual(seen.args, [
        "lint-commit",
        seen.fileArg,
        "AFFECTS_PRODUCT=1",
      ]);
      assert.ok(
        path.isAbsolute(seen.fileArg.slice("COMMIT_FILES_FILE=".length)),
      );
      assert.strictEqual(seen.opts.cwd, "/r");
      assert.strictEqual(seen.opts.env.COMMIT_MSG, "dev: x");
      assert.strictEqual(contents, "internal/a.go\0docs/a b.md\0");
      await assert.rejects(
        fs.access(seen.fileArg.slice("COMMIT_FILES_FILE=".length)),
        "temp file is deleted",
      );

      await runLintCommit({
        message: "dev: x",
        affectsProduct: false,
        repoRoot: "/r",
        execFileFn,
      });
      assert.deepStrictEqual(seen.args.slice(2), ["NO_AFFECTS_PRODUCT=1"]);
      await runLintCommit({ message: "dev: x", repoRoot: "/r", execFileFn });
      assert.deepStrictEqual(seen.args.slice(2), []);
    },
  );

  await t.test(
    "treats a missing make or a missing target as missing, everything else as invalid",
    async () => {
      const fail = (props) => async () => {
        throw Object.assign(new Error("Command failed"), props);
      };
      const enoent = await runLintCommit({
        message: "dev: x",
        repoRoot: "/r",
        execFileFn: fail({ code: "ENOENT" }),
      });
      assert.strictEqual(enoent.status, "missing");
      for (const stderr of [
        "make: *** No rule to make target 'lint-commit'.  Stop.",
        "make: *** No rule to make target `lint-commit'.  Stop.",
      ]) {
        assert.match(stderr, LINT_COMMIT_MISSING_PATTERN);
        const res = await runLintCommit({
          message: "dev: x",
          repoRoot: "/r",
          execFileFn: fail({ code: 2, stderr }),
        });
        assert.strictEqual(res.status, "missing", stderr);
      }
      const invalid = await runLintCommit({
        message: "feat: x",
        repoRoot: "/r",
        execFileFn: fail({
          code: 2,
          stderr:
            "❌ feat is not allowed\nmake: *** [GNUmakefile:30: lint-commit] Error 1",
        }),
      });
      assert.deepStrictEqual(invalid, {
        status: "invalid",
        reason: "❌ feat is not allowed",
      });
      const stdoutOnly = await runLintCommit({
        message: "feat: x",
        repoRoot: "/r",
        execFileFn: fail({ code: 1, stdout: "bad subject" }),
      });
      assert.deepStrictEqual(stdoutOnly, {
        status: "invalid",
        reason: "bad subject",
      });
    },
  );

  await t.test("runs a real make lint-commit target", async () => {
    const dir = await makeTmp("lint-commit-");
    try {
      await fs.writeFile(
        path.join(dir, "Makefile"),
        [
          "lint-commit:",
          "\t@tr '\\000' '\\n' < \"$(COMMIT_FILES_FILE)\" > files.out",
          '\t@echo "$(AFFECTS_PRODUCT)/$(NO_AFFECTS_PRODUCT)" > flags.out',
          '\t@case "$$COMMIT_MSG" in bad*) echo "rejected: $$COMMIT_MSG" >&2; exit 1;; esac',
          "",
        ].join("\n"),
      );
      const ok = await runLintCommit({
        message: "dev: ok",
        files: ["a b.txt", "c"],
        affectsProduct: true,
        repoRoot: dir,
      });
      assert.deepStrictEqual(ok, { status: "valid" });
      assert.strictEqual(
        await fs.readFile(path.join(dir, "files.out"), "utf8"),
        "a b.txt\nc\n",
      );
      assert.strictEqual(
        await fs.readFile(path.join(dir, "flags.out"), "utf8"),
        "1/\n",
      );
      const bad = await runLintCommit({
        message: "bad: no",
        files: [],
        affectsProduct: false,
        repoRoot: dir,
      });
      assert.deepStrictEqual(bad, {
        status: "invalid",
        reason: "rejected: bad: no",
      });

      await fs.writeFile(path.join(dir, "Makefile"), "other:\n\t@true\n");
      const missing = await runLintCommit({
        message: "dev: ok",
        repoRoot: dir,
      });
      assert.strictEqual(missing.status, "missing");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "validateCommit warns before falling back and skips merge subjects",
    async () => {
      const warnings = [];
      const lintCommitFn = async () => ({
        status: "missing",
        reason: "the Makefile has no 'lint-commit' target",
      });
      const res = await validateCommit({
        message: "feat: x",
        affectsProduct: false,
        repoRoot: "/r",
        lintCommitFn,
        checkSpellingFn: null,
        warn: (m) => warnings.push(m),
      });
      assert.strictEqual(res.valid, false);
      assert.match(res.reason, /Non-product change/);
      assert.deepStrictEqual(warnings, [
        "⚠️ make lint-commit is unavailable (the Makefile has no 'lint-commit' target); using the built-in commit checks, which may not match CI.",
      ]);

      let called = false;
      const merge = await validateCommit({
        message: "Merge branch 'main' into feature",
        affectsProduct: false,
        repoRoot: "/r",
        lintCommitFn: async () => {
          called = true;
          return { status: "invalid", reason: "x" };
        },
      });
      assert.deepStrictEqual(merge, { valid: true });
      assert.strictEqual(called, false);
    },
  );
});

test("git skill - project.testFileSuffixes", async (t) => {
  await t.test(
    "defaults to _test.go, can be replaced, and an empty list disables the exclusion",
    async () => {
      const dir = await makeTmp("test-suffixes-");
      try {
        const settings = path.join(dir, ".gemini", "settings.json");
        await fs.mkdir(path.dirname(settings), { recursive: true });
        const check = (file) => {
          const { roots, testFileSuffixes } = resolveProductRoots(dir);
          return fileAffectsProduct(file, roots, { testFileSuffixes });
        };

        await fs.writeFile(
          settings,
          JSON.stringify({ project: { productPaths: ["internal/"] } }),
        );
        assert.strictEqual(check("internal/a_test.go"), false);
        assert.strictEqual(check("internal/a.go"), true);

        await fs.writeFile(
          settings,
          JSON.stringify({
            project: {
              productPaths: ["internal/"],
              testFileSuffixes: [".spec.ts"],
            },
          }),
        );
        assert.strictEqual(check("internal/a_test.go"), true);
        assert.strictEqual(check("internal/a.spec.ts"), false);

        await fs.writeFile(
          settings,
          JSON.stringify({
            project: { productPaths: ["internal/"], testFileSuffixes: [] },
          }),
        );
        assert.strictEqual(check("internal/a_test.go"), true);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});

test("git skill - real repositories", async (t) => {
  await t.test(
    "a force push from a stale clone is rejected and keeps the remote commit",
    async () => {
      const tmp = await makeTmp("git-force-");
      const savedOwner = process.env.ALLOWED_FORK_OWNER;
      process.env.ALLOWED_FORK_OWNER = "owner";
      try {
        const bare = path.join(tmp, "owner", "repo.git");
        await fs.mkdir(bare, { recursive: true });
        runGit(bare, "init", "-q", "--bare", "-b", "feature");

        const a = path.join(tmp, "a");
        runGit(tmp, "clone", "-q", bare, a);
        configureRepo(a);
        runGit(a, "checkout", "-q", "-b", "feature");
        await commitFile(a, "f.txt", "one\n", "docs: one");
        runGit(a, "push", "-q", "-u", "origin", "feature");

        const b = path.join(tmp, "b");
        runGit(tmp, "clone", "-q", "-b", "feature", bare, b);
        configureRepo(b);

        // A pushes "two"; B never fetches it.
        await commitFile(a, "f.txt", "two\n", "docs: two");
        runGit(a, "push", "-q", "origin", "feature");

        // B rewrites its history and force-pushes from its stale view.
        runGit(
          b,
          "commit",
          "-q",
          "--amend",
          "--no-gpg-sign",
          "-m",
          "docs: rewritten",
        );
        await assert.rejects(
          pushBranch({ git: simpleGit(b), branch: "feature", force: true }),
          /stale info|rejected/,
        );
        assert.strictEqual(
          runGit(bare, "log", "-1", "--format=%s", "feature").trim(),
          "docs: two",
        );

        // An up-to-date clone may still force-push its own rewrite.
        runGit(
          a,
          "commit",
          "-q",
          "--amend",
          "--no-gpg-sign",
          "-m",
          "docs: two amended",
        );
        await pushBranch({ git: simpleGit(a), branch: "feature", force: true });
        assert.strictEqual(
          runGit(bare, "log", "-1", "--format=%s", "feature").trim(),
          "docs: two amended",
        );
      } finally {
        if (savedOwner === undefined) {
          delete process.env.ALLOWED_FORK_OWNER;
        } else {
          process.env.ALLOWED_FORK_OWNER = savedOwner;
        }
        await fs.rm(tmp, { recursive: true, force: true });
      }
    },
  );

  await t.test("amend without -m keeps the body and trailers", async () => {
    const dir = await makeRepo();
    try {
      await fs.writeFile(path.join(dir, "a.txt"), "a\n");
      runGit(dir, "add", "a.txt");
      const message =
        "docs: add a\n\nWhy this change exists.\n\nCo-authored-by: Other <other@example.com>";
      runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", message);
      await fs.writeFile(path.join(dir, "b.txt"), "b\n");
      runGit(dir, "add", "b.txt");

      await amendCommit({
        git: simpleGit(dir),
        gpgSign: false,
        ...builtinChecks,
      });
      const body = runGit(dir, "log", "-1", "--format=%B");
      assert.match(body, /^docs: add a\n\nWhy this change exists\.\n/);
      assert.match(body, /Co-authored-by: Other <other@example.com>/);
      assert.match(body, /Signed-off-by: Test <test@example.com>/);
      assert.strictEqual(
        runGit(dir, "rev-list", "--count", "HEAD").trim(),
        "1",
      );
      assert.deepStrictEqual(
        runGit(dir, "show", "--name-only", "--format=", "HEAD")
          .trim()
          .split("\n"),
        ["a.txt", "b.txt"],
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "stageFiles from a subdirectory never deletes files and rejects unknown paths",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "sub/foo.go", "package sub\n", "docs: init");
        await commitFile(dir, "sub/bar.go", "package sub\n", "docs: bar");
        const git = simpleGit(path.join(dir, "sub"));

        // A typo next to a tracked, clean file: error, and sub/foo.go stays on disk.
        await assert.rejects(
          stageFiles({ git, files: ["foo.go", "typo.go"] }),
          /not found on disk or in the index/,
        );
        await fs.access(path.join(dir, "sub", "foo.go"));
        assert.strictEqual(runGit(dir, "status", "--porcelain").trim(), "");

        // A file deleted on disk is staged as a deletion, resolved against the subdirectory.
        await fs.rm(path.join(dir, "sub", "bar.go"));
        await fs.appendFile(path.join(dir, "sub", "foo.go"), "// change\n");
        const staged = await stageFiles({
          git,
          files: ["foo.go", "bar.go", "foo.go"],
        });
        assert.deepStrictEqual(staged, ["foo.go", "bar.go"]);
        assert.deepStrictEqual(
          runGit(dir, "diff", "--cached", "--name-status")
            .trim()
            .split("\n")
            .sort(),
          ["D\tsub/bar.go", "M\tsub/foo.go"],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stageFiles treats paths literally, never as globs or pathspec magic",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "x1.go", "package main\n", "docs: x1");
        await commitFile(
          dir,
          "x*.go",
          "package main\n\nfunc star() {}\n",
          "docs: star",
        );
        const git = simpleGit(dir);

        // A glob that names no real file must not stage the files it would match.
        await fs.appendFile(path.join(dir, "x1.go"), "// change\n");
        await assert.rejects(
          stageFiles({ git, files: ["x?.go"] }),
          /not found on disk or in the index/,
        );
        assert.strictEqual(
          runGit(dir, "diff", "--cached", "--name-only").trim(),
          "",
        );

        // Deleting the file literally named 'x*.go' removes only that index entry.
        await fs.rm(path.join(dir, "x*.go"));
        await stageFiles({ git, files: ["x*.go"] });
        assert.deepStrictEqual(
          runGit(dir, "diff", "--cached", "--name-status").trim().split("\n"),
          ["D\tx*.go"],
        );
        assert.strictEqual(
          runGit(dir, "ls-files", "--", "x1.go").trim(),
          "x1.go",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stageFiles --all --include-untracked from a subdirectory covers the whole repository",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "top.go", "package main\n", "docs: top");
        await commitFile(dir, "gone.go", "package main\n", "docs: gone");
        await commitFile(dir, "sub/foo.go", "package sub\n", "docs: foo");
        await fs.appendFile(path.join(dir, "top.go"), "// change\n");
        await fs.rm(path.join(dir, "gone.go"));
        await fs.appendFile(path.join(dir, "sub", "foo.go"), "// change\n");
        await fs.writeFile(path.join(dir, "sub", "new.go"), "package sub\n");
        // Distinct content so git does not report gone.go -> other.go as a rename
        await fs.writeFile(
          path.join(dir, "other.go"),
          "package main\n\nfunc other() {}\n",
        );

        await stageFiles({
          git: simpleGit(path.join(dir, "sub")),
          all: true,
          includeUntracked: true,
        });
        assert.deepStrictEqual(
          runGit(dir, "diff", "--cached", "--name-status")
            .trim()
            .split("\n")
            .sort(),
          [
            "A\tother.go",
            "A\tsub/new.go",
            "D\tgone.go",
            "M\tsub/foo.go",
            "M\ttop.go",
          ],
        );
        assert.strictEqual(
          runGit(
            dir,
            "status",
            "--porcelain",
            "--untracked-files=all",
          ).includes("??"),
          false,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "createCommit with gpgSign false commits a signed-off, unsigned commit",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "a.txt", "a\n", "docs: init");
        await fs.writeFile(path.join(dir, "b.txt"), "b\n");
        runGit(dir, "add", "b.txt");
        // A repository that asks for signing must still honor the explicit opt-out.
        runGit(dir, "config", "commit.gpgsign", "true");
        runGit(dir, "config", "gpg.program", path.join(dir, "no-such-gpg"));
        await createCommit({
          git: simpleGit(dir),
          message: "docs: add b",
          gpgSign: false,
          ...builtinChecks,
        });
        assert.match(
          runGit(dir, "log", "-1", "--format=%B"),
          /Signed-off-by: Test <test@example.com>/,
        );
        assert.strictEqual(
          runGit(dir, "log", "-1", "--format=%G?").trim(),
          "N",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
