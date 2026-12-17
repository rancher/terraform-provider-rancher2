#!/usr/bin/env node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { simpleGit } from "simple-git";
import { isMainModule } from "./is-main-module.js";
import { assertPlainBranchName } from "./push.js";

const execFileAsync = promisify(execFile);

/**
 * @typedef {object} RefChange
 * @property {string} ref Remote-tracking ref without the `refs/remotes/` prefix, e.g. `origin/main`.
 * @property {'new'|'updated'|'deleted'|'unchanged'} change
 * @property {string} [from] Previous commit.
 * @property {string} [to] New commit.
 */

/**
 * Validates fetch options. Branches must be plain branch names: a refspec (`src:dst`, `+src`)
 * would write to arbitrary local refs, which is what the command hook blocks for raw git.
 * @param {{remote?: string, branches?: Array<string>, all?: boolean}} options
 */
export function validateFetchOptions({ remote, branches = [], all = false }) {
  if (all && (remote || branches.length > 0)) {
    throw new Error(
      "--all fetches every remote and cannot be combined with a remote or branch.",
    );
  }
  if (
    remote !== undefined &&
    (!remote || remote.startsWith("-") || /[\s:]/.test(remote))
  ) {
    throw new Error(`Invalid remote name '${remote}'.`);
  }
  for (const branch of branches) {
    assertPlainBranchName(branch);
    // git fetch reads `tag <name>` as refs/tags/<name>:refs/tags/<name>, which writes a local tag
    if (branch === "tag") {
      throw new Error(
        "'tag' is a git fetch keyword, not a branch name; fetch tags with a plain fetch of the remote.",
      );
    }
    // HEAD and full ref names are valid to git but never map to refs/remotes/<remote>/<branch>,
    // so they would land only in FETCH_HEAD and look like a missing branch.
    if (branch === "HEAD" || branch.startsWith("refs/")) {
      throw new Error(
        `'${branch}' is not a short branch name; pass the short branch name, e.g. 'main' or 'fix/my-branch'.`,
      );
    }
  }
}

/**
 * Lists remote-tracking refs and their commits.
 * @param {import('simple-git').SimpleGit} git
 * @param {Array<string>} remotes
 * @returns {Promise<Map<string, string>>}
 */
async function listRemoteRefs(git, remotes) {
  const raw = await git.raw([
    "for-each-ref",
    "--format=%(objectname) %(refname) %(symref)",
    ...remotes.map((r) => `refs/remotes/${r}/`),
  ]);
  const refs = new Map();
  for (const line of raw.split("\n")) {
    const [sha, refname, symref] = line.split(" ");
    // Skip symbolic refs such as origin/HEAD; they mirror another branch.
    if (sha && refname && !symref) {
      refs.set(refname.replace(/^refs\/remotes\//, ""), sha);
    }
  }
  return refs;
}

/**
 * Compares remote-tracking refs before and after a fetch.
 * @param {Map<string, string>} before
 * @param {Map<string, string>} after
 * @param {Array<string>} [requested] Refs that were asked for explicitly; reported even if unchanged.
 * @returns {Array<RefChange>}
 */
export function diffRefs(before, after, requested = []) {
  const changes = [];
  for (const [ref, to] of after) {
    const from = before.get(ref);
    if (!from) {
      changes.push({ ref, change: "new", to });
    } else if (from !== to) {
      changes.push({ ref, change: "updated", from, to });
    } else if (requested.includes(ref)) {
      changes.push({ ref, change: "unchanged", to });
    }
  }
  for (const [ref, from] of before) {
    if (!after.has(ref)) {
      changes.push({ ref, change: "deleted", from });
    }
  }
  return changes.sort((a, b) => a.ref.localeCompare(b.ref));
}

/**
 * Default limit for one fetch.
 */
export const FETCH_TIMEOUT_MS = 120_000;

/**
 * Builds the environment for a fetch that never prompts: git's credential prompt is disabled and,
 * unless the user configured their own SSH command, ssh runs in batch mode (no host-key or
 * passphrase prompts).
 * @param {import('simple-git').SimpleGit} git
 * @returns {Promise<NodeJS.ProcessEnv>}
 */
export async function nonInteractiveEnv(git) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) {
    const configured = await git
      .getConfig("core.sshCommand")
      .catch(() => ({ value: null }));
    if (!configured?.value) {
      env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    }
  }
  return env;
}

