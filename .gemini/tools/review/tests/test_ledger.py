"""The run ledger."""

from pathlib import Path

from conftest import finding

from review.ledger import (
    Ledger,
    Phase,
    Status,
    UsageRecord,
    fingerprint,
)
from review.rating import Outcome, Rating
from review.schemas import Category, Level, Verdict, VerifyStatus

H, M, L = Level.HIGH, Level.MED, Level.LOW


def _rated(ledger: Ledger, outcome: Outcome, levels: tuple[Level, Level, Level], **kw: object):
    record, _ = ledger.add(finding(**kw), 1, "m")
    record.status = Status.CONFIRMED
    record.apply_rating(Rating(*levels, percent_affected=50), outcome)
    return record


def test_fingerprint_buckets_lines_and_ignores_wording() -> None:
    base = fingerprint(finding(line=10))
    assert fingerprint(finding(line=24, title="other words")) == base
    assert fingerprint(finding(line=25)) != base
    assert fingerprint(finding(symbol="Other")) != base
    assert fingerprint(finding(category=Category.SECURITY)) != base
    assert fingerprint(finding(line=-4)) == fingerprint(finding(line=0))
    assert len(base) == 12


def test_add_new_and_repeat_and_reopen() -> None:
    ledger = Ledger()
    record, is_new = ledger.add(finding(), 1, "flash")
    assert is_new
    assert record.status is Status.NEW
    again, is_new = ledger.add(finding(line=12), 2, "pro")
    assert again is record
    assert not is_new
    assert record.reviewers == ["flash", "pro"]
    ledger.add(finding(), 2, "pro")
    assert record.reviewers == ["flash", "pro"]
    assert not ledger.reopened()
    record.status = Status.FIXED
    ledger.add(finding(), 3, "flash")
    assert record.reopened
    assert ledger.reopened() == [record]


def test_merge_duplicate() -> None:
    ledger = Ledger()
    target, _ = ledger.add(finding(), 1, "a")
    dup, _ = ledger.add(finding(line=200), 1, "b")
    assert not ledger.merge_duplicate(dup, "missing")
    assert not ledger.merge_duplicate(dup, dup.fingerprint)
    assert ledger.merge_duplicate(dup, target.fingerprint)
    assert dup.fingerprint not in ledger.records
    assert target.reviewers == ["a", "b"]
    assert not target.reopened


def test_merge_duplicate_into_fixed_reopens_and_into_refuted_stays_refuted() -> None:
    ledger = Ledger()
    fixed, _ = ledger.add(finding(), 1, "a")
    fixed.status = Status.FIXED
    dup, _ = ledger.add(finding(line=200), 2, "a")
    ledger.merge_duplicate(dup, fixed.fingerprint)
    assert fixed.reopened
    assert fixed.reviewers == ["a"]
    refuted, _ = ledger.add(finding(line=400), 1, "a")
    refuted.status = Status.REFUTED
    dup2, _ = ledger.add(finding(line=600), 2, "b")
    ledger.merge_duplicate(dup2, refuted.fingerprint)
    assert refuted.status is Status.REFUTED


def test_same_file_candidates() -> None:
    ledger = Ledger()
    record, _ = ledger.add(finding(), 1, "a")
    same, _ = ledger.add(finding(line=300), 1, "a")
    ledger.add(finding(file="other.go"), 1, "a")
    ledger.add(finding(line=500, category=Category.DOCS), 1, "a")
    refuted, _ = ledger.add(finding(line=700), 1, "a")
    refuted.status = Status.REFUTED
    assert ledger.same_file_candidates(record) == [same, refuted]


