import assert from "node:assert";
import { Buffer } from "node:buffer";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { simpleGit } from "simple-git";
import {
  buildLineMatcher,
  buildSearchArgs,
  DEFAULT_SEARCH_LIMIT,
  diffFileName,
  extractMatches,
  formatMatches,
  formatSearchResults,
  MAX_MATCH_LINES,
  parseSearchArgs,
  parseSearchOutput,
  searchCommits,
  searchCommitsWithMeta,
  unquoteGitPath,
  validateSearchOptions,
} from "../scripts/search_commits.js";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/search_commits.js",
);

const runGit = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

async function makeRepo() {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "git-search-")),
  );
  runGit(dir, "init", "-q", "-b", "feature");
  runGit(dir, "config", "user.name", "Test");
  runGit(dir, "config", "user.email", "test@example.com");
  runGit(dir, "config", "commit.gpgsign", "false");
  return dir;
}

async function commitFile(dir, file, content, message, author) {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), content);
  runGit(dir, "add", "--", file);
  const args = ["commit", "-q", "--no-gpg-sign", "-m", message];
  if (author) {
    args.push(`--author=${author}`);
  }
  runGit(dir, ...args);
}

test("git skill - parseSearchArgs", async (t) => {
  await t.test(
    "treats positionals as message patterns and collects paths after --",
    () => {
      const opts = parseSearchArgs(["fix", "hook", "--", "-odd", "docs/"]);
      assert.deepStrictEqual(opts.grep, ["fix", "hook"]);
      assert.deepStrictEqual(opts.paths, ["-odd", "docs/"]);
    },
  );

  await t.test("parses value flags in separate, = and attached forms", () => {
    const opts = parseSearchArgs([
      "-g",
      "a",
      "--grep=b",
      "-Sneedle",
      "--author",
      "alice",
      "--committer=bob",
      "--after",
      "2 weeks ago",
      "--before=2026-01-01",
      "-b",
      "release/v1.2",
      "-f",
      "main.go",
      "--file=internal/x.go",
      "-n",
      "7",
    ]);
    assert.deepStrictEqual(opts.grep, ["a", "b"]);
    assert.strictEqual(opts.pickaxe, "needle");
    assert.strictEqual(opts.author, "alice");
    assert.strictEqual(opts.committer, "bob");
    assert.strictEqual(opts.since, "2 weeks ago");
    assert.strictEqual(opts.until, "2026-01-01");
    assert.strictEqual(opts.branch, "release/v1.2");
    assert.deepStrictEqual(opts.paths, ["main.go", "internal/x.go"]);
    assert.strictEqual(opts.limit, 7);
    assert.strictEqual(parseSearchArgs(["-G", "a=b"]).diffRegex, "a=b");
    // Like git, a short flag takes everything after it literally: -S=x searches for "=x"
    assert.strictEqual(parseSearchArgs(["-S=x"]).pickaxe, "=x");
    assert.strictEqual(parseSearchArgs(["-S==="]).pickaxe, "===");
    assert.strictEqual(parseSearchArgs(["-G=x"]).diffRegex, "=x");
    assert.strictEqual(parseSearchArgs(["--pickaxe=x"]).pickaxe, "x");
    assert.strictEqual(parseSearchArgs(["--diff-regex==x"]).diffRegex, "=x");
  });

  await t.test("parses boolean flags", () => {
    const opts = parseSearchArgs([
      "x",
      "-i",
      "-E",
      "--all-match",
      "--invert-grep",
      "--all",
      "--files",
      "--body",
      "--json",
    ]);
    assert.strictEqual(opts.ignoreCase, true);
    assert.strictEqual(opts.extendedRegexp, true);
    assert.strictEqual(opts.allMatch, true);
    assert.strictEqual(opts.invertGrep, true);
    assert.strictEqual(opts.allRefs, true);
    assert.strictEqual(opts.includeFiles, true);
    assert.strictEqual(opts.showBody, true);
    assert.strictEqual(opts.json, true);
  });

  await t.test(
    "keeps a pattern that looks like a flag when given as a value",
    () => {
      assert.deepStrictEqual(parseSearchArgs(["--grep", "--not-a-flag"]).grep, [
        "--not-a-flag",
      ]);
    },
  );

  await t.test("rejects unknown flags, missing values, and bad limits", () => {
    assert.throws(
      () => parseSearchArgs(["--bogus"]),
      /Unknown option: --bogus/,
    );
    assert.throws(() => parseSearchArgs(["-n"]), /requires a value/);
    assert.throws(() => parseSearchArgs(["--grep="]), /requires a value/);
    // An empty separate value or positional would match every commit, or drop the filter silently
    assert.throws(() => parseSearchArgs(["--grep", ""]), /requires a value/);
    assert.throws(
      () => parseSearchArgs(["-S", "", "--author", "x"]),
      /requires a value/,
    );
    assert.throws(() => parseSearchArgs([""]), /search term must not be empty/);
    assert.throws(() => parseSearchArgs(["-n", "0"]), /positive integer/);
    assert.throws(() => parseSearchArgs(["-n", "ten"]), /positive integer/);
  });

  await t.test(
    "returns early on help, before validating later arguments",
    () => {
      assert.strictEqual(parseSearchArgs(["-h", "--bogus"]).help, true);
      assert.strictEqual(parseSearchArgs(["x", "--help", "-n"]).help, true);
      assert.throws(() => parseSearchArgs(["--bogus", "-h"]), /Unknown option/);
    },
  );
});

