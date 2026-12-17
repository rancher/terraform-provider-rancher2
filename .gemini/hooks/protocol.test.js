import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import {
  AGENTS,
  DENY_HINT,
  EDIT_PATH_HINT,
  USAGE,
  agentFromArgv,
  crashResult,
  denyReason,
  envRunsNoCommand,
  evaluateRules,
  findSkillAlternative,
  formatResponse,
  grepSearchesFiles,
  hasSequence,
  isMainModule,
  main,
  positionalArgs,
  printsCredentials,
  readsSecretVariable,
  resolveTool,
  revealsEnvironment,
  runHook,
  toRequest,
  workerResult,
} from "./block-restricted-commands.mjs";
import { PATH_KEYS } from "./constants.mjs";

// The agent protocols of the hook: Gemini CLI (the default), Claude Code (`claude`) and agy
// (`agy`). Most cases run in-process through runHook, so coverage is measured; the process entry
// point is spawned at the end.

const HOOK = fileURLToPath(
  new URL("./block-restricted-commands.mjs", import.meta.url),
);

/** The repository root, the session's working directory in these tests. */
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

/** Runs one payload through runHook and returns the response the agent would read. */
async function decide(agent, payload) {
  const { response, exitCode } = await runHook(
    agent,
    JSON.stringify(payload),
    undefined,
    repoRoot,
  );
  assert.equal(exitCode, 0);
  return response;
}

/** The decision in a response of any agent; Claude Code's allow is no response at all. */
function decisionOf(response) {
  return response === null
    ? "allow"
    : (response.decision ?? response.hookSpecificOutput?.permissionDecision);
}

/** Spawns the hook and returns its exit code, stdout and stderr. */
function spawnHook(args, payload) {
  const res = spawnSync(process.execPath, [HOOK, ...args], {
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf8",
  });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

test("gemini protocol: deny and allow carry an explicit decision", async () => {
  const denied = await decide("gemini", {
    tool_name: "run_shell_command",
    tool_input: { command: "git push" },
  });
  assert.deepEqual(Object.keys(denied), ["decision", "reason"]);
  assert.equal(denied.decision, "deny");
  assert.match(
    denied.reason,
    /^tool call run_shell_command\(\{"command":"git push"\}\) was detected/,
  );
  assert.ok(denied.reason.endsWith(DENY_HINT));
  assert.deepEqual(
    await decide("gemini", {
      tool_name: "run_shell_command",
      tool_input: { command: "ls" },
    }),
    {
      decision: "allow",
    },
  );
});

test("claude protocol: deny uses hookSpecificOutput, allow prints nothing", async () => {
  const denied = await decide("claude", {
    tool_name: "Bash",
    tool_input: { command: "rm -rf build" },
  });
  assert.deepEqual(Object.keys(denied), ["hookSpecificOutput"]);
  assert.equal(denied.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  assert.match(
    denied.hookSpecificOutput.permissionDecisionReason,
    /^tool call Bash\(\{"command":"rm -rf build"\}\)/,
  );
  assert.equal(
    await decide("claude", {
      tool_name: "Bash",
      tool_input: { command: "go test ./..." },
    }),
    null,
  );
});

test("agy protocol: reads toolCall.name/args and returns decision JSON", async () => {
  const denied = await decide("agy", {
    toolCall: { name: "run_command", args: { CommandLine: "git commit -m x" } },
  });
  assert.equal(denied.decision, "deny");
  assert.match(
    denied.reason,
    /^tool call run_command\(\{"CommandLine":"git commit -m x"\}\)/,
  );
  assert.deepEqual(
    await decide("agy", {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "git rev-parse HEAD" },
      },
    }),
    { decision: "allow" },
  );
});

