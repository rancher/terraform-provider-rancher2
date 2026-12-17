#!/usr/bin/env node
import { getOctokit, getRepoDetails, parseRepoSpec } from "./auth.js";
import {
  FAILED_JOB_CONCLUSIONS,
  fetchJobLog,
  isMainModule,
  parseRunRef,
  requireEqualsValue,
  requireOptionValue,
  requirePositiveInt,
  scriptPath,
  summarizeRun,
} from "./utils.js";

const ANSI_REGEX = new RegExp(
  String.fromCharCode(27) + "\\[[0-9;]*[a-zA-Z]",
  "g",
);
const TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

/** Default maximum number of log lines printed per job. */
export const DEFAULT_LOG_LIMIT = 200;

/**
 * Cleans one raw job log line: strips the byte order mark, ANSI escape codes,
 * a trailing carriage return, and (unless timestamps is set) the leading ISO
 * timestamp GitHub adds to every line.
 * @param {string} line
 * @param {{timestamps?: boolean}} [options]
 * @returns {string}
 */
export function cleanLogLine(line, { timestamps = false } = {}) {
  let out = String(line ?? "")
    .replace(/^\uFEFF/, "")
    .replace(ANSI_REGEX, "")
    .replace(/\r$/, "");
  if (!timestamps) {
    out = out.replace(TIMESTAMP_PREFIX, "");
  }
  return out;
}

/**
 * Builds a line predicate for --grep.
 * @param {string} pattern
 * @param {{fixed?: boolean, ignoreCase?: boolean}} [options]
 * @returns {(line: string) => boolean}
 */
export function buildLogMatcher(
  pattern,
  { fixed = false, ignoreCase = false } = {},
) {
  if (fixed) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    return (line) => (ignoreCase ? line.toLowerCase() : line).includes(needle);
  }
  let regex;
  try {
    regex = new RegExp(pattern, ignoreCase ? "i" : "");
  } catch (err) {
    throw new Error(
      `Invalid --grep regex '${pattern}': ${err.message} (use -F to match it literally)`,
      {
        cause: err,
      },
    );
  }
  return (line) => regex.test(line);
}

/**
 * Finds matching lines with surrounding context, merging overlapping windows.
 * Line numbers are 1-based positions in the job log.
 * @param {Array<string>} lines
 * @param {(line: string) => boolean} matcher
 * @param {number} [context=0]
 * @returns {{blocks: Array<Array<{line: number, text: string, match: boolean}>>, matchCount: number}}
 */
export function grepLogLines(lines, matcher, context = 0) {
  const blocks = [];
  let current = null;
  let lastEnd = -1;
  let matchCount = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!matcher(lines[i])) {
      continue;
    }
    matchCount++;
    const start = Math.max(0, i - context);
    const end = Math.min(lines.length - 1, i + context);
    if (!current || start > lastEnd + 1) {
      current = [];
      blocks.push(current);
      lastEnd = start - 1;
    }
    for (let j = lastEnd + 1; j <= end; j++) {
      current.push({
        line: j + 1,
        text: lines[j],
        match: j === i || matcher(lines[j]),
      });
    }
    lastEnd = Math.max(lastEnd, end);
  }
  return { blocks, matchCount };
}

/**
 * Flattens grep blocks into entries (with `{separator: true}` between
 * non-adjacent blocks), keeping at most limit line entries.
 * @param {Array<Array<object>>} blocks
 * @param {number} limit
 * @returns {{entries: Array<object>, truncated: boolean}}
 */
export function flattenBlocks(blocks, limit) {
  const entries = [];
  let count = 0;
  for (const block of blocks) {
    if (count >= limit) {
      return { entries, truncated: true };
    }
    if (entries.length > 0) {
      entries.push({ separator: true });
    }
    for (const entry of block) {
      if (count >= limit) {
        return { entries, truncated: true };
      }
      entries.push(entry);
      count++;
    }
  }
  return { entries, truncated: false };
}

/**
 * Returns the last limit lines of a log as numbered entries.
 * @param {Array<string>} lines
 * @param {number} limit
 * @returns {{entries: Array<{line: number, text: string}>, omitted: number}}
 */
export function tailLogLines(lines, limit) {
  const start = Math.max(0, lines.length - limit);
  return {
    entries: lines
      .slice(start)
      .map((text, i) => ({ line: start + i + 1, text })),
    omitted: start,
  };
}

