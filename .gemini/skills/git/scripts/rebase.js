#!/usr/bin/env node
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { simpleGit } from "simple-git";
import { fetchRemote, nonInteractiveEnv } from "./fetch.js";
import { isMainModule } from "./is-main-module.js";
import {
  assertPlainBranchName,
  getDefaultBranches,
  isProtectedBranch,
  protectedBranchHint,
} from "./push.js";
import { getInProgressOperations, rebaseSubject } from "./status.js";

/**
 * Longest one rebase command may run before it is stopped (a stalled signing prompt, hook, or LFS
 * download). The limit covers the whole `git rebase` invocation, so every remaining commit.
 */
export const REBASE_TIMEOUT_MS = 10 * 60 * 1000;
/** How long to wait for git's output pipes to close after git exits. */
const EXIT_GRACE_MS = 2000;

/** Most output kept from one git command, so a runaway command cannot exhaust memory. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * Runs a history-changing git command without ever opening an editor. `git rebase --continue`
 * otherwise waits for an editor to confirm the commit message, which hangs an agent.
 * simple-git refuses to set an editor, so this spawns git directly. SSH runs in batch mode
 * (as in fetch.js), so a hook or LFS download that needs a password fails instead of waiting.
 * stdin is /dev/null, so a hook that reads it gets end of input. A command that still stalls (a
 * signing prompt, a stuck hook or download) is stopped once it has run for timeoutMs in total,
 * across all the commits it replays, without waiting for any process it started; the rebase
 * can then be inspected with --status or undone with --abort.
 * Once git exits, the run settles within EXIT_GRACE_MS even if a background process a hook
 * started still holds the output pipes.
 * @param {string} cwd
 * @param {Array<string>} args
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok: boolean, output: string}>}
 */
async function runNonInteractive(cwd, args, timeoutMs = REBASE_TIMEOUT_MS) {
  const baseEnv = await nonInteractiveEnv(simpleGit(cwd));
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let timedOut = false;
    let settled = false;
    let graceTimer = null;
    const child = spawn("git", args, {
      cwd,
      env: {
        ...baseEnv,
        GIT_EDITOR: "true",
        GIT_SEQUENCE_EDITOR: "true",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const collect = (chunk) => {
      if (size < MAX_OUTPUT_BYTES) {
        chunks.push(chunk);
        size += chunk.length;
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        // git already exited; the exit handler's grace timer settles the run
        return;
      }
      timedOut = true;
      child.kill("SIGTERM");
      // A git that ignores SIGTERM is killed outright, so the run still settles.
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, timeoutMs);
    const finish = (ok, prefix = "") => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      const output = Buffer.concat(chunks).toString("utf8").trim();
      resolve({
        ok,
        output: prefix && output ? `${prefix}\n${output}` : prefix || output,
      });
    };
    child.on("error", (err) => finish(false, String(err.message)));
    // A process git started (a hook, gpg) may keep the output pipes open after git is
    // stopped, so a timed-out run settles on exit instead of waiting for the pipes to close.
    child.on("exit", (code) => {
      if (!timedOut) {
        // 'close' normally follows at once; wait briefly for the last output, then stop waiting
        // for a background process (started by a hook) that keeps the pipes open.
        graceTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(code === 0);
        }, EXIT_GRACE_MS);
        return;
      }
      child.stdout.destroy();
      child.stderr.destroy();
      const command = args
        .filter((a, i) => a !== "-c" && args[i - 1] !== "-c")
        .join(" ");
      finish(
        false,
        // The recovery advice depends on whether a rebase was left in progress, so
        // formatRebaseResult adds it once that is known.
        `git ${command} timed out after ${Math.round(timeoutMs / 1000)}s and was stopped.`,
      );
    });
    child.on("close", (code) => finish(code === 0));
  });
}

/**
 * Lists files with unresolved conflicts.
 * @param {import('simple-git').SimpleGit} git
 * @returns {Promise<Array<string>>}
 */
export async function getConflictedFiles(git) {
  const raw = await git.raw([
    "-c",
    "diff.relative=false",
    "diff",
    "--name-only",
    "-z",
    "--diff-filter=U",
  ]);
  return raw.split("\0").filter(Boolean);
}

