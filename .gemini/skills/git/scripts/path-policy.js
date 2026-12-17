import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { chunkPaths } from "./chunk-paths.js";

const execFileAsync = promisify(execFile);

/**
 * Returns true when a path.relative() result escapes its base directory.
 * Names that merely start with '..' (e.g. '..cache/file') stay inside the base.
 * @param {string} rel - Result of path.relative(base, target)
 * @returns {boolean} True if the target is outside the base directory
 */
export function isOutsideRoot(rel) {
  return (
    rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  );
}

/**
 * Reports whether `rel` is excluded given the entries `git ls-files -i --directory` printed:
 * an exact match, a path inside an excluded directory, or a directory that contains an
 * excluded entry. The repository root ('') contains every entry. Same rules as
 * codebase-search's isExcludedByAIExclude, which this skill cannot import (each skill is
 * packaged separately).
 * @param {string} rel - Repository-relative path without a trailing slash
 * @param {Set<string>} excluded - Entries without trailing slashes
 * @returns {boolean}
 */
function matchesExcluded(rel, excluded) {
  if (rel === "") {
    return excluded.size > 0;
  }
  if (excluded.has(rel)) {
    return true;
  }
  for (const entry of excluded) {
    if (entry.startsWith(`${rel}/`) || rel.startsWith(`${entry}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves symlinks in the parent directories of `abs` and in `repoRoot`, then returns the
 * repository-relative path, or null when it is still outside. The last component is not
 * resolved, so a symlink inside the repository is judged as itself, the way git treats it.
 * Missing trailing directories are kept as written after the nearest existing ancestor.
 * @param {string} repoRoot - Root of git repository
 * @param {string} abs - Absolute path to check
 * @returns {Promise<string|null>}
 */
async function canonicalRelative(repoRoot, abs) {
  let realRoot;
  try {
    realRoot = await fs.realpath(repoRoot);
  } catch {
    return null;
  }
  const trailing = [path.basename(abs)];
  let dir = path.dirname(abs);
  for (;;) {
    try {
      const realDir = await fs.realpath(dir);
      const rel = path
        .relative(realRoot, path.join(realDir, ...trailing))
        .replace(/\/+$/, "");
      return isOutsideRoot(rel) ? null : rel;
    } catch (err) {
      const parent = path.dirname(dir);
      if (err.code !== "ENOENT" || parent === dir) {
        return null;
      }
      trailing.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/**
 * Returns the paths that the repository's .aiexclude policy blocks. The policy is evaluated
 * by git with one `git ls-files -o -c -i --directory --exclude-from=.aiexclude` call per
 * chunk of paths (bounded by count and argv bytes), never one process per path. Paths are
 * absolute or relative to `repoRoot`, are passed as literal pathspecs, and a directory is
 * blocked when it contains an excluded entry. A path outside the repository (after resolving
 * symlinked parent directories) is an error.
 * Returns an empty list when .aiexclude does not exist; any other failure throws (fail closed).
 * @param {Array<string>} paths
 * @param {string} repoRoot - Root of git repository
 * @returns {Promise<Array<string>>} The blocked entries of `paths`, in input order
 */
export async function findAIExcludedPaths(paths, repoRoot) {
  if (!paths || paths.length === 0) {
    return [];
  }
  // Reject outside paths before looking for .aiexclude, so the error does not depend on the policy file.
  const rels = [];
  for (const p of paths) {
    let rel = path
      .relative(repoRoot, path.resolve(repoRoot, p))
      .replace(/\/+$/, "");
    if (isOutsideRoot(rel)) {
      // The same location may be spelled through a symlinked parent (e.g. /tmp vs /private/tmp).
      rel = await canonicalRelative(repoRoot, path.resolve(repoRoot, p));
      if (rel === null) {
        throw new Error(`Path '${p}' is outside the repository root.`);
      }
    }
    rels.push(rel);
  }

  try {
    await fs.access(path.join(repoRoot, ".aiexclude"));
  } catch (err) {
    if (err.code === "ENOENT") {
      return [];
    }
    throw new Error(`Failed to access .aiexclude policy: ${err.message}`, {
      cause: err,
    });
  }

  const excluded = new Set();
  // git rejects an empty pathspec, so the repository root is passed as '.'.
  const pathspecs = [...new Set(rels.map((rel) => rel || "."))];
  for (const chunk of chunkPaths(pathspecs)) {
    let stdout;
    try {
      ({ stdout } = await execFileAsync(
        "git",
        [
          "-C",
          repoRoot,
          "--literal-pathspecs",
          "ls-files",
          "-z",
          "-o",
          "-c",
          "-i",
          "--directory",
          "--exclude-from=.aiexclude",
          "--",
          ...chunk,
        ],
        { maxBuffer: 64 * 1024 * 1024 },
      ));
    } catch (err) {
      throw new Error(
        `Failed to evaluate .aiexclude policy: ${(err.stderr || err.message || "").trim()}`,
        {
          cause: err,
        },
      );
    }
    for (const entry of stdout.split("\0")) {
      const clean = entry.replace(/\/+$/, "");
      if (clean) {
        excluded.add(clean);
      }
    }
  }

  return paths.filter((_, idx) => matchesExcluded(rels[idx], excluded));
}

/**
 * Checks if a given path is excluded by .aiexclude policy.
 * @param {string} fullPath - Full absolute path to file
 * @param {string} repoRoot - Root of git repository
 * @returns {Promise<boolean>} True if blocked by .aiexclude
 */
export async function isExcludedByAIExclude(fullPath, repoRoot) {
  return (await findAIExcludedPaths([fullPath], repoRoot)).length > 0;
}
