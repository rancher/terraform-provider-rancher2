#!/usr/bin/env node
import { Buffer } from "node:buffer";
import fs from "node:fs/promises";
import path from "node:path";
import {
  filterExcludedByAIExclude,
  getRepoRoot,
  isExcludedByAIExclude,
  resolveSearchBinary,
  runCommand,
  validateRepoPath,
} from "./utils.js";

export const USAGE = `
Usage: node find-files.js [pattern] [path] [options]

Search for files and directories across the repository respecting .gitignore.
Replaces CLI commands like find, fd, locate, and ls -R.

Arguments:
  pattern                       Name or pattern to match (e.g. "provider", "*.go")
  path                          Root directory to search in (default: ".")

Options:
  -p, --pattern <pattern>       Search pattern or glob
  -d, --path, --dir <dir>       Search directory path
  -e, --ext <extension>         Filter by file extension (e.g. "go", "md", "json")
  -t, --type <file|dir|all>     Filter by type: file (default), dir, or all
  -m, --max-depth <depth>       Maximum directory recursion depth
      --hidden                  Include hidden files and directories
      --no-ignore               Include files ignored by .gitignore
  -s, --case-sensitive          Enable case-sensitive path matching (default: false)
  -i, --ignore-case             Explicit case-insensitive matching (default: true)
  -l, --limit <num>             Limit maximum results returned (default: 100)
      --max-bytes <num>         Maximum output byte size before truncation (default: 50000)
      --json                    Output results as JSON object
  -h, --help                    Show this help message

Examples:
  node find-files.js "provider"
  node find-files.js -e go internal/
  node find-files.js -p "*test*" --type file
  node find-files.js --hidden --max-depth 2
`.trim();

/**
 * Parses command-line arguments for find-files.
 * @param {Array<string>} args
 * @returns {object} Parsed options
 */
export function parseFindFilesArgs(args = []) {
  const options = {
    pattern: "",
    searchPath: ".",
    extensions: [],
    type: "file",
    maxDepth: null,
    hidden: false,
    noIgnore: false,
    caseSensitive: false,
    limit: 100,
    maxBytes: 50000,
    json: false,
    help: false,
  };

  if (args.includes("--json")) {
    options.json = true;
  }

  const positionals = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }

    if (arg === "--json") {
      options.json = true;
      continue;
    }

    if (arg === "--hidden") {
      options.hidden = true;
      continue;
    }

    if (arg === "--no-ignore") {
      options.noIgnore = true;
      continue;
    }

    if (arg === "-s" || arg === "--case-sensitive") {
      options.caseSensitive = true;
      continue;
    }

    if (arg === "-i" || arg === "--ignore-case") {
      options.caseSensitive = false;
      continue;
    }

    if (arg === "-p" || arg === "--pattern" || arg.startsWith("--pattern=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      options.pattern = val;
      continue;
    }

    if (
      arg === "-d" ||
      arg === "--path" ||
      arg === "--dir" ||
      arg.startsWith("--path=") ||
      arg.startsWith("--dir=")
    ) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      options.searchPath = val;
      continue;
    }

    if (arg === "-e" || arg === "--ext" || arg.startsWith("--ext=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      options.extensions.push(
        ...val
          .split(",")
          .map((s) => s.trim().replace(/^\./, ""))
          .filter(Boolean),
      );
      continue;
    }

    if (arg === "-t" || arg === "--type" || arg.startsWith("--type=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      val = val.toLowerCase();
      if (val === "d" || val === "dir" || val === "directory") {
        options.type = "dir";
      } else if (val === "f" || val === "file") {
        options.type = "file";
      } else if (val === "all" || val === "any") {
        options.type = "all";
      } else {
        options.error = `Option '${arg}' requires 'file', 'dir', or 'all'.`;
        return options;
      }
      continue;
    }

    if (
      arg === "-m" ||
      arg === "--max-depth" ||
      arg.startsWith("--max-depth=")
    ) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (
        i + 1 < args.length &&
        (!args[i + 1].startsWith("-") || /^-?\d+$/.test(args[i + 1]))
      ) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a numeric value.`;
        return options;
      }
      const num = parseInt(val, 10);
      if (isNaN(num) || num < 0 || !/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a non-negative integer, got '${val}'.`;
        return options;
      }
      options.maxDepth = num;
      continue;
    }

    if (arg === "-l" || arg === "--limit" || arg.startsWith("--limit=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (
        i + 1 < args.length &&
        (!args[i + 1].startsWith("-") || /^-?\d+$/.test(args[i + 1]))
      ) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a numeric value.`;
        return options;
      }
      const num = parseInt(val, 10);
      if (isNaN(num) || num <= 0 || !/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      options.limit = num;
      continue;
    }

    if (arg === "--max-bytes" || arg.startsWith("--max-bytes=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (
        i + 1 < args.length &&
        (!args[i + 1].startsWith("-") || /^-?\d+$/.test(args[i + 1]))
      ) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a numeric value.`;
        return options;
      }
      const num = parseInt(val, 10);
      if (isNaN(num) || num <= 0 || !/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      options.maxBytes = num;
      continue;
    }

    if (!arg.startsWith("-")) {
      positionals.push(arg);
    } else {
      options.error = `Unknown option: ${arg}`;
      return options;
    }
  }

  // Map positional arguments if not set by flags
  const hasFilterOptions =
    options.extensions.length > 0 ||
    options.type !== "file" ||
    options.maxDepth !== null;
  const isPositionalPath =
    positionals[0]?.endsWith("/") ||
    positionals[0]?.startsWith("./") ||
    positionals[0]?.startsWith("../") ||
    positionals[0] === "." ||
    positionals[0]?.includes("/");

  if (!options.pattern && positionals.length > 0) {
    if (
      positionals.length === 1 &&
      hasFilterOptions &&
      isPositionalPath &&
      options.searchPath === "."
    ) {
      options.searchPath = positionals[0];
    } else {
      options.pattern = positionals[0];
      if (positionals.length > 1 && options.searchPath === ".") {
        options.searchPath = positionals[1];
      }
    }
  } else if (positionals.length > 0 && options.searchPath === ".") {
    options.searchPath = positionals[0];
  }

  return options;
}