/**
 * Filters jobs by --job (numeric ID, or case-insensitive name substring) and --failed.
 * With idOnly (the job came from a /job/<id> URL), only the job ID is matched, so an ID
 * missing from the run is an error rather than a name match on its digits.
 * @param {Array<object>} jobs
 * @param {{job?: string, failed?: boolean, idOnly?: boolean}} [filters]
 * @returns {Array<object>}
 */
export function selectJobs(jobs, { job, failed = false, idOnly = false } = {}) {
  let selected = jobs;
  if (job) {
    const wanted = String(job).trim();
    const byId = /^\d+$/.test(wanted)
      ? jobs.filter((j) => String(j.id) === wanted)
      : [];
    selected =
      byId.length > 0 || idOnly
        ? byId
        : jobs.filter((j) =>
          (j.name || "").toLowerCase().includes(wanted.toLowerCase()),
        );
    if (selected.length === 0) {
      const names = jobs.map((j) => `'${j.name}' (${j.id})`).join(", ");
      const what = idOnly
        ? `No job has ID ${wanted}`
        : `No job matches '${wanted}'`;
      throw new Error(`${what}. Jobs in this run: ${names || "none"}`);
    }
  }
  if (failed) {
    selected = selected.filter((j) => FAILED_JOB_CONCLUSIONS.has(j.conclusion));
  }
  return selected;
}

/**
 * Formats the elapsed time between two timestamps (e.g. `1h 2m`, `3m 4s`, `5s`).
 * @param {string} [start]
 * @param {string} [end]
 * @returns {string} The duration, or '' when either timestamp is missing or invalid
 */
export function formatDuration(start, end) {
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) {
    return "";
  }
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}h ${m}m`;
  }
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/**
 * Reduces a job API object to the fields used in output.
 * @param {object} job
 * @returns {object}
 */
export function summarizeJob(job) {
  return {
    id: job.id,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    // Re-running a job keeps its name; the attempt tells which run these results came from.
    runAttempt: job.run_attempt,
    startedAt: job.started_at,
    completedAt: job.completed_at,
    url: job.html_url,
    failedSteps: (job.steps || [])
      .filter((s) => FAILED_JOB_CONCLUSIONS.has(s.conclusion))
      .map((s) => ({
        number: s.number,
        name: s.name,
        conclusion: s.conclusion,
      })),
  };
}

/**
 * Requires a non-negative integer option value.
 * @param {string} flag
 * @param {string} value
 * @returns {number}
 */
function requireNonNegativeInt(flag, value) {
  if (!/^\d+$/.test(String(value).trim())) {
    throw new Error(
      `Invalid value for ${flag}: '${value}' (expected a non-negative integer)`,
    );
  }
  return Number(value);
}

/**
 * Parses CLI arguments for view_run.js. Options require a value (a --grep
 * pattern may start with '-'), unknown flags and extra positional arguments are
 * rejected, -i/-F/-C require --grep, and --grep implies --log.
 * @param {Array<string>} [args]
 * @returns {{runRef: string, repo?: string, job?: string, failed: boolean, log: boolean, grep?: string,
 *   ignoreCase: boolean, fixedStrings: boolean, context: number, limit: number, json: boolean,
 *   timestamps: boolean, help?: boolean}}
 */
export function parseViewRunArgs(args = []) {
  const opts = {
    runRef: undefined,
    repo: undefined,
    job: undefined,
    failed: false,
    log: false,
    grep: undefined,
    ignoreCase: false,
    fixedStrings: false,
    context: 0,
    limit: DEFAULT_LOG_LIMIT,
    json: false,
    timestamps: false,
  };
  let contextSet = false;
  let limitSet = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      // Checked here, not with args.includes(), so '--grep -h' stays a pattern
      return { ...opts, help: true };
    } else if (a === "-R" || a === "--repo") {
      opts.repo = requireOptionValue(args, i++);
    } else if (a.startsWith("-R=") || a.startsWith("--repo=")) {
      opts.repo = requireEqualsValue(a);
    } else if (a === "-j" || a === "--job") {
      opts.job = requireOptionValue(args, i++);
    } else if (a.startsWith("-j=") || a.startsWith("--job=")) {
      opts.job = requireEqualsValue(a);
    } else if (a === "--grep") {
      if (args[i + 1] === undefined || args[i + 1] === "") {
        throw new Error("Missing value for --grep");
      }
      opts.grep = args[++i];
    } else if (a.startsWith("--grep=")) {
      opts.grep = requireEqualsValue(a);
    } else if (a === "-C" || a === "--context") {
      opts.context = requireNonNegativeInt(a, requireOptionValue(args, i++));
      contextSet = true;
    } else if (a.startsWith("-C=") || a.startsWith("--context=")) {
      opts.context = requireNonNegativeInt(
        a.slice(0, a.indexOf("=")),
        requireEqualsValue(a),
      );
      contextSet = true;
    } else if (a === "-n" || a === "--limit") {
      opts.limit = requirePositiveInt(a, requireOptionValue(args, i++));
      limitSet = true;
    } else if (a.startsWith("-n=") || a.startsWith("--limit=")) {
      opts.limit = requirePositiveInt(
        a.slice(0, a.indexOf("=")),
        requireEqualsValue(a),
      );
      limitSet = true;
    } else if (a === "-i" || a === "--ignore-case") {
      opts.ignoreCase = true;
    } else if (a === "-F" || a === "--fixed-strings") {
      opts.fixedStrings = true;
    } else if (a === "--failed") {
      opts.failed = true;
    } else if (a === "--log") {
      opts.log = true;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--timestamps") {
      opts.timestamps = true;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown option: ${a}`);
    } else if (opts.runRef === undefined) {
      opts.runRef = a;
    } else {
      throw new Error(`Unexpected argument: ${a}`);
    }
  }

  if (opts.runRef === undefined) {
    throw new Error(
      "Missing run ID or URL (find one with list_runs.js or find_failed_runs.js)",
    );
  }
  if (parseRunRef(opts.runRef) === null) {
    throw new Error(`Invalid run ID or URL: '${opts.runRef}'`);
  }
  if (opts.repo !== undefined && !parseRepoSpec(opts.repo)) {
    throw new Error(`Invalid --repo '${opts.repo}' (expected 'owner/repo')`);
  }
  if (
    opts.grep === undefined &&
    (opts.ignoreCase || opts.fixedStrings || contextSet)
  ) {
    throw new Error("-i, -F, and -C only apply with --grep <pattern>");
  }
  if (!opts.log && opts.grep === undefined && (limitSet || opts.timestamps)) {
    throw new Error(
      "-n and --timestamps only apply with --log or --grep <pattern>",
    );
  }
  if (opts.grep !== undefined) {
    opts.log = true;
  }
  return opts;
}

