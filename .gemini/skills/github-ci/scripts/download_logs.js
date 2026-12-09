#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { getCurrentBranch, getOctokit, getRepoDetails } from "./auth.js";
import { findFailedRuns } from "./find_failed_runs.js";
import {
  fetchJobLog,
  isFailedJob,
  isMainModule,
  parseRunId,
  requireEqualsValue,
  requireOptionValue,
  requirePositiveInt,
} from "./utils.js";

/** Maximum length of the job-name part of a saved log file name (keeps names well under NAME_MAX). */
export const MAX_JOB_FILE_NAME_LENGTH = 100;

/**
 * Default directory for downloaded logs of a run.
 * @param {number} runId
 * @returns {string}
 */
export function defaultOutputDir(runId) {
  return `/tmp/ci-logs-${runId}`;
}

/**
 * Downloads logs for a workflow run and saves them locally.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number|string} params.runId
 * @param {string} [params.outputDir] - Defaults to /tmp/ci-logs-<run_id>
 * @param {boolean} [params.failedOnly=false]
 * @returns {Promise<{outputDir: string, jobsCount: number, skippedJobIds: Array<number>}>}
 */
export async function downloadLogs({
  octokit,
  owner,
  repo,
  runId: rawRunId,
  outputDir,
  failedOnly = false,
}) {
  const runId = parseRunId(rawRunId);
  if (runId === null) {
    throw new Error(`Invalid workflow run ID: '${rawRunId}'`);
  }
  outputDir = outputDir || defaultOutputDir(runId);
  await fs.mkdir(outputDir, { recursive: true });

  // List all jobs for the workflow run across all pages
  const jobs = octokit.paginate
    ? await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRun, {
      owner,
      repo,
      run_id: runId,
      per_page: 100,
    })
    : (
      await octokit.rest.actions.listJobsForWorkflowRun({
        owner,
        repo,
        run_id: runId,
      })
    ).data.jobs || [];

  const targetJobs = failedOnly ? jobs.filter(isFailedJob) : jobs;

  let savedCount = 0;
  const skipped = [];

  for (const job of targetJobs) {
    // fetchJobLog returns null only when the log is not (yet) available; auth
    // and other errors propagate so a bad token is never reported as success.
    const logText = await fetchJobLog({ octokit, owner, repo, jobId: job.id });
    if (logText === null) {
      skipped.push(job.id);
      continue;
    }
    const filePath = path.join(
      outputDir,
      `job-${job.id}-${safeJobFileName(job)}.log`,
    );
    await fs.writeFile(filePath, logText, "utf8");
    savedCount++;
  }

  return { outputDir, jobsCount: savedCount, skippedJobIds: skipped };
}

/**
 * Builds a filesystem-safe name for a job, falling back to `job_<id>` when the
 * API returns a null, missing, or empty job name. The result is capped at
 * MAX_JOB_FILE_NAME_LENGTH characters so long matrix job names cannot exceed
 * NAME_MAX; the `job-<id>` prefix added by the caller keeps names unique.
 * @param {{id: number, name?: string|null}} job
 * @returns {string}
 */
export function safeJobFileName(job) {
  const name =
    typeof job?.name === "string" && job.name.trim()
      ? job.name
      : `job_${job?.id}`;
  return name
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, MAX_JOB_FILE_NAME_LENGTH);
}

/**
 * Parses command-line arguments for download_logs.js.
 * Supports:
 * - [run_id] [output_dir]
 * - [output_dir]
 * - [run_id]
 * - ['current', output_dir]
 * - [-o, output_dir] or [--output, output_dir] or [--output=dir]
 * - [-r, run_id] or [--run, run_id] or [--run-id, run_id] or [--run=run_id]
 * - [--failed-only] or [-f]
 * A positional that starts with a digit or `#` and has no `/` must be a valid
 * run ID (so `123abc` is an error, not an output directory). Options require a
 * value, and unknown flags or extra positional arguments are rejected.
 * @param {Array<string>} [args]
 * @returns {{runId: number|null, outputDir: string|null, failedOnly: boolean}}
 */
