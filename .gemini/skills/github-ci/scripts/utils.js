#!/usr/bin/env node
import { Buffer } from "node:buffer";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Job conclusions treated as failures. `cancelled` is included because jobs
 * killed by a sibling failure (fail-fast matrices) or by a run timeout carry
 * the evidence needed to diagnose the run.
 */
export const FAILED_JOB_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "startup_failure",
  "cancelled",
]);

/**
 * Job statuses whose logs are worth inspecting before a conclusion exists.
 * In-progress jobs expose partial logs; queued/waiting jobs have none.
 */
export const PARTIAL_LOG_JOB_STATUSES = new Set(["in_progress"]);

/**
 * Reports whether a workflow job failed or is still running with partial logs.
 * @param {{conclusion?: string|null, status?: string|null}} job
 * @returns {boolean}
 */
export function isFailedJob(job) {
  return (
    FAILED_JOB_CONCLUSIONS.has(job?.conclusion) ||
    PARTIAL_LOG_JOB_STATUSES.has(job?.status)
  );
}

/**
 * Parses a strictly positive decimal integer. The whole string must be digits
 * (an optional leading `#` is accepted when allowHash is set), so values such
 * as `123abc`, `1e3`, or `12.5` are rejected instead of being truncated.
 * @param {string|number} value
 * @param {{allowHash?: boolean}} [options]
 * @returns {number|null} The parsed integer, or null when invalid
 */
export function parsePositiveInt(value, { allowHash = false } = {}) {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  let str = String(value).trim();
  if (allowHash) {
    str = str.replace(/^#/, "");
  }
  if (!/^\d+$/.test(str)) {
    return null;
  }
  const parsed = Number(str);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Parses a workflow run ID such as `12345` or `#12345`.
 * @param {string|number} value
 * @returns {number|null}
 */
export function parseRunId(value) {
  return parsePositiveInt(value, { allowHash: true });
}

/**
 * Parses a numeric flag value, throwing a descriptive error when invalid.
 * @param {string} flag - Flag name used in the error message
 * @param {string} value
 * @param {{allowHash?: boolean}} [options]
 * @returns {number}
 */
export function requirePositiveInt(flag, value, options) {
  const parsed = parsePositiveInt(value, options);
  if (parsed === null) {
    throw new Error(
      `Invalid value for ${flag}: '${value}' (expected a positive integer)`,
    );
  }
  return parsed;
}

/**
 * Reports whether an Octokit error is an authentication/authorization failure.
 * @param {{status?: number}} err
 * @returns {boolean}
 */
export function isAuthError(err) {
  return err?.status === 401 || err?.status === 403;
}

/**
 * Reports whether an Octokit error means the job log is not available
 * (not yet produced, expired, or never created).
 * @param {{status?: number}} err
 * @returns {boolean}
 */
export function isLogUnavailableError(err) {
  return err?.status === 404 || err?.status === 410;
}

/**
 * Decodes a job log response body into UTF-8 text.
 * @param {unknown} data
 * @returns {string}
 */
export function decodeLogData(data) {
  if (data === null || data === undefined) {
    return "";
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return Buffer.from(data).toString("utf8");
  }
  return typeof data === "string" ? data : String(data);
}

/**
 * Downloads the log text for a single job.
 * Returns null when the log is unavailable (404/410). Every other error,
 * including authentication failures (401/403), is rethrown.
 * @param {object} params
 * @param {import('octokit').Octokit} params.octokit
 * @param {string} params.owner
 * @param {string} params.repo
 * @param {number} params.jobId
 * @returns {Promise<string|null>}
 */
export async function fetchJobLog({ octokit, owner, repo, jobId }) {
  try {
    const response = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
      owner,
      repo,
      job_id: jobId,
    });
    return decodeLogData(response.data);
  } catch (err) {
    if (isLogUnavailableError(err)) {
      return null;
    }
    err.message = `Failed to download logs for job ${jobId}: ${err.message}`;
    throw err;
  }
}

/**
 * Reports whether the module identified by metaUrl is the process entry point.
 * Compares canonical real paths so invocation through symlinked directories
 * (e.g. `.agents/skills -> ../.gemini/skills`), relative paths, or a script
 * path without the `.js` extension still resolves to the same file. ESM
 * `import.meta.url` is always the real path, so a plain string or basename
 * comparison against `process.argv[1]` is unreliable.
 * @param {string} metaUrl - The caller's `import.meta.url`
 * @returns {boolean}
 */
export function isMainModule(metaUrl) {
  if (!process.argv[1]) {
    return false;
  }
  try {
    // Resolve the entry the same way Node does (adds `.js` when the path has no extension).
    const entry = createRequire(metaUrl).resolve(path.resolve(process.argv[1]));
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}

/**
 * Prints help and usage information.
 */
export function printHelp() {
  console.log(`Usage: utils.js

Shared helpers for the github-ci scripts (job failure classification, strict
numeric argument parsing, log download error handling, entry-point detection).
This module is imported by the other scripts and performs no action itself.

Options:
  -h, --help                   Show this help message
`);
}

if (isMainModule(import.meta.url)) {
  printHelp();
}
