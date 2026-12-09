#!/usr/bin/env node
import fs from "node:fs/promises";
import {
  fileExists,
  getRepoRoot,
  isCommandAvailable,
  isExcludedByAIExclude,
  runCommand,
  truncateOutput,
  validateRepoPath,
} from "./utils.js";
import { isMainModule } from "./is-main-module.js";

export const USAGE = `
Usage: node extract-text.js <file_path> [options]

Extract plain text from supported document formats (PDF, DOCX, EPUB, SQLite, ZIP, etc.)
using rga-preproc, or from standard source/text files.

Arguments:
  file_path                     Path to the file to inspect and extract text from

Use "--" before a file path that starts with "-". Extra positional arguments are rejected.

Options:
  -s, --start-line <num>        1-based line number to begin output from (default: 1)
  -e, --end-line <num>          1-based line number to end output at (inclusive)
  -l, --limit <num>             Maximum number of lines to display (default: 100)
      --max-bytes <num>         Maximum output byte size before truncation (default: 50000)
      --json                    Output results as structured JSON
  -h, --help                    Show this help message

Examples:
  node extract-text.js document.pdf
  node extract-text.js archive.zip -s 1 -e 50
  node extract-text.js database.sqlite --limit 30 --json
`.trim();

/**
 * Parses command-line arguments for extract-text.
 * @param {Array<string>} args
 * @returns {object} Parsed options
 */
