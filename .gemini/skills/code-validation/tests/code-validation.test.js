import assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";

import {
  parseFormatArgs,
  runFormat,
  SUPPORTED_TARGETS,
} from "../scripts/format.js";
import {
  buildNonGoMakeArgs,
  discoverFmtPrerequisites,
  discoverLintPrerequisites,
  isGoTarget,
  parseRulePrerequisites,
  parseLintArgs,
  runLint,
  SUPPORTED_MODES as LINT_MODES,
} from "../scripts/lint.js";
import { parseReviewArgs, runReview } from "../scripts/review.js";
import {
  findSuiteTestFiles,
  findTestFiles,
  parseTestArgs,
  runTest,
  SUPPORTED_MODES as TEST_MODES,
  withIsolatedGitConfig,
} from "../scripts/test.js";
import {
  getRepoRoot,
  isMainModule,
  makeTargetExists,
  resolveNodeBin,
  runCommand,
} from "../scripts/utils.js";
import {
  formatSummary,
  parseValidateArgs,
  runValidate,
} from "../scripts/validate.js";
import { parseOrchestratorArgs } from "../../../orchestrator/orchestrator.js";

/**
 * Creates a mock command runner that simulates GNU make semantics for a set of rules.
 * Supports `make -pn <target>` (database dump), `-o <target>` (assume-old) and recursive prerequisite builds.
 * @param {Record<string, {prereqs?: Array<string>, recipe?: {success: boolean, code?: number, stdout?: string, stderr?: string}}>} rules
 * @returns {{runner: Function, calls: Array<{cmd: string, args: Array<string>, opts: object}>, ran: Array<string>}}
 */
function createFakeMake(rules) {
  const calls = [];
  const ran = [];
  const runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd !== "make") {
      return { success: true, code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "-pn") {
      const db = Object.entries(rules)
        .map(
          ([name, rule]) =>
            `${name}: ${(rule.prereqs || []).join(" ")}\n#  Phony target (prerequisite of .PHONY).`,
        )
        .join("\n\n");
      return { success: true, code: 0, stdout: `${db}\n`, stderr: "" };
    }

    const assumedOld = new Set();
    const goals = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-o") {
        assumedOld.add(args[++i]);
      } else {
        goals.push(args[i]);
      }
    }

    const stdout = [];
    const build = (name, parent) => {
      if (assumedOld.has(name)) {
        return null;
      }
      const rule = rules[name];
      if (!rule) {
        const neededBy = parent ? `, needed by '${parent}'` : "";
        return {
          success: false,
          code: 2,
          stderr: `make: *** No rule to make target '${name}'${neededBy}.  Stop.`,
        };
      }
      for (const prereq of rule.prereqs || []) {
        const failure = build(prereq, name);
        if (failure) {
          return failure;
        }
      }
      const recipe = rule.recipe || { success: true };
      ran.push(name);
      if (recipe.stdout) {
        stdout.push(recipe.stdout);
      }
      return recipe.success
        ? null
        : {
          success: false,
          code: 2,
          stderr: recipe.stderr || `make: *** [${name}] Error 1`,
        };
    };

    for (const goal of goals) {
      const failure = build(goal, null);
      if (failure) {
        return { ...failure, stdout: stdout.join("\n") };
      }
    }
    return { success: true, code: 0, stdout: stdout.join("\n"), stderr: "" };
  };
  return { runner, calls, ran };
}

/**
 * Creates a temporary directory without a go.mod, runs the callback, and removes it afterwards.
 * @param {string} prefix
 * @param {(dir: string) => Promise<void>} fn
 */
