#!/usr/bin/env node
import {
  getOctokit,
  getRepoDetails,
  isOptionLike,
  isPrUrl,
  parsePrUrl,
} from "./auth.js";
import { findPR } from "./find_pr.js";
import { replyComment } from "./reply-comment.js";
import { isMainModule } from "./is-main-module.js";

/**
 * Adds a general comment or replies to an inline comment on a pull request.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number} params.prNumber
 * @param {string|number} [params.commentId] - numeric ID or 'general' / '0'
 * @param {string} params.body
 * @returns {Promise<object>}
 */
export async function respondComment({
  octokit,
  owner,
  repo,
  prNumber,
  commentId,
  body,
}) {
  if (!body || !body.trim()) {
    throw new Error("Comment body cannot be empty.");
  }

  const isGeneral =
    !commentId ||
    commentId === "general" ||
    commentId === "0" ||
    commentId === 0;

  if (isGeneral) {
    const { data } = await octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    });
    return { type: "general_comment", data };
  }

  return replyComment({
    octokit,
    owner,
    repo,
    prNumber,
    commentId:
      typeof commentId === "string" && commentId.startsWith("PRRT_")
        ? commentId
        : parseInt(commentId, 10),
    body,
  });
}

/**
 * Parses command-line arguments for respond_comment.js flexibly.
 * Supports:
 * - [pr_target, comment_id, ...body]
 * - [pr_target, 'general', ...body]
 * - ['general', ...body]
 * - [pr_target, body] (a bare PR number followed by two or more body tokens is rejected as ambiguous;
 *   a single token after it is the body, because shell quoting is not visible in argv)
 * - [...body]
 * - [-p pr_target] [comment_id_or_general] [-m body]
 * Unknown options and options without a value return `{ error }`.
 * @param {Array<string>} args
 * A PR number that is not positive (e.g. '#0' or '-p 0') is an error.
 * `-p current` sets `pinCurrent`: the current branch must have an open PR, even for a thread reply.
 * A positional or default 'current' lets a PRRT_ thread reply proceed without a PR.
 * @returns {{prTarget?: string, commentId?: string|number, body?: string, pinCurrent?: boolean, error?: string}}
 */
export function parseRespondArgs(args) {
  const parsed = parseRespondArgsLoose(args);
  if (parsed.error) {
    return parsed;
  }
  if (/^#?0+$/.test(String(parsed.prTarget ?? "").trim())) {
    return { error: "The PR number must be a positive integer." };
  }
  // Same lookup the loose parser uses for -p/--pr, so both agree on which argument is the target
  const prIndex = (args || []).findIndex((a) => a === "-p" || a === "--pr");
  if (prIndex !== -1 && String(args[prIndex + 1]).trim() === "current") {
    parsed.pinCurrent = true;
  }
  return parsed;
}

/**
 * Positional parsing behind parseRespondArgs; the PR number is not range-checked here.
 * @param {Array<string>} args
 * @returns {{prTarget?: string, commentId?: string|number, body?: string, error?: string}}
 */
