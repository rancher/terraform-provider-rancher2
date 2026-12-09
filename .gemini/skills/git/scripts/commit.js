#!/usr/bin/env node
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { simpleGit } from "simple-git";
import {
  DEFAULT_PRODUCT_ROOTS,
  fileAffectsProduct,
  resolveProductRoots,
} from "./product-roots.js";
import { pushBranch } from "./push.js";
import { chunkPaths } from "./stage-files.js";

const execFileAsync = promisify(execFile);

export { DEFAULT_PRODUCT_ROOTS, fileAffectsProduct };

const CONVENTIONAL_COMMIT_REGEX =
  /^(refactor|feat|fix|docs|test|build|ci|chore|env|dev)(?:\([^)]+\))?(!?): .+/i;

/**
 * Resolves repository root directory using git rev-parse --show-toplevel.
 * @param {import('simple-git').SimpleGit} [git]
 * @returns {Promise<string>}
 */
export async function getRepoRoot(git = simpleGit()) {
  try {
    const top = await git.revparse(["--show-toplevel"]);
    return top ? top.trim() : process.cwd();
  } catch {
    return process.cwd();
  }
}

/**
 * Resolves product path roots for commit validation: `project.productPaths` in
 * .gemini/settings.json first, then Go source layout detection, then
 * DEFAULT_PRODUCT_ROOTS. See product-roots.js.
 * @param {string} [repoRoot] - Repository root directory
 * @returns {Promise<Array<string>>}
 */
export async function getProductRoots(repoRoot = null) {
  return resolveProductRoots(repoRoot || (await getRepoRoot())).roots;
}

/**
 * Runs cspell check on text asynchronously.
 * @param {string} text - Text to check
 * @param {string} [repoRoot] - Repository root directory
 * @returns {Promise<{valid: boolean, misspelled?: string, reason?: string, skipped?: boolean}>}
 */
export function checkSpelling(text, repoRoot = process.cwd()) {
  return new Promise((resolve) => {
    const child = execFile(
      "cspell",
      ["stdin", "--quiet", "--words-only"],
      { cwd: repoRoot, timeout: 5000 },
      (err, stdout) => {
        if (!err) {
          return resolve({ valid: true });
        }
        if (err.code === "ENOENT") {
          return resolve({ valid: true, skipped: true });
        }
        const words = (stdout || "").trim();
        if (words) {
          const list = words.replace(/\r?\n/g, ", ");
          return resolve({
            valid: false,
            misspelled: list,
            reason: `Commit message contains spelling errors on: ${list}`,
          });
        }
        resolve({
          valid: false,
          reason: `Spellcheck execution failed: ${err.message}`,
        });
      },
    );

    if (child.stdin) {
      child.stdin.end(text);
    }
  });
}

/**
 * Describes the product boundary for validation errors using the resolved roots.
 * @param {Array<string>} [productRoots]
 * @returns {string}
 */
function describeProductBoundary(productRoots) {
  if (Array.isArray(productRoots) && productRoots.length > 0) {
    return `outside product roots: ${productRoots.map((r) => `'${r}'`).join(", ")}`;
  }
  return "outside the product roots";
}

/**
 * Validates a candidate commit message against conventional commit format and repository boundaries.
 * @param {object} params
 * @param {string} params.message
 * @param {boolean} params.affectsProduct
 * @param {boolean} [params.isMerge]
 * @param {Array<string>} [params.productRoots] - Resolved product roots, named in boundary errors
 * @returns {{valid: boolean, reason?: string}}
 */
export function validateCommitMessage({
  message,
  affectsProduct,
  isMerge = false,
  productRoots,
}) {
  if (!message || !message.trim()) {
    return { valid: false, reason: "Missing commit message." };
  }

  const subject = message.split("\n")[0].trim().replace(/\r$/, "");
  if (isMerge) {
    return { valid: true };
  }

  if (!CONVENTIONAL_COMMIT_REGEX.test(subject)) {
    return {
      valid: false,
      reason: `Commit message title does not follow Conventional Commits format: '${subject}'. Expected 'type: description' or 'type(scope): description'.`,
    };
  }

  if (subject.length > 70) {
    return {
      valid: false,
      reason: `Commit subject line exceeds 70 characters (${subject.length}): '${subject}'`,
    };
  }

  const match = subject.match(/^([a-z]+)(?:\([^)]+\))?(!?):/i);
  const type = match[1].toLowerCase();
  const hasBreakingIndicator =
    match[2] === "!" || /(^|\s)BREAKING[ -]CHANGE:/m.test(message);

  if (!affectsProduct) {
    if (
      type === "feat" ||
      type === "refactor" ||
      type === "fix" ||
      hasBreakingIndicator
    ) {
      return {
        valid: false,
        reason: `Non-product change (${describeProductBoundary(productRoots)}) must NOT use 'feat', 'refactor', 'fix', or '!' breaking-change indicators.`,
      };
    }
  }

  return { valid: true };
}

