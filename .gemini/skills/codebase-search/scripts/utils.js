import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Buffer } from "node:buffer";

const execFileAsync = promisify(execFile);

/**
 * Resolves the git repository root directory asynchronously.
 * Falls back to upward directory traversal or process.cwd().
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
 * Reports whether a path relative to the repository root points outside it. Names that merely
 * begin with '..' (for example '..cache') stay inside the root.
 * @param {string} rel - Result of path.relative(root, target)
 * @returns {boolean}
 */
export function escapesRoot(rel) {
  return (
    rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)
  );
}

/**
 * Strips the `./` prefix rg adds to every output path when the search path is `.`.
 * @param {string} line
 * @returns {string}
 */
export function stripDotSlash(line) {
  return line.startsWith("./") ? line.slice(2) : line;
}

/**
 * Splits rg/rga stderr into trimmed, non-empty warning lines.
 * @param {string} stderr
 * @returns {Array<string>}
 */
export function stderrWarnings(stderr) {
  return (stderr || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Prints search warnings (e.g. unreadable files reported by rg) to stderr.
 * @param {Array<string>} [warnings]
 */
export function printWarnings(warnings) {
  for (const w of warnings || []) {
    console.error(`⚠️ Warning: ${w}`);
  }
}

/**
 * Validates that a target path resides strictly within the repository root and resolves symlinks securely.
 * @param {string} targetPath - Path to validate
 * @param {string} [repoRoot] - Repository root
 * @returns {Promise<{ valid: boolean, fullPath: string, root: string, error?: string }>}
 */
export async function validateRepoPath(targetPath, repoRoot = null) {
  const root = repoRoot || (await getRepoRoot());
  const fullPath = path.isAbsolute(targetPath)
    ? targetPath
    : path.resolve(root, targetPath);

  const relativeFromRoot = path.relative(root, fullPath);
  if (escapesRoot(relativeFromRoot)) {
    return {
      valid: false,
      fullPath,
      root,
      error: `Path '${targetPath}' escapes repository root.`,
    };
  }

  const realRoot = await fs.realpath(root);

  // Find nearest existing ancestor to ensure no symlink component escapes repository root
  let current = fullPath;
  let nearestExisting = null;
  while (true) {
    try {
      nearestExisting = await fs.realpath(current);
      break;
    } catch (err) {
      if (err.code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) {
          break;
        }
        current = parent;
      } else {
        return {
          valid: false,
          fullPath,
          root,
          error: `Failed to resolve path '${targetPath}': ${err.message}`,
        };
      }
    }
  }

  if (nearestExisting) {
    const realRel = path.relative(realRoot, nearestExisting);
    if (escapesRoot(realRel)) {
      return {
        valid: false,
        fullPath,
        root,
        error: `Symlink target for '${targetPath}' escapes repository root.`,
      };
    }
  }

  return { valid: true, fullPath, root };
}

/**
 * Checks if a given path is excluded by .aiexclude policy.
 * @param {string} fullPath - Full absolute path to file
 * @param {string} repoRoot - Root of git repository
 * @returns {Promise<boolean>} True if blocked by .aiexclude
 */
export async function isExcludedByAIExclude(fullPath, repoRoot) {
  const aiexcludePath = path.join(repoRoot, ".aiexclude");
  try {
    await fs.access(aiexcludePath);
  } catch (err) {
    if (err.code === "ENOENT") {
      return false;
    }
    throw new Error(`Failed to access .aiexclude policy: ${err.message}`, {
      cause: err,
    });
  }

  const relPath = path.relative(repoRoot, fullPath).replace(/\/+$/, "");
  const res = await runCommand(
    "git",
    [
      "-C",
      repoRoot,
      "-c",
      "core.quotepath=false",
      "ls-files",
      "-o",
      "-c",
      "-i",
      "--directory",
      "--exclude-from=.aiexclude",
      "--",
      relPath,
    ],
    { cwd: repoRoot },
  );

  if (!res.success) {
    throw new Error(
      `Failed to evaluate .aiexclude policy via git ls-files: ${res.stderr?.trim() || `exit code ${res.code}`}`,
    );
  }

  const lines = (res.stdout || "")
    .split("\n")
    .map((l) =>
      l
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .replace(/\/+$/, ""),
    )
    .filter(Boolean);
  return (
    lines.includes(relPath) ||
    lines.some(
      (l) => l.startsWith(relPath + "/") || relPath.startsWith(l + "/"),
    )
  );
}

/**
 * Filters out any file or directory paths that are excluded by .aiexclude policy.
 * @param {Array<string>} filePaths - Array of file or directory paths
 * @param {string} repoRoot - Repository root
 * @returns {Promise<Array<string>>} Clean file paths not blocked by .aiexclude
 */
export async function filterExcludedByAIExclude(filePaths, repoRoot) {
  if (!filePaths || filePaths.length === 0) {
    return [];
  }

  const aiexcludePath = path.join(repoRoot, ".aiexclude");
  try {
    await fs.access(aiexcludePath);
  } catch (err) {
    if (err.code === "ENOENT") {
      return filePaths;
    }
    throw new Error(`Failed to access .aiexclude policy: ${err.message}`, {
      cause: err,
    });
  }

  const res = await runCommand(
    "git",
    [
      "-C",
      repoRoot,
      "-c",
      "core.quotepath=false",
      "ls-files",
      "-o",
      "-c",
      "-i",
      "--directory",
      "--exclude-from=.aiexclude",
    ],
    { cwd: repoRoot },
  );

  if (!res.success) {
    throw new Error(
      `Failed to evaluate .aiexclude policy via git ls-files: ${res.stderr?.trim() || `exit code ${res.code}`}`,
    );
  }

  const excludedEntries = (res.stdout || "")
    .split("\n")
    .map((l) =>
      l
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .replace(/\/+$/, ""),
    )
    .filter(Boolean);

  const excludedSet = new Set(excludedEntries);

  return filePaths.filter((p) => {
    const rel = path
      .relative(repoRoot, path.resolve(repoRoot, p))
      .replace(/\/+$/, "");
    if (excludedSet.has(rel)) {
      return false;
    }
    for (const excl of excludedEntries) {
      if (excl.startsWith(rel + "/") || rel.startsWith(excl + "/")) {
        return false;
      }
    }
    return true;
  });
}

/**
 * Checks if a binary command exists in the environment PATH.
 * @param {string} command - Name of the executable
 * @returns {Promise<boolean>}
 */
export async function isCommandAvailable(command) {
  try {
    const { stdout } = await execFileAsync("which", [command]);
    return Boolean(stdout && stdout.trim());
  } catch {
    return false;
  }
}

/**
 * Resolves the best available search binary (rga > rg).
 * @param {boolean} [preferRga=true]
 * @returns {Promise<string>} Resolved binary name or throws error
 */
export async function resolveSearchBinary(preferRga = true) {
  if (preferRga && (await isCommandAvailable("rga"))) {
    return "rga";
  }
  if (await isCommandAvailable("rg")) {
    return "rg";
  }
  if (!preferRga && (await isCommandAvailable("rga"))) {
    return "rga";
  }
  throw new Error(
    'Neither "rga" nor "rg" was found in PATH. Please install ripgrep-all or ripgrep.',
  );
}

/**
 * Runs a command asynchronously using spawn, returning execution details.
 *
 * @param {string} command - The command or executable to run
 * @param {Array<string>} args - Arguments to pass to the executable
 * @param {object} [options]
 * @param {string} [options.cwd] - Working directory
 * @param {'inherit'|'pipe'} [options.stdio='pipe'] - Child process stdio configuration
 * @param {object} [options.env] - Additional environment variables
 * @param {string} [options.input] - Data written to the child's stdin, which is then closed (stdio 'pipe' only)
 * @returns {Promise<{success: boolean, code: number, stdout: string, stderr: string}>}
 */
export function runCommand(
  command,
  args = [],
  { cwd, stdio = "pipe", env = {}, input } = {},
) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        stdio,
        env: {
          ...process.env,
          NO_COLOR: process.env.NO_COLOR || "1",
          TERM: "dumb",
          ...env,
        },
      });
    } catch (err) {
      resolve({
        success: false,
        code: 1,
        stdout: "",
        stderr: err?.message || String(err),
      });
      return;
    }

    const stdoutChunks = [];
    const stderrChunks = [];

    if (input !== undefined && child.stdin) {
      // A child that exits before reading all input raises EPIPE; its exit status is reported instead.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }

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
        stderr: (
          Buffer.concat(stderrChunks).toString("utf8") +
          "\n" +
          (err?.message || String(err))
        ).trim(),
      });
    });
  });
}

