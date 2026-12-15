#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import {
  filterExcludedByAIExclude,
  getRepoRoot,
  isExcludedByAIExclude,
  printWarnings,
  resolveSearchBinary,
  runCommand,
  stderrWarnings,
  stripDotSlash,
  truncateOutput,
  validateRepoPath,
} from "./utils.js";
import { isMainModule } from "./is-main-module.js";

export const USAGE = `
Usage: node grep.js <pattern> [path] [options]
   or: node grep.js [options] -e <pattern> [path]
   or: node grep.js [options] -- <pattern> [path]

Search for patterns within file contents across code, text, documents (PDF, DOCX,
EPUB), archives (ZIP, TAR, GZ), and databases (SQLite) using ripgrep-all (rga).
Replaces CLI commands like grep, egrep, fgrep, rg, rga, ag, and ack.

Arguments:
  pattern                       Search pattern (regex or literal string)
  path                          File or directory path to search, relative to the
                                repository root (default: ".", the repository root)

Matching Options:
  -e, --regexp <pattern>        Search pattern; use for patterns that start with '-'
  --                            End of options: the next arguments are <pattern> [path]
  -i, --ignore-case             Case-insensitive search
  -s, --case-sensitive          Force case-sensitive search (default)
  -F, --fixed-strings           Treat pattern as a literal string, not a regex
  -w, --word-regexp             Only match whole words

Context & Output Options:
  -C, --context <num>           Show <num> lines before and after each match
  -A, --after-context <num>     Show <num> lines after each match
  -B, --before-context <num>    Show <num> lines before each match
  -l, --files-with-matches      Only print names of files with at least one match
      --files-without-match     Only print names of files containing no match
  -c, --count                   Only print count of matching lines per file
  -m, --max-count <num>         Stop searching in a file after <num> matches
  -L, --limit <num>             Limit maximum total lines/matches printed (default: 100)
      --max-bytes <num>         Maximum output byte size before truncation (default: 50000)
      --json                    Output results as structured JSON
  -h, --help                    Show this help message

Filtering Options:
  -g, --glob <glob>             Include or exclude files/paths matching glob (e.g. "*.go", "!*_test.go")
  -t, --type <type>             Filter by file type (e.g. go, md, js, yaml, json, tf)
      --hidden                  Search hidden files and directories
      --no-ignore               Search files ignored by .gitignore
      --max-depth <depth>       Maximum directory recursion depth

rga-Specific Options:
      --rga-adapters <adapters> Change rga adapters (e.g. "+mail", "-ffmpeg")
      --no-cache                Disable rga text extraction caching
      --accurate                Use slower but more accurate mime-type detection

Examples:
  node grep.js "Schema" internal/
  node grep.js -i "terraform" -g "*.md"
  node grep.js -F "func (d *LocalDirectory)"
  node grep.js "ValidateConfig" -C 2 internal/provider/
  node grep.js -l "NewClient" -t go
  node grep.js "TODO" --json
  node grep.js -e "--force" scripts/
  node grep.js -F -- "-v" .gemini/

Paths are always resolved against the repository root, not the current directory.
If some files cannot be read (rg exit code 2) but others match, the matches are
kept and the errors are reported as warnings ("warnings" in --json output).
`.trim();

/**
 * Parses command-line arguments for grep.
 * @param {Array<string>} args
 * @returns {object} Parsed options
 */