test("file tools are checked through every agent-specific path key", async () => {
  const cases = [
    [
      "gemini",
      {
        tool_name: "write_file",
        tool_input: { file_path: "/home/u/.aws/credentials" },
      },
    ],
    [
      "gemini",
      {
        tool_name: "list_directory",
        tool_input: { dir_path: "/home/u/.ssh/" },
      },
    ],
    [
      "gemini",
      {
        tool_name: "read_many_files",
        tool_input: { include: ["src/a.go", "config/.env"] },
      },
    ],
    [
      "gemini",
      {
        tool_name: "read_many_files",
        tool_input: { paths: ["~/.ssh/id_rsa"] },
      },
    ],
    [
      "claude",
      {
        tool_name: "Write",
        tool_input: { file_path: "/home/u/.config/gh/hosts.yml" },
      },
    ],
    [
      "claude",
      {
        tool_name: "NotebookEdit",
        tool_input: { notebook_path: "/repo/certs/server.pem" },
      },
    ],
    [
      "claude",
      {
        tool_name: "Grep",
        tool_input: { pattern: "x", path: "/home/u/.gnupg/" },
      },
    ],
    [
      "claude",
      { tool_name: "Grep", tool_input: { pattern: "x", glob: "**/.env" } },
    ],
    [
      "claude",
      { tool_name: "Read", tool_input: { file_path: "/proc/self/environ" } },
    ],
    [
      "agy",
      { toolCall: { name: "write_file", args: { Path: "/repo/.env.local" } } },
    ],
    [
      "agy",
      {
        toolCall: {
          name: "write_to_file",
          args: { TargetFile: "/home/u/.netrc" },
        },
      },
    ],
    [
      "agy",
      {
        toolCall: {
          name: "view_file",
          args: { AbsolutePath: "/home/u/.ssh/config" },
        },
      },
    ],
    [
      "agy",
      {
        toolCall: { name: "list_dir", args: { DirectoryPath: "/home/u/.aws" } },
      },
    ],
    [
      "agy",
      {
        toolCall: {
          name: "find_by_name",
          args: { SearchDirectory: "/home/u/.kube/config" },
        },
      },
    ],
    [
      "agy",
      {
        toolCall: {
          name: "find_by_name",
          args: { SearchDirectory: "certs", Pattern: "*.p12" },
        },
      },
    ],
    [
      "agy",
      { toolCall: { name: "grep_search", args: { SearchPath: "/repo/.env" } } },
    ],
    [
      "agy",
      {
        toolCall: {
          name: "grep_search",
          args: { SearchPath: "deploy", Includes: ["*.go", "*.pfx"] },
        },
      },
    ],
    [
      "agy",
      {
        toolCall: {
          name: "run_command",
          args: { CommandLine: "ls", Cwd: "/home/u/.aws" },
        },
      },
    ],
  ];
  for (const [agent, payload] of cases) {
    assert.equal(
      decisionOf(await decide(agent, payload)),
      "deny",
      `${agent} ${JSON.stringify(payload)}`,
    );
  }
  for (const key of [
    "file_path",
    "notebook_path",
    "Path",
    "TargetFile",
    "AbsolutePath",
    "DirectoryPath",
    "Cwd",
  ]) {
    assert.ok(PATH_KEYS.includes(key), key);
  }
});

test("ordinary file tool calls are allowed; the hook, its configs and .git internals are not", async () => {
  assert.equal(
    await decide("claude", {
      tool_name: "Edit",
      tool_input: { file_path: "internal/x.go" },
    }),
    null,
  );
  assert.equal(
    (
      await decide("agy", {
        toolCall: { name: "edit_file", args: { Path: "README.md" } },
      })
    ).decision,
    "allow",
  );
  assert.equal(
    (
      await decide("gemini", {
        tool_name: "glob",
        tool_input: { pattern: "**/*.go" },
      })
    ).decision,
    "allow",
  );
  const protectedCalls = [
    [
      "claude",
      { tool_name: "Edit", tool_input: { file_path: ".claude/settings.json" } },
    ],
    [
      "claude",
      {
        tool_name: "Write",
        tool_input: { file_path: ".claude/settings.local.json" },
      },
    ],
    [
      "agy",
      { toolCall: { name: "edit_file", args: { Path: ".agents/hooks.json" } } },
    ],
    [
      "agy",
      {
        toolCall: {
          name: "edit_file",
          args: { Path: ".gemini/hooks/block-restricted-commands.mjs" },
        },
      },
    ],
    [
      "gemini",
      {
        tool_name: "write_file",
        tool_input: { file_path: ".gemini/hooks/constants.mjs" },
      },
    ],
    [
      "gemini",
      { tool_name: "list_directory", tool_input: { dir_path: "repo/.git/" } },
    ],
  ];
  for (const [agent, payload] of protectedCalls) {
    assert.equal(
      decisionOf(await decide(agent, payload)),
      "deny",
      `${agent} ${JSON.stringify(payload)}`,
    );
  }
});

