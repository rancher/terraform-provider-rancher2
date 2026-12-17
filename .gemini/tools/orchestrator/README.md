# Programmatic Orchestrator

## Abstract

This directory contains our developer-agent orchestration pipeline. Our workflow is proactively controlled by the central **Orchestrator** (`.gemini/tools/orchestrator/orchestrator.js`), which enforces the Plan -> Implement -> QA -> Commit lifecycle programmatically using the `@google/gemini-cli-sdk` SDK.

---

## The Simplified 4-Phase Developer Loop

Our development lifecycle is steered programmatically by `orchestrator.js`:

1. **Phase 1: Planning (Read-Only)**: The orchestrator restricts the model to read-only actions and generates a plan. The orchestrator pauses and requests explicit developer approval via terminal `readline` before any edits are allowed. This applies to every use case, including the deterministic Refactor, Add Tests, and PR Comments plans and the preserved plan of the Review Loop; only `--yes`/`--approve-plan` or `--non-interactive` skip the prompt. Without one of them, a run whose stdin is not a terminal (for example a cron job that passes only `--auto-commit`) stops with an error instead of waiting at the prompt.
2. **Phase 2: Implementation (Write Access)**: Once approved, the orchestrator initiates the implementation session, enabling the agent to surgically edit code and run local tests.
3. **Phase 3: Automated QA Review Loop**: The orchestrator executes the multi-agent Ralph Review Loop across all workflows. A thinking reviewer evaluates staged code and active plan constraints, a counting model tallies issue severity, and an inner implementation loop surgically resolves critical and medium findings while enforcing test and linter validation backpressure until clean convergence.
4. **Phase 4: Final User Review & Commit**: The orchestrator shows the unified git diff to the developer in the terminal, asks for confirmation, and creates a signed commit.

> [!WARNING]
> Phase 4 stages untracked files, so the reviewed diff includes them. The full text of each untracked file that is not gitignored (up to 256 KiB per file and 1 MiB in total) is printed and sent to the model to write the commit message. Files matched by `.aiexclude` appear only as a keyed fingerprint, and binary files and files over the budget only as their size and a keyed fingerprint (an HMAC with a random per-run key, so it cannot confirm a guess of the content). Keep secrets such as `.env` files out of the model's view by adding them to `.gitignore` before running the orchestrator. An untracked file that is matched by `.aiexclude` but not gitignored makes the run fail the first time the orchestrator stages untracked files (before the Phase 3 review loop, during inner-loop fixes, or at the Phase 4 commit), because the git skill refuses to stage it; gitignore it or commit it yourself. Files that tests, linters or builds write into the repository must be gitignored too: the review loop stages untracked files that are not ignored and counts their changes as code changes.

---

## 1. Core Orchestrator (`.gemini/tools/orchestrator/orchestrator.js`)

The central execution engine using the official `@google/gemini-cli-sdk` SDK. It coordinates all tool invocations (such as file reads/writes, globbing, running commands, and asking for user feedback) and drives the four development phases sequentially.

---

## 2. Supporting Utilities

- **`install-sdk.js`**: Automated builder and installer for `@google/gemini-cli-sdk`.
- **`inspect-prompts.js`**: Inspection utility for orchestrator prompts and agent declarations.
- **`lib/`**: Deterministic modular libraries supporting agent execution, Ralph review loop, and QA pipeline.

### Model API retries

`lib/backoff.js` lists the retryable model API errors: HTTP 408, 409, 429, 500, 502, 503 and 504, the matching Google status names (RESOURCE_EXHAUSTED, ABORTED, UNAVAILABLE, DEADLINE_EXCEEDED), network errors and throttling phrases. `runAgentSession` in `lib/agent-runner.js` moves to the next model in the fallback sequence on a quota error, and reruns the session on the same model for any other retryable error (or a quota error on the last model), up to 5 times. Every attempt after the first waits 3, 6, 12, 24 or 48 seconds, with up to 25% jitter and a 60 second cap. Stream idle and tool timeouts, aborts and unlisted errors fail at once. The exercise tool keeps an identical copy of `backoff.js`.

The platform sync and the daily model exercise are their own tools: see [`../sync/`](../sync/README.md) and [`../exercise/`](../exercise/README.md).
