#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { getRepoRoot, isCommandAvailable } from "./utils.js";

export const USAGE = `
Usage: node interactive.js [query] [options]

Launch an interactive fuzzy search across the codebase using rga-fzf.
Requires an interactive terminal with a TTY.

Arguments:
  [query]                       (Positional) Optional initial query string to populate the fuzzy finder

Options:
  -o, --open                    Use rga-fzf-open to open selected match in editor
  -h, --help                    Show this help message

In non-interactive environments (CI, subshells, automated agents), use:
  node .gemini/skills/codebase-search/scripts/grep.js <pattern>
  node .gemini/skills/codebase-search/scripts/find-files.js <pattern>
`.trim();

/**
 * Checks whether an interactive TTY session is active.
 * @returns {boolean}
 */
export function isInteractiveSession() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/**
 * Launches rga-fzf or rga-fzf-open interactively.
 * @param {Array<string>} args
 * @returns {Promise<number>} Exit code
 */
export async function launchInteractive(
  args = [],
  { isTTY = isInteractiveSession(), repoRoot = null } = {},
) {
  let useOpen = false;
  const passArgs = [];

  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      return 0;
    }
    if (arg === "-o" || arg === "--open") {
      useOpen = true;
      continue;
    }
    passArgs.push(arg);
  }

  const binary = useOpen ? "rga-fzf-open" : "rga-fzf";

  if (!isTTY) {
    console.warn(
      `Notice: "${binary}" requires an interactive terminal TTY.\n` +
        "In automated or non-interactive environments, please use non-interactive scripts:\n" +
        "  - File search:    node .gemini/skills/codebase-search/scripts/find-files.js <pattern>\n" +
        "  - Content search: node .gemini/skills/codebase-search/scripts/grep.js <pattern>",
    );
    return 1;
  }

  if (!(await isCommandAvailable(binary))) {
    console.error(`Error: Command "${binary}" is not available in PATH.`);
    return 1;
  }

  const root = repoRoot || (await getRepoRoot());
  const aiexcludePath = path.join(root, ".aiexclude");
  let hasAIExclude = false;
  try {
    await fs.access(aiexcludePath);
    hasAIExclude = true;
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.error(`Error: Cannot verify .aiexclude policy: ${err.message}`);
      return 1;
    }
  }

  if (hasAIExclude) {
    console.error(
      "Error: Interactive mode cannot be launched because .aiexclude is present in this repository, " +
        "and rga-fzf cannot enforce .aiexclude privacy boundaries.\n" +
        "Please use non-interactive search scripts to query this repository:\n" +
        "  - File search:    node .gemini/skills/codebase-search/scripts/find-files.js <pattern>\n" +
        "  - Content search: node .gemini/skills/codebase-search/scripts/grep.js <pattern>",
    );
    return 1;
  }

  return new Promise((resolve) => {
    const child = spawn(binary, passArgs, {
      cwd: root,
      stdio: "inherit",
      env: process.env,
    });

    child.on("close", (code) => {
      resolve(code ?? 0);
    });

    child.on("error", (err) => {
      console.error(`Error launching ${binary}: ${err.message}`);
      resolve(1);
    });
  });
}

async function main() {
  const code = await launchInteractive(process.argv.slice(2));
  process.exit(code);
}

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""))
) {
  main();
}