/**
 * Resolves the repository and run for a run reference, rejecting a --repo that
 * conflicts with the repository in a run URL.
 * @param {string} runRef
 * @param {string} [repoOverride]
 * @returns {{runId: number, repoSpec?: string, jobId?: number, attempt?: number}}
 */
export function resolveRunTarget(runRef, repoOverride) {
  const ref = parseRunRef(runRef);
  if (ref === null) {
    throw new Error(`Invalid run ID or URL: '${runRef}'`);
  }
  const urlRepo = ref.owner ? `${ref.owner}/${ref.repo}` : undefined;
  if (urlRepo && repoOverride) {
    const override = parseRepoSpec(repoOverride);
    if (
      !override ||
      override.owner.toLowerCase() !== ref.owner.toLowerCase() ||
      override.repo.toLowerCase() !== ref.repo.toLowerCase()
    ) {
      throw new Error(
        `Conflicting repositories: --repo ${repoOverride} but the run URL is in ${urlRepo}`,
      );
    }
  }
  const target = { runId: ref.runId, repoSpec: repoOverride || urlRepo };
  if (ref.jobId) {
    target.jobId = ref.jobId;
  }
  if (ref.attempt) {
    target.attempt = ref.attempt;
  }
  return target;
}

/**
 * Fetches a workflow run, its jobs (filtered by job/failed), and optionally
 * each selected job's log as a tail (--log) or as grep matches (--grep).
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number} params.runId
 * @param {string} [params.job]
 * @param {boolean} [params.failed]
 * @param {boolean} [params.log]
 * @param {string} [params.grep]
 * @param {boolean} [params.ignoreCase]
 * @param {boolean} [params.fixedStrings]
 * @param {number} [params.context]
 * @param {number} [params.limit]
 * @param {boolean} [params.timestamps]
 * @param {number} [params.attempt] - Show this run attempt instead of the latest one
 * @param {boolean} [params.jobIdOnly] - Match `job` by ID only (it came from a /job/<id> URL)
 * @returns {Promise<{run: object, jobs: Array<object>, totalJobs: number, logs?: Array<object>}>}
 */