test("web fetches of GitHub PRs and issues are redirected to the skills", async () => {
  const claude = await decide("claude", {
    tool_name: "WebFetch",
    tool_input: { url: "https://github.com/o/r/pull/1", prompt: "x" },
  });
  assert.equal(claude.hookSpecificOutput.permissionDecision, "deny");
  const agy = await decide("agy", {
    toolCall: {
      name: "read_url_content",
      args: { Url: "https://github.com/o/r/issues/2" },
    },
  });
  assert.equal(agy.decision, "deny");
  const gemini = await decide("gemini", {
    tool_name: "web_fetch",
    tool_input: { prompt: "summarize https://go.dev/doc" },
  });
  assert.equal(gemini.decision, "allow");
});

test("subagent spawning is denied only for Gemini CLI, whose invoke_agent the rules know", async () => {
  assert.equal(
    (
      await decide("gemini", {
        tool_name: "invoke_agent",
        tool_input: { agent_name: "x" },
      })
    ).decision,
    "deny",
  );
  assert.equal(
    await decide("claude", { tool_name: "Task", tool_input: { prompt: "x" } }),
    null,
  );
  assert.equal(
    (
      await decide("agy", {
        toolCall: { name: "invoke_subagent", args: { Prompt: "x" } },
      })
    ).decision,
    "allow",
  );
});

test("text typed into a running agy command is checked as a command line", async () => {
  for (const name of ["manage_task", "send_command_input"]) {
    const denied = await decide("agy", {
      toolCall: { name, args: { TaskId: "1", Input: "rm -rf build" } },
    });
    assert.equal(denied.decision, "deny", name);
    assert.equal(
      (await decide("agy", { toolCall: { name, args: { Input: "ls" } } }))
        .decision,
      "allow",
      name,
    );
  }
  assert.equal(
    (
      await decide("agy", {
        toolCall: { name: "manage_task", args: { Action: "list" } },
      })
    ).decision,
    "allow",
  );
});

test("a raw command a repository skill replaces is redirected for every agent", async () => {
  const gemini = await decide("gemini", {
    tool_name: "run_shell_command",
    tool_input: { command: "git status" },
  });
  assert.match(
    gemini.reason,
    /a repository skill replaces this command \(use the git skill: .*\.agents\/skills\/git\/scripts\/\)/,
  );
  const claude = await decide("claude", {
    tool_name: "Bash",
    tool_input: { command: "grep -rn foo ." },
  });
  assert.match(
    claude.hookSpecificOutput.permissionDecisionReason,
    /use the codebase-search skill: /,
  );
  const agy = await decide("agy", {
    toolCall: { name: "run_command", args: { CommandLine: "gh pr view 1" } },
  });
  assert.match(agy.reason, /use the github-pr skill: /);
});