/**
 * Turns a failed git fetch into an error that says what went wrong and what to do next.
 * @param {any} err The execFile rejection.
 * @param {{source: string, target: string, timeoutMs: number}} context
 * @returns {Error}
 */
export function explainFetchError(err, { source, target, timeoutMs }) {
  // execFile kills the child when output passes maxBuffer, so this must be checked before
  // `killed`, which would otherwise report it as a timeout
  if (err?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new Error(
      `git fetch from '${source}' printed more output than fetch.js can buffer and was stopped. Fetch fewer branches at a time.`,
      { cause: err },
    );
  }
  if (err?.killed) {
    return new Error(
      `git fetch from '${source}' timed out after ${Math.round(timeoutMs / 1000)}s. Check the network and that the remote does not need interactive authentication.`,
      { cause: err },
    );
  }
  const message =
    `${err?.stderr || ""}`.trim() || String(err?.message || err).trim();
  if (/couldn't find remote ref/i.test(message)) {
    return new Error(
      `${message}\nThe branch does not exist on '${target}'. Check the name (find_pr.js shows a PR's head branch).`,
      { cause: err },
    );
  }
  if (/terminal prompts disabled/i.test(message)) {
    return new Error(
      `${message}\n'${target}' needs credentials. Configure a git credential helper or SSH key; fetch.js never prompts.`,
      { cause: err },
    );
  }
  return new Error(message, { cause: err });
}

/**
 * Fetches from a remote (default `origin`) or from every remote, updating remote-tracking
 * branches only. Local branches and the working tree are never touched.
 * @param {object} [params]
 * @param {import('simple-git').SimpleGit} [params.git]
 * @param {string} [params.remote] Remote to fetch from (default: origin).
 * @param {Array<string>} [params.branches] Branches to fetch (default: all branches of the remote).
 * @param {boolean} [params.all] Fetch every configured remote.
 * @param {boolean} [params.prune] Delete remote-tracking branches that no longer exist on the remote.
 *   With branches listed, git only prunes within those branches.
 * @param {number} [params.timeoutMs] Give up on a fetch that runs longer than this (default 2 minutes).
 * @returns {Promise<{remotes: Array<string>, changes: Array<RefChange>, missing: Array<string>}>}
 *   `missing` lists requested refs that git fetched without creating a remote-tracking branch.
 */
export async function fetchRemote({
  git = simpleGit(),
  remote,
  branches = [],
  all = false,
  prune = false,
  timeoutMs = FETCH_TIMEOUT_MS,
} = {}) {
  validateFetchOptions({ remote, branches, all });
  const configured = (await git.getRemotes()).map((r) => r.name);
  if (configured.length === 0) {
    throw new Error("No git remotes are configured.");
  }
  const target = remote ?? "origin";
  if (!all && !configured.includes(target)) {
    throw new Error(
      `Remote '${target}' is not configured. Configured remotes: ${configured.join(", ")}.`,
    );
  }
  const remotes = all ? configured : [target];

  const before = await listRemoteRefs(git, remotes);
  const args = ["fetch"];
  if (prune) {
    args.push("--prune");
  }
  if (all) {
    args.push("--all");
  } else {
    args.push(target, ...branches);
  }
  try {
    // A credential prompt on the terminal would hang an agent, so fail instead. simple-git's
    // environment guard rejects GIT_* variables, so this one call goes through execFile.
    const cwd = (await git.revparse(["--show-toplevel"])).trim();
    await execFileAsync("git", args, {
      cwd,
      env: await nonInteractiveEnv(git),
      maxBuffer: 16 * 1024 * 1024,
      // A stalled network or an SSH prompt git cannot disable must not block forever
      timeout: timeoutMs,
      killSignal: "SIGTERM",
    });
  } catch (err) {
    // With --all the failing remote is not known, so name every remote rather than the default one
    const named = all ? remotes.join(", ") : target;
    throw explainFetchError(err, { source: named, target: named, timeoutMs });
  }
  const after = await listRemoteRefs(git, remotes);
  const requested = branches.map((b) => `${target}/${b}`);
  // With a narrowed fetch refspec (e.g. a single-branch clone) git only writes FETCH_HEAD
  const missing = requested.filter((ref) => !after.has(ref));
  return { remotes, changes: diffRefs(before, after, requested), missing };
}

