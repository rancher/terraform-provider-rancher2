#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  getOctokit,
  getRepoDetails,
  isMainModule,
  parseIssueRef,
} from "./auth.js";
import { formatDate, summarizeIssue } from "./list_issues.js";

const MAX_PAGES = 50;

const RELATED_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      parent {
        number
        title
        state
        url
        repository { nameWithOwner }
      }
      subIssues(first: 50) {
        nodes {
          number
          title
          state
          url
          repository { nameWithOwner }
        }
      }
      closedByPullRequestsReferences(first: 25, includeClosedPrs: true) {
        nodes {
          number
          title
          state
          url
          repository { nameWithOwner }
        }
      }
    }
  }
}
`;

const REACTION_LABELS = {
  "+1": "👍",
  "-1": "👎",
  laugh: "😄",
  hooray: "🎉",
  confused: "😕",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};

/**
 * Cleans markdown for reading: normalizes line endings and, unless `raw` is set,
 * removes HTML comments (e.g. issue template hints) that GitHub does not render.
 * @param {string} text
 * @param {boolean} [raw=false]
 * @returns {string}
 */
export function cleanBody(text, raw = false) {
  const normalized = (text || "").replace(/\r\n?/g, "\n");
  if (raw) {
    return normalized;
  }
  return normalized
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Parses CLI arguments for read_issue.js.
 * @param {string[]} argv
 * @returns {object} Parsed options
 */
export function parseReadArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      repo: { type: "string", short: "R" },
      "no-comments": { type: "boolean", default: false },
      last: { type: "string" },
      related: { type: "boolean", short: "r", default: false },
      raw: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  let last;
  if (values.last !== undefined) {
    last = parseInt(values.last, 10);
    if (
      !Number.isInteger(last) ||
      last < 1 ||
      String(last) !== values.last.trim()
    ) {
      throw new Error(
        `Invalid --last '${values.last}'. Expected a positive integer.`,
      );
    }
  }

  if (positionals.length > 1) {
    throw new Error(
      `Expected a single issue reference, got: ${positionals.join(" ")}`,
    );
  }

  return {
    target: positionals[0],
    repo: values.repo,
    includeComments: !values["no-comments"],
    last,
    related: values.related,
    raw: values.raw,
    json: values.json,
    help: values.help,
  };
}

/**
 * Fetches every page of a list endpoint that accepts `page` / `per_page`.
 * @param {Function} method - Octokit REST method
 * @param {object} params
 * @returns {Promise<object[]>}
 */
async function fetchAllPages(method, params) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await method({ ...params, per_page: 100, page });
    const items = data || [];
    all.push(...items);
    if (items.length < 100) {
      break;
    }
  }
  return all;
}

/**
 * Normalizes a GraphQL issue/PR reference node.
 * @param {object} node
 * @returns {object}
 */
function normalizeRefNode(node) {
  return {
    repository: node.repository?.nameWithOwner || null,
    number: node.number,
    title: node.title,
    state: node.state ? node.state.toLowerCase() : null,
    html_url: node.url,
  };
}

/**
 * Collects related items for an issue: parent / sub-issues, linked closing PRs (GraphQL),
 * and cross-references and referencing commits from the issue timeline (REST).
 * Each source is fetched independently; failures are reported in `errors` rather than thrown.
 * @param {object} params
 * @returns {Promise<object>}
 */
export async function fetchRelated({ octokit, owner, repo, number }) {
  const related = {
    parent: null,
    subIssues: [],
    linkedPullRequests: [],
    crossReferences: [],
    referencingCommits: [],
    closedByCommit: null,
    errors: [],
  };

  try {
    const res = await octokit.graphql(RELATED_QUERY, { owner, repo, number });
    const node = res?.repository?.issue;
    if (node?.parent) {
      related.parent = normalizeRefNode(node.parent);
    }
    related.subIssues = (node?.subIssues?.nodes || []).map(normalizeRefNode);
    related.linkedPullRequests = (
      node?.closedByPullRequestsReferences?.nodes || []
    ).map(normalizeRefNode);
  } catch (err) {
    related.errors.push(`GraphQL relationships unavailable: ${err.message}`);
  }

  try {
    const events = await fetchAllPages(
      octokit.rest.issues.listEventsForTimeline,
      {
        owner,
        repo,
        issue_number: number,
      },
    );
    const seen = new Set();
    for (const ev of events) {
      if (ev.event === "cross-referenced" && ev.source?.issue) {
        const src = ev.source.issue;
        const repoName = src.repository?.full_name || `${owner}/${repo}`;
        const key = `${repoName}#${src.number}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        related.crossReferences.push({
          repository: repoName,
          number: src.number,
          title: src.title,
          state: src.pull_request?.merged_at ? "merged" : src.state,
          is_pull_request: Boolean(src.pull_request),
          html_url: src.html_url,
          referenced_by: ev.actor?.login || null,
          referenced_at: ev.created_at || null,
        });
      } else if (ev.event === "referenced" && ev.commit_id) {
        related.referencingCommits.push({
          sha: ev.commit_id,
          url: ev.commit_url || null,
          actor: ev.actor?.login || null,
          created_at: ev.created_at || null,
        });
      } else if (ev.event === "closed" && ev.commit_id) {
        related.closedByCommit = {
          sha: ev.commit_id,
          url: ev.commit_url || null,
          actor: ev.actor?.login || null,
          created_at: ev.created_at || null,
        };
      }
    }
  } catch (err) {
    related.errors.push(`Timeline unavailable: ${err.message}`);
  }

  return related;
}

