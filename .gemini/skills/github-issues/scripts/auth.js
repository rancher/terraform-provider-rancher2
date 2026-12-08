#!/usr/bin/env node
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Octokit } from "octokit";

export const sys = {
  execFileAsync: promisify(execFile),
};

/**
 * Returns true when the module identified by `metaUrl` is the script node was invoked with.
 * Compares real paths so invocation through symlinks (e.g. `.agents/skills` -> `.gemini/skills`) works.
 * @param {string} metaUrl - The caller's `import.meta.url`
 * @returns {boolean}
 */
export function isMainModule(metaUrl) {
  try {
    return (
      Boolean(process.argv[1]) &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl))
    );
  } catch {
    return false;
  }
}

/**
 * Resolves an active GitHub authentication token.
 * Precedence:
 * 1. process.env.GITHUB_TOKEN or process.env.GH_TOKEN
 * 2. Fallback to `gh auth token` via GitHub CLI
 * @returns {Promise<string>} Authentication token
 */
export async function getAuthToken() {
  const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (envToken) {
    return envToken.trim();
  }

  return getGhCliToken();
}

/**
 * Retrieves the stored GitHub CLI token by unsetting environment token overrides.
 * @returns {Promise<string>} Stored gh token
 */
export async function getGhCliToken() {
  try {
    const { stdout } = await sys.execFileAsync("gh", ["auth", "token"], {
      env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "" },
    });
    if (stdout && stdout.trim()) {
      return stdout.trim();
    }
  } catch {
    // gh CLI might not be installed or logged in
  }

  return "";
}

/**
 * Returns an authenticated Octokit instance with automatic credential fallback.
 * When an environment token is rejected (401/403) and a different `gh` CLI token
 * exists, requests are transparently retried with the `gh` CLI token.
 * @param {string} [tokenOverride] - Optional token override
 * @returns {Promise<Octokit>}
 */
export async function getOctokit(tokenOverride) {
  if (tokenOverride) {
    return new Octokit({ auth: tokenOverride });
  }

  const primaryToken = await getAuthToken();
  const fallbackToken = await getGhCliToken();

  if (!primaryToken && !fallbackToken) {
    throw new Error(
      "GitHub authentication token not found. Please set GITHUB_TOKEN / GH_TOKEN or log in with `gh auth login`.",
    );
  }

  let activeToken = primaryToken || fallbackToken;

  function authStrategy() {
    const authFn = async () => ({
      type: "token",
      token: activeToken,
      tokenType: "oauth",
    });
    authFn.hook = async (request, route, parameters) => {
      const endpoint = request.endpoint.merge(route, parameters);
      endpoint.headers.authorization = `token ${activeToken}`;
      return request(endpoint);
    };
    return authFn;
  }

  const octokit = new Octokit({ authStrategy });

  if (fallbackToken && primaryToken && primaryToken !== fallbackToken) {
    octokit.hook.error("request", async (error, options) => {
      if (
        (error.status === 401 || error.status === 403) &&
        activeToken !== fallbackToken
      ) {
        activeToken = fallbackToken;
        return octokit.request(options);
      }
      throw error;
    });
  }

  return octokit;
}

/**
 * Parses an `owner/repo` string.
 * @param {string} value
 * @returns {{owner: string, repo: string}|null}
 */
export function parseRepoSpec(value) {
  if (!value || typeof value !== "string") {
    return null;
  }
  const match = value
    .trim()
    .replace(/\.git$/, "")
    .match(/^([^/\s]+)\/([^/\s]+)$/);
  return match ? { owner: match[1], repo: match[2] } : null;
}

/**
 * Resolves owner and repo from the directory path convention (e.g. /go/src/github.com/<owner>/<repo>).
 * @returns {Promise<{owner: string, repo: string}|null>}
 */
export async function getRepoFromDirectory() {
  let cwdPath = process.cwd();
  try {
    const { stdout } = await sys.execFileAsync("git", [
      "rev-parse",
      "--show-toplevel",
    ]);
    if (stdout && stdout.trim()) {
      cwdPath = stdout.trim();
    }
  } catch {
    // Fall back to process.cwd()
  }

  const match = cwdPath.match(
    /(?:^|[/\\])github\.com[/\\]([^/\\]+)[/\\]([^/\\]+)/,
  );
  if (match && match[1] && match[2]) {
    return {
      owner: match[1],
      repo: match[2].replace(/\.git$/, ""),
    };
  }
  return null;
}

