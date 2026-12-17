#!/usr/bin/env node
import fs from "node:fs/promises";
import {
  getOctokit,
  getRepoDetails,
  isOptionLike,
  isPrUrl,
  parsePrTarget,
} from "./auth.js";
import { findPR } from "./find_pr.js";
import { isMainModule } from "./is-main-module.js";

/**
 * Updates a pull request's title, body, and/or state.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number} params.prNumber
 * @param {string} [params.title]
 * @param {string} [params.body]
 * @param {string} [params.state] - 'open' or 'closed'
 * @returns {Promise<object>}
 */
export async function updatePR({
  octokit,
  owner,
  repo,
  prNumber,
  title,
  body,
  state,
}) {
  const updatePayload = {
    owner,
    repo,
    pull_number: prNumber,
  };

  let hasUpdate = false;
  if (title !== undefined && title !== null && title !== "") {
    updatePayload.title = title;
    hasUpdate = true;
  }
  if (body !== undefined && body !== null && body !== "") {
    updatePayload.body = body;
    hasUpdate = true;
  }
  if (state !== undefined && state !== null && state !== "") {
    updatePayload.state = state;
    hasUpdate = true;
  }

  if (!hasUpdate) {
    throw new Error("No title or body updates provided.");
  }

  const { data } = await octokit.rest.pulls.update(updatePayload);
  return data;
}

/**
 * Parses command-line arguments for update_pr.js flexibly.
 * Supports:
 * - [pr_target, title, body]
 * - [pr_target, title]
 * - [title, body]
 * - [title]
 * - [--title title] [--body body] [--body-file path] [--state open|closed] [pr_target]
 * - [-t title] [-b body] [-F path] [-s open|closed] [pr_target]
 * @param {Array<string>} args
 * @returns {{prTarget?: string, title?: string, body?: string, bodyFile?: string, state?: string}}
 */
export function parseUpdateArgs(args) {
  if (!args || args.length === 0) {
    return {};
  }

  const optionKeys = {
    "-t": "title",
    "--title": "title",
    "-b": "body",
    "--body": "body",
    "-F": "bodyFile",
    "--body-file": "bodyFile",
    "-s": "state",
    "--state": "state",
  };
  const optionName = (a) => (a.includes("=") ? a.slice(0, a.indexOf("=")) : a);

  // Any option-like argument that is not a known flag is a typo (e.g. '--titel'); never post it as PR text.
  const unknown = args.find(
    (a) => isOptionLike(a) && !Object.hasOwn(optionKeys, optionName(a)),
  );
  if (unknown) {
    return { error: `Unknown option: ${optionName(unknown)}` };
  }

  const hasFlags = args.some((a) => Object.hasOwn(optionKeys, optionName(a)));

  if (hasFlags) {
    const values = {};
    let prTarget = undefined;

    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const opt = optionName(a);
      if (Object.hasOwn(optionKeys, opt)) {
        let val;
        if (a.includes("=")) {
          val = a.slice(a.indexOf("=") + 1);
        } else if (i + 1 < args.length && !isOptionLike(args[i + 1])) {
          val = args[++i];
        }
        if (val === undefined || val === "") {
          return { error: `Option '${opt}' requires a value.` };
        }
        values[optionKeys[opt]] = val;
      } else if (prTarget === undefined) {
        prTarget = a;
      } else {
        return { error: `Unexpected argument: ${a}` };
      }
    }

    if (
      values.state !== undefined &&
      values.state !== "open" &&
      values.state !== "closed"
    ) {
      return {
        error: `Invalid state '${values.state}'. Expected 'open' or 'closed'.`,
      };
    }
    const targetError = validateUpdateTarget(prTarget);
    if (targetError) {
      return { error: targetError };
    }

    const result = {
      prTarget: prTarget || "current",
      title: values.title,
      body: values.body,
    };
    if (values.bodyFile !== undefined) {
      result.bodyFile = values.bodyFile;
    }
    if (values.state !== undefined) {
      result.state = values.state;
    }
    return result;
  }

  const isNum = (v) =>
    /^#?\d+$/.test(String(v || "").trim()) || isPrUrl(String(v || ""));

  if (args.length === 1) {
    return { prTarget: "current", title: args[0], body: undefined };
  }

  if (args.length === 2) {
    if (args[0] === "current" || isNum(args[0])) {
      const targetError = validateUpdateTarget(args[0]);
      return targetError
        ? { error: targetError }
        : { prTarget: args[0], title: args[1], body: undefined };
    }
    return { prTarget: "current", title: args[0], body: args[1] };
  }

  const targetError = validateUpdateTarget(args[0]);
  if (targetError) {
    return { error: targetError };
  }
  return {
    prTarget: args[0],
    title: args[1],
    body: args.slice(2).join(" "),
  };
}

