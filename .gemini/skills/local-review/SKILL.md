---
name: local-review
description: Run the bounded local review orchestrator (make local-review) to find, verify and rate defects in a change, and optionally write regression tests and fixes for them. Use before asking for human review, when asked to review a branch, staged change or directory, or instead of looping a review prompt until it passes.
---

# Local review

The local review is `.gemini/tools/review`. It always stops: the wall clock limit
is 45 minutes by default, with 15 rounds and 10M tokens as backstops. Never run a review prompt in a
loop until it comes back clean; run this tool once and act on its report.

## Run it

From the repository root:

| Goal                                       | Command                                     |
| ------------------------------------------ | ------------------------------------------- |
| Review this branch (report only)           | `make local-review`                         |
| Review against another base                | `make local-review BASE=origin/release`     |
| Review only the staged change              | `make local-review ARGS="--staged"`         |
| Review uncommitted work                    | `make local-review ARGS="--uncommitted"`    |
| Review a whole directory                   | `make local-review ARGS="--dir internal/x"` |
| Also write failing tests and fixes         | `make local-review-fix`                     |
| Check scope and wiring without model calls | `make local-review ARGS="--dry-run"`        |
| Shorter time box                           | `make local-review ARGS="--minutes 15"`     |

The run prints the path of `report.md` (under `.gemini/tmp/review/`). Read it;
`report.json` has the same data for scripts.

## Exit codes

| Code | Meaning                                    | What to do                                                            |
| ---- | ------------------------------------------ | --------------------------------------------------------------------- |
| 0    | No unresolved blocker                      | Address the "needs human review" section or list it in the PR         |
| 1    | An unresolved blocker (all ratings HIGH)   | Fix it before merging                                                 |
| 2    | The gate failed                            | Fix the failing `make` target first; no tokens were spent             |
| 3    | Triage unfinished (budget or failed calls) | Read the "Failed model calls" section; narrow the scope or rerun      |
| 4    | Usage or infrastructure error              | Check credentials (`gcloud auth application-default login`) and flags |

## Reading the report

- **Blockers** are HIGH on degree, risk and impact. They block the merge.
- **Needs human review** are judgment calls the run did not fix. Fix them, or explain in the PR why
  not.
- **Not worked** affect 10% of users or fewer without HIGH risk, and **backlog** are LOW on every
  dimension. Neither blocks; mention them only if relevant.
- **Suspected** and **refuted** findings were not confirmed by the verifier. Do not act on them
  without your own evidence.

The ratings use `audit/RISK_PROFILE.md`. If a rating looks wrong because the profile is wrong (for
example a resource's usage share), say so to the user rather than editing the profile yourself.

## Rules

- Run it once per change, not in a loop. Rerun only after you changed code in response to it.
- `make local-review-fix` edits the working tree. Commit or stash your own work first, and review
  every kept fix as if you had written it.
- Do not edit the tool's prompts or limits to make a review pass.