/**
 * Reads an issue with its description, comments, and optionally related items.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number} params.number
 * @param {boolean} [params.includeComments=true]
 * @param {number} [params.last] - Only return the last N comments
 * @param {boolean} [params.related=false]
 * @param {boolean} [params.raw=false] - Keep HTML comments in bodies
 * @returns {Promise<{issue: object, body: string, reactions: object, closedBy: string|null, comments: object[], totalComments: number, related: object|null}>}
 */
export async function readIssue({
  octokit,
  owner,
  repo,
  number,
  includeComments = true,
  last,
  related = false,
  raw: keepRaw = false,
}) {
  const { data: raw } = await octokit.rest.issues.get({
    owner,
    repo,
    issue_number: number,
  });

  let comments = [];
  if (includeComments && (raw.comments ?? 0) > 0) {
    const rawComments = await fetchAllPages(octokit.rest.issues.listComments, {
      owner,
      repo,
      issue_number: number,
    });
    comments = rawComments.map((c) => ({
      id: c.id,
      author: c.user?.login || "ghost",
      author_association: c.author_association || null,
      created_at: c.created_at || null,
      updated_at: c.updated_at || null,
      html_url: c.html_url,
      body: cleanBody(c.body, keepRaw),
    }));
  }
  const totalComments = includeComments ? comments.length : (raw.comments ?? 0);
  if (last && comments.length > last) {
    comments = comments.slice(-last);
  }

  const reactions = {};
  for (const [key, emoji] of Object.entries(REACTION_LABELS)) {
    const count = raw.reactions?.[key] || 0;
    if (count > 0) {
      reactions[emoji] = count;
    }
  }

  return {
    issue: { repository: `${owner}/${repo}`, ...summarizeIssue(raw) },
    body: cleanBody(raw.body, keepRaw),
    reactions,
    closedBy: raw.closed_by?.login || null,
    comments,
    totalComments,
    related: related
      ? await fetchRelated({ octokit, owner, repo, number })
      : null,
  };
}

/**
 * Renders a reference list (sub-issues, linked PRs, cross-references) as text lines.
 * @param {object[]} items
 * @param {string} defaultRepo - Repository omitted from the label when it matches
 * @returns {string}
 */
function formatRefs(items, defaultRepo) {
  return items
    .map((r) => {
      const prefix =
        r.repository && r.repository !== defaultRepo ? r.repository : "";
      const kind = r.is_pull_request ? "PR " : "";
      return `  - ${kind}${prefix}#${r.number} [${(r.state || "?").toUpperCase()}] ${r.title}  ${r.html_url}`;
    })
    .join("\n");
}

/**
 * Renders the result of readIssue as human-readable text.
 * @param {object} result
 * @returns {string}
 */
