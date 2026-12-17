#!/usr/bin/env node
import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { Command } from "commander";
import crypto from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import * as readline from "node:readline/promises";
import { promisify } from "node:util";

import { tool, z } from "@google/gemini-cli-sdk";
import { simpleGit } from "simple-git";

import { PREFERRED_DEFAULT_BRANCHES } from "../../skills/git/scripts/create-branch.js";
import { createCommit } from "../../skills/git/scripts/commit.js";
import { findAIExcludedPaths } from "../../skills/git/scripts/path-policy.js";
import { stageFiles } from "../../skills/git/scripts/stage-files.js";

// Import our deterministic modular libraries
import {
  flushLogs,
  initializeAgentRunner,
  isAbortError,
  runAgentSession,
} from "./lib/agent-runner.js";
import { stripDiffMetadata, validateMessage } from "./lib/git-release.js";
import { getPRComments } from "./lib/github-context.js";
import { DEFAULT_QA_COMMANDS, runQAPipeline } from "./lib/qa-runner.js";
import { isMainModule } from "./lib/is-main-module.js";
import {
  DEFAULT_IMPLEMENTER_INSTRUCTIONS,
  captureGitState,
  nestedRepoHead,
  runReviewRalphLoop,
} from "./lib/ralph-loop.js";
import {
  exists,
  getRepoRoot,
  loadAgentInstructions,
  savePlanFromJSON,
  validateAgentOutput,
} from "./lib/utils.js";

const execFileAsync = promisify(execFile);

/**
 * Retrieves git diff relative to HEAD using the git skill script, followed by the
 * untracked files that the commit will stage (see `getUntrackedSections`), so the
 * displayed diff and its verification hash cover every reviewed path.
 * @param {string} [targetRepoRoot]
 * @returns {Promise<string>}
 */
export async function getGitDiff(targetRepoRoot) {
  const root = targetRepoRoot || (await getRepoRoot());
  const diffScript = path.join(
    root,
    ".gemini/skills/git/scripts/get_diff_to_review.js",
  );
  const { stdout } = await execFileAsync(
    process.execPath,
    [diffScript, "--raw", "--head"],
    {
      cwd: root,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60000,
    },
  );
  const tracked = stdout ? stdout.trimEnd() : "";
  const untracked = await getUntrackedSections(root);
  return [tracked, untracked].filter(Boolean).join("\n\n");
}

const MAX_UNTRACKED_PREVIEW_BYTES = 256 * 1024;
const MAX_UNTRACKED_TOTAL_PREVIEW_BYTES = 1024 * 1024;

// Untracked-file digests are keyed with a per-process random key. A plain SHA-256 of a file
// withheld by .aiexclude would let anyone who sees the prompt confirm a guess of its content
// offline. The review and commit checks run in one process, so the digests stay comparable.
const FINGERPRINT_KEY = crypto.randomBytes(32);

/**
 * Returns the keyed digest (HMAC-SHA-256 with a per-process key) of a string or buffer.
 * @param {string | Buffer} data
 * @returns {string} Hex digest
 */
export function untrackedFingerprint(data) {
  return crypto
    .createHmac("sha256", FINGERPRINT_KEY)
    .update(data)
    .digest("hex");
}

/**
 * Streams a file into the keyed digest so a large file is never held in memory.
 * @param {string} fullPath
 * @returns {Promise<string>} Hex digest
 */
