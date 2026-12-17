# review

A bounded, token-efficient local review. It finds, verifies and rates defects in a change, and can
optionally write a failing test and then a fix for the ones worth working. It replaces the
unbounded "run the review prompt until it comes back clean" loop: every run stops within a wall
clock limit (45 minutes by default) and writes a report.

## Quick start

From the repository root:

- `make local-review`: report only. Reviews the branch since the configured base (`origin/main`).
- `make local-review BASE=origin/release`: a different base.
- `make local-review ARGS="--staged"`: only the staged change.
- `make local-review-fix`: also runs the test writer and fixer on worked findings.
- `make local-review ARGS="--dry-run --no-gate"`: no model calls; checks scope, slicing and the
  report.

The report is written to `.gemini/tmp/review/<UTC timestamp>/`: `report.md`
for people, `report.json` for scripts and `ledger.json` with every finding and its history.

### Prerequisites

- The dev shell (`.dev/flake.nix`) provides Python 3.13, `uv` and `ruff`.
- Vertex AI credentials: `gcloud auth application-default login`, then
  `gcloud auth application-default set-quota-project vertex-ai-206179`.
- For `--fix`: the `agy` CLI, signed in. The test writer and fixer run through it, so they run
  under the repository's block-restricted-commands hook (.gemini/hooks/).
