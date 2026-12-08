#!/usr/bin/env node
import fs from "node:fs/promises";
import { getOctokit, getRepoDetails } from "./auth.js";
import { findPR } from "./find_pr.js";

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

  const hasFlags = args.some(
    (a) =>
      a === "-t" ||
      a === "--title" ||
      a === "-b" ||
      a === "--body" ||
      a === "-F" ||
      a === "--body-file" ||
      a === "-s" ||
      a === "--state" ||
      a.startsWith("-t=") ||
      a.startsWith("--title=") ||
      a.startsWith("-b=") ||
      a.startsWith("--body=") ||
      a.startsWith("-F=") ||
      a.startsWith("--body-file=") ||
      a.startsWith("-s=") ||
      a.startsWith("--state="),
  );

  if (hasFlags) {
    let prTarget = undefined;
    let title = undefined;
    let body = undefined;
    let bodyFile = undefined;
    let state = undefined;

    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === "-t" || a === "--title") {
        if (i + 1 < args.length) {
          title = args[++i];
        } else {
          return { error: `Option '${a}' requires a value.` };
        }
      } else if (a.startsWith("-t=") || a.startsWith("--title=")) {
        const val = a.slice(a.indexOf("=") + 1);
        if (!val) {
          const opt = a.slice(0, a.indexOf("="));
          return { error: `Option '${opt}' requires a value.` };
        }
        title = val;
      } else if (a === "-b" || a === "--body") {
        if (i + 1 < args.length) {
          body = args[++i];
        } else {
          return { error: `Option '${a}' requires a value.` };
        }
      } else if (a.startsWith("-b=") || a.startsWith("--body=")) {
        const val = a.slice(a.indexOf("=") + 1);
        if (!val) {
          const opt = a.slice(0, a.indexOf("="));
          return { error: `Option '${opt}' requires a value.` };
        }
        body = val;
      } else if (a === "-F" || a === "--body-file") {
        if (i + 1 < args.length) {
          bodyFile = args[++i];
        } else {
          return { error: `Option '${a}' requires a value.` };
        }
      } else if (a.startsWith("-F=") || a.startsWith("--body-file=")) {
        const val = a.slice(a.indexOf("=") + 1);
        if (!val) {
          const opt = a.slice(0, a.indexOf("="));
          return { error: `Option '${opt}' requires a value.` };
        }
        bodyFile = val;
      } else if (a === "-s" || a === "--state") {
        if (i + 1 < args.length) {
          state = args[++i];
        } else {
          return { error: `Option '${a}' requires a value.` };
        }
      } else if (a.startsWith("-s=") || a.startsWith("--state=")) {
        const val = a.slice(a.indexOf("=") + 1);
        if (!val) {
          const opt = a.slice(0, a.indexOf("="));
          return { error: `Option '${opt}' requires a value.` };
        }
        state = val;
      } else if (!prTarget && !a.startsWith("-")) {
        prTarget = a;
      }
    }
    const result = { prTarget: prTarget || "current", title, body };
    if (bodyFile !== undefined) {
      result.bodyFile = bodyFile;
    }
    if (state !== undefined) {
      result.state = state;
    }
    return result;
  }

  const isNum = (v) =>
    /^#?\d+$/.test(String(v || "").trim()) ||
    /\/pull\/(\d+)/.test(String(v || ""));

  if (args.length === 1) {
    return { prTarget: "current", title: args[0], body: undefined };
  }

  if (args.length === 2) {
    if (args[0] === "current" || isNum(args[0])) {
      return { prTarget: args[0], title: args[1], body: undefined };
    }
    return { prTarget: "current", title: args[0], body: args[1] };
  }

  return {
    prTarget: args[0],
    title: args[1],
    body: args.slice(2).join(" "),
  };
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

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""))
) {
  main();
}