/**
 * Validates an update_pr target: 'current', a PR number ('42' or '#42'), a PR URL, or a branch name.
 * @param {string|undefined} target - Candidate PR target
 * @returns {string|null} An error message, or null when the target is acceptable
 */
function validateUpdateTarget(target) {
  if (target === undefined || target === "current" || isPrUrl(target)) {
    return null;
  }
  if (/^#?\d+$/.test(target.trim())) {
    try {
      parsePrTarget(target);
      return null;
    } catch (err) {
      return err.message;
    }
  }
  if (
    target.trim() === "" ||
    /^https?:\/\//i.test(target) ||
    /\s/.test(target.trim())
  ) {
    return `Invalid PR target '${target}'. Expected a PR number, PR URL, branch name, or 'current'.`;
  }
  return null;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: update_pr.js [pr_number_or_current] <title> [body]
   or: update_pr.js [pr_number_or_current] [--title title] [--body body] [--body-file path] [--state open|closed]

Arguments:
  pr_number_or_current         PR number, URL, or 'current' (default: 'current')
  title                        New PR title
  body                         New PR body text

Options:
  -t, --title <text>           Set the pull request title
  -b, --body <text>            Set the pull request body
  -F, --body-file <path>       Read pull request body from file
  -s, --state <open|closed>    Update pull request state ('open' or 'closed')
  -h, --help                   Show this help message

Unknown options (e.g. a mistyped '--titel') are rejected instead of being written to the PR.
A value that starts with '-' must use the '=' form (e.g. --title='-x: fix').

Environment Variables:
  GH_REPO / GITHUB_REPOSITORY  Target repository in 'owner/repo' format (overrides git remote detection)
  GITHUB_TOKEN / GH_TOKEN      GitHub authentication token (falls back to 'gh auth token')
`);
}

/**
 * CLI execution handler for update_pr.js.
 * @param {Array<string>} [args]
 * @param {object} [deps]
 * @returns {Promise<{exitCode: number, updated?: object, error?: Error}>}
 */
export async function runCli(args = process.argv.slice(2), deps = {}) {
  const log = deps.log || console.log;
  const error = deps.error || console.error;
  const readFile = deps.readFile || fs.readFile;
  const getRepo = deps.getRepoDetails || getRepoDetails;
  const getClient = deps.getOctokit || getOctokit;
  const findPRFn = deps.findPR || findPR;
  const updatePRFn = deps.updatePR || updatePR;

  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    return { exitCode: 0 };
  }

  const parsed = parseUpdateArgs(args);
  if (parsed.error) {
    error(`❌ Error: ${parsed.error}`);
    return { exitCode: 1, error: new Error(parsed.error) };
  }
  const { prTarget, title, bodyFile, state } = parsed;
  let body = parsed.body;

  if (bodyFile && body === undefined) {
    try {
      body = await readFile(bodyFile, "utf8");
    } catch (err) {
      error(`❌ Error reading body file '${bodyFile}': ${err.message}`);
      return { exitCode: 1, error: err };
    }
  }

  if (title === undefined && body === undefined && state === undefined) {
    error(
      "Usage: update_pr.js [pr_number_or_current] <title_or_empty> [body_or_empty]",
    );
    error(
      "   or: update_pr.js [pr_number_or_current] [--title title] [--body body] [--body-file path] [--state open|closed]",
    );
    return { exitCode: 1, error: new Error("Missing update parameters") };
  }

  const { owner, repo } = await getRepo();
  const octokit = await getClient();

  let prNumber;
  try {
    const pr = await findPRFn({
      octokit,
      owner,
      repo,
      target: prTarget === "current" ? undefined : prTarget,
    });
    prNumber = pr.number;
  } catch (err) {
    error(`❌ Error: ${err.message}`);
    return { exitCode: 1, error: err };
  }

  try {
    const updated = await updatePRFn({
      octokit,
      owner,
      repo,
      prNumber,
      title,
      body,
      state,
    });
    log(
      `✅ Successfully updated PR #${updated.number}: "${updated.title}" (State: ${updated.state})`,
    );
    return { exitCode: 0, updated };
  } catch (err) {
    error(`❌ Error updating PR: ${err.message}`);
    return { exitCode: 1, error: err };
  }
}

async function main() {
  const res = await runCli(process.argv.slice(2));
  if (res.exitCode !== 0) {
    process.exit(res.exitCode);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
