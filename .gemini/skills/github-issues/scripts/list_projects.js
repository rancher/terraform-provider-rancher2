#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  describeProjectError,
  getGhCliOctokit,
  getRepoDetails,
  HIDDEN_PROJECT_HINT,
  isMainModule,
} from "./auth.js";
import { formatDate } from "./list_issues.js";

const PAGE_SIZE = 50;
const MAX_PAGES = 10;

const PROJECTS_QUERY = `
query($login: String!, $first: Int!, $after: String, $search: String) {
  repositoryOwner(login: $login) {
    login
    ... on ProjectV2Owner {
      projectsV2(first: $first, after: $after, query: $search, orderBy: { field: UPDATED_AT, direction: DESC }) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          number
          title
          url
          closed
          public
          shortDescription
          updatedAt
          items { totalCount }
        }
      }
    }
  }
}
`;

/**
 * Parses CLI arguments for list_projects.js.
 * @param {string[]} argv
 * @returns {{owner?: string, repo?: string, search?: string, closed: boolean, limit: number, json: boolean, help: boolean}}
 */
export function parseProjectArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      owner: { type: "string", short: "o" },
      repo: { type: "string", short: "R" },
      search: { type: "string", short: "q" },
      closed: { type: "boolean", default: false },
      limit: { type: "string", short: "n", default: "30" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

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
  if (
    values.owner !== undefined &&
    !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(values.owner)
  ) {
    throw new Error(
      `Invalid --owner '${values.owner}'. Expected a user or organization login.`,
    );
  }
  const searchParts = [values.search, ...positionals].filter(
    (s) => s && s.trim(),
  );

  const options = {
    search: searchParts.length > 0 ? searchParts.join(" ") : undefined,
    closed: values.closed,
    limit,
    json: values.json,
    help: values.help,
  };
  if (values.owner !== undefined) {
    options.owner = values.owner;
  }
  if (values.repo !== undefined) {
    options.repo = values.repo;
  }
  return options;
}

/**
 * Normalizes a ProjectV2 GraphQL node.
 * @param {object} node
 * @returns {{number: number, title: string, url: string, closed: boolean, public: boolean,
 *   description: string|null, updatedAt: string|null, itemCount: number|null}}
 */
export function normalizeProject(node) {
  return {
    number: node.number,
    title: node.title,
    url: node.url,
    closed: Boolean(node.closed),
    public: Boolean(node.public),
    description: node.shortDescription || null,
    updatedAt: node.updatedAt || null,
    itemCount: Number.isInteger(node.items?.totalCount)
      ? node.items.totalCount
      : null,
  };
}

/**
 * Lists the GitHub Projects (v2) owned by a user or organization, most recently
 * updated first. Closed projects are skipped unless `closed` is set.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner - User or organization login
 * @param {string} [params.search] - Free-text filter passed to the projects query
 * @param {boolean} [params.closed] - Include closed projects
 * @param {number} [params.limit]
 * @returns {Promise<{owner: string, totalCount: number|null, projects: object[], warnings: string[]}>}
 */
export async function listProjects({
  octokit,
  owner,
  search,
  closed = false,
  limit = 30,
}) {
  const projects = [];
  const warnings = [];
  let totalCount = null;
  let login = owner;
  let after = null;
  let hidden = 0;
  let readable = 0;
  // True when the last page read said more projects follow
  let morePages = false;

  for (let page = 0; page < MAX_PAGES && projects.length < limit; page++) {
    let res;
    try {
      res = await octokit.graphql(PROJECTS_QUERY, {
        login: owner,
        first: PAGE_SIZE,
        after,
        search: search || null,
      });
    } catch (err) {
      // GitHub can return the readable projects alongside per-field errors; keep them.
      if (!err?.data?.repositoryOwner) {
        throw new Error(describeProjectError(err), { cause: err });
      }
      res = err.data;
      const warning = `Some project data is missing: ${describeProjectError(err)}`;
      if (!warnings.includes(warning)) {
        warnings.push(warning);
      }
    }
    const ownerNode = res?.repositoryOwner;
    if (!ownerNode) {
      throw new Error(
        `Owner '${owner}' not found (expected a GitHub user or organization login).`,
      );
    }
    login = ownerNode.login || owner;
    const connection = ownerNode.projectsV2;
    morePages = false;
    if (!connection) {
      break;
    }
    totalCount = connection.totalCount ?? totalCount;
    const nodes = connection.nodes || [];
    for (const node of nodes) {
      if (!node) {
        hidden += 1;
        continue;
      }
      // Count readable nodes before the closed filter, so closed projects are not reported as unreadable
      readable += 1;
      if (!closed && node.closed) {
        continue;
      }
      projects.push(normalizeProject(node));
    }
    // A token without project access gets null for every node; further pages won't differ.
    const pageUnreadable = nodes.length > 0 && nodes.every((n) => !n);
    if (pageUnreadable || !connection.pageInfo?.hasNextPage) {
      break;
    }
    morePages = true;
    after = connection.pageInfo.endCursor;
  }

  if (morePages && projects.length < limit) {
    warnings.push(
      `Stopped after reading ${MAX_PAGES * PAGE_SIZE} projects; more exist. Add search terms to narrow the list.`,
    );
  }

  if (hidden > 0 && readable === 0) {
    warnings.push(
      `None of the ${totalCount ?? hidden} project(s) are readable with this token; ${HIDDEN_PROJECT_HINT}`,
    );
  } else if (hidden > 0) {
    warnings.push(
      `${hidden} project(s) are hidden because the token cannot read them; ${HIDDEN_PROJECT_HINT}`,
    );
  }
  return {
    owner: login,
    totalCount,
    projects: projects.slice(0, limit),
    warnings,
  };
}