async function fingerprintFile(fullPath) {
  const hash = crypto.createHmac("sha256", FINGERPRINT_KEY);
  for await (const chunk of createReadStream(fullPath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/**
 * Describes untracked, non-ignored files as `=== New untracked file: <path> ===` sections.
 * `git diff HEAD` omits these files, but Phase 4 stages them, so they must be part of the
 * reviewed snapshot. Text files are shown in full until `maxTotalBytes` of previews have been
 * printed, with their fingerprint in the header. Binary files, files over `maxFileBytes` (256 KiB), files past the total budget, and
 * files blocked by .aiexclude are shown as their size and fingerprint only, so any change still
 * alters the verification hash without printing the content. A fingerprint is a keyed digest
 * (see `untrackedFingerprint`), so it cannot be compared with a hash of guessed content.
 * Digests are streamed, and only files under the per-file limit are read into memory.
 * @param {string} root - Repository root
 * @param {{git?: import('simple-git').SimpleGit, maxFileBytes?: number, maxTotalBytes?: number}} [options]
 * @returns {Promise<string>} The sections joined by blank lines, or '' when there are none
 */
export async function getUntrackedSections(
  root,
  {
    git = simpleGit(root),
    maxFileBytes = MAX_UNTRACKED_PREVIEW_BYTES,
    maxTotalBytes = MAX_UNTRACKED_TOTAL_PREVIEW_BYTES,
  } = {},
) {
  const raw = await git.raw([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  const files = raw
    .split("\0")
    .filter(Boolean)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (files.length === 0) {
    return "";
  }
  const excluded = new Set(await findAIExcludedPaths(files, root));
  const sections = [];
  let previewBytes = 0;
  for (const file of files) {
    const fullPath = path.join(root, file);
    let stat = null;
    try {
      stat = await fs.lstat(fullPath);
      if (stat.isSymbolicLink()) {
        const target = `symlink -> ${await fs.readlink(fullPath)}`;
        const digest = untrackedFingerprint(target);
        sections.push(
          excluded.has(file)
            ? `=== New untracked file: ${file} (content withheld by .aiexclude; fingerprint ${digest}) ===`
            : `=== New untracked file: ${file} (fingerprint ${digest}) ===\n${target}`,
        );
        continue;
      }
      if (stat.isDirectory()) {
        // A nested repository, which git lists as `dir/` and `git add` records as a gitlink at
        // its HEAD, so the commit is part of the reviewed state
        const head = await nestedRepoHead(execFileAsync, fullPath);
        const kind = head
          ? `nested repository at ${head}`
          : head === ""
            ? "nested repository without a commit"
            : "directory";
        sections.push(`=== New untracked entry: ${file} (${kind}) ===`);
        continue;
      }
      if (!stat.isFile()) {
        sections.push(
          `=== New untracked entry: ${file} (not a regular file) ===`,
        );
        continue;
      }
      if (excluded.has(file)) {
        sections.push(
          `=== New untracked file: ${file} (content withheld by .aiexclude; fingerprint ${await fingerprintFile(fullPath)}) ===`,
        );
        continue;
      }
      if (stat.size > maxFileBytes) {
        sections.push(
          `=== New untracked file: ${file} (large, ${stat.size} bytes; fingerprint ${await fingerprintFile(fullPath)}) ===`,
        );
        continue;
      }
      const content = await fs.readFile(fullPath);
      const digest = untrackedFingerprint(content);
      if (content.includes(0)) {
        sections.push(
          `=== New untracked file: ${file} (binary, ${content.length} bytes; fingerprint ${digest}) ===`,
        );
      } else if (previewBytes + content.length > maxTotalBytes) {
        sections.push(
          `=== New untracked file: ${file} (preview budget used, ${content.length} bytes; fingerprint ${digest}) ===`,
        );
      } else {
        previewBytes += content.length;
        // The digest covers what the shown text cannot: trailing whitespace, line endings,
        // invalid UTF-8, and lines the verification hash strips as diff metadata.
        sections.push(
          `=== New untracked file: ${file} (fingerprint ${digest}) ===\n${content.toString("utf8").trimEnd()}`,
        );
      }
    } catch (err) {
      if (err.code === "ENOENT") {
        continue;
      }
      // One unreadable file (for example EACCES) must not abort the review or commit. Size and
      // mtime stand in for the content in the verification hash.
      const meta = stat ? `; ${stat.size} bytes, mtime ${stat.mtimeMs}` : "";
      sections.push(
        `=== New untracked file: ${file} (could not read: ${err.code || err.message}${meta}) ===`,
      );
    }
  }
  return sections.join("\n\n");
}

/**
 * Retrieves staged git diff relative to HEAD using the git skill script.
 * @param {string} [targetRepoRoot]
 * @param {string[]} [scopedFiles]
 * @returns {Promise<string>}
 */
export async function getStagedGitDiff(targetRepoRoot, scopedFiles = null) {
  const root = targetRepoRoot || (await getRepoRoot());
  const diffScript = path.join(
    root,
    ".gemini/skills/git/scripts/get_diff_to_review.js",
  );
  const args = [diffScript, "--raw", "--staged"];
  if (scopedFiles && Array.isArray(scopedFiles) && scopedFiles.length > 0) {
    args.push("--", ...scopedFiles);
  }
  const { stdout } = await execFileAsync(process.execPath, args, {
    cwd: root,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 60000,
  });
  return stdout ? stdout.trimEnd() : "";
}

/**
 * Retrieves unquoted list of modified/staged file paths relative to HEAD using git skill script.
 * @param {string} [targetRepoRoot]
 * @returns {Promise<string[]>}
 */
async function getDiffFiles(targetRepoRoot) {
  const root = targetRepoRoot || (await getRepoRoot());
  const diffScript = path.join(
    root,
    ".gemini/skills/git/scripts/get_diff_to_review.js",
  );
  const { stdout } = await execFileAsync(
    process.execPath,
    [diffScript, "--head", "--name-only", "--raw"],
    {
      cwd: root,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60000,
    },
  );
  return (stdout || "")
    .split("\n")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("===") && !p.startsWith("❌"));
}

/**
 * Retrieves unquoted list of unstaged modified file paths in working tree using git skill script.
 * @param {string} [targetRepoRoot]
 * @returns {Promise<string[]>}
 */
export async function getUnstagedDiffFiles(targetRepoRoot) {
  const root = targetRepoRoot || (await getRepoRoot());
  const diffScript = path.join(
    root,
    ".gemini/skills/git/scripts/get_diff_to_review.js",
  );
  const { stdout } = await execFileAsync(
    process.execPath,
    [diffScript, "--unstaged", "--name-only", "--raw"],
    {
      cwd: root,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60000,
    },
  );
  return (stdout || "")
    .split("\n")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("===") && !p.startsWith("❌"));
}

/**
 * Retrieves unquoted list of currently staged file paths in index using git skill script.
 * @param {string} [targetRepoRoot]
 * @returns {Promise<string[]>}
 */
export async function getStagedDiffFiles(targetRepoRoot) {
  const root = targetRepoRoot || (await getRepoRoot());
  const diffScript = path.join(
    root,
    ".gemini/skills/git/scripts/get_diff_to_review.js",
  );
  const { stdout } = await execFileAsync(
    process.execPath,
    [diffScript, "--staged", "--name-only", "--raw"],
    {
      cwd: root,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60000,
    },
  );
  return (stdout || "")
    .split("\n")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("===") && !p.startsWith("❌"));
}

/**
 * Retrieves unquoted list of modified, staged, and untracked file paths from git status porcelain.
 * @param {string} [targetRepoRoot]
 * @returns {Promise<string[]>}
 */
async function getWorkingTreePaths(targetRepoRoot) {
  const root = targetRepoRoot || (await getRepoRoot());
  const statusScript = path.join(
    root,
    ".gemini/skills/git/scripts/get_modified_paths.js",
  );
  const { stdout } = await execFileAsync(process.execPath, [statusScript], {
    cwd: root,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 60000,
  });
  return (stdout || "")
    .split("\n")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("===") && !p.startsWith("❌"));
}

/**
 * Stages explicit reviewed paths through the git skill's `stageFiles` (which enforces
 * .aiexclude and stages with `--` in argv-bounded chunks). Calling the skill function in
 * process, rather than spawning stage-files.js with the paths in argv, means a reviewed path
 * such as `-A` or `--force` is never parsed as a CLI option and large path lists cannot
 * exceed ARG_MAX (E2BIG) at the process boundary.
 * @param {string} root - Repository root
 * @param {Array<string>} files - Paths to stage
 * @param {{git?: import('simple-git').SimpleGit}} [options]
 * @returns {Promise<Array<string>>} The staged paths
 */
export async function stageReviewedFiles(
  root,
  files,
  { git = simpleGit(root) } = {},
) {
  return stageFiles({ git, files });
}

/**
 * Stages changes and executes a validated commit using git skill scripts.
 * Explicit paths are staged and committed in process via the skill's `stageFiles` and
 * `createCommit` (which commits through a NUL pathspec file), so no path is ever passed as
 * a CLI argument. Without explicit paths, stage-files.js and commit.js run as scripts.
 * @param {string} commitMessage
 * @param {string} [targetRepoRoot]
 * @param {Array<string>} [filesToStage] - Specific files to stage (defaults to all modified and untracked files)
 * @param {{gpgSign?: boolean}} [options] - Commits are signed by default; `gpgSign: false`
 *   passes --no-gpg-sign explicitly
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export async function stageAndCommit(
  commitMessage,
  targetRepoRoot,
  filesToStage = null,
  { gpgSign = true } = {},
) {
  const root = targetRepoRoot || (await getRepoRoot());

  if (Array.isArray(filesToStage) && filesToStage.length === 0) {
    throw new Error(
      "No reviewed files available to stage. Aborting commit to prevent staging unrelated files.",
    );
  }

  if (filesToStage) {
    const git = simpleGit(root);
    await stageReviewedFiles(root, filesToStage, { git });
    const summary = await createCommit({
      git,
      message: commitMessage,
      files: filesToStage,
      gpgSign,
    });
    return {
      stdout: `✅ Commit successfully created on branch '${summary.branch}'! (${summary.commit})\n`,
      stderr: "",
    };
  }

  const stageScript = path.join(
    root,
    ".gemini/skills/git/scripts/stage-files.js",
  );
  await execFileAsync(
    process.execPath,
    [stageScript, "--all", "--include-untracked"],
    {
      cwd: root,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60000,
    },
  );
  const commitScript = path.join(root, ".gemini/skills/git/scripts/commit.js");
  const commitArgs = [commitScript, "-m", commitMessage];
  if (!gpgSign) {
    commitArgs.push("--no-gpg-sign");
  }
  const { stdout, stderr } = await execFileAsync(process.execPath, commitArgs, {
    cwd: root,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 60000,
  });
  return { stdout, stderr };
}

/**
 * Stages the reviewed paths again and returns the hash of the staged diff of the review scope.
 * A scoped commit records the working-tree content of its paths, so an edit made after the
 * review (for example while the commit message is generated) must show up in this hash, not
 * only in the commit.
 * @param {string} root - Repository root
 * @param {Array<string>} reviewedPaths - The paths the commit will record
 * @param {Array<string>} scopeFiles - The review scope the reviewed diff was taken over
 * @param {{getDiff?: (root: string, scopeFiles: Array<string>) => Promise<string>}} [options]
 * @returns {Promise<string>} SHA-256 hex digest of the staged diff, metadata stripped
 */
export async function restageAndHashReviewedDiff(
  root,
  reviewedPaths,
  scopeFiles,
  { getDiff = getStagedGitDiff } = {},
) {
  await stageReviewedFiles(root, reviewedPaths);
  const diff = await getDiff(root, scopeFiles);
  return crypto
    .createHash("sha256")
    .update(stripDiffMetadata(diff))
    .digest("hex");
}

/**
 * Builds the error shown when the diff hash changes after the reviewed paths were staged again.
 * Staging again changes the index, so the message says so and names the paths, letting the
 * user inspect the staged changes before committing by hand.
 * @param {Array<string>} reviewedPaths - The paths that were staged again
 * @returns {string} The error message
 */
export function restagedMismatchMessage(reviewedPaths) {
  const list = reviewedPaths.map((p) => `  - ${p}`).join("\n");
  return (
    "❌ Cryptographic Verification Error: Active diff hash changed before auto-commit!\n" +
    "The reviewed paths were staged again for this check, so the index now holds their current content:\n" +
    `${list}\n` +
    "Review the staged changes (git diff --cached) before committing them by hand."
  );
}

/**
 * Runs git in `root` and returns its trimmed stdout.
 * @param {string} root - Repository root
 * @param {Array<string>} args - git arguments
 * @param {NodeJS.ProcessEnv} [env] - Environment for git (defaults to this process's)
 * @returns {Promise<string>}
 */
async function gitOutput(root, args, env = process.env) {
  const { stdout } = await execFileAsync("git", args, {
    cwd: root,
    env,
    maxBuffer: 10 * 1024 * 1024,
    timeout: 60000,
  });
  return stdout.trim();
}

/**
 * Returns the commit HEAD points to, or null when the branch has no commits yet.
 * @param {string} root - Repository root
 * @returns {Promise<string|null>}
 */
async function resolveHeadCommit(root) {
  try {
    return await gitOutput(root, [
      "rev-parse",
      "--verify",
      "-q",
      "HEAD^{commit}",
    ]);
  } catch {
    return null;
  }
}

/**
 * Returns the tree a scoped commit of `paths` would record right now, without touching the
 * real index. A scoped commit (`git commit -- <paths>`, as createCommit runs it) records HEAD
 * plus the working-tree content of those paths, so the same is built in a temporary index:
 * HEAD's tree, then `git add -A` of the paths through the same NUL pathspec file.
 * @param {string} root - Repository root
 * @param {Array<string>} paths - The paths the commit will record
 * @returns {Promise<string>} The tree object id
 */
export async function snapshotCommitTree(root, paths) {
  const tmpDir = await fs.mkdtemp(
    path.join(os.tmpdir(), "orchestrator-snapshot-"),
  );
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tmpDir, "index") };
    const pathspecFile = path.join(tmpDir, "pathspec");
    await fs.writeFile(pathspecFile, paths.map((p) => `${p}\0`).join(""));
    const head = await resolveHeadCommit(root);
    await gitOutput(
      root,
      head ? ["read-tree", head] : ["read-tree", "--empty"],
      env,
    );
    await gitOutput(
      root,
      [
        "add",
        "-A",
        `--pathspec-from-file=${pathspecFile}`,
        "--pathspec-file-nul",
      ],
      env,
    );
    return await gitOutput(root, ["write-tree"], env);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Commits the reviewed paths only if what is committed is what was verified.
 * The hash check alone runs before the commit, while the scoped commit records working-tree
 * content later (after staging and the commit validation, which can be slow), so an edit in
 * between would be committed unverified. This takes a snapshot of the tree the commit would
 * record before and after `verify`, requires both to match, commits, and then compares the
 * committed tree with that snapshot. A commit that differs is rolled back (the branch is moved
 * back to its previous commit; the index keeps the committed content).
 * @param {string} message - Commit message
 * @param {string} root - Repository root
 * @param {Array<string>} reviewedPaths - The paths to commit
 * @param {() => Promise<boolean>} verify - Returns true when the diff still matches the review
 * @param {{commit?: Function, snapshot?: Function}} [options] - Injectable for tests
 * @returns {Promise<{committed: true, result: object}|{committed: false, reason: 'hash'|'changed'|'committed-differs'}>}
 */
