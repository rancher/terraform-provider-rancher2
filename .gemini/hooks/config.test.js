/**
 * Consistency tests between the committed agent configurations and the hook. These fail when a
 * hook is unwired, points at a missing file, stops matching a guarded tool, or when a native
 * Claude Code deny rule is not also enforced by the hook.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runHook } from "./block-restricted-commands.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const HOOK_PATH = fileURLToPath(
  new URL("./block-restricted-commands.mjs", import.meta.url),
);

function readJSON(relPath) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8"));
}

/** Returns every hook entry (with its group matcher) whose command runs the hook. */
function guardHooks(groups) {
  const found = [];
  for (const group of groups ?? []) {
    for (const hook of group.hooks ?? []) {
      if (
        typeof hook.command === "string" &&
        hook.command.includes("block-restricted-commands.mjs")
      ) {
        found.push({ matcher: group.matcher, hook });
      }
    }
  }
  return found;
}

/** Claude Code and agy matchers are anchored alternations; Gemini CLI matchers are regexps. */
function matcherCovers(matcher, toolName) {
  return matcher === "*" || new RegExp(`^(?:${matcher})$`).test(toolName);
}

/**
 * Resolves the hook path in a hook command. `envVar` is the agent's project directory variable;
 * `baseDir` resolves relative paths.
 */
function resolveHookScript(command, envVar, baseDir) {
  const match = command.match(/node\s+"?([^"\s]+)"?/);
  assert.ok(match, `cannot find a node script in hook command: ${command}`);
  const script = match[1].replace(`$${envVar}`, REPO_ROOT);
  return path.resolve(baseDir, script);
}

test("gemini: BeforeTool runs the hook, with no agent argument, for every guarded tool", () => {
  const hooks = guardHooks(readJSON(".gemini/settings.json").hooks?.BeforeTool);
  assert.ok(hooks.length > 0, "gemini runs the hook");
  for (const { hook } of hooks) {
    // Gemini CLI is the default agent, so the command takes no argument.
    assert.equal(
      hook.command,
      "node .gemini/hooks/block-restricted-commands.mjs",
    );
    // Gemini CLI runs hook commands in the project root.
    assert.equal(
      resolveHookScript(hook.command, "GEMINI_PROJECT_DIR", REPO_ROOT),
      HOOK_PATH,
    );
    // Gemini CLI hook timeouts are milliseconds, and the hook answers within 3500 ms.
    assert.ok(
      hook.timeout > 3500 && hook.timeout <= 60000,
      "gemini timeout is in milliseconds",
    );
  }
  const tools = [
    "run_shell_command",
    "write_file",
    "replace",
    "read_file",
    "read_many_files",
    "list_directory",
    "glob",
    "grep_search",
    "GrepSearch",
    "search_file_content",
    "web_fetch",
  ];
  for (const tool of tools) {
    assert.ok(
      hooks.some(({ matcher }) => new RegExp(matcher).test(tool)),
      `gemini matchers must cover ${tool}`,
    );
  }
});

test("claude: PreToolUse runs the hook for every guarded tool", () => {
  const settings = readJSON(".claude/settings.json");
  const hooks = guardHooks(settings.hooks?.PreToolUse);
  assert.equal(
    hooks.length,
    1,
    "exactly one block-restricted-commands PreToolUse hook",
  );
  const [{ matcher, hook }] = hooks;
  assert.equal(
    hook.command,
    'node "$CLAUDE_PROJECT_DIR/.gemini/hooks/block-restricted-commands.mjs" claude',
  );
  for (const tool of [
    "Bash",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "Read",
    "Glob",
    "Grep",
    "WebFetch",
  ]) {
    assert.ok(
      matcherCovers(matcher, tool),
      `claude matcher must cover ${tool}`,
    );
  }
  // Claude Code hook timeouts are seconds.
  assert.equal(hook.timeout, 10);
  assert.equal(
    resolveHookScript(hook.command, "CLAUDE_PROJECT_DIR", REPO_ROOT),
    HOOK_PATH,
  );
});

test("agy: .agents/hooks.json runs the hook on every tool call", () => {
  const config = readJSON(".agents/hooks.json");
  const hooks = Object.values(config).flatMap((named) =>
    guardHooks(named?.PreToolUse),
  );
  assert.equal(
    hooks.length,
    1,
    "exactly one block-restricted-commands PreToolUse hook",
  );
  const [{ matcher, hook }] = hooks;
  // agy tool names vary between releases, so every tool call is inspected.
  assert.equal(matcher, "*");
  assert.equal(
    hook.command,
    "node ../.gemini/hooks/block-restricted-commands.mjs agy",
  );
  // agy hook timeouts are seconds.
  assert.equal(hook.timeout, 10);
  // agy runs hook commands with the hooks.json directory as cwd.
  assert.equal(
    resolveHookScript(
      hook.command,
      "AGY_UNUSED",
      path.join(REPO_ROOT, ".agents"),
    ),
    HOOK_PATH,
  );
});

/** Converts a Claude permission rule path into a concrete sample path. */
function samplePath(rulePath) {
  // `//abs` is an absolute path; `/rel` is relative to the project root.
  const rooted = rulePath.startsWith("//")
    ? rulePath.slice(1)
    : rulePath.replace(/^\//, "");
  return rooted
    .replace(/\*\*\//g, "a/")
    .replace(/\/\*\*$/, "/x")
    .replace(/\*/g, "");
}

test("claude: every native permissions.deny rule is also denied by the hook", async () => {
  const { deny } = readJSON(".claude/settings.json").permissions;
  assert.ok(deny.length > 0, "claude settings define native deny rules");
  for (const rule of deny) {
    const match = rule.match(/^(\w+)\((.*)\)$/);
    assert.ok(match, `unrecognized deny rule: ${rule}`);
    const [, tool, spec] = match;
    let payload;
    if (tool === "Bash") {
      assert.match(spec, / \*$/, `Bash rules use the "prefix *" form: ${rule}`);
      payload = {
        tool_name: "Bash",
        tool_input: { command: `${spec.slice(0, -2)} arg` },
      };
    } else if (tool === "Read" || tool === "Edit") {
      payload = {
        tool_name: tool,
        tool_input: { file_path: samplePath(spec) },
      };
    } else {
      assert.fail(`no hook mapping for native rule tool ${tool}: ${rule}`);
    }
    const { response } = await runHook(
      "claude",
      JSON.stringify(payload),
      undefined,
      REPO_ROOT,
    );
    assert.equal(
      response?.hookSpecificOutput?.permissionDecision,
      "deny",
      `${rule} is native-only; the hook allows ${JSON.stringify(payload)}`,
    );
  }
});

test("samplePath produces concrete paths for each Claude path form", () => {
  assert.equal(samplePath("**/.env"), "a/.env");
  assert.equal(samplePath("~/.ssh/**"), "~/.ssh/x");
  assert.equal(samplePath("/certs/**"), "certs/x");
  assert.equal(samplePath("//proc/1/environ"), "/proc/1/environ");
  assert.equal(samplePath("**/id_rsa*"), "a/id_rsa");
  assert.equal(samplePath("**/*.pem"), "a/.pem");
});
