import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Buffer } from "node:buffer";

const execFileAsync = promisify(execFile);

/**
 * Resolves the git repository root directory asynchronously.
 * Falls back to directory traversal or process.cwd().
 * @returns {Promise<string>} Repository root absolute path
 */
export async function getRepoRoot() {
  try {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: scriptDir },
    );
    if (stdout && stdout.trim()) {
      return stdout.trim();
    }
  } catch {
    // Fall back to upward directory traversal
  }

  let current = path.dirname(fileURLToPath(import.meta.url));
  while (current !== path.dirname(current)) {
    try {
      await fs.stat(path.join(current, ".git"));
      return current;
    } catch {
      current = path.dirname(current);
    }
  }
  return process.cwd();
}

/**
 * Checks if a file or path exists asynchronously.
 * @param {string} targetPath - Path to check
 * @returns {Promise<boolean>}
 */
export async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reports whether the module identified by `metaUrl` is the process entry point.
 * Real paths are compared so the check also holds when the script is invoked
 * through a symlink (e.g. `.agents/skills/...` -> `.gemini/skills/...`) or without the `.js` extension.
 * @param {string} metaUrl - The caller's `import.meta.url`
 * @param {string} [argv1=process.argv[1]] - The entry script path
 * @returns {boolean}
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) {
    return false;
  }
  try {
    // Resolve the entry the same way Node does (adds `.js` when the path has no extension).
    const entry = createRequire(metaUrl).resolve(path.resolve(argv1));
    return realpathSync(entry) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/**
 * Reports whether the makefile in `cwd` defines `target`.
 * Uses a dry run (`make -n`), which prints recipes instead of running them, except recipe lines
 * that reference `$(MAKE)` or start with `+`: make runs those even under `-n` (a recursive
 * `$(MAKE)` inherits `-n`). A missing makefile or rule reports false.
 * @param {string} target - Make target name
 * @param {object} [options]
 * @param {string} [options.cwd] - Directory containing the makefile
 * @param {Function} [options.commandRunner=runCommand] - Custom command runner function
 * @returns {Promise<boolean>}
 */
export async function makeTargetExists(
  target,
  { cwd, commandRunner = runCommand } = {},
) {
  const res = await commandRunner("make", ["-n", target], {
    cwd,
    stdio: "pipe",
  });
  if (res.success) {
    return true;
  }
  const output = `${res.stderr || ""}\n${res.stdout || ""}`;
  return !/No rule to make target|No targets specified and no makefile found|No such file or directory/.test(
    output,
  );
}

/**
 * Resolves a Node CLI binary, preferring the repository-local install.
 * @param {string} name - Binary name (e.g. `eslint`)
 * @param {string} cwd - Repository directory
 * @returns {Promise<string>} Absolute path to `node_modules/.bin/<name>` when present, otherwise `name`
 */
export async function resolveNodeBin(name, cwd) {
  const local = path.join(cwd, "node_modules", ".bin", name);
  return (await fileExists(local)) ? local : name;
}

/**
 * Runs a command asynchronously using spawn, returning execution details.
 *
 * @param {string} command - The command or executable to run
 * @param {Array<string>} args - Arguments to pass to the executable
 * @param {object} [options]
 * @param {string} [options.cwd] - Working directory
 * @param {'inherit'|'pipe'} [options.stdio='inherit'] - Child process stdio configuration
 * @param {object} [options.env] - Additional environment variables
 * @returns {Promise<{success: boolean, code: number, stdout: string, stderr: string}>}
 */
export function runCommand(
  command,
  args,
  { cwd, stdio = "inherit", env = {} } = {},
) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio,
      env: {
        ...process.env,
        NO_COLOR: process.env.NO_COLOR || "1",
        ...env,
      },
    });

    const stdoutChunks = [];
    const stderrChunks = [];

    if (child.stdout) {
      child.stdout.on("data", (data) => {
        stdoutChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (data) => {
        stderrChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
      });
    }

    let isResolved = false;

    child.once("close", (code) => {
      if (isResolved) {
        return;
      }
      isResolved = true;
      resolve({
        success: code === 0,
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    child.once("error", (err) => {
      if (isResolved) {
        return;
      }
      isResolved = true;
      resolve({
        success: false,
        code: 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: err?.message || String(err),
      });
    });
  });
}
