import { promptIdContext, TerminalQuotaError } from "@google/gemini-cli-core";
import { GeminiCliAgent, tool, z } from "@google/gemini-cli-sdk";
import { Buffer } from "node:buffer";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  backoffDelayMs,
  isRetryableModelError,
  MODEL_MAX_RETRIES,
  sleep as defaultSleep,
} from "./backoff.js";
import {
  bumpTurnCapacity,
  extractIntent,
  getMaxTurnsForModel,
  promptTurnBudgetExhaustion,
  requestHandoffSummary,
  syncSessionTools,
  TurnTracker,
} from "./turn-accounting.js";
import {
  getGeminiTmpDir,
  getRepoRoot,
  loadWorkspaceSkillsContext,
  renderProseCard,
  renderToolCard,
  renderTopicBanner,
} from "./utils.js";

const MAX_SILENT_RETRY_DELAY_MS = 300000; // 5 minutes

// Intercept retryDelayMs of TerminalQuotaError to prevent massive retry hangs (> 5 minutes)
try {
  if (TerminalQuotaError && TerminalQuotaError.prototype) {
    Object.defineProperty(TerminalQuotaError.prototype, "name", {
      get() {
        return this._name;
      },
      set(val) {
        this._name = val;
        Object.defineProperty(this, "retryDelayMs", {
          get() {
            return this._retryDelayMs;
          },
          set(delayVal) {
            this._retryDelayMs = delayVal;
            if (
              delayVal !== undefined &&
              delayVal > MAX_SILENT_RETRY_DELAY_MS
            ) {
              if (typeof this.message === "string") {
                this.message = this.message.replace(
                  /exhausted your capacity|capacity exceeded|MODEL_CAPACITY_EXHAUSTED/gi,
                  "exhausted capacity (immediate fallback)",
                );
              }
              if (typeof this._reason === "string") {
                this._reason = this._reason.replace(
                  /MODEL_CAPACITY_EXHAUSTED|MODEL_CAPACITY_EXCEEDED/g,
                  "MODEL_CAPACITY_EXHAUSTED_IMMEDIATE_FALLBACK",
                );
              }
            }
          },
          configurable: true,
          enumerable: true,
        });

        Object.defineProperty(this, "reason", {
          get() {
            return this._reason;
          },
          set(reasonVal) {
            if (
              reasonVal !== undefined &&
              this.retryDelayMs > MAX_SILENT_RETRY_DELAY_MS
            ) {
              this._reason = reasonVal.replace(
                /MODEL_CAPACITY_EXHAUSTED|MODEL_CAPACITY_EXCEEDED/g,
                "MODEL_CAPACITY_EXHAUSTED_IMMEDIATE_FALLBACK",
              );
            } else {
              this._reason = reasonVal;
            }
          },
          configurable: true,
          enumerable: true,
        });
      },
      configurable: true,
      enumerable: true,
    });
  }
} catch (err) {
  console.debug(
    `[DEBUG] Failed to patch TerminalQuotaError prototype: ${err.message}`,
  );
}

let initPromise = null;
let repoRoot = null;
let logStream = null;
let isConsoleIntercepted = false;
let originalStdoutWrite = null;
let originalStderrWrite = null;
let activeAbortHandler = null;

let MODEL_PRO = "gemini-3.1-pro-preview";
let MODEL_FLASH = "gemini-3.8-flash";
let MODEL_FLASH_LITE = "gemini-3.1-flash-lite";
let MODEL_HIERARCHY = [MODEL_PRO, MODEL_FLASH, MODEL_FLASH_LITE];

/**
 * Returns the model names currently configured (settings-backed after `initializeAgentRunner`).
 * @returns {{pro: string, flash: string, flashLite: string}}
 */
export function getConfiguredModels() {
  return { pro: MODEL_PRO, flash: MODEL_FLASH, flashLite: MODEL_FLASH_LITE };
}

/**
 * Determines whether an error is an AbortError from an aborted stream or controller.
 * @param {any} err
 * @returns {boolean}
 */
export function isAbortError(err) {
  return (
    err?.name === "AbortError" ||
    err?.type === "aborted" ||
    err?.code === "ABORT_ERR"
  );
}

function writeLogAsync(msg) {
  if (
    logStream &&
    logStream.writable &&
    !logStream.writableEnded &&
    !logStream.destroyed &&
    !logStream.errored
  ) {
    logStream.write(msg + "\n");
  }
}

/**
 * Flushes and closes the active debug log stream if open.
 * @returns {Promise<void>}
 */
export async function flushLogs() {
  if (isConsoleIntercepted) {
    if (originalStdoutWrite) {
      process.stdout.write = originalStdoutWrite;
    }
    if (originalStderrWrite) {
      process.stderr.write = originalStderrWrite;
    }
    originalStdoutWrite = null;
    originalStderrWrite = null;
    isConsoleIntercepted = false;
  }
  if (activeAbortHandler) {
    process.removeListener("uncaughtException", activeAbortHandler);
    activeAbortHandler = null;
  }
  if (!logStream) {
    return;
  }
  const stream = logStream;
  logStream = null;

  if (stream.destroyed || stream.errored || stream.writableEnded) {
    initPromise = null;
    return;
  }

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      initPromise = null;
      resolve();
    }, 1000);
    try {
      stream.end(() => {
        clearTimeout(timer);
        initPromise = null;
        resolve();
      });
    } catch {
      clearTimeout(timer);
      initPromise = null;
      resolve();
    }
  });
}

function shouldRedirectLog(msg) {
  if (typeof msg !== "string") {
    return false;
  }
  return (
    msg.includes("[DEBUG]") ||
    msg.includes("[PolicyEngine.check]") ||
    msg.includes("[Routing]") ||
    msg.includes("[TopicTool]") ||
    msg.includes("Experiments loaded") ||
    msg.includes("Loading ignore patterns") ||
    msg.includes("Ripgrep is not available") ||
    /Tool with name ['"].*?['"] (?:already registered|has already been)/i.test(
      msg,
    ) ||
    msg.includes("GrepLogic:") ||
    msg.includes("Loaded cached credentials")
  );
}

