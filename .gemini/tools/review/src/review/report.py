"""Markdown and JSON reports of a run."""

import json
from collections.abc import Iterable
from pathlib import Path

from review.budget import Budget
from review.ledger import FindingRecord, Ledger, Status
from review.pipeline import ExitCode, RunResult
from review.proc import CommandResult
from review.rating import Outcome
from review.scope import Scope

EXIT_MEANING = {
    ExitCode.OK: "no unresolved blockers",
    ExitCode.BLOCKER: "unresolved blocker",
    ExitCode.GATE: "gate failed",
    ExitCode.BUDGET: "triage unfinished (a budget ran out or model calls failed)",
    ExitCode.INFRA: "infrastructure or usage error",
}

MAX_LISTED_FAILURES = 10


def _rating_line(record: FindingRecord) -> str:
    if record.rating is None:
        return "not rated"
    degree, risk, impact = record.rating
    detail = f" ({record.degree.failure_class.value})" if record.degree else ""
    return (
        f"degree {degree}{detail}, risk {risk}, impact {impact} "
        f"({record.percent_affected}% of users), score {record.score}"
    )


def _finding_block(record: FindingRecord) -> list[str]:
    f = record.finding
    trigger = record.verdict.trigger if record.verdict and record.verdict.trigger else f.trigger
    symbol = f" ({f.symbol})" if f.symbol else ""
    lines = [
        f"### {f.title}",
        "",
        f"- **Where:** `{f.file}:{f.line}`{symbol}",
        f"- **Rating:** {_rating_line(record)}",
        f"- **Problem:** {f.problem}",
        f"- **Trigger:** {trigger}",
        f"- **Fix:** {f.fix}",
        f"- **Status:** {record.status.value}",
        f"- **Found by:** {', '.join(record.reviewers)} (id `{record.fingerprint}`)",
    ]
    lines.extend(f"  - {note}" for note in record.notes)
    lines.append("")
    return lines


def _section(title: str, intro: str, records: Iterable[FindingRecord]) -> list[str]:
    items = list(records)
    lines = [f"## {title} ({len(items)})", ""]
    if intro:
        lines += [intro, ""]
    if not items:
        return [*lines, "None.", ""]
    for record in items:
        lines.extend(_finding_block(record))
    return lines


def _by_score(records: Iterable[FindingRecord]) -> list[FindingRecord]:
    return sorted(records, key=lambda r: -(r.score or 0))


def _summary(
    scope: Scope, result: RunResult, ledger: Ledger, budget: Budget, fix_mode: bool
) -> list[str]:
    minutes = budget.elapsed() / 60
    lines = [
        f"# Local review: {scope.label}",
        "",
        "| | |",
        "| --- | --- |",
        f"| Result | exit {int(result.exit_code)}: {EXIT_MEANING[result.exit_code]} |",
        f"| Mode | {'review and fix' if fix_mode else 'report only'} |",
        f"| Time | {minutes:.1f} of {budget.wall_seconds / 60:.0f} minutes |",
        f"| Rounds | {result.rounds} of {budget.max_rounds} |",
        f"| Units reviewed | {result.units_reviewed} of {result.units_total} |",
        f"| Fixes kept | {result.fixes_kept} |",
        f"| Tokens | {ledger.total_tokens():,} |",
    ]
    if result.gate:
        gate_seconds = sum(g.seconds for g in result.gate)
        lines.append(f"| Gate | {len(result.gate)} commands, {gate_seconds:.0f} seconds |")
    optional = (
        ("Units left unreviewed", str(result.units_unreviewed or "")),
        ("Models disabled after failures", ", ".join(result.disabled_models)),
        ("Stopped by", result.stop_reason),
        ("Error", result.error),
    )
    lines += [f"| {label} | {value} |" for label, value in optional if value]
    return [*lines, ""]


