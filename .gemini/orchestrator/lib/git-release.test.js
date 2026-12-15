import assert from "node:assert";
import test from "node:test";
import {
  affectsProductFiles,
  getGitDiff,
  stripDiffMetadata,
} from "./git-release.js";

test("stripDiffMetadata", async (t) => {
  await t.test(
    "filters index lines and chunk header @@ lines with line number shifts",
    () => {
      const diff1 = [
        "diff --git a/file.txt b/file.txt",
        "index 1234567..89abcdef 100644",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -10,3 +10,4 @@",
        " context line",
        "+added line",
        " context line 2",
      ].join("\n");

      const diff2 = [
        "diff --git a/file.txt b/file.txt",
        "index fedcba9..7654321 100644",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -45,3 +45,4 @@",
        " context line",
        "+added line",
        " context line 2",
      ].join("\n");

      const stripped1 = stripDiffMetadata(diff1);
      const stripped2 = stripDiffMetadata(diff2);

      assert.strictEqual(stripped1, stripped2);
      assert.doesNotMatch(stripped1, /^index /m);
      assert.match(stripped1, /^@@ @@$/m);
    },
  );

  await t.test(
    "retains hunk location context while ignoring line number shifts",
    () => {
      const diffFoo1 = [
        "diff --git a/file.txt b/file.txt",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -10,3 +10,4 @@ func Foo()",
        " context line",
        "+added line",
        " context line 2",
      ].join("\n");

      const diffFoo2 = [
        "diff --git a/file.txt b/file.txt",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -80,3 +80,4 @@ func Foo()",
        " context line",
        "+added line",
        " context line 2",
      ].join("\n");

      const diffBar = [
        "diff --git a/file.txt b/file.txt",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -10,3 +10,4 @@ func Bar()",
        " context line",
        "+added line",
        " context line 2",
      ].join("\n");

      assert.strictEqual(
        stripDiffMetadata(diffFoo1),
        stripDiffMetadata(diffFoo2),
      );
      assert.notStrictEqual(
        stripDiffMetadata(diffFoo1),
        stripDiffMetadata(diffBar),
      );
    },
  );

  await t.test(
    "preserves whitespace in diff content lines and trailing newlines",
    () => {
      const diffWithTrailingSpace = [
        "diff --git a/file.txt b/file.txt",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -1,2 +1,2 @@",
        "+added line with spaces   ",
        " context line",
        "",
      ].join("\n");

      const diffWithoutTrailingSpace = [
        "diff --git a/file.txt b/file.txt",
        "--- a/file.txt",
        "+++ b/file.txt",
        "@@ -1,2 +1,2 @@",
        "+added line with spaces",
        " context line",
        "",
      ].join("\n");

      const strippedWith = stripDiffMetadata(diffWithTrailingSpace);
      const strippedWithout = stripDiffMetadata(diffWithoutTrailingSpace);

      assert.match(strippedWith, /\+added line with spaces {3}\n/);
      assert.notStrictEqual(strippedWith, strippedWithout);
      assert.ok(strippedWith.endsWith("\n"));
    },
  );
});

test("getGitDiff and affectsProductFiles", async (t) => {
  await t.test("getGitDiff returns a string", async () => {
    const diff = await getGitDiff();
    assert.strictEqual(typeof diff, "string");
  });

  await t.test("affectsProductFiles returns a boolean", async () => {
    const isProduct = await affectsProductFiles();
    assert.strictEqual(typeof isProduct, "boolean");
  });
});

