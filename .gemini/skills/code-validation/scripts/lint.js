#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import {
  fileExists,
  getRepoRoot,
  isMainModule,
  makeTargetExists,
  resolveNodeBin,
  runCommand,
} from "./utils.js";

export const SUPPORTED_MODES = [
  "all",
  "terraform",
  "actionlint",
  "eslint",
  "shellcheck",
  "shfmt",
  "prettier",
  "markdownlint",
  "golangci-lint",
  "tests",
  "gitleaks",
  "cspell",
];

/**
 * Prints help and usage information for lint.js.
 */
export function printHelp() {
  console.log(`Usage: lint.js [mode] [-f|--fix]
   or: lint.js [-m|--mode <mode>] [-f|--fix]

Executes static analysis and formatting verification suites via standard interfaces.

Modes:
  all             Execute all verification suites via 'make lint' (default)
  terraform       Lint Terraform configurations
  actionlint      Lint GitHub Actions workflow files
  eslint          Lint JavaScript/MJS codebase files
  shellcheck      Lint shell script code
  shfmt           Verify shell script formatting
  prettier        Verify formatting of JS, JSON, and MD files
  markdownlint    Validate Markdown semantic structure
  golangci-lint   Check Go source code against static analysis rules
  tests           Run Go test-specific linters
  gitleaks        Scan repository for hardcoded secrets
  cspell          Verify spelling across codebase files

Options:
  -f, --fix       Auto-format code where supported (Prettier, shfmt, golangci-lint)
  -m, --mode      Explicitly specify linting mode
  -h, --help      Show this help message
`);
}

/**
 * Parses arguments for lint.js.
 * @param {Array<string>} rawArgs
 * @returns {{help?: boolean, mode?: string, fix?: boolean, error?: string}}
 */
export function parseLintArgs(rawArgs = []) {
  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    return { help: true };
  }

  let fix = false;
  let mode = null;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "-f" || arg === "--fix") {
      fix = true;
    } else if (arg === "-m" || arg === "--mode") {
      if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) {
        mode = rawArgs[++i];
      } else {
        return { error: "Option --mode requires a value." };
      }
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
    } else if (arg.startsWith("-")) {
      return { error: `Unknown option: '${arg}'` };
    } else if (!arg.startsWith("-")) {
      if (mode === null) {
        mode = arg;
      } else {
        return { error: `Unexpected argument: '${arg}'` };
      }
    }
  }

  mode = mode || "all";

  if (!SUPPORTED_MODES.includes(mode)) {
    return {
      error: `Unknown lint mode: '${mode}'. Supported modes: ${SUPPORTED_MODES.join(", ")}`,
    };
  }

  return { mode, fix };
}

/**
 * Extracts the prerequisites declared on a target's rule lines.
 *
 * - Only horizontal whitespace is permitted around the colon so that a rule with no prerequisites
 *   never captures its recipe (on the following line) as prerequisite tokens.
 * - Every rule line for the target is merged, matching make semantics for split rule declarations.
 * - Target-specific variable assignments (e.g. `lint: GOFLAGS = -mod=mod`) are ignored.
 * - The order-only separator (`|`) is dropped; order-only prerequisites are still returned.
 *
 * @param {string} content - Makefile text or `make -p` database output
 * @param {string} targetName
 * @returns {Array<string>}
 */
export function parseRulePrerequisites(content, targetName) {
  const joined = content.replace(/\\\r?\n[ \t]*/g, " ");
  const escapedTarget = targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ruleRegex = new RegExp(
    `^${escapedTarget}[ \\t]*::?(?!=)[ \\t]*([^#\\r\\n]*)`,
    "gm",
  );
  const tokens = [];
  for (const match of joined.matchAll(ruleRegex)) {
    const body = match[1].trim();
    if (!body || body.includes("=")) {
      continue;
    }
    for (const token of body.split(/\s+/)) {
      if (token && token !== "\\" && token !== "|" && !tokens.includes(token)) {
        tokens.push(token);
      }
    }
  }
  return tokens;
}

