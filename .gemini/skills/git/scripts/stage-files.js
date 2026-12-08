#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { simpleGit } from "simple-git";
import { isExcludedByAIExclude } from "./read-ignored-file.js";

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

  try {
    // `--` ends option parsing so paths beginning with `-` are never read as git flags.
    await git.raw(["add", "--", ...targets]);
  } catch (err) {
    if (err.message && err.message.includes("did not match any files")) {
      const existing = [];
      const missing = [];
      await Promise.all(
        targets.map(async (file) => {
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
    } else {
      throw err;
    }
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
