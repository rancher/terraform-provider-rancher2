"""The bounded pipeline, end to end with scripted models."""

from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

import pytest
from conftest import finding

from review.backends.base import BackendError
from review.backends.fake import FakeBackend, Reply
from review.budget import Budget
from review.calls import ModelCaller
from review.checkpoint import CheckpointError
from review.config import Config, load_config
from review.implement import Implementer
from review.ledger import FindingRecord, Ledger, Status
from review.pipeline import ExitCode, Pipeline
from review.proc import CommandResult
from review.profile import ProductContext
from review.rating import Outcome
from review.scope import FileChange, Scope, ScopeKind

GO = "package a\n\nfunc Do() error {\n\treturn nil\n}\n"
BLOCKER = {
    "DegreeAnswer": {"failure_class": "catastrophic", "rationale": "r"},
    "RiskAnswer": {
        "consistent": True,
        "scope": "every-use-case",
        "new_resources_only": False,
        "conditions": [],
        "rationale": "r",
    },
    "ImpactAnswer": {
        "percent_affected": 90,
        "important_users": False,
        "affected_user_stories": [],
        "rationale": "r",
    },
}
JUDGMENT = {**BLOCKER, "DegreeAnswer": {"failure_class": "workaround", "rationale": "r"}}
NOT_WORKED = {
    **JUDGMENT,
    "RiskAnswer": {**BLOCKER["RiskAnswer"], "scope": "some-use-cases"},
    "ImpactAnswer": {**BLOCKER["ImpactAnswer"], "percent_affected": 5},
}
CONFIRMED = {"status": "confirmed", "trigger": "verified trigger", "reason": "r"}
NO_FINDINGS = {"findings": []}


def one_finding(**overrides: Any) -> dict[str, Any]:
    values: dict[str, Any] = {"file": "ignored", "line": 4, **overrides}
    return {"findings": [finding(**values).model_dump()]}