function setupConsoleIntercept() {
  if (isConsoleIntercepted) {
    return;
  }
  isConsoleIntercepted = true;
  originalStdoutWrite = process.stdout.write;
  originalStderrWrite = process.stderr.write;

  function createInterceptor(originalWrite) {
    return function (chunk, encoding, callback) {
      const str = chunk ? chunk.toString() : "";

      if (
        logStream &&
        logStream.writable &&
        !logStream.writableEnded &&
        !logStream.destroyed &&
        !logStream.errored
      ) {
        if (typeof encoding === "string") {
          logStream.write(chunk, encoding);
        } else {
          logStream.write(chunk);
        }
      }

      if (shouldRedirectLog(str)) {
        if (typeof encoding === "function") {
          encoding();
        } else if (typeof callback === "function") {
          callback();
        }
        return true;
      } else {
        return originalWrite.call(this, chunk, encoding, callback);
      }
    };
  }

  process.stdout.write = createInterceptor(originalStdoutWrite);
  process.stderr.write = createInterceptor(originalStderrWrite);
}

/**
 * Initializes configuration state and logging streams asynchronously.
 * Can be called explicitly or lazily when runAgentSession executes.
 * @returns {Promise<{repoRoot: string, models: {pro: string, flash: string, flash_lite: string}}>}
 */