async function withNonGoDir(prefix, fn) {
  const dir = path.join(
    os.tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await fs.mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const GOLANGCI_NO_MODULE_ERROR =
  'level=error msg="[linters_context] typechecking error: pattern ./...: directory prefix . does not contain main module or its selected dependencies"';

test("code-validation skill - utils.js", async (t) => {
  await t.test(
    "getRepoRoot resolves repository root containing .git",
    async () => {
      const root = await getRepoRoot();
      assert.ok(typeof root === "string" && root.length > 0);
      const gitStat = await fs.stat(path.join(root, ".git"));
      assert.ok(gitStat.isDirectory() || gitStat.isFile());
    },
  );

  await t.test(
    "runCommand executes command with stdio pipe and returns stdout",
    async () => {
      const res = await runCommand(
        "node",
        ["-e", 'process.stdout.write("hello world")'],
        {
          stdio: "pipe",
        },
      );
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.code, 0);
      assert.strictEqual(res.stdout, "hello world");
    },
  );

  await t.test(
    "runCommand captures output when stdio is specified as an array",
    async () => {
      const res = await runCommand(
        "node",
        ["-e", 'process.stdout.write("out"); process.stderr.write("err")'],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.code, 0);
      assert.strictEqual(res.stdout, "out");
      assert.strictEqual(res.stderr, "err");
    },
  );

  await t.test(
    "runCommand handles non-zero exit codes gracefully without throwing",
    async () => {
      const res = await runCommand("node", ["-e", "process.exit(42)"], {
        stdio: "pipe",
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.code, 42);
    },
  );

  await t.test(
    "runCommand handles spawn error on non-existent command",
    async () => {
      const res = await runCommand("non_existent_command_123456789", [], {
        stdio: "pipe",
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.code, 1);
      assert.ok(res.stderr.length > 0);
    },
  );

  await t.test(
    "runCommand sets NO_COLOR to 1 even when empty string is provided",
    async () => {
      const origNoColor = process.env.NO_COLOR;
      process.env.NO_COLOR = "";
      try {
        const res = await runCommand(
          "node",
          ["-e", 'process.stdout.write(process.env.NO_COLOR || "")'],
          {
            stdio: "pipe",
          },
        );
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.stdout, "1");
      } finally {
        if (origNoColor === undefined) {
          delete process.env.NO_COLOR;
        } else {
          process.env.NO_COLOR = origNoColor;
        }
      }
    },
  );
});

test("code-validation skill - parseLintArgs", async (t) => {
  await t.test("defaults to all mode without fix", () => {
    const res = parseLintArgs([]);
    assert.strictEqual(res.mode, "all");
    assert.strictEqual(res.fix, false);
  });

  await t.test("handles help flags", () => {
    assert.deepStrictEqual(parseLintArgs(["-h"]), { help: true });
    assert.deepStrictEqual(parseLintArgs(["--help"]), { help: true });
  });

  await t.test("parses positional mode argument", () => {
    const res = parseLintArgs(["eslint"]);
    assert.strictEqual(res.mode, "eslint");
    assert.strictEqual(res.fix, false);
  });

  await t.test("parses -f and --fix flags", () => {
    const res1 = parseLintArgs(["-f"]);
    assert.strictEqual(res1.fix, true);
    assert.strictEqual(res1.mode, "all");

    const res2 = parseLintArgs(["shfmt", "--fix"]);
    assert.strictEqual(res2.mode, "shfmt");
    assert.strictEqual(res2.fix, true);
  });

  await t.test("parses -m and --mode flags", () => {
    const res1 = parseLintArgs(["-m", "golangci-lint"]);
    assert.strictEqual(res1.mode, "golangci-lint");

    const res2 = parseLintArgs(["--mode", "cspell"]);
    assert.strictEqual(res2.mode, "cspell");

    const res3 = parseLintArgs(["--mode=prettier"]);
    assert.strictEqual(res3.mode, "prettier");
  });

  await t.test("returns error for missing --mode value", () => {
    const res = parseLintArgs(["-m"]);
    assert.ok(res.error?.includes("requires a value"));
  });

  await t.test(
    "returns error when flag immediately follows -m or --mode",
    () => {
      const res1 = parseLintArgs(["-m", "--fix"]);
      assert.ok(res1.error?.includes("requires a value"));
      const res2 = parseLintArgs(["--mode", "-f"]);
      assert.ok(res2.error?.includes("requires a value"));
    },
  );

  await t.test("returns error for unsupported mode", () => {
    const res = parseLintArgs(["invalid-mode"]);
    assert.ok(res.error?.includes("Unknown lint mode"));
  });

  await t.test("all supported modes are accepted", () => {
    for (const mode of LINT_MODES) {
      const res = parseLintArgs([mode]);
      assert.strictEqual(res.mode, mode);
    }
  });

  await t.test("returns error for unknown options", () => {
    const res = parseLintArgs(["--unknown-flag"]);
    assert.ok(res.error?.includes("Unknown option"));
  });
});

test("code-validation skill - parseTestArgs", async (t) => {
  await t.test("defaults to unit mode", () => {
    const res = parseTestArgs([]);
    assert.strictEqual(res.mode, "unit");
  });

  await t.test("handles help flags", () => {
    assert.deepStrictEqual(parseTestArgs(["-h"]), { help: true });
    assert.deepStrictEqual(parseTestArgs(["--help"]), { help: true });
  });

  await t.test("parses positional mode argument", () => {
    const res = parseTestArgs(["all"]);
    assert.strictEqual(res.mode, "all");
  });

  await t.test("parses -m and --mode flags", () => {
    const res1 = parseTestArgs(["-m", "workflow-scripts"]);
    assert.strictEqual(res1.mode, "workflow-scripts");

    const res2 = parseTestArgs(["--mode", "agent-scripts"]);
    assert.strictEqual(res2.mode, "agent-scripts");

    const res3 = parseTestArgs(["--mode=compile"]);
    assert.strictEqual(res3.mode, "compile");
  });

  await t.test("returns error for missing --mode value", () => {
    const res = parseTestArgs(["--mode"]);
    assert.ok(res.error?.includes("requires a value"));
  });

  await t.test(
    "returns error when flag immediately follows -m or --mode",
    () => {
      const res1 = parseTestArgs(["-m", "--all"]);
      assert.ok(res1.error?.includes("requires a value"));
      const res2 = parseTestArgs(["--mode", "-m"]);
      assert.ok(res2.error?.includes("requires a value"));
    },
  );

  await t.test("returns error for unsupported test mode", () => {
    const res = parseTestArgs(["non-existent-test"]);
    assert.ok(res.error?.includes("Unknown test mode"));
  });

  await t.test("all supported test modes are accepted", () => {
    for (const mode of TEST_MODES) {
      const res = parseTestArgs([mode]);
      assert.strictEqual(res.mode, mode);
    }
  });

  await t.test("returns error for unknown options", () => {
    const res = parseTestArgs(["--unknown-flag"]);
    assert.ok(res.error?.includes("Unknown option"));
  });
});

test("code-validation skill - parseFormatArgs", async (t) => {
  await t.test("defaults to all target without check", () => {
    const res = parseFormatArgs([]);
    assert.strictEqual(res.target, "all");
    assert.strictEqual(res.check, false);
  });

  await t.test("handles help flags", () => {
    assert.deepStrictEqual(parseFormatArgs(["-h"]), { help: true });
    assert.deepStrictEqual(parseFormatArgs(["--help"]), { help: true });
  });

  await t.test("parses positional target argument", () => {
    const res = parseFormatArgs(["go"]);
    assert.strictEqual(res.target, "go");
    assert.strictEqual(res.check, false);
  });

  await t.test("parses -c and --check flags", () => {
    const res1 = parseFormatArgs(["-c"]);
    assert.strictEqual(res1.check, true);
    assert.strictEqual(res1.target, "all");

    const res2 = parseFormatArgs(["prettier", "--check"]);
    assert.strictEqual(res2.target, "prettier");
    assert.strictEqual(res2.check, true);
  });

  await t.test("parses -t and --target flags", () => {
    const res1 = parseFormatArgs(["-t", "shfmt"]);
    assert.strictEqual(res1.target, "shfmt");

    const res2 = parseFormatArgs(["--target", "golangci-lint"]);
    assert.strictEqual(res2.target, "golangci-lint");

    const res3 = parseFormatArgs(["--target=gofmt"]);
    assert.strictEqual(res3.target, "gofmt");
  });

  await t.test("returns error for missing --target value", () => {
    const res = parseFormatArgs(["-t"]);
    assert.ok(res.error?.includes("requires a value"));
  });

  await t.test(
    "returns error when flag immediately follows -t or --target",
    () => {
      const res1 = parseFormatArgs(["-t", "--check"]);
      assert.ok(res1.error?.includes("requires a value"));
      const res2 = parseFormatArgs(["--target", "-c"]);
      assert.ok(res2.error?.includes("requires a value"));
    },
  );

  await t.test("returns error for unsupported format target", () => {
    const res = parseFormatArgs(["rustfmt"]);
    assert.ok(res.error?.includes("Unknown format target"));
  });

  await t.test("all supported format targets are accepted", () => {
    for (const target of SUPPORTED_TARGETS) {
      const res = parseFormatArgs([target]);
      assert.strictEqual(res.target, target);
    }
  });

  await t.test("returns error for unknown options", () => {
    const res = parseFormatArgs(["--unknown-flag"]);
    assert.ok(res.error?.includes("Unknown option"));
  });
});

test("code-validation skill - parseValidateArgs", async (t) => {
  await t.test("defaults to lint all and test unit without fix", () => {
    const res = parseValidateArgs([]);
    assert.strictEqual(res.fix, false);
    assert.strictEqual(res.all, false);
    assert.strictEqual(res.lintMode, "all");
    assert.strictEqual(res.testMode, "unit");
    assert.strictEqual(res.skipLint, false);
    assert.strictEqual(res.skipTest, false);
  });

  await t.test("handles help flags", () => {
    assert.deepStrictEqual(parseValidateArgs(["-h"]), { help: true });
    assert.deepStrictEqual(parseValidateArgs(["--help"]), { help: true });
  });

  await t.test("parses -a and --all flags", () => {
    const res = parseValidateArgs(["--all"]);
    assert.strictEqual(res.all, true);
    assert.strictEqual(res.lintMode, "all");
    assert.strictEqual(res.testMode, "all");
  });

  await t.test("parses -f and --fix flags", () => {
    const res = parseValidateArgs(["-f"]);
    assert.strictEqual(res.fix, true);
  });

  await t.test("parses custom lint and test modes", () => {
    const res = parseValidateArgs(["-l", "eslint", "-t", "workflow-scripts"]);
    assert.strictEqual(res.lintMode, "eslint");
    assert.strictEqual(res.testMode, "workflow-scripts");
  });

  await t.test("parses skip flags", () => {
    const res = parseValidateArgs(["--skip-lint", "--skip-test"]);
    assert.strictEqual(res.skipLint, true);
    assert.strictEqual(res.skipTest, true);
  });

  await t.test("returns error for invalid lint mode", () => {
    const res = parseValidateArgs(["-l", "non-existent"]);
    assert.ok(res.error?.includes("Unknown lint mode"));
  });

  await t.test("returns error for invalid test mode", () => {
    const res = parseValidateArgs(["-t", "non-existent"]);
    assert.ok(res.error?.includes("Unknown test mode"));
  });

  await t.test(
    "returns error when flag immediately follows -l or -t in parseValidateArgs",
    () => {
      const res1 = parseValidateArgs(["-l", "--all"]);
      assert.ok(res1.error?.includes("requires a value"));
      const res2 = parseValidateArgs(["-t", "--skip-lint"]);
      assert.ok(res2.error?.includes("requires a value"));
    },
  );

  await t.test(
    "falls back gracefully when --lint-mode= or --test-mode= has empty value",
    () => {
      const res = parseValidateArgs(["--lint-mode=", "--test-mode="]);
      assert.strictEqual(res.lintMode, "all");
      assert.strictEqual(res.testMode, "unit");
    },
  );

  await t.test(
    "falls back gracefully when empty strings are passed positionally for -l and -t",
    () => {
      const res = parseValidateArgs(["-l", "", "-t", ""]);
      assert.strictEqual(res.lintMode, "all");
      assert.strictEqual(res.testMode, "unit");
    },
  );

  await t.test("returns error for unknown options", () => {
    const res = parseValidateArgs(["--unknown-flag"]);
    assert.ok(res.error?.includes("Unknown option"));
  });

  await t.test("returns error for unexpected positional arguments", () => {
    const res = parseValidateArgs(["eslint"]);
    assert.ok(res.error?.includes("Unexpected argument"));
  });
});

test("code-validation skill - formatSummary", async (t) => {
  await t.test("formats passing summary", () => {
    const steps = {
      format: { success: true },
      lint: { success: true, mode: "all" },
      test: { success: true, mode: "unit" },
    };
    const summary = formatSummary(steps, true);
    assert.ok(summary.includes("Format:   ✅ PASSED"));
    assert.ok(summary.includes("Lint:     ✅ PASSED [mode: all]"));
    assert.ok(summary.includes("Tests:    ✅ PASSED [mode: unit]"));
    assert.ok(summary.includes("✅ ALL CHECKS PASSED"));
  });

  await t.test("formats failing summary with skipped steps", () => {
    const steps = {
      lint: { success: false, mode: "eslint" },
    };
    const summary = formatSummary(steps, false);
    assert.ok(summary.includes("Format:   ⚪ SKIPPED"));
    assert.ok(summary.includes("Lint:     ❌ FAILED [mode: eslint]"));
    assert.ok(summary.includes("Tests:    ⚪ SKIPPED"));
    assert.ok(summary.includes("❌ VALIDATION FAILED"));
  });
});

test("code-validation skill - execution integration", async (t) => {
  await t.test(
    "runValidate executes with skipped steps successfully",
    async () => {
      const res = await runValidate({
        skipLint: true,
        skipTest: true,
        fix: false,
        stdio: "pipe",
      });
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.steps.format, undefined);
      assert.strictEqual(res.steps.lint, undefined);
      assert.strictEqual(res.steps.test, undefined);
    },
  );

  await t.test(
    "runValidate executes format step when fix is true with mock commandRunner",
    async () => {
      const executed = [];
      const mockRunner = async (cmd, args) => {
        executed.push({ cmd, args });
        return { success: true, code: 0, stdout: "ok", stderr: "" };
      };
      const res = await runValidate({
        fix: true,
        skipLint: true,
        skipTest: true,
        commandRunner: mockRunner,
      });
      assert.strictEqual(res.success, true);
      assert.ok(res.steps.format !== undefined);
      assert.strictEqual(res.steps.format.target, "all");
      assert.ok(executed.length >= 2);
    },
  );

  await t.test(
    "runValidate reports success: false when a sub-step fails with mock commandRunner",
    async () => {
      const mockRunner = async () => ({
        success: false,
        code: 2,
        stdout: "",
        stderr: "Lint error",
      });
      const res = await runValidate({
        skipLint: false,
        skipTest: true,
        lintMode: "eslint",
        commandRunner: mockRunner,
      });
      assert.strictEqual(res.success, false);
      assert.strictEqual(res.steps.lint.success, false);
      assert.strictEqual(res.steps.lint.code, 2);
    },
  );

  await t.test(
    "runLint delegates to commandRunner with proper args",
    async () => {
      const executed = [];
      const mockRunner = async (cmd, args) => {
        executed.push({ cmd, args });
        return { success: true, code: 0, stdout: "cspell passed", stderr: "" };
      };
      const res = await runLint({ mode: "cspell", commandRunner: mockRunner });
      assert.strictEqual(res.mode, "cspell");
      assert.strictEqual(res.success, true);
      assert.strictEqual(res.stdout, "cspell passed");
      assert.strictEqual(executed[0].cmd, "cspell");
      assert.deepStrictEqual(executed[0].args, [
        "lint",
        "--no-progress",
        "**/*",
      ]);
    },
  );

  await t.test("runLint mode all executes make lint", async () => {
    const executed = [];
    const mockRunner = async (cmd, args) => {
      executed.push({ cmd, args });
      return { success: true, code: 0, stdout: "lint clean", stderr: "" };
    };
    const goDir = path.join(os.tmpdir(), `go-lint-${Date.now()}`);
    await fs.mkdir(goDir, { recursive: true });
    await fs.writeFile(path.join(goDir, "go.mod"), "module test\n", "utf8");
    try {
      const res = await runLint({
        mode: "all",
        cwd: goDir,
        commandRunner: mockRunner,
      });
      assert.strictEqual(res.mode, "all");
      assert.strictEqual(res.success, true);
      assert.strictEqual(executed[0].cmd, "make");
      assert.deepStrictEqual(executed[0].args, ["lint"]);
    } finally {
      await fs.rm(goDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  await t.test("runTest delegates to make unit without recursion", async () => {
    const executed = [];
    const mockRunner = async (cmd, args) => {
      executed.push({ cmd, args });
      return { success: true, code: 0, stdout: "tests passed", stderr: "" };
    };
    const res = await runTest({ mode: "unit", commandRunner: mockRunner });
    const runs = executed.filter((e) => e.args[0] !== "-n");
    assert.strictEqual(res.mode, "unit");
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.stdout, "tests passed");
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].cmd, "make");
    assert.deepStrictEqual(runs[0].args, ["unit"]);
  });

  await t.test("runTest mode acc delegates to make acc", async () => {
    const executed = [];
    const mockRunner = async (cmd, args) => {
      executed.push({ cmd, args });
      return { success: true, code: 0, stdout: "acc tests passed", stderr: "" };
    };
    const res = await runTest({ mode: "acc", commandRunner: mockRunner });
    const runs = executed.filter((e) => e.args[0] !== "-n");
    assert.strictEqual(res.mode, "acc");
    assert.strictEqual(res.success, true);
    assert.strictEqual(runs[0].cmd, "make");
    assert.deepStrictEqual(runs[0].args, ["acc"]);
  });

  await t.test(
    "runFormat normalizes gofmt target to go with mock commandRunner",
    async () => {
      const goDir = path.join(os.tmpdir(), `go-fmt-${Date.now()}`);
      await fs.mkdir(goDir, { recursive: true });
      await fs.writeFile(path.join(goDir, "go.mod"), "module test\n");
      try {
        const executed = [];
        const mockRunner = async (cmd, args) => {
          executed.push({ cmd, args });
          return { success: true, code: 0, stdout: "", stderr: "" };
        };
        const res = await runFormat({
          target: "gofmt",
          check: true,
          cwd: goDir,
          commandRunner: mockRunner,
        });
        assert.strictEqual(res.target, "gofmt");
        assert.strictEqual(res.results.length, 1);
        assert.strictEqual(res.results[0].target, "go");
        assert.strictEqual(executed[0].cmd, "gofmt");
        assert.deepStrictEqual(executed[0].args, ["-l", "."]);
      } finally {
        await fs.rm(goDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  await t.test(
    "runFormat executes prettier directly without npx wrapper",
    async () => {
      const executed = [];
      const mockRunner = async (cmd, args) => {
        executed.push({ cmd, args });
        return { success: true, code: 0, stdout: "clean", stderr: "" };
      };
      const res = await runFormat({
        target: "prettier",
        check: true,
        commandRunner: mockRunner,
      });
      assert.strictEqual(res.target, "prettier");
      assert.strictEqual(res.success, true);
      assert.strictEqual(executed.length, 1);
      assert.strictEqual(executed[0].cmd, "prettier");
      assert.deepStrictEqual(executed[0].args, ["--check", "."]);
    },
  );

  await t.test("runFormat executes shfmt with commandRunner", async () => {
    const executed = [];
    const mockRunner = async (cmd, args) => {
      executed.push({ cmd, args });
      return { success: true, code: 0, stdout: "clean", stderr: "" };
    };
    const res = await runFormat({
      target: "shfmt",
      check: true,
      commandRunner: mockRunner,
    });
    assert.strictEqual(res.target, "shfmt");
    assert.strictEqual(res.success, true);
    assert.strictEqual(executed.length, 1);
  });

  await t.test(
    "runLint resolves script from getRepoRoot while passing custom cwd to commandRunner",
    async () => {
      const executed = [];
      const mockRunner = async (cmd, args, opts) => {
        executed.push({ cmd, args, opts });
        return { success: true, code: 0, stdout: "ok", stderr: "" };
      };
      const customCwd = path.join(os.tmpdir(), `custom-cwd-${Date.now()}`);
      await fs.mkdir(customCwd, { recursive: true });
      await fs.writeFile(
        path.join(customCwd, "go.mod"),
        "module test\n",
        "utf8",
      );
      try {
        const res = await runLint({
          mode: "all",
          cwd: customCwd,
          commandRunner: mockRunner,
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(executed.length, 1);
        assert.strictEqual(executed[0].cmd, "make");
        assert.deepStrictEqual(executed[0].args, ["lint"]);
        assert.strictEqual(executed[0].opts.cwd, customCwd);
      } finally {
        await fs
          .rm(customCwd, { recursive: true, force: true })
          .catch(() => {});
      }
    },
  );

  await t.test(
    "runFormat skips go and golangci-lint when go.mod is absent in target repository",
    async () => {
      const executed = [];
      const mockRunner = async (cmd, args) => {
        executed.push({ cmd, args });
        return { success: true, code: 0, stdout: "clean", stderr: "" };
      };
      const nonGoDir = path.join(os.tmpdir(), `non-go-${Date.now()}`);
      await fs.mkdir(nonGoDir, { recursive: true });
      try {
        const res = await runFormat({
          target: "all",
          cwd: nonGoDir,
          commandRunner: mockRunner,
        });
        assert.strictEqual(res.success, true);
        assert.ok(!executed.some((e) => e.cmd === "gofmt"));
        assert.ok(!executed.some((e) => e.cmd === "golangci-lint"));
        assert.ok(executed.some((e) => e.cmd === "prettier"));
        assert.ok(executed.some((e) => e.cmd === "shfmt"));
      } finally {
        await fs.rm(nonGoDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  await t.test(
    "runFormat skips explicit go and golangci-lint targets when go.mod is absent",
    async () => {
      const nonGoDir = path.join(os.tmpdir(), `non-go-explicit-${Date.now()}`);
      await fs.mkdir(nonGoDir, { recursive: true });
      try {
        const resGo = await runFormat({ target: "gofmt", cwd: nonGoDir });
        assert.strictEqual(resGo.success, true);
        assert.ok(resGo.results[0].stdout.includes("no go.mod found"));

        const resLint = await runFormat({
          target: "golangci-lint",
          cwd: nonGoDir,
        });
        assert.strictEqual(resLint.success, true);
        assert.ok(resLint.results[0].stdout.includes("no go.mod found"));
      } finally {
        await fs.rm(nonGoDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  await t.test(
    "runLint skips when golangci-lint mode requested without go.mod",
    async () => {
      const nonGoDir = path.join(os.tmpdir(), `non-go-lint-${Date.now()}`);
      await fs.mkdir(nonGoDir, { recursive: true });
      try {
        const res = await runLint({
          mode: "golangci-lint",
          cwd: nonGoDir,
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.code, 0);
        assert.ok(res.stdout.includes("no go.mod found"));
      } finally {
        await fs.rm(nonGoDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  await t.test(
    "runLint mode all skips Go prerequisites via make -o when go.mod is absent",
    async () => {
      const fake = createFakeMake({
        lint: { prereqs: ["lint-go", "lint-scripts"] },
        "lint-go": {
          recipe: { success: false, stderr: GOLANGCI_NO_MODULE_ERROR },
        },
        "lint-scripts": {
          recipe: { success: true, stdout: "lint-scripts passed" },
        },
      });
      await withNonGoDir("non-go-lint-all", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.code, 0);
        assert.ok(
          res.stdout.includes(
            "Skipping Go lint prerequisites (no go.mod found): lint-go",
          ),
        );
        const runs = fake.calls.filter((c) => c.args[0] !== "-pn");
        assert.deepStrictEqual(
          runs.map((c) => c.args),
          [["-o", "lint-go", "lint"]],
        );
        assert.deepStrictEqual(fake.ran, ["lint-scripts", "lint"]);
      });
    },
  );

  await t.test(
    "runLint mode all with fix returns non-zero code when make fmt fails",
    async () => {
      const mockRunner = async (cmd, args) => {
        if (args[0] === "fmt") {
          return {
            success: false,
            code: 1,
            stdout: "",
            stderr: "make fmt failed",
          };
        }
        return {
          success: true,
          code: 0,
          stdout: "make lint passed",
          stderr: "",
        };
      };
      const goDir = path.join(os.tmpdir(), `go-fmt-fail-${Date.now()}`);
      await fs.mkdir(goDir, { recursive: true });
      await fs.writeFile(path.join(goDir, "go.mod"), "module test\n", "utf8");
      try {
        const res = await runLint({
          mode: "all",
          fix: true,
          cwd: goDir,
          commandRunner: mockRunner,
        });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.code, 1);
      } finally {
        await fs.rm(goDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  await t.test(
    "runLint mode all with fix skips fmt-go on non-Go repository and runs non-Go fmt targets",
    async () => {
      const fake = createFakeMake({
        fmt: { prereqs: ["fmt-go", "fmt-prettier"] },
        "fmt-go": { recipe: { success: false, stderr: "gofmt failed" } },
        "fmt-prettier": {
          recipe: { success: true, stdout: "fmt-prettier passed" },
        },
        lint: { prereqs: ["lint-go", "lint-scripts"] },
        "lint-go": {
          recipe: { success: false, stderr: GOLANGCI_NO_MODULE_ERROR },
        },
        "lint-scripts": { recipe: { success: true } },
      });
      await withNonGoDir("non-go-fmt-fix", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          fix: true,
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.code, 0);
        const runs = fake.calls.filter((c) => c.args[0] !== "-pn");
        assert.deepStrictEqual(
          runs.map((c) => c.args),
          [
            ["-o", "fmt-go", "fmt"],
            ["-o", "lint-go", "lint"],
          ],
        );
        assert.ok(fake.ran.includes("fmt-prettier"));
        assert.ok(!fake.ran.includes("fmt-go"));
        assert.ok(!fake.ran.includes("lint-go"));
      });
    },
  );

  await t.test(
    "runLint mode all does not mask unrelated lint errors when go.mod is absent",
    async () => {
      const fake = createFakeMake({
        lint: {
          prereqs: ["lint-go", "lint-scripts", "lint-format", "lint-commit"],
        },
        "lint-go": {
          recipe: { success: false, stderr: GOLANGCI_NO_MODULE_ERROR },
        },
        "lint-scripts": { recipe: { success: true } },
        "lint-format": {
          recipe: {
            success: false,
            stderr: "[error] Prettier syntax error in src/index.js",
          },
        },
        "lint-commit": { recipe: { success: true } },
      });
      await withNonGoDir("non-go-lint-multi", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.code, 2);
        assert.ok(res.stderr.includes("Prettier syntax error"));
      });
    },
  );

  await t.test(
    "runLint mode all does not mask lint-commit failures when go.mod is absent",
    async () => {
      const fake = createFakeMake({
        lint: { prereqs: ["lint-go", "lint-commit"] },
        "lint-go": {
          recipe: { success: false, stderr: GOLANGCI_NO_MODULE_ERROR },
        },
        "lint-commit": {
          recipe: {
            success: false,
            stderr:
              "Commit linting failed: Conventional commit format required",
          },
        },
      });
      await withNonGoDir("non-go-commit", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.code, 2);
        assert.ok(res.stderr.includes("Commit linting failed"));
      });
    },
  );

  await t.test(
    "runLint mode all executes the aggregate lint recipe after skipping Go prerequisites",
    async () => {
      const fake = createFakeMake({
        lint: {
          prereqs: ["lint-go"],
          recipe: { success: false, stderr: "aggregate lint recipe failed" },
        },
        "lint-go": { recipe: { success: true } },
      });
      await withNonGoDir("non-go-aggregate-recipe", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.code, 2);
        assert.ok(res.stderr.includes("aggregate lint recipe failed"));
        assert.deepStrictEqual(fake.ran, ["lint"]);
      });
    },
  );

  await t.test(
    "runLint mode all executes a direct lint recipe that has no prerequisites",
    async () => {
      const fake = createFakeMake({
        lint: {
          recipe: { success: false, stderr: "direct lint recipe failed" },
        },
      });
      await withNonGoDir("non-go-direct-recipe", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.code, 2);
        assert.ok(res.stderr.includes("direct lint recipe failed"));
        const runs = fake.calls.filter((c) => c.args[0] !== "-pn");
        assert.deepStrictEqual(
          runs.map((c) => c.args),
          [["lint"]],
        );
      });
    },
  );

  await t.test(
    "runLint mode all fails when no lint target exists and go.mod is absent",
    async () => {
      const fake = createFakeMake({});
      await withNonGoDir("non-go-empty-lint", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.code, 2);
        assert.ok(res.stderr.includes("No rule to make target 'lint'"));
      });
    },
  );

  await t.test(
    "discoverLintPrerequisites extracts target prerequisites from make database",
    async () => {
      const mockRunner = async (cmd, args) => {
        if (args[0] === "-pn" && args[1] === "lint") {
          return {
            success: true,
            code: 0,
            stdout: "lint: lint-go lint-terraform lint-scripts\n",
            stderr: "",
          };
        }
        return { success: false, code: 1, stdout: "", stderr: "" };
      };
      const prereqs = await discoverLintPrerequisites(mockRunner, "/dummy");
      assert.deepStrictEqual(prereqs, [
        "lint-go",
        "lint-terraform",
        "lint-scripts",
      ]);
    },
  );

  await t.test(
    "discoverFmtPrerequisites extracts fmt prerequisites from make database",
    async () => {
      const mockRunner = async (cmd, args) => {
        if (args[0] === "-pn" && args[1] === "fmt") {
          return {
            success: true,
            code: 0,
            stdout: "fmt: fmt-go fmt-prettier fmt-shfmt\n",
            stderr: "",
          };
        }
        return { success: false, code: 1, stdout: "", stderr: "" };
      };
      const prereqs = await discoverFmtPrerequisites(mockRunner, "/dummy");
      assert.deepStrictEqual(prereqs, ["fmt-go", "fmt-prettier", "fmt-shfmt"]);
    },
  );

  await t.test(
    "discoverLintPrerequisites returns no prerequisites instead of default target names",
    async () => {
      await withNonGoDir("makefile-none", async (tmpDir) => {
        const mockRunner = async () => ({
          success: false,
          code: 2,
          stdout: "",
          stderr: "make failed",
        });
        const prereqs = await discoverLintPrerequisites(mockRunner, tmpDir);
        assert.deepStrictEqual(prereqs, []);
      });
    },
  );

  await t.test(
    "discoverLintPrerequisites does not treat recipe lines as prerequisites",
    async () => {
      await withNonGoDir("makefile-recipe", async (tmpDir) => {
        await fs.writeFile(
          path.join(tmpDir, "GNUmakefile"),
          "lint:\n\tgo vet ./...\n",
          "utf8",
        );
        const mockRunner = async () => ({
          success: true,
          code: 0,
          stdout: "lint:\n#  Phony target.\n",
          stderr: "",
        });
        const prereqs = await discoverLintPrerequisites(mockRunner, tmpDir);
        assert.deepStrictEqual(prereqs, []);
      });
    },
  );

  await t.test(
    "runLint mode all executes custom non-Go targets like lint-terraform",
    async () => {
      const fake = createFakeMake({
        lint: { prereqs: ["lint-go", "lint-terraform"] },
        "lint-go": {
          recipe: { success: false, stderr: GOLANGCI_NO_MODULE_ERROR },
        },
        "lint-terraform": {
          recipe: { success: true, stdout: "terraform lint passed" },
        },
      });
      await withNonGoDir("non-go-custom-lint", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, true);
        assert.strictEqual(res.code, 0);
        assert.ok(fake.ran.includes("lint-terraform"));
        assert.ok(!fake.ran.includes("lint-go"));
      });
    },
  );

  await t.test(
    "discoverLintPrerequisites handles backslash continuation lines in Makefile",
    async () => {
      const tmpDir = path.join(os.tmpdir(), `makefile-cont-${Date.now()}`);
      await fs.mkdir(tmpDir, { recursive: true });
      await fs.writeFile(
        path.join(tmpDir, "GNUmakefile"),
        "lint: lint-go \\\n\tlint-terraform \\\n\tlint-scripts\n\nlint-go:\n\t@true\n",
        "utf8",
      );
      try {
        const mockRunner = async () => ({
          success: false,
          code: 1,
          stdout: "",
          stderr: "make failed",
        });
        const prereqs = await discoverLintPrerequisites(mockRunner, tmpDir);
        assert.deepStrictEqual(prereqs, [
          "lint-go",
          "lint-terraform",
          "lint-scripts",
        ]);
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  await t.test(
    "runLint mode all propagates broken dependency of a non-Go prerequisite",
    async () => {
      const fake = createFakeMake({
        lint: { prereqs: ["lint-go", "lint-terraform"] },
        "lint-go": { recipe: { success: true } },
        "lint-terraform": { prereqs: ["dep.tf"] },
      });
      await withNonGoDir("non-go-broken-target", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, false);
        assert.strictEqual(res.code, 2);
        assert.ok(
          res.stderr.includes(
            "No rule to make target 'dep.tf', needed by 'lint-terraform'",
          ),
        );
      });
    },
  );

  const makeAvailable = (
    await runCommand("make", ["--version"], { stdio: "pipe" })
  ).success;

  await t.test(
    "runLint mode all with real make runs aggregate recipe after skipping Go prerequisite",
    { skip: !makeAvailable && "make not available" },
    async () => {
      await withNonGoDir("real-make-aggregate", async (dir) => {
        await fs.writeFile(
          path.join(dir, "GNUmakefile"),
          "lint: lint-go\n\t@echo aggregate-recipe-ran; false\n\nlint-go:\n\t@echo lint-go-ran\n\n.PHONY: lint lint-go\n",
          "utf8",
        );
        const res = await runLint({ mode: "all", cwd: dir, stdio: "pipe" });
        assert.strictEqual(res.success, false);
        assert.ok(res.stdout.includes("aggregate-recipe-ran"));
        assert.ok(!res.stdout.includes("lint-go-ran"));
      });
    },
  );

  await t.test(
    "runLint mode all with real make runs direct lint recipe without prerequisites",
    { skip: !makeAvailable && "make not available" },
    async () => {
      await withNonGoDir("real-make-direct", async (dir) => {
        await fs.writeFile(
          path.join(dir, "GNUmakefile"),
          "lint:\n\t@echo direct-recipe-ran; false\n",
          "utf8",
        );
        const res = await runLint({ mode: "all", cwd: dir, stdio: "pipe" });
        assert.strictEqual(res.success, false);
        assert.ok(res.stdout.includes("direct-recipe-ran"));
      });
    },
  );

  await t.test(
    "runLint mode all with real make skips Go prerequisite and its dependencies",
    { skip: !makeAvailable && "make not available" },
    async () => {
      await withNonGoDir("real-make-skip-go", async (dir) => {
        await fs.writeFile(
          path.join(dir, "GNUmakefile"),
          [
            "lint: lint-go lint-scripts",
            "\t@echo aggregate-recipe-ran",
            "",
            "lint-go: lint-go-deps",
            "\t@false",
            "",
            "lint-go-deps:",
            "\t@false",
            "",
            "lint-scripts:",
            "\t@echo lint-scripts-ran",
            "",
            ".PHONY: lint lint-go lint-go-deps lint-scripts",
            "",
          ].join("\n"),
          "utf8",
        );
        const res = await runLint({ mode: "all", cwd: dir, stdio: "pipe" });
        assert.strictEqual(res.success, true, res.stderr);
        assert.ok(res.stdout.includes("lint-scripts-ran"));
        assert.ok(res.stdout.includes("aggregate-recipe-ran"));
      });
    },
  );

  await t.test(
    "runLint mode all with real make skips Go tool targets declared across split rules",
    { skip: !makeAvailable && "make not available" },
    async () => {
      await withNonGoDir("real-make-go-tools", async (dir) => {
        await fs.writeFile(
          path.join(dir, "GNUmakefile"),
          [
            "lint: GOFLAGS = -mod=mod",
            "lint: golangci-lint",
            "lint: lint-scripts",
            "\t@echo aggregate-recipe-ran",
            "",
            "fmt: gofmt fmt-prettier",
            "",
            "golangci-lint:",
            "\t@false",
            "",
            "gofmt:",
            "\t@false",
            "",
            "fmt-prettier:",
            "\t@echo fmt-prettier-ran",
            "",
            "lint-scripts:",
            "\t@echo lint-scripts-ran",
            "",
            ".PHONY: lint fmt golangci-lint gofmt fmt-prettier lint-scripts",
            "",
          ].join("\n"),
          "utf8",
        );
        const res = await runLint({
          mode: "all",
          fix: true,
          cwd: dir,
          stdio: "pipe",
        });
        assert.strictEqual(res.success, true, res.stderr);
        assert.ok(res.stdout.includes("fmt-prettier-ran"));
        assert.ok(res.stdout.includes("lint-scripts-ran"));
        assert.ok(res.stdout.includes("aggregate-recipe-ran"));
        assert.ok(
          res.stdout.includes(
            "Skipping Go fmt prerequisites (no go.mod found): gofmt",
          ),
        );
        assert.ok(
          res.stdout.includes(
            "Skipping Go lint prerequisites (no go.mod found): golangci-lint",
          ),
        );
      });
    },
  );

  await t.test(
    "isGoTarget matches Go targets and tools by name segment",
    () => {
      for (const name of [
        "lint-go",
        "fmt-go",
        "go",
        "gofmt",
        "golangci-lint",
        "lint-golangci",
        "fmt-goimports",
        "go_vet",
        "lint-golang",
        "staticcheck",
        "/home/user/go/bin/golangci-lint",
      ]) {
        assert.strictEqual(isGoTarget(name), true, name);
      }
      for (const name of [
        "lint-scripts",
        "lint-format",
        "lint-cargo",
        "mongo-check",
        "fmt-prettier",
        "google-lint",
      ]) {
        assert.strictEqual(isGoTarget(name), false, name);
      }
    },
  );

  await t.test(
    "buildNonGoMakeArgs assumes Go tool prerequisites old",
    async () => {
      const fake = createFakeMake({
        lint: { prereqs: ["golangci-lint", "lint-scripts", "lint-go"] },
        fmt: { prereqs: ["gofmt", "fmt-prettier"] },
      });
      const lint = await buildNonGoMakeArgs(fake.runner, "/dummy", "lint");
      assert.deepStrictEqual(lint.args, [
        "-o",
        "golangci-lint",
        "-o",
        "lint-go",
        "lint",
      ]);
      assert.deepStrictEqual(lint.skipped, ["golangci-lint", "lint-go"]);
      const fmt = await buildNonGoMakeArgs(fake.runner, "/dummy", "fmt");
      assert.deepStrictEqual(fmt.args, ["-o", "gofmt", "fmt"]);
    },
  );

  await t.test(
    "buildNonGoMakeArgs terminates on circular prerequisites",
    async () => {
      const mockRunner = async () => ({
        success: true,
        code: 0,
        stdout: "lint: lint-a\nlint-a: lint-b lint\nlint-b: lint-a lint-go\n",
        stderr: "",
      });
      const res = await buildNonGoMakeArgs(mockRunner, "/dummy", "lint");
      assert.deepStrictEqual(res.args, ["-o", "lint-go", "lint"]);
    },
  );

  await t.test(
    "runLint mode all skips Go targets nested under intermediate aggregates",
    async () => {
      const fake = createFakeMake({
        lint: {
          prereqs: ["lint-all"],
          recipe: { success: true, stdout: "aggregate-recipe-ran" },
        },
        "lint-all": { prereqs: ["lint-static", "lint-scripts"] },
        "lint-static": { prereqs: ["lint-go"] },
        "lint-go": {
          recipe: { success: false, stderr: GOLANGCI_NO_MODULE_ERROR },
        },
        "lint-scripts": {
          recipe: { success: true, stdout: "lint-scripts-ran" },
        },
      });
      await withNonGoDir("non-go-nested", async (nonGoDir) => {
        const res = await runLint({
          mode: "all",
          cwd: nonGoDir,
          stdio: "pipe",
          commandRunner: fake.runner,
        });
        assert.strictEqual(res.success, true, res.stderr);
        assert.ok(!fake.ran.includes("lint-go"));
        assert.ok(fake.ran.includes("lint-scripts"));
        assert.ok(fake.ran.includes("lint"));
        const runs = fake.calls.filter((c) => c.args[0] !== "-pn");
        assert.deepStrictEqual(
          runs.map((c) => c.args),
          [["-o", "lint-go", "lint"]],
        );
      });
    },
  );

  await t.test(
    "parseRulePrerequisites merges split rules and ignores variables and recipes",
    () => {
      const content = [
        "lint: GOFLAGS = -mod=mod",
        "lint: lint-go \\",
        "\tlint-a",
        "lint:: lint-b | lint-order",
        "lint: lint-a # duplicate",
        "\tgo vet ./...",
        "lint-go:",
        "lint := not-a-rule",
        "linter: lint-c",
        "fmt:",
        "\tgofmt -w .",
      ].join("\n");
      assert.deepStrictEqual(parseRulePrerequisites(content, "lint"), [
        "lint-go",
        "lint-a",
        "lint-b",
        "lint-order",
      ]);
      assert.deepStrictEqual(parseRulePrerequisites(content, "fmt"), []);
      assert.deepStrictEqual(
        parseRulePrerequisites("lint.x: a\nlintqx: b\n", "lint.x"),
        ["a"],
      );
    },
  );
});

test("code-validation skill - review.js and orchestrator CLI parsing", async (t) => {
  await t.test("parseReviewArgs defaults and help flag", () => {
    const opts = parseReviewArgs([]);
    assert.strictEqual(opts.useCase, "6");
    assert.strictEqual(opts.approvePlan, true);
    assert.strictEqual(opts.noCommit, true);
    assert.strictEqual(opts.autoCommit, false);
    assert.strictEqual(opts.help, false);

    const helpOpts = parseReviewArgs(["--help"]);
    assert.strictEqual(helpOpts.help, true);
  });

  await t.test("parseReviewArgs rejects positional arguments", () => {
    assert.strictEqual(
      parseReviewArgs(["5"]).error,
      "Unexpected argument: '5'",
    );
    assert.strictEqual(
      parseReviewArgs(["--review-loop", "extra"]).error,
      "Unexpected argument: 'extra'",
    );
    assert.strictEqual(parseReviewArgs(["-u", "5"]).error, undefined);
  });

  await t.test("parseReviewArgs parses flags and options", () => {
    const opts = parseReviewArgs([
      "--review-loop",
      "--auto-commit",
      "-t",
      "Special Task",
    ]);
    assert.strictEqual(opts.useCase, "6");
    assert.strictEqual(opts.autoCommit, true);
    assert.strictEqual(opts.noCommit, false);
    assert.strictEqual(opts.objective, "Special Task");

    const prOpts = parseReviewArgs(["--pr-comments", "--no-commit"]);
    assert.strictEqual(prOpts.useCase, "5");
    assert.strictEqual(prOpts.noCommit, true);

    const invalidRangeOpts = parseReviewArgs(["-u", "9"]);
    assert.ok(
      invalidRangeOpts.error?.includes("requires a numeric value (1-6)"),
    );

    const invalidAlphaOpts = parseReviewArgs(["--use-case=abc"]);
    assert.ok(
      invalidAlphaOpts.error?.includes("requires a numeric value (1-6)"),
    );

    const unknownOpt = parseReviewArgs(["--auto-committ"]);
    assert.ok(
      unknownOpt.error &&
        unknownOpt.error.includes("Unknown option: --auto-committ"),
    );

    const conflictOpts1 = parseReviewArgs(["--no-commit", "--auto-commit"]);
    assert.ok(
      conflictOpts1.error?.includes(
        "Cannot specify both --no-commit and --auto-commit simultaneously",
      ),
    );

    const conflictOpts2 = parseReviewArgs(["--auto-commit", "--no-commit"]);
    assert.ok(
      conflictOpts2.error?.includes(
        "Cannot specify both --no-commit and --auto-commit simultaneously",
      ),
    );
  });

  await t.test(
    "runReview invokes orchestrator with correct flags",
    async () => {
      const executed = [];
      const mockRunner = async (cmd, args) => {
        executed.push({ cmd, args });
        return { success: true, code: 0, stdout: "ok", stderr: "" };
      };

      const res = await runReview(
        { useCase: "6", approvePlan: true, noCommit: true },
        { runCmd: mockRunner },
      );
      assert.strictEqual(res.success, true);
      assert.strictEqual(executed.length, 1);
      assert.ok(executed[0].args.includes("--non-interactive"));
      assert.ok(executed[0].args.includes("--use-case"));
      assert.ok(executed[0].args.includes("6"));
      assert.ok(executed[0].args.includes("--yes"));
      assert.ok(executed[0].args.includes("--no-commit"));
    },
  );

  await t.test("parseOrchestratorArgs parses options correctly", () => {
    const defaultOpts = parseOrchestratorArgs([]);
    assert.strictEqual(
      defaultOpts.useCase,
      "",
      "useCase should be empty string by default for interactive selection",
    );
    assert.strictEqual(defaultOpts.approvePlan, false);
    assert.strictEqual(defaultOpts.help, false);

    const helpLong = parseOrchestratorArgs(["--help"]);
    assert.strictEqual(helpLong.help, true);
    assert.strictEqual(helpLong.error, undefined);

    const helpShort = parseOrchestratorArgs(["-h"]);
    assert.strictEqual(helpShort.help, true);
    assert.strictEqual(helpShort.error, undefined);

    const taskOnlyOpts = parseOrchestratorArgs([
      "--use-case",
      "1",
      "--task",
      "do work",
    ]);
    assert.strictEqual(taskOnlyOpts.useCase, "1");
    assert.strictEqual(taskOnlyOpts.objective, "do work");
    assert.strictEqual(
      taskOnlyOpts.noCommit,
      false,
      "noCommit must be false when --no-commit is not supplied",
    );
    assert.strictEqual(taskOnlyOpts.nonInteractive, false);

    const reviewOpts = parseOrchestratorArgs([
      "--review-loop",
      "--yes",
      "--no-commit",
    ]);
    assert.strictEqual(reviewOpts.useCase, "6");
    assert.strictEqual(reviewOpts.approvePlan, true);
    assert.strictEqual(reviewOpts.noCommit, true);

    const camelOpts = parseOrchestratorArgs([
      "--review-loop",
      "--yes",
      "--noCommit",
    ]);
    assert.strictEqual(camelOpts.useCase, "6");
    assert.strictEqual(camelOpts.approvePlan, true);
    assert.strictEqual(camelOpts.noCommit, true);

    const nonInteractiveOpts = parseOrchestratorArgs(["--non-interactive"]);
    assert.strictEqual(
      nonInteractiveOpts.nonInteractive,
      true,
      "nonInteractive should be true",
    );
    assert.strictEqual(
      nonInteractiveOpts.approvePlan,
      true,
      "approvePlan should be true",
    );
    assert.strictEqual(
      nonInteractiveOpts.noCommit,
      true,
      "noCommit should be true",
    );

    const nonInteractiveCamel = parseOrchestratorArgs(["--noninteractive"]);
    assert.strictEqual(
      nonInteractiveCamel.nonInteractive,
      true,
      "nonInteractive should be true",
    );

    const prCommentsOpts = parseOrchestratorArgs([
      "--pr-comments",
      "--non-interactive",
    ]);
    assert.strictEqual(prCommentsOpts.useCase, "5");
    assert.strictEqual(
      prCommentsOpts.nonInteractive,
      true,
      "nonInteractive should be true",
    );
    assert.strictEqual(
      prCommentsOpts.approvePlan,
      true,
      "approvePlan should be true",
    );
    assert.strictEqual(
      prCommentsOpts.noCommit,
      true,
      "noCommit should be true",
    );

    const unknownOpt = parseOrchestratorArgs(["--unknown-flag-123"]);
    assert.ok(unknownOpt.error && unknownOpt.error.includes("unknown option"));

    const taskShortOpt = parseOrchestratorArgs(["-t", "Fix issue", "-u", "1"]);
    assert.strictEqual(taskShortOpt.objective, "Fix issue");
    assert.strictEqual(taskShortOpt.useCase, "1");

    const taskEqualOpt = parseOrchestratorArgs(["-t=Fix equal issue"]);
    assert.strictEqual(taskEqualOpt.objective, "=Fix equal issue");

    const reviewEqualOpt = parseReviewArgs(["-t=Fix review issue"]);
    assert.strictEqual(reviewEqualOpt.objective, "Fix review issue");

    const swallowGuardOpts = parseOrchestratorArgs([
      "-u",
      "1",
      "--noninteractive",
      "-t",
      "some objective",
      "--noCommit",
    ]);
    assert.strictEqual(swallowGuardOpts.useCase, "1");
    assert.strictEqual(swallowGuardOpts.objective, "some objective");
    assert.strictEqual(swallowGuardOpts.nonInteractive, true);
    assert.strictEqual(swallowGuardOpts.noCommit, true);
  });
});

/**
 * Command runner that emulates `make -n <target>` against a fixed set of defined targets,
 * records every invocation, and treats all other commands as successful.
 */
function makeTargetRunner(defined) {
  const calls = [];
  const runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === "make" && args[0] === "-n") {
      return defined.includes(args[1])
        ? { success: true, code: 0, stdout: "", stderr: "" }
        : {
          success: false,
          code: 2,
          stdout: "",
          stderr: `make: *** No rule to make target '${args[1]}'.  Stop.`,
        };
    }
    return { success: true, code: 0, stdout: "", stderr: "" };
  };
  return {
    runner,
    calls,
    runs: () => calls.filter((c) => !(c.cmd === "make" && c.args[0] === "-n")),
  };
}

async function withTempRepo(files, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cv-repo-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), content);
    }
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("code-validation skill - downstream layout support", async (t) => {
  await t.test(
    "makeTargetExists distinguishes defined and missing targets",
    async () => {
      const { runner } = makeTargetRunner(["testacc"]);
      assert.strictEqual(
        await makeTargetExists("testacc", { cwd: "/x", commandRunner: runner }),
        true,
      );
      assert.strictEqual(
        await makeTargetExists("acc", { cwd: "/x", commandRunner: runner }),
        false,
      );
    },
  );

  await t.test("makeTargetExists works against a real makefile", async () => {
    await withTempRepo(
      { GNUmakefile: "testacc:\n\t@echo acc\n" },
      async (dir) => {
        assert.strictEqual(
          await makeTargetExists("testacc", { cwd: dir }),
          true,
        );
        assert.strictEqual(
          await makeTargetExists("lint-scripts", { cwd: dir }),
          false,
        );
      },
    );
  });

  await t.test(
    "unit falls back to make test when the unit target is missing",
    async () => {
      const { runner, runs } = makeTargetRunner(["test"]);
      const res = await runTest({
        mode: "unit",
        cwd: "/x",
        commandRunner: runner,
      });
      assert.strictEqual(res.success, true);
      assert.deepStrictEqual(
        runs().map((c) => c.args),
        [["test"]],
      );
    },
  );

  await t.test(
    "acc falls back to make testacc when the acc target is missing",
    async () => {
      const { runner, runs } = makeTargetRunner(["testacc"]);
      await runTest({ mode: "acc", cwd: "/x", commandRunner: runner });
      assert.deepStrictEqual(
        runs().map((c) => c.args),
        [["testacc"]],
      );
    },
  );

  await t.test("compile falls back to make build", async () => {
    const { runner, runs } = makeTargetRunner(["build"]);
    await runTest({ mode: "compile", cwd: "/x", commandRunner: runner });
    assert.deepStrictEqual(
      runs().map((c) => c.args),
      [["build"]],
    );
  });

  await t.test(
    "workflow-scripts finds tests directly in .github/workflows/scripts and in tests/",
    async () => {
      await withTempRepo(
        {
          ".github/workflows/scripts/check.test.js": "",
          ".github/workflows/scripts/tests/nested.test.js": "",
          ".github/workflows/scripts/check.js": "",
        },
        async (dir) => {
          const files = await findSuiteTestFiles("workflow-scripts", dir);
          assert.deepStrictEqual(
            files.map((p) => path.relative(dir, p)).sort(),
            [
              ".github/workflows/scripts/check.test.js",
              ".github/workflows/scripts/tests/nested.test.js",
            ],
          );
          const { runner, runs } = makeTargetRunner([]);
          const res = await runTest({
            mode: "workflow-scripts",
            cwd: dir,
            commandRunner: runner,
          });
          assert.strictEqual(res.success, true);
          assert.strictEqual(runs()[0].cmd, process.execPath);
          assert.strictEqual(runs()[0].args.length, 3);
          assert.strictEqual(runs()[0].opts.cwd, dir);
        },
      );
    },
  );

  await t.test("release-scripts runs scripts/tests/*.test.js", async () => {
    await withTempRepo(
      { "scripts/tests/release.test.js": "", "scripts/release.js": "" },
      async (dir) => {
        assert.ok(TEST_MODES.includes("release-scripts"));
        const { runner, runs } = makeTargetRunner([]);
        const res = await runTest({
          mode: "release-scripts",
          cwd: dir,
          commandRunner: runner,
        });
        assert.strictEqual(res.success, true);
        assert.deepStrictEqual(runs()[0].args, [
          "--test",
          path.join(dir, "scripts/tests/release.test.js"),
        ]);
      },
    );
  });

  await t.test(
    "findTestFiles and findSuiteTestFiles return a deterministic sorted order",
    async () => {
      await withTempRepo(
        {
          ".gemini/skills/zeta/tests/z.test.js": "",
          ".gemini/skills/alpha/tests/b.test.js": "",
          ".gemini/skills/alpha/tests/a.test.js": "",
          ".gemini/orchestrator/lib/m.test.js": "",
        },
        async (dir) => {
          const found = await findTestFiles(path.join(dir, ".gemini/skills"));
          assert.deepStrictEqual(found, [...found].sort());
          assert.strictEqual(found.length, 3);
          const suite = await findSuiteTestFiles("agent-scripts", dir);
          assert.deepStrictEqual(
            suite.map((p) => path.relative(dir, p)),
            [
              ".gemini/orchestrator/lib/m.test.js",
              ".gemini/skills/alpha/tests/a.test.js",
              ".gemini/skills/alpha/tests/b.test.js",
              ".gemini/skills/zeta/tests/z.test.js",
            ],
          );
        },
      );
    },
  );

  await t.test(
    "withIsolatedGitConfig passes no override unless GIT_CONFIG_GLOBAL is /dev/null",
    async () => {
      const env = await withIsolatedGitConfig(async (e) => e, {
        env: { GIT_CONFIG_GLOBAL: "/home/me/.gitconfig" },
      });
      assert.deepStrictEqual(env, {});
    },
  );

  await t.test(
    "withIsolatedGitConfig provides a writable temp .gitconfig and removes it afterwards",
    async () => {
      let seen;
      const out = await withIsolatedGitConfig(
        async (e) => {
          seen = e.GIT_CONFIG_GLOBAL;
          assert.match(path.basename(path.dirname(seen)), /^gemini-gitconfig-/);
          await fs.appendFile(seen, "[user]\n\tname = test\n");
          return "done";
        },
        { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
      );
      assert.strictEqual(out, "done");
      await assert.rejects(fs.access(path.dirname(seen)));
    },
  );

  await t.test(
    "withIsolatedGitConfig removes the temp dir when the callback throws",
    async () => {
      let seen;
      await assert.rejects(
        withIsolatedGitConfig(
          async (e) => {
            seen = e.GIT_CONFIG_GLOBAL;
            throw new Error("boom");
          },
          { env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
        ),
        /boom/,
      );
      await assert.rejects(fs.access(path.dirname(seen)));
    },
  );

  for (const suite of [
    "agent-scripts",
    "workflow-scripts",
    "release-scripts",
  ]) {
    await t.test(
      `${suite} isolates GIT_CONFIG_GLOBAL when it is /dev/null`,
      async () => {
        const files = {
          "agent-scripts": ".gemini/orchestrator/a.test.js",
          "workflow-scripts": ".github/workflows/scripts/w.test.js",
          "release-scripts": "scripts/tests/r.test.js",
        };
        await withTempRepo({ [files[suite]]: "" }, async (dir) => {
          const saved = process.env.GIT_CONFIG_GLOBAL;
          process.env.GIT_CONFIG_GLOBAL = "/dev/null";
          let childEnv;
          try {
            await runTest({
              mode: suite,
              cwd: dir,
              commandRunner: async (cmd, args, opts) => {
                childEnv = opts.env;
                await fs.access(opts.env.GIT_CONFIG_GLOBAL);
                return { success: true, code: 0, stdout: "", stderr: "" };
              },
            });
          } finally {
            if (saved === undefined) {
              delete process.env.GIT_CONFIG_GLOBAL;
            } else {
              process.env.GIT_CONFIG_GLOBAL = saved;
            }
          }
          assert.notStrictEqual(childEnv.GIT_CONFIG_GLOBAL, "/dev/null");
          await assert.rejects(fs.access(childEnv.GIT_CONFIG_GLOBAL));
        });
      },
    );
  }

  await t.test(
    "release-scripts reports a clear error when no tests exist",
    async () => {
      await withTempRepo({}, async (dir) => {
        const { runner } = makeTargetRunner([]);
        const res = await runTest({
          mode: "release-scripts",
          cwd: dir,
          commandRunner: runner,
        });
        assert.strictEqual(res.success, false);
        assert.match(res.stderr, /No release script test files found/);
      });
    },
  );

  await t.test("all uses make test-all when defined", async () => {
    const { runner, runs } = makeTargetRunner(["test-all"]);
    await runTest({ mode: "all", cwd: "/x", commandRunner: runner });
    assert.deepStrictEqual(
      runs().map((c) => c.args),
      [["test-all"]],
    );
  });

  await t.test(
    "all without test-all runs unit tests plus every script suite with tests",
    async () => {
      await withTempRepo(
        {
          ".github/workflows/scripts/check.test.js": "",
          "scripts/tests/release.test.js": "",
        },
        async (dir) => {
          const { runner, runs } = makeTargetRunner(["test", "testacc"]);
          const res = await runTest({
            mode: "all",
            cwd: dir,
            commandRunner: runner,
          });
          assert.strictEqual(res.success, true);
          assert.deepStrictEqual(
            res.steps.map((st) => st.name),
            ["unit", "workflow-scripts", "release-scripts"],
          );
          assert.deepStrictEqual(runs()[0].args, ["test"]);
        },
      );
    },
  );

  await t.test(
    "all without test-all reports failure when any step fails",
    async () => {
      await withTempRepo(
        { "scripts/tests/release.test.js": "" },
        async (dir) => {
          const runner = async (cmd, args) => {
            if (cmd === "make" && args[0] === "-n") {
              return {
                success: args[1] === "test",
                code: args[1] === "test" ? 0 : 2,
                stdout: "",
                stderr: "No rule to make target",
              };
            }
            if (cmd === "make") {
              return {
                success: false,
                code: 3,
                stdout: "",
                stderr: "unit failed",
              };
            }
            return { success: true, code: 0, stdout: "", stderr: "" };
          };
          const res = await runTest({
            mode: "all",
            cwd: dir,
            commandRunner: runner,
          });
          assert.strictEqual(res.success, false);
          assert.strictEqual(res.code, 3);
          assert.deepStrictEqual(
            res.steps.map((st) => [st.name, st.success]),
            [
              ["unit", false],
              ["release-scripts", true],
            ],
          );
        },
      );
    },
  );

  await t.test(
    "eslint mode uses make lint-scripts when the target exists",
    async () => {
      const { runner, runs } = makeTargetRunner(["lint-scripts"]);
      await runLint({ mode: "eslint", cwd: "/x", commandRunner: runner });
      assert.deepStrictEqual(runs(), [
        { cmd: "make", args: ["lint-scripts"], opts: runs()[0].opts },
      ]);
    },
  );

  await t.test(
    "eslint mode runs ESLint directly when lint-scripts is missing",
    async () => {
      await withTempRepo({ "node_modules/.bin/eslint": "" }, async (dir) => {
        const { runner, runs } = makeTargetRunner([]);
        await runLint({ mode: "eslint", cwd: dir, commandRunner: runner });
        assert.strictEqual(
          runs()[0].cmd,
          path.join(dir, "node_modules/.bin/eslint"),
        );
        assert.deepStrictEqual(runs()[0].args, ["."]);
        assert.strictEqual(runs()[0].opts.cwd, dir);

        const fixRunner = makeTargetRunner(["lint-scripts"]);
        await runLint({
          mode: "eslint",
          fix: true,
          cwd: dir,
          commandRunner: fixRunner.runner,
        });
        assert.deepStrictEqual(fixRunner.runs()[0].args, ["--fix", "."]);
      });
    },
  );

  await t.test("resolveNodeBin falls back to PATH lookup", async () => {
    await withTempRepo({}, async (dir) => {
      assert.strictEqual(await resolveNodeBin("eslint", dir), "eslint");
    });
  });
});

test("code-validation skill - entry points", async (t) => {
  const scriptsDir = fileURLToPath(new URL("../scripts/", import.meta.url));

  await t.test("isMainModule compares real paths", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cv-main-"));
    try {
      const real = path.join(tmp, "real.js");
      await fs.writeFile(real, "");
      const link = path.join(tmp, "link.js");
      await fs.symlink(real, link);
      const realUrl = new URL(`file://${real}`).href;
      assert.strictEqual(isMainModule(realUrl, link), true);
      assert.strictEqual(isMainModule(realUrl, real), true);
      assert.strictEqual(isMainModule(realUrl, path.join(tmp, "real")), true);
      assert.strictEqual(
        isMainModule(realUrl, path.join(tmp, "other.js")),
        false,
      );
      assert.strictEqual(isMainModule(realUrl, undefined), false);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  for (const script of [
    "format.js",
    "lint.js",
    "review.js",
    "test.js",
    "validate.js",
  ]) {
    await t.test(
      `${script} prints help for --help and -h, including through a symlinked directory`,
      async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cv-help-"));
        try {
          const linkedDir = path.join(tmp, "scripts");
          await fs.symlink(scriptsDir, linkedDir);
          for (const entry of [
            path.join(scriptsDir, script),
            path.join(linkedDir, script),
          ]) {
            for (const flag of ["--help", "-h"]) {
              const res = spawnSync(process.execPath, [entry, flag], {
                encoding: "utf8",
                timeout: 20000,
              });
              assert.strictEqual(
                res.status,
                0,
                `${entry} ${flag} exited ${res.status}: ${res.stderr}`,
              );
              assert.match(
                res.stdout,
                /Usage:/,
                `${entry} ${flag} printed no usage`,
              );
            }
          }
        } finally {
          await fs.rm(tmp, { recursive: true, force: true });
        }
      },
    );
  }
});