/**
 * Truncates a string so its UTF-8 byte length is strictly <= limitBytes,
 * respecting character and code point boundaries without introducing replacement characters.
 * @param {string} str - String to truncate
 * @param {number} limitBytes - Maximum allowed UTF-8 bytes
 * @returns {string} Truncated string
 */
export function truncateStringToByteLimit(str, limitBytes) {
  if (limitBytes <= 0 || !str) {
    return "";
  }
  if (Buffer.byteLength(str, "utf8") <= limitBytes) {
    return str;
  }

  let currentBytes = 0;
  let result = "";
  for (const char of str) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (currentBytes + charBytes > limitBytes) {
      break;
    }
    result += char;
    currentBytes += charBytes;
  }
  return result;
}

/**
 * Truncates output cleanly if it exceeds maximum lines or bytes, providing an LLM-friendly summary notice.
 *
 * @param {string} output - Full output text
 * @param {object} [options]
 * @param {number} [options.maxLines=100] - Maximum lines before truncation
 * @param {number} [options.maxBytes=50000] - Maximum bytes before truncation
 * @returns {{ truncated: boolean, text: string, totalLines: number, shownLines: number, lines: Array<string> }}
 */
export function truncateOutput(
  output,
  { maxLines = 100, maxBytes = 50000 } = {},
) {
  if (output === null || output === undefined) {
    return {
      truncated: false,
      text: "",
      totalLines: 0,
      shownLines: 0,
      lines: [],
    };
  }

  const lines = output.split("\n");
  const totalLines = lines.length;

  if (totalLines <= maxLines && Buffer.byteLength(output, "utf8") <= maxBytes) {
    return {
      truncated: false,
      text: output,
      totalLines,
      shownLines: totalLines,
      lines,
    };
  }

  const makeNotice = (rem) =>
    `\n... [${rem} additional lines truncated. Use specific search filters or --limit to narrow results]`;
  const defaultNotice = makeNotice(totalLines);
  const noticeBytes = Buffer.byteLength(defaultNotice, "utf8");

  // If maxBytes cannot even accommodate the full notice, truncate strictly to maxBytes
  if (maxBytes <= noticeBytes) {
    const safeNotice = truncateStringToByteLimit(
      defaultNotice,
      Math.max(0, maxBytes),
    );
    return {
      truncated: true,
      text: safeNotice,
      totalLines,
      shownLines: 0,
      lines: [],
    };
  }

  const availableContentBytes = maxBytes - noticeBytes;
  const selected = [];
  let currentBytes = 0;

  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i];
    const lineBytes =
      Buffer.byteLength(line, "utf8") + (selected.length > 0 ? 1 : 0);
    if (currentBytes + lineBytes > availableContentBytes) {
      if (selected.length === 0 && availableContentBytes > 0) {
        const allowedLineBytes = availableContentBytes;
        const lineSlice = truncateStringToByteLimit(line, allowedLineBytes);
        if (lineSlice.length > 0) {
          selected.push(lineSlice);
        }
      }
      break;
    }
    selected.push(line);
    currentBytes += lineBytes;
  }

  const shownLines = selected.length;
  const remainingLines = totalLines - shownLines;
  const truncationNotice = makeNotice(remainingLines);
  let finalText =
    selected.length > 0
      ? selected.join("\n") + truncationNotice
      : truncationNotice.trimStart();

  if (Buffer.byteLength(finalText, "utf8") > maxBytes) {
    finalText = truncateStringToByteLimit(finalText, maxBytes);
  }

  return {
    truncated: true,
    text: finalText,
    totalLines,
    shownLines,
    lines: selected,
  };
}
