"""Budget-aware model calls and subprocess helpers."""

from pathlib import Path

import pytest

from review.backends.base import BackendError, Usage
from review.backends.fake import FakeBackend
from review.budget import Budget
from review.calls import InfrastructureError, ModelCaller
from review.ledger import Ledger
from review.proc import GitError, decode_output, git, run_command
from review.schemas import DuplicateCheck


def _caller(backend: FakeBackend, budget: Budget | None = None, max_errors: int = 3):
    ledger = Ledger()
    budget = budget or Budget(60, 3, 10_000)
    return ModelCaller(backend, budget, ledger, 5, max_errors), ledger, budget


def test_call_charges_and_records() -> None:
    caller, ledger, budget = _caller(FakeBackend(default={"DuplicateCheck": {"duplicate_of": ""}}))
    result = caller.call("dedup", "lite", "p", DuplicateCheck)
    assert result == DuplicateCheck(duplicate_of="")
    assert budget.tokens == 120
    assert [(u.role, u.model, u.ok, u.total_tokens) for u in ledger.usage] == [
        ("dedup", "lite", True, 120)
    ]


def test_failed_calls_charge_the_tokens_their_answers_used() -> None:
    error = BackendError("m: invalid structured output", Usage(input_tokens=30, total_tokens=40))
    caller, ledger, budget = _caller(FakeBackend(replies={"DuplicateCheck": [error]}))
    assert caller.call("dedup", "lite", "p", DuplicateCheck) is None
    assert budget.tokens == 40
    assert [(u.ok, u.input_tokens, u.total_tokens) for u in ledger.usage] == [(False, 30, 40)]


def test_call_is_refused_when_the_budget_is_spent() -> None:
    backend = FakeBackend(default={"DuplicateCheck": {"duplicate_of": ""}})
    caller, ledger, budget = _caller(backend, Budget(60, 3, 100))
    budget.charge(100)
    assert caller.call("dedup", "lite", "p", DuplicateCheck) is None
    assert caller.skipped == 1
    assert backend.calls == []
    assert ledger.usage == []


def test_failures_return_none_and_successes_reset_the_count() -> None:
    error = BackendError("quota")
    ok = {"duplicate_of": ""}
    backend = FakeBackend(replies={"DuplicateCheck": [error, error, ok, error, error]})
    caller, ledger, _ = _caller(backend)
    results = [caller.call("dedup", "lite", "p", DuplicateCheck) for _ in range(5)]
    assert [r is None for r in results] == [True, True, False, True, True]
    assert len(caller.failures) == 4
    assert caller.failures[0] == "dedup (lite): quota"
    assert [u.ok for u in ledger.usage] == [False, False, True, False, False]


def test_too_many_consecutive_failures_raise() -> None:
    backend = FakeBackend(replies={"DuplicateCheck": [BackendError("auth")] * 3})
    caller, _, _ = _caller(backend)
    caller.call("dedup", "lite", "p", DuplicateCheck)
    caller.call("dedup", "lite", "p", DuplicateCheck)
    with pytest.raises(InfrastructureError, match="3 model calls failed in a row; last: auth"):
        caller.call("dedup", "lite", "p", DuplicateCheck)


def test_the_thinking_level_reaches_the_backend() -> None:
    backend = FakeBackend(default={"DuplicateCheck": {"duplicate_of": ""}})
    caller, _, _ = _caller(backend)
    caller.call("dedup", "lite", "p", DuplicateCheck, "low")
    caller.call("dedup", "lite", "p", DuplicateCheck)
    assert backend.thinking == ["low", None]


class _SpendingBackend:
    """Spends the whole token budget mid-call, as a long throttled call would."""

    def __init__(self, budget: Budget) -> None:
        self.budget = budget
        self.stopping: list[bool] = []

    def generate(self, **kwargs: object) -> tuple[DuplicateCheck, Usage]:
        should_stop = kwargs["should_stop"]
        assert callable(should_stop)
        self.stopping.append(bool(should_stop()))
        self.budget.charge(10_000)
        self.stopping.append(bool(should_stop()))
        raise BackendError("429 RESOURCE_EXHAUSTED")


