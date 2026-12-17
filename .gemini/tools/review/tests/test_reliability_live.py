"""Records whether the tracked agent models answer. Runs only in the local dev shell.

Each `make test-python` in the dev shell adds one call per tracked model to the history in
`.gemini/tmp/model-reliability.jsonl`; `uv run model-reliability --summary` reads it. A model that
is unavailable is the thing being measured, so this test fails only when nothing was recorded.
It is skipped in CI (`CI` set), outside the dev shell (`IN_NIX_SHELL` unset), without `agy` on
PATH, and when `ORCH_RELIABILITY=0`.
"""

import os
import shutil

import pytest

from review import reliability


def _in_local_dev_shell() -> bool:
    return (
        bool(os.environ.get("IN_NIX_SHELL"))
        and not os.environ.get("CI")
        and os.environ.get("ORCH_RELIABILITY") != "0"
        and shutil.which("agy") is not None
    )


pytestmark = [
    pytest.mark.reliability,
    pytest.mark.skipif(
        not _in_local_dev_shell(),
        reason="runs only in the local dev shell (IN_NIX_SHELL set, CI unset, agy on PATH)",
    ),
]


def test_record_tracked_model_reliability(capsys: pytest.CaptureFixture[str]) -> None:
    before = len(reliability.load(reliability.LEDGER))
    assert reliability.main([]) == 0
    assert len(reliability.load(reliability.LEDGER)) == before + len(reliability.TRACKED_MODELS)
    with capsys.disabled():
        print("\n" + capsys.readouterr().out.strip())