test("git skill - validateSearchOptions", async (t) => {
  await t.test("requires a search criterion", () => {
    assert.throws(
      () => validateSearchOptions({}),
      /At least one search criterion/,
    );
    assert.throws(
      () => validateSearchOptions({ grep: [], paths: [] }),
      /At least one search criterion/,
    );
    for (const opts of [
      { grep: ["x"] },
      { paths: ["a"] },
      { pickaxe: "x" },
      { diffRegex: "x" },
      { author: "x" },
      { committer: "x" },
      { since: "yesterday" },
      { until: "today" },
    ]) {
      assert.doesNotThrow(
        () => validateSearchOptions(opts),
        JSON.stringify(opts),
      );
    }
  });

  await t.test("rejects conflicting or ineffective combinations", () => {
    assert.throws(
      () => validateSearchOptions({ pickaxe: "a", diffRegex: "b" }),
      /-S and -G/,
    );
    assert.throws(
      () =>
        validateSearchOptions({
          grep: ["a"],
          fixedStrings: true,
          extendedRegexp: true,
        }),
      /-F and -E/,
    );
    assert.throws(
      () =>
        validateSearchOptions({ grep: ["a"], branch: "main", allRefs: true }),
      /--branch and --all/,
    );
    assert.throws(
      () => validateSearchOptions({ grep: ["a"], branch: "--output=x" }),
      /Invalid branch/,
    );
    assert.throws(
      () => validateSearchOptions({ author: "a", allMatch: true }),
      /--all-match requires/,
    );
    assert.throws(
      () => validateSearchOptions({ author: "a", invertGrep: true }),
      /--invert-grep requires/,
    );
    assert.throws(
      () => validateSearchOptions({ grep: ["a"], limit: 0 }),
      /positive integer/,
    );
  });
});

test("git skill - buildSearchArgs", async (t) => {
  await t.test("attaches every user value to its flag and ends with --", () => {
    const args = buildSearchArgs({
      grep: ["-x"],
      pickaxe: "-y",
      author: "-a",
      since: "1 week ago",
      ignoreCase: true,
      fixedStrings: true,
      allMatch: true,
      includeFiles: true,
      branch: "feature",
      paths: ["-p"],
      limit: 3,
    });
    assert.deepStrictEqual(args.slice(0, 9), [
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.suppressBlankEmpty=false",
      "log",
      "--no-show-signature",
      "--no-color",
      "--no-relative",
      // One past the limit, to tell whether more commits matched
      "--max-count=4",
    ]);
    assert.ok(args[9].startsWith("--format="));
    assert.deepStrictEqual(args.slice(10), [
      "--grep=-x",
      "--author=-a",
      "--since=1 week ago",
      "-S-y",
      "--no-textconv",
      "--regexp-ignore-case",
      "--fixed-strings",
      "--all-match",
      "--name-only",
      "--pickaxe-all",
      "feature",
      "--",
      "-p",
    ]);
  });

  await t.test("adds --pickaxe-all to --files only with -S or -G", () => {
    assert.ok(
      !buildSearchArgs({ grep: ["x"], includeFiles: true }).includes(
        "--pickaxe-all",
      ),
    );
    assert.ok(
      buildSearchArgs({ diffRegex: "x", includeFiles: true }).includes(
        "--pickaxe-all",
      ),
    );
    assert.ok(!buildSearchArgs({ diffRegex: "x" }).includes("--pickaxe-all"));
  });

  await t.test(
    "matches -S/-G against the committed text, not textconv output",
    () => {
      assert.ok(buildSearchArgs({ pickaxe: "x" }).includes("--no-textconv"));
      assert.ok(
        buildSearchArgs({ diffRegex: "x", includeFiles: true }).includes(
          "--no-textconv",
        ),
      );
      const shown = buildSearchArgs({ diffRegex: "x", showMatches: true });
      assert.strictEqual(shown.filter((a) => a === "--no-textconv").length, 1);
      assert.ok(!buildSearchArgs({ grep: ["x"] }).includes("--no-textconv"));
    },
  );

  await t.test("uses the default limit and --all", () => {
    const args = buildSearchArgs({ diffRegex: "x", allRefs: true });
    assert.ok(args.includes(`--max-count=${DEFAULT_SEARCH_LIMIT + 1}`));
    assert.deepStrictEqual(args.slice(-5), [
      "-Gx",
      "--no-textconv",
      "--exclude=refs/stash",
      "--all",
      "--",
    ]);
  });
});