def test_backoff_stops_once_the_budget_is_spent() -> None:
    budget = Budget(60, 3, 10_000)
    backend = _SpendingBackend(budget)
    caller = ModelCaller(backend, budget, Ledger(), 5, 3)  # pyright: ignore[reportArgumentType]
    assert caller.call("dedup", "lite", "p", DuplicateCheck) is None
    assert backend.stopping == [False, True]


def test_a_failing_model_is_disabled_without_stopping_the_others() -> None:
    def answer(prompt: str) -> dict[str, str]:
        if prompt == "bad":
            raise BackendError("429 RESOURCE_EXHAUSTED")
        return {"duplicate_of": ""}

    backend = FakeBackend(default={"DuplicateCheck": answer})
    ledger = Ledger()
    caller = ModelCaller(backend, Budget(60, 3, 10_000), ledger, 5, 10, model_failure_limit=2)
    assert caller.call("review", "hydrogen", "bad", DuplicateCheck) is None
    assert caller.call("review", "flash", "good", DuplicateCheck) is not None
    assert caller.call("review", "hydrogen", "bad", DuplicateCheck) is None
    assert caller.is_disabled("hydrogen")
    assert not caller.is_disabled("flash")
    # later calls to the disabled model make no request and are not budget skips
    assert caller.call("review", "hydrogen", "bad", DuplicateCheck) is None
    assert [model for _, model, _ in backend.calls] == ["hydrogen", "flash", "hydrogen"]
    assert caller.skipped == 0
    assert caller.failures[-1] == "hydrogen disabled for this run after 2 failed calls in a row"
    assert len(caller.failures) == 3


def test_a_success_resets_the_model_failure_count() -> None:
    error = BackendError("504")
    ok = {"duplicate_of": ""}
    backend = FakeBackend(replies={"DuplicateCheck": [error, ok, error, ok]})
    caller = ModelCaller(backend, Budget(60, 3, 10_000), Ledger(), 5, 10, model_failure_limit=2)
    for _ in range(4):
        caller.call("verify", "pro", "p", DuplicateCheck)
    assert not caller.is_disabled("pro")


def test_a_call_in_flight_when_its_model_is_disabled_is_not_counted() -> None:
    backend = FakeBackend()
    caller, _, _ = _caller(backend)

    def late(prompt: str) -> dict[str, str]:
        del prompt
        caller.disabled.add("lite")  # another worker opened the breaker meanwhile
        raise BackendError("late")

    backend.replies["DuplicateCheck"] = [late]
    assert caller.call("dedup", "lite", "p", DuplicateCheck) is None
    assert caller.failures == []


def test_charge_agent() -> None:
    caller, ledger, budget = _caller(FakeBackend())
    caller.charge_agent("fixer", "opus", Usage(total_tokens=50, seconds=1.23456), ok=False)
    assert budget.tokens == 50
    assert ledger.usage[0].seconds == 1.235
    assert not ledger.usage[0].ok


def test_run_command(tmp_path: Path) -> None:
    ok = run_command(["sh", "-c", "echo out; echo err >&2"], tmp_path, 10)
    assert ok.ok
    assert ok.output == "out\nerr\n"
    assert ok.command == "sh -c 'echo out; echo err >&2'"
    failed = run_command(["sh", "-c", "echo $X; exit 3"], tmp_path, 10, {"X": "env"})
    assert not failed.ok
    assert failed.returncode == 3
    assert failed.tail(4) == "env\n"
    missing = run_command(["definitely-not-a-command-xyz"], tmp_path, 10)
    assert missing.returncode == 127
    slow = run_command(["sh", "-c", "echo started; sleep 5"], tmp_path, 0.5)
    assert slow.timed_out
    assert not slow.ok
    # The partial output of a timed-out command is kept, decoded from the bytes that
    # TimeoutExpired holds.
    assert slow.output == "started\n"


@pytest.mark.parametrize(
    ("output", "want"),
    [(None, ""), (b"caf\xc3\xa9 \xff", "café \ufffd"), ("text", "text")],
)
def test_decode_output(output: str | bytes | None, want: str) -> None:
    assert decode_output(output) == want


def test_git(git_repo: Path) -> None:
    assert git(git_repo, "rev-parse", "--abbrev-ref", "HEAD").strip() == "main"
    with pytest.raises(GitError, match="no-such-ref"):
        git(git_repo, "rev-parse", "--verify", "no-such-ref")
