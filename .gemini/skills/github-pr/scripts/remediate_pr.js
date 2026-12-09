#!/usr/bin/env node
import {
  getCurrentPRNumber,
  getOctokit,
  getRepoDetails,
  isOptionLike,
  parsePrTarget,
} from "./auth.js";
import { hideResolvedCopilotReviews } from "./hide_copilot_review.js";
import { readComments } from "./read_comments.js";
import { replyComment } from "./reply-comment.js";
import { resolveThread } from "./resolve_comment.js";

const WINDOWS_PATTERNS = [
  /\bpowershell\b/i,
  /\bcmd\.exe\b/i,
  /\bwindows\b/i,
  /\bwin32\b/i,
  /\.(?:bat|cmd|ps1)\b/i,
  /backslash[\s\S]{0,100}path/i,
  /drive\s+letter/i,
  /[a-zA-Z]:\\/i,
];

/**
 * Checks whether a comment body pertains to Windows-specific compatibility.
 * Per repository standards, POSIX (Nix/Darwin/Linux) is the exclusive target environment.
 * @param {string} text
 * @returns {boolean}
 */
export function isWindowsComment(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return false;
  }
  return WINDOWS_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Normalizes raw review threads from readComments into a standardized format.
 * @param {Array<object>} rawThreads
 * @returns {Array<object>}
 */
export function normalizeThreads(rawThreads = []) {
  if (!Array.isArray(rawThreads)) {
    return [];
  }

  return rawThreads
    .map((thread) => {
      const comments = Array.isArray(thread?.comments?.nodes)
        ? thread.comments.nodes
        : [];
      const first = comments[0] || {};
      const threadId =
        thread?.id || (first.databaseId ? String(first.databaseId) : null);

      return {
        threadId,
        isResolved: Boolean(thread?.isResolved),
        path: first.path || "unknown",
        line: first.line ?? first.originalLine ?? null,
        author: first.author?.login || "unknown",
        body: first.body || "",
        comments: comments.map((c) => ({
          id: c.databaseId,
          author: c.author?.login || "ghost",
          body: c.body || "",
          path: c.path,
          line: c.line ?? c.originalLine ?? null,
        })),
      };
    })
    .filter((t) => Boolean(t.threadId) && t.comments.length > 0);
}

/**
 * Filters normalized threads into actionable and ignored categories.
 * @param {Array<object>} threads
 * @returns {{actionable: Array<object>, ignored: Array<object>}}
 */
export function filterActionable(threads = []) {
  const actionable = [];
  const ignored = [];

  for (const t of threads) {
    if (t.isResolved) {
      ignored.push({ ...t, reason: "Thread is already resolved on GitHub." });
      continue;
    }

    const isWindows =
      isWindowsComment(t.body) ||
      (Array.isArray(t.comments) &&
        t.comments.some((c) => isWindowsComment(c.body)));

    if (isWindows) {
      ignored.push({
        ...t,
        reason: "Windows-specific comment (POSIX target only).",
      });
      continue;
    }

    actionable.push(t);
  }

  return { actionable, ignored };
}

/**
 * Groups items into cycles of specified size (default: 2 items per cycle).
 * @param {Array<object>} items
 * @param {number} [size=2]
 * @returns {Array<Array<object>>}
 */
export function chunkCycles(items = [], size = 2) {
  const validSize = Math.max(1, Math.floor(Number(size)) || 2);
  const cycles = [];
  for (let i = 0; i < items.length; i += validSize) {
    cycles.push(items.slice(i, i + validSize));
  }
  return cycles;
}

/**
 * Posts a reply and resolves a review thread in one composite operation.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {string|number} params.threadId
 * @param {string|number} params.prNumber
 * @param {string} params.message
 * @returns {Promise<{replied: boolean, resolved: boolean}>}
 */
export async function closeThread({
  octokit,
  owner,
  repo,
  threadId,
  prNumber,
  message,
}) {
  if (!threadId) {
    throw new Error("Thread ID is required.");
  }
  if (!message || !message.trim()) {
    throw new Error("Reply message is required.");
  }

  await replyComment({
    octokit,
    owner,
    repo,
    prNumber,
    commentId: threadId,
    body: message.trim(),
  });

  await resolveThread({
    octokit,
    owner,
    repo,
    prNumber,
    threadId,
  });

  return { replied: true, resolved: true };
}

/**
 * Parses CLI arguments for remediate_pr.js.
 * @param {Array<string>} args
 * @returns {{
 *   prTarget?: string,
 *   json?: boolean,
 *   close?: string,
 *   message?: string,
 *   help?: boolean,
 *   error?: string
 * }}
 */
