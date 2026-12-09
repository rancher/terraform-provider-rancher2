#!/usr/bin/env node
import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import { simpleGit } from "simple-git";
import { isExcludedByAIExclude } from "./read-ignored-file.js";

/** Maximum number of paths passed to a single `git add` invocation. */
export const STAGE_CHUNK_SIZE = 100;

/**
 * Maximum argv bytes the paths of a single `git add` invocation may use. The OS limit
 * (ARG_MAX) covers argv plus the environment and is 1 MiB on macOS and usually 2 MiB on
 * Linux, so 64 KiB leaves ample headroom for the environment and the fixed git arguments.
 */
export const STAGE_CHUNK_MAX_BYTES = 64 * 1024;

/**
 * Splits paths into chunks bounded both by count and by argv byte size, so that deep or
 * unusually long paths cannot push a single `git add` past ARG_MAX (E2BIG). Each path
 * costs its UTF-8 length plus a NUL terminator and an argv pointer slot. A path that is
 * larger than the byte budget on its own still gets a chunk to itself.
 * @param {Array<string>} paths
 * @param {object} [options]
 * @param {number} [options.maxCount]
 * @param {number} [options.maxBytes]
 * @returns {Array<Array<string>>}
 */
export function chunkPaths(
  paths,
  { maxCount = STAGE_CHUNK_SIZE, maxBytes = STAGE_CHUNK_MAX_BYTES } = {},
) {
  const chunks = [];
  let current = [];
  let bytes = 0;
  for (const p of paths) {
    const size = Buffer.byteLength(p) + 1 + 8;
    if (
      current.length > 0 &&
      (current.length >= maxCount || bytes + size > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      bytes = 0;
    }
    current.push(p);
    bytes += size;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Stages one chunk of paths. If git rejects a pathspec that no longer exists, the chunk is
 * split into paths that exist (re-added, including broken symlinks) and paths that are gone
 * (removed from the index with `git rm --ignore-unmatch`).
 * @param {import('simple-git').SimpleGit} git
 * @param {string} root
 * @param {Array<string>} chunk
 * @returns {Promise<void>}
 */
async function addChunk(git, root, chunk) {
  try {
    // `--` ends option parsing so paths beginning with `-` are never read as git flags.
    await git.raw(["add", "--", ...chunk]);
  } catch (err) {
    if (!(err.message && err.message.includes("did not match any files"))) {
      throw err;
    }
    const existing = [];
    const missing = [];
    await Promise.all(
      chunk.map(async (file) => {
        const fullPath = path.isAbsolute(file)
          ? file
          : path.resolve(root, file);
        try {
          await fs.lstat(fullPath);
          existing.push(file);
        } catch (statErr) {
          if (statErr.code === "ENOENT" || statErr.code === "ENOTDIR") {
            missing.push(file);
          } else {
            throw statErr;
          }
        }
      }),
    );
    if (existing.length > 0) {
      await git.raw(["add", "--", ...existing]);
    }
    if (missing.length > 0) {
      await git.raw(["rm", "--ignore-unmatch", "--", ...missing]);
    }
  }
}

/**
 * Stages files safely, ensuring .aiexclude patterns are respected.
 * @param {object} params
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {Array<string>} [params.files]
 * @param {boolean} [params.all]
 * @param {boolean} [params.includeUntracked]
 * @returns {Promise<Array<string>>} List of staged files
 */
export async function stageFiles({
  git = simpleGit(),
  files = [],
  all = false,
  includeUntracked = false,
}) {
  const root = (await git.revparse(["--show-toplevel"])).trim();

  let targets = [...files];
  if (all || includeUntracked) {
    const args = ["-c", "core.quotepath=false", "ls-files"];
    if (all) {
      args.push("-m", "-d");
    }
    if (includeUntracked) {
      args.push("-o", "--exclude-standard");
    }
    const statusOutput = await git.raw(args);
    const listed = statusOutput
      .split("\n")
      .map((l) => l.trim().replace(/^"(.*)"$/, "$1"))
      .filter(Boolean);
    targets = [...new Set([...targets, ...listed])];
    if (targets.length === 0) {
      return [];
    }
  }

  if (targets.length === 0) {
    throw new Error("No files specified to stage.");
  }

  await Promise.all(
    targets.map(async (file) => {
      const fullPath = path.isAbsolute(file) ? file : path.resolve(root, file);
      const isBlocked = await isExcludedByAIExclude(fullPath, root);
      if (isBlocked) {
        throw new Error(
          `File '${file}' is blocked by .aiexclude policy. Staging aborted.`,
        );
      }
    }),
  );

  // Stage in chunks bounded by count and argv bytes so large --all/--include-untracked
  // changesets never exceed the OS argument-size limit. Chunks run sequentially because git
  // holds a single index lock.
  for (const chunk of chunkPaths(targets)) {
    await addChunk(git, root, chunk);
  }
  return targets;
}

/**
 * Parses stage-files.js CLI arguments. Everything after the first `--` is a
 * path, even when it looks like a flag (e.g. a file literally named `-A`).
 * @param {Array<string>} args
 * @returns {{files: Array<string>, all: boolean, includeUntracked: boolean}}
 */
export function parseStageArgs(args = []) {
  const sep = args.indexOf("--");
  const opts = sep === -1 ? args : args.slice(0, sep);
  const trailing = sep === -1 ? [] : args.slice(sep + 1);
  const flags = new Set(["--all", "-A", "--include-untracked", "-u"]);
  return {
    all: opts.includes("--all") || opts.includes("-A"),
    includeUntracked:
      opts.includes("--include-untracked") || opts.includes("-u"),
    files: [...opts.filter((a) => !flags.has(a)), ...trailing],
  };
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: stage-files.js [--] <file1> [file2...] | --all | --include-untracked

Stages files safely in the git index while enforcing .aiexclude policy checks.

Options:
  -A, --all              Stage modified and deleted files
  -u, --include-untracked Include untracked files
  -h, --help             Show this help message
  --                     Treat every following argument as a path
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

  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error(
      "Usage: stage-files.js <file1> [file2...] | --all | --include-untracked",
    );
    process.exit(1);
  }

  const { files, all, includeUntracked } = parseStageArgs(args);

  try {
    const staged = await stageFiles({ files, all, includeUntracked });
    if (staged.length === 0) {
      console.log("No files to stage.");
      return;
    }
    console.log(`✅ Successfully staged: ${staged.join(", ")}`);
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
