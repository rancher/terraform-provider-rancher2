"""Unit tests for the model reliability history (no network: the agent is scripted)."""

import io
import json
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

import pytest

from review import reliability
from review.backends.base import AgentResult, Usage
from review.reliability import Probe, classify, load, main, render, summarize

NOW = datetime(2026, 12, 14, 17, 0, tzinfo=UTC)


class Agent:
    """Answers each call with the next scripted result and remembers where it ran."""

    def __init__(self, *results: AgentResult) -> None:
        self.results = list(results)
        self.calls: list[tuple[str, str, Path]] = []
        self.stopped: list[bool] = []

    def run(
        self,
        *,
        model: str,
        prompt: str,
        timeout_s: float,
        cwd: Path,
        should_stop: Callable[[], bool] | None = None,
    ) -> AgentResult:
        del timeout_s
        self.calls.append((model, prompt, cwd))
        self.stopped.append(should_stop is not None and should_stop())
        return self.results.pop(0)


def ok() -> AgentResult:
    return AgentResult(True, "OK", Usage(total_tokens=5, seconds=1.234))


def failed(error: str) -> AgentResult:
    return AgentResult(False, "", Usage(seconds=0.5), error)


def probe(model: str = "neon", success: bool = True, kind: str = "ok") -> Probe:
    return Probe(at="2026-12-14T17:00:00+00:00", model=model, ok=success, kind=kind, seconds=1.0)


@pytest.mark.parametrize(
    ("result", "kind"),
    [
        (ok(), "ok"),
        (failed("timed out"), "timeout"),
        (
            failed("status ERROR, exit 3: Access requires an eligible paid billing account"),
            "denied",
        ),
        (failed("PERMISSION_DENIED (code 403)"), "denied"),
        (failed("429 RESOURCE_EXHAUSTED"), "rate-limited"),
        (failed("Quota exceeded"), "rate-limited"),
        (failed("exit 2"), "other"),
    ],
)
def test_classify(result: AgentResult, kind: str) -> None:
    assert classify(result) == kind


def test_probe_runs_outside_the_repository() -> None:
    agent = Agent(failed("x" * 400))
    item = reliability.probe(agent, "neon", lambda: NOW)
    model, prompt, cwd = agent.calls[0]
    assert (model, prompt) == ("neon", reliability.PROMPT)
    assert cwd.name.startswith("model-reliability-")
    assert not cwd.exists()
    assert agent.stopped == [True]  # a probe measures one call, so it never backs off and retries
    assert item == Probe(
        at="2026-12-14T17:00:00+00:00",
        model="neon",
        ok=False,
        kind="other",
        seconds=0.5,
        error="x" * 300,
    )


def test_append_and_load_round_trip(tmp_path: Path) -> None:
    ledger = tmp_path / "nested" / "history.jsonl"
    reliability.append(ledger, [probe(), probe(success=False, kind="denied")])
    reliability.append(ledger, [probe("hydrogen")])
    assert load(ledger) == [probe(), probe(success=False, kind="denied"), probe("hydrogen")]


def test_load_skips_lines_that_are_not_probes(tmp_path: Path) -> None:
    ledger = tmp_path / "history.jsonl"
    good = json.dumps(asdict(probe()))
    ledger.write_text("\n".join(["not json", "[1]", '{"model": "neon"}', good]) + "\n")
    assert load(ledger) == [probe()]
    assert load(tmp_path / "missing.jsonl") == []


def test_summarize_uses_the_recent_window() -> None:
    old_failures = [probe(success=False, kind="denied")] * 5
    recent = [probe()] * reliability.WINDOW
    [summary] = summarize([*old_failures, *recent])
    assert (summary.calls, summary.successes) == (25, 20)
    assert (summary.recent_calls, summary.recent_successes) == (20, 20)
    assert summary.kinds == {"denied": 5, "ok": 20}
    assert summary.reliable


def test_reliability_needs_a_full_window_and_enough_successes() -> None:
    short = summarize([probe()] * (reliability.WINDOW - 1))[0]
    assert not short.reliable
    misses = [probe(success=False, kind="denied")] * 2
    flaky = summarize([*misses, *[probe()] * (reliability.WINDOW - 2)])[0]
    assert not flaky.reliable
    one_miss = summarize([probe(success=False, kind="denied"), *[probe()] * 19])[0]
    assert one_miss.reliable


def test_render() -> None:
    assert render([]) == "No probes recorded yet."
    summaries = summarize(
        [
            *[probe("a")] * reliability.WINDOW,
            probe("b", success=False, kind="denied"),
            *[probe("c", success=False, kind="rate-limited")] * reliability.WINDOW,
        ]
    )
    text = render(summaries).splitlines()
    assert text[0].endswith("reliable: the agent roles can switch to it")
    assert text[0].startswith("a: last 20 calls 20 ok; all 20 calls 20 ok (ok 20)")
    assert text[1].endswith("not enough history (1/20 calls)")
    assert "(denied 1)" in text[1]
    assert text[2].endswith("; not reliable")


def test_main_probes_the_tracked_models_by_default(tmp_path: Path) -> None:
    ledger = tmp_path / "history.jsonl"
    out = io.StringIO()
    agent = Agent(failed("PERMISSION_DENIED (code 403)"))
    assert main(["--ledger", str(ledger)], out, agent, lambda: NOW) == 0
    assert [c[0] for c in agent.calls] == list(reliability.TRACKED_MODELS)
    lines = out.getvalue().splitlines()
    assert lines[0] == f"{reliability.TRACKED_MODELS[0]}: denied (0.5s)"
    assert "not enough history (1/20 calls)" in lines[1]
    assert len(load(ledger)) == 1


def test_main_named_models_and_calls(tmp_path: Path) -> None:
    ledger = tmp_path / "history.jsonl"
    agent = Agent(ok(), ok(), ok(), failed("timed out"))
    args = ["--ledger", str(ledger), "--model", "a", "--model", "b", "--calls", "2"]
    assert main(args, io.StringIO(), agent, lambda: NOW) == 0
    assert [c[0] for c in agent.calls] == ["a", "a", "b", "b"]
    assert [p.kind for p in load(ledger)] == ["ok", "ok", "ok", "timeout"]


def test_main_summary_only_calls_nothing(tmp_path: Path) -> None:
    ledger = tmp_path / "history.jsonl"
    reliability.append(ledger, [probe()])
    out = io.StringIO()
    assert main(["--ledger", str(ledger), "--summary"], out, Agent(), lambda: NOW) == 0
    assert out.getvalue().startswith("neon: last 1 calls 1 ok")


def test_main_rejects_bad_arguments(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    out = io.StringIO()
    assert main(["--calls", "0", "--ledger", str(tmp_path / "h")], out, Agent()) == 2
    assert "--calls must be at least 1" in out.getvalue()
    assert main(["--bogus"], io.StringIO(), Agent()) == 2
    assert main(["--help"], io.StringIO(), Agent()) == 0
    capsys.readouterr()


def test_main_defaults_to_agy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    made: list[Agent] = []

    def fake_agy() -> Agent:
        made.append(Agent(ok()))
        return made[-1]

    monkeypatch.setattr(reliability, "AgyBackend", fake_agy)
    assert main(["--ledger", str(tmp_path / "h")], io.StringIO()) == 0
    assert len(made[0].calls) == 1


def test_default_ledger_is_in_gemini_tmp() -> None:
    assert reliability.LEDGER.parent.name == "tmp"
    assert reliability.LEDGER.parent.parent.name == ".gemini"