export function formatIssue(result) {
  const { issue, body, reactions, closedBy, comments, totalComments, related } =
    result;
  const lines = [];

  lines.push(`=== Issue #${issue.number}: ${issue.title} ===`);
  if (issue.is_pull_request) {
    lines.push(
      `⚠️  #${issue.number} is a pull request. Use the github-pr skill (find_pr.js, read_comments.js) for review threads.`,
    );
  }
  const stateDesc = issue.state_reason
    ? `${issue.state.toUpperCase()} (${issue.state_reason})`
    : issue.state.toUpperCase();
  lines.push(`Repository: ${issue.repository}`);
  lines.push(`State:      ${stateDesc}${closedBy ? ` by @${closedBy}` : ""}`);
  lines.push(
    `Author:     @${issue.author}${issue.author_association ? ` (${issue.author_association})` : ""}`,
  );
  lines.push(
    `Labels:     ${issue.labels.length ? issue.labels.join(", ") : "(none)"}`,
  );
  lines.push(
    `Assignees:  ${issue.assignees.length ? issue.assignees.map((a) => `@${a}`).join(", ") : "(none)"}`,
  );
  if (issue.milestone) {
    lines.push(`Milestone:  ${issue.milestone}`);
  }
  lines.push(`Created:    ${formatDate(issue.created_at)}`);
  lines.push(`Updated:    ${formatDate(issue.updated_at)}`);
  if (issue.closed_at) {
    lines.push(`Closed:     ${formatDate(issue.closed_at)}`);
  }
  const reactionText = Object.entries(reactions)
    .map(([emoji, count]) => `${emoji} ${count}`)
    .join("  ");
  if (reactionText) {
    lines.push(`Reactions:  ${reactionText}`);
  }
  lines.push(`URL:        ${issue.html_url}`);

  lines.push(
    "",
    "--- Description ---",
    body.trim() || "(No description provided)",
  );

  if (related) {
    lines.push("", "--- Related ---");
    if (related.parent) {
      lines.push(
        "Parent issue:",
        formatRefs([related.parent], issue.repository),
      );
    }
    if (related.subIssues.length) {
      lines.push(
        `Sub-issues (${related.subIssues.length}):`,
        formatRefs(related.subIssues, issue.repository),
      );
    }
    if (related.linkedPullRequests.length) {
      lines.push(
        `Linked pull requests (${related.linkedPullRequests.length}):`,
        formatRefs(
          related.linkedPullRequests.map((p) => ({
            ...p,
            is_pull_request: true,
          })),
          issue.repository,
        ),
      );
    }
    if (related.crossReferences.length) {
      lines.push(
        `Referenced from (${related.crossReferences.length}):`,
        formatRefs(related.crossReferences, issue.repository),
      );
    }
    if (related.closedByCommit) {
      lines.push(`Closed by commit: ${related.closedByCommit.sha}`);
    }
    if (related.referencingCommits.length) {
      lines.push(
        `Referencing commits (${related.referencingCommits.length}):`,
        related.referencingCommits
          .map((c) => `  - ${c.sha}${c.actor ? ` by @${c.actor}` : ""}`)
          .join("\n"),
      );
    }
    const hasAny =
      related.parent ||
      related.subIssues.length ||
      related.linkedPullRequests.length ||
      related.crossReferences.length ||
      related.closedByCommit ||
      related.referencingCommits.length;
    if (!hasAny) {
      lines.push("No related issues, pull requests, or commits found.");
    }
    for (const e of related.errors) {
      lines.push(`⚠️  ${e}`);
    }
  }

  if (totalComments === 0) {
    lines.push("", "--- Comments (0) ---", "No comments.");
  } else if (comments.length === 0) {
    lines.push(
      "",
      `--- Comments (${totalComments}) ---`,
      "(Comments omitted; rerun without --no-comments to read them)",
    );
  } else {
    const shown =
      comments.length < totalComments
        ? `showing last ${comments.length} of ${totalComments}`
        : totalComments;
    lines.push("", `--- Comments (${shown}) ---`);
    for (const c of comments) {
      const assoc =
        c.author_association && c.author_association !== "NONE"
          ? ` (${c.author_association})`
          : "";
      lines.push(
        "",
        `[Comment #${c.id}] @${c.author}${assoc} on ${formatDate(c.created_at)}:`,
        c.body.trim(),
      );
    }
  }

  return lines.join("\n");
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: read_issue.js <issue> [options]

Reads a GitHub issue: metadata, description, and the full comment conversation.

Arguments:
  issue                        Issue number (123 or #123), owner/repo#123, or issue URL

Options:
  -R, --repo <owner/repo>      Target repository for bare issue numbers (overrides detection)
      --no-comments            Skip fetching comments
      --last <n>               Only show the last N comments
  -r, --related                Include parent/sub-issues, linked PRs, cross-references, and commits
      --raw                    Keep HTML comments (e.g. template hints) in issue and comment bodies
      --json                   Output results as JSON
  -h, --help                   Show this help message

Examples:
  read_issue.js 123
  read_issue.js 123 --related
  read_issue.js rancher/terraform-provider-file#42 --last 5
  read_issue.js https://github.com/owner/repo/issues/7 --json

Environment Variables:
  GH_REPO / GITHUB_REPOSITORY  Target repository in 'owner/repo' format (overrides git remote detection)
  GITHUB_TOKEN / GH_TOKEN      GitHub authentication token (falls back to 'gh auth token')
`);
}

async function main() {
  let options;
  try {
    options = parseReadArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ ${err.message}`);
    console.error("Run with --help for usage.");
    process.exit(1);
  }

  if (options.help) {
    printHelp();
    process.exit(0);
  }

  let owner;
  let repo;
  let number;
  try {
    const ref = parseIssueRef(options.target);
    number = ref.number;
    if (ref.owner && ref.repo) {
      ({ owner, repo } = ref);
    } else {
      ({ owner, repo } = await getRepoDetails(options.repo));
    }
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }

  try {
    const octokit = await getOctokit();
    const result = await readIssue({
      octokit,
      owner,
      repo,
      number,
      includeComments: options.includeComments,
      last: options.last,
      related: options.related,
      raw: options.raw,
    });

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(formatIssue(result));
  } catch (err) {
    console.error(
      `❌ Error reading issue #${number} in ${owner}/${repo}: ${err.message}`,
    );
    if (err.status === 404) {
      console.error(
        `💡 Tip: Verify that issue #${number} exists in ${owner}/${repo}. ` +
          'If working from a fork, set an "upstream" git remote, pass --repo owner/repo, or use owner/repo#number.',
      );
    }
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
