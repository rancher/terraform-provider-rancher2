import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  fileAffectsProduct,
  resolveProductRoots,
} from "../../../skills/git/scripts/product-roots.js";
import { validateCommit } from "../../../skills/git/scripts/commit.js";
import { getRepoRoot } from "./utils.js";

const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Injectable process helpers so tests can exercise the git flow without a repository.
 */
export const sys = {
  execFileAsync: promisify(execFile),
  getRepoRoot,
};

/**
 * Runs git in the repository root so results never depend on the caller's cwd.
 * @param {string} repoRoot
 * @param {Array<string>} args
 * @returns {Promise<string>} stdout
 */
async function git(repoRoot, args) {
  const { stdout } = await sys.execFileAsync("git", args, {
    cwd: repoRoot,
    maxBuffer: MAX_BUFFER,
  });
  return stdout;
}

/**
 * Resolves the repository root, preferring an explicit override.
 * @param {string} [repoRoot]
 * @returns {Promise<string>}
 */
async function resolveRoot(repoRoot) {
  return repoRoot || (await sys.getRepoRoot());
}

/**
 * Gets the current unstaged and staged git diff.
 * @param {{repoRoot?: string}} [options]
 * @returns {Promise<string>} The git diff
 */
export async function getGitDiff({ repoRoot } = {}) {
  return git(await resolveRoot(repoRoot), ["diff", "--no-ext-diff", "HEAD"]);
}

/**
 * Lists changed paths relative to HEAD plus untracked, non-ignored files.
 * @param {string} repoRoot
 * @returns {Promise<Array<string>>}
 */
export async function listChangedFiles(repoRoot) {
  const [tracked, untracked] = await Promise.all([
    git(repoRoot, ["diff", "-z", "--no-ext-diff", "--name-only", "HEAD"]),
    git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  return [
    ...new Set(
      [...tracked.split("\0"), ...untracked.split("\0")]
        .map((f) => f.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Checks whether tracked changes or new untracked files affect product files.
 * @param {{repoRoot?: string, files?: Array<string>}} [options] - When files is
 *   given, only those paths are evaluated (the set that will be committed).
 * @returns {Promise<boolean>}
 */
export async function affectsProductFiles({ repoRoot, files } = {}) {
  const root = await resolveRoot(repoRoot);
  const changedFiles =
    Array.isArray(files) && files.length > 0
      ? files
      : await listChangedFiles(root);
  const { roots, testFileSuffixes } = await resolveProductRoots(root);
  return changedFiles.some((f) =>
    fileAffectsProduct(f, roots, { testFileSuffixes }),
  );
}

/**
 * Validates a candidate commit message against the repository rules, using the same path as
 * the git skill's commit.js: `make lint-commit` with the changed files (see runLintCommit),
 * falling back with a warning to the built-in checks when make or the target is missing.
 * The full message is validated, so a `BREAKING CHANGE:` footer in the body is detected.
 * @param {string} message - The commit message to validate
 * @param {object} [options]
 * @param {string} [options.repoRoot]
 * @param {Array<string>} [options.files] - Paths that will be committed; defaults to every
 *   changed and untracked path
 * @param {Function|null} [options.lintCommitFn] - See commit.js validateCommit
 * @param {Function|null} [options.checkSpellingFn] - See commit.js validateCommit
 * @param {Function} [options.warn] - Receives the fallback warning
 * @returns {Promise<{valid: boolean, reason?: string}>}
 */
export async function validateMessage(message, options = {}) {
  const root = await resolveRoot(options.repoRoot);
  const files =
    Array.isArray(options.files) && options.files.length > 0
      ? options.files
      : await listChangedFiles(root);
  const { roots, testFileSuffixes } = await resolveProductRoots(root);
  return validateCommit({
    message: message || "",
    affectsProduct: files.some((f) =>
      fileAffectsProduct(f, roots, { testFileSuffixes }),
    ),
    files,
    repoRoot: root,
    productRoots: roots,
    lintCommitFn: options.lintCommitFn,
    checkSpellingFn: options.checkSpellingFn,
    warn: options.warn,
  });
}

/**
 * Strips volatile diff metadata (index hashes and chunk header line numbers)
 * while preserving diff content whitespace and hunk location context,
 * so that cryptographic diff hashing is resilient to line number shifts.
 * @param {string} diff - The unified git diff string
 * @returns {string} The sanitized diff string
 */
export function stripDiffMetadata(diff) {
  if (typeof diff !== "string" || !diff) {
    return "";
  }
  return diff
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("index "))
    .map((line) =>
      line.replace(/^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/, "@@ @@"),
    )
    .join("\n");
}
