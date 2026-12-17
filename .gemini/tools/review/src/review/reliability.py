"""Agent model reliability: how often each agy model answers at all.

Newer models can be heavily rate limited or gated on this account, and agy reports that as an
immediate error that costs no tokens. The orchestrator's agent roles stay on Claude until a cheaper
model answers reliably. This module sends a one-line prompt to each tracked model, appends every
outcome to a local JSON Lines history, and summarizes the history so the switch can be made on
evidence instead of a one-off try.

Command line: `model-reliability [--model M]... [--calls N] [--ledger PATH] [--summary]`.
Exit codes: 0 the probes ran (whatever they returned), 2 bad arguments.
"""

import argparse
import json
import sys
import tempfile
from collections import Counter
from collections.abc import Callable, Iterable, Sequence
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, TextIO

from review.backends.agy import AgyBackend
from review.backends.base import AgentBackend, AgentResult

TRACKED_MODELS = ("gemini-4-neon-high",)
"""Models probed when none are named: the cheaper models the agent roles would move to."""
PROMPT = "Reply with exactly: OK"
WINDOW = 20
"""Recent calls per model that decide whether it is reliable."""
RELIABLE_SUCCESSES = 19
"""Successes within the window that make a model reliable (95%)."""
TIMEOUT_S = 120
LEDGER = Path(__file__).resolve().parents[4] / "tmp" / "model-reliability.jsonl"
"""`.gemini/tmp/model-reliability.jsonl`: local and gitignored, like the orchestrator's runs."""

type Clock = Callable[[], datetime]


@dataclass(frozen=True)
class Probe:
    """One call to one model."""

    at: str
    model: str
    ok: bool
    kind: str
    """"ok", "denied" (403), "rate-limited" (429), "timeout" or "other"."""
    seconds: float
    error: str = ""


@dataclass(frozen=True)
class Summary:
    """The history of one model."""

    model: str
    calls: int
    successes: int
    recent_calls: int
    recent_successes: int
    kinds: dict[str, int]
    last_at: str

    @property
    def reliable(self) -> bool:
        """A full window of recent calls with enough successes."""
        return self.recent_calls >= WINDOW and self.recent_successes >= RELIABLE_SUCCESSES


def classify(result: AgentResult) -> str:
    """The kind of outcome, from agy's error text."""
    if result.ok:
        return "ok"
    error = result.error.lower()
    if "timed out" in error:
        return "timeout"
    if any(m in error for m in ("403", "permission_denied", "billing account", "access requires")):
        return "denied"
    if any(m in error for m in ("429", "resource_exhausted", "rate limit", "quota")):
        return "rate-limited"
    return "other"


def probe(agent: AgentBackend, model: str, clock: Clock) -> Probe:
    """Calls `model` once from an empty directory, so no repository files or hooks are involved.

    The probe never retries, not even with backoff on throttling: it measures how often a single
    call succeeds, and a throttled call is recorded as rate-limited.
    """
    at = clock().isoformat(timespec="seconds")
    with tempfile.TemporaryDirectory(prefix="model-reliability-") as cwd:
        result = agent.run(
            model=model,
            prompt=PROMPT,
            timeout_s=TIMEOUT_S,
            cwd=Path(cwd),
            should_stop=lambda: True,
        )
    return Probe(
        at=at,
        model=model,
        ok=result.ok,
        kind=classify(result),
        seconds=round(result.usage.seconds, 2),
        error=result.error[:300],
    )


def append(ledger: Path, probes: Iterable[Probe]) -> None:
    """Adds probes to the history, creating it when needed."""
    ledger.parent.mkdir(parents=True, exist_ok=True)
    with ledger.open("a", encoding="utf-8") as out:
        for item in probes:
            out.write(json.dumps(asdict(item), sort_keys=True) + "\n")


def _probe_from(data: Any) -> Probe | None:
    if not isinstance(data, dict):
        return None
    try:
        return Probe(**data)  # pyright: ignore[reportUnknownArgumentType]
    except TypeError:
        return None


def load(ledger: Path) -> list[Probe]:
    """The history in call order. Lines that are not probes are skipped."""
    if not ledger.is_file():
        return []
    probes: list[Probe] = []
    for line in ledger.read_text(encoding="utf-8").splitlines():
        try:
            item = _probe_from(json.loads(line))
        except json.JSONDecodeError:
            continue
        if item is not None:
            probes.append(item)
    return probes


def summarize(probes: Sequence[Probe]) -> list[Summary]:
    """One summary per model, in the order each model was first probed."""
    by_model: dict[str, list[Probe]] = {}
    for item in probes:
        by_model.setdefault(item.model, []).append(item)
    summaries: list[Summary] = []
    for model, items in by_model.items():
        recent = items[-WINDOW:]
        summaries.append(
            Summary(
                model=model,
                calls=len(items),
                successes=sum(i.ok for i in items),
                recent_calls=len(recent),
                recent_successes=sum(i.ok for i in recent),
                kinds=dict(Counter(i.kind for i in items)),
                last_at=items[-1].at,
            )
        )
    return summaries


def render(summaries: Sequence[Summary]) -> str:
    """A short plain-text report."""
    if not summaries:
        return "No probes recorded yet."
    lines: list[str] = []
    for s in summaries:
        kinds = ", ".join(f"{k} {n}" for k, n in sorted(s.kinds.items()))
        if s.reliable:
            verdict = "reliable: the agent roles can switch to it"
        elif s.recent_calls < WINDOW:
            verdict = f"not enough history ({s.recent_calls}/{WINDOW} calls)"
        else:
            verdict = "not reliable"
        lines.append(
            f"{s.model}: last {s.recent_calls} calls {s.recent_successes} ok; "
            f"all {s.calls} calls {s.successes} ok ({kinds}); last {s.last_at}; {verdict}"
        )
    return "\n".join(lines)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="model-reliability",
        description="Record whether agy models answer, and summarize the history.",
    )
    parser.add_argument(
        "--model",
        action="append",
        default=[],
        help=f"model to probe (repeatable; default {', '.join(TRACKED_MODELS)})",
    )
    parser.add_argument("--calls", type=int, default=1, help="calls per model (default 1)")
    parser.add_argument("--ledger", type=Path, default=LEDGER, help="history file")
    parser.add_argument("--summary", action="store_true", help="only print the summary")
    return parser


def main(
    argv: Sequence[str] | None = None,
    out: TextIO = sys.stdout,
    agent: AgentBackend | None = None,
    clock: Clock = lambda: datetime.now(UTC),
) -> int:
    """Probes the models, records the outcomes and prints the summary."""
    try:
        args = _parser().parse_args(argv)
    except SystemExit as exc:
        return 0 if exc.code == 0 else 2
    if args.calls < 1:
        print("--calls must be at least 1", file=out)
        return 2
    if not args.summary:
        backend = agent or AgyBackend()
        for model in args.model or TRACKED_MODELS:
            for _ in range(args.calls):
                item = probe(backend, model, clock)
                append(args.ledger, [item])
                print(f"{item.model}: {item.kind} ({item.seconds}s)", file=out)
    print(render(summarize(load(args.ledger))), file=out)
    return 0