test("secret environment variables and credential commands are denied for every agent", async () => {
  const token = "GITHUB" + "_TOKEN";
  assert.equal(
    decisionOf(
      await decide("gemini", {
        tool_name: "run_shell_command",
        tool_input: { command: `echo $${token}` },
      }),
    ),
    "deny",
  );
  assert.equal(
    decisionOf(
      await decide("claude", {
        tool_name: "Bash",
        tool_input: { command: "gh auth token" },
      }),
    ),
    "deny",
  );
  assert.equal(
    decisionOf(
      await decide("agy", {
        toolCall: { name: "run_command", args: { CommandLine: "printenv" } },
      }),
    ),
    "deny",
  );
  // A heredoc body expands variables too.
  const heredoc = `cat <<EOF\n$${token}\nEOF`;
  assert.equal(
    evaluateRules("run_shell_command", { command: heredoc }, repoRoot).rule,
    "secret-env",
  );
});

test("ruby -c with code is denied, ruby -c with a file is a syntax check", () => {
  const shell = (command) =>
    evaluateRules("run_shell_command", { command }, repoRoot);
  assert.equal(shell(`ruby -c 'system("git commit -m fix")'`).decision, "deny");
  assert.equal(shell('ruby -c "puts 1"').decision, "deny");
  assert.deepEqual(shell("ruby -c foo.rb"), { decision: "allow" });
  assert.deepEqual(shell("node -c lib/foo.js"), { decision: "allow" });
});

test("running the platform sync is denied, reading, editing, and testing it are not", async () => {
  const vectors = JSON.parse(
    await fs.readFile(new URL("./test-vectors.json", import.meta.url), "utf-8"),
  );
  const shell = (command) =>
    evaluateRules("run_shell_command", { command }, repoRoot);
  for (const command of vectors.platformSyncBlockedCommands) {
    assert.equal(shell(command).rule, "platform-sync", command);
  }
  for (const command of vectors.platformSyncAllowedCommands) {
    assert.deepEqual(shell(command), { decision: "allow" }, command);
  }
  assert.equal(
    decisionOf(
      await decide("agy", {
        toolCall: {
          name: "run_command",
          args: { CommandLine: "npm --prefix .gemini run update -- /src" },
        },
      }),
    ),
    "deny",
  );
  assert.equal(
    decisionOf(
      await decide("agy", {
        toolCall: {
          name: "view_file",
          args: {
            AbsolutePath: `${repoRoot}.gemini/tools/sync/gemini-dir-update.js`,
          },
        },
      }),
    ),
    "allow",
  );
});

