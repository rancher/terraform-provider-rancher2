"""Live checks against real backends. Skipped unless ORCH_LIVE=1 (they cost tokens).

Run with: ORCH_LIVE=1 uv run pytest -m live --no-cov tests/test_live.py
Optional: ORCH_LIVE_MODEL (default gemini-3.8-flash), ORCH_LIVE_AGENT=1 to also try agy.
"""

import os
import shutil
from pathlib import Path

import pytest

from review import prompts, schemas
from review.config import DEFAULT_PROJECT

pytestmark = [
    pytest.mark.live,
    pytest.mark.skipif(os.environ.get("ORCH_LIVE") != "1", reason="set ORCH_LIVE=1 to run"),
]

MODEL = os.environ.get("ORCH_LIVE_MODEL", "gemini-3.8-flash")
CODE = """package a

import "os"

// Delete removes path.
func Delete(path string) error {
\tos.Remove(path)
\treturn nil
}
"""


@pytest.fixture(scope="module")
def backend():
    from review.backends.vertex import VertexBackend, make_client  # noqa: PLC0415

    return VertexBackend(make_client(DEFAULT_PROJECT, "global"))


def test_review_finds_the_ignored_error(backend) -> None:
    prompt = prompts.render(
        "review",
        rubric="Report correctness defects only.",
        path="a/delete.go",
        start="1",
        end=str(len(CODE.splitlines())),
        diff_section="",
        context=CODE,
    )
    result, usage = backend.generate(
        model=MODEL, prompt=prompt, schema=schemas.ReviewResult, timeout_s=120
    )
    assert usage.total_tokens > 0
    assert any("Remove" in f.problem or "error" in f.problem.lower() for f in result.findings)


@pytest.mark.parametrize(
    "schema",
    [
        schemas.Verdict,
        schemas.DuplicateCheck,
        schemas.DegreeAnswer,
        schemas.RiskAnswer,
        schemas.ImpactAnswer,
        schemas.RedCheck,
    ],
)
def test_every_schema_is_accepted(backend, schema) -> None:
    prompt = f"Answer about this finding: Delete ignores the error from os.Remove.\n\n{CODE}"
    result, _ = backend.generate(model=MODEL, prompt=prompt, schema=schema, timeout_s=120)
    assert isinstance(result, schema)


@pytest.mark.skipif(
    os.environ.get("ORCH_LIVE_AGENT") != "1" or shutil.which("agy") is None,
    reason="set ORCH_LIVE_AGENT=1 with agy on PATH",
)
def test_agent_can_edit_a_file(tmp_path: Path) -> None:
    from review.backends.agy import AgyBackend  # noqa: PLC0415

    target = tmp_path / "note.txt"
    target.write_text("before\n")
    agent = AgyBackend("agy", ["--mode", "accept-edits"])
    result = agent.run(
        model=os.environ.get("ORCH_LIVE_AGENT_MODEL", "gemini-3.8-flash"),
        prompt="Replace the word 'before' with 'after' in note.txt. Change nothing else.",
        timeout_s=180,
        cwd=tmp_path,
    )
    assert result.ok, result.error
    assert target.read_text().strip() == "after"
