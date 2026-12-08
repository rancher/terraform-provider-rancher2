#!/usr/bin/env node
import { parseArgs } from "node:util";
import { getOctokit, getRepoDetails, isMainModule } from "./auth.js";

const STATES = ["open", "closed", "all"];
const SORTS = ["created", "updated", "comments"];
const DIRECTIONS = ["asc", "desc"];
const MAX_PAGES = 50;

/**
 * Formats an ISO timestamp as `YYYY-MM-DD HH:MM UTC`.
 * @param {string|null|undefined} iso
 * @returns {string}
 */
export function formatDate(iso) {
  if (!iso) {
    return "";
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return String(iso);
  }
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Reduces a raw GitHub issue payload to the fields relevant for reading and triage.
 * @param {object} issue - Raw issue object from the REST API
 * @returns {object}
 */
export function summarizeIssue(issue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    state_reason: issue.state_reason || null,
    is_pull_request: Boolean(issue.pull_request),
    merged: Boolean(issue.pull_request?.merged_at),
    author: issue.user?.login || "ghost",
    author_association: issue.author_association || null,
    labels: (issue.labels || [])
      .map((l) => (typeof l === "string" ? l : l.name))
      .filter(Boolean),
    assignees: (issue.assignees || []).map((a) => a.login).filter(Boolean),
    milestone: issue.milestone?.title || null,
    comments: issue.comments ?? 0,
    created_at: issue.created_at || null,
    updated_at: issue.updated_at || null,
    closed_at: issue.closed_at || null,
    html_url: issue.html_url,
  };
}

/**
 * Builds a GitHub search query string from list options.
 * @param {object} params
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {object} params.options - Parsed list options
 * @returns {string}
 */
export function buildSearchQuery({ owner, repo, options }) {
  const parts = [`repo:${owner}/${repo}`];
  parts.push(options.includePrs ? "(is:issue OR is:pr)" : "is:issue");

  if (options.state === "open") {
    parts.push("is:open");
  } else if (options.state === "closed") {
    parts.push("is:closed");
  }

  for (const label of options.labels || []) {
    parts.push(`label:"${label}"`);
  }

  if (options.assignee === "none") {
    parts.push("no:assignee");
  } else if (options.assignee === "*") {
    parts.push("-no:assignee");
  } else if (options.assignee) {
    parts.push(`assignee:${options.assignee}`);
  }

  if (options.author) {
    parts.push(`author:${options.author}`);
  }
  if (options.mentioned) {
    parts.push(`mentions:${options.mentioned}`);
  }

  if (options.milestone === "none") {
    parts.push("no:milestone");
  } else if (options.milestone === "*") {
    parts.push("-no:milestone");
  } else if (options.milestone) {
    parts.push(`milestone:"${options.milestone}"`);
  }

  if (options.search) {
    parts.push(options.search);
  }

  return parts.join(" ");
}

/**
 * Parses CLI arguments for list_issues.js.
 * @param {string[]} argv
 * @returns {object} Parsed options
 */
export function parseListArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      state: { type: "string", short: "s", default: "open" },
      label: { type: "string", short: "l", multiple: true },
      assignee: { type: "string", short: "a" },
      author: { type: "string" },
      mentioned: { type: "string" },
      milestone: { type: "string", short: "m" },
      sort: { type: "string", default: "created" },
      direction: { type: "string", default: "desc" },
      search: { type: "string", short: "q" },
      limit: { type: "string", short: "n", default: "30" },
      repo: { type: "string", short: "R" },
      "include-prs": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const state = values.state.toLowerCase();
  if (!STATES.includes(state)) {
    throw new Error(
      `Invalid --state '${values.state}'. Expected one of: ${STATES.join(", ")}.`,
    );
  }
  const sort = values.sort.toLowerCase();
  if (!SORTS.includes(sort)) {
    throw new Error(
      `Invalid --sort '${values.sort}'. Expected one of: ${SORTS.join(", ")}.`,
    );
  }
  const direction = values.direction.toLowerCase();
  if (!DIRECTIONS.includes(direction)) {
    throw new Error(
      `Invalid --direction '${values.direction}'. Expected one of: ${DIRECTIONS.join(", ")}.`,
    );
  }
  const limit = parseInt(values.limit, 10);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    String(limit) !== values.limit.trim()
  ) {
    throw new Error(
      `Invalid --limit '${values.limit}'. Expected a positive integer.`,
    );
  }

  const labels = (values.label || [])
    .flatMap((l) => l.split(","))
    .map((l) => l.trim())
    .filter(Boolean);

  const searchParts = [values.search, ...positionals].filter(
    (s) => s && s.trim(),
  );

  return {
    state,
    labels,
    assignee: values.assignee,
    author: values.author,
    mentioned: values.mentioned,
    milestone: values.milestone,
    sort,
    direction,
    search: searchParts.length > 0 ? searchParts.join(" ") : undefined,
    limit,
    repo: values.repo,
    includePrs: values["include-prs"],
    json: values.json,
    help: values.help,
  };
}

