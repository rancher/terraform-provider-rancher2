#!/usr/bin/env node
import { simpleGit } from "simple-git";
import {
  checkSpelling,
  getRepoRoot,
  listDiffPaths,
  parseCommitArgs,
  validateCommit,
} from "./commit.js";
import { fileAffectsProduct, resolveProductRoots } from "./product-roots.js";
import { PROTECTED_BRANCHES, pushBranch, validatePushTarget } from "./push.js";
import { isMainModule } from "./is-main-module.js";

/**
 * Parses CLI arguments for amend command.
 * @param {Array<string>} args
 * The amended commit is signed by default; `--no-gpg-sign` opts out.
 * @returns {{message: string, signoff: boolean, resetAuthor: boolean, gpgSign: boolean, push: boolean, remote: string, branch: string, dryRun: boolean, help: boolean,
 *   error?: string}}
 */
export function parseAmendArgs(args) {
  let signoff = true;
  let resetAuthor = false;
  let gpgSign = true;
  let push = false;
  let remote = "origin";
  let branch = "";
  let dryRun = false;
  let help = false;

  const remainingArgs = [];

  // A missing -r/-b value must not silently fall back to the default remote or current branch
  let error = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "-p" || arg === "--push") {
      push = true;
    } else if (arg === "--no-signoff") {
      signoff = false;
    } else if (arg === "-s" || arg === "--signoff") {
      signoff = true;
    } else if (arg === "-S" || arg === "--gpg-sign" || arg === "--gpg") {
      gpgSign = true;
    } else if (arg === "--no-gpg-sign") {
      gpgSign = false;
    } else if (arg === "--reset-author") {
      resetAuthor = true;
    } else if (arg === "-n" || arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "-r" || arg === "--remote") {
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        remote = args[i + 1];
        i++;
      } else {
        error ??= `Option '${arg}' requires a value.`;
      }
    } else if (arg.startsWith("-r=") || arg.startsWith("--remote=")) {
      remote = arg.slice(arg.indexOf("=") + 1);
      if (!remote) {
        error ??= `Option '${arg.slice(0, arg.indexOf("="))}' requires a value.`;
      }
    } else if (arg === "-b" || arg === "--branch") {
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        branch = args[i + 1];
        i++;
      } else {
        error ??= `Option '${arg}' requires a value.`;
      }
    } else if (arg.startsWith("-b=") || arg.startsWith("--branch=")) {
      branch = arg.slice(arg.indexOf("=") + 1);
      if (!branch) {
        error ??= `Option '${arg.slice(0, arg.indexOf("="))}' requires a value.`;
      }
    } else {
      remainingArgs.push(arg);
    }
  }

  const message = parseCommitArgs(remainingArgs);

  const result = {
    message,
    signoff,
    resetAuthor,
    gpgSign,
    push,
    remote,
    branch,
    dryRun,
    help,
  };
  return error ? { ...result, error } : result;
}

/**
 * Amends the latest commit with signature, validates commit message rules, and optionally safe-force-pushes.
 * @param {object} params
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {string} [params.message]
 * @param {boolean} [params.signoff=true]
 * @param {boolean} [params.resetAuthor=false]
 * @param {boolean} [params.gpgSign=true] - Sign the amended commit; false passes --no-gpg-sign
 * @param {boolean} [params.push=false]
 * @param {string} [params.remote='origin']
 * @param {string} [params.branch]
 * @param {boolean} [params.dryRun=false]
 * @param {Function} [params.checkSpellingFn]
 * @param {Function|null} [params.lintCommitFn] - See commit.js validateCommit
 * @returns {Promise<object>}
 */
