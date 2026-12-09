#!/usr/bin/env node
import {
  assertPrUrlRepo,
  getCurrentPRNumber,
  getOctokit,
  getRepoDetails,
  isOptionLike,
  isPrUrl,
  parsePrUrl,
} from "./auth.js";
import { findPR } from "./find_pr.js";
import { isMainModule } from "./is-main-module.js";

const ADD_THREAD_REPLY_MUTATION = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $threadId, body: $body}) {
    comment {
      id
      databaseId
      body
    }
  }
}
`;

/**
 * Replies directly to an inline review comment, GraphQL review thread, or issue comment.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number} [params.prNumber]
 * @param {number|string} params.commentId - Numeric comment ID or GraphQL Thread ID (PRRT_...)
 * @param {string} params.body
 * @returns {Promise<object>}
 */
export async function replyComment({
  octokit,
  owner,
  repo,
  prNumber,
  commentId,
  body,
}) {
  if (!commentId) {
    throw new Error("Missing comment ID.");
  }
  if (!body || !body.trim()) {
    throw new Error("Reply body cannot be empty.");
  }

  // If a GraphQL review thread ID is provided (e.g. PRRT_...), use addPullRequestReviewThreadReply mutation
  if (typeof commentId === "string" && commentId.startsWith("PRRT_")) {
    const response = await octokit.graphql(ADD_THREAD_REPLY_MUTATION, {
      threadId: commentId,
      body,
    });
    const created =
      response.resolveReviewThread?.thread ||
      response.addPullRequestReviewThreadReply?.comment;
    return { type: "thread_reply", data: created };
  }

  const numericCommentId =
    typeof commentId === "string"
      ? parseInt(commentId.replace(/^#/, ""), 10)
      : commentId;
  let targetPrNumber = prNumber;

  if (
    !targetPrNumber &&
    owner &&
    repo &&
    octokit.rest?.pulls?.getReviewComment
  ) {
    try {
      const { data: comment } = await octokit.rest.pulls.getReviewComment({
        owner,
        repo,
        comment_id: numericCommentId,
      });
      if (comment.pull_request_url) {
        const parts = comment.pull_request_url.split("/");
        const extractedPr = parseInt(parts[parts.length - 1], 10);
        if (!isNaN(extractedPr)) {
          targetPrNumber = extractedPr;
        }
      }
    } catch {
      if (octokit.rest?.issues?.getComment) {
        try {
          const { data: issueComment } = await octokit.rest.issues.getComment({
            owner,
            repo,
            comment_id: numericCommentId,
          });
          if (issueComment.issue_url) {
            const parts = issueComment.issue_url.split("/");
            const extractedPr = parseInt(parts[parts.length - 1], 10);
            if (!isNaN(extractedPr)) {
              targetPrNumber = extractedPr;
            }
          }
        } catch {
          // Proceed to normal flow if lookup fails
        }
      }
    }
  }

  try {
    // Attempt reply to inline review comment thread
    const { data } = await octokit.rest.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: targetPrNumber,
      comment_id: numericCommentId,
      body,
    });
    return { type: "review_reply", data };
  } catch (err) {
    // If not a review comment (404 Not Found), verify if it is an issue comment
    if (err.status === 404) {
      try {
        await octokit.rest.issues.getComment({
          owner,
          repo,
          comment_id: numericCommentId,
        });

        const { data } = await octokit.rest.issues.createComment({
          owner,
          repo,
          issue_number: targetPrNumber,
          body: `> In reply to comment #${numericCommentId}\n\n${body}`,
        });
        return { type: "issue_reply", data };
      } catch {
        // Not a valid issue comment either; throw the original error
        throw err;
      }
    }
    throw err;
  }
}

/**
 * Parses command-line arguments for reply-comment.js flexibly.
 * Supports:
 * - [comment_id, body]
 * - [comment_id, ...body_tokens]
 * - [pr_number, comment_id, ...body_tokens]
 * - [comment_id, ...body_tokens, pr_target] where pr_target is '#N', a PR URL, or 'current'
 *   (a trailing bare number stays in the body: 'Fixed in PR 42')
 * - [-p pr_target] [comment_id] [-m body]
 * Unknown options and options without a value return `{ error }`. When the PR comes from a URL,
 * `prUrl` is returned so the caller can check that the URL belongs to the target repository.
 * @param {Array<string>} args
 * An explicit PR number that is not positive (e.g. '#0' or '-p 0') is an error: a falsy number would
 * otherwise fall through to comment-owner or current-branch lookup and post to an unrelated PR.
 * `-p current` sets `pinCurrent` so the caller uses the current branch PR instead of the comment
 * owner; a positional 'current' is the default, which prefers the PR that owns the comment.
 * @returns {{commentId?: number|string, body?: string, prNumber?: number, prTarget?: string, prUrl?: string,
 *   pinCurrent?: boolean, error?: string}}
 */
