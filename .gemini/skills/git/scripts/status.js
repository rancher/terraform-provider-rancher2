#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { simpleGit } from "simple-git";
import { isMainModule } from "./is-main-module.js";

/**
 * @typedef {object} StatusEntry
 * @property {string} path
 * @property {string} [from] Original path of a rename or copy.
 * @property {string} code Two-letter status code (index, worktree), '.' meaning unchanged.
 */

/**
 * @typedef {object} InProgressOperation
 * @property {'rebase'|'am'|'merge'|'cherry-pick'|'revert'|'bisect'} type
 * @property {string|null} [branch] Branch being rebased; null when a detached HEAD is rebased.
 * @property {string} [onto] Commit the branch is being rebased onto.
 * @property {number} [step] Current rebase step or am patch.
 * @property {number} [total] Total rebase steps or am patches.
 */

/**
 * @typedef {object} RepoStatus
 * @property {string|null} branch Current branch, or null on a detached HEAD.
 * @property {string|null} commit HEAD commit, or null before the first commit.
 * @property {string|null} upstream Upstream branch, if one is configured.
 * @property {boolean} upstreamGone True when the upstream is configured but its remote branch no longer exists.
 * @property {number} ahead Commits on HEAD that are not on the upstream.
 * @property {number} behind Commits on the upstream that are not on HEAD.
 * @property {Array<StatusEntry>} staged
 * @property {Array<StatusEntry>} unstaged
 * @property {Array<StatusEntry>} conflicted
 * @property {Array<string>} untracked
 * @property {number} stashes
 * @property {Array<InProgressOperation>} inProgress
 * @property {boolean} clean True when nothing is staged, unstaged, conflicted, or untracked.
 */

/** Human-readable names for porcelain status letters. */
export const STATUS_NAMES = {
  M: "modified",
  T: "type changed",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  U: "unmerged",
};

/**
 * Parses `git status --porcelain=v2 --branch --show-stash -z` output.
 * @param {string} raw
 * @returns {Omit<RepoStatus, 'inProgress'>}
 */
export function parsePorcelainV2(raw) {
  const status = {
    branch: null,
    commit: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    conflicted: [],
    untracked: [],
    stashes: 0,
    clean: true,
  };
  const records = (raw || "").split("\0");
  let sawAheadBehind = false;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) {
      continue;
    }
    if (record.startsWith("# ")) {
      const [key, ...rest] = record.slice(2).split(" ");
      const value = rest.join(" ");
      if (key === "branch.oid") {
        status.commit = value === "(initial)" ? null : value;
      } else if (key === "branch.head") {
        status.branch = value === "(detached)" ? null : value;
      } else if (key === "branch.upstream") {
        status.upstream = value;
      } else if (key === "branch.ab") {
        sawAheadBehind = true;
        const match = value.match(/^\+(\d+) -(\d+)$/);
        if (match) {
          status.ahead = Number(match[1]);
          status.behind = Number(match[2]);
        }
      } else if (key === "stash") {
        status.stashes = Number(value) || 0;
      }
      continue;
    }
    const type = record[0];
    if (type === "?") {
      status.untracked.push(record.slice(2));
      continue;
    }
    if (type === "u") {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const fields = record.split(" ");
      status.conflicted.push({
        code: fields[1],
        path: fields.slice(10).join(" "),
      });
      continue;
    }
    if (type === "1" || type === "2") {
      // 1 XY sub mH mI mW hH hI path
      // 2 XY sub mH mI mW hH hI Xscore path, followed by a NUL-separated original path
      const fields = record.split(" ");
      const code = fields[1];
      const entry = {
        code,
        path: fields.slice(type === "1" ? 8 : 9).join(" "),
      };
      if (type === "2") {
        entry.from = records[i + 1];
        i++;
      }
      if (code[0] !== ".") {
        status.staged.push(entry);
      }
      if (code[1] !== ".") {
        status.unstaged.push(entry);
      }
    }
  }
  // git prints branch.upstream without branch.ab when the upstream ref no longer exists
  status.upstreamGone = Boolean(status.upstream) && !sawAheadBehind;
  status.clean =
    status.staged.length === 0 &&
    status.unstaged.length === 0 &&
    status.conflicted.length === 0 &&
    status.untracked.length === 0;
  return status;
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function readTrimmed(file) {
  try {
    return (await fs.readFile(file, "utf8")).trim();
  } catch {
    return "";
  }
}

