#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  getRepoRoot,
  isMainModule,
  makeTargetExists,
  runCommand,
} from "./utils.js";

export const SUPPORTED_MODES = [
  "unit",
  "compile",
  "acc",
  "acc-relay",
  "workflow-scripts",
  "agent-scripts",
  "release-scripts",
  "all",
];

export const MODE_TO_MAKE_TARGET = {
  unit: "unit",
  compile: "compile",
  acc: "acc",
  "acc-relay": "testaccrelay",
  all: "test-all",
};

/**
 * Make targets tried, in order, when a mode's primary target is not defined by the host makefile.
 * Downstream repositories commonly expose `test`/`testacc` instead of `unit`/`acc`.
 */
export const MAKE_TARGET_FALLBACKS = {
  unit: ["test"],
  compile: ["build"],
  acc: ["testacc"],
  "acc-relay": ["acc", "testacc"],
};

/**
 * Directories (relative to the repo root) searched recursively for each Node script suite.
 * Workflow tests may live directly in `.github/workflows/scripts/` or under its `tests/` subdirectory.
 */
export const SCRIPT_SUITE_DIRS = {
  "agent-scripts": [
    ".gemini/orchestrator",
    "agent-scripts",
    ".gemini/hooks",
    ".gemini/skills",
  ],
  "workflow-scripts": [".github/workflows/scripts"],
  "release-scripts": ["scripts"],
};

const SCRIPT_SUITE_LABELS = {
  "agent-scripts": "agent script",
  "workflow-scripts": "workflow script",
  "release-scripts": "release script",
};

/**
 * Recursively locates test files matching test conventions.
 * @param {string} dir
 * @returns {Promise<Array<string>>} Sorted paths, so suite order is the same on every filesystem
 */
export async function findTestFiles(dir) {
  const testFiles = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== ".git") {
          const subFiles = await findTestFiles(fullPath);
          testFiles.push(...subFiles);
        }
      } else if (
        entry.isFile() &&
        (entry.name.endsWith(".test.js") ||
          entry.name.endsWith(".test.mjs") ||
          entry.name.endsWith(".test.ts") ||
          entry.name.endsWith(".spec.js") ||
          entry.name.endsWith(".spec.mjs") ||
          entry.name.endsWith(".spec.ts"))
      ) {
        testFiles.push(fullPath);
      }
    }
  } catch {
    // Ignore unreadable or missing directories
  }
  return testFiles.sort();
}

/**
 * Prints help and usage information for test.js.
 */
export function printHelp() {
  console.log(`Usage: test.js [mode]
   or: test.js [-m|--mode <mode>]

Executes test suites and verification harnesses via standard interfaces.

Modes:
  unit              Run unit tests (default, executes 'make unit')
  compile           Run compile check on provider and tests (executes 'make compile')
  acc               Run acceptance tests (executes 'make acc')
  acc-relay         Run AWS Test Relay acceptance tests (executes 'make testaccrelay')
  workflow-scripts  Run workflow script unit tests (.github/workflows/scripts/**) via Node test runner
  agent-scripts     Run agent script unit tests via Node test runner
  release-scripts   Run release automation script unit tests (scripts/**) via Node test runner
  all               Run the full suite: 'make test-all' when defined, otherwise unit tests
                    plus every Node script suite that has test files

Options:
  -m, --mode        Explicitly specify test mode
  -h, --help        Show this help message
`);
}

/**
 * Parses arguments for test.js.
 * @param {Array<string>} rawArgs
 * @returns {{help?: boolean, mode?: string, error?: string}}
 */
export function parseTestArgs(rawArgs = []) {
  if (rawArgs.includes("-h") || rawArgs.includes("--help")) {
    return { help: true };
  }

  let mode = null;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "-m" || arg === "--mode") {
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

  mode = mode || "unit";

  if (!SUPPORTED_MODES.includes(mode)) {
    return {
      error: `Unknown test mode: '${mode}'. Supported modes: ${SUPPORTED_MODES.join(", ")}`,
    };
  }

  return { mode };
}

/**
 * Executes the test harness asynchronously using standard GNUmakefile targets.
 *
 * @param {object} [options]
 * @param {string} [options.mode='unit'] - The test mode to execute
 * @param {string} [options.cwd] - Working directory (defaults to repo root)
 * @param {'inherit'|'pipe'} [options.stdio='inherit'] - Child process stdio configuration
 * @param {Function} [options.commandRunner=runCommand] - Custom command runner function
 * @returns {Promise<{success: boolean, code: number, stdout: string, stderr: string, mode: string}>}
 */
export async function runTest({
  mode = "unit",
  cwd = null,
  stdio = "inherit",
  commandRunner = runCommand,
} = {}) {
  const repoRoot = cwd || (await getRepoRoot());
  const workingDir = repoRoot;

  if (SCRIPT_SUITE_DIRS[mode]) {
    const result = await runScriptSuite(mode, {
      repoRoot,
      stdio,
      commandRunner,
    });
    return { ...result, mode };
  }

  if (mode === "all") {
    if (
      await makeTargetExists("test-all", { cwd: workingDir, commandRunner })
    ) {
      const result = await commandRunner("make", ["test-all"], {
        cwd: workingDir,
        stdio,
      });
      return { ...result, mode };
    }
    return {
      ...(await runComposite({ repoRoot, stdio, commandRunner })),
      mode,
    };
  }

  const result = await runMakeMode(mode, {
    cwd: workingDir,
    stdio,
    commandRunner,
  });
  return { ...result, mode };
}