test("git skill - parseSearchOutput and formatSearchResults", async (t) => {
  const F = "\x1f";
  const R = "\x1e";
  const H1 = `aaaa1111${"0".repeat(32)}`;
  const H2 = `bbbb2222${"0".repeat(32)}`;
  const raw =
    `${R}${H1}${F}aaaa111${F}Alice${F}a@x${F}2026-01-02T03:04:05+00:00${F}fix: one${F}body line 1\nbody line 2\n${F}\n\nsrc/a.go\nsrc/b.go\n` +
    `${R}${H2}${F}bbbb222${F}Bob${F}b@x${F}2026-01-01T00:00:00+00:00${F}feat: two${F}${F}\n`;

  await t.test("parses fields, body, and files", () => {
    const commits = parseSearchOutput(raw, true);
    assert.strictEqual(commits.length, 2);
    assert.deepStrictEqual(commits[0], {
      hash: H1,
      shortHash: "aaaa111",
      author: "Alice",
      email: "a@x",
      date: "2026-01-02T03:04:05+00:00",
      subject: "fix: one",
      body: "body line 1\nbody line 2",
      files: ["src/a.go", "src/b.go"],
    });
    assert.deepStrictEqual(commits[1].files, []);
    assert.strictEqual(parseSearchOutput(raw).at(0).files, undefined);
    assert.deepStrictEqual(parseSearchOutput(""), []);
  });

  await t.test(
    "formats text output with optional body, files, and a limit note",
    () => {
      const commits = parseSearchOutput(raw, true);
      const text = formatSearchResults(commits, {
        grep: ["fix"],
        showBody: true,
        limit: 2,
        moreAvailable: true,
      });
      assert.match(
        text,
        /^=== 2 commit\(s\) matching message ~ "fix"; ref: HEAD ===/,
      );
      assert.match(
        text,
        /\naaaa111 2026-01-02 Alice: fix: one\n {4}body line 1\n {4}body line 2\n {4}src\/a\.go\n/,
      );
      assert.match(text, /Raise -n\/--limit/);
      assert.doesNotMatch(
        formatSearchResults(commits, { grep: ["fix"] }),
        /body line|Raise/,
      );
      // Exactly limit results is not proof that more exist
      assert.doesNotMatch(
        formatSearchResults(commits, { grep: ["fix"], limit: 2 }),
        /Raise/,
      );
    },
  );

  await t.test("decodes quoted --files names", () => {
    const quoted = `${R}${H1}${F}aaaa111${F}Alice${F}a@x${F}2026-01-02T03:04:05+00:00${F}fix${F}${F}\n\n"a\\"q.txt"\n"caf\\303\\251\\ttab"\nplain name.txt\n"bad\\q"\n`;
    assert.deepStrictEqual(parseSearchOutput(quoted, true)[0].files, [
      'a"q.txt',
      "café\ttab",
      "plain name.txt",
      '"bad\\q"',
    ]);
  });
});