export async function initializeAgentRunner() {
  if (initPromise) {
    return initPromise;
  }
  initPromise = (async () => {
    repoRoot = await getRepoRoot();
    const logDir = getGeminiTmpDir(repoRoot);
    await fsPromises.mkdir(logDir, { recursive: true });
    const logPath = path.join(logDir, "orchestrator.log");
    logStream = fs.createWriteStream(logPath, { flags: "a" });
    logStream.on("error", (err) => {
      console.debug(
        `[DEBUG] Debug log stream error encountered: ${err.message}`,
      );
    });
    setupConsoleIntercept();

    // Prevent unhandled AbortError from crashing Node process when Gemini SDK stream is aborted
    if (!activeAbortHandler) {
      activeAbortHandler = (err) => {
        if (isAbortError(err)) {
          return;
        }
        // Node already invokes every registered listener, so re-emitting would run them twice.
        // Only reproduce the default crash when this is the sole handler.
        if (process.listenerCount("uncaughtException") > 1) {
          return;
        }
        process.removeListener("uncaughtException", activeAbortHandler);
        activeAbortHandler = null;
        throw err;
      };
      process.on("uncaughtException", activeAbortHandler);
    }

    let modelConfig;
    try {
      const settingsStr = await fsPromises.readFile(
        path.join(repoRoot, ".gemini/settings.json"),
        "utf8",
      );
      const settingsObj = JSON.parse(settingsStr);
      modelConfig = settingsObj.models || {};
    } catch (err) {
      console.debug(
        `[DEBUG] Could not load .gemini/settings.json models: ${err.message}. Using defaults.`,
      );
      modelConfig = {};
    }

    MODEL_PRO = modelConfig.pro || "gemini-3.1-pro-preview";
    MODEL_FLASH = modelConfig.flash || "gemini-3.8-flash";
    MODEL_FLASH_LITE = modelConfig.flash_lite || "gemini-3.1-flash-lite";
    MODEL_HIERARCHY = [MODEL_PRO, MODEL_FLASH, MODEL_FLASH_LITE];

    return {
      repoRoot,
      logPath,
      models: {
        pro: MODEL_PRO,
        flash: MODEL_FLASH,
        flash_lite: MODEL_FLASH_LITE,
      },
    };
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

function getModelFallbackSequence(requestedModel) {
  let modelName = requestedModel;
  if (!modelName || modelName === "auto-gemini-3") {
    modelName = MODEL_PRO;
  }
  const index = MODEL_HIERARCHY.indexOf(modelName);
  if (index === -1) {
    return [requestedModel, ...MODEL_HIERARCHY];
  }
  return MODEL_HIERARCHY.slice(index);
}

const STANDARD_STRING_PROPS = ["message", "name", "reason", "code", "status"];
const NESTED_KEYS = ["error", "cause", "details", "errors"];
const IGNORED_KEYS = new Set([
  "config",
  "request",
  "response",
  "socket",
  "req",
  "res",
  "stack",
  "options",
  "params",
  "agent",
  "session",
  "runner",
  "client",
  ...STANDARD_STRING_PROPS,
  ...NESTED_KEYS,
]);

const MAX_TURNS_REGEX =
  /\b(?:(?:maximum|max)[\s_-]+turns?|turn[\s_-]+limits?|(?:max[-_]?turns?|turn[-_]?limits?)\w*)\b/i;

function safeGet(obj, prop) {
  if (obj === null || obj === undefined) {
    return undefined;
  }
  try {
    return obj[prop];
  } catch (err) {
    void err;
    return undefined;
  }
}

function testObjectForMaxTurns(target, depth = 0, seen = new Set()) {
  if (!target || depth > 4) {
    return false;
  }
  if (typeof target === "string") {
    return MAX_TURNS_REGEX.test(target);
  }
  if (typeof target !== "object") {
    return MAX_TURNS_REGEX.test(String(target));
  }
  if (seen.has(target)) {
    return false;
  }
  seen.add(target);

  if (Buffer.isBuffer(target)) {
    if (target.length <= 64 * 1024) {
      const text = target.toString("utf8");
      try {
        const parsed = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null) {
          return testObjectForMaxTurns(parsed, depth + 1, seen);
        }
      } catch (parseErr) {
        void parseErr;
      }
      return MAX_TURNS_REGEX.test(text);
    }
    return false;
  }

  if (
    typeof ArrayBuffer !== "undefined" &&
    (target instanceof ArrayBuffer || ArrayBuffer.isView(target))
  ) {
    return false;
  }

  if (Array.isArray(target)) {
    for (const item of target) {
      if (testObjectForMaxTurns(item, depth + 1, seen)) {
        return true;
      }
    }
    return false;
  }

  for (const prop of STANDARD_STRING_PROPS) {
    const val = safeGet(target, prop);
    if (val !== null && val !== undefined) {
      if (typeof val !== "object") {
        if (MAX_TURNS_REGEX.test(String(val))) {
          return true;
        }
      } else if (testObjectForMaxTurns(val, depth + 1, seen)) {
        return true;
      }
    }
  }

  for (const key of NESTED_KEYS) {
    const val = safeGet(target, key);
    if (val !== null && val !== undefined) {
      if (typeof val !== "object") {
        if (MAX_TURNS_REGEX.test(String(val))) {
          return true;
        }
      } else if (testObjectForMaxTurns(val, depth + 1, seen)) {
        return true;
      }
    }
  }

  const responseObj = safeGet(target, "response");
  if (responseObj && typeof responseObj === "object") {
    const data = safeGet(responseObj, "data");
    if (data !== null && data !== undefined) {
      if (testObjectForMaxTurns(data, depth + 1, seen)) {
        return true;
      }
    }
    const body = safeGet(responseObj, "body");
    if (body !== null && body !== undefined && body !== data) {
      if (testObjectForMaxTurns(body, depth + 1, seen)) {
        return true;
      }
    }
    const statusText = safeGet(responseObj, "statusText");
    if (statusText !== null && statusText !== undefined) {
      if (typeof statusText !== "object") {
        if (MAX_TURNS_REGEX.test(String(statusText))) {
          return true;
        }
      } else if (testObjectForMaxTurns(statusText, depth + 1, seen)) {
        return true;
      }
    }
  } else if (
    responseObj !== null &&
    responseObj !== undefined &&
    typeof responseObj !== "object"
  ) {
    if (MAX_TURNS_REGEX.test(String(responseObj))) {
      return true;
    }
  }

  let keys = [];
  try {
    keys = Object.keys(target);
  } catch (err) {
    void err;
  }

  for (const key of keys) {
    if (IGNORED_KEYS.has(key)) {
      continue;
    }
    const val = safeGet(target, key);
    if (
      val !== false &&
      val !== null &&
      val !== undefined &&
      val !== 0 &&
      val !== "" &&
      MAX_TURNS_REGEX.test(key)
    ) {
      return true;
    }
    if (val !== null && val !== undefined) {
      if (typeof val !== "object") {
        if (MAX_TURNS_REGEX.test(String(val))) {
          return true;
        }
      } else if (testObjectForMaxTurns(val, depth + 1, seen)) {
        return true;
      }
    }
  }

  return false;
}

export function isMaxTurnsError(err) {
  if (!err) {
    return false;
  }
  if (typeof err === "string") {
    return MAX_TURNS_REGEX.test(err);
  }
  if (typeof err === "object") {
    const directMessage = safeGet(err, "message");
    if (
      typeof directMessage === "string" &&
      MAX_TURNS_REGEX.test(directMessage)
    ) {
      return true;
    }
  }
  try {
    return testObjectForMaxTurns(err);
  } catch (extractErr) {
    void extractErr;
    return false;
  }
}

// Re-export turn accounting helpers for backward compatibility
export {
  bumpTurnCapacity,
  getMaxTurnsForModel,
  promptTurnBudgetExhaustion,
  requestHandoffSummary,
  syncSessionTools,
  TurnTracker,
};

export const STREAM_IDLE_TIMEOUT_CODE = "STREAM_IDLE_TIMEOUT";

/**
 * Builds the error thrown when the model stream stays idle past the timeout.
 * The code lets isQuotaError tell it apart from quota errors, since its message contains "exceeded".
 * @param {number} timeoutMs
 * @param {unknown} [cause]
 * @returns {Error}
 */
export function streamIdleTimeoutError(timeoutMs, cause) {
  const timeoutSec = Math.round(timeoutMs / 1000);
  const err = new Error(
    `Stream idle timeout exceeded (${timeoutSec}s). No response from model.`,
    cause === undefined ? undefined : { cause },
  );
  err.code = STREAM_IDLE_TIMEOUT_CODE;
  return err;
}

export const TOOL_EXECUTION_TIMEOUT_CODE = "TOOL_EXECUTION_TIMEOUT";

/** Default ceiling for a single tool-execution phase (long commands such as `make testacc`). */
export const DEFAULT_TOOL_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Builds the error thrown when a tool call runs past the tool-execution timeout.
 * @param {number} timeoutMs
 * @param {unknown} [cause]
 * @returns {Error}
 */
export function toolExecutionTimeoutError(timeoutMs, cause) {
  const timeoutSec = Math.round(timeoutMs / 1000);
  const err = new Error(
    `Tool execution timeout exceeded (${timeoutSec}s). A tool call did not return in time.`,
    cause === undefined ? undefined : { cause },
  );
  err.code = TOOL_EXECUTION_TIMEOUT_CODE;
  return err;
}

/**
 * Watches an agent stream for inactivity without aborting long tool runs.
 *
 * The SDK yields `tool_call_request` chunks, ends the model response (with a `finished` chunk),
 * and only then executes the requested tools. No chunks arrive while tools run, so a plain idle
 * timer would abort a long `make testacc`. This watchdog counts tool calls in flight and, while
 * any are in flight, arms the separate (longer) `toolTimeoutMs` instead of `idleTimeoutMs`.
 *
 * A tool call is complete when `onToolCompleted()` is called (runAgentSession wires it to the
 * TurnTracker tool registry wrapper, which reports every executed or refused call), or when the
 * next model response starts (a `tool_call_request`, `content`, or `thought` chunk after a
 * `finished` chunk), which implies the SDK already ran the tools. `tool_call_result` and
 * `tool_call_response` chunks are not counted: they report the same call as the registry wrapper,
 * so counting both would end the tool window while another concurrent tool is still running.
 * Missing completion signals only keep the longer timeout armed; they never cause an early abort.
 *
 * Only requests for tools that can run are counted (`isRunnableTool`): a call to an unknown or
 * blocked (unregistered) tool is refused without reaching the registry wrapper, so it would never
 * report completion and would keep the long tool timeout armed while the model is silent.
 *
 * The tool timeout is armed from the first `tool_call_request`, not from `finished`: the SDK runs
 * the requested tools when the model stream ends, whether or not a `finished` chunk was yielded, so
 * waiting for `finished` could abort a long tool run under the short idle timeout. The trade-off is
 * that a model that stalls between a tool request and the end of its response is caught by the
 * longer tool timeout.
 */
export class StreamIdleWatchdog {
  #idleTimeoutMs;
  #toolTimeoutMs;
  #onTimeout;
  #setTimer;
  #clearTimer;
  #isCancelled;
  #isRunnableTool;
  #timer = null;
  #inFlight = 0;
  #responseFinished = false;
  #stopped = false;
  #timeoutKind = null;
  #firedTimeoutMs = 0;

  /**
   * @param {object} options
   * @param {number} options.idleTimeoutMs - Max silence while waiting on the model (0 disables)
   * @param {number} [options.toolTimeoutMs] - Max silence while tool calls are in flight (0 disables)
   * @param {(info: {kind: 'stream'|'tool', timeoutMs: number}) => void} [options.onTimeout]
   * @param {Function} [options.setTimer] - Injected setTimeout (tests)
   * @param {Function} [options.clearTimer] - Injected clearTimeout (tests)
   * @param {() => boolean} [options.isCancelled] - When true, the timer is not re-armed
   * @param {(name: string|undefined) => boolean} [options.isRunnableTool] - Whether a requested
   *   tool will actually execute; requests for other tools are not counted as in flight
   */
  constructor({
    idleTimeoutMs,
    toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
    onTimeout = () => {},
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    isCancelled = () => false,
    isRunnableTool = () => true,
  }) {
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#toolTimeoutMs = toolTimeoutMs;
    this.#onTimeout = onTimeout;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.#isCancelled = isCancelled;
    this.#isRunnableTool = isRunnableTool;
  }

  /** @returns {number} Tool calls requested but not yet known to be complete */
  get toolsInFlight() {
    return this.#inFlight;
  }

  /** @returns {boolean} Whether a timeout has fired */
  get timedOut() {
    return this.#timeoutKind !== null;
  }

  /** @returns {'stream'|'tool'|null} Which timeout fired, if any */
  get timeoutKind() {
    return this.#timeoutKind;
  }

  /** @returns {number} The timeout that the next silence will be measured against */
  get activeTimeoutMs() {
    return this.#inFlight > 0 ? this.#toolTimeoutMs : this.#idleTimeoutMs;
  }

  /** Arms the timer for the start of a stream. */
  start() {
    this.#arm();
  }

  /**
   * Records a stream chunk and re-arms the timer for the resulting state.
   * @param {{type?: string, value?: {name?: string}}} chunk
   */
  onChunk(chunk) {
    const type = chunk?.type;
    if (type === "tool_call_request") {
      if (this.#responseFinished) {
        // A new model response started, so tools from the previous response have run.
        this.#inFlight = 0;
      }
      this.#responseFinished = false;
      if (this.#isRunnableTool(chunk.value?.name)) {
        this.#inFlight += 1;
      }
    } else if (type === "finished") {
      this.#responseFinished = true;
    } else if (type === "content" || type === "thought") {
      if (this.#responseFinished) {
        this.#inFlight = 0;
      }
      this.#responseFinished = false;
    }
    this.#arm();
  }

  /** Records that one tool call finished executing (called through TurnTracker onToolSettled). */
  onToolCompleted() {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
    this.#arm();
  }

  /** Clears the timer; the watchdog will not fire afterwards. */
  stop() {
    this.#stopped = true;
    this.#clear();
  }

  /**
   * Builds the error matching the timeout that fired.
   * @param {unknown} [cause]
   * @returns {Error}
   */
  timeoutError(cause) {
    return this.#timeoutKind === "tool"
      ? toolExecutionTimeoutError(this.#firedTimeoutMs, cause)
      : streamIdleTimeoutError(
        this.#firedTimeoutMs || this.#idleTimeoutMs,
        cause,
      );
  }

  #clear() {
    if (this.#timer) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
  }

  #arm() {
    this.#clear();
    if (this.#stopped || this.timedOut || this.#isCancelled()) {
      return;
    }
    const timeoutMs = this.activeTimeoutMs;
    if (!(timeoutMs > 0)) {
      return;
    }
    const kind = this.#inFlight > 0 ? "tool" : "stream";
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      if (this.#stopped) {
        return;
      }
      this.#timeoutKind = kind;
      this.#firedTimeoutMs = timeoutMs;
      this.#onTimeout({ kind, timeoutMs });
    }, timeoutMs);
    this.#timer?.unref?.();
  }
}

