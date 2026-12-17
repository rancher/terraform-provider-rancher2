import assert from "node:assert";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { simpleGit } from "simple-git";
import {
  describeUnknownRefOrPath,
  getCommitLog,
} from "../scripts/get_commit_log.js";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/get_commit_log.js",
);
const runGit = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

async function commitFile(dir, file, content, message) {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), content);
  runGit(dir, "add", "--", file);
  runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", message);
}

// Runs against real git (not a mock) so a simple-git upgrade that changes how `log` reads its
// arguments fails here instead of silently listing the wrong history.
test("git skill - getCommitLog against a real repository", async (t) => {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "git-commit-log-")),
  );
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  runGit(dir, "init", "-q", "-b", "feature");
  runGit(dir, "config", "user.name", "Test");
  runGit(dir, "config", "user.email", "test@example.com");
  await commitFile(dir, "a.txt", "alpha\n", "feat: add alpha");
  await commitFile(dir, "docs/b.md", "beta\n", "docs: add beta");
  await commitFile(dir, "a.txt", "alpha\ngamma\n", "fix: gamma handling");
  runGit(dir, "branch", "side", "HEAD~1");
  runGit(dir, "switch", "-q", "side");
  await commitFile(dir, "side.txt", "side\n", "fix: side branch only");
  runGit(dir, "switch", "-q", "feature");
  const git = simpleGit(dir);
  const messages = async (params) =>
    (await getCommitLog({ git, ...params })).map((c) => c.message);

  await t.test("lists the current branch history, newest first", async () => {
    assert.deepStrictEqual(await messages({}), [
      "fix: gamma handling",
      "docs: add beta",
      "feat: add alpha",
    ]);
    const [first] = await getCommitLog({ git, limit: 1 });
    assert.match(first.hash, /^[0-9a-f]{7}$/);
  });

  await t.test(
    "lists a branch's own history, not the symmetric difference with HEAD",
    async () => {
      assert.deepStrictEqual(await messages({ branch: "side" }), [
        "fix: side branch only",
        "docs: add beta",
        "feat: add alpha",
      ]);
      assert.deepStrictEqual(await messages({ branch: "side", limit: 1 }), [
        "fix: side branch only",
      ]);
    },
  );

  await t.test(
    "filters by file, alone and together with a branch",
    async () => {
      assert.deepStrictEqual(await messages({ file: "a.txt" }), [
        "fix: gamma handling",
        "feat: add alpha",
      ]);
      assert.deepStrictEqual(
        await messages({ file: "a.txt", branch: "side" }),
        ["feat: add alpha"],
      );
    },
  );

  await t.test(
    "rejects an unknown branch instead of returning an empty history",
    async () => {
      await assert.rejects(getCommitLog({ git, branch: "no-such-branch" }));
    },
  );

  await t.test(
    "reports a branch name that is only a path as an unknown ref",
    async () => {
      // Without the ref check git reads these as paths and fails with an unrelated option-order error.
      await assert.rejects(
        getCommitLog({ git, branch: "docs" }),
        /Unknown branch or ref 'docs'/,
      );
      await assert.rejects(
        getCommitLog({ git, branch: "a.txt" }),
        /Unknown branch or ref 'a\.txt'/,
      );
    },
  );

  await t.test(
    "the CLI fails on a positional that is neither a commit nor a path with history",
    async () => {
      const run = (...args) =>
        execFileAsync("node", [SCRIPT, ...args], { cwd: dir });
      await assert.rejects(run("feature/no-such-brnach"), (err) => {
        assert.strictEqual(err.code, 1);
        assert.match(
          err.stderr,
          /'feature\/no-such-brnach' is not a branch, tag, or commit[\s\S]*-b <branch>/,
        );
        return true;
      });
      // A branch, a file with history, and a deleted file with history still work
      assert.match((await run("side")).stdout, /fix: side branch only/);
      assert.match((await run("a.txt")).stdout, /fix: gamma handling/);
      await commitFile(dir, "gone.txt", "x\n", "feat: add gone");
      runGit(dir, "rm", "-q", "gone.txt");
      runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", "chore: remove gone");
      assert.match((await run("gone.txt")).stdout, /chore: remove gone/);
      // An existing file without commits yet is an empty history, not an error
      await fs.writeFile(path.join(dir, "new.txt"), "new\n");
      assert.match(
        (await run("new.txt")).stdout,
        /No commits found for file 'new\.txt'/,
      );
      assert.match(describeUnknownRefOrPath("x"), /'x' is not a branch/);
    },
  );
});