/**
 * Validates a single commit title against Conventional Commits.
 * @param {string} title - Commit title
 * @param {boolean} affectsProduct - Whether commit touches product code
 * @param {boolean} [isMerge=false] - Whether commit is a merge commit
 * @returns {{valid: boolean, reason?: string, isMerge?: boolean}}
 */
export function validateCommitTitle(title, affectsProduct, isMerge = false) {
  return validateCommitMessage({ message: title, affectsProduct, isMerge });
}

/**
 * Validates a commit message using the repository Makefile interface (`make lint-commit`),
 * falling back to in-process conventional commit validation if make lint-commit is not defined.
 * @param {object} params
 * @param {string} params.message
 * @param {boolean} params.affectsProduct
 * @param {Function} [params.checkSpellingFn]
 * @param {string} [params.repoRoot]
 * @param {Array<string>} [params.productRoots] - Resolved product roots, named in boundary errors
 * @returns {Promise<{valid: boolean, reason?: string}>}
 */
export async function validateCommit({
  message,
  affectsProduct,
  isMerge = false,
  checkSpellingFn = checkSpelling,
  repoRoot = null,
  git = simpleGit(),
  productRoots,
}) {
  const root = repoRoot || (await getRepoRoot(git));

  const syncResult = validateCommitMessage({
    message,
    affectsProduct,
    isMerge,
    productRoots,
  });
  if (!syncResult.valid) {
    return syncResult;
  }

  if (isMerge) {
    return { valid: true };
  }

  const subject = message.split("\n")[0].trim();

  if (checkSpellingFn !== checkSpelling) {
    if (typeof checkSpellingFn === "function") {
      const spellResult = await checkSpellingFn(subject, root);
      if (!spellResult.valid && !spellResult.skipped) {
        return spellResult;
      }
    }
    return { valid: true };
  }

  // Primary contract: Delegate to Makefile interface
  try {
    const makeArgs = [
      "lint-commit",
      affectsProduct ? "AFFECTS_PRODUCT=1" : "NO_AFFECTS_PRODUCT=1",
    ];
    await execFileAsync("make", makeArgs, {
      cwd: root,
      env: { ...process.env, COMMIT_MSG: message },
    });
    return { valid: true };
  } catch (err) {
    const stderr = (err.stderr || "").toString().trim();
    const stdout = (err.stdout || "").toString().trim();
    const output = stderr || stdout || err.message;

    // If makefile has no lint-commit target, fall back to portable in-process validation
    if (
      output.includes("No rule to make target 'lint-commit'") ||
      output.includes("no target")
    ) {
      if (typeof checkSpellingFn === "function") {
        const spellResult = await checkSpellingFn(subject, root);
        if (!spellResult.valid && !spellResult.skipped) {
          return spellResult;
        }
      }
      return { valid: true };
    }

    const cleanReason = output
      .replace(/^make:.*?\n/m, "")
      .replace(/^node .*?\n/m, "")
      .trim();

    return { valid: false, reason: cleanReason || output };
  }
}

/**
 * Returns the diff summary files for `baseArgs`, optionally scoped to `files`. Scoped paths
 * always follow `--` and are passed in chunks bounded by argv size, so dash-prefixed names
 * stay paths and long path lists cannot exceed ARG_MAX (E2BIG).
 * @param {import('simple-git').SimpleGit} git
 * @param {Array<string>} baseArgs
 * @param {Array<string>|null} files
 * @returns {Promise<Array<{file: string}>>}
 */
async function diffFilesInScope(git, baseArgs, files) {
  if (!files) {
    return (await git.diffSummary(baseArgs)).files;
  }
  const result = [];
  for (const chunk of chunkPaths(files)) {
    result.push(
      ...(await git.diffSummary([...baseArgs, "--", ...chunk])).files,
    );
  }
  return result;
}

