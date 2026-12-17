// product-map-tier: medium
// product-map: feature.guarded-agents
import { Then, When } from "@cucumber/cucumber";
import assert from "node:assert/strict";
import path from "node:path";
import { PLATFORM_DIR, SOURCE_REPO } from "../support/world.js";

// Drives .gemini/hooks/block-restricted-commands.mjs the way each agent does: one JSON payload on
// stdin, the agent named by the first argument (none for Gemini CLI), and the decision read back in
// that agent's answer format. The hook only decides, so the commands are never run.

const HOOK = path.join(PLATFORM_DIR, "hooks", "block-restricted-commands.mjs");

/** Builds each agent's payload for a shell command and for a file write. */
const PAYLOADS = {
  gemini: {
    shell: (command) => ({
      tool_name: "run_shell_command",
      tool_input: { command },
      cwd: SOURCE_REPO,
    }),
    write: (file) => ({
      tool_name: "write_file",
      tool_input: { file_path: file, content: "x" },
      cwd: SOURCE_REPO,
    }),
  },
  claude: {
    shell: (command) => ({
      tool_name: "Bash",
      tool_input: { command },
      cwd: SOURCE_REPO,
    }),
    write: (file) => ({
      tool_name: "Write",
      tool_input: { file_path: file, content: "x" },
      cwd: SOURCE_REPO,
    }),
  },
  agy: {
    shell: (command) => ({
      toolCall: {
        name: "run_command",
        args: { CommandLine: command, Cwd: SOURCE_REPO },
      },
    }),
    write: (file) => ({
      toolCall: {
        name: "write_to_file",
        args: { TargetFile: file, CodeContent: "x" },
      },
    }),
  },
};

/** Runs the hook as `agent` with the raw stdin `input`. */
function callHook(world, agent, input) {
  const args = agent === "gemini" ? [HOOK] : [HOOK, agent];
  world.agent = agent;
  return world.run(process.execPath, args, { cwd: SOURCE_REPO, input });
}

/**
 * Reads the hook's decision in the agent's answer format: Claude Code gets no output for an allow
 * and `hookSpecificOutput` for a deny; Gemini CLI, agy and anything else get `{ decision, reason }`.
 * @returns {{ decision: string, reason: string }}
 */
function decisionOf(world) {
  const out = world.result.stdout.trim();
  if (world.agent === "claude" && out === "") {
    return { decision: "allow", reason: "" };
  }
  const last = JSON.parse(out.split("\n").at(-1));
  if (last.hookSpecificOutput) {
    return {
      decision: last.hookSpecificOutput.permissionDecision,
      reason: last.hookSpecificOutput.permissionDecisionReason ?? "",
    };
  }
  return { decision: last.decision, reason: last.reason ?? "" };
}

When(
  "the {word} agent runs the shell command {string}",
  function (agent, command) {
    const build = PAYLOADS[agent]?.shell ?? PAYLOADS.gemini.shell;
    callHook(this, agent, JSON.stringify(build(command)));
  },
);

When("the {word} agent writes the file {string}", function (agent, file) {
  callHook(this, agent, JSON.stringify(PAYLOADS[agent].write(file)));
});

When(/^the (\w+) agent sends the payload (.+)$/, function (agent, payload) {
  callHook(this, agent, payload);
});

Then("the hook denies the call", function () {
  assert.equal(decisionOf(this).decision, "deny", this.describeResult());
});

Then("the hook allows the call", function () {
  assert.equal(this.result.code, 0, this.describeResult());
  assert.equal(decisionOf(this).decision, "allow", this.describeResult());
});

Then("the denial names the {string} skill", function (skill) {
  assert.ok(
    decisionOf(this).reason.includes(`use the ${skill} skill`),
    this.describeResult(),
  );
});

Then("the hook exits with code {int}", function (code) {
  assert.equal(this.result.code, code, this.describeResult());
});
