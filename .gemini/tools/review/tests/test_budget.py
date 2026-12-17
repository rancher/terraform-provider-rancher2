"""Budget limits."""

import threading

from review.budget import Budget, StopReason


class Clock:
    """A manual clock."""

    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_before_start_nothing_is_elapsed_and_wall_clock_does_not_stop() -> None:
    clock = Clock()
    budget = Budget(60, 3, 100, clock=clock)
    clock.now += 500
    assert budget.elapsed() == 0
    assert budget.remaining() == 60
    assert budget.stop_reason() is None


def test_wall_clock_runs_out() -> None:
    clock = Clock()
    budget = Budget(60, 3, 100, clock=clock)
    budget.start()
    clock.now += 30
    budget.start()  # a second start does not reset the clock
    assert budget.elapsed() == 30
    assert budget.remaining() == 30
    assert budget.can_afford(30)
    assert not budget.can_afford(31)
    clock.now += 30
    assert budget.remaining() == 0
    assert budget.stop_reason() is StopReason.WALL_CLOCK
    assert not budget.can_afford(0)
    clock.now += 30
    assert budget.remaining() == 0


def test_tokens_cap_and_negative_charges() -> None:
    budget = Budget(60, 3, 100)
    budget.charge(-5)
    assert budget.tokens == 0
    budget.charge(99)
    assert budget.stop_reason() is None
    budget.charge(1)
    assert budget.stop_reason() is StopReason.TOKENS
    assert budget.begin_round() is StopReason.TOKENS


def test_rounds_backstop() -> None:
    budget = Budget(60, 2, 100)
    budget.start()
    assert budget.begin_round() is None
    assert budget.begin_round() is None
    assert budget.rounds == 2
    assert budget.begin_round() is StopReason.ROUNDS
    assert budget.rounds == 2
    assert budget.stop_reason() is None  # rounds never stop calls already in a round


def test_charge_is_thread_safe() -> None:
    budget = Budget(60, 2, 10**9)

    def spend() -> None:
        for _ in range(1000):
            budget.charge(1)

    threads = [threading.Thread(target=spend) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert budget.tokens == 8000
