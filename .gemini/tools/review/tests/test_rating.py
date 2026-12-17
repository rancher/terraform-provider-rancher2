"""The risk assessment levels and outcome policy."""

import pytest
from conftest import degree, impact, risk

from review.rating import (
    Outcome,
    Rating,
    clamp_percent,
    classify,
    degree_level,
    fix_priority,
    impact_level,
    is_fixable,
    rate,
    risk_level,
)
from review.schemas import FailureClass, Level, TriggerScope

H, M, L = Level.HIGH, Level.MED, Level.LOW


@pytest.mark.parametrize(
    ("failure_class", "level"),
    [
        (FailureClass.CATASTROPHIC, H),
        (FailureClass.BLOCKED, H),
        (FailureClass.WORKAROUND, M),
        (FailureClass.MINIMAL, L),
    ],
)
def test_degree_level(failure_class: FailureClass, level: Level) -> None:
    assert degree_level(degree(failure_class)) is level


@pytest.mark.parametrize(
    ("consistent", "scope", "new_only", "level"),
    [
        (True, TriggerScope.EVERY_USE_CASE, False, H),
        (True, TriggerScope.EVERY_USE_CASE, True, M),  # existing resources are safe
        (False, TriggerScope.EVERY_USE_CASE, False, M),
        (True, TriggerScope.SOME_USE_CASES, False, M),
        (False, TriggerScope.SOME_USE_CASES, False, M),
        (True, TriggerScope.LIMITED_CONDITIONS, False, L),
        (False, TriggerScope.LIMITED_CONDITIONS, True, L),
    ],
)
def test_risk_level(consistent: bool, scope: TriggerScope, new_only: bool, level: Level) -> None:
    assert risk_level(risk(consistent, scope, new_only)) is level


@pytest.mark.parametrize(
    ("percent", "important", "level"),
    [
        (100, False, H),
        (51, False, H),
        (50, False, M),
        (11, False, M),
        (10, False, L),
        (0, False, L),
        (5, True, H),
        (250, False, H),
        (-3, False, L),
    ],
)
def test_impact_level(percent: int, important: bool, level: Level) -> None:
    assert impact_level(impact(percent, important)) is level


def test_clamp_percent() -> None:
    assert clamp_percent(-1) == 0
    assert clamp_percent(101) == 100
    assert clamp_percent(42) == 42


def test_rate_and_score() -> None:
    rating = rate(
        degree(FailureClass.WORKAROUND), risk(scope=TriggerScope.LIMITED_CONDITIONS), impact(150)
    )
    assert rating.levels() == (M, L, H)
    assert rating.percent_affected == 100
    assert rating.score == 2 * 1 * 3


def _rating(d: Level, r: Level, i: Level, percent: int = 30) -> Rating:
    return Rating(degree=d, risk=r, impact=i, percent_affected=percent)


@pytest.mark.parametrize(
    ("rating", "outcome"),
    [
        (_rating(H, H, H, 80), Outcome.BLOCKER),
        (_rating(H, H, H, 5), Outcome.BLOCKER),  # important users at 5%: all HIGH still blocks
        (_rating(L, L, L, 5), Outcome.BACKLOG),
        (_rating(L, L, L, 40), Outcome.BACKLOG),
        (_rating(H, M, L, 10), Outcome.NOT_WORKED),
        (_rating(H, M, H, 8), Outcome.NOT_WORKED),  # important users, small share, risk not HIGH
        (_rating(H, H, L, 10), Outcome.JUDGMENT),  # risk HIGH overrides the floor
        (_rating(H, M, M, 11), Outcome.JUDGMENT),
        (_rating(M, M, M, 30), Outcome.JUDGMENT),
    ],
)
def test_classify(rating: Rating, outcome: Outcome) -> None:
    assert classify(rating) is outcome


def test_classify_with_a_custom_floor() -> None:
    assert classify(_rating(H, M, M, 20), impact_floor=25) is Outcome.NOT_WORKED
    assert classify(_rating(H, M, M, 20), impact_floor=0) is Outcome.JUDGMENT


def test_fixable_outcomes() -> None:
    assert is_fixable(Outcome.BLOCKER)
    assert is_fixable(Outcome.JUDGMENT)
    assert not is_fixable(Outcome.NOT_WORKED)
    assert not is_fixable(Outcome.BACKLOG)


def test_fix_priority_orders_blockers_then_score_then_degree() -> None:
    blocker = fix_priority(Outcome.BLOCKER, _rating(H, H, H))
    big = fix_priority(Outcome.JUDGMENT, _rating(H, H, M))
    severe = fix_priority(Outcome.JUDGMENT, _rating(H, M, L))
    mild = fix_priority(Outcome.JUDGMENT, _rating(L, M, H))
    assert sorted([mild, severe, big, blocker]) == [blocker, big, severe, mild]