export function parseRemediateArgs(args = []) {
  if (!args || args.length === 0) {
    return { prTarget: "current" };
  }

  const result = { prTarget: "current" };
  let targetSeen = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];

    if (a === "-h" || a === "--help") {
      result.help = true;
    } else if (a === "--json") {
      result.json = true;
    } else if (a === "--close" || a === "-c") {
      const val = args[i + 1];
      if (val === undefined || !val.trim() || val.startsWith("-")) {
        return { error: `Option '${a}' requires a thread ID value.` };
      }
      result.close = val;
      i++;
    } else if (a.startsWith("--close=") || a.startsWith("-c=")) {
      const val = a.slice(a.indexOf("=") + 1);
      if (!val.trim() || val.startsWith("-")) {
        return {
          error: `Option '${a.slice(0, a.indexOf("="))}' requires a thread ID value.`,
        };
      }
      result.close = val;
    } else if (a === "-m" || a === "--message") {
      const val = args[i + 1];
      if (val === undefined || !val.trim() || isOptionLike(val)) {
        return { error: `Option '${a}' requires a value.` };
      }
      result.message = val;
      i++;
    } else if (a.startsWith("-m=") || a.startsWith("--message=")) {
      const val = a.slice(a.indexOf("=") + 1);
      if (!val.trim() || isOptionLike(val)) {
        return {
          error: `Option '${a.slice(0, a.indexOf("="))}' requires a value.`,
        };
      }
      result.message = val;
    } else if (a.startsWith("-")) {
      return { error: `Unknown option '${a}'.` };
    } else if (targetSeen) {
      return {
        error: `Unexpected extra argument '${a}'. Only one PR target is allowed.`,
      };
    } else {
      targetSeen = true;
      result.prTarget = a;
    }
  }

  if (result.close !== undefined && result.message === undefined) {
    return {
      error:
        "Option --close requires -m/--message to specify the resolution explanation.",
    };
  }
  if (result.message !== undefined && result.close === undefined) {
    return {
      error: "Option -m/--message is only valid together with --close.",
    };
  }

  return result;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: remediate_pr.js [options] [pr_number_or_current]

Triages, pairs, and manages autonomous PR review comment remediation.

Options:
  --json                       Output review threads and 2-item cycles as JSON
  -c, --close <thread_id>      Reply to and resolve a thread in one operation (requires -m)
  -m, --message <text>         Message text for closing a thread
  -h, --help                   Show this help message

Examples:
  node ./scripts/remediate_pr.js
  node ./scripts/remediate_pr.js 458 --json
  node ./scripts/remediate_pr.js --close PRRT_kwD... -m "Fixed: aligned subject length"
`);
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseRemediateArgs(args);

  if (parsed.help) {
    printHelp();
    process.exit(0);
  }

  if (parsed.error) {
    console.error(`❌ ${parsed.error}`);
    process.exit(1);
  }

  try {
    const explicitPr = parsePrTarget(parsed.prTarget);
    const octokit = await getOctokit();
    const repoDetails = await getRepoDetails();
    const resolvedPr =
      explicitPr ?? (await getCurrentPRNumber(octokit, repoDetails));

    if (!resolvedPr) {
      throw new Error(
        `Unable to determine PR number for target '${parsed.prTarget}'.`,
      );
    }

    // Handle single-thread close command
    if (parsed.close) {
      if (!parsed.message) {
        throw new Error(
          "Option --close requires -m/--message to specify resolution explanation.",
        );
      }
      await closeThread({
        octokit,
        owner: repoDetails.owner,
        repo: repoDetails.repo,
        threadId: parsed.close,
        prNumber: resolvedPr,
        message: parsed.message,
      });
      console.log(
        `✅ Successfully replied to and resolved thread ${parsed.close}.`,
      );

      try {
        const hideRes = await hideResolvedCopilotReviews({
          octokit,
          owner: repoDetails.owner,
          repo: repoDetails.repo,
          prNumber: resolvedPr,
        });
        if (hideRes.hiddenCount > 0) {
          console.log(
            `🧹 Automatically minimized ${hideRes.hiddenCount} resolved Copilot review summary(ies).`,
          );
        }
      } catch {
        // ignore
      }
      return;
    }

    const { reviewThreads } = await readComments({
      octokit,
      owner: repoDetails.owner,
      repo: repoDetails.repo,
      prNumber: resolvedPr,
      unresolvedOnly: true,
    });

    const normalized = normalizeThreads(reviewThreads);
    const { actionable, ignored } = filterActionable(normalized);
    const cycles = chunkCycles(actionable, 2);

    if (parsed.json) {
      console.log(
        JSON.stringify(
          {
            prNumber: resolvedPr,
            totalThreads: normalized.length,
            actionableCount: actionable.length,
            ignoredCount: ignored.length,
            cyclesCount: cycles.length,
            cycles: cycles.map((cycle, idx) => ({
              cycle: idx + 1,
              items: cycle,
            })),
            ignored,
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log(`\n=== PR #${resolvedPr} Review Remediation Dashboard ===`);
    console.log(`Total Unresolved Threads : ${normalized.length}`);
    console.log(`Actionable Reviews       : ${actionable.length}`);
    console.log(`Ignored (Non-POSIX / Res): ${ignored.length}`);
    console.log(`Internal 2-Item Cycles   : ${cycles.length}\n`);

    if (actionable.length === 0) {
      console.log(
        "🎉 No unresolved actionable review comments found! All threads resolved.\n",
      );
      try {
        const hideRes = await hideResolvedCopilotReviews({
          octokit,
          owner: repoDetails.owner,
          repo: repoDetails.repo,
          prNumber: resolvedPr,
        });
        if (hideRes.hiddenCount > 0) {
          console.log(
            `🧹 Automatically minimized ${hideRes.hiddenCount} resolved Copilot review summary(ies).`,
          );
        }
      } catch (err) {
        console.warn(
          `⚠️ Failed to auto-minimize Copilot review summaries: ${err.message}`,
        );
      }
      return;
    }

    cycles.forEach((cycle, cycleIdx) => {
      console.log(`--- Cycle ${cycleIdx + 1} (${cycle.length} item(s)) ---`);
      cycle.forEach((item, itemIdx) => {
        const itemCode = `C${cycleIdx + 1}.${itemIdx + 1}`;
        const loc = item.line ? `${item.path}:${item.line}` : item.path;
        const summary = item.body.trim().split("\n")[0].slice(0, 100);
        console.log(
          `  [${itemCode}] Thread: ${item.threadId} (${loc}) by @${item.author}`,
        );
        console.log(`       "${summary}"`);
      });
      console.log("");
    });
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/^.*\//, ""))
) {
  main();
}