export function parseGrepArgs(args = []) {
  const options = {
    pattern: "",
    searchPath: ".",
    ignoreCase: false,
    fixedStrings: false,
    wordRegexp: false,
    context: null,
    afterContext: null,
    beforeContext: null,
    filesWithMatches: false,
    filesWithoutMatch: false,
    count: false,
    maxCount: null,
    globs: [],
    type: "",
    hidden: false,
    noIgnore: false,
    maxDepth: null,
    rgaAdapters: "",
    noCache: false,
    accurate: false,
    limit: 100,
    maxBytes: 50000,
    json: false,
    help: false,
  };

  // Pre-scan for --json so early parse errors are reported as JSON. Stop at '--' and skip the
  // verbatim -e/--regexp value, which may itself be '--json'.
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") {
      break;
    }
    if (args[i] === "-e" || args[i] === "--regexp") {
      i++;
      continue;
    }
    if (args[i] === "--json") {
      options.json = true;
    }
  }

  const positionals = [];
  let patternFromFlag = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }

    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }

    if (arg === "-e" || arg === "--regexp" || arg.startsWith("--regexp=")) {
      let val;
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < args.length) {
        // The value is taken verbatim, so it may start with '-'
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      if (patternFromFlag) {
        options.error = `Option '${arg}' may only be given once.`;
        return options;
      }
      options.pattern = val;
      patternFromFlag = true;
      continue;
    }

    if (arg === "-i" || arg === "--ignore-case") {
      options.ignoreCase = true;
      continue;
    }

    if (arg === "-s" || arg === "--case-sensitive") {
      options.ignoreCase = false;
      continue;
    }

    if (arg === "-F" || arg === "--fixed-strings") {
      options.fixedStrings = true;
      continue;
    }

    if (arg === "-w" || arg === "--word-regexp") {
      options.wordRegexp = true;
      continue;
    }

    if (arg === "-l" || arg === "--files-with-matches") {
      options.filesWithMatches = true;
      continue;
    }

    if (arg === "--files-without-match") {
      options.filesWithoutMatch = true;
      continue;
    }

    if (arg === "-c" || arg === "--count") {
      options.count = true;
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

    if (arg === "--no-cache") {
      options.noCache = true;
      continue;
    }

    if (arg === "--accurate" || arg === "--rga-accurate") {
      options.accurate = true;
      continue;
    }

    if (arg === "--json") {
      options.json = true;
      continue;
    }

    if (arg === "-C" || arg === "--context" || arg.startsWith("--context=")) {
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
      options.context = num;
      continue;
    }

    if (
      arg === "-A" ||
      arg === "--after-context" ||
      arg.startsWith("--after-context=")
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
      options.afterContext = num;
      continue;
    }

    if (
      arg === "-B" ||
      arg === "--before-context" ||
      arg.startsWith("--before-context=")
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
      options.beforeContext = num;
      continue;
    }

    if (
      arg === "-m" ||
      arg === "--max-count" ||
      arg.startsWith("--max-count=")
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
      if (isNaN(num) || num <= 0 || !/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      options.maxCount = num;
      continue;
    }

    if (arg === "-L" || arg === "--limit" || arg.startsWith("--limit=")) {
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

    if (arg === "-g" || arg === "--glob" || arg.startsWith("--glob=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < args.length && !args[i + 1].startsWith("-")) {
        val = args[++i];
      }
      if (!val || val.trim() === "") {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      options.globs.push(val.trim());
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
      options.type = val.toLowerCase();
      continue;
    }

    if (arg === "--max-depth" || arg.startsWith("--max-depth=")) {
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

    if (arg === "--rga-adapters" || arg.startsWith("--rga-adapters=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (
        i + 1 < args.length &&
        !args[i + 1].startsWith("--") &&
        !/^-[a-zA-Z]$/.test(args[i + 1])
      ) {
        val = args[++i];
      }
      if (!val) {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      options.rgaAdapters = val;
      continue;
    }

    if (!arg.startsWith("-")) {
      positionals.push(arg);
    } else {
      options.error = `Unknown option: ${arg}`;
      return options;
    }
  }

  const slots = patternFromFlag ? ["searchPath"] : ["pattern", "searchPath"];
  if (positionals.length > slots.length) {
    options.error = `Unexpected argument: '${positionals[slots.length]}'`;
    return options;
  }
  positionals.forEach((value, idx) => {
    options[slots[idx]] = value;
  });

  return options;
}

/**
 * Removes `--` context separators that no longer sit between two groups of output lines,
 * collapsing runs of separators left behind when excluded matches were dropped. Single pass.
 * @param {Array<string>} lines
 * @returns {Array<string>}
 */
export function collapseSeparators(lines) {
  const out = [];
  let pendingSeparator = false;
  for (const line of lines) {
    if (line === "--") {
      pendingSeparator = out.length > 0;
      continue;
    }
    if (pendingSeparator) {
      out.push("--");
      pendingSeparator = false;
    }
    out.push(line);
  }
  return out;
}

/**
 * Extracts the file path from an rga/ripgrep output line based on line-number delimiters.
 * @param {string} line
 * @param {object} [options]
 * @param {string[]} [knownFiles]
 * @returns {string}
 */
export function parseRgaLineFile(line, options = {}, knownFiles = null) {
  if (!line || line === "--") {
    return "";
  }
  if (options.filesWithMatches || options.filesWithoutMatch) {
    return line;
  }
  if (options.count) {
    const lastColon = line.lastIndexOf(":");
    if (lastColon !== -1 && /^\d+$/.test(line.slice(lastColon + 1))) {
      return line.slice(0, lastColon);
    }
    return line;
  }

  // 1. Check against knownFiles first (sorted longest to shortest)
  if (knownFiles && knownFiles.length > 0) {
    for (const kf of knownFiles) {
      if (line.startsWith(kf + ":")) {
        const rest = line.slice(kf.length + 1);
        if (/^\d+:/.test(rest)) {
          return kf;
        }
      }
      if (line.startsWith(kf + "-")) {
        const rest = line.slice(kf.length + 1);
        if (/^\d+-/.test(rest)) {
          return kf;
        }
      }
    }
  }

  // 2. Matching line fallback: file:line:content
  const match = line.match(/^(.+?):(\d+):/);
  if (match) {
    return match[1];
  }

  // 3. Fallback context line match
  const ctxMatch = line.match(/^(.+?)-(\d+)-(.*)$/);
  if (ctxMatch) {
    return ctxMatch[1];
  }

  return "";
}

/**
 * Searches file contents matching specified options.
 *
 * @param {object} options - Search options from parseGrepArgs
 * @param {object} [inject] - Dependency injection for testing
 * @returns {Promise<{matches: Array<object|string>, total: number, truncated: boolean, error?: string, rawOutput?: string}>}
 */
export async function grepContent(
  options,
  { runCmd = runCommand, searchBinary = null, fsAccess = null } = {},
) {
  if (options.error) {
    return {
      matches: [],
      total: 0,
      truncated: false,
      error: options.error,
    };
  }

  if (!options.pattern) {
    return {
      matches: [],
      total: 0,
      truncated: false,
      error: "Search pattern is required.",
    };
  }

  const repoRoot = await getRepoRoot();
  const aiexcludePath = path.join(repoRoot, ".aiexclude");
  let hasAIExclude = false;
  try {
    await fs.access(aiexcludePath);
    hasAIExclude = true;
  } catch (err) {
    if (err.code !== "ENOENT") {
      return {
        matches: [],
        total: 0,
        truncated: false,
        error: `Failed to access .aiexclude policy: ${err.message}`,
      };
    }
  }

  const rawTarget =
    options.searchPath && options.searchPath !== "." ? options.searchPath : ".";
  const pathCheck = await validateRepoPath(rawTarget, repoRoot);
  if (!pathCheck.valid) {
    return {
      matches: [],
      total: 0,
      truncated: false,
      error: pathCheck.error,
    };
  }

  const relTarget = path.relative(repoRoot, pathCheck.fullPath) || ".";

  if (hasAIExclude && relTarget !== ".") {
    try {
      const isBlocked = await isExcludedByAIExclude(
        pathCheck.fullPath,
        repoRoot,
      );
      if (isBlocked) {
        return {
          matches: [],
          total: 0,
          truncated: false,
          error: `Access to '${options.searchPath || rawTarget}' is blocked by .aiexclude policy.`,
        };
      }
    } catch (err) {
      return {
        matches: [],
        total: 0,
        truncated: false,
        error: `Failed to evaluate .aiexclude policy: ${err.message}`,
      };
    }
  }

  const binary = searchBinary || (await resolveSearchBinary(true));
  const args = [];

  // rga specific options (must precede rg options when binary is rga)
  if (binary === "rga") {
    if (options.noCache || hasAIExclude) {
      args.push("--rga-no-cache");
    }
    if (options.accurate) {
      args.push("--rga-accurate");
    }
    if (options.rgaAdapters) {
      args.push(`--rga-adapters=${options.rgaAdapters}`);
    }
  }

  // Common ripgrep flags
  args.push("--color", "never");

  if (hasAIExclude) {
    args.push(`--ignore-file=${aiexcludePath}`);
  }

  if (options.filesWithMatches) {
    args.push("-l");
  } else if (options.filesWithoutMatch) {
    args.push("--files-without-match");
  } else if (options.count) {
    args.push("-c", "-H");
  } else {
    // Standard content matching: enforce line numbers and filename
    args.push("-n", "-H", "--no-heading");
  }

  if (options.ignoreCase) {
    args.push("-i");
  } else {
    args.push("-s");
  }

  if (options.fixedStrings) {
    args.push("-F");
  }

  if (options.wordRegexp) {
    args.push("-w");
  }

  if (options.context !== null && options.context !== undefined) {
    args.push("-C", String(options.context));
  }
  if (options.afterContext !== null && options.afterContext !== undefined) {
    args.push("-A", String(options.afterContext));
  }
  if (options.beforeContext !== null && options.beforeContext !== undefined) {
    args.push("-B", String(options.beforeContext));
  }

  if (options.maxCount !== null && options.maxCount !== undefined) {
    args.push("-m", String(options.maxCount));
  }

  if (options.maxDepth !== null && options.maxDepth !== undefined) {
    args.push("--max-depth", String(options.maxDepth));
  }

  if (options.hidden) {
    args.push("--hidden");
  }

  if (options.noIgnore) {
    if (hasAIExclude) {
      args.push(
        "--no-ignore-vcs",
        "--no-ignore-dot",
        "--no-ignore-global",
        "--no-ignore-parent",
      );
    } else {
      args.push("--no-ignore");
    }
  }

  if (options.type) {
    args.push("-t", options.type);
  }

  for (const glob of options.globs || []) {
    args.push("-g", glob);
  }

  // Pattern and search path
  args.push("--", options.pattern);
  args.push(relTarget);

  const res = await runCmd(binary, args, { cwd: repoRoot });

  let warnings = [];
  if (!res.success) {
    // Code 1 with empty stderr and empty stdout indicates a clean zero-match search
    if (res.code === 1 && !res.stderr?.trim()) {
      return {
        matches: [],
        total: 0,
        truncated: false,
        rawOutput: "",
      };
    }
    // Code 2 means some error occurred (e.g. an unreadable file); keep any results found elsewhere
    if (res.code === 2 && res.stdout?.trim()) {
      warnings = stderrWarnings(res.stderr);
    } else {
      return {
        matches: [],
        total: 0,
        truncated: false,
        error:
          res.stderr?.trim() || `Search process exited with code ${res.code}`,
      };
    }
  }
  const withWarnings = (result) =>
    warnings.length > 0 ? { ...result, warnings } : result;

  const rawLines = (res.stdout || "")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .map((l) => (relTarget === "." ? stripDotSlash(l) : l));

  let cleanLines;
  let sortedKnownFiles = [];
  try {
    if (options.filesWithMatches || options.filesWithoutMatch) {
      cleanLines = await filterExcludedByAIExclude(rawLines, repoRoot);
      sortedKnownFiles = rawLines;
    } else {
      const knownFiles = new Set();
      const fsCheck =
        fsAccess ||
        (async (p) => {
          try {
            await fs.access(p);
            return true;
          } catch {
            return false;
          }
        });

      for (const l of rawLines) {
        if (!l || l === "--") {
          continue;
        }
        const colonMatches = [...l.matchAll(/:(\d+):/g)];
        if (colonMatches.length > 0) {
          let found = false;
          for (let i = colonMatches.length - 1; i >= 0; i--) {
            const cand = l.slice(0, colonMatches[i].index);
            if (cand && (await fsCheck(path.resolve(repoRoot, cand)))) {
              knownFiles.add(cand);
              found = true;
              break;
            }
          }
          if (!found) {
            knownFiles.add(l.slice(0, colonMatches[0].index));
          }
        }
      }
      sortedKnownFiles = Array.from(knownFiles).sort(
        (a, b) => b.length - a.length,
      );

      const uniqueFiles = Array.from(
        new Set(
          rawLines
            .map((l) => parseRgaLineFile(l, options, sortedKnownFiles))
            .filter(Boolean),
        ),
      );

      const allowedFiles = new Set(
        await filterExcludedByAIExclude(uniqueFiles, repoRoot),
      );
      cleanLines = rawLines.filter((l) => {
        const file = parseRgaLineFile(l, options, sortedKnownFiles);
        return file ? allowedFiles.has(file) : true;
      });

      // Filter out orphaned separator lines if all surrounding matches were excluded
      cleanLines = collapseSeparators(cleanLines);
    }
  } catch (err) {
    return { matches: [], total: 0, truncated: false, error: err.message };
  }

  const limit = options.limit || 100;
  const maxBytes = options.maxBytes || 50000;
  const total = cleanLines.length;

  if (total === 0) {
    return withWarnings({
      matches: [],
      total: 0,
      truncated: false,
      rawOutput: "",
    });
  }

  const rawOutputText = cleanLines.join("\n");
  const trunc = truncateOutput(rawOutputText, {
    maxLines: limit,
    maxBytes,
  });

  const slicedLines = trunc.lines || cleanLines.slice(0, trunc.shownLines);
  const truncated = trunc.truncated || total > slicedLines.length;

  // Parse structured items for JSON output if requested
  const structuredMatches = [];
  if (options.json) {
    for (const line of slicedLines) {
      if (options.filesWithMatches || options.filesWithoutMatch) {
        structuredMatches.push({ file: line });
      } else if (options.count) {
        const idx = line.lastIndexOf(":");
        if (idx !== -1) {
          structuredMatches.push({
            file: line.slice(0, idx),
            count: parseInt(line.slice(idx + 1), 10) || 0,
          });
        } else {
          structuredMatches.push({ file: line });
        }
      } else {
        let matchFound = false;
        for (const kf of sortedKnownFiles) {
          if (line.startsWith(kf + ":")) {
            const rest = line.slice(kf.length + 1);
            const m = rest.match(/^(\d+):(.*)$/);
            if (m) {
              structuredMatches.push({
                file: kf,
                line: parseInt(m[1], 10),
                content: m[2],
                isContext: false,
              });
              matchFound = true;
              break;
            }
          } else if (line.startsWith(kf + "-")) {
            const rest = line.slice(kf.length + 1);
            const m = rest.match(/^(\d+)-(.*)$/);
            if (m) {
              structuredMatches.push({
                file: kf,
                line: parseInt(m[1], 10),
                content: m[2],
                isContext: true,
              });
              matchFound = true;
              break;
            }
          }
        }

        if (!matchFound) {
          const match = line.match(/^(.+?):(\d+):(.*)$/);
          if (match) {
            structuredMatches.push({
              file: match[1],
              line: parseInt(match[2], 10),
              content: match[3],
              isContext: false,
            });
          } else {
            const ctxMatch = line.match(/^(.+?)-(\d+)-(.*)$/);
            if (ctxMatch) {
              structuredMatches.push({
                file: ctxMatch[1],
                line: parseInt(ctxMatch[2], 10),
                content: ctxMatch[3],
                isContext: true,
              });
            } else if (line === "--") {
              structuredMatches.push({
                file: "",
                line: 0,
                content: "",
                isSeparator: true,
              });
            } else {
              structuredMatches.push({ raw: line });
            }
          }
        }
      }
    }
  }

  return withWarnings({
    matches: options.json ? structuredMatches : slicedLines,
    total,
    truncated,
    rawOutput: trunc.text,
  });
}

/**
 * Main CLI entrypoint.
 */
async function main() {
  const options = parseGrepArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    return;
  }

  if (options.error) {
    if (options.json) {
      console.log(JSON.stringify({ error: options.error }));
    } else {
      console.error(`Error: ${options.error}\n\n` + USAGE);
    }
    process.exitCode = 1;
    return;
  }

  if (!options.pattern) {
    if (options.json) {
      console.log(JSON.stringify({ error: "Search pattern is required." }));
    } else {
      console.error("Error: Search pattern is required.\n\n" + USAGE);
    }
    process.exitCode = 1;
    return;
  }

  try {
    const result = await grepContent(options);

    if (result.error) {
      if (options.json) {
        console.log(JSON.stringify({ error: result.error }));
      } else {
        console.error(`Error: ${result.error}`);
      }
      process.exitCode = 1;
      return;
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            pattern: options.pattern,
            searchPath: options.searchPath,
            total: result.total,
            truncated: result.truncated,
            matches: result.matches,
            ...(result.warnings ? { warnings: result.warnings } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    printWarnings(result.warnings);

    if (result.total === 0) {
      console.log(
        `No matches found for "${options.pattern}" in ${options.searchPath}`,
      );
      return;
    }

    for (const line of result.matches) {
      console.log(line);
    }

    if (result.truncated) {
      console.log(
        `\n... [${result.total - result.matches.length} additional matches truncated. Total: ${result.total}. Narrow search with -g or use -L/--limit]`,
      );
    } else {
      console.log(`\nTotal matches: ${result.total}`);
    }
  } catch (err) {
    if (options.json) {
      console.log(JSON.stringify({ error: err?.message || String(err) }));
    } else {
      console.error(`Error: ${err?.message || String(err)}`);
    }
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