/**
 * Resolves a milestone title to its number for the REST list endpoint.
 * Numbers and the special values `none` / `*` are passed through unchanged.
 * @param {object} params
 * @returns {Promise<string|number>}
 */
async function resolveMilestone({ octokit, owner, repo, milestone }) {
  if (milestone === "none" || milestone === "*" || /^\d+$/.test(milestone)) {
    return milestone;
  }
  const wanted = milestone.toLowerCase();
  // Page through all milestones so titles beyond the first 100 still resolve.
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await octokit.rest.issues.listMilestones({
      owner,
      repo,
      state: "all",
      per_page: 100,
      page,
    });
    const items = data || [];
    const match = items.find((m) => (m.title || "").toLowerCase() === wanted);
    if (match) {
      return match.number;
    }
    if (items.length < 100) {
      break;
    }
  }
  throw new Error(`Milestone '${milestone}' not found in ${owner}/${repo}.`);
}

/**
 * Lists issues for a repository. Uses the search API when a free-text query is supplied,
 * otherwise uses the issues list endpoint. Pull requests are excluded unless requested.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {object} params.options - Parsed list options (see parseListArgs)
 * @returns {Promise<{mode: 'list'|'search', query: string|null, totalCount: number|null, issues: object[]}>}
 */
export async function listIssues({ octokit, owner, repo, options }) {
  const limit = options.limit || 30;
  // The list endpoint returns pull requests mixed in with issues; when filtering them out
  // client-side, fetch full pages to avoid many small round trips on PR-heavy repositories.
  const perPage =
    options.search || options.includePrs ? Math.min(100, limit) : 100;
  const collected = [];

  if (options.search) {
    const query = buildSearchQuery({ owner, repo, options });
    let totalCount = null;
    for (let page = 1; page <= MAX_PAGES && collected.length < limit; page++) {
      const { data } = await octokit.rest.search.issuesAndPullRequests({
        q: query,
        sort: options.sort,
        order: options.direction,
        per_page: perPage,
        page,
        advanced_search: "true",
      });
      totalCount = data.total_count ?? totalCount;
      const items = data.items || [];
      collected.push(...items);
      if (items.length < perPage) {
        break;
      }
    }
    return {
      mode: "search",
      query,
      totalCount,
      issues: collected.slice(0, limit),
    };
  }

  const params = {
    owner,
    repo,
    state: options.state,
    sort: options.sort,
    direction: options.direction,
    per_page: perPage,
  };
  if (options.labels && options.labels.length > 0) {
    params.labels = options.labels.join(",");
  }
  if (options.assignee) {
    params.assignee = options.assignee;
  }
  if (options.author) {
    params.creator = options.author;
  }
  if (options.mentioned) {
    params.mentioned = options.mentioned;
  }
  if (options.milestone) {
    params.milestone = await resolveMilestone({
      octokit,
      owner,
      repo,
      milestone: options.milestone,
    });
  }

  for (let page = 1; page <= MAX_PAGES && collected.length < limit; page++) {
    const { data } = await octokit.rest.issues.listForRepo({ ...params, page });
    const items = data || [];
    collected.push(
      ...items.filter((i) => options.includePrs || !i.pull_request),
    );
    if (items.length < perPage) {
      break;
    }
  }

  return {
    mode: "list",
    query: null,
    totalCount: null,
    issues: collected.slice(0, limit),
  };
}