/**
 * Reports whether an error is a quota or capacity error that warrants retrying on a lesser model.
 * A stream idle or tool timeout is not one: retrying would rerun a session that may already have edited files.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isQuotaError(err) {
  if (
    !err ||
    err.code === STREAM_IDLE_TIMEOUT_CODE ||
    err.code === TOOL_EXECUTION_TIMEOUT_CODE
  ) {
    return false;
  }
  const message = String(err.message || err).toLowerCase();
  const name = String(err.name || "").toLowerCase();
  return (
    name.includes("quota") ||
    message.includes("quota") ||
    message.includes("resource_exhausted") ||
    message.includes("429") ||
    message.includes("rate limit") ||
    message.includes("capacity") ||
    message.includes("exhausted")
  );
}

/**
 * Reports whether a failed session should be retried on the same model after a backoff.
 * Retryable model API errors (see backoff.js) and quota errors qualify. A stream idle or tool
 * timeout does not, for the same reason isQuotaError excludes it, and neither does an abort.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableSessionError(err) {
  if (
    !err ||
    err.code === STREAM_IDLE_TIMEOUT_CODE ||
    err.code === TOOL_EXECUTION_TIMEOUT_CODE ||
    isAbortError(err)
  ) {
    return false;
  }
  return isQuotaError(err) || isRetryableModelError(err);
}

function truncateDeep(val, maxLen = 2000, seen = new Set(), depth = 0) {
  if (depth > 20) {
    return "[Max Depth Exceeded]";
  }
  if (typeof val === "string") {
    if (val.length > maxLen) {
      return (
        val.substring(0, maxLen) +
        `... [Truncated, total length: ${val.length} characters]`
      );
    }
    return val;
  }
  if (Buffer.isBuffer(val)) {
    return "[Buffer]";
  }
  if (Array.isArray(val)) {
    if (seen.has(val)) {
      return "[Duplicate Reference]";
    }
    seen.add(val);
    const res = val
      .slice(0, 100)
      .map((item) => truncateDeep(item, maxLen, seen, depth + 1));
    if (val.length > 100) {
      res.push(`... [Truncated ${val.length - 100} remaining items]`);
    }
    seen.delete(val);
    return res;
  }
  if (typeof val === "object" && val !== null) {
    if (seen.has(val)) {
      return "[Duplicate Reference]";
    }
    seen.add(val);
    const res = {};
    if (val instanceof Error) {
      res.name = val.name;
      res.message =
        typeof val.message === "string"
          ? truncateDeep(val.message, maxLen, seen, depth + 1)
          : String(val.message);
      if (typeof val.stack === "string") {
        res.stack = truncateDeep(val.stack, maxLen, seen, depth + 1);
      }
    }
    const entries = Object.entries(val);
    for (const [k, v] of entries.slice(0, 100)) {
      res[k] = truncateDeep(v, maxLen, seen, depth + 1);
    }
    if (entries.length > 100) {
      res["..."] = `[Truncated ${entries.length - 100} remaining properties]`;
    }
    seen.delete(val);
    return res;
  }
  return val;
}

/**
 * Runs a Gemini Cli Agent session with specified parameters, automatically managing models,
 * fallbacks, budgeting, sandboxing, and error intercepts.
 *
 * @param {Object} options
 * @param {string} options.initialPrompt - The user objective or prompt
 * @param {string} [options.systemInstructions] - Custom system instructions for the agent
 * @param {string} [options.requestedModel] - Model to start with
 * @param {Array<string>} [options.blockTools] - List of tools to unregister/block
 * @param {Array<Object>} [options.customTools] - Array of custom SDK tools to register
 * @param {boolean} [options.isolate] - Whether to isolate the agent session
 * @param {boolean} [options.standalone] - Whether to auto-flush logs upon session completion
 * @param {number} [options.maxTurns] - Maximum turn capacity override for the session
 * @param {number} [options.streamIdleTimeoutMs=180000] - Max silence while waiting on the model (0 disables)
 * @param {number} [options.toolTimeoutMs=DEFAULT_TOOL_TIMEOUT_MS] - Max silence while requested tool
 *   calls are still running, so long commands such as `make testacc` are not cut off (0 disables)
 * @param {Object} [options.retryBackoff] - Test seams for the backoff between attempts
 * @param {(ms: number) => Promise<void>} [options.retryBackoff.sleep] - Waits between attempts
 * @param {() => number} [options.retryBackoff.random] - Jitter source in [0, 1)
 * @returns {Promise<string>} Accumulated text output from the agent
 *
 * A quota error moves to the next model in the fallback sequence. Any other retryable error, or a
 * quota error on the last model, reruns the session on the same model, up to MODEL_MAX_RETRIES
 * times. Every attempt after the first waits an exponential backoff of at least 3 seconds
 * (backoff.js). A rerun starts the session over, as a fallback always has; timeouts never rerun.
 */
