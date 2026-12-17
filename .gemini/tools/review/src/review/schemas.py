"""Structured input and output of the model calls.

The models answer narrow factual questions (what fails, how often, for whom). The levels used by the
outcome policy are derived from those answers in code (see rating.py), so the policy stays
deterministic and auditable.

The response schemas avoid defaults and numeric constraints because the Vertex AI schema subset
does not support them; values are validated and clamped after parsing instead.
"""

from enum import StrEnum

from pydantic import BaseModel


class Level(StrEnum):
    """A rating level of the risk assessment system."""

    HIGH = "HIGH"
    MED = "MED"
    LOW = "LOW"


class Category(StrEnum):
    """What kind of problem a finding is."""

    CORRECTNESS = "correctness"
    SECURITY = "security"
    FAILURE_HANDLING = "failure-handling"
    INCOMPLETE_CHANGE = "incomplete-change"
    TESTS = "tests"
    DESIGN = "design"
    DOCS = "docs"


class ReviewFinding(BaseModel):
    """One candidate problem reported by a reviewer."""

    file: str
    line: int
    symbol: str
    category: Category
    title: str
    problem: str
    trigger: str
    fix: str


class ReviewResult(BaseModel):
    """A reviewer's answer for one review unit. An empty list is a valid answer."""

    findings: list[ReviewFinding]


class VerifyStatus(StrEnum):
    """The verifier's decision on a finding."""

    CONFIRMED = "confirmed"
    REFUTED = "refuted"
    SUSPECTED = "suspected"


class Verdict(BaseModel):
    """The verifier's answer for one finding."""

    status: VerifyStatus
    trigger: str
    reason: str


class DuplicateCheck(BaseModel):
    """Whether a new finding repeats one already in the ledger ("" when it does not)."""

    duplicate_of: str


class FailureClass(StrEnum):
    """Degree of failure classes from the risk assessment system."""

    CATASTROPHIC = "catastrophic"
    BLOCKED = "blocked"
    WORKAROUND = "workaround"
    MINIMAL = "minimal"


class DegreeAnswer(BaseModel):
    """Degree of failure: how bad the failure is when it happens."""

    failure_class: FailureClass
    rationale: str


class TriggerScope(StrEnum):
    """In which use cases of the affected resource the failure occurs."""

    EVERY_USE_CASE = "every-use-case"
    SOME_USE_CASES = "some-use-cases"
    LIMITED_CONDITIONS = "limited-conditions"


class RiskAnswer(BaseModel):
    """Risk of failure: how often the failure occurs."""

    consistent: bool
    scope: TriggerScope
    new_resources_only: bool
    conditions: list[str]
    rationale: str


class ImpactAnswer(BaseModel):
    """Impact: how many users are affected at the product level, and how important they are."""

    percent_affected: int
    important_users: bool
    affected_user_stories: list[str]
    rationale: str


class RedCheck(BaseModel):
    """Whether a failing regression test demonstrates the finding it was written for."""

    demonstrates: bool
    reason: str
