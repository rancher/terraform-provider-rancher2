"""Shared fixtures: temporary git repositories and finding builders."""

import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from review.schemas import (
    Category,
    DegreeAnswer,
    FailureClass,
    ImpactAnswer,
    ReviewFinding,
    RiskAnswer,
    TriggerScope,
)


def run_git(repo: Path, *args: str) -> str:
    """Runs git in `repo` and returns stdout."""
    return subprocess.run(
        ["git", *args], cwd=repo, check=True, capture_output=True, text=True
    ).stdout


def commit_all(repo: Path, message: str = "commit") -> None:
    """Stages and commits everything."""
    run_git(repo, "add", "-A")
    run_git(repo, "commit", "-q", "--no-verify", "-m", message)


@pytest.fixture
def git_repo(tmp_path: Path) -> Path:
    """An initialized repository with one commit on main."""
    repo = tmp_path / "repo"
    repo.mkdir()
    run_git(repo, "init", "-q", "-b", "main")
    run_git(repo, "config", "user.email", "test@example.com")
    run_git(repo, "config", "user.name", "Test")
    run_git(repo, "config", "commit.gpgsign", "false")
    (repo / "README.md").write_text("readme\n")
    commit_all(repo, "initial")
    return repo


def finding(**overrides: Any) -> ReviewFinding:
    """A review finding with sensible defaults."""
    values: dict[str, Any] = {
        "file": "internal/a.go",
        "line": 10,
        "symbol": "Do",
        "category": Category.CORRECTNESS,
        "title": "Do ignores errors",
        "problem": "The error from Remove is dropped.",
        "trigger": "Remove fails because the file is read only.",
        "fix": "Return the error.",
    }
    values.update(overrides)
    return ReviewFinding.model_validate(values)


def degree(failure_class: FailureClass = FailureClass.CATASTROPHIC) -> DegreeAnswer:
    """A degree answer."""
    return DegreeAnswer(failure_class=failure_class, rationale="r")


def risk(
    consistent: bool = True,
    scope: TriggerScope = TriggerScope.EVERY_USE_CASE,
    new_resources_only: bool = False,
) -> RiskAnswer:
    """A risk answer."""
    return RiskAnswer(
        consistent=consistent,
        scope=scope,
        new_resources_only=new_resources_only,
        conditions=[],
        rationale="r",
    )


def impact(percent: int = 80, important: bool = False) -> ImpactAnswer:
    """An impact answer."""
    return ImpactAnswer(
        percent_affected=percent, important_users=important, affected_user_stories=[], rationale="r"
    )


type Writer = Callable[[str, str], Path]


@pytest.fixture
def write(git_repo: Path) -> Writer:
    """Writes a file relative to the repository and returns its path."""

    def _write(relative: str, text: str) -> Path:
        path = git_repo / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        return path

    return _write