export function parseReplyArgs(args) {
  const parsed = parseReplyArgsLoose(args);
  if (parsed.error) {
    return parsed;
  }
  if (
    parsed.prNumber !== undefined &&
    !(Number.isSafeInteger(parsed.prNumber) && parsed.prNumber > 0)
  ) {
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
 * Positional parsing behind parseReplyArgs; the PR number is not range-checked here.
 * @param {Array<string>} args
 * @returns {{commentId?: number|string, body?: string, prNumber?: number, prTarget?: string, prUrl?: string,
 *   error?: string}}
 */
function parseReplyArgsLoose(args) {
  if (!args || args.length < 2) {
    return {};
  }

  let prNumber;
  let prTarget;
  let commentId;
  let body;

  let prUrl;
  const isUrl = (v) => isPrUrl(String(v || ""));
  const isNum = (v) => /^#?\d+$/.test(String(v || "").trim()) || isUrl(v);
  const toNum = (v) => {
    const parsed = parsePrUrl(String(v));
    if (parsed) {
      prUrl = String(v).trim();
      return parsed.number;
    }
    return parseInt(String(v).trim().replace(/^#/, ""), 10);
  };
  const isRef = (v) => isNum(v) || String(v || "").startsWith("PRRT_");
  const toRef = (v) =>
    String(v || "").startsWith("PRRT_") ? String(v).trim() : toNum(v);
  // Only an explicit form marks a trailing argument as the PR; a bare trailing number is body text
  const isExplicitPr = (v) =>
    /^#\d+$/.test(String(v || "").trim()) || isUrl(v) || v === "current";

  let cleanArgs = [...args];
  let explicitBody = null;

  const prIndex = cleanArgs.findIndex((a) => a === "-p" || a === "--pr");
  if (prIndex !== -1) {
    const rawPr = cleanArgs[prIndex + 1];
    if (rawPr === undefined || rawPr.trim() === "" || isOptionLike(rawPr)) {
      return { error: `Option '${cleanArgs[prIndex]}' requires a value.` };
    }
    prTarget = rawPr;
    prNumber = isNum(rawPr) ? toNum(rawPr) : undefined;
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

  // Never post a mistyped flag (e.g. '--dry-run') as reply text
  const unknown = cleanArgs.find((a) => isOptionLike(a));
  if (unknown) {
    return {
      error: `Unknown option: ${unknown}. Use -m for a body that starts with '-'.`,
    };
  }

  if (explicitBody !== null) {
    body = explicitBody;
    if (cleanArgs.length === 1 && isRef(cleanArgs[0])) {
      commentId = toRef(cleanArgs[0]);
    } else if (cleanArgs.length >= 2) {
      const c0 = cleanArgs[0];
      const c1 = cleanArgs[1];
      if (c0 === "current" && isRef(c1)) {
        commentId = toRef(c1);
      } else if (isRef(c0) && c1 === "current") {
        commentId = toRef(c0);
      } else if (isNum(c0) && isNum(c1)) {
        const n0 = toNum(c0);
        const n1 = toNum(c1);
        if (isUrl(c0) && !isUrl(c1)) {
          prNumber = n0;
          commentId = n1;
        } else if (isUrl(c1) && !isUrl(c0)) {
          prNumber = n1;
          commentId = n0;
        } else if (n0 > n1) {
          commentId = n0;
          prNumber = n1;
        } else {
          prNumber = n0;
          commentId = n1;
        }
      } else if (String(c0).startsWith("PRRT_")) {
        commentId = String(c0).trim();
        prNumber = isNum(c1) ? toNum(c1) : undefined;
      } else if (String(c1).startsWith("PRRT_")) {
        commentId = String(c1).trim();
        prNumber = isNum(c0) ? toNum(c0) : undefined;
      } else if (!isRef(c0) && isRef(c1)) {
        prTarget = c0;
        commentId = toRef(c1);
        prNumber = isNum(c0) ? toNum(c0) : undefined;
      } else if (isRef(c0)) {
        commentId = toRef(c0);
        prNumber = isNum(c1) ? toNum(c1) : undefined;
      }
    }
    const res = { prNumber, commentId, body };
    if (prTarget !== undefined && !isNum(prTarget) && prTarget !== "current") {
      res.prTarget = prTarget;
    }
    if (prUrl !== undefined) {
      res.prUrl = prUrl;
    }
    return res;
  }

  if (cleanArgs.length === 2) {
    if (isRef(cleanArgs[0])) {
      commentId = toRef(cleanArgs[0]);
      body = cleanArgs[1];
    }
  } else if (cleanArgs.length >= 3) {
    const arg0 = cleanArgs[0];
    const arg1 = cleanArgs[1];
    const lastArg = cleanArgs[cleanArgs.length - 1];

    if (
      String(arg0).startsWith("PRRT_") &&
      (isNum(arg1) || arg1 === "current")
    ) {
      commentId = String(arg0).trim();
      prNumber = arg1 === "current" ? undefined : toNum(arg1);
      body = cleanArgs.slice(2).join(" ");
    } else if (
      String(arg1).startsWith("PRRT_") &&
      (isNum(arg0) || arg0 === "current")
    ) {
      commentId = String(arg1).trim();
      prNumber = arg0 === "current" ? undefined : toNum(arg0);
      body = cleanArgs.slice(2).join(" ");
    } else if (isRef(arg0) && arg1 === "current") {
      commentId = toRef(arg0);
      prNumber = undefined;
      body = cleanArgs.slice(2).join(" ");
    } else if (arg0 === "current" && isRef(arg1)) {
      commentId = toRef(arg1);
      prNumber = undefined;
      body = cleanArgs.slice(2).join(" ");
    } else if (
      isRef(arg0) &&
      String(arg1).startsWith("#") &&
      !String(arg0).startsWith("#")
    ) {
      commentId = toRef(arg0);
      prNumber = toNum(arg1);
      body = cleanArgs.slice(2).join(" ");
    } else if (
      String(arg0).startsWith("#") &&
      !String(arg1).startsWith("#") &&
      isRef(arg1)
    ) {
      prNumber = toNum(arg0);
      commentId = toRef(arg1);
      body = cleanArgs.slice(2).join(" ");
    } else if (isNum(arg0) && isNum(arg1)) {
      const n0 = toNum(arg0);
      const n1 = toNum(arg1);
      if (isUrl(arg0) && !isUrl(arg1)) {
        prNumber = n0;
        commentId = n1;
      } else if (isUrl(arg1) && !isUrl(arg0)) {
        prNumber = n1;
        commentId = n0;
      } else if (n0 > n1) {
        commentId = n0;
        prNumber = n1;
      } else {
        prNumber = n0;
        commentId = n1;
      }
      body = cleanArgs.slice(2).join(" ");
    } else if (!isRef(arg0) && isRef(arg1)) {
      prTarget = arg0;
      commentId = toRef(arg1);
      prNumber = isNum(arg0) ? toNum(arg0) : undefined;
      body = cleanArgs.slice(2).join(" ");
    } else if (isRef(arg0) && isExplicitPr(lastArg)) {
      commentId = toRef(arg0);
      body = cleanArgs.slice(1, -1).join(" ");
      prNumber = lastArg === "current" ? undefined : toNum(lastArg);
    } else if (isRef(arg0)) {
      commentId = toRef(arg0);
      body = cleanArgs.slice(1).join(" ");
    }
  }

  const res = { prNumber, commentId, body };
  if (prTarget !== undefined && !isNum(prTarget) && prTarget !== "current") {
    res.prTarget = prTarget;
  }
  if (prUrl !== undefined) {
    res.prUrl = prUrl;
  }
  return res;
}

/**
 * Resolves the PR that owns a review comment or issue comment.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|string} params.commentId - Numeric comment ID (optionally '#'-prefixed)
 * @returns {Promise<number|undefined>} The PR number, or undefined when the comment cannot be found
 */
export async function lookupCommentPrNumber({
  octokit,
  owner,
  repo,
  commentId,
}) {
  const numericCommentId =
    typeof commentId === "string"
      ? parseInt(commentId.replace(/^#/, ""), 10)
      : commentId;
  if (!numericCommentId || isNaN(numericCommentId)) {
    return undefined;
  }
  const prFromUrl = (url) => {
    const extracted = parseInt(
      String(url || "")
        .split("/")
        .pop(),
      10,
    );
    return isNaN(extracted) ? undefined : extracted;
  };
  try {
    const { data: comment } = await octokit.rest.pulls.getReviewComment({
      owner,
      repo,
      comment_id: numericCommentId,
    });
    return prFromUrl(comment.pull_request_url);
  } catch {
    try {
      const { data: issueComment } = await octokit.rest.issues.getComment({
        owner,
        repo,
        comment_id: numericCommentId,
      });
      return prFromUrl(issueComment.issue_url);
    } catch {
      return undefined;
    }
  }
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: reply-comment.js <comment_id_or_thread_id> <body> [#pr_number|pr_url|current]
   or: reply-comment.js [pr_number_or_current] <comment_id_or_thread_id> <body>
   or: reply-comment.js <comment_id_or_thread_id> -m <body>

Arguments:
  comment_id_or_thread_id      Numeric review comment ID or GraphQL Thread ID (PRRT_...)
  body                         Reply body text
  pr_number_or_current         PR number, URL, or 'current' (default: 'current'). A trailing PR must be
                               written as '#N', a URL, or 'current'; a trailing bare number is body text.

Options:
  -p, --pr <pr_target>         Target PR number, URL, branch, or 'current' (unambiguous; '-p current'
                               uses the current branch PR instead of the PR that owns the comment)
  -m, --body <text>            Specify reply body explicitly
  -h, --help                   Show this help message

Unknown options are rejected. A PR URL must point at the target repository.
If an explicit PR target cannot be resolved, the script fails instead of guessing.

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
    prNumber: parsedPr,
    prTarget,
    prUrl,
    pinCurrent,
    commentId,
    body,
    error: parseError,
  } = parseReplyArgs(args);
  let prNumber = parsedPr;

  if (parseError) {
    console.error(`❌ Error: ${parseError}`);
    process.exit(1);
  }

  if (!commentId || !body) {
    console.error(
      "Usage: reply-comment.js <comment_id_or_thread_id> <body> [#pr_number|pr_url|current]",
    );
    console.error(
      "   or: reply-comment.js [pr_number_or_current] <comment_id_or_thread_id> <body>",
    );
    process.exit(1);
  }

  const { owner, repo } = await getRepoDetails();
  const octokit = await getOctokit();

  try {
    if (prUrl) {
      assertPrUrlRepo(prUrl, owner, repo);
    }
    if (pinCurrent) {
      // An explicit '-p current' pins the current branch PR; never redirect to the comment's owner
      prNumber = await getCurrentPRNumber(octokit, { owner, repo });
      if (!prNumber) {
        throw new Error(
          "No open PR found for the current branch ('-p current').",
        );
      }
    } else if (
      (!prNumber || isNaN(prNumber)) &&
      prTarget &&
      prTarget !== "current"
    ) {
      // An explicit PR target that cannot be resolved is an error, never a silent fallback
      const pr = await findPR({ octokit, owner, repo, target: prTarget });
      prNumber = pr?.number;
    }
  } catch (err) {
    console.error(`❌ Error: ${err.message}`);
    process.exit(1);
  }

  if (
    (!prNumber || isNaN(prNumber)) &&
    !String(commentId).startsWith("PRRT_")
  ) {
    // Prefer the PR that owns the comment over the current branch PR
    prNumber = await lookupCommentPrNumber({ octokit, owner, repo, commentId });
    if (!prNumber) {
      prNumber = await getCurrentPRNumber(octokit, { owner, repo });
    }
  }

  if (!prNumber && !String(commentId).startsWith("PRRT_")) {
    console.error("❌ Error: Could not determine target PR number.");
    process.exit(1);
  }

  try {
    const result = await replyComment({
      octokit,
      owner,
      repo,
      prNumber,
      commentId,
      body,
    });
    const targetDesc = String(commentId).startsWith("PRRT_")
      ? `thread ${commentId}`
      : `comment #${commentId} on PR #${prNumber}`;
    console.log(`✅ Successfully replied to ${targetDesc} (${result.type}).`);
  } catch (err) {
    console.error(`❌ Error replying to comment: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