export function parseExtractArgs(args = []) {
  const options = {
    filePath: "",
    startLine: 1,
    endLine: null,
    limit: 100,
    maxBytes: 50000,
    json: false,
    help: false,
  };

  const optionsEnd = args.indexOf("--");
  if (
    (optionsEnd === -1 ? args : args.slice(0, optionsEnd)).includes("--json")
  ) {
    options.json = true;
  }

  const positionals = [];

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

    if (arg === "--json") {
      options.json = true;
      continue;
    }

    if (
      arg === "-s" ||
      arg === "--start-line" ||
      arg.startsWith("--start-line=")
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
      if (!/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      const num = parseInt(val, 10);
      if (num <= 0) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      options.startLine = num;
      continue;
    }

    if (arg === "-e" || arg === "--end-line" || arg.startsWith("--end-line=")) {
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
      if (!/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      const num = parseInt(val, 10);
      if (num <= 0) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      options.endLine = num;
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
      if (!/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      const num = parseInt(val, 10);
      if (num <= 0) {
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
      if (!/^\d+$/.test(val)) {
        options.error = `Option '${arg}' requires a positive integer, got '${val}'.`;
        return options;
      }
      const num = parseInt(val, 10);
      if (num <= 0) {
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

  if (positionals.length > 1) {
    options.error = `Unexpected argument: '${positionals[1]}'`;
    return options;
  }
  if (positionals.length > 0) {
    options.filePath = positionals[0];
  }

  if (options.endLine !== null && options.endLine < options.startLine) {
    options.error = `end-line (${options.endLine}) cannot be less than start-line (${options.startLine}).`;
  }

  return options;
}

/**
 * Extracts plain text from a file via rga-preproc or text fallback.
 *
 * @param {string} filePath - Path to file
 * @param {object} options - Options from parseExtractArgs
 * @param {object} [inject] - Dependency injection
 * @returns {Promise<{text: string, lines: Array<string>, totalLines: number, startLine: number, endLine: number, truncated: boolean, error?: string, stderr?: string}>}
 */
export async function extractText(
  filePath,
  options = {},
  {
    runCmd = runCommand,
    preprocBinary = "rga-preproc",
    fsRead = fs.readFile,
    isAvailable = isCommandAvailable,
  } = {},
) {
  if (options.error) {
    return {
      text: "",
      lines: [],
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      error: options.error,
    };
  }

  if (!filePath) {
    return {
      text: "",
      lines: [],
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      error: "File path is required.",
    };
  }

  const repoRoot = await getRepoRoot();
  const pathCheck = await validateRepoPath(filePath, repoRoot);
  if (!pathCheck.valid) {
    return {
      text: "",
      lines: [],
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      error: pathCheck.error,
    };
  }

  const resolvedPath = pathCheck.fullPath;
  if (!(await fileExists(resolvedPath))) {
    return {
      text: "",
      lines: [],
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      error: `File not found: ${filePath}`,
    };
  }

  try {
    const isBlocked = await isExcludedByAIExclude(resolvedPath, repoRoot);
    if (isBlocked) {
      return {
        text: "",
        lines: [],
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        truncated: false,
        error: `Access to '${filePath}' is blocked by .aiexclude policy.`,
      };
    }
  } catch (err) {
    return {
      text: "",
      lines: [],
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
      error: `Security policy check failed for '${filePath}': ${err.message}`,
    };
  }

  let extractedContent = "";

  // Try rga-preproc first if available
  let usedPreproc = false;
  if (preprocBinary && (await isAvailable(preprocBinary))) {
    const res = await runCmd(preprocBinary, [resolvedPath]);
    if (res.success) {
      extractedContent = res.stdout || "";
      usedPreproc = true;
    } else if (!/no adapter found/i.test(res.stderr || "")) {
      return {
        text: "",
        lines: [],
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        truncated: false,
        error: `Preprocessor failed with code ${res.code}`,
        stderr: res.stderr?.trim() || "No error details",
      };
    }
  }

  // If preproc did not run or had no adapter, fall back to reading text file directly
  if (!usedPreproc) {
    try {
      extractedContent = await fsRead(resolvedPath, "utf8");
    } catch (err) {
      return {
        text: "",
        lines: [],
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        truncated: false,
        error: `Failed to read file ${filePath}: ${err?.message || String(err)}`,
      };
    }
  }

  // A trailing newline terminates the last line rather than starting an empty one.
  const allLines =
    extractedContent.length === 0
      ? []
      : extractedContent.replace(/\n$/, "").split("\n");
  const totalLines = allLines.length;

  if (totalLines === 0) {
    return {
      text: "",
      lines: [],
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
    };
  }

  const start = Math.max(1, options.startLine || 1);
  const end = options.endLine
    ? Math.min(options.endLine, totalLines)
    : totalLines;
  const maxLimit = options.limit || 100;
  const maxBytes = options.maxBytes || 50000;

  if (start > totalLines) {
    return {
      text: "",
      lines: [],
      totalLines,
      startLine: start,
      endLine: end,
      truncated: false,
    };
  }

  // Slice lines (1-based to 0-based indexing) and apply token-safe truncation
  const sliced = allLines.slice(start - 1, end);
  const trunc = truncateOutput(sliced.join("\n"), {
    maxLines: maxLimit,
    maxBytes,
  });

  const finalLines = trunc.lines || sliced.slice(0, trunc.shownLines);
  const text = finalLines.join("\n");
  const truncated = trunc.truncated || sliced.length > finalLines.length;
  const requestedLines = sliced.length;
  const remainingLines = Math.max(0, requestedLines - finalLines.length);

  return {
    text,
    lines: finalLines,
    totalLines,
    requestedLines,
    remainingLines,
    startLine: start,
    endLine: finalLines.length > 0 ? start + finalLines.length - 1 : start,
    truncated,
  };
}

/**
 * Main CLI entrypoint.
 */
async function main() {
  const options = parseExtractArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    return;
  }

  if (options.error) {
    if (options.json) {
      console.log(JSON.stringify({ error: options.error }));
    } else {
      console.error(`Error: ${options.error}\n\n${USAGE}`);
    }
    process.exitCode = 1;
    return;
  }

  if (!options.filePath) {
    if (options.json) {
      console.log(JSON.stringify({ error: "File path is required." }));
    } else {
      console.error("Error: File path is required.\n\n" + USAGE);
    }
    process.exitCode = 1;
    return;
  }

  try {
    const result = await extractText(options.filePath, options);

    if (result.error) {
      if (options.json) {
        const errorObj = { error: result.error };
        if (result.stderr) {
          errorObj.stderr = result.stderr;
        }
        console.log(JSON.stringify(errorObj));
      } else {
        console.error(
          `Error: ${result.error}${result.stderr ? `\nStderr: ${result.stderr}` : ""}`,
        );
      }
      process.exitCode = 1;
      return;
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            filePath: options.filePath,
            totalLines: result.totalLines,
            requestedLines: result.requestedLines,
            remainingLines: result.remainingLines,
            startLine: result.startLine,
            endLine: result.endLine,
            truncated: result.truncated,
            lines: result.lines,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(result.text);

    if (result.truncated) {
      const remaining =
        result.remainingLines ??
        Math.max(0, result.requestedLines - result.lines.length);
      console.log(
        `\n... [${remaining} additional lines in requested range truncated. Use -s / -e or --limit to inspect more]`,
      );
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
