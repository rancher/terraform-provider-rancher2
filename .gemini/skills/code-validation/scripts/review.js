#!/usr/bin/env node
import path from "node:path";
import { fileExists, getRepoRoot, isMainModule, runCommand } from "./utils.js";

export const USAGE = `
Usage: review.js [options]

Run the developer orchestrator review loop non-interactively to inspect staged
code against the active plan (plans/current.md) until clean convergence.

Options:
  -u, --use-case <1-6>          Select orchestrator use case (default: '6')
      --review-loop             Shortcut for use case 6 (default)
      --pr-comments             Shortcut for use case 5
  -t, --task, --objective <str> Task objective for use cases 1-4
  -y, --yes                     Accepted for compatibility; the active plan is always auto-approved
      --no-commit               Do not commit changes after review (default: true)
      --auto-commit             Automatically commit changes if review passes
  -h, --help                    Show this help message

Positional arguments are rejected; select the use case with -u.

Examples:
  node .gemini/skills/code-validation/scripts/review.js
  node .gemini/skills/code-validation/scripts/review.js --review-loop
  node .gemini/skills/code-validation/scripts/review.js --auto-commit
`.trim();

/**
 * Parses arguments for review.js.
 * @param {Array<string>} rawArgs
 * @returns {object} Parsed options
 */
export function parseReviewArgs(rawArgs = []) {
  const options = {
    useCase: "6",
    objective: "",
    approvePlan: true,
    noCommit: false,
    autoCommit: false,
    help: false,
  };
  let explicitNoCommit = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];

    if (arg === "-h" || arg === "--help") {
      options.help = true;
      options.noCommit = true;
      return options;
    }

    if (arg === "--review-loop") {
      options.useCase = "6";
      continue;
    }

    if (arg === "--pr-comments") {
      options.useCase = "5";
      continue;
    }

    if (arg === "-u" || arg === "--use-case" || arg.startsWith("--use-case=")) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) {
        val = rawArgs[++i];
      }
      if (!/^[1-6]$/.test(val.trim())) {
        options.error = `Option '${arg}' requires a numeric value (1-6).`;
        return options;
      }
      options.useCase = val.trim();
      continue;
    }

    if (
      arg === "-t" ||
      arg === "--task" ||
      arg === "--objective" ||
      arg.startsWith("-t=") ||
      arg.startsWith("--task=") ||
      arg.startsWith("--objective=")
    ) {
      let val = "";
      if (arg.includes("=")) {
        val = arg.slice(arg.indexOf("=") + 1);
      } else if (i + 1 < rawArgs.length && !rawArgs[i + 1].startsWith("-")) {
        val = rawArgs[++i];
      }
      if (!val.trim()) {
        options.error = `Option '${arg}' requires a value.`;
        return options;
      }
      options.objective = val.trim();
      continue;
    }

    if (arg === "-y" || arg === "--yes") {
      // No-op kept so existing invocations keep working: non-interactive review always approves the plan.
      options.approvePlan = true;
      continue;
    }

    if (arg === "--no-commit") {
      if (options.autoCommit) {
        options.error =
          "Cannot specify both --no-commit and --auto-commit simultaneously.";
        return options;
      }
      explicitNoCommit = true;
      options.noCommit = true;
      continue;
    }

    if (arg === "--auto-commit") {
      if (explicitNoCommit) {
        options.error =
          "Cannot specify both --no-commit and --auto-commit simultaneously.";
        return options;
      }
      options.autoCommit = true;
      continue;
    }

    if (arg.startsWith("-")) {
      options.error = `Unknown option: ${arg}`;
      return options;
    }

    options.error = `Unexpected argument: '${arg}'`;
    return options;
  }

  if (!options.autoCommit) {
    options.noCommit = true;
  }

  return options;
}

/**
 * Executes the orchestrator review loop non-interactively.
 * @param {object} options - Options from parseReviewArgs
 * @param {object} [inject] - Dependency injection for testing
 * @returns {Promise<{success: boolean, code: number, error?: string}>}
 */
export async function runReview(
  options = {},
  { runCmd = runCommand, customRepoRoot = null } = {},
) {
  if (options.error) {
    return {
      success: false,
      code: 1,
      error: options.error,
    };
  }

  const root = customRepoRoot || (await getRepoRoot());
  const orchestratorScript = path.join(
    root,
    ".gemini/orchestrator/orchestrator.js",
  );

  if (!(await fileExists(orchestratorScript))) {
    return {
      success: false,
      code: 1,
      error: `Orchestrator script not found at: ${orchestratorScript}`,
    };
  }

  const args = [orchestratorScript, "--non-interactive"];

  if (options.useCase) {
    args.push("--use-case", options.useCase);
  }

  if (options.objective) {
    args.push("--objective", options.objective);
  }

  if (options.approvePlan) {
    args.push("--yes");
  }

  if (options.autoCommit) {
    args.push("--auto-commit");
  } else if (options.noCommit) {
    args.push("--no-commit");
  }

  console.log(
    `▶️ Running orchestrator review loop [use-case: ${options.useCase || "6"}]...`,
  );

  const result = await runCmd(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
  });

  return {
    success: result.success,
    code: result.code,
  };
}

/**
 * Main CLI entrypoint.
 */
async function main() {
  const options = parseReviewArgs(process.argv.slice(2));

  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (options.error) {
    console.error(`❌ Error: ${options.error}\n\n${USAGE}`);
    process.exit(1);
  }

  try {
    const result = await runReview(options);
    if (!result.success) {
      if (result.error) {
        console.error(`❌ Review execution error: ${result.error}`);
      }
      process.exit(result.code || 1);
    }
    process.exit(0);
  } catch (err) {
    console.error(
      `❌ Unexpected error in review.js: ${err?.message || String(err)}`,
    );
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