def render_markdown(
    scope: Scope, result: RunResult, ledger: Ledger, budget: Budget, fix_mode: bool
) -> str:
    """The human-readable report."""
    records = list(ledger.records.values())

    def outcome(value: Outcome) -> list[FindingRecord]:
        return [r for r in records if r.outcome is value]

    lines = _summary(scope, result, ledger, budget, fix_mode)
    if result.call_failures:
        lines += [f"## Failed model calls ({len(result.call_failures)})", ""]
        lines += [f"- {failure}" for failure in result.call_failures[:MAX_LISTED_FAILURES]]
        hidden = len(result.call_failures) - MAX_LISTED_FAILURES
        if hidden > 0:
            lines.append(f"- and {hidden} more (see ledger.json)")
        lines.append("")
    for label, gate in (("Gate", result.gate), ("Final gate", result.final_gate)):
        failed = [g for g in gate if not g.ok]
        if failed:
            lines += [f"## {label} failed: `{failed[0].command}`", "", "```text"]
            lines += [failed[0].tail(3000).rstrip(), "```", ""]
    blockers = [r for r in outcome(Outcome.BLOCKER) if r.status is not Status.FIXED]
    lines += _section(
        "Unresolved blockers",
        "All three ratings HIGH. Do not merge until these are fixed.",
        blockers,
    )
    lines += _section("Fixed", "", _by_score(r for r in records if r.status is Status.FIXED))
    lines += _section(
        "Needs human review",
        "Mixed ratings, not fixed in this run. Decide case by case.",
        _by_score(r for r in outcome(Outcome.JUDGMENT) if r.status is not Status.FIXED),
    )
    lines += _section(
        "Not worked",
        "At most the impact floor of users affected and risk not HIGH. Reported only.",
        _by_score(outcome(Outcome.NOT_WORKED)),
    )
    lines += _section(
        "Backlog", "All three ratings LOW. Address later; never blocks.", outcome(Outcome.BACKLOG)
    )
    unrated = [r for r in ledger.with_status(Status.CONFIRMED) if r.outcome is None]
    if unrated:
        lines += _section("Confirmed but not rated", "", unrated)
    lines += _section(
        "Suspected",
        "Plausible but unconfirmed. Not rated or fixed.",
        ledger.with_status(Status.SUSPECTED),
    )
    refuted = ledger.with_status(Status.REFUTED)
    lines += [f"## Refuted ({len(refuted)})", ""]
    lines += [f"- `{r.finding.file}:{r.finding.line}` {r.finding.title}" for r in refuted]
    if not refuted:
        lines.append("None.")
    lines += ["", "## Token usage", ""]
    lines += [
        "| Role | Model | Calls | Input | Output | Thinking | Total | Seconds |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    calls: dict[tuple[str, str], int] = {}
    for item in ledger.usage:
        calls[(item.role, item.model)] = calls.get((item.role, item.model), 0) + 1
    for (role, model), total in sorted(ledger.usage_by_role().items()):
        lines.append(
            f"| {role} | {model} | {calls[(role, model)]} | {total.input_tokens:,} | "
            f"{total.output_tokens:,} | {total.thinking_tokens:,} | {total.total_tokens:,} | "
            f"{total.seconds:.0f} |"
        )
    if scope.skipped:
        lines += ["", f"Not reviewed (excluded, context or generated): {len(scope.skipped)} files."]
    return "\n".join(lines).rstrip() + "\n"


def _gate_entry(result: CommandResult) -> dict[str, object]:
    return {
        "command": result.command,
        "ok": result.ok,
        "seconds": round(result.seconds, 1),
        "timed_out": result.timed_out,
    }


def write_reports(
    run_dir: Path, scope: Scope, result: RunResult, ledger: Ledger, budget: Budget, fix_mode: bool
) -> Path:
    """Writes report.md, report.json and ledger.json. Returns the Markdown path."""
    run_dir.mkdir(parents=True, exist_ok=True)
    markdown = run_dir / "report.md"
    markdown.write_text(render_markdown(scope, result, ledger, budget, fix_mode), encoding="utf-8")
    ledger.save(run_dir / "ledger.json")
    summary = {
        "exit_code": int(result.exit_code),
        "meaning": EXIT_MEANING[result.exit_code],
        "scope": scope.label,
        "fix_mode": fix_mode,
        "seconds": round(budget.elapsed(), 1),
        "rounds": result.rounds,
        "units_total": result.units_total,
        "units_reviewed": result.units_reviewed,
        "units_unreviewed": result.units_unreviewed,
        "fixes_kept": result.fixes_kept,
        "stop_reason": result.stop_reason,
        "error": result.error,
        "call_failures": result.call_failures,
        "disabled_models": result.disabled_models,
        "gate": [_gate_entry(g) for g in result.gate],
        "final_gate": [_gate_entry(g) for g in result.final_gate],
        "tokens": ledger.total_tokens(),
        "outcomes": {
            outcome.value: [r.fingerprint for r in ledger.records.values() if r.outcome is outcome]
            for outcome in Outcome
        },
        "statuses": {status.value: len(ledger.with_status(status)) for status in Status},
    }
    (run_dir / "report.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return markdown