/**
 * Detects a rebase, am, merge, cherry-pick, revert, or bisect that has stopped and is waiting.
 * @param {object} [params]
 * @param {import('simple-git').SimpleGit} [params.git]
 * @returns {Promise<Array<InProgressOperation>>}
 */
export async function getInProgressOperations({ git = simpleGit() } = {}) {
  const gitDir = (await git.raw(["rev-parse", "--absolute-git-dir"])).trim();
  const ops = [];
  for (const dirName of ["rebase-merge", "rebase-apply"]) {
    const dir = path.join(gitDir, dirName);
    if (!(await exists(dir))) {
      continue;
    }
    // rebase-apply without head-name is an interrupted `git am`, not a rebase.
    const headName = await readTrimmed(path.join(dir, "head-name"));
    if (!headName && dirName === "rebase-merge") {
      continue;
    }
    // git writes "detached HEAD" instead of a ref when the rebase started from a detached HEAD
    const branch = headName.startsWith("refs/")
      ? headName.replace(/^refs\/heads\//, "")
      : null;
    const op = headName ? { type: "rebase", branch } : { type: "am" };
    const onto = headName ? await readTrimmed(path.join(dir, "onto")) : "";
    if (onto) {
      op.onto = onto;
    }
    const [stepFile, totalFile] =
      dirName === "rebase-merge" ? ["msgnum", "end"] : ["next", "last"];
    const step = Number(await readTrimmed(path.join(dir, stepFile)));
    const total = Number(await readTrimmed(path.join(dir, totalFile)));
    if (step && total) {
      op.step = step;
      op.total = total;
    }
    ops.push(op);
    break;
  }
  const markers = [
    ["MERGE_HEAD", "merge"],
    ["CHERRY_PICK_HEAD", "cherry-pick"],
    ["REVERT_HEAD", "revert"],
    ["BISECT_LOG", "bisect"],
  ];
  for (const [file, type] of markers) {
    if (await exists(path.join(gitDir, file))) {
      ops.push({ type });
    }
  }
  // A multi-commit cherry-pick or revert keeps .git/sequencer between commits. After a conflict
  // is resolved with a plain `git commit`, CHERRY_PICK_HEAD/REVERT_HEAD are gone but the
  // sequence is still paused, as `git status` reports. The todo list names the operation.
  if (!ops.some((op) => op.type === "cherry-pick" || op.type === "revert")) {
    const todo = await readTrimmed(path.join(gitDir, "sequencer", "todo"));
    const next = todo
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#"));
    if (next) {
      ops.push({ type: /^revert\s/.test(next) ? "revert" : "cherry-pick" });
    }
  }
  return ops;
}

/**
 * Reads the branch, upstream, file, stash, and in-progress operation state of the repository.
 * @param {object} [params]
 * @param {import('simple-git').SimpleGit} [params.git]
 * @returns {Promise<RepoStatus>}
 */
export async function getStatus({ git = simpleGit() } = {}) {
  // --no-optional-locks: do not take the index lock to refresh stat data, so a status call never
  // collides with another git process (an IDE or another agent). --show-stash reports
  // the stash count in porcelain v2 only from git 2.35; older git reports 0 (before 2.12 it rejects it).
  // --untracked-files=normal overrides status.showUntrackedFiles=no, which would hide untracked files
  // and report a dirty tree as clean.
  const raw = await git.raw([
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "--branch",
    "--show-stash",
    "--untracked-files=normal",
    "-z",
  ]);
  const status = parsePorcelainV2(raw);
  status.inProgress = await getInProgressOperations({ git });
  return status;
}

function describeEntry(entry, side) {
  const letter =
    side === "conflict" ? entry.code : entry.code[side === "staged" ? 0 : 1];
  const name =
    side === "conflict" ? "conflict" : STATUS_NAMES[letter] || letter;
  // A worktree change applies to the new name only; the old name no longer exists there.
  const target =
    entry.from && side === "staged"
      ? `${entry.from} -> ${entry.path}`
      : entry.path;
  return `  ${letter.padEnd(2)} ${name.padEnd(12)} ${target}`;
}

/**
 * Names what a rebase is rewriting: the quoted branch, or "a detached HEAD".
 * @param {InProgressOperation} [op]
 * @returns {string}
 */
export function rebaseSubject(op) {
  return op?.branch ? `'${op.branch}'` : "a detached HEAD";
}

/**
 * Describes an in-progress operation and how to continue it.
 * @param {InProgressOperation} op
 * @returns {string}
 */
export function describeOperation(op) {
  if (op.type === "rebase") {
    const progress = op.step ? ` (step ${op.step}/${op.total})` : "";
    const onto = op.onto ? ` onto ${op.onto.slice(0, 12)}` : "";
    return `rebase of ${rebaseSubject(op)}${onto}${progress}. Resolve, stage, then run rebase.js --continue (or --abort).`;
  }
  if (op.type === "am") {
    const progress = op.step ? ` (patch ${op.step}/${op.total})` : "";
    return `am${progress}. Finish it (git am --continue or --skip) or abort it (git am --abort) before starting other history changes.`;
  }
  return `${op.type}. Finish or abort it before starting other history changes.`;
}

/**
 * Formats repository status as human-readable text.
 * @param {RepoStatus} status
 * @returns {string}
 */
export function formatStatus(status) {
  const lines = [];
  if (status.branch) {
    lines.push(`On branch ${status.branch}`);
  } else {
    lines.push(
      `HEAD detached at ${status.commit ? status.commit.slice(0, 12) : "(no commits)"}`,
    );
  }
  if (!status.commit) {
    lines.push("No commits yet.");
  }
  if (status.upstreamGone) {
    lines.push(
      `Upstream: ${status.upstream} (gone; the remote branch was deleted)`,
    );
  } else if (status.upstream) {
    let relation = "up to date";
    if (status.ahead || status.behind) {
      relation = `ahead ${status.ahead}, behind ${status.behind}`;
    }
    lines.push(
      `Upstream: ${status.upstream} (${relation}, as of the last fetch)`,
    );
  } else if (status.branch) {
    lines.push("Upstream: none (push with push.js -u to set one)");
  }
  for (const op of status.inProgress || []) {
    lines.push(`In progress: ${describeOperation(op)}`);
  }
  const sections = [
    ["Conflicted", status.conflicted, "conflict"],
    ["Staged", status.staged, "staged"],
    ["Unstaged", status.unstaged, "unstaged"],
  ];
  for (const [title, entries, side] of sections) {
    if (entries.length > 0) {
      lines.push(`${title} (${entries.length}):`);
      for (const entry of entries) {
        lines.push(describeEntry(entry, side));
      }
    }
  }
  if (status.untracked.length > 0) {
    lines.push(`Untracked (${status.untracked.length}):`);
    for (const file of status.untracked) {
      lines.push(`  ${file}`);
    }
  }
  if (status.stashes > 0) {
    lines.push(`Stashes: ${status.stashes}`);
  }
  if (status.clean) {
    lines.push("Working tree clean.");
  }
  return lines.join("\n");
}

/**
 * Parses CLI arguments for status.js.
 * @param {Array<string>} [args]
 * @returns {{help: boolean, json: boolean}}
 */
export function parseStatusArgs(args = []) {
  const options = { help: false, json: false };
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return options;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: status.js [--json]

Shows the repository state in one call: current branch, upstream with ahead/behind counts,
any rebase, merge, cherry-pick, revert, or bisect in progress, and conflicted, staged,
unstaged, and untracked files, plus the stash count. Use it instead of 'git status'.

Ahead/behind counts compare against the remote-tracking branch as of the last fetch; run
fetch.js first for current numbers.

Options:
      --json    Output the status as JSON
  -h, --help    Show this help message
`);
}

async function main() {
  let options;
  try {
    options = parseStatusArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ Error: ${err.message}\nRun with --help for usage.`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  const status = await getStatus();
  console.log(
    options.json ? JSON.stringify(status, null, 2) : formatStatus(status),
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ Error: ${String(err?.message || err).trim()}`);
    process.exitCode = 1;
  });
}