/**
 * Lists tracked files with unstaged changes that are not conflicted. These block
 * `git rebase --continue`, and `git rebase --skip` would silently discard them.
 * @param {import('simple-git').SimpleGit} git
 * @param {Array<string>} conflicts Conflicted files to leave out.
 * @returns {Promise<Array<string>>}
 */
export async function getUnstagedFiles(git, conflicts) {
  const raw = await git.raw([
    "-c",
    "diff.relative=false",
    "diff",
    "--name-only",
    "-z",
  ]);
  const conflicted = new Set(conflicts);
  return raw
    .split("\0")
    .filter(Boolean)
    .filter((file) => !conflicted.has(file));
}

/**
 * Returns the names `files` (paths the stopped commit touches) have on the rebased branch after
 * renames since the commit's parent. When upstream renamed a file or directory, git applies the
 * commit's edits under the new name, so those paths belong to the commit too. File renames map
 * one path; for directory renames (a renamed file whose trailing path is unchanged, or whose
 * directory changed), every path under the old directory is mapped. This can name more paths
 * than git's own directory rename detection, which only makes the callers' checks less strict.
 * @param {import('simple-git').SimpleGit} git
 * @param {Iterable<string>} files Repository-root-relative paths the stopped commit touches.
 * @returns {Promise<Array<string>>} The new names; empty when the commit has no parent.
 */
export async function getRenamedStoppedCommitPaths(git, files) {
  let raw;
  try {
    raw = await git.raw([
      "-c",
      "diff.relative=false",
      "diff",
      "-M",
      "--name-status",
      "--diff-filter=R",
      "-z",
      "REBASE_HEAD^",
      "HEAD",
      "--",
    ]);
  } catch {
    // A root commit has no parent to compare with
    return [];
  }
  // -z --name-status prints "R<score>\0<old>\0<new>\0" for each rename
  const tokens = raw.split("\0");
  const fileRenames = new Map();
  const dirRenames = new Map();
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const [from, to] = [tokens[i + 1], tokens[i + 2]];
    fileRenames.set(from, [...(fileRenames.get(from) || []), to]);
    const fromParts = from.split("/");
    const toParts = to.split("/");
    let popped = 0;
    while (
      fromParts.length > 1 &&
      toParts.length > 1 &&
      fromParts.at(-1) === toParts.at(-1)
    ) {
      fromParts.pop();
      toParts.pop();
      popped++;
    }
    if (popped === 0) {
      // The file was renamed as well; compare the directories it is in
      fromParts.pop();
      toParts.pop();
    }
    const fromDir = fromParts.join("/");
    const toDir = toParts.join("/");
    if (fromDir && toDir && fromDir !== toDir) {
      dirRenames.set(
        fromDir,
        new Set([...(dirRenames.get(fromDir) || []), toDir]),
      );
    }
  }
  const renamed = new Set();
  for (const file of files) {
    for (const to of fileRenames.get(file) || []) {
      renamed.add(to);
    }
    for (const [fromDir, toDirs] of dirRenames) {
      if (file.startsWith(`${fromDir}/`)) {
        for (const toDir of toDirs) {
          renamed.add(`${toDir}${file.slice(fromDir.length)}`);
        }
      }
    }
  }
  return [...renamed];
}

/**
 * Lists staged files that the commit that stopped the rebase does not touch, counting the new
 * names of files upstream renamed (see getRenamedStoppedCommitPaths) as touched.
 * `git rebase --skip` resets the index and working tree to HEAD, so staged edits to these files
 * would be lost; `git rebase --continue` would fold them into the rebased commit.
 * @param {import('simple-git').SimpleGit} git
 * @returns {Promise<Array<string>>}
 */
export async function getStagedFilesOutsideStoppedCommit(git) {
  const staged = (
    await git.raw([
      "-c",
      "diff.relative=false",
      "diff",
      "--cached",
      "--name-only",
      "-z",
    ])
  )
    .split("\0")
    .filter(Boolean);
  if (staged.length === 0) {
    return staged;
  }
  let inCommit = new Set();
  try {
    const raw = await git.raw([
      "diff-tree",
      "-r",
      "--root",
      "--name-only",
      "--no-commit-id",
      "-z",
      "REBASE_HEAD",
    ]);
    inCommit = new Set(raw.split("\0").filter(Boolean));
  } catch {
    // Without REBASE_HEAD every staged file counts as outside the commit
  }
  for (const file of await getRenamedStoppedCommitPaths(git, [...inCommit])) {
    inCommit.add(file);
  }
  return staged.filter((file) => !inCommit.has(file));
}