export function parseDownloadArgs(args = []) {
  let runId = null;
  let flagRunId = null;
  let outputDir = null;
  let failedOnly = false;

  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--failed-only" || arg === "-f") {
      failedOnly = true;
    } else if (arg === "-o" || arg === "--output") {
      outputDir = requireOptionValue(args, i++);
    } else if (arg.startsWith("--output=") || arg.startsWith("-o=")) {
      outputDir = requireEqualsValue(arg);
    } else if (arg === "-r" || arg === "--run" || arg === "--run-id") {
      flagRunId = requirePositiveInt(arg, requireOptionValue(args, i++), {
        allowHash: true,
      });
    } else if (
      arg.startsWith("-r=") ||
      arg.startsWith("--run=") ||
      arg.startsWith("--run-id=")
    ) {
      const eq = arg.indexOf("=");
      flagRunId = requirePositiveInt(arg.slice(0, eq), arg.slice(eq + 1), {
        allowHash: true,
      });
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (arg) {
      positional.push(arg);
    }
  }

  const looksLikeRunId = (value) => /^#?\d/.test(value) && !value.includes("/");
  const rest = [...positional];
  if (rest.length > 0 && (looksLikeRunId(rest[0]) || rest[0] === "current")) {
    const first = rest.shift();
    if (first !== "current") {
      runId = requirePositiveInt("run_id", first, { allowHash: true });
    }
  }
  if (rest.length > 0 && !outputDir) {
    outputDir = rest.shift();
    if (runId === null && rest.length > 0 && looksLikeRunId(rest[0])) {
      runId = requirePositiveInt("run_id", rest.shift(), { allowHash: true });
    }
  }
  if (rest.length > 0) {
    throw new Error(`Unexpected argument: ${rest[0]}`);
  }
  if (flagRunId !== null) {
    if (runId !== null && runId !== flagRunId) {
      throw new Error(`Conflicting run IDs: ${runId} and ${flagRunId}`);
    }
    runId = flagRunId;
  }

  if (runId && !outputDir) {
    outputDir = defaultOutputDir(runId);
  }

  return { runId, outputDir, failedOnly };
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: download_logs.js [run_id] [output_dir] [--failed-only]
   or: download_logs.js [-r run_id] [-o output_dir] [-f]

Arguments:
  run_id                       Workflow run ID (default: latest failed run on current branch)
  output_dir                   Directory path to save downloaded logs (default: /tmp/ci-logs-<run_id>).
                               A positional starting with a digit is read as a run ID; use -o or a
                               path containing '/' (e.g. ./2024-logs) for such directory names.

Options:
  -r, --run, --run-id <id>     Workflow run ID to download
  -o, --output <dir>           Output directory path for saved logs
  -f, --failed-only            Download logs only for failed, timed out, cancelled, or in-progress jobs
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
  let parsedArgs;
  try {
    parsedArgs = parseDownloadArgs(args);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
  const {
    runId: parsedRunId,
    outputDir: parsedOutputDir,
    failedOnly,
  } = parsedArgs;
  let runId = parsedRunId;
  let outputDir = parsedOutputDir;

  const { owner, repo } = await getRepoDetails();
  const octokit = await getOctokit();

  if (!runId) {
    const branch = await getCurrentBranch();
    console.log(`Finding latest failed run for branch '${branch || "all"}'...`);
    const failedRuns = await findFailedRuns({
      octokit,
      owner,
      repo,
      branch,
      limit: 1,
    });
    if (failedRuns.length === 0) {
      console.log("No failed workflow runs found to download logs for.");
      return;
    }
    runId = failedRuns[0].id;
    if (!outputDir) {
      outputDir = defaultOutputDir(runId);
    }
  }

  try {
    const scopeDesc = failedOnly ? "failed job logs" : "job logs";
    console.log(
      `Downloading ${scopeDesc} for run #${runId} to ${outputDir}...`,
    );
    const result = await downloadLogs({
      octokit,
      owner,
      repo,
      runId,
      outputDir,
      failedOnly,
    });
    console.log(
      `✅ Successfully saved ${result.jobsCount} job log(s) to: ${result.outputDir}`,
    );
    if (result.skippedJobIds.length > 0) {
      console.log(
        `⚠️  Logs not yet available for job(s): ${result.skippedJobIds.join(", ")}`,
      );
    }
  } catch (err) {
    console.error(`❌ Error downloading logs: ${err.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