/**
 * Collects the test files for a Node script suite.
 * @param {string} suite - One of the SCRIPT_SUITE_DIRS keys
 * @param {string} repoRoot
 * @returns {Promise<Array<string>>}
 */
export async function findSuiteTestFiles(suite, repoRoot) {
  const files = [];
  for (const rel of SCRIPT_SUITE_DIRS[suite] || []) {
    files.push(...(await findTestFiles(path.join(repoRoot, rel))));
  }
  return [...new Set(files)].sort();
}

/**
 * Runs `fn(env)` with a writable, empty global Git config when GIT_CONFIG_GLOBAL is `/dev/null`,
 * so tests that run `git config --global` neither fail nor write to the developer's real config.
 * Otherwise `fn` receives an empty env override. The temporary directory is removed afterwards.
 * @template T
 * @param {(env: object) => Promise<T>} fn - Receives env overrides for the child process
 * @param {object} [options]
 * @param {object} [options.env=process.env] - Environment to inspect
 * @returns {Promise<T>}
 */
export async function withIsolatedGitConfig(fn, { env = process.env } = {}) {
  if (env.GIT_CONFIG_GLOBAL !== "/dev/null") {
    return fn({});
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gemini-gitconfig-"));
  const gitconfig = path.join(dir, ".gitconfig");
  try {
    await fs.writeFile(gitconfig, "");
    return await fn({ GIT_CONFIG_GLOBAL: gitconfig });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function runScriptSuite(suite, { repoRoot, stdio, commandRunner }) {
  const testFiles = await findSuiteTestFiles(suite, repoRoot);
  if (testFiles.length === 0) {
    return {
      success: false,
      code: 1,
      stdout: "",
      stderr: `No ${SCRIPT_SUITE_LABELS[suite]} test files found`,
    };
  }
  return withIsolatedGitConfig((env) =>
    commandRunner(process.execPath, ["--test", ...testFiles], {
      cwd: repoRoot,
      stdio,
      env,
    }),
  );
}

/**
 * Runs a make-backed mode, falling back to conventional alternatives (see MAKE_TARGET_FALLBACKS)
 * when the primary target is not defined.
 */
async function runMakeMode(mode, { cwd, stdio, commandRunner }) {
  const primary = MODE_TO_MAKE_TARGET[mode] || mode;
  for (const target of [primary, ...(MAKE_TARGET_FALLBACKS[mode] || [])]) {
    if (await makeTargetExists(target, { cwd, commandRunner })) {
      return commandRunner("make", [target], { cwd, stdio });
    }
  }
  // Nothing matched: run the primary target so make reports the missing rule.
  return commandRunner("make", [primary], { cwd, stdio });
}

/**
 * Runs unit tests plus every Node script suite that has test files, for repositories
 * without a `test-all` target. Every step runs even if an earlier one fails.
 */
async function runComposite({ repoRoot, stdio, commandRunner }) {
  const steps = [];
  if (
    (await makeTargetExists("unit", { cwd: repoRoot, commandRunner })) ||
    (await makeTargetExists("test", { cwd: repoRoot, commandRunner }))
  ) {
    steps.push({
      name: "unit",
      run: () => runMakeMode("unit", { cwd: repoRoot, stdio, commandRunner }),
    });
  }
  for (const suite of Object.keys(SCRIPT_SUITE_DIRS)) {
    if ((await findSuiteTestFiles(suite, repoRoot)).length > 0) {
      steps.push({
        name: suite,
        run: () => runScriptSuite(suite, { repoRoot, stdio, commandRunner }),
      });
    }
  }
  if (steps.length === 0) {
    return {
      success: false,
      code: 1,
      stdout: "",
      stderr: "No test targets or test files found",
    };
  }

  const outcomes = [];
  for (const step of steps) {
    outcomes.push({ name: step.name, ...(await step.run()) });
  }
  const failed = outcomes.filter((o) => !o.success);
  return {
    success: failed.length === 0,
    code: failed.length === 0 ? 0 : failed[0].code || 1,
    stdout: outcomes
      .map((o) => `[${o.name}] ${o.success ? "passed" : "failed"}`)
      .join("\n"),
    stderr: failed
      .map((o) => o.stderr)
      .filter(Boolean)
      .join("\n"),
    steps: outcomes.map((o) => ({
      name: o.name,
      success: o.success,
      code: o.code,
    })),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseTestArgs(args);

  if (parsed.help) {
    printHelp();
    process.exit(0);
  }

  if (parsed.error) {
    console.error(`❌ Error: ${parsed.error}`);
    printHelp();
    process.exit(1);
  }

  const { mode } = parsed;
  console.log(`▶️ Running test suite [mode: ${mode}]...`);

  const result = await runTest({ mode, stdio: "inherit" });

  if (result.success) {
    console.log(`✅ Test suite passed [mode: ${mode}]`);
    process.exit(0);
  } else {
    console.error(
      `❌ Test suite failed [mode: ${mode}] (exit code: ${result.code})`,
    );
    process.exit(result.code);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ Fatal error in test runner: ${err?.message || err}`);
    process.exit(1);
  });
}
