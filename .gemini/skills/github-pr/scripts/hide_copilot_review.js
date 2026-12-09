#!/usr/bin/env node
import {
  getCurrentPRNumber,
  getOctokit,
  getRepoDetails,
  parsePrTarget,
} from "./auth.js";

export const MINIMIZE_COMMENT_MUTATION = `
mutation MinimizeComment($input: MinimizeCommentInput!) {
  minimizeComment(input: $input) {
    minimizedComment {
      isMinimized
      minimizedReason
    }
  }
}
`;

export const PR_THREADS_QUERY = `
query($owner: String!, $repo: String!, $prNumber: Int!, $threadCursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      reviewThreads(first: 50, after: $threadCursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          isResolved
          comments(first: 100) {
            nodes {
              databaseId
            }
          }
        }
      }
    }
  }
}
`;

export const PR_REVIEWS_QUERY = `
query($owner: String!, $repo: String!, $prNumber: Int!, $reviewCursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $prNumber) {
      reviews(first: 50, after: $reviewCursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          databaseId
          author {
            login
          }
          body
          state
          ... on Minimizable {
            isMinimized
            minimizedReason
          }
          comments(first: 100) {
            nodes {
              databaseId
            }
          }
        }
      }
    }
  }
}
`;

/**
 * Checks whether a review comment is an automated Copilot review summary.
 * @param {object} review
 * @returns {boolean}
 */
export function isCopilotReview(review) {
  if (!review) {
    return false;
  }
  const authorLogin = review.author?.login || "";
  const isCopilotAuthor = authorLogin.toLowerCase().includes("copilot");

  const body = review.body || "";
  const isSummaryBody =
    body.includes("<!-- ccr-overview") ||
    body.includes("ccr-overview") ||
    body.includes("Changes recommended") ||
    body.includes("open issues");

  return isCopilotAuthor && isSummaryBody;
}

/**
 * Minimizes a GitHub comment or review using GraphQL mutation.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.subjectId - GraphQL Node ID (e.g. PRR_... or IC_...)
 * @param {string} [params.classifier='RESOLVED'] - Classifier reason
 * @returns {Promise<object>}
 */
export async function minimizeComment({
  octokit,
  subjectId,
  classifier = "RESOLVED",
}) {
  if (!subjectId) {
    throw new Error("subjectId is required to minimize comment.");
  }

  const res = await octokit.graphql(MINIMIZE_COMMENT_MUTATION, {
    input: {
      subjectId,
      classifier,
    },
  });

  return (
    res.minimizeComment?.minimizedComment || {
      isMinimized: true,
      minimizedReason: classifier.toLowerCase(),
    }
  );
}

/**
 * Finds all Copilot review summaries on a PR whose associated threads are all resolved,
 * and minimizes them with reason 'RESOLVED'.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|string} params.prNumber
 * @param {string} [params.classifier='RESOLVED']
 * @param {boolean} [params.dryRun=false]
 * @returns {Promise<{
 *   hiddenCount: number,
 *   hiddenReviews: Array<object>,
 *   skippedReviews: Array<object>
 * }>}
 */
