"""Report rendering and files."""

import json
from pathlib import Path

from conftest import degree as high_degree
from conftest import finding
from conftest import impact as high_impact
from conftest import risk as high_risk

from review.budget import Budget
from review.ledger import FindingRecord, Ledger, Status, UsageRecord
from review.pipeline import ExitCode, RunResult
from review.proc import CommandResult
from review.rating import Outcome, classify, rate
from review.report import render_markdown, write_reports
from review.schemas import (
    DegreeAnswer,
    FailureClass,
    ImpactAnswer,
    RiskAnswer,
    TriggerScope,
    Verdict,
    VerifyStatus,
)
from review.scope import Scope, ScopeKind


def budget(elapsed: float = 90) -> Budget:
    now = [0.0]
    result = Budget(45 * 60, 15, 10**7, clock=lambda: now[0])
    result.start()
    now[0] = elapsed
    return result


def add(
    ledger: Ledger,
    line: int,
    status: Status,
    degree: DegreeAnswer | None = None,
    risk: RiskAnswer | None = None,
    impact: ImpactAnswer | None = None,
) -> FindingRecord:
    """Adds a finding; it is rated when any answer is given (the rest default to HIGH)."""
    record, _ = ledger.add(
        finding(line=line, symbol=f"F{line}", title=f"finding {line}"), 1, "flash"
    )
    record.status = status
    if degree or risk or impact:
        record.degree = degree or high_degree()
        rating = rate(record.degree, risk or high_risk(), impact or high_impact())
        record.apply_rating(rating, classify(rating))
    return record


def full_ledger() -> Ledger:
    ledger = Ledger()
    add(ledger, 1, Status.CONFIRMED, degree=high_degree())  # blocker
    fixed = add(ledger, 2, Status.FIXED, degree=high_degree())
    fixed.notes.append("test: internal/a_test.go")
    add(ledger, 3, Status.CONFIRMED, degree=high_degree(FailureClass.WORKAROUND))  # judgment
    add(  # not worked
        ledger,
        4,
        Status.CONFIRMED,
        degree=high_degree(FailureClass.WORKAROUND),
        risk=high_risk(scope=TriggerScope.SOME_USE_CASES),
        impact=high_impact(5),
    )
    add(  # backlog
        ledger,
        5,
        Status.CONFIRMED,
        degree=high_degree(FailureClass.MINIMAL),
        risk=high_risk(consistent=False, scope=TriggerScope.LIMITED_CONDITIONS),
        impact=high_impact(5),
    )
    add(ledger, 6, Status.CONFIRMED)  # confirmed, not rated
    add(ledger, 7, Status.SUSPECTED)
    refuted = add(ledger, 8, Status.REFUTED)
    refuted.verdict = Verdict(status=VerifyStatus.REFUTED, trigger="", reason="r")
    ledger.record_usage(UsageRecord(
        role="review", model="flash", input_tokens=1000, output_tokens=200,
        thinking_tokens=50, total_tokens=1250, seconds=3.2, ok=True,
    ))  # fmt: skip
    ledger.record_usage(UsageRecord(
        role="review", model="flash", input_tokens=1000, output_tokens=200,
        thinking_tokens=50, total_tokens=1250, seconds=1.0, ok=True,
    ))  # fmt: skip
    return ledger


def scope() -> Scope:
    return Scope(ScopeKind.BRANCH, "branch main...HEAD", skipped=["go.sum", "test/data/x"])


