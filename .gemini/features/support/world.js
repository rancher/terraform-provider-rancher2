import {
  After,
  Before,
  setDefaultTimeout,
  setWorldConstructor,
} from "@cucumber/cucumber";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Shared state for the .gemini behavior specs. Every scenario works in its own temporary Git
 * repository and drives the platform from outside, through its command lines, so the specs keep
 * working when a tool changes language.
 */

/** The .gemini directory under test. */
export const PLATFORM_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/** The repository that contains the platform, used as the sync source. */
export const SOURCE_REPO = path.dirname(PLATFORM_DIR);

setDefaultTimeout(180_000);

/** Git identity and settings for commits in scenario repositories, independent of user config. */
const GIT_ENV = Object.freeze({
  GIT_AUTHOR_NAME: "Spec Runner",
  GIT_AUTHOR_EMAIL: "spec-runner@example.invalid",
  GIT_COMMITTER_NAME: "Spec Runner",
  GIT_COMMITTER_EMAIL: "spec-runner@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
});

export class PlatformWorld {
  constructor({ parameters }) {
    /** World parameters from the cucumber profile. */
    this.parameters = parameters;
    /** @type {string | undefined} */
    this.repo = undefined;
    /** @type {{ code: number | null, stdout: string, stderr: string, command: string } | undefined} */
    this.result = undefined;
    /** @type {string[]} */
    this.tempDirs = [];
  }

  /** Creates a temporary directory that is removed after the scenario. */
  tempDir(prefix) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    this.tempDirs.push(dir);
    return dir;
  }

  /** Creates an empty Git repository and makes it the scenario's repository. */
  initRepo() {
    this.repo = this.tempDir("gemini-spec-repo-");
    this.git("init", "-q", "-b", "main");
    return this.repo;
  }

  /** Runs git in the scenario repository and fails the step if it fails. */
  git(...args) {
    const result = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: this.repo,
      encoding: "utf8",
      env: { ...process.env, ...GIT_ENV },
    });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout;
  }

  /** Writes a file in the scenario repository, creating its directories. */
  writeFile(rel, content) {
    const file = path.join(this.repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  /** Writes and commits a file in the scenario repository. */
  commitFile(rel, content) {
    this.writeFile(rel, content);
    this.git("add", "--", rel);
    this.git("commit", "-q", "-m", `add ${rel}`);
  }

  /** Runs a command, with optional stdin `input`, and records its result for the Then steps. */
  run(command, args, { cwd = this.repo, env = {}, input } = {}) {
    const result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...GIT_ENV, NO_COLOR: "1", ...env },
      input,
      timeout: 170_000,
    });
    if (result.error) {
      throw result.error;
    }
    this.result = {
      code: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      command: [command, ...args].join(" "),
    };
    return this.result;
  }

  /** Describes the last command for assertion messages. */
  describeResult() {
    const r = this.result;
    return r
      ? `${r.command}\nexit ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`
      : "no command was run";
  }
}

setWorldConstructor(PlatformWorld);

/**
 * Reports whether a scenario documents a defect: tagged `@known-issue` or `@known-issue:<id>`,
 * directly or through its Rule or Feature. Tag expressions cannot match the id'd form.
 * @param {readonly { name: string }[]} tags
 */
export function isKnownIssue(tags) {
  return tags.some(
    (tag) =>
      tag.name === "@known-issue" || tag.name.startsWith("@known-issue:"),
  );
}

/**
 * Known-issue scenarios are skipped by default and are the only ones run by the `known` profile
 * (world parameter `knownIssues: "only"`), so the defects stay documented without failing the run.
 */
Before(function selectKnownIssues({ pickle }) {
  const only = this.parameters.knownIssues === "only";
  return isKnownIssue(pickle.tags) === only ? undefined : "skipped";
});

After(function cleanUp() {
  for (const dir of this.tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