export async function hideResolvedCopilotReviews({
  octokit,
  owner,
  repo,
  prNumber,
  classifier = "RESOLVED",
  dryRun = false,
}) {
  const numericPr = parsePrTarget(prNumber);
  if (numericPr === null) {
    throw new Error("A PR number is required to hide Copilot reviews.");
  }

  // 1. Paginate all review threads
  const allThreads = [];
  let threadCursor = null;
  let hasNextThreadPage = true;

  while (hasNextThreadPage) {
    const res = await octokit.graphql(PR_THREADS_QUERY, {
      owner,
      repo,
      prNumber: numericPr,
      threadCursor,
    });

    const threadConnection = res.repository?.pullRequest?.reviewThreads;
    const threads = threadConnection?.nodes || [];
    allThreads.push(...threads);

    hasNextThreadPage = threadConnection?.pageInfo?.hasNextPage || false;
    threadCursor = threadConnection?.pageInfo?.endCursor;
  }

  // 2. Paginate all reviews
  const allReviews = [];
  let reviewCursor = null;
  let hasNextReviewPage = true;

  while (hasNextReviewPage) {
    const res = await octokit.graphql(PR_REVIEWS_QUERY, {
      owner,
      repo,
      prNumber: numericPr,
      reviewCursor,
    });

    const reviewConnection = res.repository?.pullRequest?.reviews;
    const reviews = reviewConnection?.nodes || [];
    allReviews.push(...reviews);

    hasNextReviewPage = reviewConnection?.pageInfo?.hasNextPage || false;
    reviewCursor = reviewConnection?.pageInfo?.endCursor;
  }

  const copilotReviews = allReviews.filter((r) => isCopilotReview(r));
  const hiddenReviews = [];
  const skippedReviews = [];

  for (const review of copilotReviews) {
    if (review.isMinimized) {
      continue;
    }

    const reviewComments = review.comments?.nodes || [];
    const reviewCommentIds = reviewComments
      .map((c) => c.databaseId)
      .filter(Boolean);

    // Find all threads associated with this review
    const associatedThreads = allThreads.filter((t) =>
      t.comments?.nodes?.some((c) => reviewCommentIds.includes(c.databaseId)),
    );

    // If review has comments, all associated threads must be found and confirmed resolved.
    // Only reviews with zero comments fall back to requiring all PR threads to be resolved.
    let isEligible;
    if (reviewCommentIds.length > 0) {
      isEligible =
        associatedThreads.length > 0 &&
        associatedThreads.every((t) => t.isResolved);
    } else {
      isEligible =
        allThreads.length > 0 && allThreads.every((t) => t.isResolved);
    }

    if (isEligible) {
      if (!dryRun) {
        await minimizeComment({
          octokit,
          subjectId: review.id,
          classifier,
        });
      }
      hiddenReviews.push({
        id: review.id,
        databaseId: review.databaseId,
        author: review.author?.login,
        threadsCount: associatedThreads.length,
        classifier,
        dryRun,
      });
    } else {
      const unresolvedCount = associatedThreads.filter(
        (t) => !t.isResolved,
      ).length;
      skippedReviews.push({
        id: review.id,
        databaseId: review.databaseId,
        unresolvedThreads: unresolvedCount,
      });
    }
  }

  return {
    hiddenCount: hiddenReviews.length,
    hiddenReviews,
    skippedReviews,
  };
}

/**
 * Parses CLI arguments for hide_copilot_review.js.
 * @param {Array<string>} args
 * @returns {{prTarget?: string, dryRun?: boolean, json?: boolean, help?: boolean, error?: string}}
 */
export function parseHideArgs(args = []) {
  const result = {
    prTarget: "current",
    dryRun: false,
    json: false,
  };
  let targetSeen = false;

  for (const a of args) {
    if (a === "-h" || a === "--help") {
      result.help = true;
    } else if (a === "-n" || a === "--dry-run") {
      result.dryRun = true;
    } else if (a === "--json") {
      result.json = true;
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

  return result;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: hide_copilot_review.js [options] [pr_number_or_current]

Hides/minimizes Copilot review summary comments with reason 'resolved' once all their review threads are resolved.

Options:
  -n, --dry-run                Check and list eligible Copilot reviews without minimizing
  --json                       Output result in JSON format
  -h, --help                   Show this help message

Examples:
  node ./scripts/hide_copilot_review.js
  node ./scripts/hide_copilot_review.js 458 --dry-run
`);
}

async function main() {
  const args = process.argv.slice(2);
  const parsed = parseHideArgs(args);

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

    const result = await hideResolvedCopilotReviews({
      octokit,
      owner: repoDetails.owner,
      repo: repoDetails.repo,
      prNumber: resolvedPr,
      dryRun: parsed.dryRun,
    });

    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (result.hiddenCount === 0) {
      console.log(
        `ℹ️ No Copilot review summaries eligible to hide on PR #${resolvedPr}.`,
      );
      if (result.skippedReviews.length > 0) {
        console.log(
          `   (${result.skippedReviews.length} Copilot review(s) still have unresolved threads).`,
        );
      }
      return;
    }

    const actionText = parsed.dryRun
      ? "Would minimize"
      : "Successfully minimized";
    console.log(
      `\n🎉 ${actionText} ${result.hiddenCount} Copilot review summary(ies) with reason 'resolved':`,
    );
    for (const r of result.hiddenReviews) {
      console.log(
        `  - Review ID: ${r.id} (${r.databaseId}) [${r.threadsCount} thread(s) resolved]`,
      );
    }
    console.log("");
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