/**
 * Renders a list of summarized issues as human-readable text.
 * @param {object[]} issues - Summarized issues
 * @returns {string}
 */
export function formatIssueList(issues) {
  return issues
    .map((i) => {
      const kind = i.is_pull_request ? "PR" : "";
      const state = [i.merged ? "MERGED" : i.state.toUpperCase(), kind]
        .filter(Boolean)
        .join(" ");
      const meta = [
        i.labels.length ? `labels: ${i.labels.join(", ")}` : null,
        `author: @${i.author}`,
        i.assignees.length
          ? `assignees: ${i.assignees.map((a) => `@${a}`).join(", ")}`
          : null,
        i.milestone ? `milestone: ${i.milestone}` : null,
        `comments: ${i.comments}`,
        `updated: ${formatDate(i.updated_at)}`,
      ].filter(Boolean);
      return `#${i.number}  [${state}]  ${i.title}\n      ${meta.join(" | ")}`;
    })
    .join("\n");
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: list_issues.js [search terms...] [options]

Lists GitHub issues for a repository (pull requests excluded by default).
Providing search terms (positional or --search) switches to the GitHub search API.

Options:
  -s, --state <state>          open | closed | all (default: open)
  -l, --label <name>           Filter by label; repeatable or comma-separated (all must match)
  -a, --assignee <login>       Filter by assignee login, 'none' (unassigned), or '*' (any)
      --author <login>         Filter by issue author
      --mentioned <login>      Filter by mentioned user
  -m, --milestone <milestone>  Milestone number or title, 'none', or '*'
      --sort <field>           created | updated | comments (default: created)
      --direction <dir>        asc | desc (default: desc)
  -q, --search <query>         Free-text search (supports GitHub search qualifiers)
  -n, --limit <n>              Maximum number of issues to return (default: 30)
  -R, --repo <owner/repo>      Target repository (overrides detection)
      --include-prs            Include pull requests in results
      --json                   Output results as JSON
  -h, --help                   Show this help message

Examples:
  list_issues.js
  list_issues.js --label bug --state all --limit 10
  list_issues.js "panic on apply" --state all
  list_issues.js --assignee none --sort updated --repo rancher/terraform-provider-file

Environment Variables:
  GH_REPO / GITHUB_REPOSITORY  Target repository in 'owner/repo' format (overrides git remote detection)
  GITHUB_TOKEN / GH_TOKEN      GitHub authentication token (falls back to 'gh auth token')
`);
}

async function main() {
  let options;
  try {
    options = parseListArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ ${err.message}`);
    console.error("Run with --help for usage.");
    process.exit(1);
  }

  if (options.help) {
    printHelp();
    process.exit(0);
  }

  try {
    const { owner, repo } = await getRepoDetails(options.repo);
    const octokit = await getOctokit();
    const result = await listIssues({ octokit, owner, repo, options });
    const issues = result.issues.map(summarizeIssue);

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            repository: `${owner}/${repo}`,
            mode: result.mode,
            query: result.query,
            totalCount: result.totalCount,
            issues,
          },
          null,
          2,
        ),
      );
      return;
    }

    const header =
      result.mode === "search"
        ? `Search: ${result.query}`
        : `State: ${options.state}`;
    console.log(`=== Issues in ${owner}/${repo} (${header}) ===\n`);
    if (issues.length === 0) {
      console.log("No issues found.");
      return;
    }
    console.log(formatIssueList(issues));
    const totalNote =
      result.totalCount !== null && result.totalCount > issues.length
        ? ` of ${result.totalCount} matches`
        : "";
    console.log(
      `\nShowing ${issues.length} issue(s)${totalNote}. Read one with: node ./scripts/read_issue.js <number>`,
    );
  } catch (err) {
    console.error(`❌ Error listing issues: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