export async function viewRun({
  octokit,
  owner,
  repo,
  runId,
  job,
  failed = false,
  log = false,
  grep,
  ignoreCase = false,
  fixedStrings = false,
  context = 0,
  limit = DEFAULT_LOG_LIMIT,
  timestamps = false,
  attempt,
  jobIdOnly = false,
}) {
  // Validate the pattern before any API call.
  const matcher =
    grep !== undefined
      ? buildLogMatcher(grep, { fixed: fixedStrings, ignoreCase })
      : null;

  let run;
  let jobsEndpoint;
  let jobsParams;
  let byJobId = false;
  if (attempt) {
    ({ data: run } = await octokit.rest.actions.getWorkflowRunAttempt({
      owner,
      repo,
      run_id: runId,
      attempt_number: attempt,
    }));
    jobsEndpoint = octokit.rest.actions.listJobsForWorkflowRunAttempt;
    jobsParams = {
      owner,
      repo,
      run_id: runId,
      attempt_number: attempt,
      per_page: 100,
    };
  } else {
    ({ data: run } = await octokit.rest.actions.getWorkflowRun({
      owner,
      repo,
      run_id: runId,
    }));
    jobsEndpoint = octokit.rest.actions.listJobsForWorkflowRun;
    // A numeric job ID may belong to an earlier attempt (e.g. a job URL from before a re-run),
    // so search every attempt for it; names match only the latest attempt's jobs.
    byJobId = job !== undefined && /^\d+$/.test(String(job).trim());
    jobsParams = {
      owner,
      repo,
      run_id: runId,
      per_page: 100,
      filter: byJobId ? "all" : "latest",
    };
  }
  const allJobs = octokit.paginate
    ? await octokit.paginate(jobsEndpoint, jobsParams)
    : (await jobsEndpoint(jobsParams)).data.jobs || [];
  // Jobs from every attempt are only fetched to find a numeric ID; counts and the name
  // fallback use the latest attempt so re-runs are not listed once per attempt.
  const latestJobs =
    byJobId && run?.run_attempt
      ? allJobs.filter(
        (j) =>
          j.run_attempt === undefined || j.run_attempt === run.run_attempt,
      )
      : allJobs;
  const idMatch = byJobId
    ? allJobs.find((j) => String(j.id) === String(job).trim())
    : undefined;
  const jobs = selectJobs(idMatch ? allJobs : latestJobs, {
    job,
    failed,
    idOnly: jobIdOnly,
  });
  // A job from an earlier attempt is counted among that attempt's jobs ("job 1 of 3").
  const countedJobs =
    idMatch?.run_attempt !== undefined &&
    run?.run_attempt &&
    idMatch.run_attempt !== run.run_attempt
      ? allJobs.filter((j) => j.run_attempt === idMatch.run_attempt)
      : latestJobs;
  const result = { run, jobs, totalJobs: countedJobs.length };
  if (attempt) {
    // download_logs.js saves only the latest attempt's jobs, so its hint has to say so
    result.requestedAttempt = attempt;
  }
  if (!log && !matcher) {
    return result;
  }

  result.logs = [];
  for (const j of jobs) {
    const text = await fetchJobLog({ octokit, owner, repo, jobId: j.id });
    if (text === null) {
      result.logs.push({
        job: j,
        unavailable: true,
        totalLines: 0,
        entries: [],
      });
      continue;
    }
    const lines = text.split("\n").map((l) => cleanLogLine(l, { timestamps }));
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    if (matcher) {
      const { blocks, matchCount } = grepLogLines(lines, matcher, context);
      const { entries, truncated } = flattenBlocks(blocks, limit);
      result.logs.push({
        job: j,
        unavailable: false,
        totalLines: lines.length,
        matchCount,
        entries,
        truncated,
      });
    } else {
      const { entries, omitted } = tailLogLines(lines, limit);
      result.logs.push({
        job: j,
        unavailable: false,
        totalLines: lines.length,
        entries,
        omitted,
      });
    }
  }
  return result;
}

/**
 * Converts a viewRun result to the `--json` output shape.
 * @param {{run: object, jobs: Array<object>, totalJobs: number, logs?: Array<object>}} result
 * @returns {object}
 */
export function toJsonResult(result) {
  const out = {
    run: summarizeRun(result.run),
    totalJobs: result.totalJobs,
    jobs: result.jobs.map(summarizeJob),
  };
  if (result.logs) {
    out.logs = result.logs.map((l) => {
      const entry = {
        jobId: l.job.id,
        jobName: l.job.name,
        unavailable: l.unavailable,
        totalLines: l.totalLines,
        lines: l.entries.filter((e) => !e.separator),
      };
      if (l.matchCount !== undefined) {
        entry.matchCount = l.matchCount;
        entry.truncated = l.truncated;
      }
      if (l.omitted !== undefined) {
        entry.omitted = l.omitted;
      }
      return entry;
    });
  }
  return out;
}

