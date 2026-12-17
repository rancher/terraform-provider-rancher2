#!/usr/bin/env node
import { simpleGit } from "simple-git";
import { isMainModule } from "./is-main-module.js";
import {
  assertPlainBranchName,
  getDefaultBranches,
  isProtectedBranch,
  protectedBranchHint,
} from "./push.js";

// The protected-branch policy lives in push.js so rename, rebase, push, and amend agree.
export { getDefaultBranches, isProtectedBranch } from "./push.js";

/**
 * Renames a local branch without ever overwriting an existing one (`git branch -m`, never `-M`).
 * The branch's upstream configuration moves with it; the remote branch is not renamed.
 * @param {object} params
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {string} params.newName
 * @param {string} [params.oldName] Branch to rename (default: the current branch).
 * @returns {Promise<{oldName: string, newName: string, upstream: string|null, current: boolean}>}
 */
export async function renameBranch({
  git = simpleGit(),
  oldName,
  newName,
} = {}) {
  if (!newName) {
    throw new Error("A new branch name is required.");
  }
  assertPlainBranchName(newName);
  if (oldName !== undefined) {
    assertPlainBranchName(oldName);
  }

  const branches = await git.branchLocal();
  const current = branches.detached ? null : branches.current;
  const source = oldName ?? current;
  if (!source) {
    throw new Error(
      "HEAD is detached. Pass the branch to rename: rename-branch.js <old-name> <new-name>.",
    );
  }
  if (!branches.all.includes(source)) {
    throw new Error(`Local branch '${source}' does not exist.`);
  }
  if (source === newName) {
    throw new Error(`Branch is already named '${newName}'.`);
  }
  if (branches.all.includes(newName)) {
    throw new Error(
      `Branch '${newName}' already exists. Pick another name; existing branches are never overwritten.`,
    );
  }

  const defaultBranches = await getDefaultBranches(git);
  if (isProtectedBranch(source, defaultBranches)) {
    throw new Error(
      `Renaming the protected branch '${source}' is not allowed.${protectedBranchHint(source)}`,
    );
  }
  if (isProtectedBranch(newName, defaultBranches)) {
    throw new Error(
      `Renaming a branch to the protected name '${newName}' is not allowed.${protectedBranchHint(newName)}`,
    );
  }

  try {
    await git.raw(["check-ref-format", "--branch", newName]);
  } catch (err) {
    throw new Error(
      `Invalid branch name '${newName}': ${String(err?.message || err).trim()}`,
      { cause: err },
    );
  }

  await git.raw(["branch", "-m", source, newName]);

  let upstream;
  try {
    upstream =
      (
        await git.raw(["rev-parse", "--abbrev-ref", `${newName}@{upstream}`])
      ).trim() || null;
  } catch {
    upstream = null;
  }
  return { oldName: source, newName, upstream, current: source === current };
}

/**
 * Parses CLI arguments for rename-branch.js. One positional renames the current branch,
 * two positionals rename `<old-name>` to `<new-name>`, matching `git branch -m`.
 * @param {Array<string>} [args]
 * @returns {{help: boolean, oldName?: string, newName?: string}}
 */
export function parseRenameArgs(args = []) {
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }
  if (positionals.length === 0) {
    throw new Error("A new branch name is required.");
  }
  if (positionals.length > 2) {
    throw new Error(`Unexpected argument: ${positionals[2]}`);
  }
  if (positionals.length === 1) {
    return { help: false, newName: positionals[0] };
  }
  return { help: false, oldName: positionals[0], newName: positionals[1] };
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: rename-branch.js <new-name>
       rename-branch.js <old-name> <new-name>

Renames a local branch. With one argument the current branch is renamed. Use it instead of
'git branch -m'.

Guardrails:
  - Never overwrites an existing branch (no 'git branch -M').
  - Protected branches cannot be renamed or used as the new name: main, master, any branch whose
    last segment is main or master (fix/main), and the default branch of any remote.
  - Names are checked with 'git check-ref-format --branch'; refspecs are rejected.

The branch keeps its upstream setting, and the branch on the remote keeps its old name.
To publish under the new name, run: push.js -u (add -b <new-name> if the branch is not checked out)
That leaves the old remote branch in place; delete it on GitHub if nothing uses it.

Options:
  -h, --help   Show this help message
`);
}

/**
 * Formats the outcome of renameBranch, including how to publish the branch under its new name.
 * @param {{oldName: string, newName: string, upstream: string|null, current: boolean}} result
 * @returns {string}
 */
export function formatRenameResult(result) {
  const lines = [
    `✅ Renamed branch '${result.oldName}' to '${result.newName}'.`,
  ];
  if (result.upstream) {
    // push.js pushes the checked-out branch unless -b names another one
    const push = result.current
      ? "push.js -u"
      : `push.js -u -b ${result.newName}`;
    lines.push(
      `ℹ️ It still tracks '${result.upstream}'. Run ${push} to publish '${result.newName}' and track it instead.`,
    );
  }
  return lines.join("\n");
}

async function main() {
  let options;
  try {
    options = parseRenameArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ Error: ${err.message}\nRun with --help for usage.`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  console.log(formatRenameResult(await renameBranch(options)));
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ Error: ${String(err?.message || err).trim()}`);
    process.exitCode = 1;
  });
}
