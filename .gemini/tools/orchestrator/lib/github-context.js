import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { getRepoRoot } from "./utils.js";

export const sys = {
  execFileAsync: promisify(execFile),
  getRepoRoot,
};

/**
 * Programmatically retrieves PR comments using the git-pr skill script.
 * @param {string|number|null} [prTarget] - Optional PR number or "current"; nullish/empty means "current"
 * @param {{repoRoot?: string}} [options]
 * @returns {Promise<string>} The formatted PR comments
 */
export async function getPRComments(prTarget = "current", { repoRoot } = {}) {
  const root = repoRoot || (await sys.getRepoRoot());
  const scriptPath = path.join(
    root,
    ".gemini/skills/github-pr/scripts/read_comments.js",
  );
  const target =
    prTarget === null || prTarget === undefined || prTarget === ""
      ? "current"
      : String(prTarget);
  try {
    const { stdout } = await sys.execFileAsync(
      process.execPath,
      [scriptPath, target],
      {
        cwd: root,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 60000,
      },
    );
    return stdout;
  } catch (err) {
    // Some failures report their details on stdout with an empty stderr; keep both before the generic message.
    const stderrMsg = err.stderr?.trim() || err.stdout?.trim() || err.message;
    throw new Error(
      `Failed to fetch PR comments programmatically: ${stderrMsg}`,
      { cause: err },
    );
  }
}