/**
 * Formats a viewRun result as human-readable text.
 * @param {{run: object, jobs: Array<object>, totalJobs: number, logs?: Array<object>}} result
 * @param {{grep?: string, limit?: number, repoSpec?: string}} [options] - repoSpec: 'owner/repo'
 *   named in the download hint so the copied command targets the same repository
 * @returns {string}
 */
export function formatViewRun(
  result,
  { grep, limit = DEFAULT_LOG_LIMIT, repoSpec } = {},
) {
  const { run, jobs, totalJobs, logs } = result;
  const out = [];
  const attempt = run.run_attempt ? ` (attempt ${run.run_attempt})` : "";
  out.push(`Run:      ${run.name} #${run.run_number}${attempt} [id ${run.id}]`);
  if (run.display_title && run.display_title !== run.name) {
    out.push(`Title:    ${run.display_title}`);
  }
  out.push(
    `Status:   ${run.status}${run.conclusion ? ` / ${run.conclusion}` : ""}`,
  );
  const actor = run.actor?.login ? ` by ${run.actor.login}` : "";
  out.push(
    `Trigger:  ${run.event} on ${run.head_branch} @ ${(run.head_sha || "").slice(0, 7)}${actor}`,
  );
  out.push(`Created:  ${run.created_at} | Updated: ${run.updated_at}`);
  out.push(`URL:      ${run.html_url}`);

  const shown =
    jobs.length === totalJobs
      ? `${totalJobs}`
      : `${jobs.length} of ${totalJobs} shown`;
  out.push("", `Jobs (${shown}):`);
  if (jobs.length === 0) {
    out.push("  (no matching jobs)");
  }
  for (const j of jobs) {
    const state = j.conclusion || j.status;
    const symbol =
      state === "success" ? "✓" : FAILED_JOB_CONCLUSIONS.has(state) ? "X" : "•";
    const duration = formatDuration(j.started_at, j.completed_at);
    // A job selected by ID may come from an earlier attempt than the run header shows
    const jobAttempt =
      j.run_attempt && run.run_attempt && j.run_attempt !== run.run_attempt
        ? ` (attempt ${j.run_attempt})`
        : "";
    out.push(
      `  ${symbol} ${j.name} [id ${j.id}]${jobAttempt} ${state}${duration ? ` (${duration})` : ""}`,
    );
    for (const s of summarizeJob(j).failedSteps) {
      out.push(`      Failed step #${s.number}: ${s.name} (${s.conclusion})`);
    }
  }

  if (!logs) {
    out.push(
      "",
      "Logs: add --log (last lines per job), --failed, --job <name|id>, or --grep <pattern> [-i] [-F] [-C <n>]",
    );
    return out.join("\n");
  }

  let capped = false;
  for (const l of logs) {
    out.push("");
    if (l.unavailable) {
      out.push(
        `=== Log: ${l.job.name} [id ${l.job.id}] (unavailable: expired or not yet generated) ===`,
      );
      continue;
    }
    if (l.matchCount !== undefined) {
      out.push(
        `=== Log: ${l.job.name} [id ${l.job.id}] (${l.matchCount} match(es) for ${JSON.stringify(grep)} in ${l.totalLines} lines) ===`,
      );
      capped = capped || l.truncated;
    } else {
      const range =
        l.omitted > 0
          ? `last ${l.entries.length} of ${l.totalLines} lines`
          : `${l.totalLines} lines`;
      out.push(`=== Log: ${l.job.name} [id ${l.job.id}] (${range}) ===`);
      capped = capped || l.omitted > 0;
    }
    for (const e of l.entries) {
      if (e.separator) {
        out.push("--");
      } else {
        const marker = e.match === undefined ? " " : e.match ? ":" : "-";
        out.push(`${String(e.line).padStart(6)}${marker} ${e.text}`);
      }
    }
  }
  if (capped) {
    // download_logs.js lists the latest attempt's jobs, which are not the ones shown for
    // an /attempts/<n> URL or a job ID from before a re-run
    const earlierAttempt =
      result.requestedAttempt !== undefined ||
      logs.some(
        (l) =>
          l.job.run_attempt &&
          run.run_attempt &&
          l.job.run_attempt !== run.run_attempt,
      );
    out.push(
      "",
      `Output capped at ${limit} lines per job. Raise -n, narrow with --job/--failed/--grep, or run`,
      `node ${scriptPath("download_logs.js")} ${result.run?.id ?? "<run_id>"}${repoSpec ? ` -R ${repoSpec}` : ""} and search the printed directory with node ${scriptPath("search_logs.js")} <dir> <pattern>.`,
    );
    if (earlierAttempt) {
      out.push(
        "download_logs.js saves the latest attempt's job logs, which may not be the attempt shown here.",
      );
    }
  }
  return out.join("\n");
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: view_run.js <run_id|run_url> [options]

Shows a workflow run: its status, jobs, and failed steps, and optionally job logs
(tail or grep with context). Replaces 'gh run view', 'gh run view --log | grep',
and 'gh run view --log-failed'.

Arguments:
  run_id|run_url               Run ID (12345 or #12345) or URL
                               (https://github.com/<owner>/<repo>/actions/runs/<id>[/job/<job_id>][/attempts/<n>]);
                               a URL sets the repository, a /job/<id> URL selects that job,
                               and an /attempts/<n> URL shows that attempt

Options:
  -R, --repo <owner/repo>      Target repository (overrides GH_REPO and git remote detection)
  -j, --job <name|id>          Only this job: numeric job ID or case-insensitive name substring
      --failed                 Only failed jobs (failure, timed_out, startup_failure, cancelled)
      --log                    Print the last -n lines of each selected job's log
      --grep <pattern>         Print only log lines matching the regex (implies --log); the pattern
                               may start with '-'
  -i, --ignore-case            Case-insensitive --grep
  -F, --fixed-strings          Treat the --grep pattern as a literal string
  -C, --context <num>          Lines of context around each --grep match (default: 0)
  -n, --limit <num>            Maximum log lines printed per job (default: ${DEFAULT_LOG_LIMIT})
      --timestamps             Keep the ISO timestamp GitHub prefixes to every log line
      --json                   Output the run, jobs, and log lines as JSON
  -h, --help                   Show this help message

Log lines are numbered by their position in the job log; ':' marks a match and
'-' a context line, like grep.

Examples:
  node view_run.js 48398384061
  node view_run.js 48398384061 -R rancher/terraform-provider-rancher2 --grep "Ready for QA" -i -C 5
  node view_run.js 48398384061 --failed --log -n 100
  node view_run.js https://github.com/owner/repo/actions/runs/123/job/456 --grep "##[error]" -F

Environment Variables:
  GH_REPO / GITHUB_REPOSITORY  Target repository in 'owner/repo' format (overrides git remote detection)
  GITHUB_TOKEN / GH_TOKEN      GitHub authentication token (falls back to 'gh auth token')
`);
}

/**
 * Picks the job and attempt to show: an explicit -j/--job wins over the job in a /job/<id> URL.
 * A job from a URL is matched by ID only.
 * @param {{job?: string}} opts - Parsed CLI options
 * @param {{jobId?: number|string, attempt?: number}} target - Result of resolveRunTarget
 * @returns {{job: string|undefined, attempt: number|undefined, jobIdOnly: boolean}}
 */
export function buildViewRunParams(opts, target) {
  const fromUrl = opts.job === undefined && Boolean(target.jobId);
  return {
    job: opts.job ?? (fromUrl ? String(target.jobId) : undefined),
    attempt: target.attempt,
    jobIdOnly: fromUrl,
  };
}

async function main() {
  const args = process.argv.slice(2);
  let opts;
  let target;
  try {
    opts = parseViewRunArgs(args);
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    target = resolveRunTarget(opts.runRef, opts.repo);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }

  const { owner, repo } = await getRepoDetails(target.repoSpec);
  const octokit = await getOctokit();
  const { job, attempt, jobIdOnly } = buildViewRunParams(opts, target);

  try {
    const result = await viewRun({
      ...opts,
      octokit,
      owner,
      repo,
      runId: target.runId,
      job,
      attempt,
      jobIdOnly,
    });
    if (opts.json) {
      console.log(JSON.stringify(toJsonResult(result), null, 2));
    } else {
      console.log(
        formatViewRun(result, {
          grep: opts.grep,
          limit: opts.limit,
          repoSpec: `${owner}/${repo}`,
        }),
      );
    }
  } catch (err) {
    console.error(
      `❌ Error viewing workflow run ${target.runId} in ${owner}/${repo}: ${err.message}`,
    );
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(`❌ ${err?.message || err}`);
    process.exitCode = 1;
  });
}