export async function amendCommit({
  git = simpleGit(),
  message = "",
  signoff = true,
  resetAuthor = false,
  gpgSign = true,
  push = false,
  remote = "origin",
  branch = "",
  dryRun = false,
  checkSpellingFn = checkSpelling,
  lintCommitFn,
} = {}) {
  const currentBranch = (await git.branch()).current;
  if (!currentBranch || currentBranch === "HEAD") {
    throw new Error("Cannot amend on a detached HEAD.");
  }

  const normalizedBranch = currentBranch.toLowerCase().trim();
  const branchLeaf = normalizedBranch.split("/").pop();
  if (
    PROTECTED_BRANCHES.includes(normalizedBranch) ||
    PROTECTED_BRANCHES.includes(branchLeaf) ||
    normalizedBranch.endsWith("/main") ||
    normalizedBranch.endsWith("/master")
  ) {
    throw new Error(
      `Amending commits directly on protected branch '${currentBranch}' is strictly prohibited.`,
    );
  }

  if (branch && branch !== currentBranch) {
    throw new Error(
      `Cannot amend branch '${branch}' while checked out on '${currentBranch}'. Switch to '${branch}' before amending.`,
    );
  }

  const targetBranch = currentBranch;

  if (push) {
    let remotesList;
    try {
      remotesList = await git.getRemotes(true);
    } catch (err) {
      throw new Error(
        `Failed to discover configured git remotes: ${err?.message || err}. Pushes must fail closed when remote configuration cannot be verified.`,
        { cause: err },
      );
    }
    if (!remotesList || remotesList.length === 0) {
      throw new Error(
        "No configured git remotes found. Pushes must target your personal non-rancher fork remote ('origin').",
      );
    }
    validatePushTarget({ remote, branch: targetBranch, remotesList });
  }

  const lastCommitLog = await git.log({ maxCount: 1 });
  if (!lastCommitLog || !lastCommitLog.latest) {
    throw new Error("No commits found in repository to amend.");
  }

  // A new message replaces the old one. Otherwise the full existing message (subject, body,
  // and trailers such as BREAKING CHANGE or Co-authored-by) is validated and kept with
  // --no-edit; simple-git's log `message` field is only the subject line.
  const newMessage = message && message.trim() ? message.trim() : "";
  const commitMessage =
    newMessage ||
    (await git.raw(["log", "-1", "--format=%B"])).replace(/\s+$/, "");

  // The amended commit contains the HEAD commit's changes plus anything staged now, so
  // compare the index with HEAD's parent (or list the whole index for a root commit).
  let diffFiles;
  // simple-git does not reject a failing command with empty stderr (as `-q` produces), so
  // decide on the printed hash rather than on an exception.
  const parentHash = await git
    .raw(["rev-parse", "-q", "--verify", "HEAD~1^{commit}"])
    .catch(() => "");
  if ((parentHash || "").trim()) {
    diffFiles = await listDiffPaths(git, ["--cached", "HEAD~1"]);
  } else {
    const out = await git.raw(["-c", "core.quotepath=false", "ls-files", "-z"]);
    diffFiles = (out || "").split("\0").filter(Boolean);
  }

  const repoRoot = await getRepoRoot(git);
  const { roots, testFileSuffixes } = resolveProductRoots(repoRoot);
  const affectsProduct = diffFiles.some((f) =>
    fileAffectsProduct(f, roots, { testFileSuffixes }),
  );

  const validation = await validateCommit({
    message: commitMessage,
    affectsProduct,
    files: diffFiles,
    checkSpellingFn,
    lintCommitFn,
    repoRoot,
    git,
    productRoots: roots,
  });
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  if (dryRun) {
    return {
      branch: currentBranch,
      commit: lastCommitLog.latest.hash,
      message: commitMessage,
      dryRun: true,
      pushResult: push
        ? {
          remote,
          branch: targetBranch,
          force: true,
          dryRun: true,
          pushed: false,
        }
        : null,
    };
  }

  const commitArgs = ["commit", "--amend"];
  if (signoff) {
    commitArgs.push("-s");
  }
  commitArgs.push(gpgSign ? "-S" : "--no-gpg-sign");
  if (resetAuthor) {
    commitArgs.push("--reset-author");
  }
  commitArgs.push(...(newMessage ? ["-m", newMessage] : ["--no-edit"]));
  await git.raw(commitArgs);
  const result = { commit: (await git.revparse(["HEAD"])).trim() };
  const summary = {
    ...result,
    branch: result.branch || currentBranch,
    message: commitMessage,
  };

  if (push) {
    const pushResult = await pushBranch({
      git,
      remote,
      branch: targetBranch,
      force: true, // --force-with-lease --force-if-includes, see push.js
      dryRun,
    });
    summary.pushResult = pushResult;
  }

  return summary;
}

/**
 * Prints help and usage information for amend.js.
 */
export function printHelp() {
  console.log(`Usage: amend.js [options] [-m <message>]

Safely amends the latest commit with developer signature and Conventional Commit validation.
Optionally force-pushes with '--force-with-lease --force-if-includes' to your personal fork remote.

Options:
  -m, --message <text>   New commit message (if omitted, the full existing message, including body and
                         trailers, is kept with --no-edit)
  -s, --signoff          Ensure commit is signed off with 'Signed-off-by:' (default: true)
  --no-signoff           Disable automatic sign-off
  -S, --gpg-sign         Sign the amended commit (the default; kept for compatibility)
  --no-gpg-sign          Do not sign the amended commit (passes --no-gpg-sign to git explicitly)
  --reset-author         Update commit author identity to match current git user config
  -p, --push             Force-push amended commit to fork remote ('origin') with '--force-with-lease'
                         and '--force-if-includes'
  -r, --remote <remote>  Target remote for push (default: 'origin')
  -b, --branch <branch>  Target branch for push (default: current branch)
  -n, --dry-run          Validate amend and push guardrails without modifying git state
  -h, --help             Show this help message

Guardrails:
  - Amending directly on 'main' or 'master' is strictly prohibited.
  - Pushing amended commits to 'upstream' or canonical rancher repositories is strictly prohibited.
  - Force-pushes use '--force-with-lease --force-if-includes' without fetching first, so remote commits
    that were never integrated locally are not overwritten.
  - The message is validated with 'make lint-commit' (see commit.js --help), with a warned fallback.
`);
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseAmendArgs(args);

  if (parsed.help) {
    printHelp();
    process.exit(0);
  }
  if (parsed.error) {
    console.error(`❌ ${parsed.error}`);
    process.exit(1);
  }

  try {
    const summary = await amendCommit({
      message: parsed.message,
      signoff: parsed.signoff,
      resetAuthor: parsed.resetAuthor,
      gpgSign: parsed.gpgSign,
      push: parsed.push,
      remote: parsed.remote,
      branch: parsed.branch || undefined,
      dryRun: parsed.dryRun,
    });

    const dryRunNotice = summary.dryRun ? " [dry-run]" : "";
    console.log(
      `✅ Commit successfully amended on branch '${summary.branch}'! (${summary.commit})${dryRunNotice}`,
    );

    if (summary.pushResult) {
      console.log(
        `✅ Successfully force-pushed amended commit to remote '${summary.pushResult.remote}' (with --force-with-lease --force-if-includes)${dryRunNotice}!`,
      );
    }
  } catch (err) {
    console.error(`❌ Error: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
