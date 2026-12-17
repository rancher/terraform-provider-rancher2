/**
 * Exponential backoff for retryable errors from remote model APIs.
 *
 * A retryable error is retried up to MODEL_MAX_RETRIES times. The delay starts at 3 seconds and
 * doubles on each retry (3, 6, 12, 24, 48 s); up to 25% jitter is added on top, and the result is
 * capped at 60 seconds. Anything not listed here fails fast.
 *
 * Google can place the account on a degraded service with model restrictions, which answers with
 * 429 (RESOURCE_EXHAUSTED) or 409 (ABORTED); those are retryable like any transient failure.
 *
 * The orchestrator (.gemini/tools/orchestrator/lib/backoff.js) and the exercise tool
 * (.gemini/tools/exercise/lib/backoff.js) keep identical copies of this file, because tools must
 * not import each other's code.
 */

/** Delay before the first retry, and the lower bound of every delay. */
export const MIN_DELAY_MS = 3000;

/** Upper bound of every delay, jitter included. */
export const MAX_DELAY_MS = 60000;

/** Retries after the first failed attempt before the error is passed on. */
export const MODEL_MAX_RETRIES = 5;

/** Largest share of the base delay added as random jitter. */
export const JITTER_RATIO = 0.25;

/** HTTP statuses that are retried: timeouts, conflicts and throttling, and server errors. */
export const RETRYABLE_HTTP_STATUSES = Object.freeze([
  408, 409, 429, 500, 502, 503, 504,
]);

/** Google API status names that are retried. They match only in capitals. */
export const RETRYABLE_STATUS_NAMES = Object.freeze([
  "RESOURCE_EXHAUSTED",
  "ABORTED",
  "UNAVAILABLE",
  "DEADLINE_EXCEEDED",
]);

/** Node.js network error codes that are retried. */
export const RETRYABLE_NETWORK_CODES = Object.freeze([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

/** Phrases that mark a message as retryable (matched case-insensitively). */
export const RETRYABLE_PHRASES = Object.freeze([
  "connection reset",
  "connection refused",
  "connection aborted",
  "socket hang up",
  "temporary failure in name resolution",
  "rate limit",
  "rate-limit",
  "ratelimit",
  "overloaded",
  "try again later",
]);

const HTTP_STATUSES = new Set(RETRYABLE_HTTP_STATUSES);
const STATUS_NAMES = new Set(RETRYABLE_STATUS_NAMES);
const NETWORK_CODES = new Set(RETRYABLE_NETWORK_CODES);
const CODE_TEXT = new RegExp(
  `\\b(?:${[...RETRYABLE_HTTP_STATUSES, ...RETRYABLE_STATUS_NAMES, ...RETRYABLE_NETWORK_CODES].join("|")})\\b`,
);
const PHRASE_TEXT = new RegExp(
  RETRYABLE_PHRASES.map((p) => p.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")).join(
    "|",
  ),
  "i",
);

/**
 * Waits for the given number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Computes the delay before a retry.
 * @param {number} retry - Zero-based retry index (0 for the first retry)
 * @param {() => number} [random=Math.random] - Source of numbers in [0, 1)
 * @returns {number} The delay in milliseconds, between MIN_DELAY_MS and MAX_DELAY_MS
 */
export function backoffDelayMs(retry, random = Math.random) {
  const exponent = Math.min(Math.max(0, Math.trunc(Number(retry)) || 0), 30);
  const base = Math.min(MIN_DELAY_MS * 2 ** exponent, MAX_DELAY_MS);
  const share = Math.min(Math.max(Number(random()) || 0, 0), 1);
  return Math.min(Math.round(base * (1 + JITTER_RATIO * share)), MAX_DELAY_MS);
}

/**
 * Reads a property without letting a throwing getter escape.
 * @param {unknown} obj
 * @param {string} prop
 * @returns {unknown}
 */
function readProp(obj, prop) {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) {
    return undefined;
  }
  try {
    return obj[prop];
  } catch (err) {
    void err;
    return undefined;
  }
}

/**
 * Classifies a status or code field.
 * @param {unknown} value
 * @returns {'retry'|'fail'|null} null when the value is not a recognised status or code
 */
function classifyField(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (STATUS_NAMES.has(trimmed) || NETWORK_CODES.has(trimmed)) {
      return "retry";
    }
  }
  const numeric =
    typeof value === "string" && /^\s*\d{3}\s*$/.test(value)
      ? Number(value)
      : value;
  if (
    typeof numeric !== "number" ||
    !Number.isInteger(numeric) ||
    numeric < 100 ||
    numeric > 599
  ) {
    return null;
  }
  return HTTP_STATUSES.has(numeric) ? "retry" : "fail";
}

/**
 * Reports whether an error from a model API is worth retrying.
 *
 * The status and code fields of the error, its response and its cause decide when one of them
 * holds a listed status, a Google status name or a network code; an unlisted HTTP status fails
 * fast. Otherwise the message is matched against the same lists and RETRYABLE_PHRASES. An
 * AbortError from a cancelled request is never retryable.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableModelError(err) {
  if (!err || readProp(err, "name") === "AbortError") {
    return false;
  }
  const response = readProp(err, "response");
  const cause = readProp(err, "cause");
  const fields = [
    readProp(err, "status"),
    readProp(err, "code"),
    readProp(response, "status"),
    readProp(cause, "status"),
    readProp(cause, "code"),
  ];
  let sawStatus = false;
  for (const field of fields) {
    const kind = classifyField(field);
    if (kind === "retry") {
      return true;
    }
    sawStatus ||= kind === "fail";
  }
  if (sawStatus) {
    return false;
  }
  let text = readProp(err, "message");
  if (typeof text !== "string") {
    text = typeof err === "string" ? err : "";
  }
  return CODE_TEXT.test(text) || PHRASE_TEXT.test(text);
}
