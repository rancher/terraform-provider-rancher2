/**
 * Approved retry helper with exponential backoff for remote API calls.
 *
 * Every remote call (Octokit/REST/GraphQL, fetch, network `gh`/`git` commands) must run inside a
 * callback passed directly to `withRetry`; this is enforced by the rulecheck `remote-call-retry`
 * rule. This file is the canonical copy: identical copies live in
 * `.gemini/skills/<skill>/scripts/lib/with-retry.js` and the rule fails if any copy drifts.
 *
 * The delay before retry number n (0-based) is `min(baseDelayMs * multiplier ** n, maxDelayMs)`,
 * optionally with up to 25% jitter added (still capped at `maxDelayMs`). No retry ever waits less
 * than `MIN_DELAY_MS` (3 seconds): smaller `baseDelayMs` and `maxDelayMs` values are raised to it.
 */

export const MIN_DELAY_MS = 3000;

export const DEFAULT_RETRY_OPTIONS = Object.freeze({
  maxAttempts: 4,
  baseDelayMs: MIN_DELAY_MS,
  maxDelayMs: 60000,
  multiplier: 2,
  jitter: true,
});

const JITTER = 0.25;

const RETRYABLE_STATUSES = [408, 429, 500, 502, 503, 504];

const RETRYABLE_CODES = [
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
];

// CLI output of a transient failure. The status forms cover gh ("HTTP 503: ..."), curl and git
// ("The requested URL returned error: 503") and status lines ("HTTP/2 503"), for exactly the
// RETRYABLE_STATUSES (408, 429, 500, 502, 503, 504), so API and CLI calls retry the same statuses.
// Keep it in line with RETRY_TRANSIENT_PATTERN in lib/retry.sh.
const TRANSIENT_OUTPUT =
  /timed out|timeout|connection reset|connection refused|could not resolve host|temporary failure in name resolution|tls handshake|(http( error)?[: ]+|http\/[\d.]+ +|returned error:? *)(408|429|50[0234])\b|too many requests|rate limit/i;

function positiveOr(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Applies defaults. Invalid values are never an error: they fall back to the defaults so backoff
 * is always exponential and bounded. Delays below `MIN_DELAY_MS` are raised to it.
 * @param {object} [options]
 * @returns {object}
 */
function normalize(options = {}) {
  return {
    ...options,
    maxAttempts: Math.floor(
      positiveOr(options.maxAttempts, DEFAULT_RETRY_OPTIONS.maxAttempts),
    ),
    baseDelayMs: Math.max(
      MIN_DELAY_MS,
      positiveOr(options.baseDelayMs, DEFAULT_RETRY_OPTIONS.baseDelayMs),
    ),
    maxDelayMs: Math.max(
      MIN_DELAY_MS,
      positiveOr(options.maxDelayMs, DEFAULT_RETRY_OPTIONS.maxDelayMs),
    ),
    multiplier:
      options.multiplier > 1
        ? options.multiplier
        : DEFAULT_RETRY_OPTIONS.multiplier,
    jitter: options.jitter ?? DEFAULT_RETRY_OPTIONS.jitter,
  };
}

/**
 * Returns the pre-jitter delay before retry number `attempt` (0-based).
 * @param {number} attempt
 * @param {object} [options] - `baseDelayMs`, `maxDelayMs`, `multiplier`
 * @returns {number} Milliseconds
 */
export function computeBackoffMs(attempt, options = {}) {
  const o = normalize(options);
  const n = Math.max(0, Math.floor(attempt) || 0);
  return Math.min(o.baseDelayMs * o.multiplier ** n, o.maxDelayMs);
}

/**
 * Default retry predicate: HTTP 408/429/5xx, GitHub rate-limit 403s, transient network error
 * codes, and CLI failures whose output looks transient. Everything else (e.g. 404, 422, auth
 * failures) fails fast.
 * @param {any} err
 * @returns {boolean}
 */
export function isRetryableError(err) {
  const status = err?.status ?? err?.response?.status;
  // A failed child process (execFileSync) reports its exit code (0-255) as `status`. Only HTTP
  // error statuses (400-599) are classified here, so a CLI failure falls through to its output
  // below.
  if (typeof status === "number" && status >= 400 && status <= 599) {
    if (status === 403) {
      const headers = err.response?.headers ?? {};
      return (
        headers["retry-after"] !== undefined ||
        headers["x-ratelimit-remaining"] === "0"
      );
    }
    return RETRYABLE_STATUSES.includes(status);
  }
  const code = err?.code ?? err?.cause?.code;
  if (RETRYABLE_CODES.includes(code)) {
    return true;
  }
  return TRANSIENT_OUTPUT.test(`${err?.stderr ?? ""}\n${err?.message ?? ""}`);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Calls `fn` until it succeeds, throws a non-retryable error, or `maxAttempts` is reached.
 * The error from the last attempt is rethrown unchanged, so callers can keep checking
 * `err.status` and similar fields.
 * @template T
 * @param {(attempt: number) => T | Promise<T>} fn - Receives the 0-based attempt number
 * @param {object} [options]
 * @param {number} [options.maxAttempts] - Total attempts including the first (default 4)
 * @param {number} [options.baseDelayMs] - Delay before the first retry (default and minimum 3000)
 * @param {number} [options.maxDelayMs] - Cap for every delay (default 60000, minimum 3000)
 * @param {number} [options.multiplier] - Growth factor, must be > 1 (default 2)
 * @param {boolean} [options.jitter] - Add up to 25% random jitter (default true)
 * @param {(err: any) => boolean} [options.isRetryable] - Default `isRetryableError`
 * @param {(info: { attempt: number, delayMs: number, error: any }) => void} [options.onRetry]
 * @param {(ms: number) => Promise<void>} [options.sleep] - Test seam
 * @param {() => number} [options.random] - Test seam returning [0, 1)
 * @returns {Promise<T>}
 */
export async function withRetry(fn, options = {}) {
  const o = normalize(options);
  const isRetryable = o.isRetryable ?? isRetryableError;
  const sleep = o.sleep ?? defaultSleep;
  const random = o.random ?? Math.random;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= o.maxAttempts - 1 || !isRetryable(err)) {
        throw err;
      }
      const backoff = computeBackoffMs(attempt, o);
      const delayMs = o.jitter
        ? Math.min(o.maxDelayMs, backoff * (1 + JITTER * random()))
        : backoff;
      o.onRetry?.({ attempt: attempt + 1, delayMs, error: err });
      await sleep(delayMs);
    }
  }
}