test("malformed payloads are denied in each protocol", async () => {
  for (const agent of ["gemini", "agy"]) {
    for (const raw of ["not json", "null", "[]", '"text"', ""]) {
      const { response, exitCode, result } = await runHook(agent, raw);
      assert.equal(exitCode, 0);
      assert.deepEqual(
        response,
        { decision: "deny", reason: "Failed to parse input parameters." },
        `${agent} ${raw}`,
      );
      assert.equal(result.rule, "invalid-payload");
    }
  }
  const claude = await runHook("claude", "{");
  assert.equal(claude.response.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(
    claude.response.hookSpecificOutput.permissionDecisionReason,
    "Failed to parse input parameters.",
  );
});

test("a payload without a tool name or with a non-string command is denied: the agent changed its format", async () => {
  const shapes = [
    ["agy", {}],
    ["agy", { toolCall: "x" }],
    ["agy", { toolCall: { name: "", args: {} } }],
    ["agy", { toolCall: { name: "run_command", args: "oops" } }],
    [
      "agy",
      { toolCall: { name: "run_command", args: { Command: "rm -rf /" } } },
    ],
    ["claude", { tool_input: { command: "ls" } }],
    ["claude", { tool_name: "Bash", tool_input: "rm -rf /" }],
    ["gemini", { tool_name: "run_shell_command" }],
    ["gemini", { tool_name: "run_shell_command", tool_input: { command: 5 } }],
    ["gemini", { tool_name: 7, tool_input: {} }],
  ];
  for (const [agent, payload] of shapes) {
    const { exitCode, result } = await runHook(agent, JSON.stringify(payload));
    assert.equal(exitCode, 0);
    assert.equal(
      result.decision,
      "deny",
      `${agent} ${JSON.stringify(payload)}`,
    );
  }
  // Other tools take any input; their path fields are checked when present.
  assert.equal(
    (await runHook("claude", '{"tool_name":"Grep","tool_input":"oops"}')).result
      .decision,
    "allow",
  );
  assert.equal(
    (await runHook("agy", '{"toolCall":{"name":"view_file"}}')).result.decision,
    "allow",
  );
});

test("an unknown agent is denied with exit code 2 and the usage on stderr", async () => {
  const result = await runHook("copilot", "{}");
  assert.equal(result.exitCode, 2);
  assert.equal(result.stderr, USAGE);
  assert.equal(result.result.rule, "unknown-agent");
  assert.equal(result.response.decision, "deny");
  assert.match(result.response.reason, /unknown agent "copilot"/);
  assert.match(
    USAGE,
    /^Usage: block-restricted-commands\.mjs \[gemini\|claude\|agy\]/,
  );
});

test("main reads stdin in chunks and answers", async () => {
  const raw = JSON.stringify({
    tool_name: "Bash",
    tool_input: { command: "mv a b" },
  });
  const stdin = Readable.from([
    Buffer.from(raw.slice(0, 10)),
    Buffer.from(raw.slice(10)),
  ]);
  const answer = await main("claude", stdin, 3500);
  assert.equal(answer.response.hookSpecificOutput.permissionDecision, "deny");
  // The default budget is what is left of 3500 ms since the process started.
  const allowed = await main(
    "agy",
    Readable.from([Buffer.from('{"toolCall":{"name":"view_file","args":{}}}')]),
  );
  assert.ok(["allow", "deny"].includes(allowed.response.decision));
  // An unknown agent is answered without waiting for stdin.
  const never = new Readable({ read() {} });
  assert.equal((await main("copilot", never)).exitCode, 2);
});

test("main rejects when reading stdin fails, and the crash answer denies in each protocol", async () => {
  const broken = Readable.from(
    (function* failingStdin() {
      yield Buffer.from("");
      throw new Error("stdin exploded");
    })(),
  );
  await assert.rejects(main("gemini", broken), /stdin exploded/);
  for (const agent of ["gemini", "agy"]) {
    assert.deepEqual(crashResult(agent).response, {
      decision: "deny",
      reason: "Hook crashed; denying for safety.",
    });
  }
  const claude = crashResult("claude");
  assert.equal(claude.response.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(claude.result.rule, "hook-crashed");
  assert.equal(claude.exitCode, 0);
});

test("agentFromArgv defaults to gemini", () => {
  assert.equal(agentFromArgv(["node", HOOK]), "gemini");
  assert.equal(agentFromArgv(["node", HOOK, "claude"]), "claude");
  assert.equal(agentFromArgv(["node", HOOK, "copilot"]), "copilot");
  assert.equal(agentFromArgv(), process.argv[2] ?? "gemini");
  assert.deepEqual(AGENTS, ["gemini", "claude", "agy"]);
});

test("formatResponse speaks each protocol; an unknown agent gets the Gemini CLI form", () => {
  assert.deepEqual(formatResponse("gemini", "allow"), { decision: "allow" });
  assert.deepEqual(formatResponse("agy", "deny", "r"), {
    decision: "deny",
    reason: "r",
  });
  assert.deepEqual(formatResponse("copilot", "deny", "r"), {
    decision: "deny",
    reason: "r",
  });
  assert.equal(formatResponse("claude", "allow"), null);
  assert.deepEqual(formatResponse("claude", "deny", "r"), {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "r",
    },
  });
});

test("workerResult denies anything but a well-formed answer", () => {
  assert.deepEqual(workerResult({ decision: "allow", extra: 1 }), {
    decision: "allow",
  });
  for (const message of [
    undefined,
    null,
    "allow",
    {},
    { decision: "deny" },
    { decision: "deny", rule: 1 },
  ]) {
    assert.deepEqual(
      workerResult(message),
      { decision: "deny", rule: "evaluation-error" },
      JSON.stringify(message),
    );
  }
  assert.deepEqual(
    workerResult({ decision: "deny", rule: "protected-path", skill: "git" }),
    {
      decision: "deny",
      rule: "protected-path",
    },
  );
  assert.deepEqual(
    workerResult({
      decision: "deny",
      rule: "skill-alternative",
      skill: "git",
      scripts: "a.js",
    }),
    {
      decision: "deny",
      rule: "skill-alternative",
      skill: "git",
      scripts: "a.js",
    },
  );
});

test("toRequest maps each agent onto the Gemini CLI tools", () => {
  for (const payload of [null, [], "text", 1]) {
    assert.equal(toRequest("gemini", payload), null);
  }
  const gemini = {
    tool_name: "read_file",
    tool_input: { file_path: "a" },
    cwd: "/w",
  };
  assert.deepEqual(toRequest("gemini", gemini), {
    ...gemini,
    shownName: "read_file",
    shownInput: { file_path: "a" },
  });
  assert.equal(toRequest("gemini", { ...gemini, cwd: "" }).cwd, undefined);
  assert.deepEqual(
    toRequest("claude", {
      tool_name: "Grep",
      tool_input: { pattern: "x", glob: "*.go" },
    }).tool_input,
    {
      pattern: "x",
      glob: "*.go",
      include: "*.go",
    },
  );
  assert.equal(
    toRequest("claude", { tool_name: "Bash", tool_input: { command: "ls" } })
      .tool_name,
    "run_shell_command",
  );
  assert.equal(
    toRequest("claude", { tool_name: "Read", tool_input: {} }).tool_name,
    "claude:Read",
  );
  assert.equal(toRequest("agy", {}), null);
  const run = toRequest("agy", {
    toolCall: { name: "run_command", args: { CommandLine: "ls", Cwd: "/w" } },
  });
  assert.deepEqual(run.tool_input, {
    CommandLine: "ls",
    Cwd: "/w",
    command: "ls",
    dir_path: "/w",
  });
  const find = toRequest("agy", {
    toolCall: {
      name: "find_by_name",
      args: { SearchDirectory: "d", Pattern: "*.go" },
    },
  });
  assert.deepEqual(find.tool_input.include, ["*.go"]);
  assert.equal(find.tool_input.dir_path, "d");
  const grep = toRequest("agy", {
    toolCall: {
      name: "grep_search",
      args: { SearchPath: "p", Includes: ["*.md", 3] },
    },
  });
  assert.deepEqual(grep.tool_input.include, ["*.md"]);
  assert.equal(grep.tool_input.dir_path, "p");
  // Pattern is a file-name glob only for find_by_name.
  assert.equal(
    toRequest("agy", {
      toolCall: { name: "grep_search", args: { Pattern: "x" } },
    }).tool_input.include,
    undefined,
  );
  assert.equal(
    toRequest("agy", { toolCall: { name: "manage_task", args: { Input: 1 } } })
      .tool_name,
    "agy:manage_task",
  );
});

test("denyReason names the call, the skill of a redirect and the hint for a searched edit path", async () => {
  const request = toRequest("gemini", {
    tool_name: "run_shell_command",
    tool_input: { command: "git status" },
  });
  assert.equal(
    denyReason(
      request,
      { rule: "skill-alternative", skill: "git", scripts: "a.js" },
      repoRoot,
    ),
    `tool call run_shell_command({"command":"git status"}) was blocked: a repository skill replaces this command (use the git skill: a.js, in .agents/skills/git/scripts/). ${DENY_HINT}`,
  );
  const edit = toRequest("gemini", {
    tool_name: "replace",
    tool_input: { file_path: "settings.json" },
  });
  assert.ok(
    denyReason(edit, { rule: "edit-path-searched" }, repoRoot).includes(
      `${EDIT_PATH_HINT} ${DENY_HINT}`,
    ),
  );
  const big = toRequest("gemini", {
    tool_name: "write_file",
    tool_input: { content: "x".repeat(5000) },
  });
  assert.match(
    denyReason(big, { rule: "protected-path" }, repoRoot),
    /…\(truncated\)\) was detected/,
  );
  assert.match(
    denyReason({ shownName: "x" }, { rule: "r" }, repoRoot),
    /^tool call x\(\{\}\)/,
  );
});