/**
 * Commits only `files`. simple-git's `commit()` places paths before options without a `--`
 * separator, so a path such as `--amend` would be parsed as a git option. Instead the paths
 * go through a NUL-separated `--pathspec-from-file`, which also keeps them out of argv.
 * @param {object} params
 * @param {import('simple-git').SimpleGit} params.git
 * @param {string} params.message
 * @param {Array<string>} params.files
 * @param {boolean} params.gpgSign
 * @returns {Promise<{commit: string}>}
 */
async function commitPaths({ git, message, files, gpgSign }) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "commit-pathspec-"));
  try {
    const pathspecFile = path.join(tmpDir, "pathspec");
    await fs.writeFile(pathspecFile, files.map((f) => `${f}\0`).join(""));
    const args = ["commit", "-s"];
    if (gpgSign) {
      args.push("-S");
    }
    args.push(
      "-m",
      message,
      `--pathspec-from-file=${pathspecFile}`,
      "--pathspec-file-nul",
    );
    await git.raw(args);
    const commit = (await git.revparse(["HEAD"])).trim();
    return { commit };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Creates a validated commit, blocking main/master branch commits and enforcing all checks.
 * @param {object} params
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {string} params.message
 * @param {Function} [params.checkSpellingFn]
 * @param {boolean} [params.push=false]
 * @param {object} [params.pushOptions={}]
 * @returns {Promise<object>} Commit summary
 */
export async function createCommit({
  git = simpleGit(),
  message,
  checkSpellingFn = checkSpelling,
  gpgSign = false,
  push = false,
  pushOptions = {},
  files = undefined,
}) {
  const currentBranch = (await git.branch()).current;
  if (!currentBranch || currentBranch === "HEAD") {
    throw new Error("Cannot commit on a detached HEAD.");
  }

  if (currentBranch === "main" || currentBranch === "master") {
    throw new Error(
      `Commits directly to the '${currentBranch}' branch are not allowed.`,
    );
  }

  const scoped = Array.isArray(files) && files.length > 0;
  const stagedFiles = await diffFilesInScope(
    git,
    ["--no-ext-diff", "--cached"],
    scoped ? files : null,
  );
  if (stagedFiles.length === 0) {
    const unstagedFiles = await diffFilesInScope(
      git,
      ["--no-ext-diff"],
      scoped ? files : null,
    );
    if (unstagedFiles.length === 0) {
      throw new Error(
        "No changes to commit (working tree clean and staging area empty).",
      );
    } else {
      throw new Error(
        "No staged changes found. Please stage changes with stage-files.js before committing.",
      );
    }
  }

  const root = await getRepoRoot(git);
  const roots = await getProductRoots(root);
  const affectsProduct = stagedFiles.some((f) =>
    fileAffectsProduct(f.file, roots),
  );
  const validation = await validateCommit({
    message,
    affectsProduct,
    checkSpellingFn,
    repoRoot: root,
    git,
    productRoots: roots,
  });
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  let result;
  if (scoped) {
    result = await commitPaths({ git, message, files, gpgSign });
  } else {
    const commitOptions = { "-s": null };
    if (gpgSign) {
      commitOptions["-S"] = null;
    }
    result = await git.commit(message, undefined, commitOptions);
  }
  const summary = { ...result, branch: result.branch || currentBranch };

  if (push) {
    const {
      branch: pushBranchOverride,
      remote: pushRemoteOverride,
      ...safePushOptions
    } = pushOptions;
    if (pushBranchOverride && pushBranchOverride !== summary.branch) {
      throw new Error(
        `Cannot push branch '${pushBranchOverride}' after committing to '${summary.branch}'. Target branch must match commit branch.`,
      );
    }
    if (
      pushRemoteOverride &&
      pushRemoteOverride.toLowerCase().trim() !== "origin"
    ) {
      throw new Error(
        `Cannot push to remote '${pushRemoteOverride}'. Pushes must target your personal fork remote ('origin').`,
      );
    }

    const pushResult = await pushBranch({
      git,
      remote: "origin",
      branch: summary.branch,
      ...safePushOptions,
    });
    summary.pushResult = pushResult;
  }

  return summary;
}

/**
 * Parses commit message arguments from CLI tokens.
 * Multiple -m or --message flags are joined with double newlines (\n\n) as paragraphs.
 * Bare unflagged arguments are joined with a space.
 * @param {Array<string>} args
 * @returns {string} Combined commit message
 */
export function parseCommitArgs(args) {
  if (!args || args.length === 0) {
    return "";
  }

  const paragraphs = [];
  const positionalWords = [];
  let hasMessageFlag = false;

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "-m" || args[i] === "--message") && i + 1 < args.length) {
      hasMessageFlag = true;
      paragraphs.push(args[i + 1]);
      i++;
    } else if (args[i].startsWith("-m=") || args[i].startsWith("--message=")) {
      hasMessageFlag = true;
      paragraphs.push(args[i].slice(args[i].indexOf("=") + 1));
    } else {
      positionalWords.push(args[i]);
    }
  }

  if (hasMessageFlag) {
    return paragraphs.join("\n\n").trim();
  }

  return positionalWords.join(" ").trim();
}