/**
 * Resolves the owner and repo from a named git remote.
 * @param {string} remote
 * @returns {Promise<{owner: string, repo: string}|null>}
 */
async function getRepoFromRemote(remote) {
  try {
    const { stdout } = await sys.execFileAsync("git", [
      "remote",
      "get-url",
      remote,
    ]);
    const url = stdout.trim().replace(/\.git$/, "");
    const match = url.match(/[:/]([^/]+)\/([^/]+)$/);
    if (match) {
      return { owner: match[1], repo: match[2] };
    }
  } catch {
    // Remote does not exist or git failed
  }
  return null;
}

/**
 * Resolves the owner and repo for the current workspace.
 * Precedence:
 * 1. Explicit `repoOverride` argument (e.g. from a `--repo` flag)
 * 2. process.env.GH_REPO or process.env.GITHUB_REPOSITORY (e.g. 'owner/repo')
 * 3. Git remote 'upstream' (issues live on the upstream repository, not forks)
 * 4. Go workspace path convention (e.g. '.../github.com/<owner>/<repo>')
 * 5. Git remote 'origin'
 * Throws an error if owner and repo cannot be determined.
 * @param {string} [repoOverride]
 * @returns {Promise<{owner: string, repo: string}>}
 */
export async function getRepoDetails(repoOverride) {
  if (repoOverride) {
    const parsed = parseRepoSpec(repoOverride);
    if (!parsed) {
      throw new Error(
        `Invalid repository '${repoOverride}'. Expected 'owner/repo' format.`,
      );
    }
    return parsed;
  }

  const envRepo = parseRepoSpec(
    process.env.GH_REPO || process.env.GITHUB_REPOSITORY,
  );
  if (envRepo) {
    return envRepo;
  }

  const upstream = await getRepoFromRemote("upstream");
  if (upstream) {
    return upstream;
  }

  const dirRepo = await getRepoFromDirectory();
  if (dirRepo) {
    return dirRepo;
  }

  const origin = await getRepoFromRemote("origin");
  if (origin) {
    return origin;
  }

  throw new Error(
    "Unable to determine GitHub repository. Pass --repo owner/repo, set GH_REPO or GITHUB_REPOSITORY, or configure a git remote.",
  );
}

/**
 * Parses an issue reference into its components.
 * Supported formats:
 * - `123` or `#123` (uses the default repository)
 * - `owner/repo#123`
 * - `https://github.com/owner/repo/issues/123` (also accepts `/pull/123` URLs)
 * @param {string|number} ref
 * @returns {{owner?: string, repo?: string, number: number}}
 */
export function parseIssueRef(ref) {
  const value = ref !== undefined && ref !== null ? String(ref).trim() : "";
  if (!value) {
    throw new Error(
      "An issue number, owner/repo#number reference, or issue URL is required.",
    );
  }

  const urlMatch = value.match(
    /github\.com\/([^/\s]+)\/([^/\s]+)\/(?:issues|pull)\/(\d+)/,
  );
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      number: parseInt(urlMatch[3], 10),
    };
  }

  const crossRepoMatch = value.match(/^([^/\s#]+)\/([^/\s#]+)#(\d+)$/);
  if (crossRepoMatch) {
    return {
      owner: crossRepoMatch[1],
      repo: crossRepoMatch[2],
      number: parseInt(crossRepoMatch[3], 10),
    };
  }

  const numberMatch = value.match(/^#?(\d+)$/);
  if (numberMatch) {
    return { number: parseInt(numberMatch[1], 10) };
  }

  throw new Error(
    `Invalid issue reference '${value}'. Use a number (123), owner/repo#123, or https://github.com/owner/repo/issues/123.`,
  );
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: auth.js [--repo owner/repo]

Verifies authentication and repository detection for GitHub issue scripts.

Options:
  --repo <owner/repo>          Explicit target repository
  -h, --help                   Show this help message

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

  const repoIdx = args.indexOf("--repo");
  const repoOverride = repoIdx !== -1 ? args[repoIdx + 1] : undefined;

  try {
    const { owner, repo } = await getRepoDetails(repoOverride);
    const token = await getAuthToken();
    console.log(`Repository: ${owner}/${repo}`);
    console.log(`Auth Token: ${token ? "Detected" : "Not found"}`);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