class Clock:
    """A manual clock."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


class GateRunner:
    """Answers gate commands; any command containing a failing word fails."""

    def __init__(self, failing: Sequence[str] = ()) -> None:
        self.failing = list(failing)
        self.commands: list[str] = []
        self.timeouts: list[float] = []

    def __call__(
        self, args: Sequence[str], cwd: Path, timeout: float, env: Mapping[str, str] | None
    ) -> CommandResult:
        del cwd, env
        self.timeouts.append(timeout)
        command = " ".join(args)
        self.commands.append(command)
        code = 1 if any(word in command for word in self.failing) else 0
        return CommandResult(command, code, f"output of {command}", 0.1)


class FakeImplementer(Implementer):
    """Marks findings fixed (or not) and returns the files a fix changed."""

    def __init__(
        self, behaviour: Callable[[FindingRecord], list[FileChange]], seconds: float = 10
    ) -> None:  # pylint: disable=super-init-not-called
        self.behaviour = behaviour
        self.seconds = seconds
        self.attempted: list[str] = []

    def phase_seconds(self) -> float:
        return self.seconds

    def attempt(self, record: FindingRecord) -> list[FileChange]:
        self.attempted.append(record.fingerprint)
        return self.behaviour(record)


class Run:
    """A pipeline wired to scripted collaborators."""

    def __init__(
        self,
        tmp_path: Path,
        replies: dict[str, list[Reply]] | None = None,
        default: dict[str, Reply] | None = None,
        files: dict[str, str] | None = None,
        overrides: dict[str, Any] | None = None,
        gate_failing: Sequence[str] = (),
        implementer: Implementer | None = None,
        max_tokens: int = 10**9,
        max_rounds: int = 15,
    ) -> None:
        files = files if files is not None else {"internal/a.go": GO}
        for rel, text in files.items():
            path = tmp_path / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        settings: dict[str, Any] = {"gate": ["make test"], "models": {"deep_review": ["pro"]}}
        settings.update(overrides or {})
        self.config: Config = load_config(tmp_path, settings)
        self.scope = Scope(
            ScopeKind.DIRECTORY,
            "test scope",
            [FileChange(rel, whole_file=True) for rel in files],
            files.get,
        )
        self.clock = Clock()
        self.budget = Budget(600, max_rounds, max_tokens, clock=self.clock)
        self.ledger = Ledger()
        merged_default: dict[str, Reply] = {"ReviewResult": NO_FINDINGS, "Verdict": CONFIRMED}
        merged_default.update(BLOCKER)
        merged_default.update(default or {})
        self.backend = FakeBackend(replies=replies or {}, default=merged_default)
        self.caller = ModelCaller(self.backend, self.budget, self.ledger, 5, 3)
        self.gate = GateRunner(gate_failing)
        self.logs: list[str] = []
        self.pipeline = Pipeline(
            self.config,
            self.scope,
            self.caller,
            self.budget,
            self.ledger,
            ProductContext(tmp_path / "none.json", tmp_path / "none.md", ["internal/"]),
            self.gate,
            implementer=implementer,
            log=self.logs.append,
            rubric="RUBRIC TEXT",
        )

    def run(self):
        return self.pipeline.run()

    def schemas(self) -> list[str]:
        return [name for name, _, _ in self.backend.calls]

    def records(self) -> list[FindingRecord]:
        return list(self.ledger.records.values())


def test_gate_failure_makes_no_model_calls(tmp_path: Path) -> None:
    run = Run(tmp_path, overrides={"gate": ["make test", "make lint"]}, gate_failing=["test"])
    result = run.run()
    assert result.exit_code is ExitCode.GATE
    assert run.gate.commands == ["make test"]
    assert run.backend.calls == []
    assert "gate failed; no model calls made" in run.logs


def test_report_only_blocker(tmp_path: Path) -> None:
    run = Run(tmp_path, replies={"ReviewResult": [one_finding()]})
    result = run.run()
    assert result.exit_code is ExitCode.BLOCKER
    assert result.rounds == 1
    assert (result.units_total, result.units_reviewed) == (1, 1)
    assert result.final_gate == []
    record = run.records()[0]
    assert record.status is Status.CONFIRMED
    assert record.outcome is Outcome.BLOCKER
    assert record.finding.file == "internal/a.go"  # normalized to the unit
    assert record.finding.line == 4
    assert record.verdict is not None
    assert "verified trigger" in record.describe()
    # high risk Go file: the default reviewer plus the deep reviewer
    assert run.schemas().count("ReviewResult") == 2
    review_models = sorted(m for name, m, _ in run.backend.calls if name == "ReviewResult")
    assert review_models == ["gemini-3.8-flash", "pro"]
    assert "RUBRIC TEXT" in run.backend.calls[0][2]
    assert run.schemas()[-3:].count("ImpactAnswer") == 1


def test_low_risk_files_get_one_reviewer_and_diff_prompt(tmp_path: Path) -> None:
    run = Run(tmp_path, files={"README.md": "hello\n"})
    run.scope.changes = [FileChange("README.md", diff="@@ -1 +1 @@\n+hello\n")]
    assert run.run().exit_code is ExitCode.OK
    assert run.schemas() == ["ReviewResult"]
    assert "Changed hunks" in run.backend.calls[0][2]


def test_out_of_range_lines_move_to_the_unit_start(tmp_path: Path) -> None:
    run = Run(tmp_path, replies={"ReviewResult": [one_finding(line=999)]})
    run.run()
    assert run.records()[0].finding.line == 1


def test_empty_trigger_is_suspected_without_verification(tmp_path: Path) -> None:
    run = Run(tmp_path, replies={"ReviewResult": [one_finding(trigger="  ")]})
    result = run.run()
    assert result.exit_code is ExitCode.OK
    record = run.records()[0]
    assert record.status is Status.SUSPECTED
    assert record.notes == ["reviewer named no concrete trigger"]
    assert "Verdict" not in run.schemas()


def test_same_finding_from_two_reviewers_is_one_record(tmp_path: Path) -> None:
    run = Run(tmp_path, default={"ReviewResult": one_finding()})
    run.run()
    assert len(run.records()) == 1
    assert sorted(run.records()[0].reviewers) == ["gemini-3.8-flash", "pro"]
    assert run.schemas().count("Verdict") == 1


def test_dedup_merges_and_keeps(tmp_path: Path) -> None:
    text = "\n".join(f"line {i}" for i in range(1, 121))
    findings = {
        "findings": [
            finding(file="x", line=1, symbol="").model_dump(),
            finding(file="x", line=60, symbol="").model_dump(),
            finding(file="x", line=110, symbol="").model_dump(),
        ]
    }
    run = Run(tmp_path, files={"notes.txt": text}, replies={"ReviewResult": [findings]})
    first_id: list[str] = []

    def duplicate(prompt: str) -> dict[str, str]:
        del prompt
        first_id.append(next(iter(run.ledger.records)))
        return {"duplicate_of": first_id[0]}

    run.backend.replies["DuplicateCheck"] = [duplicate, {"duplicate_of": "unknown"}]
    run.run()
    lines = sorted(r.finding.line for r in run.records())
    assert lines == [1, 110]
    assert run.schemas().count("DuplicateCheck") == 2
    assert run.schemas().count("Verdict") == 2


def test_verify_outcomes(tmp_path: Path) -> None:
    three = {
        "findings": [
            finding(file="x", line=1).model_dump(),
            finding(file="x", line=1, category="security").model_dump(),
            finding(file="x", line=1, category="docs").model_dump(),
            finding(file="x", line=1, category="tests").model_dump(),
        ]
    }
    verdicts: list[Reply] = [
        {"status": "refuted", "trigger": "", "reason": "r"},
        {"status": "suspected", "trigger": "", "reason": "r"},
        BackendError("flaky"),
        {"status": "confirmed", "trigger": "", "reason": "r"},
    ]
    run = Run(
        tmp_path,
        files={"a.txt": "a\n"},
        replies={"ReviewResult": [three], "Verdict": verdicts},
        overrides={"limits": {"workers": 1}},
        default=JUDGMENT,
    )
    result = run.run()
    statuses = [r.status for r in run.records()]
    assert statuses == [Status.REFUTED, Status.SUSPECTED, Status.NEW, Status.CONFIRMED]
    assert result.exit_code is ExitCode.BUDGET  # one finding never got a verdict
    assert not result.triage_complete


def test_missing_rating_leaves_triage_incomplete(tmp_path: Path) -> None:
    run = Run(
        tmp_path,
        replies={"ReviewResult": [one_finding()], "RiskAnswer": [BackendError("x")]},
    )
    result = run.run()
    assert result.exit_code is ExitCode.BUDGET
    assert run.records()[0].notes == ["not rated: a rating call got no answer"]


@pytest.mark.parametrize(
    ("ratings", "outcome"), [(JUDGMENT, Outcome.JUDGMENT), (NOT_WORKED, Outcome.NOT_WORKED)]
)
def test_non_blocking_outcomes_exit_ok(
    tmp_path: Path, ratings: dict[str, Reply], outcome: Outcome
) -> None:
    run = Run(tmp_path, replies={"ReviewResult": [one_finding()]}, default=ratings)
    assert run.run().exit_code is ExitCode.OK
    assert run.records()[0].outcome is outcome


def test_verify_context_uses_the_unit_for_large_or_unreadable_files(tmp_path: Path) -> None:
    big = "\n".join(f"line {i}" for i in range(1, 700))
    run = Run(
        tmp_path,
        files={"big.txt": big},
        replies={"ReviewResult": [one_finding(line=5)]},
        # one worker: the single scripted finding must go to the first unit (lines 1-50), not
        # to whichever of the 14 units a parallel worker happens to review first
        overrides={"limits": {"max_unit_lines": 50, "workers": 1}},
    )
    run.run()
    verify_prompt = next(p for name, _, p in run.backend.calls if name == "Verdict")
    assert "line 699" not in verify_prompt
    assert "    5| line 5" in verify_prompt
    record = run.records()[0]
    run.pipeline._finding_units.clear()  # pyright: ignore[reportPrivateUsage]
    run.scope.read = lambda _rel: None
    assert run.pipeline._verify_context(record) == ""  # pyright: ignore[reportPrivateUsage]


def test_token_cap_stops_the_run(tmp_path: Path) -> None:
    run = Run(
        tmp_path,
        files={f"f{i}.txt": "x\n" for i in range(5)},
        overrides={"limits": {"workers": 1}},
        max_tokens=250,
    )
    result = run.run()
    assert result.exit_code is ExitCode.BUDGET
    assert result.stop_reason == "tokens"
    assert run.caller.skipped == 2
    assert result.units_reviewed == 3


def test_wall_clock_stops_the_run(tmp_path: Path) -> None:
    run = Run(tmp_path, files={"a.txt": "a\n"})

    def slow(prompt: str) -> dict[str, Any]:
        del prompt
        run.clock.now = 601
        return one_finding()

    run.backend.replies["ReviewResult"] = [slow]
    result = run.run()
    assert result.exit_code is ExitCode.BUDGET
    assert result.stop_reason == "wall-clock"
    assert run.records()[0].status is Status.NEW


def test_infrastructure_failure(tmp_path: Path) -> None:
    run = Run(
        tmp_path,
        files={f"f{i}.txt": "x\n" for i in range(3)},
        default={"ReviewResult": BackendError("permission denied")},
        overrides={"limits": {"workers": 1}},
    )
    result = run.run()
    assert result.exit_code is ExitCode.INFRA
    assert "3 model calls failed in a row" in result.error


def _fix_all(tmp_path: Path, rel: str = "internal/a.go") -> Callable[[FindingRecord], list]:
    def behaviour(record: FindingRecord) -> list[FileChange]:
        record.status = Status.FIXED
        (tmp_path / rel).write_text(GO + "// fixed\n")
        return [FileChange(rel, diff="@@ -6,0 +7 @@\n+// fixed\n")]

    return behaviour


def test_fix_mode_rereviews_changed_code_and_runs_the_final_gate(tmp_path: Path) -> None:
    implementer = FakeImplementer(_fix_all(tmp_path))
    run = Run(tmp_path, replies={"ReviewResult": [one_finding()]}, implementer=implementer)
    result = run.run()
    assert result.exit_code is ExitCode.OK
    assert result.fixes_kept == 1
    assert result.rounds == 2
    assert run.records()[0].status is Status.FIXED
    assert run.gate.commands == ["make test", "make test"]
    assert len(result.final_gate) == 1
    assert "running the final gate" in run.logs


def test_final_gate_failure(tmp_path: Path) -> None:
    implementer = FakeImplementer(_fix_all(tmp_path))
    run = Run(tmp_path, replies={"ReviewResult": [one_finding()]}, implementer=implementer)
    run.gate.failing = []
    original = run.gate.__call__

    def gate(args: Sequence[str], cwd: Path, timeout: float, env: Any) -> CommandResult:
        result = original(args, cwd, timeout, env)
        if len(run.gate.commands) > 1:
            return CommandResult(result.command, 2, "broken", 0.1)
        return result

    run.pipeline._runner = gate  # pyright: ignore[reportPrivateUsage]
    assert run.run().exit_code is ExitCode.GATE


def test_reported_again_after_a_fix_is_a_stall(tmp_path: Path) -> None:
    implementer = FakeImplementer(_fix_all(tmp_path))
    run = Run(tmp_path, default={"ReviewResult": one_finding()}, implementer=implementer)
    result = run.run()
    assert result.stop_reason == "stall: a fixed finding was reported again"
    assert result.rounds == 2
    assert run.records()[0].reopened
    # The fix is still recorded as kept, but the run stopped short, so it isn't a clean exit.
    assert not result.triage_complete
    assert result.exit_code is ExitCode.BUDGET


def test_failed_fix_ends_the_run_with_the_blocker_open(tmp_path: Path) -> None:
    def fail(record: FindingRecord) -> list[FileChange]:
        record.status = Status.TEST_FAILED
        return []

    implementer = FakeImplementer(fail)
    run = Run(tmp_path, replies={"ReviewResult": [one_finding()]}, implementer=implementer)
    result = run.run()
    assert result.exit_code is ExitCode.BLOCKER
    assert result.rounds == 1
    assert result.final_gate == []


def test_no_time_to_start_a_fix(tmp_path: Path) -> None:
    implementer = FakeImplementer(_fix_all(tmp_path), seconds=601)
    run = Run(tmp_path, replies={"ReviewResult": [one_finding()]}, implementer=implementer)
    result = run.run()
    assert implementer.attempted == []
    assert result.exit_code is ExitCode.BLOCKER
    assert "not enough wall clock left to start another fix" in run.logs


def test_round_backstop_leaves_fixed_code_unreviewed(tmp_path: Path) -> None:
    implementer = FakeImplementer(_fix_all(tmp_path))
    run = Run(
        tmp_path,
        replies={"ReviewResult": [one_finding()]},
        implementer=implementer,
        max_rounds=1,
    )
    result = run.run()
    assert result.stop_reason == "rounds"
    assert result.exit_code is ExitCode.BUDGET
    assert result.final_gate  # the kept fix is still gated
    # The code the fix changed was never reviewed again, so it counts as unreviewed.
    assert result.units_unreviewed == 1


def test_checkpoint_errors_are_infrastructure_failures(tmp_path: Path) -> None:
    def broken(record: FindingRecord) -> list[FileChange]:
        raise CheckpointError("HEAD moved")

    run = Run(
        tmp_path, replies={"ReviewResult": [one_finding()]}, implementer=FakeImplementer(broken)
    )
    result = run.run()
    assert result.exit_code is ExitCode.INFRA
    assert result.error == "working tree checkpoint failed: HEAD moved"


def test_no_units_is_a_clean_run(tmp_path: Path) -> None:
    run = Run(tmp_path, files={})
    result = run.run()
    assert result.exit_code is ExitCode.OK
    assert result.rounds == 0
    assert run.backend.calls == []


def _advancing(run: Run, seconds: float) -> Callable[[str], dict[str, Any]]:
    """A review reply that takes `seconds` of the manual clock."""

    def reply(prompt: str) -> dict[str, Any]:
        del prompt
        run.clock.now += seconds
        return NO_FINDINGS

    return reply


def test_review_stops_at_its_share_and_the_rest_waits_for_the_next_round(tmp_path: Path) -> None:
    run = Run(
        tmp_path,
        files={f"f{i}.txt": "x\n" for i in range(3)},
        overrides={"limits": {"workers": 1, "review_share": 0.5}},
    )
    run.backend.default["ReviewResult"] = _advancing(run, 150)
    result = run.run()
    # round 1 may review until 300 of 600 seconds: two units; the third waits for round 2
    assert result.rounds == 2
    assert (result.units_reviewed, result.units_unreviewed) == (3, 0)
    assert result.exit_code is ExitCode.OK
    assert "  review time for this round is up; 1 units wait for the next" in run.logs


def test_units_review_never_reached_are_reported_unreviewed(tmp_path: Path) -> None:
    run = Run(
        tmp_path,
        files={f"f{i}.txt": "x\n" for i in range(3)},
        overrides={"limits": {"workers": 1, "review_share": 0.5}},
        max_rounds=1,
    )
    run.backend.default["ReviewResult"] = _advancing(run, 150)
    result = run.run()
    assert result.stop_reason == "rounds"
    assert (result.units_reviewed, result.units_unreviewed) == (2, 1)
    assert result.exit_code is ExitCode.BUDGET


@pytest.mark.parametrize(("max_rounds", "reviewed"), [(2, True), (1, False)])
def test_a_unit_whose_review_call_failed_waits_for_the_next_round(
    tmp_path: Path, max_rounds: int, reviewed: bool
) -> None:
    run = Run(tmp_path, files={"f.txt": "x\n"}, max_rounds=max_rounds)
    run.backend.replies["ReviewResult"] = [BackendError("boom")]
    result = run.run()
    assert "  the review calls failed; 1 units wait for the next" in run.logs
    if reviewed:
        assert (result.rounds, result.units_reviewed, result.units_unreviewed) == (2, 1, 0)
        assert result.exit_code is ExitCode.OK
    else:
        assert (result.units_reviewed, result.units_unreviewed) == (0, 1)
        assert result.exit_code is ExitCode.BUDGET


def test_units_are_reviewed_highest_risk_first(tmp_path: Path) -> None:
    files = {
        "a_notes.txt": "x\n",
        "internal/a_test.go": GO,
        "internal/b.txt": "x\n",
        "internal/c.go": GO,
    }
    run = Run(
        tmp_path,
        files=files,
        overrides={"limits": {"workers": 1}, "models": {"deep_review": []}},
    )
    run.run()
    order = [
        [path for path in files if path in prompt]
        for name, _, prompt in run.backend.calls
        if name == "ReviewResult"
    ]
    assert order == [["internal/c.go"], ["internal/b.txt"], ["a_notes.txt"], ["internal/a_test.go"]]


def test_disabled_deep_reviewers_are_not_called_and_leave_high_risk_units_unreviewed(
    tmp_path: Path,
) -> None:
    run = Run(tmp_path)
    run.caller.disabled.add("pro")
    result = run.run()
    assert [m for name, m, _ in run.backend.calls if name == "ReviewResult"] == ["gemini-3.8-flash"]
    assert (result.units_reviewed, result.units_unreviewed) == (0, 1)
    assert result.exit_code is ExitCode.BUDGET
    assert "  1 units need a disabled model and stay unreviewed" in run.logs


@pytest.mark.parametrize(("max_rounds", "reviewed"), [(2, True), (1, False)])
def test_a_high_risk_unit_waits_until_its_deep_review_answers(
    tmp_path: Path, max_rounds: int, reviewed: bool
) -> None:
    # The review model answers, the deep review call fails: the unit is not reviewed yet.
    run = Run(
        tmp_path,
        replies={"ReviewResult": [NO_FINDINGS, BackendError("boom")]},
        overrides={"limits": {"workers": 1}},
        max_rounds=max_rounds,
    )
    result = run.run()
    assert "  the review calls failed; 1 units wait for the next" in run.logs
    deep_calls = [m for name, m, _ in run.backend.calls if name == "ReviewResult" and m == "pro"]
    if reviewed:
        assert len(deep_calls) == 2
        assert (result.rounds, result.units_reviewed, result.units_unreviewed) == (2, 1, 0)
        assert result.exit_code is ExitCode.OK
    else:
        assert len(deep_calls) == 1
        assert (result.units_reviewed, result.units_unreviewed) == (0, 1)
        assert result.exit_code is ExitCode.BUDGET


def test_a_deep_reviewer_disabled_during_the_round_leaves_the_unit_unreviewed(
    tmp_path: Path,
) -> None:
    run = Run(tmp_path, overrides={"limits": {"workers": 1}})

    def fail_and_disable(prompt: str) -> dict[str, Any]:
        del prompt
        run.caller.disabled.add("pro")
        raise BackendError("boom")

    run.backend.replies["ReviewResult"] = [NO_FINDINGS, fail_and_disable]
    result = run.run()
    assert result.rounds == 1
    assert (result.units_reviewed, result.units_unreviewed) == (0, 1)
    assert result.exit_code is ExitCode.BUDGET
    assert "  1 units need a disabled model and stay unreviewed" in run.logs
    assert not any("wait for the next" in line for line in run.logs)


def test_thinking_levels_per_role(tmp_path: Path) -> None:
    run = Run(
        tmp_path,
        replies={"ReviewResult": [one_finding()]},
        overrides={"limits": {"workers": 1}, "thinking": {"deep_review": "high"}},
    )
    run.run()
    levels = {
        (name, model): level
        for (name, model, _), level in zip(run.backend.calls, run.backend.thinking, strict=True)
    }
    assert levels[("ReviewResult", "gemini-3.8-flash")] == "low"
    assert levels[("ReviewResult", "pro")] == "high"
    assert levels[("Verdict", "gemini-3.1-pro-preview")] == "medium"
    assert levels[("DegreeAnswer", "gemini-3.8-flash")] == "low"


def test_the_first_gate_may_not_outlast_the_wall_clock(tmp_path: Path) -> None:
    implementer = FakeImplementer(_fix_all(tmp_path))
    run = Run(
        tmp_path,
        replies={"ReviewResult": [one_finding()]},
        implementer=implementer,
        overrides={"limits": {"gate_timeout_s": 1200}},
    )
    result = run.run()
    assert run.gate.timeouts == [600, 1200]  # the final gate has its own reserve
    assert len(result.final_gate) == 1
    assert "  passed in 0s" in run.logs