/**
 * Reports whether the content declares a rule (not a variable assignment) for the target.
 * @param {string} content
 * @param {string} targetName
 * @returns {boolean}
 */
function hasRule(content, targetName) {
  const escapedTarget = targetName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escapedTarget}[ \\t]*::?(?!=)`, "m").test(content);
}

/**
 * Loads the rule definitions used to resolve a target's prerequisites.
 * Prefers the evaluated make database (`make -pn`), falling back to the raw makefile text.
 * @param {Function} commandRunner
 * @param {string} workingDir
 * @param {string} targetName
 * @returns {Promise<string>} Rule content, or an empty string when no rule source is available
 */
async function loadMakeRules(commandRunner, workingDir, targetName) {
  // First attempt: probe make database for rule prerequisites
  try {
    const dbRes = await commandRunner("make", ["-pn", targetName], {
      cwd: workingDir,
      stdio: "pipe",
    });
    const output = `${dbRes.stdout || ""}\n${dbRes.stderr || ""}`;
    if (hasRule(output, targetName)) {
      return output;
    }
  } catch {
    // Fall back to reading makefile directly
  }

  // Second attempt: parse makefile directly if present
  for (const filename of ["GNUmakefile", "Makefile", "makefile"]) {
    try {
      const rawContent = await fs.readFile(
        path.join(workingDir, filename),
        "utf8",
      );
      if (hasRule(rawContent, targetName)) {
        return rawContent;
      }
    } catch {
      // Continue to next file
    }
  }

  return "";
}

export async function discoverPrerequisites(
  commandRunner,
  workingDir,
  targetName,
) {
  // Returns an empty list when the target has a direct recipe only or does not exist.
  // Callers must still invoke the target itself so its recipe (or a missing-rule error) surfaces.
  const content = await loadMakeRules(commandRunner, workingDir, targetName);
  return parseRulePrerequisites(content, targetName);
}

export const discoverLintPrerequisites = (commandRunner, workingDir) =>
  discoverPrerequisites(commandRunner, workingDir, "lint");

export const discoverFmtPrerequisites = (commandRunner, workingDir) =>
  discoverPrerequisites(commandRunner, workingDir, "fmt");

/**
 * Name segments that identify a Go-specific make target or tool, e.g. `lint-go`, `fmt-go`,
 * `gofmt`, `golangci-lint`, `fmt-goimports`, `$(GOBIN)/golangci-lint`.
 */
const GO_TARGET_SEGMENTS = new Set([
  "go",
  "golang",
  "gofmt",
  "gofumpt",
  "goimports",
  "golangci",
  "golint",
  "govet",
  "gosec",
  "govulncheck",
  "staticcheck",
]);

/**
 * Reports whether a make target name refers to a Go-specific check or tool.
 * The name is split on common separators (`-`, `_`, `.`, `/`, `:`) and matched segment by segment,
 * so unrelated names that merely contain "go" (e.g. `lint-cargo`, `mongo-check`) are not matched.
 * @param {string} targetName
 * @returns {boolean}
 */
export function isGoTarget(targetName) {
  return targetName
    .toLowerCase()
    .split(/[-_./:]+/)
    .some((segment) => GO_TARGET_SEGMENTS.has(segment));
}

/**
 * Builds the make arguments that run an aggregate target while skipping its Go-specific prerequisites.
 *
 * The prerequisite graph is walked from the aggregate target through non-Go targets so that Go targets
 * nested under intermediate aggregates (e.g. `lint: lint-all`, `lint-all: lint-go`) are found too.
 * Go prerequisites are passed to make via `-o` (`--assume-old`), which marks them as already up to date
 * so neither their recipes nor their own prerequisites execute. The aggregate target itself is always
 * invoked, preserving any recipe attached directly to it and surfacing a missing-rule error when the
 * target does not exist.
 *
 * @param {Function} commandRunner
 * @param {string} workingDir
 * @param {string} targetName
 * @returns {Promise<{args: Array<string>, skipped: Array<string>}>}
 */
export async function buildNonGoMakeArgs(
  commandRunner,
  workingDir,
  targetName,
) {
  const content = await loadMakeRules(commandRunner, workingDir, targetName);
  const skipped = [];
  const visited = new Set([targetName]);
  const queue = [targetName];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const prereq of parseRulePrerequisites(content, current)) {
      if (isGoTarget(prereq)) {
        if (!skipped.includes(prereq)) {
          skipped.push(prereq);
        }
      } else if (!visited.has(prereq)) {
        visited.add(prereq);
        queue.push(prereq);
      }
    }
  }
  const args = [...skipped.flatMap((t) => ["-o", t]), targetName];
  return { args, skipped };
}

async function runNonGoTargets(commandRunner, workingDir, targetName, stdio) {
  const { args, skipped } = await buildNonGoMakeArgs(
    commandRunner,
    workingDir,
    targetName,
  );
  const skipNote =
    skipped.length > 0
      ? `Skipping Go ${targetName} prerequisites (no go.mod found): ${skipped.join(", ")}`
      : "";
  if (skipNote && stdio === "inherit") {
    console.log(skipNote);
  }
  const res = await commandRunner("make", args, { cwd: workingDir, stdio });
  return {
    success: res.success,
    code: res.success ? 0 : res.code || 1,
    stdout: [skipNote, res.stdout].filter(Boolean).join("\n"),
    stderr: res.stderr || "",
  };
}

async function runNonGoLintTargets(commandRunner, workingDir, stdio) {
  return runNonGoTargets(commandRunner, workingDir, "lint", stdio);
}

async function runNonGoFmtTargets(commandRunner, workingDir, stdio) {
  return runNonGoTargets(commandRunner, workingDir, "fmt", stdio);
}

/**
 * Executes the linting harness asynchronously.
 *
 * @param {object} [options]
 * @param {string} [options.mode='all'] - The linting mode to execute
 * @param {boolean} [options.fix=false] - Whether to apply fixes where supported
 * @param {string} [options.cwd] - Working directory (defaults to repo root)
 * @param {'inherit'|'pipe'} [options.stdio='inherit'] - Child process stdio configuration
 * @param {Function} [options.commandRunner=runCommand] - Custom command runner function
 * @returns {Promise<{success: boolean, code: number, stdout: string, stderr: string, mode: string, fix: boolean}>}
 */
export async function runLint({
  mode = "all",
  fix = false,
  cwd = null,
  stdio = "inherit",
  commandRunner = runCommand,
} = {}) {
  const repoRoot = await getRepoRoot();
  const workingDir = cwd || repoRoot;

  if (mode === "all") {
    const hasGo = await fileExists(path.join(workingDir, "go.mod"));

    if (!hasGo) {
      let fmtRes = { success: true, code: 0, stdout: "", stderr: "" };
      if (fix) {
        fmtRes = await runNonGoFmtTargets(commandRunner, workingDir, stdio);
      }
      const lintRes = await runNonGoLintTargets(
        commandRunner,
        workingDir,
        stdio,
      );
      const overallSuccess = fmtRes.success && lintRes.success;
      return {
        success: overallSuccess,
        code: overallSuccess ? 0 : lintRes.code || fmtRes.code || 1,
        stdout: [fmtRes.stdout, lintRes.stdout].filter(Boolean).join("\n"),
        stderr: [fmtRes.stderr, lintRes.stderr].filter(Boolean).join("\n"),
        mode,
        fix,
      };
    }

    if (fix) {
      const fmtRes = await commandRunner("make", ["fmt"], {
        cwd: workingDir,
        stdio,
      });
      const lintRes = await commandRunner("make", ["lint"], {
        cwd: workingDir,
        stdio,
      });
      const overallSuccess = fmtRes.success && lintRes.success;
      return {
        success: overallSuccess,
        code: overallSuccess ? 0 : lintRes.code || fmtRes.code || 1,
        stdout: [fmtRes.stdout, lintRes.stdout].filter(Boolean).join("\n"),
        stderr: [fmtRes.stderr, lintRes.stderr].filter(Boolean).join("\n"),
        mode,
        fix,
      };
    }

    const result = await commandRunner("make", ["lint"], {
      cwd: workingDir,
      stdio,
    });
    return { ...result, mode, fix };
  }

  let result;
  switch (mode) {
  case "golangci-lint": {
    const hasGo = await fileExists(path.join(workingDir, "go.mod"));
    if (!hasGo) {
      return {
        success: true,
        code: 0,
        stdout: `Skipping golangci-lint: no go.mod found in '${workingDir}'`,
        stderr: "",
        mode,
        fix,
      };
    }
    result = await commandRunner(
      "golangci-lint",
      fix ? ["run", "--fix"] : ["run"],
      { cwd: workingDir, stdio },
    );
    break;
  }
  case "eslint":
    // Prefer the repository's own `lint-scripts` target; downstream repos that do not
    // define it get a direct ESLint run against their own config.
    if (
      !fix &&
        (await makeTargetExists("lint-scripts", {
          cwd: workingDir,
          commandRunner,
        }))
    ) {
      result = await commandRunner("make", ["lint-scripts"], {
        cwd: workingDir,
        stdio,
      });
    } else {
      const eslintBin = await resolveNodeBin("eslint", workingDir);
      result = await commandRunner(eslintBin, fix ? ["--fix", "."] : ["."], {
        cwd: workingDir,
        stdio,
      });
    }
    break;
  case "prettier":
    result = await commandRunner(
      "prettier",
      fix ? ["--write", "."] : ["--check", "."],
      { cwd: workingDir, stdio },
    );
    break;
  case "shfmt":
    result = await commandRunner("shfmt", fix ? ["-w", "."] : ["-d", "."], {
      cwd: workingDir,
      stdio,
    });
    break;
  case "cspell":
    result = await commandRunner(
      "cspell",
      ["lint", "--no-progress", "**/*"],
      { cwd: workingDir, stdio },
    );
    break;
  case "gitleaks":
    result = await commandRunner(
      "gitleaks",
      ["detect", "--no-banner", "-v", "--no-git"],
      { cwd: workingDir, stdio },
    );
    break;
  case "markdownlint":
    result = await commandRunner(
      "markdownlint",
      ["**/*.md", "--ignore", "node_modules"],
      { cwd: workingDir, stdio },
    );
    break;
  case "actionlint":
    result = await commandRunner("actionlint", [], {
      cwd: workingDir,
      stdio,
    });
    break;
  case "terraform":
    result = await commandRunner("terraform", ["fmt", fix ? "." : "-check"], {
      cwd: workingDir,
      stdio,
    });
    break;
  default:
    result = await commandRunner(
      "make",
      [mode === "all" ? "lint" : `lint-${mode}`],
      { cwd: workingDir, stdio },
    );
    break;
  }

  return {
    ...result,
    mode,
    fix,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseLintArgs(args);

  if (parsed.help) {
    printHelp();
    process.exit(0);
  }

  if (parsed.error) {
    console.error(`❌ Error: ${parsed.error}`);
    printHelp();
    process.exit(1);
  }

  const { mode, fix } = parsed;
  console.log(
    `▶️ Running static analysis [mode: ${mode}${fix ? ", fix: true" : ""}]...`,
  );

  const result = await runLint({ mode, fix, stdio: "inherit" });

  if (result.success) {
    console.log(
      `✅ Static analysis passed [mode: ${mode}${fix ? ", fix: true" : ""}]`,
    );
    process.exit(0);
  } else {
    console.error(
      `❌ Static analysis failed [mode: ${mode}] (exit code: ${result.code})`,
    );
    process.exit(result.code);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ Fatal error in lint runner: ${err?.message || err}`);
    process.exit(1);
  });
}