test("git-release repo-root, product detection, and message validation", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { listChangedFiles, sys, validateMessage } =
    await import("./git-release.js");

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const runGit = (cwd, ...args) =>
    execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" });

  async function makeRepo({ productPaths } = {}) {
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "git-release-")),
    );
    runGit(dir, "init", "-q", "-b", "feature");
    await fs.mkdir(path.join(dir, "docs"), { recursive: true });
    await fs.writeFile(path.join(dir, "docs", "README.md"), "docs\n");
    if (productPaths) {
      await fs.mkdir(path.join(dir, ".gemini"), { recursive: true });
      await fs.writeFile(
        path.join(dir, ".gemini", "settings.json"),
        JSON.stringify({ project: { productPaths } }),
      );
    }
    runGit(dir, "add", "-A");
    runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", "init");
    return dir;
  }

  await t.test(
    "affectsProductFiles detects untracked new product files (ls-files --others)",
    async () => {
      const dir = await makeRepo({ productPaths: ["rancher2/"] });
      try {
        assert.strictEqual(await affectsProductFiles({ repoRoot: dir }), false);
        await fs.mkdir(path.join(dir, "rancher2"), { recursive: true });
        await fs.writeFile(
          path.join(dir, "rancher2", "resource_new.go"),
          "package rancher2\n",
        );
        assert.deepStrictEqual(await listChangedFiles(dir), [
          "rancher2/resource_new.go",
        ]);
        assert.strictEqual(await affectsProductFiles({ repoRoot: dir }), true);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getGitDiff and affectsProductFiles run in the repo root regardless of process.cwd()",
    async () => {
      const dir = await makeRepo({ productPaths: ["internal/"] });
      const originalCwd = process.cwd();
      try {
        await fs.mkdir(path.join(dir, "internal"), { recursive: true });
        await fs.writeFile(path.join(dir, "internal", "a.go"), "package a\n");
        await fs.appendFile(path.join(dir, "docs", "README.md"), "more\n");
        process.chdir(os.tmpdir());
        assert.match(await getGitDiff({ repoRoot: dir }), /\+more/);
        assert.strictEqual(await affectsProductFiles({ repoRoot: dir }), true);
      } finally {
        process.chdir(originalCwd);
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "every git invocation passes the resolved repo root as cwd",
    async () => {
      const calls = [];
      const original = { ...sys };
      sys.getRepoRoot = async () => "/resolved/root";
      sys.execFileAsync = async (cmd, args, opts) => {
        calls.push({ cmd, args, cwd: opts?.cwd });
        return { stdout: "" };
      };
      try {
        await getGitDiff();
        await affectsProductFiles();
        assert.ok(calls.length >= 3);
        assert.ok(calls.every((c) => c.cwd === "/resolved/root"));
      } finally {
        Object.assign(sys, original);
      }
    },
  );

  await t.test(
    "validateMessage checks the full message, including a BREAKING CHANGE footer",
    async () => {
      const dir = await makeRepo({ productPaths: ["internal/"] });
      try {
        // Built-in checks only: no make, no speller.
        const builtin = { lintCommitFn: null, checkSpellingFn: null };
        const opts = { ...builtin, repoRoot: dir, files: ["docs/README.md"] };
        assert.strictEqual(
          (await validateMessage("dev: tweak docs", opts)).valid,
          true,
        );
        const breaking = await validateMessage(
          "dev: tweak docs\n\nBREAKING CHANGE: drops an option",
          opts,
        );
        assert.strictEqual(breaking.valid, false);
        assert.match(
          breaking.reason,
          /Non-product change \(outside product roots: 'internal\/'\)/,
        );
        const product = { ...builtin, repoRoot: dir, files: ["internal/a.go"] };
        assert.strictEqual(
          (await validateMessage("feat: x\n\nBREAKING CHANGE: y", product))
            .valid,
          true,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "validateMessage runs the lint-commit contract with the files and product impact",
    async () => {
      const dir = await makeRepo({ productPaths: ["internal/"] });
      try {
        const calls = [];
        const lintCommitFn = async (args) => {
          calls.push(args);
          return { status: "invalid", reason: "rejected by make lint-commit" };
        };
        const files = ["internal/a.go", "docs/README.md"];
        const res = await validateMessage("dev: x", {
          repoRoot: dir,
          files,
          lintCommitFn,
        });
        assert.deepStrictEqual(res, {
          valid: false,
          reason: "rejected by make lint-commit",
        });
        assert.strictEqual(calls.length, 1);
        assert.deepStrictEqual(calls[0].files, files);
        assert.strictEqual(calls[0].affectsProduct, true);
        assert.strictEqual(calls[0].repoRoot, dir);
        assert.strictEqual(calls[0].message, "dev: x");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "validateMessage warns and falls back when make lint-commit is missing",
    async () => {
      const dir = await makeRepo({ productPaths: ["internal/"] });
      try {
        const warnings = [];
        const res = await validateMessage("feat: x", {
          repoRoot: dir,
          files: ["docs/README.md"],
          lintCommitFn: async () => ({
            status: "missing",
            reason: "'make' is not installed",
          }),
          checkSpellingFn: null,
          warn: (m) => warnings.push(m),
        });
        assert.strictEqual(res.valid, false);
        assert.match(res.reason, /Non-product change/);
        assert.strictEqual(warnings.length, 1);
        assert.match(warnings[0], /make lint-commit is unavailable/);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "test files under a product root do not count as product changes",
    async () => {
      const dir = await makeRepo({ productPaths: ["internal/"] });
      try {
        const opts = {
          lintCommitFn: null,
          checkSpellingFn: null,
          repoRoot: dir,
          files: ["internal/a_test.go"],
        };
        assert.strictEqual(
          (await validateMessage("feat: x", opts)).valid,
          false,
        );
        assert.strictEqual(
          await affectsProductFiles({
            repoRoot: dir,
            files: ["internal/a_test.go"],
          }),
          false,
        );
        assert.strictEqual(
          await affectsProductFiles({
            repoRoot: dir,
            files: ["internal/a.go"],
          }),
          true,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