/**
 * Formats fetch results as human-readable text.
 * @param {{remotes: Array<string>, changes: Array<RefChange>, missing?: Array<string>}} result
 * @returns {string}
 */
export function formatFetchResult({ remotes, changes, missing = [] }) {
  const lines = [`✅ Fetched ${remotes.join(", ")}.`];
  const moved = changes.filter((c) => c.change !== "unchanged");
  if (moved.length === 0) {
    lines.push("Remote-tracking branches were already up to date.");
  }
  for (const c of changes) {
    if (c.change === "new") {
      lines.push(`  new        ${c.ref} -> ${c.to.slice(0, 12)}`);
    } else if (c.change === "updated") {
      lines.push(
        `  updated    ${c.ref} ${c.from.slice(0, 12)}..${c.to.slice(0, 12)}`,
      );
    } else if (c.change === "deleted") {
      lines.push(`  deleted    ${c.ref} (was ${c.from.slice(0, 12)})`);
    } else {
      lines.push(`  unchanged  ${c.ref} at ${c.to.slice(0, 12)}`);
    }
  }
  for (const ref of missing) {
    lines.push(
      `⚠️  ${ref} was fetched to FETCH_HEAD but has no remote-tracking branch; the remote's fetch refspec ` +
        "does not include it, so rebase.js and other scripts cannot use that ref name.",
    );
  }
  return lines.join("\n");
}

/**
 * Parses CLI arguments for fetch.js.
 * @param {Array<string>} [args]
 * @returns {{help: boolean, json: boolean, all: boolean, prune: boolean, remote?: string, branches: Array<string>}}
 */
export function parseFetchArgs(args = []) {
  const options = {
    help: false,
    json: false,
    all: false,
    prune: false,
    branches: [],
  };
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      options.help = true;
      return options;
    }
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--all") {
      options.all = true;
    } else if (arg === "-p" || arg === "--prune") {
      options.prune = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (positionals.length > 0) {
    options.remote = positionals[0];
    options.branches = positionals.slice(1);
  }
  validateFetchOptions(options);
  return options;
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: fetch.js [remote] [branch...] [--prune] [--json]
       fetch.js --all [--prune] [--json]

Downloads commits from a remote and updates its remote-tracking branches (for example
origin/main). Local branches and the working tree are never changed. Prints which
remote-tracking branches are new, updated, or deleted. Use it instead of 'git fetch'.

Arguments:
  remote          Remote to fetch from (default: origin)
  branch          Only fetch these branches. Plain branch names only; refspecs such as
                  'main:main' or '+main' are rejected

Options:
      --all       Fetch every configured remote
  -p, --prune     Delete remote-tracking branches that no longer exist on the remote
                  (with branches listed, only those branches are pruned)
      --json      Output the result as JSON
  -h, --help      Show this help message

Examples:
  node ./scripts/fetch.js
  node ./scripts/fetch.js origin fix/my-branch
  node ./scripts/fetch.js upstream main
  node ./scripts/fetch.js --all --prune

To update a local branch afterwards, rebase it onto the fetched ref with rebase.js.
`);
}

async function main() {
  let options;
  try {
    options = parseFetchArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`❌ Error: ${err.message}\nRun with --help for usage.`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  const { json, ...fetchOptions } = options;
  delete fetchOptions.help;
  const result = await fetchRemote(fetchOptions);
  console.log(
    json ? JSON.stringify(result, null, 2) : formatFetchResult(result),
  );
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ Error: ${String(err?.message || err).trim()}`);
    process.exitCode = 1;
  });
}