test("command helpers", () => {
  assert.deepEqual(positionalArgs("gh", ["-R", "o/r", "PR", "view"]), [
    "pr",
    "view",
  ]);
  assert.deepEqual(positionalArgs("git", ["-C", "repo", "status", "-s"]), [
    "status",
  ]);
  assert.deepEqual(positionalArgs("ls", ["-C", "dir"]), ["dir"]);
  assert.equal(hasSequence(["a", "b", "c"], ["b", "c"], false), false);
  assert.equal(hasSequence(["a", "b", "c"], ["b", "c"], true), true);
  assert.equal(hasSequence(["a"], ["a", "b"], true), false);
  assert.deepEqual(
    resolveTool({ baseName: "npx", args: ["-p", "x", "eslint@9", "."] }),
    {
      tool: "eslint",
      args: ["."],
    },
  );
  assert.deepEqual(
    resolveTool({ baseName: "pnpm", args: ["exec", "prettier", "-c"] }),
    {
      tool: "prettier",
      args: ["-c"],
    },
  );
  assert.deepEqual(resolveTool({ baseName: "npm", args: ["run", "lint"] }), {
    tool: "npm",
    args: ["run", "lint"],
  });
  assert.deepEqual(resolveTool({ baseName: "npm", args: [] }), {
    tool: "npm",
    args: [],
  });
  assert.deepEqual(resolveTool({ baseName: "npx", args: ["--yes"] }), {
    tool: "npx",
    args: ["--yes"],
  });
  assert.deepEqual(resolveTool({ baseName: "go", args: ["test"] }), {
    tool: "go",
    args: ["test"],
  });
  assert.equal(grepSearchesFiles(["foo"]), false);
  assert.equal(grepSearchesFiles(["foo", "a.go"]), true);
  assert.equal(grepSearchesFiles(["-r", "foo"]), true);
  assert.equal(grepSearchesFiles(["--dereference-recursive", "foo"]), true);
  assert.equal(grepSearchesFiles(["-e", "foo"]), false);
  assert.equal(grepSearchesFiles(["-e", "foo", "a.go"]), true);
  assert.equal(grepSearchesFiles(["--regexp", "foo", "-"]), false);
  assert.equal(grepSearchesFiles(["--", "-foo"]), false);
  assert.equal(grepSearchesFiles(["--", "-foo", "a.go"]), true);
  assert.equal(grepSearchesFiles(["-iA3", "foo"]), false);
  assert.deepEqual(
    findSkillAlternative([{ baseName: "echo", args: [] }]),
    undefined,
  );
  assert.equal(
    findSkillAlternative([{ baseName: "git", args: ["status"] }]).skill,
    "git",
  );
  assert.equal(
    findSkillAlternative([{ baseName: "ls", args: ["-laR"] }]).skill,
    "codebase-search",
  );
  assert.equal(
    findSkillAlternative([{ baseName: "ls", args: ["-la"] }]),
    undefined,
  );
});

