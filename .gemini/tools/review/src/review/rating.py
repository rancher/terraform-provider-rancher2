"""The risk assessment system: levels derived from the rating answers, and the outcome policy.

Concepts (from the team's risk assessment guide):

- degree of failure: how bad the error is;
- risk of failure: how often it occurs;
- impact: how many users are affected at the product level, and how important they are.

Outcome policy for a local review (release = merge):

1. all three HIGH: blocker. Fixed first; an unresolved blocker fails the run.
2. all three LOW: backlog. Reported, never fixed automatically.
3. impact at or below the floor (10% of users) and risk not HIGH: not worked. Reported only.
4. anything else: judgment call. Fixed in score order while budget remains; the rest needs human
   review.
"""

from dataclasses import dataclass
from enum import StrEnum

from review.schemas import (
    DegreeAnswer,
    FailureClass,
    ImpactAnswer,
    Level,
    RiskAnswer,
    TriggerScope,
)

SCORE = {Level.HIGH: 3, Level.MED: 2, Level.LOW: 1}

DEFAULT_IMPACT_FLOOR = 10
"""Findings affecting this percent of users or fewer are not worked unless their risk is HIGH."""

HIGH_IMPACT_PERCENT = 50
"""More than this percent of users affected is HIGH impact."""


class Outcome(StrEnum):
    """What the orchestrator does with a rated finding."""

    BLOCKER = "blocker"
    JUDGMENT = "judgment"
    NOT_WORKED = "not-worked"
    BACKLOG = "backlog"


def degree_level(answer: DegreeAnswer) -> Level:
    """HIGH for catastrophic or blocked with no work-around, MED with a work-around, else LOW."""
    match answer.failure_class:
        case FailureClass.CATASTROPHIC | FailureClass.BLOCKED:
            return Level.HIGH
        case FailureClass.WORKAROUND:
            return Level.MED
        case FailureClass.MINIMAL:
            return Level.LOW


def risk_level(answer: RiskAnswer) -> Level:
    """HIGH if consistent in every use case, LOW in limited conditions only, else MED.

    A failure that only reaches newly created resources (existing ones are safe) is one level
    lower than HIGH, because users with working configurations are not hit.
    """
    if answer.scope is TriggerScope.LIMITED_CONDITIONS:
        return Level.LOW
    if answer.consistent and answer.scope is TriggerScope.EVERY_USE_CASE:
        return Level.MED if answer.new_resources_only else Level.HIGH
    return Level.MED


def clamp_percent(value: int) -> int:
    """Limits a model's percent estimate to 0-100."""
    return max(0, min(100, value))


def impact_level(answer: ImpactAnswer) -> Level:
    """HIGH if most users or important users are affected, MED above the floor, else LOW."""
    percent = clamp_percent(answer.percent_affected)
    if answer.important_users or percent > HIGH_IMPACT_PERCENT:
        return Level.HIGH
    if percent > DEFAULT_IMPACT_FLOOR:
        return Level.MED
    return Level.LOW


@dataclass(frozen=True)
class Rating:
    """The three levels of a finding plus the impact estimate they came from."""

    degree: Level
    risk: Level
    impact: Level
    percent_affected: int

    @property
    def score(self) -> int:
        """H=3, M=2, L=1 multiplied: 1-27."""
        return SCORE[self.degree] * SCORE[self.risk] * SCORE[self.impact]

    def levels(self) -> tuple[Level, Level, Level]:
        """Degree, risk, impact."""
        return (self.degree, self.risk, self.impact)


def rate(degree: DegreeAnswer, risk: RiskAnswer, impact: ImpactAnswer) -> Rating:
    """Derives a rating from the three independent answers."""
    return Rating(
        degree=degree_level(degree),
        risk=risk_level(risk),
        impact=impact_level(impact),
        percent_affected=clamp_percent(impact.percent_affected),
    )


def classify(rating: Rating, impact_floor: int = DEFAULT_IMPACT_FLOOR) -> Outcome:
    """Applies the outcome policy."""
    levels = rating.levels()
    if all(level is Level.HIGH for level in levels):
        return Outcome.BLOCKER
    if all(level is Level.LOW for level in levels):
        return Outcome.BACKLOG
    if rating.percent_affected <= impact_floor and rating.risk is not Level.HIGH:
        return Outcome.NOT_WORKED
    return Outcome.JUDGMENT


def is_fixable(outcome: Outcome) -> bool:
    """Whether the orchestrator may spend fix budget on a finding with this outcome."""
    return outcome in (Outcome.BLOCKER, Outcome.JUDGMENT)


def fix_priority(outcome: Outcome, rating: Rating) -> tuple[int, int, int]:
    """Sort key (ascending): blockers first, then by score, then by degree of failure."""
    return (
        0 if outcome is Outcome.BLOCKER else 1,
        -rating.score,
        -SCORE[rating.degree],
    )
