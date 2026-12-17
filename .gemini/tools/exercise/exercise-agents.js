#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GeminiCliAgent } from "@google/gemini-cli-sdk";
import {
  backoffDelayMs,
  isRetryableModelError,
  MODEL_MAX_RETRIES,
  sleep,
} from "./lib/backoff.js";
import { getGeminiTmpDir, getRepoRoot } from "./lib/paths.js";

// Open/Closed Principle compliant: Load models dynamically via environment variables with a safe fallback
export const DEFAULT_EXERCISE_MODELS = [
  "gemini-3.1-pro-preview",
  "gemini-3.8-flash",
  "gemini-2.5-pro",
  "gemini-3.1-flash-lite",
];

/** Upper bound for one model's session init + streamed response, so a stalled SDK stream cannot hang cron. */
export const DEFAULT_EXERCISE_TIMEOUT_MS = 60000;

/**
 * Parses the comma-separated GEMINI_EXERCISE_MODELS list, ignoring blanks.
 * @param {string|undefined} [envModels]
 * @returns {Array<string>}
 */
export function parseExerciseModels(
  envModels = process.env.GEMINI_EXERCISE_MODELS,
) {
  if (!envModels) {
    return DEFAULT_EXERCISE_MODELS;
  }
  const parsed = envModels
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_EXERCISE_MODELS;
}

/**
 * Closes an SDK session, swallowing close errors so cleanup never masks the real result.
 * @param {{close?: Function}|undefined} session
 * @returns {Promise<void>}
 */
export async function closeSessionSafe(session) {
  if (session && typeof session.close === "function") {
    try {
      await session.close();
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Sends one greeting to a model with a hard deadline covering session
 * initialization and the full streamed response. The session is always closed.
 *
 * On timeout the request is cancelled through the SDK's supported mechanisms:
 * the AbortSignal passed to `sendStream` is aborted and the stream's async
 * generator is closed via `return()`. A timed-out run is also fenced off so a
 * stream that ignores cancellation can never start late, emit `onText` while
 * the next model is running, or report a result.
 * @param {string} model
 * @param {object} [options]
 * @param {(model: string) => {session: Function}} [options.createAgent]
 * @param {number} [options.timeoutMs]
 * @param {(text: string) => void} [options.onText]
 * @returns {Promise<string>} The response text
 */
export async function exerciseModel(
  model,
  {
    createAgent = (m) =>
      new GeminiCliAgent({
        model: m,
        instructions: "You are a polite, helpful assistant.",
      }),
    timeoutMs = DEFAULT_EXERCISE_TIMEOUT_MS,
    onText = () => {},
  } = {},
) {
  const controller = new globalThis.AbortController();
  let timeoutId;
  let session;
  let stream;
  let timedOut = false;
  const closeStream = () => {
    // Fire-and-forget: return() settles once the generator reaches its next suspension point.
    Promise.resolve(stream?.return?.()).catch(() => {});
  };
  const deadline = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      const err = new Error(
        `Model quota exercise request timed out after ${Math.round(timeoutMs / 1000)}s.`,
      );
      controller.abort(err);
      closeStream();
      reject(err);
    }, timeoutMs);
  });

  const run = async () => {
    session = createAgent(model).session();
    await session.initialize();
    if (timedOut) {
      // The deadline already rejected; never open a stream for an abandoned run.
      return "";
    }
    const greetingPrompt = `Good morning! It is 8:00 AM. Just saying a quick hello to confirm you are awake and ready for the day!`;
    let responseText = "";
    stream = session.sendStream(greetingPrompt, controller.signal);
    for await (const chunk of stream) {
      if (timedOut) {
        // Late chunk from a stream that ignored the abort: drop it and close the generator.
        break;
      }
      if (chunk.type === "content") {
        const text = chunk.value || "";
        onText(text);
        responseText += text;
      }
    }
    if (timedOut) {
      return "";
    }
    if (!responseText.trim()) {
      throw new Error("Received empty response from model.");
    }
    return responseText;
  };

  try {
    // Race against the deadline: an SDK stream that ignores the abort signal still cannot block forever.
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timeoutId);
    await closeSessionSafe(session);
  }
}

/**
 * Computes the process exit code: failure when models were requested and none passed.
 * @param {{passed: Array}} summary
 * @param {number} modelCount
 * @returns {number}
 */
export function computeExitCode(summary, modelCount) {
  return modelCount > 0 && summary.passed.length === 0 ? 1 : 0;
}