- The agy sessions read a diff that anyone can write, so they do not get your credential
  variables: names starting with `AWS_`, `ARM_`, `AZURE_`, `CLOUDSDK_`, `TF_VAR_`, `TF_TOKEN_` or
  `VAULT_`, or containing `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, `PRIVATE_KEY` or
  `API_KEY`, are dropped, except agy's model credentials (`GEMINI_API_KEY`, `GOOGLE_API_KEY`).
  `GOOGLE_APPLICATION_CREDENTIALS` is dropped too: it points at a cloud credential file, and agy
  signs in on its own. The rest passes, because the sessions build and test through
  make, Go and Nix. List any other names a session needs in `REVIEW_AGENT_ENV`, separated by commas
  or spaces. The sessions can still read any file you can, including the default gcloud credential
  files under your home directory.

## Pipeline

1. **Gate.** The configured commands (`make test`, `make lint-go`, `make rulecheck` here) must pass
   before any model call. A failing gate exits 2 without spending tokens. The gate counts against
   the wall clock, and its time is in the report.
2. **Slice.** The scope is cut into review units of at most 400 lines: each changed hunk with its
   enclosing Go declaration, or a window of 30 lines around it in other files. Lock files,
   generated docs and other `skip_review` paths are skipped. Units are queued highest risk first:
   `high_risk` paths, then other product code, then tooling, then tests.
3. **Review.** Every unit gets a breadth review. Units on `high_risk` paths also get a deep review
   from each `deep_review` model. Review may use only `review_share` (half) of the remaining wall
   clock; units it does not reach wait for the next round, so what was found is always verified
   and rated.
4. **Dedup.** A finding with a known fingerprint (file, symbol, category and rough line) is merged
   at once; a
   cheap model compares the rest with earlier findings in the same file. Findings without a
   concrete trigger are marked suspected and go no further.
5. **Verify.** A stronger model reads the surrounding file and answers confirmed, refuted or
   suspected. Only confirmed findings are rated.
6. **Rate.** Three blind raters each judge one dimension (degree, risk, impact). None sees the
   others' answers.
7. **Classify** with the risk policy below.
8. **Fix** (`--fix` only), blockers first, then by score:
   - the **test writer** adds a test that must fail at runtime for the reason in the finding (red);
   - the **fixer** makes it pass without touching test files (green), and the touched packages'
     small tests must still pass.

   Each phase runs on a working tree checkpoint and is restored on any failure. Each finding gets
   at most 2 attempts per phase.

9. **Re-review.** The next round reviews the units review did not reach and the code changed by
   kept fixes. If any fix was kept, the full gate runs once more at the end.

A run ends when nothing is left to review, when a fixed finding is reported again (a stall), or
when a limit is reached. Units still waiting then are reported as unreviewed (exit 3).

## Risk policy

The policy comes from the team's risk assessment guide. Ratings use three levels:

| Dimension | HIGH                                         | MED                                 | LOW                                  |
| --------- | -------------------------------------------- | ----------------------------------- | ------------------------------------ |
| Degree    | Catastrophic, or blocked with no work-around | Works only with a work-around       | Annoying, but works                  |
| Risk      | Consistent, in every use case                | Inconsistent, or not every use case | Limited conditions only              |
| Impact    | More than 50% of users, or important users   | More than 10% of users              | 10% or fewer, and no important users |

A failure that only reaches newly created resources (existing ones are safe) is MED risk, not HIGH.

| Ratings                       | Outcome    | What happens                                                                                       |
| ----------------------------- | ---------- | -------------------------------------------------------------------------------------------------- |
| All three HIGH                | Blocker    | Fixed first. Unresolved at the end: exit 1                                                         |
| All three LOW                 | Backlog    | Reported, never fixed automatically                                                                |
| Impact ≤10% and risk not HIGH | Not worked | Reported only (`impact_floor` sets the percent)                                                    |
| Anything else                 | Judgment   | Fixed in score order (H=3, M=2, L=1, multiplied) while budget remains; the rest needs human review |

Impact uses `audit/RISK_PROFILE.md` (importance and usage estimates per resource and user story)
and the product map (which resources and user stories the changed file belongs to). Without a
profile the impact rater estimates from the product map alone and says so.

## Exit codes

| Code | Meaning                                                                               |
| ---- | ------------------------------------------------------------------------------------- |
| 0    | No unresolved blocker                                                                 |
| 1    | An unresolved blocker                                                                 |
| 2    | The gate failed                                                                       |
| 3    | Triage unfinished: a budget ran out or model calls failed                             |
| 4    | Usage or infrastructure error (bad flags, git, config, 8 model calls failed in a row) |

## Options

| Flag                                                         | Meaning                                                         |
| ------------------------------------------------------------ | --------------------------------------------------------------- |
| `--branch [BASE]`, `--staged`, `--uncommitted`, `--dir PATH` | Scope (default: `--branch` with the configured base)            |
| `--fix`                                                      | Write a failing test, then a fix, for worked findings           |
| `--minutes`, `--rounds`, `--max-tokens`                      | Limits (defaults 45, 15, 10M)                                   |
| `--workers N`                                                | Parallel model calls (default 8)                                |
| `--no-gate`, `--gate CMD`                                    | Skip the gate, or replace its commands (repeatable)             |
| `--project`, `--location`                                    | Vertex AI project and location                                  |
| `--model ROLE=MODEL`                                         | Model for a role (repeatable); `deep_review` takes a comma list |
| `--repo PATH`                                                | Repository root (default: the git toplevel)                     |
| `--dry-run`                                                  | No model or agent calls                                         |

## Configuration

Settings merge in this order, later wins: built-in defaults, `.gemini/settings.json`
(`project.productPaths`), `audit/review.json` (`rubric`, `exclude`, `context`, `base`),
`audit/review.toml`, then flags. The `audit/` files are repository-local; the `.gemini` sync
never overwrites them.

`rubric`, `risk_profile` and `product_map` must resolve inside the repository (symbolic links
included), because their contents go to the models; a path outside is a config error. This catches
a mistaken path. It does not keep a branch from naming a secret inside the checkout, such as
`.env`; the trust model below covers that.

Trust model: the reviewed branch's own files configure the run, so the `gate` and `test_before`
commands come from the branch, just as `make test` runs the branch's own Makefile and tests. Only
run a local review, with or without `--fix`, on a checkout whose tests you would run yourself.

| Field                        | Default                              | Meaning                                                       |
| ---------------------------- | ------------------------------------ | ------------------------------------------------------------- |
| `project`, `location`        | `vertex-ai-206179`, `global`         | Vertex AI                                                     |
| `base`                       | `origin/main`                        | Default branch base                                           |
| `gate`                       | `["make test"]`                      | Commands that must pass first and last                        |
| `rubric`                     | from `audit/review.json`             | Review rubric given to reviewers                              |
| `exclude`                    | from `audit/review.json`             | Paths reviewers never read                                    |
| `context`                    | from `audit/review.json`             | Paths readable as context but never reviewed                  |
| `skip_review`                | lock files, generated docs           | Globs never sliced into units                                 |
| `high_risk`                  | `internal/**/*.go`, shell, workflows | Globs that also get a deep review                             |
| `risk_profile`               | `audit/RISK_PROFILE.md`              | Impact profile (first 8000 characters are used)               |
| `product_map`                | `product-map/map.json`               | Resources and user stories                                    |
| `product_paths`              | `internal/`, `main.go`               | Product code; anything else is tooling                        |
| `impact_floor`               | `10`                                 | Percent at or below which findings are not worked             |
| `catastrophic_examples`      | Terraform specific                   | What "catastrophic" means for the degree rater                |
| `test_env`                   | `{}`                                 | Extra environment for test runs                               |
| `test_before`                | `{}`                                 | Commands per test tier, for example `medium = ["make build"]` |
| `agent_binary`, `agent_args` | `agy`, `--mode accept-edits`         | How the editing agents are started                            |
| `run_root`                   | `.gemini/tmp/review`                 | Where reports go                                              |
| `[models]`                   | see below                            | Model per role                                                |
| `[thinking]`                 | see below                            | Thinking level per Vertex role                                |
| `[limits]`                   | see below                            | Budgets and time boxes                                        |

### Models

| Role                | Backend | Default                  | Thinking |
| ------------------- | ------- | ------------------------ | -------- |
| `review`            | Vertex  | `gemini-3.8-flash`       | `low`    |
| `deep_review`       | Vertex  | `gemini-3.1-pro-preview` | `low`    |
| `dedup`             | Vertex  | `gemini-3.1-flash-lite`  | `low`    |
| `verify`            | Vertex  | `gemini-3.1-pro-preview` | `medium` |
| `rating`            | Vertex  | `gemini-3.8-flash`       | `low`    |
| `red_check`         | Vertex  | `gemini-3.8-flash`       | `low`    |
| `test_writer`       | agy     | `claude-sonnet-5-5-high` |          |
| `test_writer_retry` | agy     | `claude-opus-5-5-high`   |          |
| `fixer`             | agy     | `claude-opus-5-5-high`   |          |
| `fixer_retry`       | agy     | `""` (reuse `fixer`)     |          |

Gemini costs less per token on this project, so the Vertex roles run on Gemini. They are many small
parallel calls, so they stay on models with quota here: in a probe of 8 parallel review-sized calls
(2026-12-14), `gemini-4-hydrogen` answered 3 and returned 429 for the rest, and `gemini-4-neon`
answered 3 of 16 and returned 403 (billing eligibility) for the rest, taking 20 to 64 seconds.

The agent roles run on Claude until Gemini 4 Neon answers reliably through `agy`: on 2026-12-14 it
returned 403 for 11 of 12 single calls. Each attempt after the first by the test writer or fixer
uses the `_retry` model; set a `_retry` model to `""` to reuse the first.

### Retries

Every remote model call retries an explicit list of retryable errors with exponential backoff,
never sooner than 3 seconds. The lists live in `src/review/backoff.py`: HTTP 408, 409, 429, 500,
502, 503 and 504; the Google status names `RESOURCE_EXHAUSTED`, `ABORTED`, `UNAVAILABLE` and
`DEADLINE_EXCEEDED`; connection failures such as `ECONNRESET`; and messages that mention a rate
limit or an overloaded model. A Vertex call that fails without a status code is retried only for
the listed transport failures (`ConnectionError`, and httpx's connect, read, write and protocol
errors) or a retryable message; a timeout is never retried. Google can place the account on a
degraded service with model restrictions, which answers with 409 or 429.

A retryable error gets up to 5 more attempts after 3, 6, 12, 24 and 48 seconds, each plus up to
25% jitter and capped at 60 seconds. An empty or invalid Vertex answer is asked again once, after
the next delay in the same schedule. A run stops backing off once its budget or wall clock is
spent. Other errors, and agy sessions that hit their own time box, fail at once. Reliability
probes never retry.

### Model reliability

`uv run model-reliability` (or `make model-reliability` from the repository root) sends a one-line prompt through `agy` to each tracked model (Gemini 4
Neon by default; `--model` to pick others, `--calls` for more than one call each), appends each
outcome to `.gemini/tmp/model-reliability.jsonl`, and prints the success rate per model. A model is
reported as reliable once its last 20 calls include at least 19 successes; switch the agent roles to
it then. `--summary` prints the summary without calling anything.

`make test-python` also records one call per tracked model when it runs in the local dev shell
(`IN_NIX_SHELL` set, `CI` unset, `agy` on `PATH`), so the history grows as you work. The test never
fails because a model is unavailable. Set `ORCH_RELIABILITY=0` to skip it.

Vertex roles make one small structured-output call each (JSON schema enforced). Claude is not
available through Vertex on this project, so Claude roles go through `agy`, which adds about 6K
tokens of overhead per call.

Thinking levels are `minimal`, `low`, `medium`, `high`, `xhigh`, or `default` (the model's own
default). Set only the roles you want to change, for example `[thinking]` then `verify = "high"`.
A model that rejects a level is asked again once with its default. The defaults come from a probe
on a 300-line unit: with its default thinking `gemini-3.8-flash` took 75 seconds and 11.7K thinking
tokens, at `low` 4 seconds; `gemini-3.1-pro-preview` timed out at its default, and took 10 seconds
at `low` and 14 at `medium`.

A model that fails `model_failure_limit` (3) calls in a row is disabled for the rest of the run;
the report lists it. Gemini 4 models are not default Vertex models because of the quota and
billing errors above; add them in `audit/review.toml` when the project has quota.

### Limits

| Field                                      | Default            |
| ------------------------------------------ | ------------------ |
| `wall_minutes`                             | 45 (primary limit) |
| `max_rounds`                               | 15 (backstop)      |
| `max_tokens`                               | 10,000,000         |
| `attempts_per_phase`                       | 2                  |
| `call_timeout_s`                           | 120                |
| `test_writer_timeout_s`, `fixer_timeout_s` | 300, 480           |
| `test_timeout_s`, `gate_timeout_s`         | 900, 1200          |
| `final_gate_reserve_s`                     | 300                |
| `workers`                                  | 8                  |
| `max_unit_lines`                           | 400                |
| `max_consecutive_errors`                   | 8                  |
| `model_failure_limit`                      | 3                  |
| `review_share`                             | 0.5                |

When the wall clock runs out, no new call starts; running calls finish, the final gate uses the
reserved time, and the report is written. The first gate's commands may not run past the wall
clock either.

## Cost

Token use is reported per role and model in every report. A report-only run over a large branch
(244 review units in 227 files, with the default models and thinking levels) took 4 minutes, made
376 Vertex calls and used 1.4M tokens, almost all of it review input. Later rounds only review code
changed by fixes. To
reduce cost, narrow the scope (`--staged`), shrink `high_risk` or clear `deep_review`. Thinking
tokens are billed as output: raising a role's thinking level is the quickest way to raise cost.

## Development

From this directory:

- `uv run pytest -q`: unit tests (95% coverage required; currently about 99%).
- `uv run ruff check src tests` and `uv run ruff format src tests`.
- `uv run pyright`: strict for `src`, standard for `tests`.
- `ORCH_LIVE=1 uv run pytest -m live --no-cov tests/test_live.py`: live Vertex smoke tests. Add
  `ORCH_LIVE_AGENT=1` to also run the `agy` edit test.

`make lint-python` and `make test-python` run the same checks from the repository root, and are
part of `make lint` and `make test-all`.

Prompts live in `src/review/prompts/*.md` and use `$name` placeholders. Rendering
is strict: a missing or unused value is an error, so a prompt and its caller cannot drift apart.
