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
  diffRefs,
  explainFetchError,
  fetchRemote,
  formatFetchResult,
  nonInteractiveEnv,
  parseFetchArgs,
} from "../scripts/fetch.js";
import {
  abortRebase,
  continueRebase,
  fetchedCommitFor,
  formatRebaseResult,
  getRenamedStoppedCommitPaths,
  getStagedFilesOutsideStoppedCommit,
  parseRebaseArgs,
  rebaseStatus,
  startRebase,
} from "../scripts/rebase.js";
import {
  formatRenameResult,
  getDefaultBranches,
  isProtectedBranch,
  parseRenameArgs,
  renameBranch,
} from "../scripts/rename-branch.js";
import {
  formatStatus,
  getStatus,
  parsePorcelainV2,
  parseStatusArgs,
} from "../scripts/status.js";

// Real-repository tests for status.js, fetch.js, rename-branch.js, and rebase.js. Every
// repository lives under os.tmpdir() with a local identity and signing disabled.

// Keep the developer's global and system git config (aliases, hooks, signing, status settings) out
// of every git process these tests start, including the ones simple-git spawns.
process.env.GIT_CONFIG_GLOBAL = os.devNull;
process.env.GIT_CONFIG_NOSYSTEM = "1";

const execFileAsync = promisify(execFile);
const SCRIPTS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts",
);
const runGit = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

async function makeTmp(prefix) {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
}

function configureRepo(dir) {
  runGit(dir, "config", "user.name", "Test");
  runGit(dir, "config", "user.email", "test@example.com");
  runGit(dir, "config", "commit.gpgsign", "false");
  // Any signing attempt fails instead of reaching the developer's real key
  runGit(dir, "config", "gpg.format", "openpgp");
  runGit(dir, "config", "gpg.program", "false");
}

async function makeRepo(branch = "feature") {
  const dir = await makeTmp("git-workflow-");
  runGit(dir, "init", "-q", "-b", branch);
  configureRepo(dir);
  return dir;
}

async function commitFile(dir, file, content, message) {
  await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
  await fs.writeFile(path.join(dir, file), content);
  runGit(dir, "add", "--", file);
  runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", message);
}

/** A bare "origin" with one commit on main, and a clone of it. */
async function makeClonedRepo() {
  const root = await makeTmp("git-workflow-remote-");
  const bare = path.join(root, "origin.git");
  runGit(root, "init", "-q", "--bare", "-b", "main", bare);
  const seed = path.join(root, "seed");
  runGit(root, "clone", "-q", bare, seed);
  configureRepo(seed);
  await commitFile(seed, "a.txt", "one\n", "base");
  runGit(seed, "push", "-q", "origin", "HEAD:main");
  const clone = path.join(root, "clone");
  runGit(root, "clone", "-q", bare, clone);
  configureRepo(clone);
  return { root, bare, seed, clone };
}

