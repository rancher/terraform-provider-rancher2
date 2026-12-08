#!/usr/bin/env node
import {
  getCurrentBranch,
  getHeadOwner,
  getOctokit,
  getRepoDetails,
  sys,
} from "./auth.js";

/**
 * Resolves the subject line of the most recent HEAD commit.
 * @returns {Promise<string>}
 */
export async function getDefaultCommitTitle() {
  try {
    const { stdout } = await sys.execFileAsync("git", [
      "log",
      "-1",
      "--pretty=%s",
    ]);
    return (stdout || "").trim();
  } catch {
    return "";
  }
}

/**
 * Resolves the body of the most recent HEAD commit.
 * @returns {Promise<string>}
 */
export async function getDefaultCommitBody() {
  try {
    const { stdout } = await sys.execFileAsync("git", [
      "log",
      "-1",
      "--pretty=%b",
    ]);
    return (stdout || "").trim();
  } catch {
    return "";
  }
}

/**
 * Creates a GitHub pull request.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner - Target repository owner
 * @param {string} params.repo - Target repository name
 * @param {string} params.title - PR title
 * @param {string} [params.body] - PR description body
 * @param {string} [params.head] - Source branch (default: current branch)
 * @param {string} [params.headOwner] - Fork owner for cross-repository PR
 * @param {string} [params.base='main'] - Base branch to merge into
 * @param {boolean} [params.draft=false] - Whether to create as draft
 * @returns {Promise<object>} Created PR object
 */
export async function createPR({
  octokit,
  owner,
  repo,
  title,
  body = "",
  head,
  headOwner,
  base = "main",
  draft = false,
}) {
  if (!title || !title.trim()) {
    throw new Error("PR title is required.");
  }

  const resolvedBranch = head || (await getCurrentBranch());
  if (!resolvedBranch) {
    throw new Error(
      "Unable to determine head branch. Specify --head or ensure git is on an active branch.",
    );
  }

  let formattedHead = resolvedBranch.trim();
  // Format as headOwner:branch for cross-repository fork PRs if not already scoped
  if (!formattedHead.includes(":")) {
    const effectiveHeadOwner = headOwner || (await getHeadOwner());
    if (
      effectiveHeadOwner &&
      effectiveHeadOwner.toLowerCase() !== owner.toLowerCase()
    ) {
      formattedHead = `${effectiveHeadOwner}:${formattedHead}`;
    }
  }

  const payload = {
    owner,
    repo,
    title: title.trim(),
    body: (body || "").trim(),
    head: formattedHead,
    base: (base || "main").trim(),
    draft: Boolean(draft),
  };

  const { data } = await octokit.rest.pulls.create(payload);
  return data;
}

/**
 * Parses CLI arguments for create_pr.js.
 * @param {Array<string>} args
 * @returns {{
 *   title?: string,
 *   body?: string,
 *   head?: string,
 *   base?: string,
 *   repo?: string,
 *   draft?: boolean,
 *   json?: boolean
 * }}
 */
export function parseCreateArgs(args) {
  if (!args || args.length === 0) {
    return {};
  }

  const result = {
    draft: false,
    json: false,
  };

  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];

    if (a === "-t" || a === "--title") {
      if (i + 1 < args.length) {
        result.title = args[++i];
      }
    } else if (a.startsWith("-t=") || a.startsWith("--title=")) {
      result.title = a.slice(a.indexOf("=") + 1);
    } else if (
      a === "-b" ||
      a === "--body" ||
      a === "-m" ||
      a === "--message"
    ) {
      if (i + 1 < args.length) {
        result.body = args[++i];
      }
    } else if (
      a.startsWith("-b=") ||
      a.startsWith("--body=") ||
      a.startsWith("-m=") ||
      a.startsWith("--message=")
    ) {
      result.body = a.slice(a.indexOf("=") + 1);
    } else if (a === "--head") {
      if (i + 1 < args.length) {
        result.head = args[++i];
      }
    } else if (a.startsWith("--head=")) {
      result.head = a.slice(a.indexOf("=") + 1);
    } else if (a === "--base") {
      if (i + 1 < args.length) {
        result.base = args[++i];
      }
    } else if (a.startsWith("--base=")) {
      result.base = a.slice(a.indexOf("=") + 1);
    } else if (a === "-r" || a === "--repo") {
      if (i + 1 < args.length) {
        result.repo = args[++i];
      }
    } else if (a.startsWith("-r=") || a.startsWith("--repo=")) {
      result.repo = a.slice(a.indexOf("=") + 1);
    } else if (a === "-d" || a === "--draft") {
      result.draft = true;
    } else if (a === "--json") {
      result.json = true;
    } else if (!a.startsWith("-")) {
      positional.push(a);
    }
  }

  if (result.title === undefined && positional.length > 0) {
    result.title = positional[0];
    if (result.body === undefined && positional.length > 1) {
      result.body = positional.slice(1).join("\n\n");
    }
  } else if (result.body === undefined && positional.length > 0) {
    result.body = positional.join("\n\n");
  }

  return result;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: create_pr.js [options] [title] [body]

Creates a new pull request on GitHub using Octokit.

Options:
  -t, --title <title>          Pull request title
  -b, --body, -m <body>        Pull request description body
  --head <branch>              Head branch containing changes (default: current git branch)
  --base <branch>              Target base branch to merge into (default: 'main')
  -d, --draft                  Create as a draft pull request
  -r, --repo <owner/repo>      Target repository (overrides git remote detection)
  --json                       Output created PR details as JSON
  -h, --help                   Show this help message

Examples:
  node ./scripts/create_pr.js -t "feat: add feature" -b "Details of the change"
  node ./scripts/create_pr.js "fix: typo in readme" "Fixed spelling errors"
  node ./scripts/create_pr.js --draft --base main
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    process.exit(0);
  }

  const parsed = parseCreateArgs(args);

  try {
    const octokit = await getOctokit();

    let owner;
    let repo;
    if (parsed.repo && parsed.repo.includes("/")) {
      [owner, repo] = parsed.repo.trim().split("/");
    } else {
      const details = await getRepoDetails();
      owner = details.owner;
      repo = details.repo;
    }

    const title = parsed.title || (await getDefaultCommitTitle());
    if (!title) {
      throw new Error(
        "PR title is required. Pass --title or ensure recent git commit exists.",
      );
    }

    const body =
      parsed.body !== undefined ? parsed.body : await getDefaultCommitBody();
    const head = parsed.head || (await getCurrentBranch());
    const headOwner = await getHeadOwner();

    const pr = await createPR({
      octokit,
      owner,
      repo,
      title,
      body,
      head,
      headOwner,
      base: parsed.base || "main",
      draft: parsed.draft,
    });

    if (parsed.json) {
      console.log(JSON.stringify(pr, null, 2));
      return;
    }

    console.log(
      `\n🎉 Successfully created Pull Request #${pr.number}: ${pr.title}`,
    );
    console.log(`🔗 URL:   ${pr.html_url}`);
    console.log(`🌿 Base:  ${pr.base?.ref || parsed.base || "main"}`);
    console.log(`🌱 Head:  ${pr.head?.label || pr.head?.ref || head}`);
    console.log(`📌 Draft: ${pr.draft ? "Yes" : "No"}\n`);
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
