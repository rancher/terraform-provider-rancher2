#!/usr/bin/env node
import {
  getCurrentBranch,
  getHeadOwner,
  getOctokit,
  getRepoDetails,
  isOptionLike,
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
 * Value-taking options accepted by create_pr.js.
 * allowDash permits markdown values that start with '-' (bodies often start with '- '),
 * but still rejects option-like values such as '--draft'.
 * allowEmpty permits an explicitly empty value.
 */
const CREATE_VALUE_OPTIONS = [
  {
    names: ["-t", "--title"],
    key: "title",
    allowDash: false,
    allowEmpty: false,
  },
  {
    names: ["-b", "--body", "-m", "--message"],
    key: "body",
    allowDash: true,
    allowEmpty: true,
  },
  { names: ["--head"], key: "head", allowDash: false, allowEmpty: false },
  { names: ["--base"], key: "base", allowDash: false, allowEmpty: false },
  { names: ["-r", "--repo"], key: "repo", allowDash: false, allowEmpty: false },
];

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
 *   json?: boolean,
 *   error?: string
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
    const eq = a.startsWith("-") ? a.indexOf("=") : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const opt = CREATE_VALUE_OPTIONS.find((o) => o.names.includes(name));

    if (opt) {
      let val;
      if (eq > 0) {
        val = a.slice(eq + 1);
      } else if (i + 1 < args.length) {
        val = args[++i];
      } else {
        return { error: `Option '${name}' requires a value.` };
      }
      if (!val && !opt.allowEmpty) {
        return { error: `Option '${name}' requires a value.` };
      }
      if (opt.allowDash ? isOptionLike(val) : val.startsWith("-")) {
        return { error: `Option '${name}' requires a value.` };
      }
      result[opt.key] = val;
    } else if (a === "-d" || a === "--draft") {
      result.draft = true;
    } else if (a === "--json") {
      result.json = true;
    } else if (a.startsWith("-")) {
      return { error: `Unknown option '${a}'.` };
    } else {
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
  if (parsed.error) {
    console.error(`❌ ${parsed.error}`);
    process.exit(1);
  }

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