/**
 * Parses commit options including -p / --push and push flags.
 * @param {Array<string>} args
 * @returns {{message: string, push: boolean, pushArgs: {force: boolean, setUpstream: boolean}}}
 */
export function parseCommitOptions(args) {
  if (!args || args.length === 0) {
    return {
      message: "",
      push: false,
      pushArgs: { force: false, setUpstream: false },
    };
  }

  let push = false;
  let force = false;
  let setUpstream = false;
  let gpgSign = false;
  const files = [];
  let inFiles = false;
  const remainingArgs = [];

  // Everything after the first `--` is a file path, even when it looks like a flag
  // (e.g. a file literally named `-A`).
  const sep = args.indexOf("--");
  const optionArgs = sep === -1 ? args : args.slice(0, sep);
  if (sep !== -1) {
    files.push(...args.slice(sep + 1));
  }

  for (let i = 0; i < optionArgs.length; i++) {
    const arg = optionArgs[i];
    if (arg === "--files") {
      inFiles = true;
      continue;
    }
    if (inFiles) {
      if (arg.startsWith("-")) {
        inFiles = false;
        i--;
        continue;
      }
      files.push(arg);
      continue;
    }
    if (arg === "-p" || arg === "--push") {
      push = true;
    } else if (
      arg === "-f" ||
      arg === "--force" ||
      arg === "--force-with-lease"
    ) {
      force = true;
    } else if (arg === "-u" || arg === "--set-upstream") {
      setUpstream = true;
    } else if (arg === "-S" || arg === "--gpg-sign" || arg === "--gpg") {
      gpgSign = true;
    } else {
      remainingArgs.push(arg);
    }
  }

  const message = parseCommitArgs(remainingArgs);
  return {
    message,
    gpgSign,
    push,
    pushArgs: { force, setUpstream },
    files: files.length > 0 ? files : undefined,
  };
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: commit.js [options] [-m <message>] <message>

Creates a validated conventional commit with spellcheck and SemVer branch safety.

Options:
  -m, --message <text>   Specify commit message text (supports multiple flags)
  -S, --gpg-sign         Cryptographically sign commit with GPG (-S)
  -p, --push             Push commit to personal fork remote ('origin') immediately
  -f, --force            When used with --push, safe force-push with '--force-with-lease'
  -u, --set-upstream     When used with --push, set upstream tracking
  --files <file...>      Restrict commit strictly to specified files (stops at the next flag)
  --                     Treat every following argument as a file to commit
  -h, --help             Show this help message
`);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const sep = rawArgs.indexOf("--");
  const optionArgs = sep === -1 ? rawArgs : rawArgs.slice(0, sep);
  if (optionArgs.includes("-h") || optionArgs.includes("--help")) {
    printHelp();
    process.exit(0);
  }

  const parsed = parseCommitOptions(rawArgs);

  if (!parsed.message) {
    console.error("Usage: commit.js [options] [-m <message>] <message>");
    process.exit(1);
  }

  try {
    const summary = await createCommit({
      message: parsed.message,
      gpgSign: parsed.gpgSign,
      push: parsed.push,
      pushOptions: parsed.pushArgs,
      files: parsed.files,
    });
    console.log(
      `✅ Commit successfully created on branch '${summary.branch}'! (${summary.commit})`,
    );
    if (summary.pushResult) {
      console.log(
        `✅ Successfully pushed branch '${summary.branch}' to remote '${summary.pushResult.remote}'!`,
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
