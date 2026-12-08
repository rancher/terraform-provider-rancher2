#!/usr/bin/env node
import { simpleGit } from "simple-git";
import {
  checkSpelling,
  fileAffectsProduct,
  getProductRoots,
  getRepoRoot,
  parseCommitArgs,
  validateCommit,
} from "./commit.js";
import { PROTECTED_BRANCHES, pushBranch, validatePushTarget } from "./push.js";

/**
 * Parses CLI arguments for amend command.
 * @param {Array<string>} args
 * @returns {{message: string, signoff: boolean, resetAuthor: boolean, push: boolean, remote: string, branch: string, dryRun: boolean, help: boolean}}
 */
export function parseAmendArgs(args) {
  let signoff = true;
  let resetAuthor = false;
  let gpgSign = false;
  let push = false;
  let remote = "origin";
  let branch = "";
  let dryRun = false;
  let help = false;

  const remainingArgs = [];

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
    } else if (arg === "--reset-author") {
      resetAuthor = true;
    } else if (arg === "-n" || arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "-r" || arg === "--remote") {
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        remote = args[i + 1];
        i++;
      }
    } else if (arg.startsWith("-r=") || arg.startsWith("--remote=")) {
      remote = arg.slice(arg.indexOf("=") + 1);
    } else if (arg === "-b" || arg === "--branch") {
      if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        branch = args[i + 1];
        i++;
      }
    } else if (arg.startsWith("-b=") || arg.startsWith("--branch=")) {
      branch = arg.slice(arg.indexOf("=") + 1);
    } else {
      remainingArgs.push(arg);
    }
  }

  const message = parseCommitArgs(remainingArgs);

  return {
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
}

/**
 * Amends the latest commit with signature, validates commit message rules, and optionally safe-force-pushes.
 * @param {object} params
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {string} [params.message]
 * @param {boolean} [params.signoff=true]
 * @param {boolean} [params.resetAuthor=false]
 * @param {boolean} [params.push=false]
 * @param {string} [params.remote='origin']
 * @param {string} [params.branch]
 * @param {boolean} [params.dryRun=false]
 * @param {Function} [params.checkSpellingFn]
 * @returns {Promise<object>}
 */
export async function amendCommit({
  git = simpleGit(),
  message = "",
  signoff = true,
  resetAuthor = false,
  gpgSign = false,
  push = false,
  remote = "origin",
  branch = "",
  dryRun = false,
  checkSpellingFn = checkSpelling,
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

  // If new message is provided, use it; otherwise reuse existing commit message
  const commitMessage =
    message && message.trim() ? message.trim() : lastCommitLog.latest.message;

  // Determine affected files in the commit being amended plus any staged changes
  const diffFiles = [];
  try {
    const parentDiff = await git.diffSummary(["--no-ext-diff", "HEAD~1..HEAD"]);
    diffFiles.push(...parentDiff.files.map((f) => f.file));
  } catch {
    // If root commit has no parent, inspect show
    try {
      const rootShow = await git.show(["--stat", "--oneline", "HEAD"]);
      const lines = rootShow.split("\n");
      for (const line of lines) {
        const match = line.match(/^\s*([^|]+?)\s*\|/);
        if (match) {
          diffFiles.push(match[1].trim());
        }
      }
    } catch {
      // ignore
    }
  }

  try {
    const stagedDiff = await git.diffSummary(["--no-ext-diff", "--cached"]);
    diffFiles.push(...stagedDiff.files.map((f) => f.file));
  } catch {
    // ignore
  }

  const repoRoot = await getRepoRoot(git);
  const roots = await getProductRoots(repoRoot);
  const affectsProduct = diffFiles.some((f) => fileAffectsProduct(f, roots));

  const validation = await validateCommit({
    message: commitMessage,
    affectsProduct,
    checkSpellingFn,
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

  const commitOptions = { "--amend": null };
  if (signoff) {
    commitOptions["-s"] = null;
  }
  if (resetAuthor) {
    commitOptions["--reset-author"] = null;
  }
  if (gpgSign) {
    commitOptions["-S"] = null;
  }

  const result = await git.commit(commitMessage, undefined, commitOptions);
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
      force: true, // Safe force push with --force-with-lease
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
Optionally force-pushes with '--force-with-lease' to your personal fork remote.

Options:
  -m, --message <text>   New commit message (if omitted, existing commit message is reused)
  -s, --signoff          Ensure commit is signed off with 'Signed-off-by:' (default: true)
  --no-signoff           Disable automatic sign-off
  -S, --gpg-sign         Cryptographically sign commit with GPG (-S)
  --reset-author         Update commit author identity to match current git user config
  -p, --push             Force-push amended commit to fork remote ('origin') with '--force-with-lease'
  -r, --remote <remote>  Target remote for push (default: 'origin')
  -b, --branch <branch>  Target branch for push (default: current branch)
  -n, --dry-run          Validate amend and push guardrails without modifying git state
  -h, --help             Show this help message

Guardrails:
  - Amending directly on 'main' or 'master' is strictly prohibited.
  - Pushing amended commits to 'upstream' or canonical rancher repositories is strictly prohibited.
  - Force-pushes always use safe '--force-with-lease' to prevent overwriting unseen remote changes.
`);
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseAmendArgs(args);

  if (parsed.help) {
    printHelp();
    process.exit(0);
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
        `✅ Successfully force-pushed amended commit to remote '${summary.pushResult.remote}' (with --force-with-lease)${dryRunNotice}!`,
      );
    }
  } catch (err) {
    console.error(`❌ Error: ${err.message}`);
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""))
) {
  main();
}