def test_every_section() -> None:
    ledger = full_ledger()
    result = RunResult(
        exit_code=ExitCode.BLOCKER,
        stop_reason="wall clock",
        error="model quota exceeded",
        rounds=2,
        units_total=10,
        units_reviewed=9,
        fixes_kept=1,
        units_unreviewed=1,
        call_failures=[f"review (flash): failure {n}" for n in range(12)],
        gate=[CommandResult("make test", 0, "ok", 1)],
        final_gate=[CommandResult("make lint", 2, "lint broke here", 1)],
        disabled_models=["hydrogen"],
    )
    text = render_markdown(scope(), result, ledger, budget(), fix_mode=True)
    assert "# Local review: branch main...HEAD" in text
    assert "| Result | exit 1: unresolved blocker |" in text
    assert "| Mode | review and fix |" in text
    assert "| Time | 1.5 of 45 minutes |" in text
    assert "| Rounds | 2 of 15 |" in text
    assert "| Units reviewed | 9 of 10 |" in text
    assert "| Tokens | 2,500 |" in text
    assert "| Stopped by | wall clock |" in text
    assert "| Units left unreviewed | 1 |" in text
    assert "| Models disabled after failures | hydrogen |" in text
    assert "| Gate | 1 commands, 1 seconds |" in text
    assert "## Failed model calls (12)" in text
    assert "- review (flash): failure 9\n- and 2 more (see ledger.json)" in text
    assert "failure 10" not in text
    assert "| Error | model quota exceeded |" in text
    assert "## Gate failed" not in text
    assert "## Final gate failed: `make lint`" in text
    assert "lint broke here" in text
    for heading in (
        "## Unresolved blockers (1)",
        "## Fixed (1)",
        "## Needs human review (1)",
        "## Not worked (1)",
        "## Backlog (1)",
        "## Confirmed but not rated (1)",
        "## Suspected (1)",
        "## Refuted (1)",
    ):
        assert heading in text
    assert "degree HIGH (catastrophic), risk HIGH, impact HIGH (80% of users)" in text
    assert "  - test: internal/a_test.go" in text
    assert "- **Rating:** not rated" in text
    assert "- `internal/a.go:8` finding 8" in text
    assert "| review | flash | 2 | 2,000 | 400 | 100 | 2,500 | 4 |" in text
    assert "Not reviewed (excluded, context or generated): 2 files." in text
    assert "Emina" not in text


def test_empty_report() -> None:
    text = render_markdown(
        Scope(ScopeKind.STAGED, "staged"), RunResult(), Ledger(), budget(0), fix_mode=False
    )
    assert "| Result | exit 0: no unresolved blockers |" in text
    assert "| Mode | report only |" in text
    assert "Stopped by" not in text
    assert "Failed model calls" not in text
    assert "left unreviewed" not in text
    assert "| Gate |" not in text
    assert "Models disabled" not in text
    assert "| Error |" not in text
    assert "## Unresolved blockers (0)" in text
    assert "## Refuted (0)\n\nNone." in text
    assert "Confirmed but not rated" not in text
    assert "Not reviewed" not in text
    assert text.endswith("|\n")


def test_trigger_prefers_the_verifier() -> None:
    ledger = Ledger()
    record = add(ledger, 1, Status.SUSPECTED)
    record.verdict = Verdict(status=VerifyStatus.CONFIRMED, trigger="verifier says", reason="r")
    record.finding = record.finding.model_copy(update={"symbol": ""})
    text = render_markdown(scope(), RunResult(), ledger, budget(), fix_mode=False)
    assert "- **Trigger:** verifier says" in text
    assert "- **Where:** `internal/a.go:1`\n" in text


def test_gate_failure_shows_the_tail() -> None:
    result = RunResult(
        exit_code=ExitCode.GATE, gate=[CommandResult("make test", 1, "x" * 5000 + "END", 1)]
    )
    text = render_markdown(scope(), result, Ledger(), budget(), fix_mode=False)
    assert "## Gate failed: `make test`" in text
    assert "END\n```" in text
    assert "x" * 4000 not in text


def test_write_reports(tmp_path: Path) -> None:
    ledger = full_ledger()
    result = RunResult(
        exit_code=ExitCode.BLOCKER,
        rounds=2,
        stop_reason="rounds",
        gate=[CommandResult("make test", 0, "ok", 12.34)],
        disabled_models=["hydrogen"],
    )
    run_dir = tmp_path / "runs" / "1"
    path = write_reports(run_dir, scope(), result, ledger, budget(), fix_mode=False)
    assert path == run_dir / "report.md"
    assert sorted(p.name for p in run_dir.iterdir()) == ["ledger.json", "report.json", "report.md"]
    summary = json.loads((run_dir / "report.json").read_text())
    assert summary["exit_code"] == 1
    assert summary["meaning"] == "unresolved blocker"
    assert summary["scope"] == "branch main...HEAD"
    assert summary["seconds"] == 90.0
    assert summary["tokens"] == 2500
    assert summary["stop_reason"] == "rounds"
    assert summary["gate"] == [
        {"command": "make test", "ok": True, "seconds": 12.3, "timed_out": False}
    ]
    assert summary["final_gate"] == []
    assert summary["disabled_models"] == ["hydrogen"]
    assert set(summary["outcomes"]) == {o.value for o in Outcome}
    assert len(summary["outcomes"]["blocker"]) == 2
    assert summary["statuses"]["confirmed"] == 5
    assert len(Ledger.load(run_dir / "ledger.json").records) == 8