function parseRespondArgsLoose(args) {
  if (!args || args.length === 0) {
    return {};
  }

  const isUrl = (v) => isPrUrl(String(v || ""));
  const isNum = (v) => /^#?\d+$/.test(String(v || "").trim()) || isUrl(v);
  const toNum = (v) => {
    const parsed = parsePrUrl(String(v));
    if (parsed) {
      return parsed.number;
    }
    return parseInt(String(v).trim().replace(/^#/, ""), 10);
  };
  const isRef = (v) => isNum(v) || String(v || "").startsWith("PRRT_");
  const toRef = (v) =>
    String(v || "").startsWith("PRRT_") ? String(v).trim() : toNum(v);

  let prTarget = "current";
  let commentId = "general";
  let bodyTokens;

  let cleanArgs = [...args];
  let explicitBody = null;
  let explicitPr = null;

  const prIndex = cleanArgs.findIndex((a) => a === "-p" || a === "--pr");
  if (prIndex !== -1) {
    const rawPr = cleanArgs[prIndex + 1];
    if (rawPr === undefined || rawPr.trim() === "" || isOptionLike(rawPr)) {
      return { error: `Option '${cleanArgs[prIndex]}' requires a value.` };
    }
    explicitPr = rawPr.trim();
    cleanArgs.splice(prIndex, 2);
  }

  const mIndex = cleanArgs.findIndex((a) => a === "-m" || a === "--body");
  if (mIndex !== -1) {
    if (
      mIndex + 1 >= cleanArgs.length ||
      cleanArgs
        .slice(mIndex + 1)
        .join(" ")
        .trim() === ""
    ) {
      return { error: `Option '${cleanArgs[mIndex]}' requires a value.` };
    }
    explicitBody = cleanArgs.slice(mIndex + 1).join(" ");
    cleanArgs = cleanArgs.slice(0, mIndex);
  }

  // Never post a mistyped flag (e.g. '--dry-run') as comment text
  const unknown = cleanArgs.find((a) => isOptionLike(a));
  if (unknown) {
    return {
      error: `Unknown option: ${unknown}. Use -m for a body that starts with '-'.`,
    };
  }

  if (explicitPr !== null) {
    prTarget = explicitPr;
    const first = cleanArgs[0];
    if (first === "general" || first === "0") {
      bodyTokens = cleanArgs.slice(1);
    } else if (
      first !== undefined &&
      isRef(first) &&
      (cleanArgs.length >= 2 || explicitBody !== null)
    ) {
      commentId = toRef(first);
      bodyTokens = cleanArgs.slice(1);
    } else {
      bodyTokens = cleanArgs;
    }
    const body = (explicitBody || bodyTokens.join(" ")).trim();
    return { prTarget, commentId, body };
  }

  if (cleanArgs.length === 0) {
    return { prTarget, commentId, body: explicitBody || "" };
  }

  const first = cleanArgs[0];

  if (first === "general" || first === "0") {
    commentId = "general";
    bodyTokens = cleanArgs.slice(1);
  } else if (String(first || "").startsWith("PRRT_")) {
    commentId = String(first).trim();
    bodyTokens = cleanArgs.slice(1);
  } else if (first === "current") {
    prTarget = "current";
    if (
      cleanArgs.length >= 2 &&
      (cleanArgs[1] === "general" || isRef(cleanArgs[1]))
    ) {
      commentId = isRef(cleanArgs[1]) ? toRef(cleanArgs[1]) : "general";
      bodyTokens = cleanArgs.slice(2);
    } else {
      commentId = "general";
      bodyTokens = cleanArgs.slice(1);
    }
  } else if (isNum(first)) {
    if (
      cleanArgs.length >= 2 &&
      (cleanArgs[1] === "general" || isRef(cleanArgs[1]))
    ) {
      const second = cleanArgs[1];
      if (isUrl(first) && !isUrl(second)) {
        prTarget = first;
        commentId = isRef(second) ? toRef(second) : "general";
      } else if (isUrl(second) && !isUrl(first)) {
        prTarget = second;
        commentId = toNum(first);
      } else if (isNum(second) && toNum(first) > toNum(second)) {
        prTarget = String(toNum(second));
        commentId = toNum(first);
      } else {
        prTarget = first;
        commentId = isRef(second) ? toRef(second) : "general";
      }
      bodyTokens = cleanArgs.slice(2);
    } else {
      if (
        /^\d+$/.test(first.trim()) &&
        explicitBody === null &&
        cleanArgs.length >= 3
      ) {
        // '5 files changed' must not post 'files changed' on PR #5
        return {
          error:
            `Ambiguous arguments: '${first}' could be a PR number or part of the comment body. ` +
            `Quote the body, use '#${first.trim()}' or '-p ${first.trim()}' for the PR, or pass the body with -m.`,
        };
      }
      prTarget = first;
      commentId = "general";
      bodyTokens = cleanArgs.slice(1);
    }
  } else {
    if (
      cleanArgs.length >= 2 &&
      (cleanArgs[1] === "general" || isRef(cleanArgs[1]))
    ) {
      prTarget = first;
      commentId = isRef(cleanArgs[1]) ? toRef(cleanArgs[1]) : "general";
      bodyTokens = cleanArgs.slice(2);
    } else {
      prTarget = "current";
      commentId = "general";
      bodyTokens = cleanArgs;
    }
  }

  const body = (explicitBody || bodyTokens.join(" ")).trim();
  return { prTarget, commentId, body };
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: respond_comment.js [pr_number_or_current] [comment_id_or_general] "body"
   or: respond_comment.js [pr_number_or_current] [comment_id_or_general] -m "body"
   or: respond_comment.js -p <pr_target> [comment_id_or_general] -m "body"

Arguments:
  pr_number_or_current         PR number, URL, or 'current' (default: 'current')
  comment_id_or_general        Inline comment ID, GraphQL thread ID (PRRT_...), or 'general' (default: 'general')
  body                         Comment body text

Options:
  -p, --pr <pr_target>         Target PR number, URL, branch, or 'current' (unambiguous; '-p current'
                               requires an open PR for the current branch, even for a thread reply)
  -m, --body <text>            Specify comment body explicitly
  -h, --help                   Show this help message

Unknown options are rejected. A bare PR number followed by two or more unquoted words
(e.g. '5 files changed') is rejected as ambiguous: quote the body, write the PR as '#5', or use
-p / -m. A single argument after a bare number (e.g. '5 LGTM' or '5 "Looks good"') is posted on PR #5.
A PR URL must point at the target repository.

Environment Variables:
  GH_REPO / GITHUB_REPOSITORY  Target repository in 'owner/repo' format (overrides git remote detection)
  GITHUB_TOKEN / GH_TOKEN      GitHub authentication token (falls back to 'gh auth token')
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    process.exit(0);
  }

  const {
    prTarget,
    commentId,
    body,
    pinCurrent,
    error: parseError,
  } = parseRespondArgs(args);

  if (parseError) {
    console.error(`❌ Error: ${parseError}`);
    process.exit(1);
  }

  if (!body) {
    console.error(
      'Usage: respond_comment.js [pr_number_or_current] [comment_id_or_general] "body"',
    );
    process.exit(1);
  }

  const { owner, repo } = await getRepoDetails();
  const octokit = await getOctokit();

  let prNumber;
  try {
    const pr = await findPR({
      octokit,
      owner,
      repo,
      target: prTarget === "current" ? undefined : prTarget,
    });
    prNumber = pr.number;
  } catch (err) {
    // A thread reply does not need a PR number, but an explicit PR target (including '-p current')
    // that fails to resolve is an error
    if (
      pinCurrent ||
      !String(commentId).startsWith("PRRT_") ||
      prTarget !== "current"
    ) {
      console.error(`❌ Error: ${err.message}`);
      process.exit(1);
    }
  }

  try {
    const result = await respondComment({
      octokit,
      owner,
      repo,
      prNumber,
      commentId,
      body,
    });
    const targetDesc = prNumber
      ? `on PR #${prNumber}`
      : `to thread ${commentId}`;
    console.log(`✅ Successfully responded ${targetDesc} (${result.type}).`);
  } catch (err) {
    console.error(`❌ Error responding to PR comment: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