import globToRegExp from "glob-to-regexp";

/**
 * Checks which directory paths are ignored by git in bulk.
 * @param {Array<string>} dirPaths
 * @param {string} repoRoot
 * @returns {Promise<Set<string>>}
 */
export async function getIgnoredDirectories(dirPaths, repoRoot) {
  if (!dirPaths || dirPaths.length === 0) {
    return new Set();
  }

  const pathsWithSlash = dirPaths.map((p) => (p.endsWith("/") ? p : `${p}/`));
  const res = await runCommand(
    "git",
    [
      "-C",
      repoRoot,
      "-c",
      "core.quotepath=false",
      "check-ignore",
      "--",
      ...pathsWithSlash,
    ],
    { cwd: repoRoot },
  );

  if (!res.success) {
    if (res.code === 1 && !res.stderr?.trim()) {
      return new Set();
    }
    throw new Error(
      `git check-ignore failed with code ${res.code}: ${res.stderr?.trim() || "unknown git error"}`,
    );
  }

  const ignoredLines = (res.stdout || "")
    .split("\n")
    .map((l) => l.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return new Set(ignoredLines);
}

/**
 * Enumerates directory paths directly from the filesystem independently of files.
 * @param {string} rootDir
 * @param {object} [options]
 * @param {number|null} [options.maxDepth=null]
 * @param {boolean} [options.hidden=false]
 * @param {boolean} [options.noIgnore=false]
 * @param {Function} [options.fsReaddir=fs.readdir]
 * @param {string} [options.repoRoot=null]
 * @param {Function} [options.checkIgnoreFn=getIgnoredDirectories]
 * @returns {Promise<Array<string>>}
 */
export async function enumerateDirectories(
  rootDir,
  {
    maxDepth = null,
    hidden = false,
    noIgnore = false,
    fsReaddir = fs.readdir,
    repoRoot = null,
    checkIgnoreFn = getIgnoredDirectories,
  } = {},
) {
  const results = [];
  const root = repoRoot || (await getRepoRoot());
  const isMock = fsReaddir !== fs.readdir;
  const startDir = isMock ? rootDir || "." : path.resolve(root, rootDir || ".");

  async function walk(currentDir, currentDepth) {
    if (maxDepth !== null && currentDepth > maxDepth) {
      return;
    }

    let entries;
    try {
      entries = await fsReaddir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    const dirCandidates = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const name = entry.name;
      if (!hidden && name.startsWith(".")) {
        continue;
      }
      if (!noIgnore && (name === ".git" || name === "node_modules")) {
        continue;
      }

      const nextDir = path.join(currentDir, name);
      const relFromRepo = isMock
        ? nextDir
        : path.relative(root, nextDir) || ".";
      dirCandidates.push({ walkPath: nextDir, rel: relFromRepo });
    }

    let validDirs = dirCandidates;
    if (!noIgnore && dirCandidates.length > 0) {
      const relPaths = dirCandidates.map((d) => d.rel);
      const ignored = await checkIgnoreFn(relPaths, root);
      validDirs = dirCandidates.filter(
        (d) => !ignored.has(d.rel.replace(/\/+$/, "")),
      );
    }

    for (const dir of validDirs) {
      results.push(dir.rel);
      await walk(dir.walkPath, currentDepth + 1);
    }
  }

  await walk(startDir, 1);
  return results;
}

/**
 * Searches for files and directories matching specified criteria.
 *
 * @param {object} options - Search options from parseFindFilesArgs
 * @param {object} [inject] - Dependency injection for testing
 * @returns {Promise<{files: Array<string>, total: number, truncated: boolean, error?: string}>}
 */
export async function findFiles(
  options,
  {
    runCmd = runCommand,
    searchBinary = null,
    enumerateDirs = enumerateDirectories,
  } = {},
) {
  if (options.error) {
    return { files: [], total: 0, truncated: false, error: options.error };
  }

  const repoRoot = await getRepoRoot();
  const rawTarget =
    options.searchPath && options.searchPath !== "." ? options.searchPath : ".";
  const pathCheck = await validateRepoPath(rawTarget, repoRoot);
  if (!pathCheck.valid) {
    return { files: [], total: 0, truncated: false, error: pathCheck.error };
  }

  const relTarget = path.relative(repoRoot, pathCheck.fullPath) || ".";

  const aiexcludePath = path.join(repoRoot, ".aiexclude");
  let hasAIExclude = false;
  try {
    await fs.access(aiexcludePath);
    hasAIExclude = true;
  } catch (err) {
    if (err.code !== "ENOENT") {
      return {
        files: [],
        total: 0,
        truncated: false,
        error: `Failed to access .aiexclude policy: ${err.message}`,
      };
    }
  }

  if (hasAIExclude && relTarget !== ".") {
    try {
      const isBlocked = await isExcludedByAIExclude(
        pathCheck.fullPath,
        repoRoot,
      );
      if (isBlocked) {
        return {
          files: [],
          total: 0,
          truncated: false,
          error: `Access to '${options.searchPath || rawTarget}' is blocked by .aiexclude policy.`,
        };
      }
    } catch (err) {
      return {
        files: [],
        total: 0,
        truncated: false,
        error: `Failed to evaluate .aiexclude policy: ${err.message}`,
      };
    }
  }

  const binary = searchBinary || (await resolveSearchBinary(true));
  const rgaArgs = ["--files"];

  if (hasAIExclude) {
    rgaArgs.push(`--ignore-file=${aiexcludePath}`);
  }

  if (!options.caseSensitive) {
    rgaArgs.push("--glob-case-insensitive");
  }

  if (options.hidden) {
    rgaArgs.push("--hidden");
  }

  if (options.noIgnore) {
    if (hasAIExclude) {
      rgaArgs.push(
        "--no-ignore-vcs",
        "--no-ignore-dot",
        "--no-ignore-global",
        "--no-ignore-parent",
      );
    } else {
      rgaArgs.push("--no-ignore");
    }
  }

  if (options.maxDepth !== null && options.maxDepth !== undefined) {
    rgaArgs.push("--max-depth", String(options.maxDepth));
  }

  // Handle extension filters via rga glob
  if (options.extensions && options.extensions.length > 0) {
    for (const ext of options.extensions) {
      rgaArgs.push("-g", `*.${ext}`);
    }
  }

  // Handle explicit glob patterns directly via rga
  if (options.pattern && /[*?[\]]/.test(options.pattern)) {
    if (!options.type || options.type === "file") {
      rgaArgs.push("-g", options.pattern);
    }
  }

  rgaArgs.push(relTarget);

  const res = await runCmd(binary, rgaArgs, { cwd: repoRoot });
  if (!res.success) {
    if (res.code === 1 && !res.stderr?.trim()) {
      // Legitimate zero-matches/zero-files case
    } else {
      return {
        files: [],
        total: 0,
        truncated: false,
        error: res.stderr?.trim() || `Command failed with code ${res.code}`,
      };
    }
  }

  let lines = (res.stdout || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  // If pattern is a simple substring (no glob wildcards), filter lines accordingly
  if (options.pattern && !/[*?[\]]/.test(options.pattern)) {
    const query = options.caseSensitive
      ? options.pattern
      : options.pattern.toLowerCase();
    lines = lines.filter((file) => {
      const target = options.caseSensitive ? file : file.toLowerCase();
      return target.includes(query);
    });
  }

  // Handle directory type filter if requested
  if (options.type === "dir" || options.type === "all") {
    let independentDirs;
    try {
      independentDirs = await enumerateDirs(relTarget, {
        maxDepth: options.maxDepth,
        hidden: options.hidden,
        noIgnore: options.noIgnore,
        repoRoot,
      });
    } catch (err) {
      return { files: [], total: 0, truncated: false, error: err.message };
    }

    const dirSet = new Set(independentDirs);
    for (const file of lines) {
      let currentDir = path.dirname(file);
      while (currentDir && currentDir !== "." && currentDir !== "/") {
        dirSet.add(currentDir);
        currentDir = path.dirname(currentDir);
      }
    }
    const dirs = Array.from(dirSet).sort();
    let filteredDirs = dirs;

    if (options.pattern) {
      const patternWithoutSlash = options.pattern.replace(/\/+$/, "");
      if (/[*?[\]]/.test(patternWithoutSlash)) {
        const result = filterByGlob(patternWithoutSlash, dirs, lines, options);
        if (result.error) {
          return { files: [], total: 0, truncated: false, error: result.error };
        }
        filteredDirs = result.filteredDirs;
        lines = result.lines;
      } else {
        const query = options.caseSensitive
          ? patternWithoutSlash
          : patternWithoutSlash.toLowerCase();
        filteredDirs = dirs.filter((d) =>
          (options.caseSensitive ? d : d.toLowerCase()).includes(query),
        );
      }
    }

    if (options.type === "dir") {
      lines = filteredDirs;
    } else if (options.type === "all") {
      lines = Array.from(new Set([...filteredDirs, ...lines])).sort();
    }
  }

  try {
    lines = await filterExcludedByAIExclude(lines, repoRoot);
  } catch (err) {
    return { files: [], total: 0, truncated: false, error: err.message };
  }

  const total = lines.length;
  const limit = options.limit || 100;
  const maxBytes = options.maxBytes || 50000;

  if (total === 0) {
    return { files: [], total: 0, truncated: false };
  }

  const slicedFiles = [];
  let currentBytes = 0;
  let truncated = false;

  for (let i = 0; i < lines.length && i < limit; i++) {
    const file = lines[i];
    const fileBytes =
      Buffer.byteLength(file, "utf8") + (slicedFiles.length > 0 ? 1 : 0);
    if (currentBytes + fileBytes > maxBytes) {
      truncated = true;
      break;
    }
    slicedFiles.push(file);
    currentBytes += fileBytes;
  }

  if (total > slicedFiles.length) {
    truncated = true;
  }

  return { files: slicedFiles, total, truncated };
}

/**
 * Helper function to filter directories and lines by glob pattern.
 * @param {string} pattern
 * @param {Array<string>} dirs
 * @param {Array<string>} lines
 * @param {object} options
 * @returns {{filteredDirs: Array<string>, lines: Array<string>, error?: string}}
 */
export function filterByGlob(pattern, dirs, lines, options) {
  try {
    const globRegex = globToRegExp(pattern, {
      extended: true,
      flags: options.caseSensitive ? "" : "i",
    });
    const hasSlash = pattern.includes("/");
    const filteredDirs = dirs.filter((d) =>
      hasSlash
        ? globRegex.test(d)
        : globRegex.test(path.basename(d)) || globRegex.test(d),
    );
    let filteredLines = lines;
    if (options.type === "all") {
      filteredLines = lines.filter((f) =>
        hasSlash
          ? globRegex.test(f)
          : globRegex.test(path.basename(f)) || globRegex.test(f),
      );
    }
    return { filteredDirs, lines: filteredLines };
  } catch (e) {
    return { error: `Invalid glob pattern: ${pattern}. Error: ${e.message}` };
  }
}

/**
 * Main CLI entrypoint.
 */
async function main() {
  const options = parseFindFilesArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (options.error) {
    if (options.json) {
      console.log(JSON.stringify({ error: options.error }));
    } else {
      console.error(`Error: ${options.error}\n\n${USAGE}`);
    }
    process.exit(1);
  }

  try {
    const result = await findFiles(options);

    if (result.error) {
      if (options.json) {
        console.log(JSON.stringify({ error: result.error }));
      } else {
        console.error(`Error searching files: ${result.error}`);
      }
      process.exit(1);
    }

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    }

    if (result.files.length === 0) {
      const criteria = options.pattern ? ` matching "${options.pattern}"` : "";
      console.log(`No files found${criteria} in ${options.searchPath}`);
      process.exit(0);
    }

    for (const file of result.files) {
      console.log(file);
    }

    if (result.truncated) {
      console.log(
        `\n... [${result.total - result.files.length} additional matches truncated. Total: ${result.total}. Use --limit or a narrower pattern]`,
      );
    } else {
      console.log(
        `\nFound ${result.total} file${result.total === 1 ? "" : "s"}.`,
      );
    }
    process.exit(0);
  } catch (err) {
    if (options.json) {
      console.log(JSON.stringify({ error: err?.message || String(err) }));
    } else {
      console.error(`Error: ${err?.message || String(err)}`);
    }
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""))
) {
  main();
}