/**
 * Runs one model's exercise, retrying retryable model API errors (see lib/backoff.js) up to
 * MODEL_MAX_RETRIES times with an exponential backoff of at least 3 seconds. A timeout or an
 * empty response is not retryable and fails at once.
 * @param {string} model
 * @param {object} options
 * @param {(model: string, options: object) => Promise<string>} options.exercise
 * @param {object} options.exerciseOptions - Passed to every exercise call
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {() => number} [options.random]
 * @param {(message: string) => void} [options.onRetry]
 * @returns {Promise<string>}
 */
export async function exerciseWithRetry(
  model,
  {
    exercise,
    exerciseOptions,
    sleep: wait = sleep,
    random = Math.random,
    onRetry = () => {},
  },
) {
  for (let retry = 0; ; retry++) {
    try {
      return await exercise(model, exerciseOptions);
    } catch (err) {
      if (retry >= MODEL_MAX_RETRIES || !isRetryableModelError(err)) {
        throw err;
      }
      const delayMs = backoffDelayMs(retry, random);
      onRetry(
        `🟡 ${model} returned a retryable error (${err.message}). Retry ${retry + 1}/${MODEL_MAX_RETRIES} in ${delayMs}ms...`,
      );
      await wait(delayMs);
    }
  }
}

export async function main({
  models = parseExerciseModels(),
  exercise = exerciseModel,
  retryBackoff = {},
} = {}) {
  const repoRoot = await getRepoRoot();
  if (process.cwd() !== repoRoot) {
    process.chdir(repoRoot);
  }

  // Keep run logs in the gitignored .gemini/tmp directory rather than next to the source
  const logDir = getGeminiTmpDir(repoRoot);
  const logFilePath = path.join(logDir, "exercise-agents.log");
  let logContent = `Gemini Models Daily Quota Inception Log - ${new Date().toISOString()}\n=========================================\n`;

  const log = (msg) => {
    console.log(msg);
    logContent += msg + "\n";
  };
  const logError = (msg) => {
    console.error(msg);
    logContent += msg + "\n";
  };

  log(
    `📅 Morning Check-in: Initiating quota resets for available Gemini CLI models...`,
  );
  log(`Models to trigger: ${models.join(", ")}`);

  const summary = {
    passed: [],
    failed: [],
  };

  for (const model of models) {
    log(`\n=========================================`);
    log(`☀️ Triggering Model: ${model}`);
    log(`=========================================`);

    try {
      await exerciseWithRetry(model, {
        ...retryBackoff,
        exercise,
        exerciseOptions: {
          onText: (text) => {
            process.stdout.write(text);
            logContent += text;
          },
        },
        onRetry: logError,
      });
      log(`\n\n🟢 ${model} quota inception successful!`);
      summary.passed.push(model);
    } catch (err) {
      logError(`\n\n🔴 ${model} quota inception failed: ${err.message}`);
      summary.failed.push({ model, reason: err.message });
    }
  }

  log("\n=========================================");
  log("📊 8:00 AM Quota Trigger Summary");
  log("=========================================");
  log(`Total Models Scanned    : ${models.length}`);
  log(`🟢 Successful Resets    : ${summary.passed.length}`);
  if (summary.passed.length > 0) {
    log(`   - ${summary.passed.join("\n   - ")}`);
  }
  log(`🔴 Failed Resets        : ${summary.failed.length}`);
  if (summary.failed.length > 0) {
    log(
      `   - ${summary.failed.map((f) => `${f.model} (Reason: ${f.reason})`).join("\n   - ")}`,
    );
  }
  log("=========================================\n");

  await fs.mkdir(logDir, { recursive: true });
  await fs.writeFile(logFilePath, logContent, "utf-8");
  console.log(`\n📝 Full morning check-in logged to: ${logFilePath}`);

  process.exitCode = computeExitCode(summary, models.length);
  return summary;
}

/**
 * Reports whether this module is the entry point (symlink-safe).
 * @returns {Promise<boolean>}
 */
async function isEntryPoint() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const [entry, self] = await Promise.all([
      fs.realpath(path.resolve(process.argv[1])),
      fs.realpath(fileURLToPath(import.meta.url)),
    ]);
    return entry === self;
  } catch {
    return false;
  }
}

if (await isEntryPoint()) {
  main().catch((err) => {
    console.error(
      `❌ Fatal Exercise Agents Error: ${err.stack || err.message}`,
    );
    process.exit(1);
  });
}
