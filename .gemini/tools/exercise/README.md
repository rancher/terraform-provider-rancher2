# Model Exercise

A cron job that sends one greeting to each Gemini model through `@google/gemini-cli-sdk` each morning. The first request starts the model's daily quota window, and the run checks that every model answers.

- `exercise-cron.sh`: the cron entry point. It loads `.dev/variables.sh` (or `.variables`) and `~/.config/gemini/default`, puts Nix on `PATH` (cron starts jobs with `/usr/bin:/bin`), and runs `exercise-agents.js` in the `.dev` flake shell, or with a local `node` when Nix is missing.
- `exercise-agents.js`: sends the greeting to each model with a 60 second deadline per model, prints a summary, and writes the log to `.gemini/tmp/exercise-agents.log`. It exits with 1 when no model answered.
- `lib/backoff.js`: the list of retryable model API errors (HTTP 408, 409, 429, 500, 502, 503 and 504, the matching Google status names, network errors and throttling phrases) and the backoff. A model that fails with one of them is retried up to 5 times after 3, 6, 12, 24 and 48 seconds, each with up to 25% jitter and capped at 60 seconds. A timeout or an empty answer fails at once. The orchestrator keeps an identical copy, because tools must not import each other.
- `lib/paths.js`: the repository root and scratch directory helpers.

## Setup

Install the SDK once, as for the orchestrator:

```bash
npm --prefix .gemini ci && node .gemini/tools/orchestrator/install-sdk.js
```

Then add a crontab line (`crontab -e`), for example every weekday at 8:00:

```text
0 8 * * 1-5 /path/to/repo/.gemini/tools/exercise/exercise-cron.sh >> /path/to/repo/.gemini/tmp/exercise-cron.log 2>&1
```

## Configuration

- `GEMINI_EXERCISE_MODELS`: a comma-separated model list that replaces `DEFAULT_EXERCISE_MODELS` in `exercise-agents.js`.
- Gemini authentication is read from the variables the cron script sources, as for any Gemini CLI session.

## Tests

```bash
node --test .gemini/tools/exercise/tests/*.test.js
```

`exercise-cron.sh` is a one-off for Gemini CLI and has no ShellSpec examples; shellcheck covers it.