/**
 * Rewrites repository-root-relative paths (as printed by `git diff --name-only`) relative to
 * `cwd`, so they can be passed straight to stage-files.js, which resolves paths like `git add`.
 * @param {import('simple-git').SimpleGit} git
 * @param {string} cwd
 * @param {Array<string>} files
 * @returns {Promise<Array<string>>}
 */
export async function toCwdRelative(git, cwd, files) {
  if (files.length === 0) {
    return files;
  }
  const root = (await git.revparse(["--show-toplevel"])).trim();
  // The repository root is reported with symlinks resolved (e.g. /private/var on macOS)
  const base = await fs.realpath(cwd).catch(() => path.resolve(cwd));
  return files.map((file) => path.relative(base, path.join(root, file)) || ".");
}

/**
 * Returns the in-progress rebase, if any.
 * @param {import('simple-git').SimpleGit} git
 * @returns {Promise<import('./status.js').InProgressOperation|undefined>}
 */
async function getRebase(git) {
  return (await getInProgressOperations({ git })).find(
    (op) => op.type === "rebase",
  );
}

/**
 * Lists conflicted and other unstaged files, relative to `cwd`.
 * @param {import('simple-git').SimpleGit} git
 * @param {string} cwd
 * @returns {Promise<{conflicts: Array<string>, unstaged: Array<string>}>}
 */
async function listWorkingFiles(git, cwd) {
  const conflicts = await getConflictedFiles(git);
  const unstaged = await getUnstagedFiles(git, conflicts);
  return {
    conflicts: await toCwdRelative(git, cwd, conflicts),
    unstaged: await toCwdRelative(git, cwd, unstaged),
  };
}

/**
 * Builds the result for a rebase that stopped, finished, or failed.
 * @param {import('simple-git').SimpleGit} git
 * @param {string} cwd
 * @param {{ok: boolean, output: string}} run
 * @param {string} [onto] Ref the branch was rebased onto, for the success summary.
 * @returns {Promise<RebaseResult>}
 */
async function summarize(git, cwd, run, onto) {
  const rebase = await getRebase(git);
  if (rebase) {
    const { conflicts, unstaged } = await listWorkingFiles(git, cwd);
    return {
      status: "conflict",
      conflicts,
      unstaged,
      rebase,
      output: run.output,
    };
  }
  if (!run.ok) {
    return { status: "failed", conflicts: [], output: run.output };
  }
  const result = { status: "done", conflicts: [], output: run.output };
  if (onto) {
    result.ahead = Number(
      (await git.raw(["rev-list", "--count", `${onto}..HEAD`])).trim(),
    );
  }
  return result;
}

/**
 * @typedef {object} RebaseResult
 * @property {'done'|'conflict'|'failed'|'aborted'|'idle'} status
 * @property {Array<string>} conflicts Files with unresolved conflicts.
 * @property {Array<string>} [unstaged] Tracked files with unstaged changes that are not conflicted.
 * @property {import('./status.js').InProgressOperation} [rebase] The rebase that is still in progress.
 * @property {number} [ahead] Commits on the branch on top of the new base, after a finished rebase.
 * @property {string} [output] Output from git.
 * @property {string} [stoppedAt] Short hash and subject of the commit the rebase stopped at (--status only).
 * @property {'abort'} [action] Set on a failed --abort, whose recovery differs from a failed start.
 */

/**
 * Returns the commit FETCH_HEAD records for `branch`, or null when it has no line for it. Every
 * line is searched, not just the first: a concurrent `git fetch <remote>` (an IDE's autofetch) can
 * rewrite FETCH_HEAD with every branch of the remote between this script's fetch and the check.
 * @param {string|null} fetchHead FETCH_HEAD contents (`<oid>\t[not-for-merge]\tbranch 'x' of <url>`).
 * @param {string} branch Branch name on the remote.
 * @returns {string|null}
 */
export function fetchedCommitFor(fetchHead, branch) {
  for (const line of (fetchHead || "").split("\n")) {
    const [oid, , description = ""] = line.split("\t");
    if (
      /^[0-9a-f]{40,64}$/.test(oid || "") &&
      description.startsWith(`branch '${branch}' of `)
    ) {
      return oid;
    }
  }
  return null;
}

