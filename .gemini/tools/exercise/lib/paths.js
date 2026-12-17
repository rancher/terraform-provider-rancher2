import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

// Path helpers for the exercise tool. They are a local copy of the orchestrator's helpers so the
// tools under .gemini/tools/ stay independent of each other's internals.

const execFileAsync = promisify(execFile);

/**
 * Resolves the repository root with `git rev-parse --show-toplevel`, falling back to the current
 * directory when git fails (for example outside a repository).
 * @param {object} [options]
 * @param {(file: string, args: Array<string>) => Promise<{stdout: string}>} [options.run]
 * @param {() => string} [options.cwd]
 * @returns {Promise<string>}
 */
export async function getRepoRoot({
  run = execFileAsync,
  cwd = () => process.cwd(),
} = {}) {
  try {
    const { stdout } = await run("git", ["rev-parse", "--show-toplevel"]);
    const root = stdout.trim();
    return root || cwd();
  } catch {
    return cwd();
  }
}

/**
 * Resolves the platform scratch directory (`<repo>/.gemini/tmp`) for a repo root. A root that
 * already points at the `.gemini` directory itself maps to its own `tmp`, so the log never lands in
 * a nested `.gemini/.gemini/tmp`.
 * @param {string} [root] Repository root (or the `.gemini` directory itself)
 * @returns {string}
 */
export function getGeminiTmpDir(root) {
  const resolved = path.resolve(root || process.cwd());
  if (path.basename(resolved) === ".gemini") {
    return path.join(resolved, "tmp");
  }
  return path.join(resolved, ".gemini", "tmp");
}
