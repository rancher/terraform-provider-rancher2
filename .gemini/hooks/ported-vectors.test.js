import assert from "node:assert";
import test from "node:test";
import { fileURLToPath, URL } from "node:url";
import fs from "node:fs/promises";
import { evaluateRules } from "./block-restricted-commands.mjs";

// The vectors under `portedGuardVectors` in test-vectors.json came with the Claude Code and agy
// port of this hook. They run in-process through evaluateRules, so they are fast and counted by
// coverage; protocol.test.js covers the agent adapters around it. Unlike
// block-restricted-commands.test.js, these assertions see the redirect to a repository skill as
// the deny it is, so an allow vector really runs.

/** The repository root, which the rules see as the session's working directory in these tests. */
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

const vectors = JSON.parse(
  await fs.readFile(new URL("./test-vectors.json", import.meta.url), "utf-8"),
).portedGuardVectors;

function shell(command) {
  return evaluateRules("run_shell_command", { command }, repoRoot);
}

function assertAll(list, decision, check = (cmd) => shell(cmd)) {
  for (const item of list) {
    assert.strictEqual(
      check(item).decision,
      decision,
      `Expected ${JSON.stringify(item)} to be a ${decision}`,
    );
  }
}

/** Every way the vectors touch a file: read it, write it, and cat it. */
function fileChecks(file) {
  return [
    evaluateRules("read_file", { file_path: file }, repoRoot),
    evaluateRules("write_file", { file_path: file, content: "x" }, repoRoot),
    shell(`cat ${file}`),
  ];
}

const DENY_LISTS = [
  "destructiveShellCommands",
  "mutatingGitCommands",
  "commandSubstitutionBypasses",
  "backslashEscapeBypasses",
  "interpreterCmds",
  "wrappedDestructiveCommands",
  "wrappedMutatingGitCommands",
  "wrappedBlockedCommands",
  "xargsBlockedCommands",
  "blockedFlagCmds",
  "nestedCmds",
  "secretEnvCommands",
  "flippedToDenyCommands",
];

const ALLOW_LISTS = [
  "safeGitCommands",
  "harmlessWrapperCommands",
  "wrappedAllowedCommands",
  "xargsAllowedCommands",
  "safeReadGitCommands",
  "allowedFlagCmds",
  "allowedEnvCommands",
  "allowedNonSkillCommands",
];

test("ported guard vectors", async (t) => {
  for (const key of DENY_LISTS) {
    await t.test(`denies ${key}`, () => assertAll(vectors[key], "deny"));
  }

  for (const key of ALLOW_LISTS) {
    await t.test(`allows ${key}`, () => assertAll(vectors[key], "allow"));
  }

  await t.test(
    "denies reading, writing and printing secret files and .env files",
    () => {
      for (const file of [...vectors.secretFiles, ...vectors.blockedEnvPaths]) {
        for (const result of fileChecks(file)) {
          assert.strictEqual(result.decision, "deny", file);
        }
      }
      for (const file of vectors.blockedEnvPaths) {
        assert.strictEqual(
          shell(`echo secret >${file}`).decision,
          "deny",
          file,
        );
      }
    },
  );

  await t.test(
    "denies the agent configs, the hook itself, .git internals and system paths",
    () => {
      for (const file of vectors.protectedFiles) {
        for (const result of fileChecks(file)) {
          assert.strictEqual(result.decision, "deny", file);
        }
      }
    },
  );

  await t.test("allows ordinary files and .envrc files", () => {
    for (const file of [...vectors.allowedFiles, ...vectors.allowedEnvPaths]) {
      for (const result of fileChecks(file)) {
        assert.deepStrictEqual(result, { decision: "allow" }, file);
      }
    }
  });

  await t.test(
    "denies destructive find payloads as destructive, not as a skill redirect",
    () => {
      for (const cmd of vectors.findBlockedCommands) {
        const result = shell(cmd);
        assert.strictEqual(result.decision, "deny", cmd);
        assert.notStrictEqual(result.rule, "skill-alternative", cmd);
      }
    },
  );

  await t.test(
    "redirects find to the codebase-search find-files.js script",
    () => {
      for (const cmd of vectors.findSkillCommands) {
        const result = shell(cmd);
        assert.strictEqual(result.rule, "skill-alternative", cmd);
        assert.strictEqual(result.skill, "codebase-search", cmd);
        assert.match(result.scripts, /find-files\.js/, cmd);
      }
    },
  );

  await t.test(
    "redirects commands that a repository skill replaces, naming the skill",
    () => {
      for (const [cmd, skill] of Object.entries(
        vectors.skillAlternativeCommands,
      )) {
        const result = shell(cmd);
        assert.strictEqual(result.rule, "skill-alternative", cmd);
        assert.strictEqual(result.skill, skill, cmd);
      }
    },
  );

  await t.test(
    "denies mutating commands of a skill as mutating, before the redirect",
    () => {
      for (const cmd of vectors.mutatingSkillCommands) {
        assert.strictEqual(shell(cmd).rule, "mutating-vcs", cmd);
      }
    },
  );

  await t.test("denies web fetches of GitHub pull requests and issues", () => {
    const fetch = (payload) =>
      evaluateRules(payload.tool_name, payload.tool_input, repoRoot);
    assertAll(vectors.blockedWebFetchPayloads, "deny", fetch);
    assertAll(vectors.allowedWebFetchPayloads, "allow", fetch);
  });
});
