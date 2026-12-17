#!/usr/bin/env node
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import {
  DEFAULT_FAILURE_PATTERN,
  isMainModule,
  requireOptionValue,
  requirePositiveInt,
} from "./utils.js";

const DEFAULT_PATTERN = DEFAULT_FAILURE_PATTERN;

const ANSI_REGEX = new RegExp(
  String.fromCharCode(27) + "\\[[0-9;]*[a-zA-Z]",
  "g",
);

/**
 * Strips ANSI escape codes from terminal output.
 * @param {string} str
 * @returns {string}
 */
export function stripAnsi(str) {
  return str ? str.replace(ANSI_REGEX, "") : "";
}

/**
 * Recursively searches a directory for regex matches across text files.
 * @param {object} params
 * @param {string} params.logsDir
 * @param {RegExp|string} [params.pattern]
 * @param {number} [params.limit=100]
 * @returns {Promise<Array<{file: string, line: number, text: string}>>}
 */
export async function searchLogs({
  logsDir,
  pattern = DEFAULT_PATTERN,
  limit = 100,
}) {
  let regex;
  if (pattern instanceof RegExp) {
    regex = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
  } else if (typeof pattern === "string") {
    const slashMatch = pattern.match(/^\/(.+)\/([a-z]*)$/i);
    if (slashMatch) {
      try {
        regex = new RegExp(slashMatch[1], slashMatch[2].replace(/[gy]/g, ""));
      } catch {
        regex = new RegExp(
          slashMatch[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          "i",
        );
      }
    } else {
      try {
        regex = new RegExp(pattern, "i");
      } catch {
        regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      }
    }
  } else {
    regex = DEFAULT_PATTERN;
  }
  const results = [];

  async function walk(dir) {
    if (limit && results.length >= limit) {
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (limit && results.length >= limit) {
        return;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        try {
          // Stream line-by-line so multi-hundred-MB job logs are never held
          // fully in memory, and stop reading as soon as the limit is reached.
          const stream = createReadStream(fullPath, { encoding: "utf8" });
          const rl = readline.createInterface({
            input: stream,
            crlfDelay: Infinity,
          });
          let lineNo = 0;
          try {
            for await (const rawLine of rl) {
              lineNo++;
              if (limit && results.length >= limit) {
                break;
              }
              const cleanLine = stripAnsi(rawLine);
              if (regex.test(cleanLine) || regex.test(rawLine)) {
                results.push({
                  file: path.relative(logsDir, fullPath),
                  line: lineNo,
                  text: cleanLine.trim(),
                });
              }
            }
          } finally {
            rl.close();
            stream.destroy();
          }
        } catch {
          // Ignore binary or unreadable files
        }
      }
    }
  }

  await walk(logsDir);
  return results;
}

/**
 * Parses command-line arguments for search_logs.js.
 * Supports:
 * - <logs_directory> [pattern]
 * - [-n limit] or [--limit limit] or [flag=limit]
 * - `--` ends option parsing, so a pattern such as `'--- FAIL'` can follow it
 * Limits must be positive integers, options require a value, and unknown flags
 * or extra positional arguments are rejected.
 * @param {Array<string>} [args]
 * @returns {{logsDir?: string, pattern?: string, limit: number}}
 */
export function parseSearchArgs(args = []) {
  let limit = 100;
  const positional = [];
  let endOfOptions = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (endOfOptions) {
      positional.push(a);
    } else if (a === "--") {
      endOfOptions = true;
    } else if (a === "-n" || a === "--limit") {
      limit = requirePositiveInt(a, requireOptionValue(args, i++));
    } else if (a.startsWith("-n=") || a.startsWith("--limit=")) {
      const eq = a.indexOf("=");
      limit = requirePositiveInt(a.slice(0, eq), a.slice(eq + 1));
    } else if (a.startsWith("-") && a !== "-") {
      throw new Error(
        `Unknown option: ${a} (use -- before a pattern that starts with '-')`,
      );
    } else {
      positional.push(a);
    }
  }

  if (positional.length > 2) {
    throw new Error(`Unexpected argument: ${positional[2]}`);
  }
  const [logsDir, pattern] = positional;
  return { logsDir, pattern, limit };
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: search_logs.js [-n limit] [--] <logs_directory> [regex_pattern]

Arguments:
  <logs_directory>    Path to directory containing downloaded log files
  [regex_pattern]     Regex pattern to search for (default: error, fail(ed/ure), exception, fatal, panic,
                      non-zero exit code/status, undefined, cannot find, timed out, ##[error])

Options:
  -n, --limit <num>   Maximum number of matching lines to display (default: 100)
  --                  End of options; use before a pattern that starts with '-' (e.g. -- dir '--- FAIL')
  -h, --help          Show this help message
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    process.exit(0);
  }
  let parsedArgs;
  try {
    parsedArgs = parseSearchArgs(args);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
  const { logsDir, pattern: customPattern, limit } = parsedArgs;

  if (!logsDir) {
    console.error(
      "Usage: search_logs.js [-n limit] [--] <logs_directory> [regex_pattern]",
    );
    process.exit(1);
  }

  try {
    const stat = await fs.stat(logsDir);
    if (!stat.isDirectory()) {
      console.error(`❌ Error: '${logsDir}' is not a directory.`);
      process.exit(1);
    }
  } catch {
    console.error(`❌ Error: Directory '${logsDir}' not found.`);
    process.exit(1);
  }

  const pattern = customPattern || DEFAULT_PATTERN;
  console.log(
    `Searching for pattern ${pattern} in ${logsDir}...\n----------------------------------------`,
  );

  try {
    const matches = await searchLogs({ logsDir, pattern, limit });
    if (matches.length === 0) {
      console.log(`No matches found for pattern: ${pattern}`);
      return;
    }

    console.log(`Found ${matches.length} matching lines:`);
    for (const m of matches) {
      console.log(`[${m.file}:${m.line}] ${m.text}`);
    }
  } catch (err) {
    console.error(`❌ Error searching logs: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
