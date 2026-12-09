import { exec } from "node:child_process";
import { promisify } from "node:util";
import { getRepoRoot } from "./utils.js";

const execAsync = promisify(exec);

/**
 * Quotes a value as a single POSIX shell word. `exec` runs commands through /bin/sh,
 * so an absolute interpreter path containing spaces or metacharacters must be quoted.
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Run the validation scripts with the same Node runtime that launched the orchestrator,
// not whichever `node` happens to be first on PATH.
const NODE_BIN = shellQuote(process.execPath);

export const DEFAULT_QA_COMMANDS = Object.freeze([
  `${NODE_BIN} .gemini/skills/code-validation/scripts/lint.js all`,
  `${NODE_BIN} .gemini/skills/code-validation/scripts/test.js all`,
]);

export const DEFAULT_FIXER_COMMAND = `${NODE_BIN} .gemini/skills/code-validation/scripts/lint.js all --fix`;

/**
 * Runs the workspace tests and linters programmatically.
 * When `fix: true` is requested, the fixer is run sequentially before validation
 * to ensure determinism and prevent test runner race conditions.
 *
 * @param {object} [options]
 * @param {boolean} [options.fix=false] - Whether to allow linters to automatically fix files
 * @param {Function} [options.execFn=null] - Custom exec function for dependency injection in testing
 * @param {Array<string>} [options.commands] - Test and linter commands to run
 * @param {string} [options.fixerCommand] - Fixer command to run when fix is true
 * @param {string} [options.cwd] - Working directory for commands (default: repository root)
 * @returns {Promise<{success: boolean, stdout: string, stderr: string}>}
 */
export async function runQAPipeline({
  fix = false,
  execFn = null,
  commands = [...DEFAULT_QA_COMMANDS],
  fixerCommand = DEFAULT_FIXER_COMMAND,
  cwd = null,
} = {}) {
  const runner = execFn || execAsync;
  // Commands use repo-relative paths, so always run them from the repository root.
  const repoRoot = cwd || (await getRepoRoot());

  let fixResult = null;
  if (fix) {
    try {
      const { stdout, stderr } = await runner(fixerCommand, {
        cwd: repoRoot,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 600000,
      });
      fixResult = {
        success: true,
        stdout: stdout && stdout.trim() ? stdout.trim() : "",
        stderr: stderr && stderr.trim() ? stderr.trim() : "",
      };
    } catch (err) {
      const outStr = String(err?.stdout ?? "").trim();
      const errStr = String(err?.stderr ?? "").trim();
      fixResult = {
        success: false,
        stdout: outStr,
        stderr: errStr || String(err?.message || err || "").trim(),
      };
    }
  }

  const results = await Promise.all(
    commands.map(async (cmd) => {
      try {
        const { stdout, stderr } = await runner(cmd, {
          cwd: repoRoot,
          maxBuffer: 10 * 1024 * 1024,
          timeout: 600000, // 10 minutes timeout
        });
        return {
          success: true,
          stdout: stdout && stdout.trim() ? stdout.trim() : "",
          stderr: stderr && stderr.trim() ? stderr.trim() : "",
        };
      } catch (err) {
        const outStr = String(err?.stdout ?? "").trim();
        const errStr = String(err?.stderr ?? "").trim();
        return {
          success: false,
          stdout: outStr,
          stderr: errStr || String(err?.message || err || "").trim(),
        };
      }
    }),
  );

  const allSuccess =
    (fixResult ? fixResult.success : true) && results.every((r) => r.success);
  const stdoutChunks = [
    fixResult?.stdout,
    ...results.map((r) => r.stdout),
  ].filter(Boolean);
  const stderrChunks = [
    fixResult?.stderr,
    ...results.map((r) => r.stderr),
  ].filter(Boolean);

  return {
    success: allSuccess,
    stdout: stdoutChunks.join("\n"),
    stderr: stderrChunks.join("\n"),
  };
}
