"""The red/green implementation phases, against a real git repository and scripted agents."""

from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

import pytest
from conftest import commit_all, finding, run_git

from review.backends.base import AgentResult, BackendError
from review.backends.fake import FAKE_USAGE, FakeAgent, FakeBackend
from review.budget import Budget
from review.calls import ModelCaller
from review.config import load_config
from review.implement import Implementer
from review.ledger import Ledger, Phase, Status
from review.proc import CommandResult, run_command
from review.testrun import TestRunner

TEST_FILE = "lib/a.test.js"


class Clock:
    """A manual clock."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


def scripted_tests(repo: Path) -> Callable[..., CommandResult]:
    """Node tests pass once src.txt says "fixed"; Go package tests fail if bad.go exists."""

    def run(
        args: Sequence[str], cwd: Path, timeout: float, env: Mapping[str, str] | None
    ) -> CommandResult:
        del cwd, timeout, env
        joined = " ".join(args)
        if args[0] == "go":
            if (repo / "bad.go").exists():
                return CommandResult(joined, 1, "--- FAIL: TestPkg", 0.1)
            return CommandResult(joined, 0, "ok", 0.1)
        if (repo / "nobuild").exists():
            return CommandResult(joined, 1, "SyntaxError", 0.1)
        if "fixed" in (repo / "src.txt").read_text():
            return CommandResult(joined, 0, "# pass 1\n# fail 0", 0.1)
        return CommandResult(joined, 1, "# pass 0\n# fail 1\nnot ok 1 - demo", 0.1)

    return run


def write_test(prompt: str, cwd: Path) -> None:
    del prompt
    (cwd / "lib").mkdir(exist_ok=True)
    (cwd / TEST_FILE).write_text("test('demo')\n")


def fix(prompt: str, cwd: Path) -> None:
    del prompt
    (cwd / "src.txt").write_text("fixed\n")


def edit(rel: str, text: str = "x\n") -> Callable[[str, Path], None]:
    def action(prompt: str, cwd: Path) -> None:
        del prompt
        (cwd / rel).parent.mkdir(parents=True, exist_ok=True)
        (cwd / rel).write_text(text)

    return action


def nothing(prompt: str, cwd: Path) -> None:
    del prompt, cwd


class Harness:
    """An implementer wired to scripted collaborators."""

    def __init__(
        self,
        repo: Path,
        actions: list[Callable[[str, Path], AgentResult | None]],
        red_checks: list[object] | None = None,
        clock: Clock | None = None,
        runner: Callable[..., CommandResult] = run_command,
        test_before: dict[str, list[str]] | None = None,
    ) -> None:
        self.repo = repo
        self.config = load_config(
            repo,
            {
                "test_before": test_before or {},
                "limits": {
                    "test_writer_timeout_s": 10,
                    "fixer_timeout_s": 10,
                    "final_gate_reserve_s": 10,
                },
            },
        )
        self.clock = clock or Clock()
        self.budget = Budget(3600, 15, 10**9, clock=self.clock)
        self.budget.start()
        self.ledger = Ledger()
        replies: list[object] = (
            red_checks if red_checks is not None else [{"demonstrates": True, "reason": "ok"}]
        )
        self.backend = FakeBackend(replies={"RedCheck": replies})  # type: ignore[dict-item]
        self.caller = ModelCaller(self.backend, self.budget, self.ledger, 5, 5)
        self.agent = FakeAgent(list(actions))
        self.logs: list[str] = []
        tests = TestRunner(repo, scripted_tests(repo), 60, {}, {})
        self.implementer = Implementer(
            self.config, self.agent, self.caller, self.budget, tests, runner, self.logs.append
        )
        self.record, _ = self.ledger.add(finding(file="src.txt", line=1), 1, "m")
        self.record.status = Status.CONFIRMED


@pytest.fixture
def repo(git_repo: Path) -> Path:
    (git_repo / "src.txt").write_text("broken\n")
    commit_all(git_repo)
    return git_repo


def _status(repo: Path) -> str:
    return run_git(repo, "status", "--porcelain")


def test_red_then_green_keeps_the_fix(repo: Path) -> None:
    harness = Harness(repo, [write_test, fix])
    assert harness.implementer.phase_seconds() == 30
    changes = harness.implementer.attempt(harness.record)
    record = harness.record
    assert record.status is Status.FIXED
    assert record.test_files == [TEST_FILE]
    assert record.attempts == {Phase.TEST: 1, Phase.FIX: 1}
    assert [c.path for c in changes] == ["src.txt"]
    assert "+fixed" in changes[0].diff
    assert (repo / TEST_FILE).exists()
    assert any(note.startswith("test: accepted lib/a.test.js") for note in record.notes)
    assert "fix: kept after attempt 1" in record.notes
    roles = [u.role for u in harness.ledger.usage]
    assert roles == ["test-writer", "red-check", "fixer"]
    assert "Finding" in harness.agent.prompts[0] or "src.txt" in harness.agent.prompts[0]
    assert "--test-name-pattern=^(demo)$' lib/a.test.js" in harness.agent.prompts[1]
    # both sessions may back off on throttling while the budget still affords their phase
    assert harness.agent.stopping == [False, False]
    assert harness.backend.stopping == [False]


def test_new_files_from_the_fix_are_reviewed_whole(repo: Path) -> None:
    def fix_with_new_file(prompt: str, cwd: Path) -> None:
        fix(prompt, cwd)
        (cwd / "helper.txt").write_text("new\n")

    harness = Harness(repo, [write_test, fix_with_new_file])
    changes = harness.implementer.attempt(harness.record)
    by_path = {c.path: c for c in changes}
    assert by_path["helper.txt"].whole_file
    assert not by_path["src.txt"].whole_file


def test_diff_failure_falls_back_to_whole_file(repo: Path) -> None:
    def failing_git(
        args: Sequence[str], cwd: Path, timeout: float, env: Mapping[str, str] | None
    ) -> CommandResult:
        del cwd, timeout, env
        return CommandResult(" ".join(args), 1, "fatal", 0.1)

    harness = Harness(repo, [write_test, fix], runner=failing_git)
    changes = harness.implementer.attempt(harness.record)
    assert [(c.path, c.whole_file, c.diff) for c in changes] == [("src.txt", True, "")]


@pytest.mark.parametrize(
    ("actions", "red_checks", "reason"),
    [
        ([nothing, nothing], None, "no files changed"),
        ([edit("src.txt"), edit("other.go")], None, "edited non-test files: src.txt"),
        ([edit("lib/notes_test.go", "package lib\n")] * 2, None, "no new test functions"),
        (
            [write_test, write_test],
            [{"demonstrates": False, "reason": "unrelated"}] * 2,
            "unrelated",
        ),
        ([write_test, write_test], [BackendError("down")] * 2, "the red check got no answer"),
    ],
)
def test_red_rejections_restore_the_tree(
    repo: Path,
    actions: list[Callable[[str, Path], None]],
    red_checks: list[object] | None,
    reason: str,
) -> None:
    before = _status(repo)
    harness = Harness(repo, list(actions), red_checks=red_checks)
    assert harness.implementer.attempt(harness.record) == []
    assert harness.record.status is Status.TEST_FAILED
    assert harness.record.attempts[Phase.TEST] == 2
    assert harness.record.attempts[Phase.FIX] == 0
    assert any(reason in note for note in harness.record.notes)
    assert _status(repo) == before
    assert any("test rejected" in line for line in harness.logs)


def test_red_rejects_a_test_that_already_passes(repo: Path) -> None:
    (repo / "src.txt").write_text("fixed\n")
    commit_all(repo)
    harness = Harness(repo, [write_test])
    harness.config.limits.attempts_per_phase = 1
    harness.implementer.attempt(harness.record)
    assert "passes before any fix" in harness.record.notes[0]


def test_red_rejects_a_test_that_does_not_run(repo: Path) -> None:
    (repo / "nobuild").write_text("")
    commit_all(repo)
    harness = Harness(repo, [write_test])
    harness.config.limits.attempts_per_phase = 1
    harness.implementer.attempt(harness.record)
    assert "did not build or did not run" in harness.record.notes[0]


def test_red_succeeds_on_the_second_attempt(repo: Path) -> None:
    harness = Harness(repo, [edit("src.txt"), write_test, fix])
    harness.implementer.attempt(harness.record)
    assert harness.record.status is Status.FIXED
    assert harness.record.attempts[Phase.TEST] == 2
    writers = [u.model for u in harness.ledger.usage if u.role == "test-writer"]
    assert writers == ["claude-sonnet-5-5-high", "claude-opus-5-5-high"]


def test_an_empty_retry_model_reuses_the_first(repo: Path) -> None:
    harness = Harness(repo, [edit("src.txt"), write_test, fix])
    harness.config.models.test_writer_retry = ""
    harness.implementer.attempt(harness.record)
    writers = [u.model for u in harness.ledger.usage if u.role == "test-writer"]
    assert writers == ["claude-sonnet-5-5-high", "claude-sonnet-5-5-high"]


def test_green_rejections_then_success(repo: Path) -> None:
    harness = Harness(repo, [write_test, edit(TEST_FILE, "test('weakened')\n"), fix])
    harness.config.limits.attempts_per_phase = 3
    harness.implementer.attempt(harness.record)
    assert harness.record.status is Status.FIXED
    assert "fix attempt 1: edited test files: lib/a.test.js" in harness.record.notes
    assert "previous attempt was discarded" in harness.agent.prompts[2]
    assert (repo / TEST_FILE).read_text() == "test('demo')\n"
    fixers = [u.model for u in harness.ledger.usage if u.role == "fixer"]
    assert fixers == ["claude-opus-5-5-high", "claude-opus-5-5-high"]


def test_green_failure_restores_the_starting_state(repo: Path) -> None:
    before = _status(repo)
    harness = Harness(repo, [write_test, nothing, edit("src.txt", "still broken\n")])
    assert harness.implementer.attempt(harness.record) == []
    assert harness.record.status is Status.FIX_FAILED
    notes = harness.record.notes
    assert "fix attempt 1: no files changed" in notes
    assert "fix attempt 2: the regression test still fails" in notes
    assert _status(repo) == before
    assert not (repo / TEST_FILE).exists()


def test_green_rejects_a_fix_that_breaks_package_tests(repo: Path) -> None:
    def fix_and_break(prompt: str, cwd: Path) -> None:
        fix(prompt, cwd)
        (cwd / "bad.go").write_text("package a\n")

    harness = Harness(repo, [write_test, fix_and_break])
    harness.config.limits.attempts_per_phase = 1
    harness.implementer.attempt(harness.record)
    assert harness.record.status is Status.FIX_FAILED
    assert "fix attempt 1: the touched packages' tests fail" in harness.record.notes


def test_no_time_for_the_test_writer(repo: Path) -> None:
    clock = Clock()
    harness = Harness(repo, [write_test], clock=clock)
    clock.now = 3600 - 29
    harness.implementer.attempt(harness.record)
    assert harness.record.status is Status.TEST_FAILED
    assert harness.record.notes == ["test: not enough wall clock left for another attempt"]
    assert harness.agent.prompts == []


def test_no_time_for_the_fixer(repo: Path) -> None:
    clock = Clock()

    def slow_test(prompt: str, cwd: Path) -> None:
        write_test(prompt, cwd)
        clock.now = 3600 - 19

    harness = Harness(repo, [slow_test, fix], clock=clock)
    harness.implementer.attempt(harness.record)
    assert harness.record.status is Status.FIX_FAILED
    assert "fix: not enough wall clock left for another attempt" in harness.record.notes
    assert not (repo / TEST_FILE).exists()


def test_test_writer_prompt_mentions_setup_commands(repo: Path) -> None:
    harness = Harness(repo, [nothing], test_before={"medium": ["make build"]})
    harness.config.limits.attempts_per_phase = 1
    harness.implementer.attempt(harness.record)
    assert "`medium`: make build" in harness.agent.prompts[0]


def test_agent_failures_are_charged_as_failed(repo: Path) -> None:
    failure = AgentResult(False, "", FAKE_USAGE, "timed out")
    harness = Harness(repo, [lambda _p, _c: failure])
    harness.config.limits.attempts_per_phase = 1
    harness.implementer.attempt(harness.record)
    assert [(u.role, u.ok) for u in harness.ledger.usage] == [("test-writer", False)]
