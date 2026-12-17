"""Budget-aware model calls: every call is checked against the budget, charged, and recorded."""

import threading
import time
from dataclasses import replace

from pydantic import BaseModel

from review.backends.base import BackendError, StructuredBackend, Usage
from review.budget import Budget
from review.ledger import Ledger, UsageRecord


class InfrastructureError(Exception):
    """Calls keep failing (credentials, quota, network): the run cannot do useful work."""


class ModelCaller:
    """Runs structured calls for the pipeline's roles.

    A call returns None when the budget refuses it or the backend fails; the pipeline treats both as
    "no answer" and moves on. Too many failures in a row raise InfrastructureError.

    A model that fails `model_failure_limit` times in a row is disabled for the rest of the run
    (a circuit breaker): later calls to it return None at once, without a request, so one model
    without quota cannot hold workers or fill the report with the same error.
    """

    def __init__(
        self,
        backend: StructuredBackend,
        budget: Budget,
        ledger: Ledger,
        timeout_s: float,
        max_consecutive_errors: int,
        model_failure_limit: int = 3,
    ) -> None:
        self._backend = backend
        self._budget = budget
        self._ledger = ledger
        self._timeout_s = timeout_s
        self._max_errors = max_consecutive_errors
        self._model_limit = model_failure_limit
        self._errors = 0
        self._model_errors: dict[str, int] = {}
        self._lock = threading.Lock()
        self.skipped = 0
        self.failures: list[str] = []
        self.disabled: set[str] = set()

    def is_disabled(self, model: str) -> bool:
        """Whether the circuit breaker has stopped calls to `model`."""
        with self._lock:
            return model in self.disabled

    def _stopping(self) -> bool:
        """Whether the budget is spent, which ends a backend's throttling retries."""
        return self._budget.stop_reason() is not None

    def call[T: BaseModel](
        self, role: str, model: str, prompt: str, schema: type[T], thinking: str | None = None
    ) -> T | None:
        """Runs one call, or returns None if it is refused or fails."""
        if self.is_disabled(model):
            return None
        if self._budget.stop_reason() is not None:
            with self._lock:
                self.skipped += 1
            return None
        started = time.monotonic()
        try:
            result, usage = self._backend.generate(
                model=model,
                prompt=prompt,
                schema=schema,
                timeout_s=self._timeout_s,
                thinking=thinking,
                should_stop=self._stopping,
            )
        except BackendError as err:
            # Charge what the failed attempts used: a bad answer still costs its tokens.
            spent = replace(err.usage, seconds=time.monotonic() - started)
            self._record(role, model, spent, ok=False)
            self._failed(role, model, err)
            return None
        with self._lock:
            self._errors = 0
            self._model_errors[model] = 0
        self._record(role, model, usage, ok=True)
        return result

    def _failed(self, role: str, model: str, err: BackendError) -> None:
        with self._lock:
            if model in self.disabled:
                return  # a call already in flight when the breaker opened
            self._errors += 1
            self._model_errors[model] = self._model_errors.get(model, 0) + 1
            self.failures.append(f"{role} ({model}): {err}")
            if self._model_errors[model] >= self._model_limit:
                self.disabled.add(model)
                self.failures.append(
                    f"{model} disabled for this run after {self._model_errors[model]} "
                    "failed calls in a row"
                )
            if self._errors >= self._max_errors:
                raise InfrastructureError(
                    f"{self._errors} model calls failed in a row; last: {err}"
                ) from err

    def charge_agent(self, role: str, model: str, usage: Usage, ok: bool) -> None:
        """Records an agent session's usage (agent sessions are run by the implementer)."""
        self._record(role, model, usage, ok=ok)

    def _record(self, role: str, model: str, usage: Usage, ok: bool) -> None:
        self._budget.charge(usage.total_tokens)
        with self._lock:
            self._ledger.record_usage(
                UsageRecord(
                    role=role,
                    model=model,
                    input_tokens=usage.input_tokens,
                    output_tokens=usage.output_tokens,
                    thinking_tokens=usage.thinking_tokens,
                    total_tokens=usage.total_tokens,
                    seconds=round(usage.seconds, 3),
                    ok=ok,
                )
            )