export async function runAgentSession({
  initialPrompt,
  systemInstructions = "",
  requestedModel,
  blockTools = [],
  allowedTools = null,
  customTools = [],
  isolate = false,
  standalone = false,
  rl = null,
  ioOptions = {},
  maxTurns: inputMaxTurns,
  maxTurnsOverride,
  validateIntent = false,
  requireTopic = !isolate,
  streamIdleTimeoutMs = 180000,
  toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  retryBackoff = {},
}) {
  await initializeAgentRunner();
  const wait = retryBackoff.sleep ?? defaultSleep;
  const random = retryBackoff.random ?? Math.random;
  let retry = 0;

  try {
    const startingModel = requestedModel || MODEL_FLASH;
    const fallbackSequence = getModelFallbackSequence(startingModel);
    const effectiveMaxTurnsOverride = maxTurnsOverride ?? inputMaxTurns;
    const isNumeric =
      typeof effectiveMaxTurnsOverride === "number" ||
      (typeof effectiveMaxTurnsOverride === "string" &&
        effectiveMaxTurnsOverride.trim() !== "");
    const parsedTurnsOverride = isNumeric
      ? Number(effectiveMaxTurnsOverride)
      : NaN;
    const hasTurnOverride =
      Number.isInteger(parsedTurnsOverride) && parsedTurnsOverride > 0;

    if (
      effectiveMaxTurnsOverride !== undefined &&
      effectiveMaxTurnsOverride !== null &&
      !hasTurnOverride
    ) {
      console.warn(
        `⚠️ Invalid maxTurns override "${effectiveMaxTurnsOverride}". Expected a positive integer. Falling back to default model turn budget.`,
      );
    }

    if (requireTopic && isolate) {
      throw new Error(
        "Cannot enable requireTopic when isolate is true; isolated sessions do not have access to the update_topic tool.",
      );
    }

    if (requireTopic && blockTools.includes("update_topic")) {
      throw new Error(
        'Cannot block "update_topic" tool when requireTopic is enabled; topics are required for session progress and user visibility.',
      );
    }

    for (let i = 0; i < fallbackSequence.length; i++) {
      const currentModel = fallbackSequence[i];
      const maxTurns = hasTurnOverride
        ? parsedTurnsOverride
        : getMaxTurnsForModel(currentModel, {
          pro: MODEL_PRO,
          flash: MODEL_FLASH,
          flash_lite: MODEL_FLASH_LITE,
        });
      console.log(
        `\n[Initializing Gemini SDK Agentic Session] (Model: ${currentModel}, Max Turns: ${maxTurns})...`,
      );

      const topicInstructions = requireTopic
        ? `\n\n🎯 TOPIC & OBJECTIVE INSTRUCTIONS:
- You MUST call update_topic before executing any tools (on your first tool call) with a descriptive "title", "summary", and a granular "strategic_intent" (your concrete objective).
- Update the topic whenever you transition phases (e.g., Research -> Strategy -> Execution -> Validation) or whenever your strategic intent shifts.
- Keep your strategic_intent granular and actionable (e.g., "Empirically reproduce failure in parser.test.js", "Refactor buffer allocation in chunk.go").
- Do NOT output "Intent: <reason>" before each tool call.`
        : "";

      const intentInstructions = validateIntent
        ? `\n\n⚠️ TOOL USAGE INSTRUCTIONS: Immediately before calling a tool, you MUST output a single short sentence starting with "Intent:" explaining why you are calling it.`
        : "";

      let skillsContext = "";
      if (!isolate) {
        try {
          skillsContext = await loadWorkspaceSkillsContext(repoRoot);
        } catch {
          skillsContext = "";
        }
      }

      const hasSkillsAlready =
        typeof systemInstructions === "string" &&
        (systemInstructions.includes("<available_skills>") ||
          systemInstructions.includes("Skills-First Mandate"));

      const modelInstructions =
        (systemInstructions || "You are a highly capable agentic assistant.") +
        (hasSkillsAlready ? "" : skillsContext) +
        topicInstructions +
        intentInstructions +
        `\n\n⚠️ IMPORTANT TURN BUDGET: You are allowed a MAXIMUM of ${maxTurns} turns/iterations for this entire run. Conduct yourself efficiently, use tools in parallel, avoid unnecessary turns, and complete your task before reaching this limit.`;

      const noOpTool = tool(
        {
          name: "no_op",
          description: "A dummy tool that does nothing.",
          inputSchema: z.object({
            dummy: z.string().optional().describe("Ignored parameter"),
          }),
        },
        async () => "No operation performed.",
      );

      const updateTopicTool = tool(
        {
          name: "update_topic",
          description:
            "Manages your narrative flow and establishes your objective. Call this before executing tools and when transitioning phases.",
          inputSchema: z.object({
            strategic_intent: z
              .string()
              .optional()
              .describe("A statement of your immediate granular intent."),
            title: z
              .string()
              .optional()
              .describe("The title of the new topic or chapter."),
            summary: z
              .string()
              .optional()
              .describe("A summary of current progress and next steps."),
          }),
        },
        async ({ strategic_intent, title } = {}) => {
          return `Topic updated to: ${title || strategic_intent || "default"}`;
        },
      );

      const hasTopicTool = customTools.some(
        (t) => (t?.name || t?.definition?.name) === "update_topic",
      );
      const finalTools = isolate
        ? [noOpTool]
        : !hasTopicTool
          ? [...customTools, updateTopicTool]
          : customTools;
      const controller = new globalThis.AbortController();
      let accumulatedText = "";
      let turnTracker = null;
      /** @type {StreamIdleWatchdog|null} The watchdog of the stream being read, if any. */
      let activeWatchdog = null;

      try {
        const agent = new GeminiCliAgent({
          model: currentModel,
          max_turns: maxTurns,
          instructions: modelInstructions,
          tools: finalTools,
        });

        const session = agent.session();
        const rootDir = repoRoot || (await getRepoRoot());
        const repoName = path.basename(rootDir) || "workspace";
        const projectTempDir = path.join(os.homedir(), ".gemini/tmp", repoName);
        await fsPromises.mkdir(projectTempDir, { recursive: true });
        session.config.getWorkspaceContext().addDirectory(projectTempDir);
        await session.initialize();

        // Register GrepSearch tool alias if grep_search is available in registry
        const builtinGrep = session.config.toolRegistry.getTool("grep_search");
        if (builtinGrep && typeof builtinGrep.constructor === "function") {
          const GrepToolClass = builtinGrep.constructor;
          class GrepSearchTool extends GrepToolClass {
            constructor(config) {
              super(config);
              this.name = "GrepSearch";
              this.displayName = "GrepSearch";
            }
            getSchema(modelId) {
              const schema = super.getSchema ? super.getSchema(modelId) : {};
              return {
                ...schema,
                name: "GrepSearch",
                description:
                  "Searches for a regular expression pattern within file contents across the workspace. Alias for grep_search.",
              };
            }
          }
          try {
            session.config.toolRegistry.registerTool(
              new GrepSearchTool(session.config),
            );
            syncSessionTools(session);
          } catch (err) {
            console.debug(
              `[DEBUG] Failed to register GrepSearch alias: ${err.message}`,
            );
          }
        }

        const allowedSet = Array.isArray(allowedTools)
          ? new Set(allowedTools)
          : null;
        if (
          allowedSet &&
          (allowedSet.has("grep_search") || allowedSet.has("GrepSearch"))
        ) {
          allowedSet.add("grep_search");
          allowedSet.add("GrepSearch");
        }

        const blockedSet = new Set(blockTools || []);
        if (blockedSet.has("grep_search") || blockedSet.has("GrepSearch")) {
          blockedSet.add("grep_search");
          blockedSet.add("GrepSearch");
        }

        if (isolate) {
          const registeredTools = session.config.toolRegistry.getAllToolNames();
          for (const toolName of registeredTools) {
            if (
              toolName !== "no_op" &&
              (!allowedSet || !allowedSet.has(toolName))
            ) {
              session.config.toolRegistry.unregisterTool(toolName);
            }
          }
        } else {
          // Enforce custom sandboxing by unregistering specified tools
          const registeredTools = session.config.toolRegistry.getAllToolNames();
          for (const toolName of registeredTools) {
            if (
              allowedSet &&
              !allowedSet.has(toolName) &&
              toolName !== "no_op"
            ) {
              session.config.toolRegistry.unregisterTool(toolName);
            } else if (blockedSet.has(toolName)) {
              session.config.toolRegistry.unregisterTool(toolName);
            }
          }
          // Always unregister invoke_agent to prevent unmonitored delegation
          session.config.toolRegistry.unregisterTool("invoke_agent");
        }

        // Synchronize advertised session declarations with updated registry state
        syncSessionTools(session);

        let currentTurnText = "";
        let unrenderedProse = "";
        const pendingToolCalls = [];

        const flushProse = () => {
          if (unrenderedProse && unrenderedProse.trim() !== "") {
            console.log(renderProseCard(unrenderedProse));
            unrenderedProse = "";
          }
        };

        const renderToolOutput = (
          toolName,
          args,
          result,
          status = "success",
        ) => {
          flushProse();
          if (toolName === "update_topic" && status !== "error") {
            console.log(
              renderTopicBanner({
                topic: args?.title,
                objective: args?.strategic_intent,
                summary: args?.summary,
              }),
            );
          } else {
            console.log(
              renderToolCard({
                toolName,
                args,
                result,
                status,
              }),
            );
          }
        };

        turnTracker = new TurnTracker({
          maxTurns,
          controller,
          session,
          logger: writeLogAsync,
          validateIntent,
          requireTopic,
          getTurnText: () => currentTurnText,
          // The registry wrapper reports every finished or refused tool call, so the watchdog can
          // return to the stream idle timeout as soon as the tools are done instead of waiting for
          // the next model response.
          onToolSettled: () => activeWatchdog?.onToolCompleted(),
          onToolExecution: ({ toolName, callId, args, result, error }) => {
            const argsStr = JSON.stringify(args || {});
            const pending =
              pendingToolCalls.find(
                (p) =>
                  !p.rendered &&
                  ((callId && p.callId && p.callId === callId) ||
                    (p.toolName === toolName &&
                      JSON.stringify(p.args || {}) === argsStr)),
              ) ||
              pendingToolCalls.find(
                (p) => !p.rendered && p.toolName === toolName,
              );

            if (pending) {
              pending.rendered = true;
            }
            renderToolOutput(
              toolName,
              args,
              result,
              error ? "error" : "success",
            );
          },
        });

        const runResult = await promptIdContext.run(session.id, async () => {
          let currentPrompt = initialPrompt;

          while (!controller.signal.aborted) {
            currentTurnText = "";
            let streamHaltedByBudget = false;
            let heartbeatInterval = null;
            let streamTimedOut = false;

            // No chunks arrive while requested tools run, so the watchdog switches to the longer
            // tool timeout while tool calls are in flight instead of aborting a long command.
            const watchdog = new StreamIdleWatchdog({
              idleTimeoutMs: streamIdleTimeoutMs,
              toolTimeoutMs,
              isCancelled: () => controller.signal.aborted,
              // Blocked tools are unregistered and unknown tools never were; neither executes
              isRunnableTool: (name) => {
                const registry = session.config?.toolRegistry;
                return (
                  typeof registry?.getTool !== "function" ||
                  Boolean(registry.getTool(name))
                );
              },
              onTimeout: ({ kind, timeoutMs }) => {
                streamTimedOut = true;
                const timeoutSec = Math.round(timeoutMs / 1000);
                const errMsg =
                  kind === "tool"
                    ? `[Tool Timeout] A tool call did not return within ${timeoutSec}s. Stream timed out.`
                    : `[Stream Timeout] No response received from ${currentModel || "model"} for ${timeoutSec}s. Stream timed out.`;
                writeLogAsync(errMsg);
                console.warn(`\n⚠️ ${errMsg}`);
                controller.abort(new Error(errMsg));
              },
            });
            activeWatchdog = watchdog;

            try {
              const streamStartTime = Date.now();
              let firstChunkReceived = false;

              heartbeatInterval = setInterval(() => {
                if (!firstChunkReceived && !controller.signal.aborted) {
                  const elapsedSec = Math.round(
                    (Date.now() - streamStartTime) / 1000,
                  );
                  console.log(
                    `⏳ [Thinking] Waiting for ${currentModel || "model"} response (${elapsedSec}s elapsed)...`,
                  );
                }
              }, 15000);
              if (heartbeatInterval.unref) {
                heartbeatInterval.unref();
              }

              watchdog.start();

              const stream = session.sendStream(
                currentPrompt,
                controller.signal,
              );

              for await (const chunk of stream) {
                if (streamTimedOut) {
                  throw watchdog.timeoutError();
                }

                watchdog.onChunk(chunk);

                if (!firstChunkReceived) {
                  firstChunkReceived = true;
                  if (heartbeatInterval) {
                    clearInterval(heartbeatInterval);
                    heartbeatInterval = null;
                  }
                }
                if (
                  chunk.type === "error" ||
                  chunk.type === "invalid_stream" ||
                  chunk.type === "agent_execution_blocked"
                ) {
                  if (isMaxTurnsError(chunk.value)) {
                    writeLogAsync(
                      `[Turn Budget Reached] SDK reported max turns reached via chunk error.`,
                    );
                    turnTracker.turnsExecuted = turnTracker.currentTurnBudget;
                    streamHaltedByBudget = true;
                    break;
                  }
                  throw new Error(
                    `Agent execution failed: ${chunk.type}. Details: ${JSON.stringify(chunk.value || "")}`,
                  );
                }
                if (chunk.type === "content") {
                  const shouldContinue = turnTracker.onContent();
                  if (!shouldContinue) {
                    streamHaltedByBudget = true;
                    break;
                  }
                  const text = chunk.value || "";
                  accumulatedText += text;
                  currentTurnText += text;
                  unrenderedProse += text;
                } else if (chunk.type === "tool_call_request") {
                  flushProse();
                  const toolCall = chunk.value;
                  const toolName = toolCall.name;
                  if (toolName === "invoke_agent") {
                    throw new Error("Sub-agent delegation is blocked.");
                  }

                  let args = toolCall.args;
                  if (typeof args === "string") {
                    try {
                      args = JSON.parse(args);
                    } catch (err) {
                      console.debug(
                        `[DEBUG] Failed to parse tool arguments string as JSON: ${err.message}`,
                      );
                    }
                  }

                  let formattedRawArgs;
                  if (typeof args === "object" && args !== null) {
                    formattedRawArgs = JSON.stringify(
                      truncateDeep(args, 2000),
                      null,
                      2,
                    );
                  } else {
                    formattedRawArgs = String(args);
                  }

                  writeLogAsync(
                    `\n[Tool Call]: ${toolName}\nArguments:\n${formattedRawArgs}`,
                  );

                  let shouldContinue = true;
                  if (!turnTracker.hasSessionHooks) {
                    shouldContinue = turnTracker.onToolCall(toolName);
                  } else {
                    shouldContinue =
                      turnTracker.count <= turnTracker.currentTurnBudget;
                  }
                  if (!shouldContinue) {
                    streamHaltedByBudget = true;
                    break;
                  }

                  const reason =
                    extractIntent(currentTurnText) ||
                    turnTracker.lastDeclaredIntent;
                  if (reason) {
                    turnTracker.lastDeclaredIntent = reason;
                  }

                  const callId = toolCall.callId || toolCall.id;
                  pendingToolCalls.push({
                    callId,
                    toolName,
                    args,
                    rendered: false,
                  });
                } else if (chunk.type === "tool_call_result") {
                  currentTurnText = "";
                  if (!turnTracker.hasSessionHooks) {
                    turnTracker.onToolResult();
                  }
                  try {
                    const safeValue = truncateDeep(chunk.value, 2000);
                    writeLogAsync(
                      `\n[Tool Result]: ${JSON.stringify(safeValue, null, 2)}`,
                    );
                  } catch (err) {
                    console.debug(
                      `[DEBUG] Failed to log tool call result: ${err.message}`,
                    );
                  }
                  const resultCallId =
                    chunk.callId ||
                    chunk.id ||
                    chunk.value?.callId ||
                    chunk.value?.id;
                  let pendingIndex = -1;
                  if (resultCallId) {
                    pendingIndex = pendingToolCalls.findIndex(
                      (p) => p.callId === resultCallId,
                    );
                  }
                  const pending =
                    pendingIndex !== -1
                      ? pendingToolCalls.splice(pendingIndex, 1)[0]
                      : pendingToolCalls.shift();

                  if (pending && !pending.rendered) {
                    pending.rendered = true;
                    const isError = Boolean(
                      chunk.value &&
                      typeof chunk.value === "object" &&
                      chunk.value.error === true,
                    );
                    const status = isError ? "error" : "success";
                    renderToolOutput(
                      pending.toolName,
                      pending.args,
                      chunk.value,
                      status,
                    );
                  }
                }
              }

              flushProse();
              if (streamTimedOut) {
                throw watchdog.timeoutError();
              }
              for (const pending of pendingToolCalls) {
                if (!pending.rendered) {
                  pending.rendered = true;
                  renderToolOutput(
                    pending.toolName,
                    pending.args,
                    null,
                    "error",
                  );
                }
              }
              pendingToolCalls.length = 0;
            } catch (err) {
              flushProse();
              if (streamTimedOut) {
                throw watchdog.timeoutError(err);
              }
              if (isMaxTurnsError(err)) {
                writeLogAsync(
                  `[Turn Budget Reached] SDK threw max turns error during stream: ${err.message}`,
                );
                turnTracker.turnsExecuted = turnTracker.currentTurnBudget;
                streamHaltedByBudget = true;
              } else {
                throw err;
              }
            } finally {
              if (heartbeatInterval) {
                clearInterval(heartbeatInterval);
              }
              watchdog.stop();
              activeWatchdog = null;
            }

            if (streamHaltedByBudget || turnTracker.isBudgetExhausted) {
              writeLogAsync(
                `[Turn Limit Reached] Tracker detected budget limit (${turnTracker.count}/${turnTracker.currentTurnBudget}).`,
              );
              if (hasTurnOverride) {
                writeLogAsync(
                  `[Turn Limit Reached] Override limit enforced as a hard stop.`,
                );
                return accumulatedText;
              }

              const summary = await requestHandoffSummary(
                agent,
                session,
                writeLogAsync,
                controller,
              );
              if (summary) {
                accumulatedText += "\n\n" + summary;
              }

              const decision = await promptTurnBudgetExhaustion(
                turnTracker.count,
                turnTracker.currentTurnBudget,
                maxTurns,
                controller,
                { rl, ...ioOptions },
                writeLogAsync,
              );
              if (!decision.shouldContinue) {
                return accumulatedText;
              }

              turnTracker.currentTurnBudget = decision.newBudget;
              bumpTurnCapacity(agent, session, maxTurns);
              syncSessionTools(session);
              turnTracker.resetStepLatch();
              currentPrompt =
                "Please continue working to complete the task based on your handoff checkpoint summary.";
              continue;
            }

            break;
          }
          return accumulatedText;
        });

        if (controller.signal.aborted) {
          writeLogAsync(`[Session Stopped] Agent session aborted cleanly.`);
          return accumulatedText;
        }

        return runResult ?? accumulatedText;
      } catch (err) {
        const fallback = isQuotaError(err) && i < fallbackSequence.length - 1;
        const sameModel =
          !fallback &&
          retry < MODEL_MAX_RETRIES &&
          isRetryableSessionError(err);
        if (!fallback && !sameModel) {
          throw err;
        }
        const delayMs = backoffDelayMs(retry++, random);
        if (fallback) {
          console.warn(
            `⚠️ Model ${currentModel} hit quota limit. Retrying with lesser model ${fallbackSequence[i + 1]} in ${delayMs}ms...`,
          );
        } else {
          console.warn(
            `⚠️ Model ${currentModel} returned a retryable error (${err?.message ?? err}). Retry ${retry}/${MODEL_MAX_RETRIES} in ${delayMs}ms...`,
          );
          i--;
        }
        await wait(delayMs);
        continue;
      } finally {
        turnTracker?.dispose();
      }
    }
    throw new Error("All models in fallback sequence failed.");
  } finally {
    if (standalone) {
      await flushLogs();
    }
  }
}