/**
 * Rebases the current branch onto `onto` without interactive editing.
 * @param {object} params
 * @param {string} params.onto Branch, remote-tracking branch, tag, or commit to rebase onto.
 * @param {boolean} [params.fetch] Fetch `onto` from its remote first (`onto` must be `<remote>/<branch>`).
 * @param {boolean} [params.gpgSign=true] Sign the rewritten commits, like commit.js. git remembers the
 *   choice for --continue and --skip.
 * @param {string} [params.cwd]
 * @param {number} [params.timeoutMs] How long the whole rebase command, with every commit it replays, may
 *   run before it is stopped (default 10 minutes).
 * @returns {Promise<RebaseResult>}
 */
export async function startRebase({
  onto,
  fetch = false,
  gpgSign = true,
  cwd = process.cwd(),
  timeoutMs,
} = {}) {
  if (!onto) {
    throw new Error(
      "Pass the branch or ref to rebase onto, e.g. rebase.js origin/main --fetch.",
    );
  }
  if (onto.startsWith("-")) {
    throw new Error(`Invalid ref '${onto}'.`);
  }
  const git = simpleGit(cwd);

  const ops = await getInProgressOperations({ git });
  if (ops.length > 0) {
    throw new Error(
      `A ${ops[0].type} is already in progress. Use rebase.js --status, --continue, or --abort, or finish the ${ops[0].type} first.`,
    );
  }
  const branches = await git.branchLocal();
  if (branches.detached || !branches.current) {
    throw new Error(
      "HEAD is detached. Switch to the branch you want to rebase first (switch-branch.js).",
    );
  }
  const branch = branches.current;
  if (isProtectedBranch(branch, await getDefaultBranches(git))) {
    throw new Error(
      `Rebasing the protected branch '${branch}' is not allowed. Switch to a feature branch first.${protectedBranchHint(branch)}`,
    );
  }
  const dirty = await git.raw([
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
  if (dirty.trim()) {
    throw new Error(
      "The working tree has uncommitted changes to tracked files. Commit them (commit.js) or unstage and revert them before rebasing.",
    );
  }

  if (fetch) {
    const remotes = (await git.getRemotes()).map((r) => r.name);
    // `git remote add` refuses a name that is a subset of another (my vs my/fork), but a
    // hand-edited config can hold both, so prefer the longest matching remote
    const remote = remotes
      .filter((r) => onto.startsWith(`${r}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!remote) {
      throw new Error(
        `--fetch needs a remote-tracking ref such as origin/main; '${onto}' does not start with a remote.`,
      );
    }
    const remoteBranch = onto.slice(remote.length + 1);
    if (!remoteBranch) {
      throw new Error(`Invalid remote branch '${onto}'.`);
    }
    assertPlainBranchName(remoteBranch);
    // fetchRemote never waits on a credential prompt and reports refs a narrow refspec left out
    const { missing } = await fetchRemote({
      git,
      remote,
      branches: [remoteBranch],
    });
    if (missing.length > 0) {
      throw new Error(
        `'${onto}' was fetched to FETCH_HEAD only (the remote's fetch refspec does not cover it), so there is no up-to-date remote-tracking ref to rebase onto.`,
      );
    }
    // A stale remote-tracking ref can survive a fetch that only wrote FETCH_HEAD. git always
    // writes FETCH_HEAD here: no config turns it off (`fetch.writeFetchHead` is not a git
    // setting, and git 2.56 still writes the file with it set to false), only the
    // --no-write-fetch-head option does, which fetchRemote never passes.
    const fetchHeadPath = path.resolve(
      cwd,
      (await git.raw(["rev-parse", "--git-path", "FETCH_HEAD"])).trim(),
    );
    const fetchHead = await fs.readFile(fetchHeadPath, "utf8").catch((err) => {
      if (err.code === "ENOENT") {
        return null;
      }
      throw err;
    });
    const fetched = fetchedCommitFor(fetchHead, remoteBranch);
    if (!fetched) {
      throw new Error(
        `FETCH_HEAD has no entry for '${onto}' after the fetch (a concurrent fetch, such as an editor's autofetch, may have replaced it), so the rebase was not started. Run it again.`,
      );
    }
    let tracking;
    try {
      tracking = (
        await git.raw(["rev-parse", "--verify", `${onto}^{commit}`])
      ).trim();
    } catch {
      tracking = "";
    }
    if (fetched !== tracking) {
      throw new Error(
        `'${onto}' was not updated by the fetch (it points at an older commit than the remote), so the rebase was not started.`,
      );
    }
  }

  try {
    // `onto` was checked not to start with '-' above; older git does not accept --end-of-options here
    await git.raw(["rev-parse", "--verify", `${onto}^{commit}`]);
  } catch {
    throw new Error(
      `Unknown branch or ref '${onto}'. Run fetch.js first if it is a remote branch.`,
    );
  }

  // Rewritten commits are new commits, so sign them the same way commit.js does. A user's
  // rebase.updateRefs=true would also move other local branches (possibly a protected one)
  // that point into the rebased commits, so it is turned off; older git ignores the setting.
  const run = await runNonInteractive(
    cwd,
    [
      "-c",
      "rebase.updateRefs=false",
      "rebase",
      "--no-autostash",
      gpgSign ? "--gpg-sign" : "--no-gpg-sign",
      onto,
    ],
    timeoutMs,
  );
  return { ...(await summarize(git, cwd, run, onto)), branch, onto };
}

/**
 * Continues a stopped rebase after conflicts were resolved and staged.
 * @param {object} [params]
 * @param {string} [params.cwd]
 * @param {boolean} [params.skip] Drop the commit that stopped the rebase instead of continuing with it.
 * @param {boolean} [params.includeStaged] Let --continue add staged changes to files the stopped
 *   commit does not touch to the rebased commit (for a conflict resolution that needs them).
 * @returns {Promise<RebaseResult>}
 */
export async function continueRebase({
  cwd = process.cwd(),
  skip = false,
  includeStaged = false,
} = {}) {
  const git = simpleGit(cwd);
  const rebase = await getRebase(git);
  if (!rebase) {
    throw new Error("No rebase is in progress.");
  }
  // A rebase of a protected branch started outside this script must not be finished by it either
  if (
    rebase.branch &&
    isProtectedBranch(rebase.branch, await getDefaultBranches(git))
  ) {
    throw new Error(
      `Rebasing the protected branch '${rebase.branch}' is not allowed. Run rebase.js --abort to restore it.${protectedBranchHint(rebase.branch)}`,
    );
  }
  if (!skip) {
    const conflicts = await getConflictedFiles(git);
    if (conflicts.length > 0) {
      return {
        status: "conflict",
        conflicts: await toCwdRelative(git, cwd, conflicts),
        // Same shape as the other conflict results: unstaged files also block --continue
        unstaged: (await listWorkingFiles(git, cwd)).unstaged,
        rebase,
        // git did not run, so this is a note rather than git output
        note: "Conflicts are not resolved yet.",
      };
    }
    // git rebase --continue commits everything staged into the rebased commit, so staged edits
    // to other files would silently become part of it
    if (!includeStaged) {
      const stagedElsewhere = await toCwdRelative(
        git,
        cwd,
        await getStagedFilesOutsideStoppedCommit(git),
      );
      if (stagedElsewhere.length > 0) {
        throw new Error(
          `--continue would add staged changes to files the stopped commit does not touch to the rebased commit: ${stagedElsewhere.join(", ")}. Unstage them (unstage-files.js) and commit them after the rebase, or run rebase.js --continue --include-staged if resolving the conflict needs them.`,
        );
      }
    }
  } else {
    // git rebase --skip resets the index and working tree, which would silently lose edits to
    // other files, whether they are unstaged or staged
    const { unstaged } = await listWorkingFiles(git, cwd);
    if (unstaged.length > 0) {
      throw new Error(
        `--skip would discard uncommitted changes to: ${unstaged.join(", ")}. Stage or revert them first.`,
      );
    }
    const stagedElsewhere = await toCwdRelative(
      git,
      cwd,
      await getStagedFilesOutsideStoppedCommit(git),
    );
    if (stagedElsewhere.length > 0) {
      throw new Error(
        `--skip would discard staged changes to files the stopped commit does not touch: ${stagedElsewhere.join(", ")}. Commit them after the rebase, or unstage and revert them first. If you are unsure, run rebase.js --abort, which is always safe.`,
      );
    }
  }
  const run = await runNonInteractive(cwd, [
    "rebase",
    skip ? "--skip" : "--continue",
  ]);
  return summarize(git, cwd, run);
}

/**
 * Aborts a rebase and returns the branch to where it was before the rebase started.
 * @param {object} [params]
 * @param {string} [params.cwd]
 * @returns {Promise<RebaseResult>}
 */
export async function abortRebase({ cwd = process.cwd() } = {}) {
  const git = simpleGit(cwd);
  const rebase = await getRebase(git);
  if (!rebase) {
    throw new Error("No rebase is in progress.");
  }
  const run = await runNonInteractive(cwd, ["rebase", "--abort"]);
  if (!run.ok) {
    // Unlike a failed start, a failed abort usually leaves the rebase in progress
    const stillInProgress = await getRebase(git);
    return {
      status: "failed",
      action: "abort",
      conflicts: [],
      ...(stillInProgress ? { rebase: stillInProgress } : {}),
      output: run.output,
    };
  }
  return { status: "aborted", conflicts: [], rebase, output: run.output };
}

/**
 * Reports whether a rebase is in progress and which files still conflict.
 * @param {object} [params]
 * @param {string} [params.cwd]
 * @returns {Promise<RebaseResult>}
 */
export async function rebaseStatus({ cwd = process.cwd() } = {}) {
  const git = simpleGit(cwd);
  const rebase = await getRebase(git);
  if (!rebase) {
    return { status: "idle", conflicts: [] };
  }
  const { conflicts, unstaged } = await listWorkingFiles(git, cwd);
  const result = { status: "conflict", conflicts, unstaged, rebase };
  // The command that stopped the rebase printed why; --status can only name the commit
  try {
    const stoppedAt = (
      await git.raw([
        "log",
        "-1",
        "--no-show-signature",
        "--format=%h %s",
        "REBASE_HEAD",
        "--",
      ])
    ).trim();
    if (stoppedAt) {
      result.stoppedAt = stoppedAt;
    }
  } catch {
    // No REBASE_HEAD, e.g. the rebase stopped on an exec or break line
  }
  return result;
}

/**
 * Formats a rebase result with the next step to take.
 * @param {RebaseResult & {branch?: string, onto?: string}} result
 * @returns {string}
 */
export function formatRebaseResult(result) {
  const lines = [];
  if (result.status === "done") {
    const target = result.onto ? ` onto '${result.onto}'` : "";
    const ahead =
      result.ahead !== undefined ? ` (${result.ahead} commit(s) on top)` : "";
    lines.push(`✅ Rebase complete${target}${ahead}.`);
    lines.push(
      "ℹ️ History was rewritten. If the branch was already pushed, publish it with push.js -f.",
    );
  } else if (result.status === "aborted") {
    lines.push(
      `✅ Rebase aborted. The rebase of ${rebaseSubject(result.rebase)} was undone; it is back where it was before.`,
    );
  } else if (result.status === "idle") {
    lines.push("No rebase is in progress.");
  } else if (result.status === "conflict") {
    const step = result.rebase?.step
      ? ` at step ${result.rebase.step}/${result.rebase.total}`
      : "";
    lines.push(`⚠️ Rebase of ${rebaseSubject(result.rebase)} stopped${step}.`);
    if (result.note) {
      lines.push(result.note);
    }
    if (result.stoppedAt) {
      lines.push(`Stopped at: ${result.stoppedAt}`);
    }
    if (result.conflicts.length > 0) {
      lines.push(`Conflicted files (${result.conflicts.length}):`);
      for (const file of result.conflicts) {
        lines.push(`  ${file}`);
      }
      lines.push(
        "Next: edit each file to remove the conflict markers, stage it with stage-files.js,",
      );
      lines.push(
        "then run rebase.js --continue. To give up, run rebase.js --abort.",
      );
    } else if (result.unstaged?.length > 0) {
      lines.push(`Files with unstaged changes (${result.unstaged.length}):`);
      for (const file of result.unstaged) {
        lines.push(`  ${file}`);
      }
      lines.push(
        "Next: stage them with stage-files.js if they belong to this commit, or revert them,",
      );
      lines.push(
        "then run rebase.js --continue. Do not use --skip: it would discard these changes.",
      );
    } else if (
      /untracked working tree files would be overwritten/i.test(
        result.output || "",
      )
    ) {
      // git puts the pick back on the todo list, so --continue retries it once the files are gone
      lines.push(
        "Untracked files are in the way of this commit (listed in the git output below).",
      );
      lines.push(
        "Next: move or remove them, then run rebase.js --continue. To give up, run rebase.js --abort.",
      );
    } else if (
      /gpg failed to sign|failed to sign the data|error: (?:cannot run gpg|couldn't load public key|load key)/i.test(
        result.output || "",
      )
    ) {
      // --continue keeps the signing choice, so it would fail the same way again
      lines.push(
        "Signing the commit failed. Fix commit signing and run rebase.js --continue,",
      );
      lines.push(
        "or run rebase.js --abort and start again with --no-gpg-sign.",
      );
    } else if (
      /timed out after \d+s and was stopped/.test(result.output || "")
    ) {
      // --continue would run the same stalled step again
      lines.push(
        "The rebase command ran longer than its time limit and was stopped (see the git output below):",
      );
      lines.push(
        "a hook or signing prompt may have waited for input, or the remaining commits took that long.",
      );
      lines.push("Only git was stopped: a hook or other program it");
      lines.push(
        "started may still be running, so wait for it to exit (a leftover .git/index.lock means it",
      );
      lines.push(
        "has not). Fix the cause, then run rebase.js --continue, or run rebase.js --abort to give up.",
      );
    } else if (
      /^(?:No changes\b|nothing to commit\b)/im.test(result.output || "")
    ) {
      // Anchored to a line start: git prints these as their own lines ("No changes - did you
      // forget to use 'git add'?"), while a commit subject such as "fix: no changes to X"
      // follows a hash and must not trigger the --skip advice.
      lines.push(
        "The commit has no changes left. Run rebase.js --skip to drop it, or --abort to give up.",
      );
    } else if (!result.output) {
      // --status has no git output, so it cannot tell why the rebase stopped
      lines.push(
        "No conflicted files remain. The output of the command that stopped the rebase says why (for",
      );
      lines.push(
        "example a signing failure or a stalled hook). Once that is fixed, run rebase.js --continue,",
      );
      lines.push("or run rebase.js --abort to give up.");
    } else {
      lines.push(
        "No conflicted files remain. Run rebase.js --continue, or --abort to give up.",
      );
    }
  } else if (result.action === "abort") {
    if (result.rebase) {
      lines.push(
        "❌ Abort failed; the rebase is still in progress (see the git output below). Fix the cause,",
      );
      lines.push(
        "check the state with rebase.js --status, then run rebase.js --abort again.",
      );
    } else {
      lines.push(
        "❌ Abort failed, but no rebase is in progress any more. Check the branch with status.js.",
      );
    }
  } else if (/timed out after \d+s and was stopped/.test(result.output || "")) {
    lines.push(
      "❌ Rebase failed: a step stalled and was stopped before the rebase began (see the git output",
    );
    lines.push(
      "below), for example a pre-rebase hook waiting for input. No rebase is in progress, so there is",
    );
    lines.push(
      "nothing to continue or abort. Only git was stopped: a hook it started may still be running,",
    );
    lines.push(
      "so wait for it to exit. Fix the cause and run the rebase again.",
    );
  } else {
    lines.push("❌ Rebase failed.");
  }
  if (
    result.status === "failed" ||
    (result.status === "conflict" && result.output)
  ) {
    const output = (result.output || "")
      .split("\n")
      .filter((line) => !line.startsWith("hint:"))
      .join("\n")
      .trim();
    if (output) {
      lines.push("", "--- git output ---", output);
    }
  }
  return lines.join("\n");
}

/**
 * Parses CLI arguments for rebase.js.
 * @param {Array<string>} [args]
 * @returns {{help: boolean, json: boolean, action: 'start'|'continue'|'skip'|'abort'|'status', fetch: boolean,
 *   gpgSign: boolean, includeStaged: boolean, onto?: string}}
 */
export function parseRebaseArgs(args = []) {
  const options = {
    help: false,
    json: false,
    action: "start",
    fetch: false,
    gpgSign: true,
    includeStaged: false,
  };
  const actions = [];
  const positionals = [];
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--fetch") {
      options.fetch = true;
    } else if (arg === "--no-gpg-sign") {
      options.gpgSign = false;
    } else if (arg === "--include-staged") {
      options.includeStaged = true;
    } else if (["--continue", "--skip", "--abort", "--status"].includes(arg)) {
      actions.push(arg.slice(2));
    } else if (arg.startsWith("-")) {
      throw new Error(
        `Unknown option: ${arg}${arg === "-i" || arg === "--interactive" ? " (interactive rebase is not supported)" : ""}`,
      );
    } else {
      positionals.push(arg);
    }
  }
  if (actions.length > 1) {
    throw new Error(
      `Only one of --continue, --skip, --abort, or --status may be given.`,
    );
  }
  if (options.includeStaged && actions[0] !== "continue") {
    throw new Error("--include-staged only applies to --continue.");
  }
  if (actions.length === 1) {
    options.action = actions[0];
    if (positionals.length > 0) {
      throw new Error(`Unexpected argument: ${positionals[0]}`);
    }
    if (options.fetch) {
      throw new Error(`--fetch only applies when starting a rebase.`);
    }
    if (!options.gpgSign) {
      throw new Error(
        `--no-gpg-sign only applies when starting a rebase; --continue and --skip keep that choice.`,
      );
    }
    return options;
  }
  if (positionals.length === 0) {
    throw new Error(
      "Pass the branch or ref to rebase onto, e.g. rebase.js origin/main --fetch.",
    );
  }
  if (positionals.length > 1) {
    throw new Error(`Unexpected argument: ${positionals[1]}`);
  }
  options.onto = positionals[0];
  return options;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: rebase.js <onto> [--fetch] [--no-gpg-sign] [--json]
       rebase.js --continue [--include-staged] | --skip | --abort | --status [--json]

Rebases the current branch onto another branch or commit, non-interactively. Never opens an
editor. Use it instead of 'git rebase'.

Arguments:
  onto            Branch, remote-tracking branch (origin/main), tag, or commit

Options:
      --fetch     Fetch <onto> from its remote first; <onto> must look like <remote>/<branch>
      --no-gpg-sign
                  Do not sign the rewritten commits (they are signed by default, like commit.js);
                  --continue and --skip keep the choice made when the rebase started
      --continue  Continue after resolving conflicts and staging the files (stage-files.js);
                  refuses while files the stopped commit does not touch have staged changes,
                  which would become part of the rebased commit
      --include-staged
                  With --continue, include those staged changes in the rebased commit
      --skip      Drop the commit that stopped the rebase and continue; discards its changes and
                  refuses to run while other tracked files have unstaged changes, or while files
                  the stopped commit does not touch have staged changes
      --abort     Stop the rebase and restore the branch to its state before the rebase
      --status    Show whether a rebase is in progress and which files still conflict
      --json      Output the result as JSON
  -h, --help      Show this help message

Guardrails:
  - Refuses to start on a detached HEAD or a protected branch: main, master, any branch whose last
    segment is main or master (fix/main), and the default branch of any remote.
  - Refuses to start with uncommitted changes to tracked files or another operation in progress.
  - Interactive rebase (-i) is not supported.

Exit codes: 0 when the rebase finished, was aborted, or --status ran; 1 when it stopped on
conflicts or failed. On conflicts the conflicted files and next steps are printed.

Examples:
  node ./scripts/rebase.js origin/main --fetch
  node ./scripts/rebase.js origin/fix/other-branch --fetch
  node ./scripts/rebase.js --continue

After rewriting a pushed branch, publish it with push.js -f (force-with-lease).
`);
}

async function main() {
  let options;
  try {
    options = parseRebaseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ Error: ${err.message}\nRun with --help for usage.`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  let result;
  if (options.action === "start") {
    result = await startRebase({
      onto: options.onto,
      fetch: options.fetch,
      gpgSign: options.gpgSign,
    });
  } else if (options.action === "continue" || options.action === "skip") {
    result = await continueRebase({
      skip: options.action === "skip",
      includeStaged: options.includeStaged,
    });
  } else if (options.action === "abort") {
    result = await abortRebase();
  } else {
    result = await rebaseStatus();
  }
  console.log(
    options.json ? JSON.stringify(result, null, 2) : formatRebaseResult(result),
  );
  if (
    result.status === "failed" ||
    (result.status === "conflict" && options.action !== "status")
  ) {
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ Error: ${String(err?.message || err).trim()}`);
    process.exitCode = 1;
  });
}