/**
 * Renders projects as human-readable text.
 * @param {object[]} projects - Normalized projects
 * @returns {string}
 */
export function formatProjectList(projects) {
  return projects
    .map((p) => {
      const meta = [
        p.closed ? "CLOSED" : null,
        p.itemCount === null ? null : `${p.itemCount} items`,
        p.public ? "public" : "private",
        p.updatedAt ? `updated ${formatDate(p.updatedAt)}` : null,
      ].filter(Boolean);
      const lines = [
        `#${p.number}  ${p.title}  (${meta.join(", ")})`,
        `      ${p.url}`,
      ];
      if (p.description) {
        lines.push(`      ${p.description}`);
      }
      return lines.join("\n");
    })
    .join("\n");
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: list_projects.js [search terms...] [options]

Lists the GitHub Projects (v2) owned by a user or organization, most recently
updated first. Use this instead of 'gh project list'. To see which projects an
issue or PR is in (and its Status), use 'read_issue.js <number> --projects'.

Options:
  -o, --owner <login>          User or organization that owns the projects
                               (default: owner of the detected/--repo repository)
  -R, --repo <owner/repo>      Repository whose owner to use when --owner is omitted
  -q, --search <text>          Filter projects by title/description text
      --closed                 Include closed projects
  -n, --limit <n>              Maximum number of projects to return (default: 30)
      --json                   Output results as JSON
  -h, --help                   Show this help message

Examples:
  list_projects.js
  list_projects.js --owner rancher -n 5
  list_projects.js terraform --owner rancher --json

Authentication: always uses the gh CLI login ('gh auth token' runs with
GITHUB_TOKEN and GH_TOKEN set to ""), so environment tokens are ignored. The
login needs the read:project scope; if projects are hidden or the query is
denied, ask the user to run 'gh auth refresh -s read:project'.

Environment Variables:
  GH_REPO / GITHUB_REPOSITORY  Target repository in 'owner/repo' format (overrides git remote detection)
`);
}

async function main() {
  let options;
  try {
    options = parseProjectArgs(process.argv.slice(2));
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
    const owner = options.owner || (await getRepoDetails(options.repo)).owner;
    const octokit = await getGhCliOctokit();
    const { search, closed, limit } = options;
    const result = await listProjects({
      octokit,
      owner,
      search,
      closed,
      limit,
    });

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    const filters = [
      options.search ? `search: ${options.search}` : null,
      options.closed ? "including closed" : "open",
    ]
      .filter(Boolean)
      .join(", ");
    console.log(`=== Projects owned by ${result.owner} (${filters}) ===\n`);
    for (const warning of result.warnings) {
      console.log(`⚠️  ${warning}\n`);
    }
    if (result.projects.length === 0) {
      console.log("No projects found.");
      return;
    }
    console.log(formatProjectList(result.projects));
    console.log(
      `\nShowing ${result.projects.length} project(s). See an issue's project status with: node ./scripts/read_issue.js <number> --projects`,
    );
  } catch (err) {
    console.error(`❌ Error listing projects: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ ${err?.message || err}`);
    process.exitCode = 1;
  });
}