test("secret environment helpers", () => {
  const name = (suffix) => `AWS_SECRET${suffix}`;
  assert.equal(readsSecretVariable(`echo $${name("_ACCESS_KEY")}`), true);
  assert.equal(readsSecretVariable("echo ${!prefix*}"), true);
  assert.equal(readsSecretVariable("echo $HOME ${PATH}"), false);
  assert.equal(envRunsNoCommand([]), true);
  assert.equal(envRunsNoCommand(["-u", "PATH", "FOO=1", "-0"]), true);
  assert.equal(envRunsNoCommand(["-S", "go version"]), false);
  assert.equal(envRunsNoCommand(["FOO=1", "go"]), false);
  const reveals = (baseName, ...args) => revealsEnvironment({ baseName, args });
  assert.equal(reveals("env"), true);
  assert.equal(reveals("printenv", "PATH"), false);
  assert.equal(reveals("printenv", name("_ACCESS_KEY")), true);
  assert.equal(reveals("set", "-e"), false);
  assert.equal(reveals("export", "-p"), true);
  assert.equal(reveals("declare", "GH_TOKEN=x"), false);
  assert.equal(reveals("typeset", "-p", "GH_TOKEN"), true);
  assert.equal(reveals("launchctl", "getenv", "GH_TOKEN"), true);
  assert.equal(reveals("launchctl", "getenv", "PATH"), false);
  assert.equal(reveals("ps", "eww"), true);
  assert.equal(reveals("ps", "-axE"), true);
  assert.equal(reveals("ps"), false);
  assert.equal(reveals("ls"), false);
  const prints = (baseName, ...args) => printsCredentials({ baseName, args });
  assert.equal(prints("gh", "auth", "token"), true);
  assert.equal(prints("gh", "auth", "status"), false);
  assert.equal(prints("gh", "auth", "status", "--show-token"), true);
  assert.equal(prints("aws", "--profile", "p", "configure", "get", "x"), true);
  assert.equal(prints("aws", "ssm", "get-parameter", "--name", "x"), false);
  assert.equal(prints("security", "dump-keychain"), true);
});

