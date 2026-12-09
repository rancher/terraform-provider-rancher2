import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  fileAffectsProduct,
  resolveProductRoots,
} from "../../skills/git/scripts/product-roots.js";
import { validateCommitMessage } from "../../skills/git/scripts/commit.js";
import { chunkPaths } from "../../skills/git/scripts/stage-files.js";
import { getRepoRoot } from "./utils.js";

const MAX_BUFFER = 10 * 1024 * 1024;

/** Branches that must never receive direct commits. */
export const PROTECTED_BRANCHES = ["main", "master"];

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
  const { roots } = resolveProductRoots(root);
  return changedFiles.some((f) => fileAffectsProduct(f, roots));
}

/**
 * Validates a candidate commit message against the repository rules.
 * @param {string} message - The commit message to validate
 * @param {{repoRoot?: string, files?: Array<string>}} [options]
 * @returns {Promise<{valid: boolean, reason?: string}>}
 */
export async function validateMessage(message, options = {}) {
  const isProduct = await affectsProductFiles(options);
  const { roots } = resolveProductRoots(await resolveRoot(options.repoRoot));
  // Validate the full message so a `BREAKING CHANGE:` footer in the body is still detected.
  return validateCommitMessage({
    message: message || "",
    affectsProduct: isProduct,
    isMerge: false,
    productRoots: roots,
  });
}

/**
 * Validates, stages, and executes a signed, signed-off git commit from the
 * repository root. The message is validated before anything is staged so a
 * rejected message never leaves the index modified.
 * @param {string} commitMessage - The message to commit with
 * @param {Array<string>|null} [filesToStage] - Explicit paths; defaults to all modified/untracked paths
 * @param {{repoRoot?: string}} [options]
 * @returns {Promise<{stdout: string, stderr: string}>} The commit result
 */
export async function stageAndCommit(
  commitMessage,
  filesToStage = null,
  { repoRoot } = {},
) {
  const root = await resolveRoot(repoRoot);

  const branch = (
    await git(root, ["rev-parse", "--abbrev-ref", "HEAD"])
  ).trim();
  if (PROTECTED_BRANCHES.includes(branch)) {
    throw new Error(
      `Commits directly to the "${branch}" branch are not allowed.`,
    );
  }

  const explicit = Array.isArray(filesToStage) && filesToStage.length > 0;
  let paths;
  if (explicit) {
    paths = filesToStage;
  } else {
    const scriptPath = path.join(
      root,
      ".gemini/skills/git/scripts/get_modified_paths.js",
    );
    const { stdout } = await sys.execFileAsync(process.execPath, [scriptPath], {
      cwd: root,
      maxBuffer: MAX_BUFFER,
    });
    paths = stdout
      .split("\n")
      .map((p) => p.trim())
      .filter(Boolean);
  }
  if (paths.length === 0) {
    throw new Error("No modified or untracked paths found to commit.");
  }

  const validation = await validateMessage(commitMessage, {
    repoRoot: root,
    files: paths,
  });
  if (!validation.valid) {
    throw new Error(`Commit message validation failed: ${validation.reason}`);
  }

  // Stage in chunks bounded by count and argv bytes to avoid E2BIG; `--` keeps paths
  // beginning with `-` from being parsed as options.
  for (const chunk of chunkPaths(paths)) {
    await git(root, ["add", "--", ...chunk]);
  }

  const commitArgs = ["commit", "-s", "-S", "-m", commitMessage];
  if (!explicit) {
    const { stdout, stderr } = await sys.execFileAsync("git", commitArgs, {
      cwd: root,
      maxBuffer: MAX_BUFFER,
    });
    return { stdout, stderr };
  }

  // Pass explicit paths through a NUL-separated pathspec file rather than argv, so a large
  // set of long paths cannot exceed ARG_MAX (E2BIG) at commit time either.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "git-release-"));
  const pathspecFile = path.join(tmpDir, "pathspec");
  try {
    await fs.writeFile(
      pathspecFile,
      filesToStage.map((p) => `${p}\0`).join(""),
    );
    commitArgs.push(
      `--pathspec-from-file=${pathspecFile}`,
      "--pathspec-file-nul",
    );
    const { stdout, stderr } = await sys.execFileAsync("git", commitArgs, {
      cwd: root,
      maxBuffer: MAX_BUFFER,
    });
    return { stdout, stderr };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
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
