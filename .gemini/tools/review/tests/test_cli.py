"""The command line, end to end on a temporary repository with scripted backends."""

import io
from datetime import UTC, datetime
from pathlib import Path

import pytest
from conftest import commit_all, finding, run_git

from review import cli
from review.backends.agy import AgyBackend
from review.backends.base import AgentBackend, BackendError, StructuredBackend
from review.backends.fake import FakeAgent, FakeBackend, Reply
from review.config import Config, load_config

STAMP = "20260102T030405Z"
GO = "package a\n\nfunc Do() error {\n\treturn nil\n}\n"
BLOCKER: dict[str, Reply] = {
    "ReviewResult": {"findings": [finding(line=3).model_dump()]},
    "Verdict": {"status": "confirmed", "trigger": "t", "reason": "r"},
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
        "important_users": True,
        "affected_user_stories": [],
        "rationale": "r",
    },
}


@pytest.fixture
def repo(git_repo: Path) -> Path:
    """A repository on a feature branch that adds one Go file."""
    run_git(git_repo, "checkout", "-q", "-b", "feature")
    (git_repo / "internal").mkdir()
    (git_repo / "internal" / "a.go").write_text(GO)
    commit_all(git_repo, "add a")
    return git_repo


class Recorder:
    """Builds scripted backends and remembers the configs it was given."""

    def __init__(self, default: dict[str, Reply] | None = None) -> None:
        self.backend = FakeBackend(default=default or {"ReviewResult": {"findings": []}})
        self.agent = FakeAgent()
        self.configs: list[Config] = []
        self.agent_configs: list[Config] = []

    def backend_factory(self, config: Config) -> StructuredBackend:
        self.configs.append(config)
        return self.backend

    def agent_factory(self, config: Config) -> AgentBackend:
        self.agent_configs.append(config)
        return self.agent


def run(
    repo: Path | None, *args: str, recorder: Recorder | None = None
) -> tuple[int, str, Recorder]:
    recorder = recorder or Recorder()
    stderr = io.StringIO()
    argv = [*args, *(["--repo", str(repo)] if repo is not None else [])]
    code = cli.main(
        argv,
        backend_factory=recorder.backend_factory,
        agent_factory=recorder.agent_factory,
        stderr=stderr,
        clock=lambda: 0.0,
        now=lambda: datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC),
    )
    return code, stderr.getvalue(), recorder


def report(repo: Path) -> str:
    return (repo / ".gemini/tmp/review" / STAMP / "report.md").read_text()


def test_dry_run(repo: Path) -> None:
    code, err, recorder = run(repo, "--dry-run", "--no-gate", "--branch", "main")
    assert code == 0
    assert recorder.configs == []  # the dry run never builds a real backend
    assert "[00:00] scope: changes since main (1 files, 0 skipped)" in err
    assert "exit 0 (no unresolved blockers); 0 findings, " in err
    assert "| Mode | report only |" in report(repo)


def test_dry_run_with_fix_uses_a_fake_agent(repo: Path) -> None:
    code, _, recorder = run(repo, "--dry-run", "--fix", "--no-gate", "--branch", "main")
    assert code == 0
    assert recorder.agent_configs == []
    assert "| Mode | review and fix |" in report(repo)


def test_blocker_exit_code_and_report(repo: Path) -> None:
    code, err, recorder = run(repo, "--no-gate", "--branch", "main", recorder=Recorder(BLOCKER))
    assert code == 1
    assert "1 findings" in err
    assert "## Unresolved blockers (1)" in report(repo)
    assert {name for name, _, _ in recorder.backend.calls} == set(BLOCKER)


def test_overrides_reach_the_config(repo: Path) -> None:
    code, _, recorder = run(
        repo,
        "--no-gate",
        "--branch=main",
        "--minutes",
        "5",
        "--rounds",
        "2",
        "--max-tokens",
        "1000",
        "--workers",
        "1",
        "--project",
        "p",
        "--location",
        "us-central1",
        "--model",
        "review=r1",
        "--model",
        "deep-review=d1, d2,",
    )
    assert code == 0
    config = recorder.configs[0]
    assert (config.project, config.location) == ("p", "us-central1")
    assert (config.limits.wall_minutes, config.limits.max_rounds) == (5, 2)
    assert (config.limits.max_tokens, config.limits.workers) == (1000, 1)
    assert config.gate == []
    assert config.models.review == "r1"
    assert config.models.deep_review == ["d1", "d2"]
    assert sorted(model for _, model, _ in recorder.backend.calls) == ["d1", "d2", "r1"]


