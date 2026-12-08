#!/usr/bin/env node
import { simpleGit } from "simple-git";

/**
 * Retrieves the list of files modified, added, or deleted in a specific commit or revision.
 * Uses --root to ensure root/initial commits are correctly inspected.
 *
 * @param {object} [params]
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {string} [params.commit='HEAD'] - Commit hash, branch, or ref to inspect
 * @returns {Promise<Array<string>>} List of file paths changed in the commit
 */
export async function getCommitFiles({
  git = simpleGit(),
  commit = "HEAD",
} = {}) {
  const target = (commit || "HEAD").trim();
  const rawOutput = await git.raw([
    "-c",
    "core.quotepath=false",
    "diff-tree",
    "--root",
    "--no-commit-id",
    "--name-only",
    "-r",
    target,
  ]);

  return rawOutput
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: get_commit_files.js [options] [commit_or_ref]

Retrieves the list of files changed in a specific commit, ref, or HEAD.
Handles root commits seamlessly using '--root'.

Options:
  -c, --commit <sha>   Commit hash or ref to inspect (default: HEAD)
  --json               Output list of files as JSON
  -h, --help           Show this help message

Examples:
  node ./scripts/get_commit_files.js
  node ./scripts/get_commit_files.js HEAD~1
  node ./scripts/get_commit_files.js -c a7e34b7
  node ./scripts/get_commit_files.js --json
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    process.exit(0);
  }

  let commit = "HEAD";
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") {
      json = true;
    } else if (a === "-c" || a === "--commit") {
      if (i + 1 < args.length) {
        commit = args[++i];
      }
    } else if (a.startsWith("-c=") || a.startsWith("--commit=")) {
      commit = a.slice(a.indexOf("=") + 1);
    } else if (!a.startsWith("-")) {
      commit = a;
    }
  }

  try {
    const files = await getCommitFiles({ commit });
    if (json) {
      console.log(JSON.stringify(files, null, 2));
      return;
    }

    if (files.length === 0) {
      console.log(`No files modified in commit '${commit}'.`);
      return;
    }

    console.log(
      `=== Files Changed in Commit ${commit} (${files.length} file(s)) ===`,
    );
    for (const f of files) {
      console.log(f);
    }
  } catch (err) {
    console.error(`❌ Error inspecting commit '${commit}': ${err.message}`);
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""))
) {
  main();
}