export async function commitVerifiedPaths(
  message,
  root,
  reviewedPaths,
  verify,
  { commit = stageAndCommit, snapshot = snapshotCommitTree } = {},
) {
  const before = await snapshot(root, reviewedPaths);
  if (!(await verify())) {
    return { committed: false, reason: "hash" };
  }
  const verified = await snapshot(root, reviewedPaths);
  if (verified !== before) {
    return { committed: false, reason: "changed" };
  }
  const parent = await resolveHeadCommit(root);
  const result = await commit(message, root, reviewedPaths);
  const head = await resolveHeadCommit(root);
  if (!head || head === parent) {
    throw new Error("The commit step returned without creating a commit.");
  }
  const committedTree = await gitOutput(root, ["rev-parse", `${head}^{tree}`]);
  if (committedTree !== verified) {
    // Compare-and-swap, so a ref that moved again in the meantime is left alone
    const reason =
      "orchestrator: roll back a commit that differs from the verified diff";
    await gitOutput(
      root,
      parent
        ? ["update-ref", "-m", reason, "HEAD", parent, head]
        : ["update-ref", "-d", "HEAD", head],
    );
    return { committed: false, reason: "committed-differs" };
  }
  return { committed: true, result };
}

/**
 * Builds the error for a commitVerifiedPaths result that did not commit.
 * @param {'hash'|'changed'|'committed-differs'} reason - From commitVerifiedPaths
 * @param {string} hashMessage - The message for a diff hash that no longer matches
 * @returns {string} The error message
 */
export function verifiedCommitFailureMessage(reason, hashMessage) {
  if (reason === "hash") {
    return hashMessage;
  }
  if (reason === "changed") {
    return "❌ Cryptographic Verification Error: The reviewed files changed while the diff was verified. Nothing was committed.";
  }
  return (
    "❌ Cryptographic Verification Error: The reviewed files changed while the commit ran, so the commit did not " +
    "match the verified diff and was rolled back. The index still holds the content that was committed; " +
    "review it (git diff --cached) before committing by hand."
  );
}

/**
 * Checks whether a given path is within the captured review scope.
 * Supports exact path matches as well as directory-prefix tokens.
 * @param {string} filePath
 * @param {Set<string>|null} scope
 * @returns {boolean}
 */