@pytest.mark.parametrize(
    "args",
    [
        ["--model", "review"],
        ["--model", "review="],
        ["--model", "nobody=x"],
        ["--minutes", "0"],
        ["--rounds", "-1"],
        ["--branch", "no-such-ref"],
        ["--dir", "missing/"],
    ],
)
def test_usage_and_git_errors(repo: Path, args: list[str]) -> None:
    code, err, recorder = run(repo, "--dry-run", "--no-gate", *args)
    if args[0] == "--dir":
        # an empty directory scope is not an error; it reviews nothing
        assert code == 0
        return
    assert code == 4
    assert err.startswith("review: ")
    assert recorder.backend.calls == []


def test_bad_config_is_an_infrastructure_error(repo: Path) -> None:
    (repo / "audit").mkdir()
    (repo / "audit" / "review.toml").write_text("limits = 3\n")
    code, err, _ = run(repo, "--dry-run")
    assert code == 4
    assert "limits" in err


@pytest.mark.parametrize(
    ("args", "label"),
    [
        (["--staged"], "staged"),
        (["--uncommitted"], "uncommitted"),
        (["--dir", "internal"], "internal"),
        (["--branch", "main"], "changes since main"),
    ],
)
def test_scope_flags(repo: Path, args: list[str], label: str) -> None:
    (repo / "internal" / "a.go").write_text(GO + "// staged\n")
    run_git(repo, "add", "-A")
    code, err, _ = run(repo, "--dry-run", "--no-gate", *args)
    assert code == 0
    assert label in err


def test_gate_override(repo: Path) -> None:
    code, err, recorder = run(repo, "--gate", "true", "--gate", "false", "--branch", "main")
    assert code == 2
    assert recorder.backend.calls == []
    assert "exit 2 (gate failed)" in err
    assert "## Gate failed: `false`" in report(repo)


def test_default_gate_from_the_repository(repo: Path) -> None:
    (repo / "audit").mkdir()
    (repo / "audit" / "review.toml").write_text('gate = ["true"]\nbase = "main"\n')
    code, _, _ = run(repo, "--dry-run")
    assert code == 0


def test_fix_builds_an_implementer(repo: Path) -> None:
    code, err, recorder = run(repo, "--fix", "--no-gate", "--branch", "main")
    assert code == 0
    assert len(recorder.agent_configs) == 1
    assert "| Mode | review and fix |" in report(repo)
    assert "exit 0" in err


def test_rubric_from_review_json(repo: Path) -> None:
    (repo / "audit").mkdir()
    (repo / "audit" / "review.json").write_text('{"rubric": "RUBRIC.md", "base": "main"}')
    (repo / "audit" / "RUBRIC.md").write_text("THE HOUSE RUBRIC\n")
    _, _, recorder = run(repo, "--no-gate")
    assert all("THE HOUSE RUBRIC" in prompt for _, _, prompt in recorder.backend.calls)


def test_missing_rubric_file_is_ignored(repo: Path) -> None:
    (repo / "audit").mkdir()
    (repo / "audit" / "review.json").write_text('{"rubric": "GONE.md", "base": "main"}')
    code, _, recorder = run(repo, "--no-gate")
    assert code == 0
    assert recorder.backend.calls


def test_repo_root_from_the_working_directory(repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(repo / "internal")
    code, _, _ = run(None, "--dry-run", "--no-gate", "--branch", "main")
    assert code == 0
    assert report(repo)


def test_model_errors_are_reported(repo: Path) -> None:
    failing: dict[str, Reply] = {"ReviewResult": BackendError("quota exceeded")}
    code, err, _ = run(repo, "--no-gate", "--branch", "main", recorder=Recorder(failing))
    # The calls failed in every round: not enough to abort, but nothing was reviewed.
    assert code == 3
    assert "exit 3 (triage unfinished" in err
    text = report(repo)
    assert "| Units left unreviewed | 1 |" in text
    # A unit whose review calls failed is retried in the next round: two models fail three rounds
    # in a row (six failures), and each is then disabled (two more entries).
    assert "## Failed model calls (8)" in text
    assert "- gemini-3.8-flash disabled for this run after 3 failed calls in a row" in text
    assert "- review (gemini-3.8-flash): quota exceeded" in text


def test_repeated_model_errors_abort(repo: Path) -> None:
    failing: dict[str, Reply] = {"ReviewResult": BackendError("quota exceeded")}
    code, err, _ = run(
        repo,
        "--no-gate",
        "--branch",
        "main",
        "--workers",
        "1",
        "--model",
        "deep_review=a,b,c,d,e,f,g",
        recorder=Recorder(failing),
    )
    assert code == 4
    assert "error: 8 model calls failed in a row; last: quota exceeded" in err


def test_default_agent_is_agy(repo: Path) -> None:
    agent = cli._agy_agent(load_config(repo))  # pyright: ignore[reportPrivateUsage]
    assert isinstance(agent, AgyBackend)


def test_help(capsys: pytest.CaptureFixture[str]) -> None:
    with pytest.raises(SystemExit) as exit_info:
        cli.main(["--help"])
    assert exit_info.value.code == 0
    assert "--fix" in capsys.readouterr().out
