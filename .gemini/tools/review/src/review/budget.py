"""Run budgets: wall clock (the primary limit), rounds (a backstop) and a token safety cap."""

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import StrEnum


class StopReason(StrEnum):
    """Why a budget refuses new work."""

    WALL_CLOCK = "wall-clock"
    ROUNDS = "rounds"
    TOKENS = "tokens"


@dataclass
class Budget:
    """Tracks the limits of one run. All methods are safe to call from worker threads."""

    wall_seconds: float
    max_rounds: int
    max_tokens: int
    clock: Callable[[], float] = time.monotonic
    rounds: int = 0
    tokens: int = 0
    _started: float | None = None
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def start(self) -> None:
        """Starts the wall clock. Calling it again has no effect."""
        with self._lock:
            if self._started is None:
                self._started = self.clock()

    def elapsed(self) -> float:
        """Seconds since start (0 before start)."""
        if self._started is None:
            return 0.0
        return self.clock() - self._started

    def remaining(self) -> float:
        """Seconds of wall clock left, never negative."""
        return max(0.0, self.wall_seconds - self.elapsed())

    def charge(self, tokens: int) -> None:
        """Records tokens spent by a model call."""
        with self._lock:
            self.tokens += max(0, tokens)

    def stop_reason(self) -> StopReason | None:
        """The limit that is exhausted, or None while work may continue.

        Rounds are not checked here: a round in progress may finish its calls.
        """
        if self._started is not None and self.remaining() <= 0:
            return StopReason.WALL_CLOCK
        if self.tokens >= self.max_tokens:
            return StopReason.TOKENS
        return None

    def begin_round(self) -> StopReason | None:
        """Starts the next round, or returns the limit that prevents it."""
        reason = self.stop_reason()
        if reason is not None:
            return reason
        with self._lock:
            if self.rounds >= self.max_rounds:
                return StopReason.ROUNDS
            self.rounds += 1
        return None

    def can_afford(self, seconds: float) -> bool:
        """Whether work expected to take up to `seconds` fits in the remaining wall clock."""
        return self.stop_reason() is None and self.remaining() >= seconds
