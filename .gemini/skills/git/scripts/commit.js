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
import { isMainModule } from "./is-main-module.js";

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
 * @param {boolean} [params.isMerge] - True for a merge commit; any subject starting with
 *   `Merge ` is treated as a merge too, matching the CI validator.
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
  if (isMerge || isMergeSubject(subject)) {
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
 * Reports whether a commit subject is a standard git merge subject (`Merge branch ...`,
 * `Merge pull request ...`). The CI validator skips these, so local validation does too.
 * @param {string} subject
 * @returns {boolean}
 */
export function isMergeSubject(subject) {
  return /^Merge\s+/i.test((subject || "").trim());
}

/**
 * Output that means the repository Makefile has no `lint-commit` target. GNU make 4.x
 * quotes the target as 'lint-commit'; make 3.81 (macOS /usr/bin/make) uses `lint-commit'.
 */
export const LINT_COMMIT_MISSING_PATTERN =
  /No rule to make target [`']lint-commit'/;

/**
 * Runs the repository commit-lint contract:
 *
 * - The message is passed in env `COMMIT_MSG`.
 * - The staged paths, NUL-separated and relative to the repository root, are written to a
 *   temp file passed as `COMMIT_FILES_FILE=<abs path>`; the file is deleted afterwards.
 * - `AFFECTS_PRODUCT=1` or `NO_AFFECTS_PRODUCT=1` is added when product impact is known.
 * - make runs in the repository root. Exit 0 means valid; non-zero means invalid, with the
 *   reason on stderr or stdout.
 *
 * Returns status `missing` (the caller falls back) only when make itself is not installed
 * (ENOENT) or the Makefile has no `lint-commit` target; every other failure is `invalid`.
 * @param {object} params
 * @param {string} params.message
 * @param {Array<string>} [params.files] - Staged paths, relative to the repository root
 * @param {boolean} [params.affectsProduct]
 * @param {string} params.repoRoot
 * @param {Function} [params.execFileFn] - Injectable promisified execFile
 * @returns {Promise<{status: 'valid'|'invalid'|'missing', reason?: string}>}
 */
export async function runLintCommit({
  message,
  files = [],
  affectsProduct,
  repoRoot,
  execFileFn = execFileAsync,
}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "lint-commit-"));
  const filesFile = path.join(tmpDir, "files");
  try {
    await fs.writeFile(filesFile, files.map((f) => `${f}\0`).join(""));
    const args = ["lint-commit", `COMMIT_FILES_FILE=${filesFile}`];
    if (affectsProduct === true) {
      args.push("AFFECTS_PRODUCT=1");
    } else if (affectsProduct === false) {
      args.push("NO_AFFECTS_PRODUCT=1");
    }
    try {
      await execFileFn("make", args, {
        cwd: repoRoot,
        env: { ...process.env, COMMIT_MSG: message },
        maxBuffer: 10 * 1024 * 1024,
      });
      return { status: "valid" };
    } catch (err) {
      if (err?.code === "ENOENT") {
        return { status: "missing", reason: "'make' is not installed" };
      }
      const stderr = (err?.stderr || "").toString().trim();
      const stdout = (err?.stdout || "").toString().trim();
      if (LINT_COMMIT_MISSING_PATTERN.test(`${stderr}\n${stdout}`)) {
        return {
          status: "missing",
          reason: "the Makefile has no 'lint-commit' target",
        };
      }
      const output = stderr || stdout || err?.message || String(err);
      const reason = output
        .split("\n")
        .filter((line) => !/^make(\[\d+\])?: /.test(line))
        .join("\n")
        .trim();
      return { status: "invalid", reason: reason || output };
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Validates a commit message. The repository Makefile (`make lint-commit`, see
 * runLintCommit) is authoritative when it exists, so local checks match CI. When make or
 * the target is missing, a visible warning is printed and the built-in conventional commit,
 * product boundary, and spelling checks run instead. Merge subjects are always accepted.
 *
 * Injecting `checkSpellingFn` without `lintCommitFn` selects the built-in checks (tests and
 * callers that must not run make); pass `lintCommitFn` to control the make step directly,
 * or `null` to skip it.
 * @param {object} params
 * @param {string} params.message
 * @param {boolean} params.affectsProduct
 * @param {Array<string>} [params.files] - Staged paths, relative to the repository root
 * @param {boolean} [params.isMerge]
 * @param {Function} [params.checkSpellingFn]
 * @param {string} [params.repoRoot]
 * @param {Array<string>} [params.productRoots] - Resolved product roots, named in boundary errors
 * @param {Function|null} [params.lintCommitFn] - Defaults to runLintCommit
 * @param {Function} [params.warn] - Receives the fallback warning
 * @returns {Promise<{valid: boolean, reason?: string}>}
 */
export async function validateCommit({
  message,
  affectsProduct,
  files = [],
  isMerge = false,
  checkSpellingFn = checkSpelling,
  repoRoot = null,
  git = simpleGit(),
  productRoots,
  lintCommitFn,
  warn = (msg) => console.warn(msg),
}) {
  if (!message || !message.trim()) {
    return { valid: false, reason: "Missing commit message." };
  }
  const subject = message.split("\n")[0].trim();
  if (isMerge || isMergeSubject(subject)) {
    return { valid: true };
  }

  const root = repoRoot || (await getRepoRoot(git));
  const lint =
    lintCommitFn !== undefined
      ? lintCommitFn
      : checkSpellingFn === checkSpelling
        ? runLintCommit
        : null;

  if (typeof lint === "function") {
    const result = await lint({
      message,
      files,
      affectsProduct,
      repoRoot: root,
    });
    if (result.status === "valid") {
      return { valid: true };
    }
    if (result.status === "invalid") {
      return { valid: false, reason: result.reason };
    }
    warn(
      `⚠️ make lint-commit is unavailable (${result.reason}); using the built-in commit checks, which may not match CI.`,
    );
  }

  const syncResult = validateCommitMessage({
    message,
    affectsProduct,
    productRoots,
  });
  if (!syncResult.valid) {
    return syncResult;
  }
  if (typeof checkSpellingFn === "function") {
    const spellResult = await checkSpellingFn(subject, root);
    if (!spellResult.valid && !spellResult.skipped) {
      return spellResult;
    }
  }
  return { valid: true };
}

/**
 * Lists paths changed by `baseArgs` (passed to `git diff`), optionally scoped to `files`.
 * Paths are relative to the repository root, NUL-delimited so unusual names survive, and
 * renames are split into a deletion plus an addition so both sides count. Scoped paths
 * always follow `--` and are passed in chunks bounded by argv size, so dash-prefixed names
 * stay paths and long path lists cannot exceed ARG_MAX (E2BIG).
 * @param {import('simple-git').SimpleGit} git
 * @param {Array<string>} baseArgs
 * @param {Array<string>|null} [files]
 * @returns {Promise<Array<string>>}
 */
export async function listDiffPaths(git, baseArgs, files = null) {
  const base = [
    "-c",
    "core.quotepath=false",
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    ...baseArgs,
  ];
  const outputs = [];
  if (!files) {
    outputs.push(await git.raw(base));
  } else {
    for (const chunk of chunkPaths(files)) {
      outputs.push(await git.raw([...base, "--", ...chunk]));
    }
  }
  const paths = outputs
    .flatMap((out) => (out || "").split("\0"))
    .filter(Boolean);
  return [...new Set(paths)];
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
    const args = ["commit", "-s", gpgSign ? "-S" : "--no-gpg-sign"];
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
 * Commits are signed off and GPG-signed by default; pass `gpgSign: false` to opt out.
 * @param {object} params
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {string} params.message
 * @param {Function} [params.checkSpellingFn]
 * @param {Function|null} [params.lintCommitFn] - See validateCommit
 * @param {boolean} [params.gpgSign=true]
 * @param {boolean} [params.push=false]
 * @param {object} [params.pushOptions={}]
 * @param {Array<string>} [params.files] - Restrict the commit to these paths
 * @returns {Promise<object>} Commit summary
 */
export async function createCommit({
  git = simpleGit(),
  message,
  checkSpellingFn = checkSpelling,
  lintCommitFn,
  gpgSign = true,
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
  const stagedFiles = await listDiffPaths(
    git,
    ["--cached"],
    scoped ? files : null,
  );
  if (stagedFiles.length === 0) {
    const unstagedFiles = await listDiffPaths(git, [], scoped ? files : null);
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
  const { roots, testFileSuffixes } = resolveProductRoots(root);
  const affectsProduct = stagedFiles.some((f) =>
    fileAffectsProduct(f, roots, { testFileSuffixes }),
  );
  const validation = await validateCommit({
    message,
    affectsProduct,
    files: stagedFiles,
    checkSpellingFn,
    lintCommitFn,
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
    commitOptions[gpgSign ? "-S" : "--no-gpg-sign"] = null;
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
 * Commits are signed by default; `--no-gpg-sign` opts out. `-S` is accepted for compatibility.
 * @param {Array<string>} args
 * @returns {{message: string, gpgSign: boolean, push: boolean, pushArgs: {force: boolean, setUpstream: boolean}}}
 */
export function parseCommitOptions(args) {
  if (!args || args.length === 0) {
    return {
      message: "",
      gpgSign: true,
      push: false,
      pushArgs: { force: false, setUpstream: false },
    };
  }

  let push = false;
  let force = false;
  let setUpstream = false;
  let gpgSign = true;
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
    } else if (arg === "--no-gpg-sign") {
      gpgSign = false;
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
  -S, --gpg-sign         Sign the commit (the default; kept for compatibility)
  --no-gpg-sign          Do not sign the commit (passes --no-gpg-sign to git explicitly)
  -p, --push             Push commit to personal fork remote ('origin') immediately
  -f, --force            When used with --push, safe force-push with '--force-with-lease'
  -u, --set-upstream     When used with --push, set upstream tracking
  --files <file...>      Restrict commit strictly to specified files (stops at the next flag)
  --                     Treat every following argument as a file to commit
  -h, --help             Show this help message

Commits are always signed off (-s) and signed (-S) unless --no-gpg-sign is given.

Validation: the message is checked by the repository's 'make lint-commit' target. COMMIT_MSG holds the
message and COMMIT_FILES_FILE points at a NUL-separated list of the staged paths, relative to the repo root.
AFFECTS_PRODUCT=1 or NO_AFFECTS_PRODUCT=1 is added when product impact is known. When make is missing or
the target does not exist, a warning is printed and the built-in checks are used instead.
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

if (isMainModule(import.meta.url)) {
  main();
}