export function isFileInReviewScope(filePath, scope) {
  if (!scope) {
    return true;
  }
  if (scope.has(filePath)) {
    return true;
  }
  for (const entry of scope) {
    const dirPrefix = entry.endsWith("/") ? entry : `${entry}/`;
    if (filePath.startsWith(dirPrefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies that only test files were modified during a Test-only task.
 * @param {string} repoRoot
 * @returns {Promise<boolean>} True if changes are strictly within test scope boundaries, false otherwise.
 */
async function verifyTestScopeBoundaries(repoRoot) {
  const modifiedFiles = new Set();

  // Check if any product files were altered using get_modified_paths skill script via execFileAsync
  try {
    const scriptPath = path.join(
      repoRoot,
      ".gemini/skills/git/scripts/get_modified_paths.js",
    );
    const { stdout: modifiedPathsOutput } = await execFileAsync(
      process.execPath,
      [scriptPath],
      {
        cwd: repoRoot,
      },
    );
    modifiedPathsOutput
      .split("\n")
      .map((p) => p.trim())
      .filter(
        (f) =>
          Boolean(f) &&
          !f.startsWith("❌") &&
          !f.startsWith("===") &&
          !f.startsWith("⚠️"),
      )
      .forEach((p) => modifiedFiles.add(p));
  } catch (err) {
    console.error(
      `❌ Failed closed: Could not inspect modified paths for scope boundary check: ${err?.message || err}`,
    );
    return false;
  }

  // Also ensure staged files in the index are captured to prevent bypassing checks via staging
  try {
    const stagedScriptPath = path.join(
      repoRoot,
      ".gemini/skills/git/scripts/get_staged_files.js",
    );
    const { stdout: stagedPathsOutput } = await execFileAsync(
      process.execPath,
      [stagedScriptPath, "--name-only"],
      {
        cwd: repoRoot,
      },
    );
    stagedPathsOutput
      .split("\n")
      .map((p) => p.trim())
      .filter(
        (f) =>
          Boolean(f) &&
          !f.startsWith("❌") &&
          !f.startsWith("===") &&
          !f.startsWith("⚠️"),
      )
      .forEach((f) => modifiedFiles.add(f));
  } catch (err) {
    console.error(
      `❌ Failed closed: Could not inspect staged files for scope boundary check: ${err?.message || err}`,
    );
    return false;
  }

  // Also check any branch changes relative to base branch (e.g. if changes were committed)
  try {
    const branchChangesScript = path.join(
      repoRoot,
      ".gemini/skills/git/scripts/get_branch_changes.js",
    );
    const { stdout: branchChangesOutput } = await execFileAsync(
      process.execPath,
      [branchChangesScript, "--name-only"],
      {
        cwd: repoRoot,
      },
    );
    branchChangesOutput
      .split("\n")
      .map((p) => p.trim())
      .filter(
        (f) =>
          Boolean(f) &&
          !f.startsWith("❌") &&
          !f.startsWith("===") &&
          !f.startsWith("⚠️"),
      )
      .forEach((f) => modifiedFiles.add(f));
  } catch (err) {
    console.error(
      `❌ Failed closed: Could not inspect branch changes for scope boundary check: ${err?.message || err}`,
    );
    return false;
  }

  const invalidChanges = Array.from(modifiedFiles).filter((f) => {
    if (f === "dev/null") {
      return false;
    }
    const parts = f.split("/");
    const isInTestDir = parts
      .slice(0, -1)
      .some(
        (p) =>
          p === "test" ||
          p === "tests" ||
          p === "__tests__" ||
          p === "__snapshots__" ||
          p === "testdata" ||
          p === "mocks",
      );
    const isGoTest = f.endsWith("_test.go");
    const isJsTest =
      f.endsWith(".test.js") ||
      f.endsWith(".spec.js") ||
      f.endsWith(".test.mjs") ||
      f.endsWith(".spec.mjs") ||
      f.endsWith(".test.ts") ||
      f.endsWith(".spec.ts");

    return !isInTestDir && !isGoTest && !isJsTest;
  });

  if (invalidChanges.length > 0) {
    console.error(
      `❌ Safety violation: Product files were modified during a Test-only task: ${invalidChanges.join(", ")}`,
    );
    return false;
  }

  return true;
}

let rl = null;

/** Byte budget for the diff embedded in the commit-message prompt. */
export const MAX_COMMIT_PROMPT_DIFF_BYTES = 64 * 1024;

/**
 * Cuts a diff at a line boundary once it exceeds `maxBytes` and appends a note saying so.
 * @param {string} diffText
 * @param {number} [maxBytes]
 * @returns {string}
 */
export function truncateDiffForPrompt(
  diffText,
  maxBytes = MAX_COMMIT_PROMPT_DIFF_BYTES,
) {
  const totalBytes = Buffer.byteLength(diffText, "utf8");
  if (totalBytes <= maxBytes) {
    return diffText;
  }
  // Decoding a cut that splits a multi-byte character yields U+FFFD; dropping the partial last
  // line avoids that and keeps whole diff lines.
  const head = Buffer.from(diffText, "utf8")
    .subarray(0, maxBytes)
    .toString("utf8");
  const lastNewline = head.lastIndexOf("\n");
  const body =
    lastNewline > 0
      ? head.slice(0, lastNewline + 1)
      : head.replace(/\uFFFD+$/, "");
  return `${body}\n[Diff truncated: showing the first ${Buffer.byteLength(body, "utf8")} of ${totalBytes} bytes.]\n`;
}

/**
 * Builds the review-loop prompt that asks for a summary, a commit message and a PR description.
 * The diff is truncated like the commit-message prompt so a large diff cannot exceed the model's
 * input limit.
 * @param {string} diffText
 * @param {number} [maxBytes]
 * @returns {string}
 */
export function buildSummaryPrompt(
  diffText,
  maxBytes = MAX_COMMIT_PROMPT_DIFF_BYTES,
) {
  return `Based on the following git diff, please generate a final summary of all changes made, a proposed single-line conventional commit message, and a PR description. Do NOT make any further code changes. Output the response clearly formatted:\n\n${truncateDiffForPrompt(diffText, maxBytes)}`;
}

/**
 * Builds the prompt that asks the agent for a commit message. The diff is cut at a line boundary
 * once it exceeds `maxBytes`, with a note saying so: large untracked previews or generated files can
 * otherwise push the request past the model's input limit at the last step. The full diff is still
 * what gets hashed and printed.
 * @param {string} diffText
 * @param {number} [maxBytes]
 * @returns {string}
 */
export function buildCommitMessagePrompt(
  diffText,
  maxBytes = MAX_COMMIT_PROMPT_DIFF_BYTES,
) {
  const body = truncateDiffForPrompt(diffText, maxBytes);
  return `Generate a single-line, highly descriptive and concise git commit message conforming to Conventional Commits format (e.g., "feat: add feature X" or "fix: resolve bug Y") based strictly on this diff:\n\n${body}`;
}

function getReadline() {
  if (!rl) {
    rl = readline.createInterface({ input, output });
  }
  return rl;
}

/**
 * Formats the suggestions the implementer declined during the review loop, so they are shown
 * before anything is committed. Returns an empty string when nothing was declined.
 * @param {Array<{id: number, severity?: string, text?: string, reason?: string}>} [declined]
 * @returns {string}
 */
export function formatDeclinedSuggestions(declined = []) {
  if (!Array.isArray(declined) || declined.length === 0) {
    return "";
  }
  const lines = declined.map(
    (d) =>
      `  - [${d.severity || "unknown"}] ${d.text || `suggestion #${d.id}`}\n    Declined because: ${d.reason || "(no reason given)"}`,
  );
  const critical = declined.filter((d) => d.severity === "critical").length;
  const warning =
    critical > 0
      ? `\n⚠️ ${critical} declined suggestion(s) were rated critical. Check them before committing.`
      : "";
  return `🚫 The implementer declined ${declined.length} suggestion(s) without changing the code:\n${lines.join("\n")}${warning}`;
}

/**
 * Explains why --auto-commit must stop when the implementer declined a critical suggestion: an
 * unattended run would otherwise commit it with no human looking at the decline.
 * Every critical decline from the whole run counts, even one a later reviewer did not raise
 * again: suggestion IDs and wording change between review passes, so a later pass cannot be
 * shown to have resolved or accepted it, and an unattended run fails closed instead.
 * Returns an empty string when auto-commit may proceed.
 * @param {{declined?: Array<{id: number, severity?: string, text?: string}>}} [loopResult] - The review loop result
 * @returns {string}
 */
export function autoCommitBlockReason(loopResult = {}) {
  const declined = loopResult?.declined;
  const critical = Array.isArray(declined)
    ? declined.filter((d) => d.severity === "critical")
    : [];
  if (critical.length === 0) {
    return "";
  }
  // Suggestion IDs restart in each review pass, so the declines are named by their text
  const items = critical
    .map((d) => `\n  - ${d.text || `suggestion #${d.id}`}`)
    .join("");
  return `❌ Auto-commit skipped: the implementer declined ${critical.length} critical suggestion(s):${items}\nA later review pass may have addressed them, but an unattended run cannot confirm that. The changes are left uncommitted; review the declines above, then commit manually.`;
}

/**
 * Explains why the plan approval prompt cannot run: without a terminal on stdin, an unattended
 * run (for example cron with only --auto-commit) would block on the prompt or end at EOF.
 * Returns an empty string when the plan is approved by flag or the prompt can be shown.
 * @param {{autoApproved: boolean, stdinIsTTY: boolean}} options
 * @returns {string}
 */
export function planApprovalPromptError({ autoApproved, stdinIsTTY }) {
  if (autoApproved || stdinIsTTY) {
    return "";
  }
  return "❌ Plan approval needs an interactive terminal, and stdin is not one. For an unattended run, pass --approve-plan (or --yes) to approve the plan, or --non-interactive.";
}

export const USAGE = `
Usage: node orchestrator.js [options]

Options:
  -u, --use-case <1-6>          Select use case (1: Bugfix, 2: Feature, 3: Refactor, 4: Test, 5: PR Comments, 6: Review Loop)
      --review-loop             Shortcut for --use-case 6 (review staged code against active plan)
      --pr-comments             Shortcut for --use-case 5
  -t, --task, --objective <str> Task objective for cases 1-4
  -y, --yes, --approve-plan     Automatically approve active plan without interactive prompt
      --no-commit               Skip Phase 4 commit prompt and exit after successful review
      --auto-commit             Automatically commit changes using generated commit message
      --non-interactive         Run non-interactively (enables --approve-plan and defaults to --no-commit)
  -h, --help                    Show this help message
`.trim();

export function parseOrchestratorArgs(args = []) {
  if (args.includes("-h") || args.includes("--help")) {
    return {
      useCase: "",
      objective: "",
      approvePlan: false,
      noCommit: false,
      autoCommit: false,
      nonInteractive: false,
      help: true,
    };
  }

  const program = new Command();
  program
    .option("-u, --use-case <type>", "Select use case (1-6)")
    .option("--review-loop", "Shortcut for --use-case 6")
    .option("--pr-comments", "Shortcut for --use-case 5")
    .option("-t, --task <str>", "Task objective")
    .option("--objective <str>", "Task objective")
    .option("-y, --yes", "Automatically approve active plan", false)
    .option("--approve-plan", "Automatically approve active plan", false)
    .option("--skip-commit", "Skip Phase 4 commit prompt", false)
    .option("--no-commit", "Skip Phase 4 commit prompt")
    .option("--noCommit", "Skip Phase 4 commit prompt", false)
    .option("--auto-commit", "Automatically commit changes", false)
    .option("--non-interactive", "Run non-interactively", false)
    .option("--noninteractive", "Run non-interactively", false)
    .exitOverride((err) => {
      throw err;
    });

  try {
    program.parse(args, { from: "user" });
    const opts = program.opts();

    // Check if non-interactive mode was triggered by either flag
    const isNonInteractive = Boolean(
      opts.nonInteractive || opts.noninteractive,
    );
    const hasExplicitNoCommit = Boolean(
      opts.noCommit || opts.commit === false || opts.skipCommit,
    );

    if (hasExplicitNoCommit && opts.autoCommit) {
      return {
        error:
          "CLI Argument Error: Cannot specify both --no-commit and --auto-commit simultaneously.",
      };
    }

    return {
      useCase: opts.reviewLoop
        ? "6"
        : opts.prComments
          ? "5"
          : opts.useCase || "",
      objective: opts.task || opts.objective || "",
      approvePlan: Boolean(opts.yes || opts.approvePlan || isNonInteractive),
      noCommit: hasExplicitNoCommit || (isNonInteractive && !opts.autoCommit),
      autoCommit: Boolean(opts.autoCommit),
      nonInteractive: isNonInteractive,
      help: false,
    };
  } catch (err) {
    if (
      err.code === "commander.help" ||
      err.code === "commander.helpDisplayed"
    ) {
      return { help: true };
    }
    return { error: `CLI Argument Error: ${err.message}` };
  }
}

let isShuttingDown = false;

/**
 * Installs the orchestrator's crash and SIGINT handlers. Called only when this module is the
 * process entry point, so importing it (e.g. from tests) does not change process-wide behavior.
 */
function registerProcessHandlers() {
  // Prevent unhandled AbortError from crashing Node process when SDK streams abort
  process.on("uncaughtException", (err, origin) => {
    if (isAbortError(err)) {
      return;
    }
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    console.error(`❌ Uncaught exception (${origin}):`, err);
    try {
      if (rl) {
        rl.close();
      }
    } catch (closeErr) {
      console.debug(
        `[DEBUG] Error closing readline interface: ${closeErr?.message || closeErr}`,
      );
    }

    try {
      flushLogs()
        .catch((cleanupErr) => {
          console.debug(
            `[DEBUG] Error during uncaughtException cleanup: ${cleanupErr?.message || cleanupErr}`,
          );
        })
        .finally(() => {
          process.exit(1);
        });
      const forceExitTimer = setTimeout(() => {
        process.exit(1);
      }, 2000);
      forceExitTimer.unref();
    } catch {
      process.exit(1);
    }
  });

  process.on("SIGINT", () => {
    if (isShuttingDown) {
      process.exit(130);
    }
    isShuttingDown = true;
    console.error("\n❌ Process interrupted by user (SIGINT).");
    try {
      if (rl) {
        rl.close();
      }
    } catch (closeErr) {
      console.debug(
        `[DEBUG] Error closing readline interface: ${closeErr?.message || closeErr}`,
      );
    }

    try {
      flushLogs()
        .catch((cleanupErr) => {
          console.debug(
            `[DEBUG] Error during SIGINT cleanup: ${cleanupErr?.message || cleanupErr}`,
          );
        })
        .finally(() => {
          process.exit(130);
        });
      const forceExitTimer = setTimeout(() => {
        process.exit(130);
      }, 2000);
      forceExitTimer.unref();
    } catch {
      process.exit(130);
    }
  });
}

const USE_CASES = {
  1: { name: "Bugfix", desc: "Address a problem the user is facing" },
  2: { name: "Feature", desc: "Add a new feature the user would like" },
  3: { name: "Refactor", desc: "Refactor something without changing behavior" },
  4: { name: "Test", desc: "Add new tests without changing behavior" },
  5: { name: "PR Comments", desc: "Address PR comments programmatically" },
  6: {
    name: "Review Loop",
    desc: "Iterative loop to review staged code until no changes exist",
  },
};

// Define custom tool for human-in-the-loop clarification during planning
const askUserTool = tool(
  {
    name: "ask_user",
    description:
      "Ask the human user a clarifying question when critical setup or context details are missing.",
    inputSchema: z.object({
      question: z
        .string()
        .describe("The exact clarifying question to prompt the user with."),
    }),
  },
  async (params) => {
    if (!rl) {
      return {
        answer:
          "User is running non-interactively. Proceed with best engineering judgement.",
      };
    }
    console.log(`\n\n🤖 [Agent requested input]: ${params.question}`);
    const answer = await rl.question("👉 Your Answer: ");
    return { answer };
  },
);

/**
 * Main Orchestrated Workflow Execution
 */
async function main() {
  const cliOptions = parseOrchestratorArgs(process.argv.slice(2));
  if (cliOptions.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (cliOptions.error) {
    console.error(`❌ ${cliOptions.error}`);
    process.exit(1);
  }

  try {
    const isNonInteractive = Boolean(cliOptions.nonInteractive);

    // Checked before any model session runs, so an unattended run fails before it spends tokens
    const autoApproved = Boolean(cliOptions.approvePlan || isNonInteractive);
    const approvalError = planApprovalPromptError({
      autoApproved,
      stdinIsTTY: Boolean(process.stdin.isTTY),
    });
    if (approvalError) {
      console.error(approvalError);
      process.exitCode = 1;
      return;
    }

    if (!isNonInteractive) {
      getReadline();
    }

    const { models } = await initializeAgentRunner();
    const repoRoot = await getRepoRoot();
    console.log("\n==================================================");
    console.log("🤖 [Gemini CLI Orchestrator] - Modular Pipeline");
    console.log("==================================================");

    // Step 1: Use Case Selection
    let selection = cliOptions.useCase || "";
    if (!selection) {
      if (isNonInteractive) {
        console.error(
          "❌ Error: In non-interactive mode, --use-case <1-6> (or --review-loop) must be specified.",
        );
        process.exitCode = 1;
        return;
      }
      console.log("\n🎯 Select your interaction use case:");
      for (const [key, uc] of Object.entries(USE_CASES)) {
        console.log(`  ${key}) [${uc.name}] - ${uc.desc}`);
      }

      while (!USE_CASES[selection]) {
        const inputSel = await rl.question("\n👉 Selection (1-6): ");
        selection = inputSel.trim();
        if (!USE_CASES[selection]) {
          console.log(
            "⚠️ Invalid selection. Please enter a number between 1 and 6.",
          );
        }
      }
    } else if (!USE_CASES[selection]) {
      console.error(
        `❌ Error: Invalid use case selection: "${selection}". Expected a number between 1 and 6.`,
      );
      process.exitCode = 1;
      return;
    }

    const useCase = USE_CASES[selection];
    console.log(`\n🚀 Starting Tailored Workflow for: [${useCase.name}]`);

    let objective;
    if (selection === "6") {
      const currentPlanPath = path.join(repoRoot, "plans/current.md");
      if (!(await exists(currentPlanPath))) {
        console.error(
          "❌ Error: plans/current.md not found. An existing plan is required to run the review loop.",
        );
        process.exitCode = 1;
        return;
      }
      const planText = await fs.readFile(currentPlanPath, "utf8");
      const match = planText.match(
        /## (?:🎯 )?OBJECTIVE\s+([\s\S]*?)(?=\n## |$)/,
      );
      const rawObjective = match
        ? match[1].trim()
        : "Review staged code against existing plan in plans/current.md";
      // Take the first non-empty paragraph and apply a character ceiling to prevent excessively long strings / branch names
      const firstParagraph = rawObjective.split(/\n\s*\n/)[0].trim();
      if (firstParagraph.length <= 200) {
        objective = firstParagraph;
      } else {
        const truncated = Array.from(firstParagraph).slice(0, 200).join("");
        const lastSpace = truncated.lastIndexOf(" ");
        objective = (
          lastSpace > 50 ? truncated.slice(0, lastSpace) : truncated
        ).trim();
      }
      console.log(
        `ℹ️ Review Loop will use existing plan from plans/current.md (Objective: "${objective.slice(0, 80)}...")`,
      );
    } else if (cliOptions.objective) {
      objective = cliOptions.objective;
    } else if (selection === "5") {
      objective = "Address open PR review comments";
      console.log(`ℹ️ Auto-assigned PR Remediation Objective: "${objective}"`);
    } else {
      if (isNonInteractive) {
        console.error(
          "❌ Error: In non-interactive mode, --task / --objective must be specified.",
        );
        process.exitCode = 1;
        return;
      }
      objective = await rl.question("\n🎯 Enter your objective/task: ");
      if (!objective || objective.trim() === "") {
        console.error("❌ Error: An objective is required.");
        process.exitCode = 1;
        return;
      }
    }

    const planSchema = z.object({
      title: z.string(),
      objective: z.string(),
      scope_boundaries: z.object({
        in_scope: z.array(z.string()),
        out_of_scope: z.array(z.string()),
      }),
      exit_criteria: z.array(z.string()),
      implementation_tasks: z.array(z.string()),
    });

    // ==========================================
    // PHASE 1: PLANNING (Read-Only)
    // ==========================================
    console.log("\n--- 📂 Phase 1: Planning ---");
    let planApproved = false;
    let planFileFound = null;

    // Tailored planning logic per Use Case
    if (selection === "5") {
      // PR COMMENTS: Skip planning completely and fetch comments programmatically
      console.log(
        "PR Comments workflow selected. Fetching comments programmatically via script...",
      );
      try {
        const comments = await getPRComments();
        console.log("\n=== RETRIEVED PR COMMENTS ===");
        console.log(comments);
        console.log("==============================\n");

        const autoPlan = {
          title: `Address PR Comments: ${objective}`,
          objective: objective,
          scope_boundaries: {
            in_scope: [
              "Address review findings and conversation comments in the fetched list.",
            ],
            out_of_scope: [
              "Any changes unrelated to the requested PR review feedback.",
            ],
          },
          exit_criteria: [
            "All identified issues in the comments are resolved.",
            "Tests and linters pass cleanly.",
          ],
          implementation_tasks: [
            "Analyze review feedback.",
            "Surgically update corresponding source files.",
          ],
        };
        if (!(await savePlanFromJSON(autoPlan))) {
          console.error("❌ Failed to save plan file to disk.");
          process.exitCode = 1;
          return;
        }
        console.log(
          "✅ Generated deterministic implementation plan from PR Comments context.",
        );
      } catch (err) {
        console.error(`❌ Failed to fetch PR comments: ${err?.message || err}`);
        process.exitCode = 1;
        return;
      }
    } else if (selection === "3") {
      // REFACTOR: Generate a deterministic refactor plan programmatically
      console.log(
        "Refactor workflow selected. Generating deterministic plan...",
      );
      const autoPlan = {
        title: `Refactor: ${objective}`,
        objective: objective,
        scope_boundaries: {
          in_scope: [
            "Refactor targeted components to improve readability or structure.",
            "Ensure exact same behavioral outputs.",
          ],
          out_of_scope: [
            "Changing public APIs.",
            "Adding new features or fixing unrelated bugs.",
          ],
        },
        exit_criteria: [
          "Behavioral coverage remains identical.",
          "All tests and linters pass cleanly with zero new warnings.",
        ],
        implementation_tasks: [
          "Examine existing target modules.",
          "Apply clean architecture and DRY principles surgically.",
        ],
      };
      try {
        if (!(await savePlanFromJSON(autoPlan))) {
          console.error("❌ Failed to save plan file to disk.");
          process.exitCode = 1;
          return;
        }
      } catch (err) {
        console.error(
          `❌ Failed to save plan file to disk: ${err?.message || err}`,
        );
        process.exitCode = 1;
        return;
      }
      console.log("✅ Generated deterministic Refactor implementation plan.");
    } else if (selection === "4") {
      // TEST: Generate a deterministic testing plan programmatically
      console.log(
        "Add Tests workflow selected. Generating deterministic plan...",
      );
      const autoPlan = {
        title: `Add Tests: ${objective}`,
        objective: objective,
        scope_boundaries: {
          in_scope: [
            "Adding or expanding automated test files (e.g. *_test.go, *.test.*, *.spec.*, test_*.*, or files under test directories).",
          ],
          out_of_scope: [
            "Modifying any non-test product files (files outside of test files).",
          ],
        },
        exit_criteria: [
          "Test coverage is expanded successfully.",
          "New tests pass cleanly.",
          "No changes made to product code.",
        ],
        implementation_tasks: [
          "Analyze target code paths requiring test coverage.",
          "Write or expand unit / integration tests.",
        ],
      };
      try {
        if (!(await savePlanFromJSON(autoPlan))) {
          console.error("❌ Failed to save plan file to disk.");
          process.exitCode = 1;
          return;
        }
      } catch (err) {
        console.error(
          `❌ Failed to save plan file to disk: ${err?.message || err}`,
        );
        process.exitCode = 1;
        return;
      }
      console.log("✅ Generated deterministic Testing implementation plan.");
    } else if (selection === "6") {
      // REVIEW LOOP: Preserve existing plans/current.md and proceed directly to review
      console.log(
        "Review Loop workflow selected. Preserving existing plans/current.md...",
      );
    } else {
      // BUGFIX & FEATURE: Run standard agent planning with user-interview capabilities
      console.log(
        "Bugfix/Feature workflow selected. Invoking @planner agent...",
      );
      const planConfig = await loadAgentInstructions("planner");
      const planPrompt = `Objective: "${objective}".\nPlease conduct your user interview using the \`ask_user\` tool (intent = "clarification"). Once you have all the context you need, generate the implementation plan as a strict JSON block according to your system instructions. Do not write any files to disk yourself.

Your final JSON response must strictly conform to this schema:
\`\`\`json
{
  "title": "Clear implementation plan title",
  "objective": ${JSON.stringify(objective)},
  "scope_boundaries": {
    "in_scope": ["Specific files or components to touch"],
    "out_of_scope": ["Things not to touch or refactor"]
  },
  "exit_criteria": ["Testable definition of done criteria"],
  "implementation_tasks": ["Actionable step 1", "Actionable step 2"]
}
\`\`\``;

      const planSystemInstructions =
        planConfig.instructions ||
        `You are strictly in PLANNING phase (Phase 1). Do NOT modify any source files. You must formulate a complete plan JSON and output it directly.`;

      try {
        const planResult = await runAgentSession({
          initialPrompt: planPrompt,
          systemInstructions: planSystemInstructions,
          requestedModel: planConfig.model,
          blockTools: [
            "write_file",
            "replace",
            "create_file",
            "edit_file",
            "run_shell_command",
          ],
          customTools: [askUserTool],
          rl,
        });

        const validatedPlan = await validateAgentOutput(
          planResult,
          planSchema,
          planConfig?.model || models?.flash,
        );
        if (!validatedPlan) {
          console.error(
            "❌ Failed to parse plan JSON output from planner agent. Raw output:",
          );
          console.error(
            `\n--- RAW OUTPUT START ---\n${planResult}\n--- RAW OUTPUT END ---\n`,
          );
          process.exitCode = 1;
          return;
        }
        const success = await savePlanFromJSON(validatedPlan, objective);
        if (!success) {
          console.error("❌ Failed to save plan file to disk.");
          process.exitCode = 1;
          return;
        }
      } catch (err) {
        console.error(`❌ Plan generation failed: ${err?.message || err}`);
        process.exitCode = 1;
        return;
      }
    }

    // Display the plan and gate approval
    const possiblePlanPaths = [path.join(repoRoot, "plans/current.md")];
    for (const p of possiblePlanPaths) {
      if (await exists(p)) {
        planFileFound = p;
        break;
      }
    }

    if (planFileFound) {
      console.log("\n======================================");
      console.log(
        `📄 CURRENT PLAN (${path.relative(repoRoot, planFileFound)}):`,
      );
      console.log("======================================");
      const planContent = await fs.readFile(planFileFound, "utf8");
      console.log(planContent);
      console.log("======================================\n");
    } else {
      console.error(
        "❌ Error: plans/current.md not found. Gating fails-closed.",
      );
      process.exitCode = 1;
      return;
    }

    if (autoApproved) {
      console.log("✅ Plan approved automatically via CLI flag.");
    } else {
      while (!planApproved) {
        const userApprove = await rl.question(
          "👉 Do you approve the plan? (yes/no): ",
        );
        if (userApprove.trim().toLowerCase() === "yes") {
          planApproved = true;
          console.log("\n✅ Plan approved by developer!");
        } else {
          console.log("❌ Plan rejected. Exiting orchestrator.");
          return;
        }
      }
    }

    // Check if on main or master, sync, and branch out
    try {
      const switchBranchScript = path.join(
        repoRoot,
        ".gemini/skills/git/scripts/switch-branch.js",
      );
      const { stdout: branchOutput } = await execFileAsync(
        process.execPath,
        [switchBranchScript, "--current"],
        {
          cwd: repoRoot,
        },
      );
      const currentBranch = branchOutput.trim();
      if (PREFERRED_DEFAULT_BRANCHES.includes(currentBranch)) {
        console.log(
          `\n🌿 Currently on "${currentBranch}" branch. Syncing and creating a new working branch...`,
        );

        const prefixMap = {
          1: "bugfix",
          2: "feature",
          3: "refactor",
          4: "test",
          5: "pr-comments",
          6: "review-loop",
        };
        const prefix = prefixMap[selection] || "task";
        const sanitizedObjective =
          objective
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .substring(0, 50)
            .replace(/^-+|-+$/g, "") || "working-branch";
        let newBranch = `${prefix}/${sanitizedObjective}`;

        // If the branch already exists, append a random ID
        try {
          await execFileAsync(
            process.execPath,
            [switchBranchScript, "--check", newBranch],
            { cwd: repoRoot },
          );
          const randomId = crypto.randomBytes(4).toString("hex");
          newBranch = `${newBranch}-${randomId}`;
        } catch (err) {
          // Branch does not exist, safe to use as is
          console.debug(
            `[DEBUG] Branch refs/heads/${newBranch} does not exist: ${err?.message || err}`,
          );
        }

        const createBranchScript = path.join(
          repoRoot,
          ".gemini/skills/git/scripts/create-branch.js",
        );
        await execFileAsync(
          process.execPath,
          [createBranchScript, newBranch, currentBranch],
          { cwd: repoRoot },
        );
        console.log(`✅ Checked out new branch: ${newBranch}`);
      }
    } catch (err) {
      console.error(`❌ Branch creation failed: ${err?.message || err}`);
      process.exitCode = 1;
      return;
    }

    // ==========================================
    // PHASE 2: IMPLEMENTATION (Write Access)
    // ==========================================
    console.log("\n--- 🔨 Phase 2: Implementation ---");

    if (selection === "6") {
      console.log(
        "ℹ️ Review Loop selected - skipping Phase 2 initial implementation.",
      );
    } else {
      console.log("Transitioning to Implementation phase with write tools...");

      // Load active plan content so the agent has direct access without wasting turns
      const activePlanPath =
        planFileFound || path.join(repoRoot, "plans/current.md");
      let activePlanContent = "";
      try {
        activePlanContent = await fs.readFile(activePlanPath, "utf8");
      } catch (err) {
        console.warn(
          `[WARN] Could not load active plan from ${activePlanPath}: ${err?.message || err}`,
        );
      }

      let implementInstructions = `You are in the IMPLEMENTATION phase (Phase 2). 
Implement the approved plan meticulously and surgically. The full active plan from 'plans/current.md' is already embedded below in <active_plan>. Do NOT waste turns reading it from disk.`;

      if (selection === "4") {
        // Strictly restrict the agent to test files
        implementInstructions += `\n⚠️ STRICT CONSTRAINT: You are ONLY allowed to write or modify test files (e.g. *_test.go, *.test.*, *.spec.*, test_*.*, or files under test directories). DO NOT modify any product files.`;
      }

      const implementPrompt = `Objective: "${objective}".
Please implement the approved plan documented in 'plans/current.md' meticulously and surgically.
The full active plan from 'plans/current.md' is embedded directly below. Do NOT execute tools or commands to read 'plans/current.md' from disk.
Once you have fully finished your implementation, stop.

<active_plan>
${activePlanContent}
</active_plan>`;

      try {
        await runAgentSession({
          initialPrompt: implementPrompt,
          systemInstructions: implementInstructions,
          requestedModel: models.pro,
          rl,
        });
        console.log("\n✅ Implementation session completed.");
      } catch (err) {
        console.error(`❌ Implementation failed: ${err?.message || err}`);
        process.exitCode = 1;
        return;
      }

      // Programmatic verification of scope boundaries
      if (selection === "4") {
        const passed = await verifyTestScopeBoundaries(repoRoot);
        if (!passed) {
          process.exitCode = 1;
          return;
        }
      }
    }

    // ==========================================
    // PHASE 3: AUTOMATED QA REVIEW
    // ==========================================
    console.log("\n--- 🛡️ Phase 3: Automated QA Review ---");

    let reviewScopeFiles = null;
    let stagedFiles = null;
    let initialUnstagedPaths = null;
    if (selection === "6") {
      // Capture only the intended staged scope for use case 6 (review staged code)
      stagedFiles = await getStagedDiffFiles(repoRoot);
      if (stagedFiles.length === 0) {
        console.error(
          "❌ Error: No staged changes found in index to review. Please stage changes with stage-files.js or git add before running the review loop.",
        );
        process.exitCode = 1;
        return;
      }
      reviewScopeFiles = new Set(stagedFiles);

      // Check for partially staged files (files with both staged and unstaged changes)
      const unstagedModFiles = await getUnstagedDiffFiles(repoRoot);
      const partiallyStaged = unstagedModFiles.filter((p) =>
        isFileInReviewScope(p, reviewScopeFiles),
      );
      if (partiallyStaged.length > 0) {
        console.error(
          `❌ Error: Cannot review partially staged files. The following file(s) contain both staged and unstaged changes:\n  ${partiallyStaged.join("\n  ")}\nPlease stage all intended changes or stash unstaged changes before running the review loop.`,
        );
        process.exitCode = 1;
        return;
      }

      // Identify any unstaged/untracked files outside the staged scope and preserve them untouched
      const workingTreePaths = await getWorkingTreePaths(repoRoot);
      const unstagedPaths = workingTreePaths.filter(
        (p) => !isFileInReviewScope(p, reviewScopeFiles),
      );
      initialUnstagedPaths = new Set(unstagedPaths);
      if (unstagedPaths.length > 0) {
        console.log(
          `ℹ️ Preserving ${unstagedPaths.length} unstaged/untracked working-tree path(s) outside staged review scope.`,
        );
      }
    } else {
      // Stage changes so any new untracked or modified files from Phase 2 are included in the baseline diff
      try {
        const stageScript = path.join(
          repoRoot,
          ".gemini/skills/git/scripts/stage-files.js",
        );
        await execFileAsync(
          process.execPath,
          [stageScript, "--all", "--include-untracked"],
          {
            cwd: repoRoot,
          },
        );
      } catch (err) {
        const errText =
          typeof err === "string"
            ? err
            : `${err?.message || ""} ${err?.stderr || ""}`;
        if (
          errText.includes("No files specified to stage") ||
          errText.includes("No files to stage")
        ) {
          console.debug(
            "[DEBUG] Working tree already clean or staged before QA review loop.",
          );
        } else {
          console.error(
            `❌ Failed closed: Could not stage files before QA review loop: ${errText.trim() || "Unknown error"}`,
          );
          process.exitCode = 1;
          return;
        }
      }
    }

    const planPath = planFileFound || path.join(repoRoot, "plans/current.md");
    console.log(
      "\n🔄 Initiating Multi-Agent Ralph Review Loop (Thinking Reviewer -> Flash-Lite Tally -> Pro/Flash Implementer)...",
    );

    const loopResult = await runReviewRalphLoop({
      repoRoot,
      planPath,
      requireInitialDiff: selection === "6",
      stageBeforeIteration: selection !== "6",
      captureState:
        selection === "6"
          ? (opts) =>
            captureGitState({
              ...opts,
              stageBeforeIteration: false,
              stagedOnly: true,
              scopedFiles: Array.from(reviewScopeFiles || stagedFiles),
            })
          : null,
      implementationCaptureState:
        selection === "6"
          ? async (opts) => {
            const currentPaths = await getWorkingTreePaths(repoRoot);
            const activeScopedFiles = new Set(
              reviewScopeFiles || stagedFiles,
            );
            for (const p of currentPaths) {
              if (!(
                initialUnstagedPaths &&
                  isFileInReviewScope(p, initialUnstagedPaths)
              )) {
                activeScopedFiles.add(p);
              }
            }
            return captureGitState({
              ...opts,
              stageBeforeIteration: false,
              stagedOnly: false,
              scopedFiles: Array.from(activeScopedFiles),
            });
          }
          : null,
      stageFn:
        selection === "6"
          ? async ({ repoRoot: root }) => {
            const currentPaths = await getWorkingTreePaths(root);
            const filesToStage = currentPaths.filter(
              (p) =>
                isFileInReviewScope(p, reviewScopeFiles) ||
                  !(
                    initialUnstagedPaths &&
                    isFileInReviewScope(p, initialUnstagedPaths)
                  ),
            );
            if (filesToStage.length > 0) {
              for (const file of filesToStage) {
                reviewScopeFiles.add(file);
              }
              await stageReviewedFiles(root, filesToStage);
            }
          }
          : null,
      proModel: models.pro,
      flashModel: models.flash,
      flashLiteModel: models.flash_lite,
      proReviewIterations: 3,
      proImplementationIterations: 1,
      implementerInstructions:
        selection === "4"
          ? `${DEFAULT_IMPLEMENTER_INSTRUCTIONS}\n⚠️ STRICT CONSTRAINT: You are ONLY allowed to write or modify test files (e.g. *_test.go, *.test.*, *.spec.*, test_*.*, or files under test directories). DO NOT modify any product files.`
          : DEFAULT_IMPLEMENTER_INSTRUCTIONS,
      sessionRunner: runAgentSession,
      validator: (args) =>
        // DEFAULT_QA_COMMANDS run lint.js/test.js all with process.execPath rather than
        // whichever `node` is first on PATH. validationCommands below is only prompt text
        // for the agent, which runs the commands in its own shell.
        runQAPipeline({
          ...args,
          fix: false,
          commands: [...DEFAULT_QA_COMMANDS],
        }),
      validationCommands: [
        "node .gemini/skills/code-validation/scripts/lint.js all",
        "node .gemini/skills/code-validation/scripts/test.js all",
      ],
      rl,
      maxIterations: 15,
      maxTurnsPerSession: 20,
    });

    if (!loopResult.completed || !loopResult.success) {
      console.error(
        `\n❌ Ralph Review Loop finished without full convergence: ${loopResult.reason}`,
      );
      process.exitCode = 1;
      return;
    }

    console.log(
      `\n🟢 Ralph Review Loop completed successfully (${loopResult.iterations} iteration(s)).`,
    );
    const declinedSummary = formatDeclinedSuggestions(loopResult.declined);
    if (declinedSummary) {
      console.log(`\n${declinedSummary}`);
    }

    // For test use case, re-verify scope boundaries after review loop implementations
    if (selection === "4") {
      const passed = await verifyTestScopeBoundaries(repoRoot);
      if (!passed) {
        process.exitCode = 1;
        return;
      }
    }

    if (selection === "6") {
      console.log("\n--- 📦 Final Review & Summary ---");
      const currentPaths = await getWorkingTreePaths(repoRoot);
      const filesToStage = currentPaths.filter(
        (p) =>
          isFileInReviewScope(p, reviewScopeFiles) ||
          !(
            initialUnstagedPaths && isFileInReviewScope(p, initialUnstagedPaths)
          ),
      );

      if (filesToStage.length > 0) {
        for (const file of filesToStage) {
          reviewScopeFiles.add(file);
        }
        try {
          await stageReviewedFiles(repoRoot, filesToStage);
        } catch (err) {
          const errText =
            typeof err === "string"
              ? err
              : `${err?.message || ""} ${err?.stderr || ""}`;
          if (
            errText.includes("No files specified to stage") ||
            errText.includes("No files to stage")
          ) {
            console.debug(
              "[DEBUG] Working tree already clean or staged during review loop Phase 3.",
            );
          } else {
            console.error(
              `❌ Failed closed: Could not stage files in review loop Phase 3: ${errText.trim() || "Unknown error"}`,
            );
            process.exitCode = 1;
            return;
          }
        }
      }
      const diffText = await getStagedGitDiff(
        repoRoot,
        Array.from(reviewScopeFiles),
      );
      if (!diffText || diffText.trim() === "") {
        console.log("✅ No changes were made in the review loop.");
        return;
      }
      const initialDiffHash = crypto
        .createHash("sha256")
        .update(stripDiffMetadata(diffText))
        .digest("hex");

      console.log(
        "Asking Gemini to generate a summary, commit message, and PR description...",
      );
      const summaryPrompt = buildSummaryPrompt(diffText);

      const summaryMsg = await runAgentSession({
        initialPrompt: summaryPrompt,
        systemInstructions:
          "You are a technical reviewer. Summarize the changes provided without modifying any files or calling tools.",
        requestedModel: models.flash || models.pro,
        maxTurnsOverride: 1,
        requireTopic: false,
        isolate: true,
        rl,
      });

      console.log("\n======================================");
      console.log("📝 FINAL REVIEW SUMMARY:");
      console.log("======================================");
      console.log(summaryMsg);
      console.log("======================================\n");

      if (cliOptions.autoCommit) {
        const blockReason = autoCommitBlockReason(loopResult);
        if (blockReason) {
          console.error(blockReason);
          process.exitCode = 1;
          return;
        }
        console.log("Auto-committing changes from review loop...");
        const diffFiles = await getStagedDiffFiles(repoRoot);
        const reviewedPaths = reviewScopeFiles
          ? diffFiles.filter((p) => isFileInReviewScope(p, reviewScopeFiles))
          : diffFiles;

        if (reviewedPaths.length === 0) {
          console.error(
            "❌ Commit Error: No modified files detected relative to HEAD within review scope.",
          );
          process.exitCode = 1;
          return;
        }

        const commitPrompt = buildCommitMessagePrompt(diffText);
        const defaultMsgRaw = await runAgentSession({
          initialPrompt: commitPrompt,
          systemInstructions:
            "You are a professional software engineer. Generate a single-line conventional commit message with NO quotes, markdown, or preambles.",
          requestedModel: models.flash_lite || models.flash,
          maxTurnsOverride: 1,
          requireTopic: false,
          isolate: true,
          rl,
        });
        const defaultMsg = defaultMsgRaw.trim().replace(/^['"`]+|['"`]+$/g, "");
        console.log(`Auto-committing: "${defaultMsg}"`);

        try {
          const verifyHash = async () =>
            (await restageAndHashReviewedDiff(
              repoRoot,
              reviewedPaths,
              Array.from(reviewScopeFiles),
            )) === initialDiffHash;
          const outcome = await commitVerifiedPaths(
            defaultMsg,
            repoRoot,
            reviewedPaths,
            verifyHash,
          );
          if (!outcome.committed) {
            console.error(
              verifiedCommitFailureMessage(
                outcome.reason,
                restagedMismatchMessage(reviewedPaths),
              ),
            );
            process.exitCode = 1;
            return;
          }
          console.log(
            "🔒 Cryptographic diff hash verified, and the commit records exactly the verified diff.",
          );
          console.log("🟢 Changes committed successfully!");
          return;
        } catch (err) {
          console.error(
            `❌ Commit failed:\n${err?.message || err}\n${err?.stderr || ""}`.trimEnd(),
          );
          process.exitCode = 1;
          return;
        }
      }

      console.log(
        "✅ Review loop complete. Please review the changes, commit, and push manually.",
      );
      return;
    }

    // ==========================================
    // PHASE 4: FINAL USER REVIEW & COMMIT
    // ==========================================
    console.log("\n--- 📦 Phase 4: Final User Review & Commit ---");

    const diffText = await getGitDiff();
    if (!diffText || diffText.trim() === "") {
      console.log(
        "🟢 QA passed but no changes were detected in Git. Session complete!",
      );
      return;
    }

    const initialDiffHash = crypto
      .createHash("sha256")
      .update(stripDiffMetadata(diffText))
      .digest("hex");

    console.log("\n======================================");
    console.log("🔍 PROPOSED CHANGES (git diff):");
    console.log("======================================");
    console.log(diffText);
    console.log("======================================\n");
    // Untracked-file fingerprints in the diff use a per-run key, so the hash is comparable only within this run
    console.log(
      `🔐 Session Diff Hash (SHA-256, this run only): ${initialDiffHash}\n`,
    );

    const workingTreePaths = await getWorkingTreePaths(repoRoot);
    const diffFiles = await getDiffFiles(repoRoot);
    const reviewedPaths = Array.from(
      new Set([...workingTreePaths, ...diffFiles]),
    );

    if (reviewedPaths.length === 0) {
      console.log(
        "🟢 QA passed but no changes were detected in Git relative to HEAD. Session complete!",
      );
      return;
    }

    if (cliOptions.noCommit) {
      console.log(
        "ℹ️ Non-interactive mode (--no-commit) specified. Skipping commit.",
      );
      return;
    }

    const verifyWorkingTreeHash = async () =>
      crypto
        .createHash("sha256")
        .update(stripDiffMetadata(await getGitDiff()))
        .digest("hex") === initialDiffHash;

    if (cliOptions.autoCommit) {
      const blockReason = autoCommitBlockReason(loopResult);
      if (blockReason) {
        console.error(blockReason);
        process.exitCode = 1;
        return;
      }
      console.log("Asking Gemini to generate a commit message candidate...");
      const commitPrompt = buildCommitMessagePrompt(diffText);

      const defaultMsgRaw = await runAgentSession({
        initialPrompt: commitPrompt,
        systemInstructions:
          "You are a professional software engineer. Generate a single-line conventional commit message with NO quotes, markdown, or preambles.",
        requestedModel: models.flash_lite || models.flash,
        maxTurnsOverride: 1,
        requireTopic: false,
        isolate: true,
        rl,
      });

      const defaultMsg = defaultMsgRaw.trim().replace(/^['"`]+|['"`]+$/g, "");
      console.log(`Auto-committing: "${defaultMsg}"`);

      try {
        const outcome = await commitVerifiedPaths(
          defaultMsg,
          repoRoot,
          reviewedPaths,
          verifyWorkingTreeHash,
        );
        if (!outcome.committed) {
          console.error(
            verifiedCommitFailureMessage(
              outcome.reason,
              "❌ Cryptographic Verification Error: Active diff hash changed before auto-commit!",
            ),
          );
          process.exitCode = 1;
          return;
        }
        console.log(
          "🔒 Cryptographic diff hash verified, and the commit records exactly the verified diff.",
        );
        console.log("🟢 Changes committed successfully!");
        return;
      } catch (err) {
        console.error(
          `❌ Commit failed:\n${err?.message || err}\n${err?.stderr || ""}`.trimEnd(),
        );
        process.exitCode = 1;
        return;
      }
    }

    const finalApproval = await rl.question(
      "👉 Do you approve these changes for commit? (yes/no): ",
    );
    if (finalApproval.trim().toLowerCase() !== "yes") {
      console.log(
        "❌ Commit cancelled by developer. Sourcing/modifications are left in working directory.",
      );
      return;
    }

    // Cryptographic Verification: Calculate the hash again right before staging
    const preStagingDiff = await getGitDiff();
    const preStagingDiffHash = crypto
      .createHash("sha256")
      .update(stripDiffMetadata(preStagingDiff))
      .digest("hex");

    if (preStagingDiffHash !== initialDiffHash) {
      console.error(
        "❌ Cryptographic Verification Error: Active diff hash changed after user approval!",
      );
      process.exitCode = 1;
      return;
    }
    console.log("🔒 Cryptographic diff hash successfully verified!");

    console.log("Asking Gemini to generate a commit message candidate...");
    const commitPrompt = buildCommitMessagePrompt(diffText);

    const defaultMsgRaw = await runAgentSession({
      initialPrompt: commitPrompt,
      systemInstructions:
        "You are a professional software engineer. Generate a single-line conventional commit message with NO quotes, markdown, or preambles.",
      requestedModel: models.flash_lite || models.flash,
      maxTurnsOverride: 1,
      requireTopic: false,
      isolate: true,
      rl,
    });

    const defaultMsg = defaultMsgRaw.trim().replace(/^['"`]+|['"`]+$/g, "");

    let commitApproved = false;
    let finalMsg = "";

    while (!commitApproved) {
      console.log(`\nProposed commit message: "${defaultMsg}"`);
      const userMsg = await rl.question(
        "Enter commit message (or press enter for default): ",
      );
      const candidateMsg = userMsg.trim() || defaultMsg;

      if (!candidateMsg) {
        console.error(
          "❌ Error: Commit message is empty. Please enter a valid commit message.",
        );
        continue;
      }

      if (candidateMsg.length > 100) {
        console.error(
          `❌ Error: Commit message should be less than 100 characters (currently ${candidateMsg.length}).`,
        );
        continue;
      }

      // Programmatically validate message
      const validation = await validateMessage(candidateMsg, {
        repoRoot,
        files: reviewedPaths,
      });
      if (!validation.valid) {
        console.error(`❌ Error: ${validation.reason}`);
        console.log(
          "Please adjust your commit type or description according to conventional commit guidelines.",
        );
        continue;
      }

      finalMsg = candidateMsg;
      commitApproved = true;
    }

    // Re-verify after the message prompts: the working tree can change while waiting for input,
    // and commitVerifiedPaths also checks that the commit records exactly the verified diff
    console.log(`Committing: ${finalMsg}`);
    try {
      const outcome = await commitVerifiedPaths(
        finalMsg,
        repoRoot,
        reviewedPaths,
        verifyWorkingTreeHash,
      );
      if (!outcome.committed) {
        console.error(
          verifiedCommitFailureMessage(
            outcome.reason,
            "❌ Cryptographic Verification Error: Active diff hash changed before commit!",
          ),
        );
        process.exitCode = 1;
        return;
      }
      console.log("🟢 Changes committed successfully!");
    } catch (err) {
      console.error(
        `❌ Commit failed:\n${err?.message || err}\n${err?.stderr || ""}`.trimEnd(),
      );
      process.exitCode = 1;
      return;
    }
  } finally {
    if (rl) {
      try {
        rl.close();
      } catch (closeErr) {
        console.debug(
          `[DEBUG] Error closing readline interface: ${closeErr?.message || closeErr}`,
        );
      }
      rl = null;
    }
  }
}

if (isMainModule(import.meta.url)) {
  registerProcessHandlers();
  main()
    .catch((err) => {
      if (isShuttingDown) {
        return;
      }
      isShuttingDown = true;
      console.error(
        "❌ Fatal Orchestrator Error:",
        err?.stack || err?.message || err,
      );
      process.exitCode = 1;
    })
    .finally(async () => {
      try {
        if (rl) {
          rl.close();
        }
      } catch (closeErr) {
        console.debug(
          `[DEBUG] Error closing readline interface: ${closeErr?.message || closeErr}`,
        );
      }
      await flushLogs();
    });
}
