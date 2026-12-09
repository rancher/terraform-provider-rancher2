#!/usr/bin/env node
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { Octokit } from "octokit";

export const sys = {
  execFileAsync: promisify(execFile),
};

/**
 * Returns true when the module identified by `metaUrl` is the script node was invoked with.
 * Compares real paths so invocation through symlinks (e.g. `.agents/skills` -> `.gemini/skills`) works,
 * and resolves the entry like Node does so a script path without the `.js` extension still matches.
 * @param {string} metaUrl - The caller's `import.meta.url`
 * @param {string} [argv1=process.argv[1]] - The entry script path
 * @returns {boolean}
 */
export function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) {
    return false;
  }
  try {
    const entry = createRequire(metaUrl).resolve(path.resolve(argv1));
    return realpathSync(entry) === realpathSync(fileURLToPath(metaUrl));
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
    // HTTP 401/403 responses (REST and GraphQL transport) are retried with the gh CLI token.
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

    // GraphQL can also reject a token inside a 200 response (e.g. FORBIDDEN for SAML
    // enforcement or missing scopes), which the request hook never sees. Retry those too.
    const originalGraphql = octokit.graphql;
    const graphqlWithFallback = async (query, parameters) => {
      try {
        return await originalGraphql(query, parameters);
      } catch (error) {
        if (activeToken !== fallbackToken && isGraphqlAuthError(error)) {
          activeToken = fallbackToken;
          return originalGraphql(query, parameters);
        }
        throw error;
      }
    };
    octokit.graphql = Object.assign(graphqlWithFallback, originalGraphql);
  }

  return octokit;
}

/**
 * Reports whether a GraphQL error is an authorization failure carried in the response payload.
 * @param {Error & {errors?: Array<{type?: string}>}} error
 * @returns {boolean}
 */
export function isGraphqlAuthError(error) {
  return (
    error?.name === "GraphqlResponseError" &&
    Array.isArray(error.errors) &&
    error.errors.some(
      (e) => e?.type === "FORBIDDEN" || e?.type === "UNAUTHORIZED",
    )
  );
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

  // Anchored to the full URL so another host or a string that merely contains a GitHub path
  // is rejected instead of silently targeting a different repository.
  const urlMatch = value.match(
    /^https?:\/\/(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+)\/(?:issues|pull)\/([1-9]\d*)(?:[/?#]\S*)?$/i,
  );
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      number: parseInt(urlMatch[3], 10),
    };
  }

  const crossRepoMatch = value.match(/^([^/\s#]+)\/([^/\s#]+)#([1-9]\d*)$/);
  if (crossRepoMatch) {
    return {
      owner: crossRepoMatch[1],
      repo: crossRepoMatch[2],
      number: parseInt(crossRepoMatch[3], 10),
    };
  }

  // Issue numbers start at 1, so '#0' and zero-padded values are rejected.
  const numberMatch = value.match(/^#?([1-9]\d*)$/);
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
  console.log(`Usage: auth.js [-R owner/repo]

Verifies authentication and repository detection for GitHub issue scripts.

Options:
  -R, --repo <owner/repo>      Explicit target repository
  -h, --help                   Show this help message

Environment Variables:
  GH_REPO / GITHUB_REPOSITORY  Target repository in 'owner/repo' format (overrides git remote detection)
  GITHUB_TOKEN / GH_TOKEN      GitHub authentication token (falls back to 'gh auth token')
`);
}

/**
 * Parses auth.js command-line arguments. Accepts `-R`, `--repo <value>`, and `--repo=<value>`.
 * @param {Array<string>} argv
 * @returns {{repo?: string, help: boolean}}
 */
export function parseAuthArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string", short: "R" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
    strict: true,
  });
  return { repo: values.repo, help: values.help };
}

async function main() {
  let options;
  try {
    options = parseAuthArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ ${err.message}`);
    printHelp();
    process.exit(1);
  }
  if (options.help) {
    printHelp();
    process.exit(0);
  }

  try {
    const { owner, repo } = await getRepoDetails(options.repo);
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