test("git skill - status.js", async (t) => {
  await t.test(
    "parsePorcelainV2 reads branch, upstream, entries, renames, conflicts, and stashes",
    () => {
      const raw = [
        "# branch.oid 0123456789abcdef",
        "# branch.head feature",
        "# branch.upstream origin/feature",
        "# branch.ab +2 -1",
        "# stash 3",
        "1 M. N... 100644 100644 100644 aaa bbb staged.txt",
        "1 .M N... 100644 100644 100644 aaa bbb dir/with space.txt",
        "2 R. N... 100644 100644 100644 aaa bbb R100 new.txt",
        "old.txt",
        "u UU N... 100644 100644 100644 100644 a b c conflict.txt",
        "? untracked.txt",
        "",
      ].join("\0");
      const status = parsePorcelainV2(raw);
      assert.strictEqual(status.branch, "feature");
      assert.strictEqual(status.upstream, "origin/feature");
      assert.strictEqual(status.ahead, 2);
      assert.strictEqual(status.behind, 1);
      assert.strictEqual(status.stashes, 3);
      assert.deepStrictEqual(
        status.staged.map((e) => [e.code, e.path, e.from]),
        [
          ["M.", "staged.txt", undefined],
          ["R.", "new.txt", "old.txt"],
        ],
      );
      assert.deepStrictEqual(
        status.unstaged.map((e) => e.path),
        ["dir/with space.txt"],
      );
      assert.deepStrictEqual(status.conflicted, [
        { code: "UU", path: "conflict.txt" },
      ]);
      assert.deepStrictEqual(status.untracked, ["untracked.txt"]);
      assert.strictEqual(status.clean, false);
      const text = formatStatus({ ...status, inProgress: [] });
      assert.match(text, /On branch feature/);
      assert.match(text, /Upstream: origin\/feature \(ahead 2, behind 1/);
      assert.match(text, /R {2}renamed\s+old\.txt -> new\.txt/);
      assert.match(text, /Conflicted \(1\):/);
      assert.match(text, /Stashes: 3/);
    },
  );

  await t.test(
    "formatStatus shows the old name of a rename only in the staged section",
    () => {
      const raw = [
        "# branch.head feature",
        "2 RM N... 100644 100644 100644 aaa bbb R100 new.txt",
        "old.txt",
        "",
      ].join("\0");
      const text = formatStatus({ ...parsePorcelainV2(raw), inProgress: [] });
      assert.match(text, /R {2}renamed\s+old\.txt -> new\.txt/);
      assert.match(text, /M {2}modified\s+new\.txt$/m);
      assert.doesNotMatch(text, /modified\s+old\.txt/);
    },
  );

  await t.test(
    "parsePorcelainV2 handles a detached HEAD and an unborn branch",
    () => {
      const detached = parsePorcelainV2(
        "# branch.oid abc\0# branch.head (detached)\0",
      );
      assert.strictEqual(detached.branch, null);
      assert.match(
        formatStatus({ ...detached, inProgress: [] }),
        /HEAD detached at abc/,
      );
      const unborn = parsePorcelainV2(
        "# branch.oid (initial)\0# branch.head main\0",
      );
      assert.strictEqual(unborn.commit, null);
      assert.strictEqual(unborn.clean, true);
      assert.match(
        formatStatus({ ...unborn, inProgress: [] }),
        /No commits yet\.[\s\S]*Working tree clean\./,
      );
    },
  );

  await t.test("parseStatusArgs rejects unknown options and arguments", () => {
    assert.deepStrictEqual(parseStatusArgs(["--json"]), {
      help: false,
      json: true,
    });
    assert.throws(() => parseStatusArgs(["-s"]), /Unknown option: -s/);
    assert.throws(() => parseStatusArgs(["x"]), /Unexpected argument: x/);
  });

  await t.test(
    "getStatus lists untracked files even when status.showUntrackedFiles is no",
    async () => {
      const dir = await makeRepo();
      try {
        runGit(dir, "commit", "-q", "--allow-empty", "-m", "init");
        runGit(dir, "config", "status.showUntrackedFiles", "no");
        await fs.writeFile(path.join(dir, "new.txt"), "x\n");
        const status = await getStatus({ git: simpleGit(dir) });
        assert.deepStrictEqual(status.untracked, ["new.txt"]);
        assert.strictEqual(status.clean, false);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "reports an upstream whose remote branch was deleted as gone, not up to date",
    async () => {
      const parsed = parsePorcelainV2(
        "# branch.oid abc\0# branch.head fix\0# branch.upstream origin/fix\0",
      );
      assert.strictEqual(parsed.upstreamGone, true);
      assert.match(
        formatStatus({ ...parsed, inProgress: [] }),
        /Upstream: origin\/fix \(gone; the remote branch was deleted\)/,
      );
      assert.doesNotMatch(
        formatStatus({ ...parsed, inProgress: [] }),
        /up to date/,
      );

      const { root, clone } = await makeClonedRepo();
      try {
        runGit(clone, "switch", "-q", "-c", "fix/gone");
        runGit(clone, "push", "-q", "-u", "origin", "fix/gone");
        let status = await getStatus({ git: simpleGit(clone) });
        assert.strictEqual(status.upstreamGone, false);
        assert.match(
          formatStatus(status),
          /Upstream: origin\/fix\/gone \(up to date/,
        );
        runGit(clone, "push", "-q", "origin", "--delete", "fix/gone");
        status = await getStatus({ git: simpleGit(clone) });
        assert.strictEqual(status.upstreamGone, true);
        assert.match(
          formatStatus(status),
          /\(gone; the remote branch was deleted\)/,
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getStatus reports a real repository, including a stopped rebase",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, "f.txt", "feature\n", "feature change");
        await fs.writeFile(path.join(dir, "new.txt"), "x");
        const git = simpleGit(dir);
        const rawCalls = [];
        const recordingGit = new Proxy(git, {
          get: (target, prop) =>
            prop === "raw"
              ? (args) => {
                rawCalls.push(args);
                return target.raw(args);
              }
              : Reflect.get(target, prop),
        });
        let status = await getStatus({ git: recordingGit });
        // status must not take the optional index lock that a concurrent git process may hold
        assert.strictEqual(
          rawCalls.find((args) => args.includes("status"))[0],
          "--no-optional-locks",
        );
        assert.strictEqual(status.branch, "feature");
        assert.deepStrictEqual(status.untracked, ["new.txt"]);
        assert.deepStrictEqual(status.inProgress, []);
        await fs.rm(path.join(dir, "new.txt"));

        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");
        assert.throws(() => runGit(dir, "rebase", "side"), /conflict/i);
        status = await getStatus({ git });
        assert.strictEqual(status.inProgress[0].type, "rebase");
        assert.strictEqual(status.inProgress[0].branch, "feature");
        assert.deepStrictEqual(
          status.conflicted.map((c) => c.path),
          ["f.txt"],
        );
        assert.match(
          formatStatus(status),
          /In progress: rebase of 'feature'.*rebase\.js --continue/,
        );

        const { stdout } = await execFileAsync(
          "node",
          [path.join(SCRIPTS, "status.js"), "--json"],
          { cwd: dir },
        );
        assert.strictEqual(JSON.parse(stdout).inProgress[0].type, "rebase");

        // git records "detached HEAD" rather than a ref when a detached HEAD is rebased
        runGit(dir, "rebase", "--abort");
        runGit(dir, "switch", "-q", "--detach", "feature");
        assert.throws(() => runGit(dir, "rebase", "side"), /conflict/i);
        status = await getStatus({ git });
        assert.strictEqual(status.inProgress[0].type, "rebase");
        assert.strictEqual(status.inProgress[0].branch, null);
        assert.match(
          formatStatus(status),
          /In progress: rebase of a detached HEAD .*rebase\.js --continue/,
        );
        runGit(dir, "rebase", "--abort");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getStatus reports a stopped git am, which also uses rebase-apply",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, "f.txt", "feature\n", "feature change");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        const patch = path.join(dir, "..", `${path.basename(dir)}.patch`);
        await fs.writeFile(
          patch,
          runGit(dir, "format-patch", "-1", "--stdout"),
        );
        try {
          runGit(dir, "switch", "-q", "feature");
          assert.throws(
            () => runGit(dir, "am", patch),
            /patch failed|could not apply|does not apply/i,
          );
          const status = await getStatus({ git: simpleGit(dir) });
          assert.deepStrictEqual(status.inProgress, [
            { type: "am", step: 1, total: 1 },
          ]);
          assert.match(
            formatStatus(status),
            /In progress: am \(patch 1\/1\)\. .*git am --abort/,
          );
        } finally {
          await fs.rm(patch, { force: true });
        }
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getStatus reports a paused cherry-pick sequence after a conflict is committed by hand",
    async () => {
      const dir = await makeRepo("main");
      try {
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "switch", "-q", "-c", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        await commitFile(dir, "g.txt", "g\n", "second side change");
        runGit(dir, "switch", "-q", "main");
        await commitFile(dir, "f.txt", "main\n", "main change");
        assert.throws(
          () => runGit(dir, "cherry-pick", "main..side"),
          /conflict|could not apply/i,
        );
        await fs.writeFile(path.join(dir, "f.txt"), "side\n");
        runGit(dir, "add", "f.txt");
        runGit(dir, "commit", "-q", "--no-edit");
        // CHERRY_PICK_HEAD is gone, but git still has the rest of the sequence queued
        const status = await getStatus({ git: simpleGit(dir) });
        assert.deepStrictEqual(status.inProgress, [{ type: "cherry-pick" }]);

        await fs.writeFile(
          path.join(dir, ".git", "sequencer", "todo"),
          "# comment\nrevert 0123abc msg\n",
        );
        assert.deepStrictEqual(
          (await getStatus({ git: simpleGit(dir) })).inProgress,
          [{ type: "revert" }],
        );

        // `r` is the short form of reword, not revert
        await fs.writeFile(
          path.join(dir, ".git", "sequencer", "todo"),
          "r 0123abc msg\n",
        );
        assert.deepStrictEqual(
          (await getStatus({ git: simpleGit(dir) })).inProgress,
          [{ type: "cherry-pick" }],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});

test("git skill - fetch.js", async (t) => {
  await t.test(
    "parseFetchArgs takes a remote and branches and rejects refspecs",
    () => {
      assert.deepStrictEqual(parseFetchArgs([]), {
        help: false,
        json: false,
        all: false,
        prune: false,
        branches: [],
      });
      const parsed = parseFetchArgs(["origin", "fix/a", "fix/b", "--prune"]);
      assert.strictEqual(parsed.remote, "origin");
      assert.deepStrictEqual(parsed.branches, ["fix/a", "fix/b"]);
      assert.strictEqual(parsed.prune, true);
      assert.throws(() => parseFetchArgs(["origin", "main:main"]), /refspecs/);
      assert.throws(() => parseFetchArgs(["origin", "+main"]), /refspecs/);
      // `tag <name>` is a fetch keyword that writes a local tag ref
      assert.throws(
        () => parseFetchArgs(["origin", "tag", "v1.2.3"]),
        /'tag' is a git fetch keyword/,
      );
      // HEAD and full ref names never create a remote-tracking branch
      assert.throws(
        () => parseFetchArgs(["origin", "HEAD"]),
        /pass the short branch name/,
      );
      assert.throws(
        () => parseFetchArgs(["origin", "refs/heads/main"]),
        /pass the short branch name/,
      );
      assert.strictEqual(
        parseFetchArgs(["origin", "feature/HEAD-fix"]).branches[0],
        "feature/HEAD-fix",
      );
      assert.throws(() => parseFetchArgs(["--all", "origin"]), /--all/);
      assert.throws(() => parseFetchArgs(["--depth=1"]), /Unknown option/);
      assert.throws(() => parseFetchArgs(["-x"]), /Unknown option/);
    },
  );

  await t.test(
    "diffRefs reports new, updated, deleted, and requested-but-unchanged refs",
    () => {
      const before = new Map([
        ["origin/a", "1"],
        ["origin/b", "2"],
        ["origin/c", "3"],
      ]);
      const after = new Map([
        ["origin/a", "1"],
        ["origin/b", "9"],
        ["origin/d", "4"],
      ]);
      assert.deepStrictEqual(diffRefs(before, after, ["origin/a"]), [
        { ref: "origin/a", change: "unchanged", to: "1" },
        { ref: "origin/b", change: "updated", from: "2", to: "9" },
        { ref: "origin/c", change: "deleted", from: "3" },
        { ref: "origin/d", change: "new", to: "4" },
      ]);
    },
  );

  await t.test(
    "fetches a remote or one branch and reports what moved",
    async () => {
      const { root, seed, clone } = await makeClonedRepo();
      try {
        const git = simpleGit(clone);
        let result = await fetchRemote({ git });
        assert.deepStrictEqual(result.changes, []);
        assert.match(formatFetchResult(result), /already up to date/);

        await commitFile(seed, "a.txt", "two\n", "second");
        runGit(
          seed,
          "push",
          "-q",
          "origin",
          "HEAD:main",
          "HEAD:refs/heads/fix/x",
        );
        result = await fetchRemote({
          git,
          remote: "origin",
          branches: ["fix/x"],
        });
        assert.deepStrictEqual(
          result.changes.map((c) => [c.ref, c.change]),
          [["origin/fix/x", "new"]],
        );
        result = await fetchRemote({ git });
        assert.deepStrictEqual(
          result.changes.map((c) => [c.ref, c.change]),
          [["origin/main", "updated"]],
        );

        runGit(seed, "push", "-q", "origin", ":fix/x");
        result = await fetchRemote({ git, prune: true });
        assert.deepStrictEqual(
          result.changes.map((c) => [c.ref, c.change]),
          [["origin/fix/x", "deleted"]],
        );

        await assert.rejects(
          fetchRemote({ git, remote: "nope" }),
          /Remote 'nope' is not configured/,
        );
        await assert.rejects(
          fetchRemote({ git, branches: ["missing"] }),
          /does not exist on 'origin'/,
        );
        await assert.rejects(
          fetchRemote({ git, branches: ["a:b"] }),
          /refspecs/,
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "warns when a requested branch has no remote-tracking ref (narrow fetch refspec)",
    async () => {
      const { root, seed, clone } = await makeClonedRepo();
      try {
        runGit(
          clone,
          "config",
          "remote.origin.fetch",
          "+refs/heads/main:refs/remotes/origin/main",
        );
        runGit(seed, "push", "-q", "origin", "HEAD:refs/heads/fix/narrow");
        const result = await fetchRemote({
          git: simpleGit(clone),
          branches: ["fix/narrow", "main"],
        });
        assert.deepStrictEqual(result.missing, ["origin/fix/narrow"]);
        assert.match(
          formatFetchResult(result),
          /origin\/fix\/narrow was fetched to FETCH_HEAD but has no remote-tracking/,
        );
        assert.doesNotMatch(
          formatFetchResult({ ...result, missing: [] }),
          /FETCH_HEAD/,
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  await t.test("never waits on a credential prompt", async () => {
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = await makeRepo();
    const saved = {
      global: process.env.GIT_CONFIG_GLOBAL,
      nosystem: process.env.GIT_CONFIG_NOSYSTEM,
    };
    try {
      // Keep the developer's credential helpers out of the test
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      runGit(
        dir,
        "remote",
        "add",
        "origin",
        `http://127.0.0.1:${server.address().port}/repo.git`,
      );
      await assert.rejects(
        fetchRemote({ git: simpleGit(dir) }),
        /terminal prompts disabled[\s\S]*never prompts/,
      );
      // --all does not know which remote failed, so the advice must not name only origin
      runGit(
        dir,
        "remote",
        "add",
        "upstream",
        `http://127.0.0.1:${server.address().port}/other.git`,
      );
      await assert.rejects(
        fetchRemote({ git: simpleGit(dir), all: true }),
        /'origin, upstream' needs credentials/,
      );
    } finally {
      for (const [key, value] of [
        ["GIT_CONFIG_GLOBAL", saved.global],
        ["GIT_CONFIG_NOSYSTEM", saved.nosystem],
      ]) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      server.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "explainFetchError tells an output overflow apart from a timeout",
    () => {
      const ctx = { source: "origin", target: "origin", timeoutMs: 120_000 };
      // execFile sets killed on both, since it kills the child when maxBuffer is exceeded
      const overflow = explainFetchError(
        { killed: true, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
        ctx,
      );
      assert.match(overflow.message, /more output than fetch\.js can buffer/);
      assert.doesNotMatch(overflow.message, /timed out/);
      assert.match(
        explainFetchError({ killed: true, signal: "SIGTERM" }, ctx).message,
        /timed out after 120s/,
      );
      assert.match(
        explainFetchError(
          { stderr: "fatal: couldn't find remote ref nope" },
          ctx,
        ).message,
        /does not exist on 'origin'/,
      );
    },
  );

  await t.test(
    "gives up on a fetch that stalls instead of blocking forever",
    async () => {
      const http = await import("node:http");
      // Accept the request and never answer
      const server = http.createServer(() => {});
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const dir = await makeRepo();
      try {
        runGit(
          dir,
          "remote",
          "add",
          "origin",
          `http://127.0.0.1:${server.address().port}/repo.git`,
        );
        await assert.rejects(
          fetchRemote({ git: simpleGit(dir), timeoutMs: 500 }),
          /timed out after 1s/,
        );
      } finally {
        server.closeAllConnections();
        server.close();
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "nonInteractiveEnv runs ssh in batch mode unless the user configured ssh",
    async () => {
      const saved = {
        cmd: process.env.GIT_SSH_COMMAND,
        ssh: process.env.GIT_SSH,
      };
      const gitWith = (value) => ({ getConfig: async () => ({ value }) });
      try {
        delete process.env.GIT_SSH_COMMAND;
        delete process.env.GIT_SSH;
        let env = await nonInteractiveEnv(gitWith(null));
        assert.strictEqual(env.GIT_TERMINAL_PROMPT, "0");
        assert.strictEqual(env.GIT_SSH_COMMAND, "ssh -o BatchMode=yes");
        // core.sshCommand would be overridden by GIT_SSH_COMMAND, so it is left alone
        env = await nonInteractiveEnv(gitWith("ssh -i ~/.ssh/deploy"));
        assert.strictEqual(env.GIT_SSH_COMMAND, undefined);
        process.env.GIT_SSH_COMMAND = "my-ssh";
        env = await nonInteractiveEnv(gitWith(null));
        assert.strictEqual(env.GIT_SSH_COMMAND, "my-ssh");
        delete process.env.GIT_SSH_COMMAND;
        process.env.GIT_SSH = "/usr/bin/plink";
        env = await nonInteractiveEnv(gitWith(null));
        assert.strictEqual(env.GIT_SSH_COMMAND, undefined);
      } finally {
        for (const [key, value] of [
          ["GIT_SSH_COMMAND", saved.cmd],
          ["GIT_SSH", saved.ssh],
        ]) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      }
    },
  );
});

test("git skill - rename-branch.js", async (t) => {
  await t.test(
    "formatRenameResult names the branch to push when it is not checked out",
    () => {
      const base = { oldName: "old", newName: "new", upstream: "origin/old" };
      assert.match(
        formatRenameResult({ ...base, current: true }),
        /Run push\.js -u to publish 'new'/,
      );
      // push.js -u alone would push the checked-out branch instead
      assert.match(
        formatRenameResult({ ...base, current: false }),
        /Run push\.js -u -b new to publish 'new'/,
      );
      assert.strictEqual(
        formatRenameResult({ ...base, upstream: null, current: false }),
        "✅ Renamed branch 'old' to 'new'.",
      );
    },
  );

  await t.test("parseRenameArgs mirrors git branch -m positionals", () => {
    assert.deepStrictEqual(parseRenameArgs(["new"]), {
      help: false,
      newName: "new",
    });
    assert.deepStrictEqual(parseRenameArgs(["old", "new"]), {
      help: false,
      oldName: "old",
      newName: "new",
    });
    assert.throws(() => parseRenameArgs([]), /new branch name is required/);
    assert.throws(
      () => parseRenameArgs(["a", "b", "c"]),
      /Unexpected argument: c/,
    );
    assert.throws(() => parseRenameArgs(["-M", "x"]), /Unknown option: -M/);
  });

  await t.test(
    "isProtectedBranch covers main, master, and the default branch",
    () => {
      assert.strictEqual(isProtectedBranch("main", null), true);
      assert.strictEqual(isProtectedBranch("Master", null), true);
      assert.strictEqual(isProtectedBranch("develop", "develop"), true);
      assert.strictEqual(isProtectedBranch("fix/x", "main"), false);
      assert.strictEqual(
        isProtectedBranch("trunk", ["develop", "trunk"]),
        true,
      );
      assert.strictEqual(isProtectedBranch("fix/x", []), false);
      // Any branch whose last segment is main or master, as push and amend have always refused
      assert.strictEqual(isProtectedBranch("fix/main", null), true);
      assert.strictEqual(isProtectedBranch("Release/MASTER"), true);
      assert.strictEqual(isProtectedBranch("main-fix"), false);
      // Remote default branches compare like main/master: case-insensitive and trimmed
      assert.strictEqual(isProtectedBranch("Develop", ["develop"]), true);
      assert.strictEqual(isProtectedBranch("develop ", "develop"), true);
      assert.strictEqual(isProtectedBranch("develop-x", "develop"), false);
    },
  );

  await t.test(
    "protects the default branch of every remote, not only origin",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "a.txt", "a\n", "base");
        const git = simpleGit(dir);
        assert.deepStrictEqual(await getDefaultBranches(git), []);

        // upstream/HEAD -> develop, my/fork/HEAD -> release (a remote name with a slash); no origin/HEAD.
        for (const [remote, branch] of [
          ["upstream", "develop"],
          ["my/fork", "release"],
        ]) {
          runGit(dir, "update-ref", `refs/remotes/${remote}/${branch}`, "HEAD");
          runGit(
            dir,
            "symbolic-ref",
            `refs/remotes/${remote}/HEAD`,
            `refs/remotes/${remote}/${branch}`,
          );
        }
        assert.deepStrictEqual((await getDefaultBranches(git)).sort(), [
          "develop",
          "release",
        ]);

        runGit(dir, "branch", "develop");
        await assert.rejects(
          renameBranch({ git, oldName: "develop", newName: "x" }),
          /protected branch 'develop'.*default branch \(HEAD\) of a remote/,
        );
        await assert.rejects(
          renameBranch({ git, newName: "release" }),
          /protected name 'release'.*default branch \(HEAD\) of a remote/,
        );
        runGit(dir, "switch", "-q", "develop");
        await assert.rejects(
          startRebase({ gpgSign: false, onto: "feature", cwd: dir }),
          /protected branch 'develop'.*default branch \(HEAD\) of a remote/,
        );
        runGit(dir, "switch", "-q", "feature");

        // origin/HEAD is listed alongside the other remotes' default branches.
        runGit(dir, "update-ref", "refs/remotes/origin/trunk", "HEAD");
        runGit(
          dir,
          "symbolic-ref",
          "refs/remotes/origin/HEAD",
          "refs/remotes/origin/trunk",
        );
        assert.deepStrictEqual((await getDefaultBranches(git)).sort(), [
          "develop",
          "release",
          "trunk",
        ]);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "renames the current or a named branch and never overwrites",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "a.txt", "a\n", "base");
        runGit(dir, "branch", "other");
        runGit(dir, "branch", "main");
        const git = simpleGit(dir);

        const current = await renameBranch({ git, newName: "feature-2" });
        assert.deepStrictEqual(current, {
          oldName: "feature",
          newName: "feature-2",
          upstream: null,
          current: true,
        });
        assert.strictEqual(
          runGit(dir, "branch", "--show-current").trim(),
          "feature-2",
        );

        const named = await renameBranch({
          git,
          oldName: "other",
          newName: "other-2",
        });
        assert.strictEqual(named.current, false);

        await assert.rejects(
          renameBranch({ git, newName: "other-2" }),
          /already exists/,
        );
        await assert.rejects(
          renameBranch({ git, oldName: "main", newName: "x" }),
          /protected branch 'main' is not allowed\.$/,
        );
        await assert.rejects(
          renameBranch({ git, newName: "master" }),
          /protected name 'master'/,
        );
        await assert.rejects(
          renameBranch({ git, oldName: "nope", newName: "x" }),
          /does not exist/,
        );
        await assert.rejects(
          renameBranch({ git, newName: "bad..name" }),
          /Invalid branch name/,
        );
        await assert.rejects(renameBranch({ git, newName: "a:b" }), /refspecs/);

        runGit(dir, "switch", "-q", "--detach");
        await assert.rejects(
          renameBranch({ git, newName: "x" }),
          /HEAD is detached/,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "CLI reports the upstream that still points at the old name",
    async () => {
      const { root, clone } = await makeClonedRepo();
      try {
        runGit(
          clone,
          "switch",
          "-q",
          "-c",
          "fix/old",
          "--track",
          "origin/main",
        );
        const { stdout } = await execFileAsync(
          "node",
          [path.join(SCRIPTS, "rename-branch.js"), "fix/new"],
          {
            cwd: clone,
          },
        );
        assert.match(stdout, /Renamed branch 'fix\/old' to 'fix\/new'/);
        assert.match(stdout, /still tracks 'origin\/main'.*push\.js -u/);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});

test("git skill - rebase.js", async (t) => {
  await t.test("parseRebaseArgs requires one action or one ref", () => {
    assert.deepStrictEqual(parseRebaseArgs(["origin/main", "--fetch"]), {
      help: false,
      json: false,
      action: "start",
      fetch: true,
      gpgSign: true,
      includeStaged: false,
      onto: "origin/main",
    });
    assert.strictEqual(
      parseRebaseArgs(["--continue", "--include-staged"]).includeStaged,
      true,
    );
    assert.throws(
      () => parseRebaseArgs(["--skip", "--include-staged"]),
      /--include-staged only applies to --continue/,
    );
    assert.throws(
      () => parseRebaseArgs(["main", "--include-staged"]),
      /--include-staged only applies to --continue/,
    );
    assert.strictEqual(
      parseRebaseArgs(["main", "--no-gpg-sign"]).gpgSign,
      false,
    );
    assert.throws(
      () => parseRebaseArgs(["--continue", "--no-gpg-sign"]),
      /--no-gpg-sign only applies/,
    );
    assert.strictEqual(parseRebaseArgs(["--continue"]).action, "continue");
    assert.strictEqual(parseRebaseArgs(["--status", "--json"]).json, true);
    assert.throws(() => parseRebaseArgs([]), /rebase onto/);
    assert.throws(() => parseRebaseArgs(["a", "b"]), /Unexpected argument: b/);
    assert.throws(
      () => parseRebaseArgs(["--continue", "--abort"]),
      /Only one of/,
    );
    assert.throws(
      () => parseRebaseArgs(["--continue", "main"]),
      /Unexpected argument: main/,
    );
    assert.throws(
      () => parseRebaseArgs(["--abort", "--fetch"]),
      /--fetch only applies/,
    );
    assert.throws(
      () => parseRebaseArgs(["-i", "main"]),
      /interactive rebase is not supported/,
    );
  });

  /** feature and side both change f.txt after `base`, so rebasing feature onto side conflicts. */
  async function makeDivergedRepo({ conflict = true } = {}) {
    const dir = await makeRepo();
    await commitFile(dir, "f.txt", "base\n", "base");
    runGit(dir, "branch", "side");
    await commitFile(
      dir,
      conflict ? "f.txt" : "g.txt",
      "feature\n",
      "feature change",
    );
    runGit(dir, "switch", "-q", "side");
    await commitFile(dir, "f.txt", "side\n", "side change");
    runGit(dir, "switch", "-q", "feature");
    return dir;
  }

  await t.test("rebases cleanly and reports the commits on top", async () => {
    const dir = await makeDivergedRepo({ conflict: false });
    try {
      const result = await startRebase({
        gpgSign: false,
        onto: "side",
        cwd: dir,
      });
      assert.strictEqual(result.status, "done");
      assert.strictEqual(result.ahead, 1);
      assert.match(
        formatRebaseResult(result),
        /Rebase complete onto 'side' \(1 commit\(s\) on top\)[\s\S]*push\.js -f/,
      );
      assert.strictEqual(
        runGit(dir, "log", "--format=%s", "-1", "HEAD~1").trim(),
        "side change",
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  /** Installs a git hook with the given name and shell body. */
  async function addHook(dir, name, body) {
    const hooks = path.join(dir, ".git", "hooks");
    await fs.mkdir(hooks, { recursive: true });
    await fs.writeFile(path.join(hooks, name), `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
    runGit(dir, "config", "core.hooksPath", hooks);
  }

  /** Installs a pre-rebase hook with the given shell body. */
  async function addPreRebaseHook(dir, body) {
    await addHook(dir, "pre-rebase", body);
  }

  await t.test(
    "settles once git exits even if a hook leaves a process holding the output",
    { timeout: 30_000 },
    async () => {
      const dir = await makeDivergedRepo({ conflict: false });
      try {
        // The background sleep inherits git's output pipes and outlives git by many seconds
        await addHook(dir, "post-rewrite", "sleep 15 &");
        const started = Date.now();
        const result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: dir,
        });
        assert.ok(
          Date.now() - started < 10_000,
          "the finished run waited for the background process",
        );
        assert.strictEqual(result.status, "done");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stops a rebase step that stalls and says how to recover",
    { timeout: 30_000 },
    async () => {
      const dir = await makeDivergedRepo({ conflict: false });
      try {
        // The hook keeps git's output pipes open after git is stopped; the run must not wait for it
        await addPreRebaseHook(dir, "exec sleep 15");
        const started = Date.now();
        const result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: dir,
          timeoutMs: 500,
        });
        assert.ok(
          Date.now() - started < 10_000,
          "the timed-out run waited for the hook",
        );
        assert.strictEqual(result.status, "failed");
        assert.match(
          result.output,
          /git rebase .*timed out after 1s and was stopped\./,
        );
        // The hook stalled before any rebase state existed, so --abort would only fail
        const text = formatRebaseResult(result);
        assert.match(
          text,
          /No rebase is in progress, so there is\nnothing to continue or abort/,
        );
        assert.match(
          text,
          /Only git was stopped: a hook it started may still be running/,
        );
        assert.doesNotMatch(text, /rebase\.js --abort/);
        assert.strictEqual(
          runGit(dir, "log", "--format=%s", "-1").trim(),
          "feature change",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--status names the stopped commit without signature output when log.showSignature is set",
    async () => {
      const dir = await makeDivergedRepo();
      try {
        assert.strictEqual(
          (await startRebase({ gpgSign: false, onto: "side", cwd: dir }))
            .status,
          "conflict",
        );
        // Point REBASE_HEAD at a signed commit and make every signature check print a gpg line
        const fakeGpg = path.join(dir, ".git", "fake-gpg.sh");
        await fs.writeFile(
          fakeGpg,
          '#!/bin/sh\necho "gpg: Signature made FAKE" >&2\nexit 1\n',
          { mode: 0o755 },
        );
        const tree = runGit(dir, "rev-parse", "HEAD^{tree}").trim();
        const signed = execFileSync(
          "git",
          ["hash-object", "-t", "commit", "-w", "--stdin"],
          {
            cwd: dir,
            encoding: "utf8",
            input: [
              `tree ${tree}`,
              "author a <a@example.com> 1 +0000",
              "committer a <a@example.com> 1 +0000",
              "gpgsig -----BEGIN PGP SIGNATURE-----",
              " ",
              " abc",
              " -----END PGP SIGNATURE-----",
              "",
              "signed subject",
              "",
            ].join("\n"),
          },
        ).trim();
        runGit(dir, "update-ref", "REBASE_HEAD", signed);
        runGit(dir, "config", "log.showSignature", "true");
        runGit(dir, "config", "gpg.program", fakeGpg);
        assert.match(
          runGit(dir, "log", "-1", "--format=%s", "REBASE_HEAD"),
          /gpg: Signature made FAKE/,
        );
        const status = await rebaseStatus({ cwd: dir });
        assert.match(status.stoppedAt, /^[0-9a-f]{7,} signed subject$/);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "stops on conflicts, refuses --continue until resolved, then continues without an editor",
    async () => {
      const dir = await makeDivergedRepo();
      try {
        // A failing editor proves that --continue never opens one.
        const editor = process.env.GIT_EDITOR;
        let result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: dir,
        });
        assert.strictEqual(result.status, "conflict");
        assert.deepStrictEqual(result.conflicts, ["f.txt"]);
        assert.match(
          formatRebaseResult(result),
          /Conflicted files \(1\):\n {2}f\.txt[\s\S]*rebase\.js --continue/,
        );
        const status = await rebaseStatus({ cwd: dir });
        assert.strictEqual(status.status, "conflict");
        // --status names the commit the rebase stopped at
        assert.match(status.stoppedAt, /^[0-9a-f]{7,} feature change$/);
        assert.match(
          formatRebaseResult(status),
          /Stopped at: [0-9a-f]{7,} feature change/,
        );

        result = await continueRebase({ cwd: dir });
        assert.strictEqual(result.status, "conflict");
        // git did not run, so the note is not shown as git output
        assert.match(result.note, /not resolved/);
        assert.deepStrictEqual(result.unstaged, []);
        assert.match(
          formatRebaseResult(result),
          /stopped[\s\S]*Conflicts are not resolved yet\./,
        );
        assert.doesNotMatch(formatRebaseResult(result), /--- git output ---/);

        await fs.writeFile(path.join(dir, "f.txt"), "resolved\n");
        runGit(dir, "add", "f.txt");
        process.env.GIT_EDITOR = "false";
        try {
          result = await continueRebase({ cwd: dir });
        } finally {
          if (editor === undefined) {
            delete process.env.GIT_EDITOR;
          } else {
            process.env.GIT_EDITOR = editor;
          }
        }
        assert.strictEqual(result.status, "done");
        assert.strictEqual((await rebaseStatus({ cwd: dir })).status, "idle");
        assert.strictEqual(
          runGit(dir, "log", "--format=%s", "-1").trim(),
          "feature change",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test("aborts a stopped rebase and restores the branch", async () => {
    const dir = await makeDivergedRepo();
    try {
      const before = runGit(dir, "rev-parse", "HEAD").trim();
      await startRebase({ gpgSign: false, onto: "side", cwd: dir });
      const result = await abortRebase({ cwd: dir });
      assert.strictEqual(result.status, "aborted");
      assert.match(formatRebaseResult(result), /back where it was/);
      assert.strictEqual(runGit(dir, "rev-parse", "HEAD").trim(), before);
      await assert.rejects(
        abortRebase({ cwd: dir }),
        /No rebase is in progress/,
      );
      await assert.rejects(
        continueRebase({ cwd: dir }),
        /No rebase is in progress/,
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "reports a failed abort as still in progress, not as a failed start",
    async () => {
      const dir = await makeDivergedRepo();
      try {
        await startRebase({ gpgSign: false, onto: "side", cwd: dir });
        // A leftover index.lock makes git refuse to reset the working tree
        const lock = path.join(dir, ".git", "index.lock");
        await fs.writeFile(lock, "");
        const result = await abortRebase({ cwd: dir });
        await fs.rm(lock);
        assert.strictEqual(result.status, "failed");
        assert.strictEqual(result.action, "abort");
        assert.ok(result.rebase, "the rebase is still in progress");
        const text = formatRebaseResult(result);
        assert.match(text, /Abort failed; the rebase is still in progress/);
        assert.doesNotMatch(text, /No rebase is in progress/);
        assert.strictEqual(
          (await rebaseStatus({ cwd: dir })).status,
          "conflict",
        );
        assert.strictEqual((await abortRebase({ cwd: dir })).status, "aborted");

        // A timed-out abort must not get the "stalled before the rebase began" advice
        const timedOut = formatRebaseResult({
          status: "failed",
          action: "abort",
          conflicts: [],
          rebase: result.rebase,
          output: "git rebase timed out after 600s and was stopped.",
        });
        assert.match(timedOut, /still in progress/);
        assert.doesNotMatch(timedOut, /before the rebase began/);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "unstaged edits to other files block --continue, are never answered with --skip, and survive",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "g.txt", "g\n", "other file");
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, "f.txt", "feature\n", "feature change");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");

        let result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: dir,
        });
        assert.strictEqual(result.status, "conflict");
        await fs.writeFile(path.join(dir, "f.txt"), "resolved\n");
        runGit(dir, "add", "f.txt");
        await fs.writeFile(path.join(dir, "g.txt"), "local edit\n");

        result = await continueRebase({ cwd: dir });
        assert.strictEqual(result.status, "conflict");
        assert.deepStrictEqual(result.conflicts, []);
        assert.deepStrictEqual(result.unstaged, ["g.txt"]);
        const text = formatRebaseResult(result);
        assert.match(
          text,
          /unstaged changes \(1\):\n {2}g\.txt[\s\S]*stage-files\.js/,
        );
        assert.doesNotMatch(text, /Run rebase\.js --skip/);
        assert.deepStrictEqual((await rebaseStatus({ cwd: dir })).unstaged, [
          "g.txt",
        ]);

        await assert.rejects(
          continueRebase({ cwd: dir, skip: true }),
          /--skip would discard uncommitted changes to: g\.txt/,
        );
        assert.strictEqual(
          await fs.readFile(path.join(dir, "g.txt"), "utf8"),
          "local edit\n",
        );
        await abortRebase({ cwd: dir });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--skip guards see edits outside the current directory when diff.relative is set",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "g.txt", "g\n", "other file");
        await fs.mkdir(path.join(dir, "sub"));
        await commitFile(dir, "sub/keep.txt", "k\n", "sub dir");
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, "f.txt", "feature\n", "feature change");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");
        runGit(dir, "config", "diff.relative", "true");

        await startRebase({ gpgSign: false, onto: "side", cwd: dir });
        await fs.writeFile(path.join(dir, "g.txt"), "local edit\n");
        const sub = path.join(dir, "sub");
        assert.deepStrictEqual((await rebaseStatus({ cwd: sub })).conflicts, [
          "../f.txt",
        ]);
        await assert.rejects(
          continueRebase({ cwd: sub, skip: true }),
          /--skip would discard uncommitted changes to: \.\.\/g\.txt/,
        );
        runGit(dir, "add", "g.txt");
        await assert.rejects(
          continueRebase({ cwd: sub, skip: true }),
          /--skip would discard staged changes to files the stopped commit does not touch: \.\.\/g\.txt[\s\S]*rebase\.js --abort, which is always safe/,
        );
        assert.strictEqual(
          await fs.readFile(path.join(dir, "g.txt"), "utf8"),
          "local edit\n",
        );
        await abortRebase({ cwd: dir });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--skip still drops a conflicted commit when no other file has unstaged changes",
    async () => {
      const dir = await makeDivergedRepo();
      try {
        await startRebase({ gpgSign: false, onto: "side", cwd: dir });
        const result = await continueRebase({ cwd: dir, skip: true });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(
          runGit(dir, "log", "--format=%s", "-1").trim(),
          "side change",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "signs rewritten commits by default, and --continue keeps that choice",
    async () => {
      // gpg.program=false (see configureRepo) makes every signing attempt fail
      let dir = await makeDivergedRepo({ conflict: false });
      try {
        let result = await startRebase({ onto: "side", cwd: dir });
        assert.notStrictEqual(result.status, "done");
        assert.match(result.output, /gpg|sign/i);
        // The first pick fails to sign, so git stops with the rebase in progress
        assert.strictEqual(result.status, "conflict");
        const text = formatRebaseResult(result);
        assert.match(text, /Signing the commit failed[\s\S]*--no-gpg-sign/);
        assert.doesNotMatch(text, /No conflicted files remain/);
        await abortRebase({ cwd: dir });
        result = await startRebase({ gpgSign: false, onto: "side", cwd: dir });
        assert.strictEqual(result.status, "done");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }

      dir = await makeDivergedRepo();
      try {
        let result = await startRebase({ onto: "side", cwd: dir });
        assert.strictEqual(result.status, "conflict");
        await fs.writeFile(path.join(dir, "f.txt"), "resolved\n");
        runGit(dir, "add", "f.txt");
        result = await continueRebase({ cwd: dir });
        assert.notStrictEqual(
          result.status,
          "done",
          "--continue signs because the rebase started with signing",
        );
        assert.match(result.output, /gpg|sign/i);
        await abortRebase({ cwd: dir });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--skip refuses staged changes to files the stopped commit does not touch",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "g.txt", "g\n", "other file");
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, "f.txt", "feature\n", "feature change");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");

        await startRebase({ gpgSign: false, onto: "side", cwd: dir });
        await fs.writeFile(path.join(dir, "g.txt"), "staged edit\n");
        runGit(dir, "add", "g.txt");
        await assert.rejects(
          continueRebase({ cwd: dir, skip: true }),
          /--skip would discard staged changes to files the stopped commit does not touch: g\.txt/,
        );
        assert.strictEqual(
          await fs.readFile(path.join(dir, "g.txt"), "utf8"),
          "staged edit\n",
        );

        // Staged changes to the stopped commit's own files are what --skip is meant to drop
        runGit(dir, "reset", "-q", "--", "g.txt");
        runGit(dir, "checkout", "--", "g.txt");
        await fs.writeFile(path.join(dir, "f.txt"), "resolved\n");
        runGit(dir, "add", "f.txt");
        const result = await continueRebase({ cwd: dir, skip: true });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(
          runGit(dir, "log", "--format=%s", "-1").trim(),
          "side change",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--continue refuses staged changes to files the stopped commit does not touch",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "g.txt", "g\n", "other file");
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, "f.txt", "feature\n", "feature change");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");

        await startRebase({ gpgSign: false, onto: "side", cwd: dir });
        await fs.writeFile(path.join(dir, "f.txt"), "resolved\n");
        await fs.writeFile(path.join(dir, "g.txt"), "staged edit\n");
        runGit(dir, "add", "f.txt", "g.txt");
        await assert.rejects(
          continueRebase({ cwd: dir }),
          /--continue would add staged changes to files the stopped commit does not touch to the rebased commit: g\.txt\.[\s\S]*unstage-files\.js[\s\S]*--include-staged/,
        );
        assert.strictEqual(
          (await rebaseStatus({ cwd: dir })).status,
          "conflict",
          "the rebase is still stopped",
        );

        // With --include-staged the edit becomes part of the rebased commit
        const result = await continueRebase({ cwd: dir, includeStaged: true });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(
          runGit(dir, "log", "--format=%s", "-1").trim(),
          "feature change",
        );
        assert.deepStrictEqual(
          runGit(dir, "show", "--name-only", "--format=", "HEAD")
            .split("\n")
            .filter(Boolean)
            .sort(),
          ["f.txt", "g.txt"],
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "files upstream renamed count as part of the stopped commit for --continue and --skip",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "g.txt", "g\n", "other file");
        await fs.mkdir(path.join(dir, "d"));
        await fs.writeFile(path.join(dir, "d", "x.txt"), "a1\na2\na3\na4\n");
        await fs.writeFile(path.join(dir, "f.txt"), "l1\nl2\nl3\nl4\nl5\nl6\n");
        runGit(dir, "add", "f.txt", "d/x.txt");
        await commitFile(dir, "c.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        // feature edits f.txt, adds a file to d/, and changes c.txt in a way that conflicts
        await fs.writeFile(
          path.join(dir, "f.txt"),
          "l1\nl2\nFEATURE\nl4\nl5\nl6\n",
        );
        await fs.writeFile(path.join(dir, "d", "new.txt"), "new\n");
        runGit(dir, "add", "f.txt", "d/new.txt");
        await commitFile(dir, "c.txt", "feature\n", "feature change");
        // side renames f.txt to r.txt and d/ to e/
        runGit(dir, "switch", "-q", "side");
        runGit(dir, "mv", "f.txt", "r.txt");
        runGit(dir, "mv", "d", "e");
        await commitFile(dir, "c.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");

        assert.strictEqual(
          (await startRebase({ gpgSign: false, onto: "side", cwd: dir }))
            .status,
          "conflict",
        );
        await fs.writeFile(path.join(dir, "c.txt"), "resolved\n");
        runGit(dir, "add", "c.txt", "e/new.txt");
        // git staged the commit's edits under the new names: r.txt and e/new.txt
        assert.deepStrictEqual(
          runGit(dir, "diff", "--cached", "--name-only")
            .split("\n")
            .filter(Boolean)
            .sort(),
          ["c.txt", "e/new.txt", "r.txt"],
        );
        // Only a staged edit to an unrelated file counts as outside the commit
        await fs.writeFile(path.join(dir, "g.txt"), "staged edit\n");
        runGit(dir, "add", "g.txt");
        assert.deepStrictEqual(
          await getStagedFilesOutsideStoppedCommit(simpleGit(dir)),
          ["g.txt"],
        );
        runGit(dir, "reset", "-q", "--", "g.txt");
        runGit(dir, "checkout", "--", "g.txt");
        assert.deepStrictEqual(
          await getStagedFilesOutsideStoppedCommit(simpleGit(dir)),
          [],
        );

        const result = await continueRebase({ cwd: dir });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(
          runGit(dir, "show", "HEAD:r.txt"),
          "l1\nl2\nFEATURE\nl4\nl5\nl6\n",
        );
        assert.strictEqual(runGit(dir, "show", "HEAD:e/new.txt"), "new\n");
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "getRenamedStoppedCommitPaths maps file and directory renames",
    async () => {
      const renames = [
        ["R100", "d/x.txt", "e/x.txt"],
        ["R100", "a/b/x.txt", "a/c/x.txt"],
        ["R090", "p/q/old.txt", "s/t/new.txt"],
        ["R100", "f.txt", "r.txt"],
        ["R100", "top.txt", "sub/top.txt"],
      ];
      let args;
      const git = {
        raw: async (a) => {
          args = a;
          return `${renames.flat().join("\0")}\0`;
        },
      };
      const files = [
        "d/new.txt",
        "a/b/m.txt",
        "p/q/n.txt",
        "f.txt",
        "top2.txt",
        "dd/x.txt",
        "top.txt",
      ];
      assert.deepStrictEqual(
        (await getRenamedStoppedCommitPaths(git, files)).sort(),
        ["a/c/m.txt", "e/new.txt", "r.txt", "s/t/n.txt", "sub/top.txt"],
      );
      assert.ok(
        args.includes("REBASE_HEAD^") &&
          args.includes("HEAD") &&
          args.includes("-M"),
      );
      // A root commit has no parent, so there is nothing to map
      const failing = {
        raw: async () => {
          throw new Error("bad revision");
        },
      };
      assert.deepStrictEqual(
        await getRenamedStoppedCommitPaths(failing, ["f.txt"]),
        [],
      );
    },
  );

  await t.test(
    "reports conflicted and unstaged file names with quotes verbatim",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, 'u"g.txt', "g\n", "other file");
        await commitFile(dir, 'c"f.txt', "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, 'c"f.txt', "feature\n", "feature change");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, 'c"f.txt', "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");

        const result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: dir,
        });
        assert.deepStrictEqual(result.conflicts, ['c"f.txt']);
        await fs.writeFile(path.join(dir, 'u"g.txt'), "edit\n");
        assert.deepStrictEqual((await rebaseStatus({ cwd: dir })).unstaged, [
          'u"g.txt',
        ]);
        await abortRebase({ cwd: dir });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "turns off a user rebase.updateRefs so other local branches never move",
    async () => {
      const dir = await makeDivergedRepo({ conflict: false });
      try {
        // 'keep' points at a commit inside the rebased range, which updateRefs would rewrite
        await commitFile(dir, "h.txt", "h\n", "second feature change");
        runGit(dir, "branch", "keep", "HEAD~1");
        const keepBefore = runGit(dir, "rev-parse", "keep").trim();
        runGit(dir, "config", "rebase.updateRefs", "true");
        const result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: dir,
        });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(result.ahead, 2);
        assert.strictEqual(runGit(dir, "rev-parse", "keep").trim(), keepBefore);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "an untracked file in the way of a pick gets move-it advice, then --continue works",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        // The design commit adds n.txt and a later commit removes it, so n.txt can be untracked at HEAD
        await commitFile(dir, "n.txt", "tracked\n", "feat: add design notes");
        runGit(dir, "rm", "-q", "n.txt");
        runGit(dir, "commit", "-q", "--no-gpg-sign", "-m", "remove notes");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "g.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");
        await fs.writeFile(path.join(dir, "n.txt"), "local untracked\n");

        let result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: dir,
        });
        assert.strictEqual(result.status, "conflict");
        const text = formatRebaseResult(result);
        assert.match(
          text,
          /Untracked files are in the way[\s\S]*move or remove them, then run rebase\.js --continue/,
        );
        assert.doesNotMatch(text, /Signing the commit failed|--no-gpg-sign/);

        await fs.rm(path.join(dir, "n.txt"));
        result = await continueRebase({ cwd: dir });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(
          runGit(dir, "log", "--format=%s", "-1", "HEAD~1").trim(),
          "feat: add design notes",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    'formatRebaseResult does not read "sign" inside a commit subject as a signing failure',
    () => {
      const rebase = { branch: "feature", step: 1, total: 2 };
      const out = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
        output: "error: could not apply abc1234... feat: add signup page",
      });
      assert.doesNotMatch(out, /Signing the commit failed/);
      assert.match(out, /No conflicted files remain/);
      for (const output of [
        "error: cannot run gpg: No such file",
        "error: Couldn't load public key /k.pub",
        'error: Load key "/k": invalid format',
      ]) {
        assert.match(
          formatRebaseResult({
            status: "conflict",
            conflicts: [],
            unstaged: [],
            rebase,
            output,
          }),
          /Signing the commit failed/,
          output,
        );
      }
    },
  );

  await t.test(
    "formatRebaseResult explains a stalled step instead of claiming no conflicts remain",
    () => {
      const rebase = { branch: "feature", step: 1, total: 2 };
      const out = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
        output:
          "git rebase --continue timed out after 600s and was stopped. Run rebase.js --status to see where it stopped.",
      });
      assert.match(out, /ran longer than its time limit and was stopped/);
      assert.match(out, /or the remaining commits took that long/);
      assert.match(
        out,
        /Only git was stopped: a hook or other program it\nstarted may still be running/,
      );
      assert.match(out, /rebase\.js --abort/);
      assert.doesNotMatch(out, /No conflicted files remain/);
    },
  );

  await t.test(
    "formatRebaseResult suggests --skip only for a commit with no changes left",
    () => {
      const rebase = { branch: "feature", step: 1, total: 1 };
      const empty = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
        output: "No changes",
      });
      assert.match(empty, /no changes left\. Run rebase\.js --skip/);
      const realEmpty = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
        output:
          "Applying: feat: x\nNo changes - did you forget to use 'git add'?\nIf there is nothing left to stage...",
      });
      assert.match(realEmpty, /no changes left\. Run rebase\.js --skip/);
      // --status has no git output, so it must not claim --continue is all that is left
      const fromStatus = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
      });
      assert.match(
        fromStatus,
        /The output of the command that stopped the rebase says why/,
      );
      // The phrase inside a commit subject is not git saying the commit is empty
      const subject = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
        output:
          "error: could not apply abc1234... fix: no changes to the signup page",
      });
      assert.doesNotMatch(subject, /--skip/);
      assert.match(subject, /No conflicted files remain/);
      const other = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
        output: "error",
      });
      assert.match(other, /Run rebase\.js --continue/);
      assert.doesNotMatch(other, /--skip/);
      const signing = formatRebaseResult({
        status: "conflict",
        conflicts: [],
        unstaged: [],
        rebase,
        output:
          "error: gpg failed to sign the data\nfatal: failed to write commit object",
      });
      assert.match(
        signing,
        /Signing the commit failed\. Fix commit signing[\s\S]*--abort and start again with --no-gpg-sign/,
      );
      assert.doesNotMatch(signing, /No conflicted files remain/);
    },
  );

  await t.test(
    "refuses protected branches, dirty trees, unknown refs, and a second rebase",
    async () => {
      const dir = await makeDivergedRepo();
      try {
        await fs.writeFile(path.join(dir, "f.txt"), "dirty\n");
        await assert.rejects(
          startRebase({ gpgSign: false, onto: "side", cwd: dir }),
          /uncommitted changes/,
        );
        runGit(dir, "checkout", "-q", "--", "f.txt");
        await assert.rejects(
          startRebase({ gpgSign: false, onto: "nope", cwd: dir }),
          /Unknown branch or ref 'nope'/,
        );
        await assert.rejects(
          startRebase({ gpgSign: false, onto: "--root", cwd: dir }),
          /Invalid ref/,
        );
        await assert.rejects(
          startRebase({ gpgSign: false, onto: "side", fetch: true, cwd: dir }),
          /--fetch needs a remote-tracking ref/,
        );

        await startRebase({ gpgSign: false, onto: "side", cwd: dir });
        await assert.rejects(
          startRebase({ gpgSign: false, onto: "side", cwd: dir }),
          /already in progress/,
        );
        await abortRebase({ cwd: dir });

        runGit(dir, "switch", "-q", "-c", "main");
        await assert.rejects(
          startRebase({ gpgSign: false, onto: "side", cwd: dir }),
          /protected branch 'main'/,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--continue and --skip refuse to finish a rebase of a protected branch started elsewhere",
    async () => {
      const dir = await makeDivergedRepo();
      try {
        runGit(dir, "branch", "-m", "main");
        // A plain git rebase, not rebase.js, stops on the conflict
        assert.throws(() =>
          runGit(dir, "-c", "commit.gpgsign=false", "rebase", "side"),
        );
        await fs.writeFile(path.join(dir, "f.txt"), "resolved\n");
        runGit(dir, "add", "f.txt");
        await assert.rejects(
          continueRebase({ cwd: dir }),
          /protected branch 'main'[\s\S]*--abort/,
        );
        await assert.rejects(
          continueRebase({ cwd: dir, skip: true }),
          /protected branch 'main'/,
        );
        // --abort stays available
        await abortRebase({ cwd: dir });
        assert.strictEqual(
          runGit(dir, "log", "-1", "--format=%s").trim(),
          "feature change",
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--fetch updates the remote-tracking ref before rebasing; the CLI exits 1 on conflict",
    async () => {
      const { root, seed, clone } = await makeClonedRepo();
      try {
        runGit(clone, "switch", "-q", "-c", "fix/x");
        await commitFile(clone, "b.txt", "b\n", "fix change");
        await commitFile(seed, "a.txt", "two\n", "upstream change");
        runGit(seed, "push", "-q", "origin", "HEAD:main");

        const result = await startRebase({
          gpgSign: false,
          onto: "origin/main",
          fetch: true,
          cwd: clone,
        });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(
          runGit(clone, "log", "--format=%s", "-1", "HEAD~1").trim(),
          "upstream change",
        );

        await commitFile(clone, "a.txt", "mine\n", "conflicting change");
        await commitFile(seed, "a.txt", "theirs\n", "upstream conflict");
        runGit(seed, "push", "-q", "origin", "HEAD:main");
        await assert.rejects(
          execFileAsync(
            "node",
            [
              path.join(SCRIPTS, "rebase.js"),
              "origin/main",
              "--fetch",
              "--no-gpg-sign",
            ],
            {
              cwd: clone,
            },
          ),
          (err) => {
            assert.strictEqual(err.code, 1);
            assert.match(err.stdout, /stopped[\s\S]*a\.txt/);
            return true;
          },
        );
        const { stdout } = await execFileAsync(
          "node",
          [path.join(SCRIPTS, "rebase.js"), "--abort"],
          { cwd: clone },
        );
        assert.match(stdout, /Rebase aborted/);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "--fetch picks the longest remote name that prefixes the ref",
    async () => {
      const { root, bare, seed, clone } = await makeClonedRepo();
      try {
        // git remote add refuses this pair, but a hand-edited config can hold both
        runGit(
          clone,
          "config",
          "remote.up.url",
          path.join(root, "missing.git"),
        );
        runGit(
          clone,
          "config",
          "remote.up.fetch",
          "+refs/heads/*:refs/remotes/up/*",
        );
        runGit(clone, "config", "remote.up/stream.url", bare);
        runGit(
          clone,
          "config",
          "remote.up/stream.fetch",
          "+refs/heads/*:refs/remotes/up/stream/*",
        );
        runGit(clone, "switch", "-q", "-c", "fix/x");
        await commitFile(clone, "b.txt", "b\n", "fix change");
        await commitFile(seed, "a.txt", "two\n", "upstream change");
        runGit(seed, "push", "-q", "origin", "HEAD:main");

        const result = await startRebase({
          gpgSign: false,
          onto: "up/stream/main",
          fetch: true,
          cwd: clone,
        });
        assert.strictEqual(result.status, "done");
        assert.strictEqual(
          runGit(clone, "log", "--format=%s", "-1", "HEAD~1").trim(),
          "upstream change",
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  await t.test("--fetch never waits on a credential prompt", async () => {
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' });
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dir = await makeRepo();
    const saved = {
      global: process.env.GIT_CONFIG_GLOBAL,
      nosystem: process.env.GIT_CONFIG_NOSYSTEM,
    };
    try {
      // Keep the developer's credential helpers out of the test
      process.env.GIT_CONFIG_GLOBAL = os.devNull;
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      await commitFile(dir, "a.txt", "a\n", "base");
      runGit(
        dir,
        "remote",
        "add",
        "origin",
        `http://127.0.0.1:${server.address().port}/repo.git`,
      );
      await assert.rejects(
        startRebase({
          gpgSign: false,
          onto: "origin/main",
          fetch: true,
          cwd: dir,
        }),
        /terminal prompts disabled[\s\S]*never prompts/,
      );
    } finally {
      for (const [key, value] of [
        ["GIT_CONFIG_GLOBAL", saved.global],
        ["GIT_CONFIG_NOSYSTEM", saved.nosystem],
      ]) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      server.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  await t.test(
    "--fetch refuses a branch the fetch refspec does not cover, or a stale tracking ref",
    async () => {
      const { root, seed, clone } = await makeClonedRepo();
      try {
        runGit(seed, "push", "-q", "origin", "HEAD:other");
        // Narrow the clone's refspec to main only, as a single-branch clone does
        runGit(
          clone,
          "config",
          "remote.origin.fetch",
          "+refs/heads/main:refs/remotes/origin/main",
        );
        runGit(clone, "switch", "-q", "-c", "fix/x");
        await commitFile(clone, "b.txt", "b\n", "fix change");
        const before = runGit(clone, "rev-parse", "HEAD").trim();

        await assert.rejects(
          startRebase({
            gpgSign: false,
            onto: "origin/other",
            fetch: true,
            cwd: clone,
          }),
          /'origin\/other' was fetched to FETCH_HEAD only/,
        );

        // A leftover tracking ref at an older commit must not be rebased onto
        const old = runGit(clone, "rev-parse", "origin/main").trim();
        runGit(clone, "update-ref", "refs/remotes/origin/other", old);
        await commitFile(seed, "a.txt", "two\n", "upstream change");
        runGit(seed, "push", "-q", "origin", "HEAD:other");
        await assert.rejects(
          startRebase({
            gpgSign: false,
            onto: "origin/other",
            fetch: true,
            cwd: clone,
          }),
          /'origin\/other' was not updated by the fetch/,
        );
        assert.strictEqual(runGit(clone, "rev-parse", "HEAD").trim(), before);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "fetchedCommitFor finds the branch on any FETCH_HEAD line",
    () => {
      const a = "a".repeat(40);
      const b = "b".repeat(40);
      // A full `git fetch origin` lists every branch; the requested one need not be first
      const full = [
        `${a}\t\tbranch 'main' of https://example.com/o/r`,
        `${b}\tnot-for-merge\tbranch 'fix/x' of https://example.com/o/r`,
        "",
      ].join("\n");
      assert.strictEqual(fetchedCommitFor(full, "fix/x"), b);
      assert.strictEqual(fetchedCommitFor(full, "main"), a);
      assert.strictEqual(fetchedCommitFor(full, "fix"), null);
      assert.strictEqual(
        fetchedCommitFor(
          `${a}\t\ttag 'main' of https://example.com/o/r\n`,
          "main",
        ),
        null,
      );
      assert.strictEqual(fetchedCommitFor(null, "main"), null);
    },
  );

  await t.test(
    "--fetch explains a FETCH_HEAD that has no entry for the branch",
    async () => {
      const { root, seed, clone } = await makeClonedRepo();
      try {
        runGit(clone, "switch", "-q", "-c", "fix/y");
        await commitFile(clone, "c.txt", "c\n", "fix change");
        await commitFile(seed, "a.txt", "three\n", "upstream change");
        runGit(seed, "push", "-q", "origin", "HEAD:main");
        // A git shim on PATH stands in for a concurrent fetch (an editor's autofetch) that rewrites
        // FETCH_HEAD with another branch right after the script's own fetch
        const realGit = execFileSync("sh", ["-c", "command -v git"], {
          encoding: "utf8",
        }).trim();
        const shimDir = path.join(root, "shim");
        await fs.mkdir(shimDir);
        await fs.writeFile(
          path.join(shimDir, "git"),
          [
            "#!/bin/sh",
            `"${realGit}" "$@"`,
            "status=$?",
            'for a in "$@"; do',
            '  if [ "$a" = fetch ]; then',
            `    printf '%s\\t\\tbranch %s of x\\n' ${"0".repeat(40)} "'other'" > "$("${realGit}" rev-parse --git-path FETCH_HEAD)"`,
            "    break",
            "  fi",
            "done",
            "exit $status",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const savedPath = process.env.PATH;
        const before = runGit(clone, "rev-parse", "HEAD").trim();
        process.env.PATH = `${shimDir}${path.delimiter}${savedPath}`;
        try {
          await assert.rejects(
            startRebase({
              gpgSign: false,
              onto: "origin/main",
              fetch: true,
              cwd: clone,
            }),
            /FETCH_HEAD has no entry for 'origin\/main' after the fetch \(a concurrent fetch/,
          );
        } finally {
          process.env.PATH = savedPath;
        }
        assert.strictEqual(runGit(clone, "rev-parse", "HEAD").trim(), before);
        // Without the competing fetch, the same rebase goes ahead
        const result = await startRebase({
          gpgSign: false,
          onto: "origin/main",
          fetch: true,
          cwd: clone,
        });
        assert.strictEqual(result.status, "done");
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "reports conflicted and unstaged paths relative to the working directory",
    async () => {
      const dir = await makeRepo();
      try {
        await commitFile(dir, "sub/g.txt", "g\n", "other file");
        await commitFile(dir, "f.txt", "base\n", "base");
        runGit(dir, "branch", "side");
        await commitFile(dir, "f.txt", "feature\n", "feature change");
        runGit(dir, "switch", "-q", "side");
        await commitFile(dir, "f.txt", "side\n", "side change");
        runGit(dir, "switch", "-q", "feature");

        const sub = path.join(dir, "sub");
        const result = await startRebase({
          gpgSign: false,
          onto: "side",
          cwd: sub,
        });
        assert.strictEqual(result.status, "conflict");
        assert.deepStrictEqual(result.conflicts, ["../f.txt"]);
        await fs.writeFile(path.join(sub, "g.txt"), "local edit\n");
        const status = await rebaseStatus({ cwd: sub });
        assert.deepStrictEqual(status.conflicts, ["../f.txt"]);
        assert.deepStrictEqual(status.unstaged, ["g.txt"]);
        assert.deepStrictEqual((await rebaseStatus({ cwd: dir })).unstaged, [
          "sub/g.txt",
        ]);
        await assert.rejects(
          continueRebase({ cwd: sub, skip: true }),
          /discard uncommitted changes to: g\.txt/,
        );

        // The printed paths work with stage-files.js from the same directory
        await fs.writeFile(path.join(dir, "f.txt"), "resolved\n");
        await execFileAsync(
          "node",
          [
            path.join(SCRIPTS, "stage-files.js"),
            ...status.conflicts,
            ...status.unstaged,
          ],
          {
            cwd: sub,
          },
        );
        assert.deepStrictEqual(
          (await rebaseStatus({ cwd: sub })).conflicts,
          [],
        );
        await abortRebase({ cwd: dir });
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});

test("git skill - getDefaultBranches tolerates an empty for-each-ref result", async () => {
  assert.deepStrictEqual(
    await getDefaultBranches({ raw: async () => undefined }),
    [],
  );
  assert.deepStrictEqual(await getDefaultBranches({ raw: async () => "" }), []);
});

test("git skill - getDefaultBranches warns and falls back to main/master when refs cannot be read", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (msg) => warnings.push(String(msg)));
  const broken = {
    raw: async () => {
      throw new Error("fatal: bad object refs/remotes/origin/HEAD");
    },
  };
  assert.deepStrictEqual(await getDefaultBranches(broken), []);
  assert.strictEqual(warnings.length, 1);
  assert.match(
    warnings[0],
    /only main\/master are protected: fatal: bad object/,
  );
});

test("git skill - SKILL.md rebase section lists every guard rebase.js enforces", async () => {
  const skillDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const skill = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
  const start = skill.indexOf("**Rebase (");
  const section = skill.slice(start, skill.indexOf("\n- **", start + 1));
  // rebase.js refuses to start during any operation status.js reports
  for (const op of [
    "rebase",
    "`git am`",
    "merge",
    "cherry-pick",
    "revert",
    "bisect",
  ]) {
    assert.ok(section.includes(op), `rebase section should name ${op}`);
  }
  assert.match(section, /`--skip` refuses[^\n]*unstaged changes/);
});

test("git skill - protected-branch wording", async () => {
  // push, amend, rename, rebase, and commit share one policy, so their help and SKILL.md should describe all of it
  const skillDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const rule = /any branch whose\s+last\s+segment is `?main`? or `?master`?/;
  for (const script of ["push.js", "rename-branch.js", "rebase.js"]) {
    const source = await fs.readFile(
      path.join(skillDir, "scripts", script),
      "utf8",
    );
    assert.match(
      source,
      rule,
      `${script} help should describe the full protected-branch rule`,
    );
  }
  const skill = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8");
  for (const heading of [
    "**Rename Branch",
    "**Rebase (",
    "### 6. Create Compliant Commits",
    "### 7. Amend Commit Safely",
    "### 8. Push Branch Safely",
  ]) {
    const start = skill.indexOf(heading);
    assert.ok(start >= 0, heading);
    assert.match(
      skill.slice(start, skill.indexOf("```", start)),
      rule,
      `${heading} should describe the full rule`,
    );
  }
});