def test_describe_prefers_the_verifier_trigger() -> None:
    ledger = Ledger()
    record, _ = ledger.add(finding(), 1, "a")
    assert "Trigger: Remove fails" in record.describe()
    assert "(Do)" in record.describe()
    record.verdict = Verdict(status=VerifyStatus.CONFIRMED, trigger="exact trigger", reason="r")
    assert "Trigger: exact trigger" in record.describe()
    record.verdict = Verdict(status=VerifyStatus.CONFIRMED, trigger="", reason="r")
    assert "Trigger: Remove fails" in record.describe()
    plain, _ = ledger.add(finding(symbol="", line=900), 1, "a")
    assert "()" not in plain.describe()


def test_rating_round_trip() -> None:
    ledger = Ledger()
    record, _ = ledger.add(finding(), 1, "a")
    assert record.as_rating() is None
    rating = Rating(H, M, L, percent_affected=7)
    record.apply_rating(rating, Outcome.NOT_WORKED)
    assert record.as_rating() == rating
    assert record.score == 6
    assert record.rating == ("HIGH", "MED", "LOW")


def test_fix_queue_orders_and_filters() -> None:
    ledger = Ledger()
    judgment = _rated(ledger, Outcome.JUDGMENT, (H, M, M), line=100)
    blocker = _rated(ledger, Outcome.BLOCKER, (H, H, H), line=200)
    bigger = _rated(ledger, Outcome.JUDGMENT, (H, H, M), line=300)
    _rated(ledger, Outcome.BACKLOG, (L, L, L), line=400)
    _rated(ledger, Outcome.NOT_WORKED, (H, M, L), line=500)
    exhausted = _rated(ledger, Outcome.JUDGMENT, (H, H, H), line=600)
    exhausted.attempts[Phase.TEST] = 2
    unrated, _ = ledger.add(finding(line=700), 1, "m")
    unrated.status = Status.CONFIRMED
    fixed = _rated(ledger, Outcome.BLOCKER, (H, H, H), line=800)
    fixed.status = Status.FIXED
    assert ledger.fix_queue(2) == [blocker, bigger, judgment]


def test_unresolved_blockers_and_with_status() -> None:
    ledger = Ledger()
    open_blocker = _rated(ledger, Outcome.BLOCKER, (H, H, H), line=100)
    fixed = _rated(ledger, Outcome.BLOCKER, (H, H, H), line=200)
    fixed.status = Status.FIXED
    assert ledger.unresolved_blockers() == [open_blocker]
    assert ledger.with_status(Status.FIXED, Status.CONFIRMED) == [open_blocker, fixed]


def _usage(role: str, model: str, tokens: int, ok: bool = True) -> UsageRecord:
    return UsageRecord(
        role=role,
        model=model,
        input_tokens=tokens,
        output_tokens=1,
        thinking_tokens=2,
        total_tokens=tokens + 3,
        seconds=1.5,
        ok=ok,
    )


def test_usage_totals() -> None:
    ledger = Ledger()
    ledger.record_usage(_usage("review", "flash", 10))
    ledger.record_usage(_usage("review", "flash", 20, ok=False))
    ledger.record_usage(_usage("verify", "pro", 5))
    totals = ledger.usage_by_role()
    review = totals[("review", "flash")]
    assert (review.input_tokens, review.output_tokens, review.thinking_tokens) == (30, 2, 4)
    assert review.total_tokens == 36
    assert review.seconds == 3.0
    assert not review.ok
    assert totals[("verify", "pro")].ok
    assert ledger.usage[0].input_tokens == 10  # totals never mutate the records
    assert ledger.total_tokens() == 44


def test_save_and_load(tmp_path: Path) -> None:
    ledger = Ledger()
    _rated(ledger, Outcome.BLOCKER, (H, H, H))
    ledger.record_usage(_usage("review", "flash", 10))
    path = tmp_path / "run" / "ledger.json"
    ledger.save(path)
    assert not path.with_suffix(".json.tmp").exists()
    loaded = Ledger.load(path)
    assert loaded == ledger
    record = next(iter(loaded.records.values()))
    assert record.outcome is Outcome.BLOCKER
    assert record.attempts[Phase.FIX] == 0