test("git skill - searchCommits against a real repository", async (t) => {
  const dir = await makeRepo();
  const git = simpleGit(dir);
  try {
    await commitFile(
      dir,
      "a.txt",
      "alpha\n",
      "feat: add alpha",
      "Alice <alice@example.com>",
    );
    await commitFile(
      dir,
      "docs/b.md",
      "beta NEEDLE\n",
      "docs: add beta\n\nMentions the Widget in the body.",
    );
    await commitFile(dir, "a.txt", "alpha\ngamma\n", "fix: gamma handling");
    runGit(dir, "branch", "side", "HEAD~1");
    runGit(dir, "switch", "-q", "side");
    await commitFile(dir, "side.txt", "side\n", "fix: side branch only");
    runGit(dir, "switch", "-q", "feature");

    await t.test(
      "matches subject and body, case-insensitively with -i",
      async () => {
        const subj = await searchCommits({ git, grep: ["gamma"] });
        assert.deepStrictEqual(
          subj.map((c) => c.subject),
          ["fix: gamma handling"],
        );
        assert.strictEqual(
          (await searchCommits({ git, grep: ["widget"] })).length,
          0,
        );
        const body = await searchCommits({
          git,
          grep: ["widget"],
          ignoreCase: true,
        });
        assert.deepStrictEqual(
          body.map((c) => c.subject),
          ["docs: add beta"],
        );
        assert.match(body[0].body, /Widget/);
      },
    );

    await t.test(
      "ORs patterns by default and ANDs them with allMatch",
      async () => {
        assert.strictEqual(
          (await searchCommits({ git, grep: ["alpha", "gamma"] })).length,
          2,
        );
        assert.strictEqual(
          (await searchCommits({ git, grep: ["fix", "gamma"], allMatch: true }))
            .length,
          1,
        );
      },
    );

    await t.test(
      "supports pickaxe, diff regex, author, paths, and files",
      async () => {
        const pick = await searchCommits({
          git,
          pickaxe: "NEEDLE",
          includeFiles: true,
        });
        assert.deepStrictEqual(
          pick.map((c) => [c.subject, c.files]),
          [["docs: add beta", ["docs/b.md"]]],
        );
        const regex = await searchCommits({ git, diffRegex: "^gam+a$" });
        assert.deepStrictEqual(
          regex.map((c) => c.subject),
          ["fix: gamma handling"],
        );
        const author = await searchCommits({ git, author: "alice@" });
        assert.deepStrictEqual(
          author.map((c) => [c.subject, c.author, c.email]),
          [["feat: add alpha", "Alice", "alice@example.com"]],
        );
        const scoped = await searchCommits({
          git,
          grep: ["a"],
          paths: ["docs"],
        });
        assert.deepStrictEqual(
          scoped.map((c) => c.subject),
          ["docs: add beta"],
        );
        // A path alone is a valid search: every commit that touched it, newest first.
        const pathOnly = await searchCommits({ git, paths: ["a.txt"] });
        assert.deepStrictEqual(
          pathOnly.map((c) => c.subject),
          ["fix: gamma handling", "feat: add alpha"],
        );
      },
    );

    await t.test(
      "scopes to a branch or all refs and honors the limit",
      async () => {
        assert.strictEqual(
          (await searchCommits({ git, grep: ["side branch"] })).length,
          0,
        );
        assert.strictEqual(
          (await searchCommits({ git, grep: ["side branch"], branch: "side" }))
            .length,
          1,
        );
        assert.strictEqual(
          (await searchCommits({ git, grep: ["side branch"], allRefs: true }))
            .length,
          1,
        );
        assert.strictEqual(
          (await searchCommits({ git, grep: ["fix"], allRefs: true, limit: 1 }))
            .length,
          1,
        );
      },
    );

    await t.test("leaves stashes out of --all", async () => {
      // A commit reachable only from refs/stash, like a stash entry.
      const tree = (await git.raw(["rev-parse", "HEAD^{tree}"])).trim();
      const stashOnly = (
        await git.raw([
          "commit-tree",
          tree,
          "-p",
          "HEAD",
          "-m",
          "wip: stash only marker",
        ])
      ).trim();
      await git.raw(["update-ref", "refs/stash", stashOnly]);
      try {
        assert.strictEqual(
          (
            await searchCommits({
              git,
              grep: ["stash only marker"],
              branch: "refs/stash",
            })
          ).length,
          1,
        );
        assert.strictEqual(
          (
            await searchCommits({
              git,
              grep: ["stash only marker"],
              allRefs: true,
            })
          ).length,
          0,
        );
      } finally {
        await git.raw(["update-ref", "-d", "refs/stash"]);
      }
    });

    await t.test(
      "reports more results only when more commits matched than the limit",
      async () => {
        const more = await searchCommitsWithMeta({
          git,
          grep: ["fix"],
          allRefs: true,
          limit: 1,
        });
        assert.strictEqual(more.commits.length, 1);
        assert.strictEqual(more.moreAvailable, true);
        const exact = await searchCommitsWithMeta({
          git,
          grep: ["gamma"],
          limit: 1,
        });
        assert.deepStrictEqual(
          exact.commits.map((c) => c.subject),
          ["fix: gamma handling"],
        );
        assert.strictEqual(exact.moreAvailable, false);
        const both = await searchCommitsWithMeta({
          git,
          grep: ["fix"],
          allRefs: true,
          limit: 2,
        });
        assert.strictEqual(both.commits.length, 2);
        assert.strictEqual(both.moreAvailable, false);
      },
    );

    await t.test(
      "reports unknown refs and invalid regexes instead of returning nothing",
      async () => {
        await assert.rejects(
          searchCommits({ git, grep: ["x"], branch: "nope" }),
          /Unknown branch or ref 'nope'/,
        );
        await assert.rejects(
          searchCommits({ git, diffRegex: "(" }),
          /regex|parenthes/i,
        );
      },
    );

    await t.test(
      "CLI prints matches and fails with a non-zero exit on bad input",
      async () => {
        const { stdout } = await execFileAsync("node", [SCRIPT, "gamma"], {
          cwd: dir,
        });
        assert.match(
          stdout,
          /=== 1 commit\(s\) matching message ~ "gamma"; ref: HEAD ===\n[0-9a-f]+ \S+ Test: fix: gamma/,
        );
        const json = JSON.parse(
          (
            await execFileAsync("node", [SCRIPT, "-S", "NEEDLE", "--json"], {
              cwd: dir,
            })
          ).stdout,
        );
        assert.strictEqual(json.commits[0].subject, "docs: add beta");
        assert.strictEqual(json.moreAvailable, false);
        const limited = JSON.parse(
          (
            await execFileAsync(
              "node",
              [SCRIPT, "--grep", "a", "--limit", "1", "--json"],
              { cwd: dir },
            )
          ).stdout,
        );
        assert.strictEqual(limited.commits.length, 1);
        assert.strictEqual(limited.moreAvailable, true);
        const none = await execFileAsync("node", [SCRIPT, "zzz-no-match"], {
          cwd: dir,
        });
        assert.match(
          none.stdout,
          /No commits found matching message ~ "zzz-no-match"/,
        );
        const byPath = await execFileAsync("node", [SCRIPT, "--", "docs"], {
          cwd: dir,
        });
        assert.match(
          byPath.stdout,
          /1 commit\(s\) matching paths: docs; ref: HEAD ===\n[0-9a-f]+ .*docs: add beta/,
        );
        await assert.rejects(
          execFileAsync("node", [SCRIPT], { cwd: dir }),
          (err) => {
            assert.strictEqual(err.code, 1);
            assert.match(err.stderr, /At least one search criterion/);
            return true;
          },
        );
      },
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("git skill - searchCommits in a repository without commits", async () => {
  const dir = await makeRepo();
  try {
    assert.deepStrictEqual(
      await searchCommits({ git: simpleGit(dir), grep: ["x"] }),
      [],
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("git skill - search_commits --show-matches", async (t) => {
  await t.test(
    "parses -p, -C, -A, and -B and validates the combination",
    () => {
      const parsed = parseSearchArgs(["-S", "needle", "-p", "-C2"]);
      assert.strictEqual(parsed.showMatches, true);
      assert.strictEqual(parsed.context, 2);
      assert.strictEqual(
        parseSearchArgs(["-Sx", "--show-matches", "-B", "1", "-A", "4"])
          .context,
        4,
      );
      // -n takes an attached count like git log -n5
      assert.strictEqual(parseSearchArgs(["--grep", "x", "-n5"]).limit, 5);
      assert.strictEqual(parseSearchArgs(["--grep", "x", "-n=5"]).limit, 5);
      assert.throws(
        () => parseSearchArgs(["--grep", "x", "-nx"]),
        /positive integer/,
      );
      assert.throws(
        () => parseSearchArgs(["-S", "x", "-C", "-1"]),
        /non-negative integer/,
      );
      // -B (lines before) is easy to confuse with -b (branch)
      assert.throws(
        () => parseSearchArgs(["-S", "x", "-B", "main"]),
        /Did you mean -b main \(branch\)\?/,
      );
      assert.throws(
        () => parseSearchArgs(["-S", "x", "-A", "main"]),
        (err) => !/Did you mean/.test(err.message),
      );
      assert.throws(
        () => validateSearchOptions({ grep: ["x"], showMatches: true }),
        /needs -S or -G/,
      );
      assert.throws(
        () => validateSearchOptions({ pickaxe: "x", context: 2 }),
        /only applies with --show-matches/,
      );
      assert.throws(
        () =>
          validateSearchOptions({
            pickaxe: "x",
            showMatches: true,
            includeFiles: true,
          }),
        /drop --files/,
      );
      const args = buildSearchArgs({
        pickaxe: "x",
        showMatches: true,
        context: 1,
      });
      assert.ok(
        args.includes("-p") &&
          args.includes("--unified=1") &&
          args.includes("--no-ext-diff"),
      );
    },
  );

  await t.test(
    "extractMatches keeps matching changed lines with merged context windows",
    () => {
      const patch = [
        "",
        "diff --git a/src/app.js b/src/app.js",
        "index 111..222 100644",
        "--- a/src/app.js",
        "+++ b/src/app.js",
        "@@ -10,7 +10,8 @@ function run() {",
        " one",
        " two",
        '-  log("old needle");',
        '+  log("new needle");',
        " three",
        " four",
        " five",
        "+  needle again",
        " six",
        "diff --git a/gone.txt b/gone.txt",
        "deleted file mode 100644",
        "--- a/gone.txt",
        "+++ /dev/null",
        "@@ -1,2 +0,0 @@",
        "-needle in deleted file",
        "-other",
        "",
      ].join("\n");
      const { files, truncated } = extractMatches(
        patch,
        (text) => text.includes("needle"),
        1,
      );
      assert.strictEqual(truncated, false);
      assert.deepStrictEqual(
        files.map((f) => f.file),
        ["src/app.js", "gone.txt"],
      );
      const [first, second] = files[0].groups;
      assert.deepStrictEqual(
        first.map((l) => [l.type, l.oldLine, l.newLine, l.match]),
        [
          [" ", 11, 11, false],
          ["-", 12, null, true],
          ["+", null, 12, true],
          [" ", 13, 13, false],
        ],
      );
      assert.deepStrictEqual(
        second.map((l) => [l.type, l.text]),
        [
          [" ", "five"],
          ["+", "  needle again"],
          [" ", "six"],
        ],
      );
      const text = formatMatches(files).join("\n");
      assert.match(
        text,
        /^ {2}src\/app\.js\n {8}11 two\n {2}> - {3}12 {3}log\("old needle"\);/,
      );
      assert.match(text, /\n {4}--\n/);
      assert.match(text, /gone\.txt\n {2}> - {4}1 needle in deleted file/);
    },
  );

  await t.test("extractMatches caps output at MAX_MATCH_LINES", () => {
    const body = Array.from(
      { length: MAX_MATCH_LINES + 50 },
      (_, i) => `+needle ${i}`,
    );
    const patch = [
      "diff --git a/x b/x",
      "--- /dev/null",
      "+++ b/x",
      `@@ -0,0 +1,${body.length} @@`,
      ...body,
    ].join("\n");
    const { files, truncated } = extractMatches(
      patch,
      (t2) => t2.includes("needle"),
      0,
    );
    assert.strictEqual(truncated, true);
    assert.strictEqual(
      files[0].groups.reduce((n, g) => n + g.length, 0),
      MAX_MATCH_LINES,
    );
  });

  await t.test(
    "parseSearchOutput shares one match budget across every commit",
    () => {
      const F = "\x1f";
      const R = "\x1e";
      const commitPatch = (name, count) => {
        const body = Array.from({ length: count }, (_, i) => `+needle ${i}`);
        return [
          "",
          `diff --git a/${name} b/${name}`,
          "--- /dev/null",
          `+++ b/${name}`,
          `@@ -0,0 +1,${count} @@`,
          ...body,
        ].join("\n");
      };
      const record = (hash, name, count) =>
        `${R}${hash}${F}${hash.slice(0, 7)}${F}A${F}a@x${F}2026-01-01T00:00:00+00:00${F}s${F}${F}${commitPatch(name, count)}\n`;
      const hex = (prefix) => prefix.padEnd(40, "0");
      const raw =
        record(hex("aaaa1111"), "one.txt", 200) +
        record(hex("bbbb2222"), "two.txt", 200) +
        record(hex("cccc3333"), "three.txt", 5);
      const commits = parseSearchOutput(raw, false, {
        matcher: (s) => s.includes("needle"),
        context: 0,
      });
      const count = (c) =>
        c.matches.reduce(
          (n, f) => n + f.groups.reduce((m, g) => m + g.length, 0),
          0,
        );
      assert.deepStrictEqual(commits.map(count), [
        200,
        MAX_MATCH_LINES - 200,
        0,
      ]);
      assert.deepStrictEqual(
        commits.map((c) => c.matchesTruncated === true),
        [false, true, true],
      );
      const { remaining } = extractMatches(
        commitPatch("x", 10),
        (s) => s.includes("needle"),
        0,
        25,
      );
      assert.strictEqual(remaining, 15);
      const formatted = formatSearchResults(commits, {
        pickaxe: "needle",
        showMatches: true,
      });
      assert.match(formatted, /cut at 300 for the whole search/);
      // The explanation appears once; later commits past the cut get only a short marker
      assert.strictEqual(
        formatted.match(/cut at 300 for the whole search/g).length,
        1,
      );
      assert.strictEqual(
        formatted.match(
          /Matches omitted: the diff line limit was already reached/g,
        ).length,
        1,
      );
    },
  );

  await t.test(
    "parseSearchOutput keeps a record separator inside diff text in its commit",
    () => {
      const F = "\x1f";
      const R = "\x1e";
      const hash = "dddd4444".padEnd(40, "0");
      const patch = [
        "",
        "diff --git a/seq.json b/seq.json",
        "--- /dev/null",
        "+++ b/seq.json",
        "@@ -0,0 +1,2 @@",
        `+${R}{"needle": 1}`,
        `+${R}{"needle": 2}`,
      ].join("\n");
      const raw = `${R}${hash}${F}dddd444${F}A${F}a@x${F}2026-01-01T00:00:00+00:00${F}s${F}${F}${patch}\n`;
      const commits = parseSearchOutput(raw, false, {
        matcher: (s) => s.includes("needle"),
        context: 0,
      });
      assert.strictEqual(commits.length, 1);
      assert.strictEqual(commits[0].matches[0].groups[0].length, 2);
      assert.doesNotThrow(() =>
        formatSearchResults(commits, { pickaxe: "needle", showMatches: true }),
      );
    },
  );

  await t.test("diffFileName handles tab-terminated and C-quoted names", () => {
    assert.strictEqual(
      diffFileName("b/my file.txt\t", "b/", "fallback"),
      "my file.txt",
    );
    assert.strictEqual(
      diffFileName("a/plain.txt", "a/", "fallback"),
      "plain.txt",
    );
    assert.strictEqual(
      diffFileName('"b/a\\"q.txt"', "b/", "fallback"),
      'a"q.txt',
    );
    assert.strictEqual(
      diffFileName('"b/caf\\303\\251\\ttab"', "b/", "fallback"),
      "café\ttab",
    );
    assert.strictEqual(
      diffFileName('"b/bad\\q"', "b/", "fallback"),
      "fallback",
    );
    assert.strictEqual(unquoteGitPath('"a\\\\b"'), "a\\b");
    assert.strictEqual(unquoteGitPath("not quoted"), null);
  });

  await t.test(
    "real repository: names with spaces and quotes keep their real names",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "my file.txt", "needle one\n", "feat: spaced");
        await commitFile(dir, 'a"q.txt', "needle two\n", "feat: quoted");
        // log.showSignature would print gpg output into the log; --no-show-signature keeps parsing intact.
        runGit(dir, "config", "log.showSignature", "true");
        const commits = await searchCommits({
          git: simpleGit(dir),
          pickaxe: "needle",
          showMatches: true,
          context: 0,
        });
        assert.deepStrictEqual(
          commits.map((c) => [c.subject, c.matches.map((m) => m.file)]),
          [
            ["feat: quoted", ['a"q.txt']],
            ["feat: spaced", ["my file.txt"]],
          ],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "buildLineMatcher: literal for -S, regex with POSIX classes for -G, -i for both",
    () => {
      assert.strictEqual(buildLineMatcher({ pickaxe: "a.b" })("xa.by"), true);
      assert.strictEqual(buildLineMatcher({ pickaxe: "a.b" })("axb"), false);
      assert.strictEqual(
        buildLineMatcher({ pickaxe: "Needle", ignoreCase: true })("a NEEDLE"),
        true,
      );
      assert.strictEqual(
        buildLineMatcher({ diffRegex: "foo[[:space:]]+bar" })("foo   bar"),
        true,
      );
      assert.strictEqual(
        buildLineMatcher({ diffRegex: "^gam+a$", ignoreCase: true })("GAMMA"),
        true,
      );
      assert.strictEqual(buildLineMatcher({ diffRegex: "(" })("a ( b"), true);
    },
  );

  await t.test(
    "real repository: --files lists quoted names decoded",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, 'a"q.txt', "needle\n", "feat: quoted");
        const commits = await searchCommits({
          git: simpleGit(dir),
          pickaxe: "needle",
          includeFiles: true,
        });
        assert.deepStrictEqual(commits[0].files, ['a"q.txt']);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "real repository: --files with -S lists every file the commit changed",
    async () => {
      const dir = await makeRepo();
      try {
        await fs.writeFile(path.join(dir, "hit.txt"), "needle\n");
        await fs.writeFile(path.join(dir, "miss.txt"), "other\n");
        runGit(dir, "add", "--", "hit.txt", "miss.txt");
        runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", "feat: two files");
        for (const opts of [{ pickaxe: "needle" }, { diffRegex: "need+le" }]) {
          const commits = await searchCommits({
            git: simpleGit(dir),
            ...opts,
            includeFiles: true,
          });
          assert.deepStrictEqual(commits[0].files, ["hit.txt", "miss.txt"]);
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "real repository: file names and lines survive diff.noprefix and a textconv driver",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(
          dir,
          ".gitattributes",
          "*.txt diff=broken\n",
          "chore: attributes",
        );
        await commitFile(dir, "f.txt", "a needle\n", "feat: needle");
        runGit(dir, "config", "diff.noprefix", "true");
        // A failing textconv driver would make git log -p exit non-zero.
        runGit(dir, "config", "diff.broken.textconv", "false");
        const commits = await searchCommits({
          git: simpleGit(dir),
          pickaxe: "needle",
          showMatches: true,
          context: 0,
        });
        assert.deepStrictEqual(
          commits.map((c) => [
            c.subject,
            c.matches.map((m) => [m.file, m.groups.flat().map((l) => l.text)]),
          ]),
          [["feat: needle", [["f.txt", ["a needle"]]]]],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "real repository: diff.relative does not hide commits outside the subdirectory",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "sub/keep.txt", "keep\n", "chore: sub");
        await commitFile(dir, "top.txt", "a needle\n", "feat: top needle");
        runGit(dir, "config", "diff.relative", "true");
        const git = simpleGit(path.join(dir, "sub"));
        const withFiles = await searchCommits({
          git,
          pickaxe: "needle",
          includeFiles: true,
        });
        assert.deepStrictEqual(
          withFiles.map((c) => [c.subject, c.files]),
          [["feat: top needle", ["top.txt"]]],
        );
        const withMatches = await searchCommits({
          git,
          pickaxe: "needle",
          showMatches: true,
          context: 0,
        });
        assert.deepStrictEqual(
          withMatches.map((c) => [c.subject, c.matches.map((m) => m.file)]),
          [["feat: top needle", ["top.txt"]]],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "real repository: matches after a blank context line survive diff.suppressBlankEmpty",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "f.txt", "a\n\nb\nc\n", "chore: base");
        await commitFile(
          dir,
          "f.txt",
          "a\nfirst needle\n\nb\nsecond needle\nc\n",
          "feat: needles",
        );
        runGit(dir, "config", "diff.suppressBlankEmpty", "true");
        const commits = await searchCommits({
          git: simpleGit(dir),
          pickaxe: "needle",
          showMatches: true,
          context: 1,
        });
        const matched = commits[0].matches.flatMap((m) =>
          m.groups
            .flat()
            .filter((l) => l.match)
            .map((l) => l.text),
        );
        assert.deepStrictEqual(matched, ["first needle", "second needle"]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "explains a matched commit whose lines could not be located",
    async () => {
      const commit = {
        shortHash: "aaaa111",
        date: "2026-01-02",
        author: "A",
        subject: "fix: x",
        body: "",
      };
      const note = /Matched by git, but no changed line could be located/;
      assert.match(
        formatSearchResults([{ ...commit, matches: [] }], {
          diffRegex: "x",
          showMatches: true,
        }),
        note,
      );
      const budgetCut = { ...commit, matches: [], matchesTruncated: true };
      assert.doesNotMatch(
        formatSearchResults([budgetCut], { diffRegex: "x", showMatches: true }),
        note,
      );
      const located = {
        ...commit,
        matches: [
          {
            file: "f",
            groups: [[{ type: "+", newLine: 1, text: "x", match: true }]],
          },
        ],
      };
      assert.doesNotMatch(
        formatSearchResults([located], { diffRegex: "x", showMatches: true }),
        note,
      );
      const dir = await makeRepo();
      try {
        // A multi-line -S needle: git matches it, but no single line contains it
        await commitFile(dir, "f.txt", "one\ntwo\n", "feat: lines");
        const commits = await searchCommits({
          git: simpleGit(dir),
          pickaxe: "one\ntwo",
          showMatches: true,
        });
        assert.strictEqual(commits.length, 1);
        assert.match(
          formatSearchResults(commits, {
            pickaxe: "one\ntwo",
            showMatches: true,
          }),
          note,
        );
        // A binary file: git's pickaxe finds the string, but the diff has no text lines to show
        await commitFile(
          dir,
          "blob.bin",
          Buffer.from("\0\x01needle-in-binary\0\x02"),
          "feat: binary",
        );
        const binary = await searchCommits({
          git: simpleGit(dir),
          pickaxe: "needle-in-binary",
          showMatches: true,
        });
        assert.strictEqual(binary.length, 1);
        assert.deepStrictEqual(binary[0].matches, []);
        assert.match(
          formatSearchResults(binary, {
            pickaxe: "needle-in-binary",
            showMatches: true,
          }),
          /no changed line could be located: .*or the change is in a binary file\.\)/,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "searchCommits and the CLI print matching lines from a real repository",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "log.js", "a\nb\nc\n", "chore: base");
        await commitFile(
          dir,
          "log.js",
          'a\nb\nconsole.error("Failed to process issue");\nc\n',
          "fix: log failures",
        );
        await commitFile(dir, "other.js", "unrelated\n", "chore: other");
        const git = simpleGit(dir);
        const commits = await searchCommits({
          git,
          pickaxe: "Failed to process issue",
          showMatches: true,
          context: 1,
        });
        assert.deepStrictEqual(
          commits.map((c) => c.subject),
          ["fix: log failures"],
        );
        assert.deepStrictEqual(
          commits[0].matches[0].groups[0].map((l) => [
            l.type,
            l.newLine,
            l.text,
            l.match,
          ]),
          [
            [" ", 2, "b", false],
            ["+", 3, 'console.error("Failed to process issue");', true],
            [" ", 4, "c", false],
          ],
        );
        const { stdout } = await execFileAsync(
          "node",
          [
            SCRIPT,
            "-S",
            "Failed to process issue",
            "--show-matches",
            "-C",
            "0",
          ],
          { cwd: dir },
        );
        assert.match(
          stdout,
          /fix: log failures\n {2}log\.js\n {2}> \+ {4}3 console\.error/,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