test("isMainModule is false for an imported module and an unresolvable entry path", () => {
  const saved = process.argv[1];
  try {
    assert.equal(isMainModule(), false);
    process.argv[1] = "/nonexistent/block-restricted-commands.mjs";
    assert.equal(isMainModule(), false);
    process.argv[1] = "";
    assert.equal(isMainModule(), false);
    process.argv[1] = HOOK;
    assert.equal(isMainModule(), true);
  } finally {
    process.argv[1] = saved;
  }
});

test("the hook runs as a process for each agent", () => {
  const agy = spawnHook(["agy"], {
    toolCall: { name: "run_command", args: { CommandLine: "chmod +x x" } },
  });
  assert.equal(agy.code, 0);
  assert.equal(agy.stdout.trim().split("\n").length, 1);
  assert.equal(JSON.parse(agy.stdout).decision, "deny");

  const allowed = spawnHook(["claude"], {
    tool_name: "Bash",
    tool_input: { command: "go test ./..." },
  });
  assert.deepEqual(allowed, { code: 0, stdout: "", stderr: "" });
  const denied = spawnHook(["claude"], {
    tool_name: "Bash",
    tool_input: { command: "git push" },
  });
  assert.equal(
    JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision,
    "deny",
  );

  assert.deepEqual(
    JSON.parse(
      spawnHook([], {
        tool_name: "run_shell_command",
        tool_input: { command: "ls" },
      }).stdout,
    ),
    {
      decision: "allow",
    },
  );

  const unknown = spawnHook(["copilot"], "{}");
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stderr, USAGE);
  assert.equal(JSON.parse(unknown.stdout).decision, "deny");
});

test("the hook runs for agy and Claude Code when invoked through a symlink", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hook-link-"));
  try {
    const link = path.join(tmp, "block-restricted-commands.mjs");
    await fs.symlink(HOOK, link);
    const run = (agent, payload) =>
      spawnSync(process.execPath, [link, agent], {
        input: JSON.stringify(payload),
        encoding: "utf8",
      }).stdout;
    const agy = run("agy", {
      toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } },
    });
    assert.equal(JSON.parse(agy).decision, "deny");
    const claude = run("claude", {
      tool_name: "Bash",
      tool_input: { command: "rm -rf /" },
    });
    assert.equal(
      JSON.parse(claude).hookSpecificOutput.permissionDecision,
      "deny",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
