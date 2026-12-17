"""The run ledger: every finding seen, what happened to it, and the tokens each role spent.

The ledger is the cross-round memory the old review loop lacked. A finding is identified by a
fingerprint of where it is and what kind of problem it is, so a reviewer that reports the same
problem again in a later round does not create new work.
"""

import hashlib
from enum import StrEnum
from pathlib import Path

from pydantic import BaseModel, Field

from review.rating import Outcome, Rating, fix_priority, is_fixable
from review.schemas import (
    DegreeAnswer,
    ImpactAnswer,
    Level,
    ReviewFinding,
    RiskAnswer,
    Verdict,
)

LINE_BUCKET = 25
"""Findings in the same symbol and category within this many lines share a fingerprint."""


class Status(StrEnum):
    """The life cycle of a finding."""

    NEW = "new"
    CONFIRMED = "confirmed"
    REFUTED = "refuted"
    SUSPECTED = "suspected"
    FIXED = "fixed"
    TEST_FAILED = "test-failed"
    FIX_FAILED = "fix-failed"


class Phase(StrEnum):
    """The two implementation phases, each with its own attempt limit."""

    TEST = "test"
    FIX = "fix"


def fingerprint(finding: ReviewFinding) -> str:
    """A stable identifier for a finding's location and kind."""
    key = "|".join(
        (
            finding.file.strip(),
            finding.symbol.strip(),
            finding.category.value,
            str(max(0, finding.line) // LINE_BUCKET),
        )
    )
    return hashlib.sha1(key.encode(), usedforsecurity=False).hexdigest()[:12]


class FindingRecord(BaseModel):
    """One finding and everything the run learned about it."""

    fingerprint: str
    finding: ReviewFinding
    round_found: int
    reviewers: list[str]
    status: Status = Status.NEW
    verdict: Verdict | None = None
    degree: DegreeAnswer | None = None
    risk: RiskAnswer | None = None
    impact: ImpactAnswer | None = None
    rating: tuple[str, str, str] | None = None
    percent_affected: int | None = None
    score: int | None = None
    outcome: Outcome | None = None
    attempts: dict[Phase, int] = Field(default_factory=lambda: {Phase.TEST: 0, Phase.FIX: 0})
    test_files: list[str] = Field(default_factory=list[str])
    notes: list[str] = Field(default_factory=list[str])
    reopened: bool = False

    def describe(self) -> str:
        """The finding as prompt text, with the verifier's trigger when there is one."""
        f = self.finding
        trigger = self.verdict.trigger if self.verdict and self.verdict.trigger else f.trigger
        symbol = f" ({f.symbol})" if f.symbol else ""
        return "\n".join(
            [
                f"- Location: {f.file}:{f.line}{symbol}",
                f"- Category: {f.category.value}",
                f"- Title: {f.title}",
                f"- Problem: {f.problem}",
                f"- Trigger: {trigger}",
                f"- Suggested fix: {f.fix}",
            ]
        )

    def apply_rating(self, rating: Rating, outcome: Outcome) -> None:
        """Stores a rating and its outcome."""
        self.rating = (rating.degree.value, rating.risk.value, rating.impact.value)
        self.percent_affected = rating.percent_affected
        self.score = rating.score
        self.outcome = outcome

    def as_rating(self) -> Rating | None:
        """The stored rating, if the finding has been rated."""
        if self.rating is None or self.percent_affected is None:
            return None
        degree, risk, impact = (Level(value) for value in self.rating)
        return Rating(
            degree=degree, risk=risk, impact=impact, percent_affected=self.percent_affected
        )


class UsageRecord(BaseModel):
    """Tokens and time spent by one call."""

    role: str
    model: str
    input_tokens: int
    output_tokens: int
    thinking_tokens: int
    total_tokens: int
    seconds: float
    ok: bool


class Ledger(BaseModel):
    """All findings of a run, keyed by fingerprint, plus per-call usage."""

    records: dict[str, FindingRecord] = Field(default_factory=dict[str, FindingRecord])
    usage: list[UsageRecord] = Field(default_factory=list[UsageRecord])

    def add(
        self, finding: ReviewFinding, round_found: int, reviewer: str
    ) -> tuple[FindingRecord, bool]:
        """Records a finding. Returns the record and whether it is new.

        A finding that matches a fixed one is marked reopened: the fix did not hold, or a reviewer
        is circling, and the pipeline treats that as a stall.
        """
        key = fingerprint(finding)
        existing = self.records.get(key)
        if existing is not None:
            if reviewer not in existing.reviewers:
                existing.reviewers.append(reviewer)
            if existing.status is Status.FIXED:
                existing.reopened = True
            return existing, False
        record = FindingRecord(
            fingerprint=key, finding=finding, round_found=round_found, reviewers=[reviewer]
        )
        self.records[key] = record
        return record, True

    def merge_duplicate(self, record: FindingRecord, into: str) -> bool:
        """Drops `record` as a duplicate of the record `into`. Returns False if `into` is unknown.

        A duplicate of a fixed finding marks it reopened; a duplicate of a refuted finding stays
        refuted, so the same false positive is never verified twice.
        """
        target = self.records.get(into)
        if target is None or target is record:
            return False
        for reviewer in record.reviewers:
            if reviewer not in target.reviewers:
                target.reviewers.append(reviewer)
        if target.status is Status.FIXED:
            target.reopened = True
        del self.records[record.fingerprint]
        return True

    def same_file_candidates(self, record: FindingRecord) -> list[FindingRecord]:
        """Other findings in the same file and category: the only possible duplicates."""
        return [
            other
            for other in self.records.values()
            if other is not record
            and other.finding.file == record.finding.file
            and other.finding.category == record.finding.category
        ]

    def with_status(self, *statuses: Status) -> list[FindingRecord]:
        """Records in any of the given statuses, in discovery order."""
        return [record for record in self.records.values() if record.status in statuses]

    def fix_queue(self, max_attempts: int) -> list[FindingRecord]:
        """Confirmed findings the policy allows fixing, best first, with attempts left."""
        queue: list[tuple[tuple[int, int, int], FindingRecord]] = []
        for record in self.with_status(Status.CONFIRMED):
            rating = record.as_rating()
            if rating is None or record.outcome is None or not is_fixable(record.outcome):
                continue
            if record.attempts[Phase.TEST] >= max_attempts:
                continue
            queue.append((fix_priority(record.outcome, rating), record))
        queue.sort(key=lambda item: item[0])
        return [record for _, record in queue]

    def unresolved_blockers(self) -> list[FindingRecord]:
        """Blockers that were not fixed."""
        return [
            record
            for record in self.records.values()
            if record.outcome is Outcome.BLOCKER and record.status is not Status.FIXED
        ]

    def reopened(self) -> list[FindingRecord]:
        """Fixed findings that reviewers reported again."""
        return [record for record in self.records.values() if record.reopened]

    def record_usage(self, usage: UsageRecord) -> None:
        """Appends one call's usage."""
        self.usage.append(usage)

    def usage_by_role(self) -> dict[tuple[str, str], UsageRecord]:
        """Usage summed per (role, model)."""
        totals: dict[tuple[str, str], UsageRecord] = {}
        for item in self.usage:
            key = (item.role, item.model)
            total = totals.get(key)
            if total is None:
                totals[key] = item.model_copy()
                continue
            total.input_tokens += item.input_tokens
            total.output_tokens += item.output_tokens
            total.thinking_tokens += item.thinking_tokens
            total.total_tokens += item.total_tokens
            total.seconds += item.seconds
            total.ok = total.ok and item.ok
        return totals

    def total_tokens(self) -> int:
        """All tokens spent in the run."""
        return sum(item.total_tokens for item in self.usage)

    def save(self, path: Path) -> None:
        """Writes the ledger as JSON (atomically, so a crash never leaves half a file)."""
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(self.model_dump_json(indent=2), encoding="utf-8")
        tmp.replace(path)

    @classmethod
    def load(cls, path: Path) -> "Ledger":
        """Reads a ledger written by save."""
        return cls.model_validate_json(path.read_text(encoding="utf-8"))
