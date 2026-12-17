"""The bounded review pipeline.

    gate -> slice -> review fan-out -> dedup -> verify -> rate -> classify -> [fix] -> report

Each round reviews only the units it has not reviewed yet: the whole scope in round 1, then the
units a round had no time to reach and the code changed by kept fixes. Review may use only a share
of the remaining wall clock (`limits.review_share`), so what was found is always verified and rated;
the units it did not reach go to the next round, highest risk first. The run ends when nothing is
left to review, when a fixed finding is reported again (a stall), or when a budget runs out.
"""

import shlex
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from enum import IntEnum
from typing import TypeVar

from review import prompts
from review.budget import Budget, StopReason
from review.calls import InfrastructureError, ModelCaller
from review.checkpoint import CheckpointError
from review.config import Config
from review.implement import Implementer
from review.ledger import FindingRecord, Ledger, Status
from review.proc import CommandResult, Runner
from review.profile import ProductContext
from review.rating import classify, rate
from review.schemas import (
    DegreeAnswer,
    DuplicateCheck,
    ImpactAnswer,
    ReviewFinding,
    ReviewResult,
    RiskAnswer,
    Verdict,
    VerifyStatus,
)
from review.scope import Scope, worktree_reader
from review.slicer import Slicer, Unit, number_lines

MAX_VERIFY_FILE_LINES = 600
"""The verifier sees the whole file up to this size, otherwise the review unit."""

MAX_DEDUP_CANDIDATES = 10
MAX_RUBRIC_CHARS = 6000

_T = TypeVar("_T")
_R = TypeVar("_R")


class ExitCode(IntEnum):
    """Process exit codes."""

    OK = 0
    BLOCKER = 1
    GATE = 2
    BUDGET = 3
    INFRA = 4


@dataclass
class RunResult:
    """Everything the report needs."""

    exit_code: ExitCode = ExitCode.OK
    stop_reason: str = ""
    gate: list[CommandResult] = field(default_factory=list[CommandResult])
    final_gate: list[CommandResult] = field(default_factory=list[CommandResult])
    units_total: int = 0
    units_reviewed: int = 0
    units_unreviewed: int = 0
    """Units left unreviewed when the run stopped: no reviewer answered (every call failed or was
    refused, or time ran out), or a kept fix changed the code and it was not reviewed again."""
    rounds: int = 0
    fixes_kept: int = 0
    triage_complete: bool = True
    error: str = ""
    call_failures: list[str] = field(default_factory=list[str])
    disabled_models: list[str] = field(default_factory=list[str])


class Pipeline:
    """One orchestrator run."""

    def __init__(
        self,
        config: Config,
        scope: Scope,
        caller: ModelCaller,
        budget: Budget,
        ledger: Ledger,
        product: ProductContext,
        runner: Runner,
        implementer: Implementer | None = None,
        log: Callable[[str], None] = lambda _msg: None,
        rubric: str = "",
    ) -> None:
        self._config = config
        self._scope = scope
        self._caller = caller
        self._budget = budget
        self._ledger = ledger
        self._product = product
        self._runner = runner
        self._implementer = implementer
        self._log = log
        self._rubric = rubric[:MAX_RUBRIC_CHARS] or "No rubric is configured; use the list above."
        self._slicer = Slicer(config.limits.max_unit_lines, config.high_risk)
        self._finding_units: dict[str, Unit] = {}
        self._read_current = worktree_reader(config.repo)
        self.result = RunResult()

    # ---- orchestration -------------------------------------------------------------------

    def run(self) -> RunResult:
        """Runs the pipeline to completion. Never raises for model or agent failures."""
        self._budget.start()
        try:
            self._run()
        except InfrastructureError as err:
            self.result.error = str(err)
            self.result.exit_code = ExitCode.INFRA
            return self.result
        except CheckpointError as err:
            self.result.error = f"working tree checkpoint failed: {err}"
            self.result.exit_code = ExitCode.INFRA
            return self.result
        finally:
            self.result.call_failures = list(self._caller.failures)
            self.result.disabled_models = sorted(self._caller.disabled)
        self.result.exit_code = self._exit_code()
        return self.result

    def _run(self) -> None:
        self.result.gate = self._gate(initial=True)
        if not all(r.ok for r in self.result.gate):
            self._log("gate failed; no model calls made")
            return
        pending = self._prioritize(self._slicer.units(self._scope))
        self.result.units_total = len(pending)
        self._log(f"{len(pending)} review units in {len(self._scope.changes)} files")
        while pending:
            reason = self._budget.begin_round()
            if reason is not None:
                self._stop(reason, unfinished=True)
                break
            self.result.rounds = self._budget.rounds
            self._log(f"round {self.result.rounds}: reviewing {len(pending)} units")
            new, pending = self._review(pending, self.result.rounds)
            confirmed = self._verify(new)
            self._rate(confirmed)
            if self._implementer is None:
                continue
            pending = self._prioritize(pending + self._fix())
            if self._ledger.reopened():
                # A fix that didn't hold stops the run before the review is finished.
                self._stop_note("stall: a fixed finding was reported again")
                self.result.triage_complete = False
                break
        # The loop stopped early: deferred units and code changed by kept fixes stay unreviewed.
        self.result.units_unreviewed += len(pending)
        if self._budget.stop_reason() is not None and not self.result.stop_reason:
            self._stop(self._budget.stop_reason(), unfinished=self._caller.skipped > 0)
        if self.result.fixes_kept:
            self._log("running the final gate")
            self.result.final_gate = self._gate()

    def _prioritize(self, units: list[Unit]) -> list[Unit]:
        """Highest risk first, so a run that runs out of time has reviewed what matters most."""
        product = tuple(self._config.product_paths)

        def rank(unit: Unit) -> int:
            if unit.is_test:
                return 3
            if unit.high_risk:
                return 0
            return 1 if product and unit.path.startswith(product) else 2

        return sorted(units, key=rank)

    def _stop(self, reason: StopReason | None, unfinished: bool) -> None:
        self.result.stop_reason = str(reason) if reason else ""
        if unfinished:
            self.result.triage_complete = False

    def _stop_note(self, note: str) -> None:
        self.result.stop_reason = note

    def _exit_code(self) -> ExitCode:
        gates = self.result.gate + self.result.final_gate
        if not all(r.ok for r in gates):
            return ExitCode.GATE
        if self._ledger.unresolved_blockers():
            return ExitCode.BLOCKER
        unrated = [r for r in self._ledger.with_status(Status.CONFIRMED) if r.outcome is None]
        if (
            self._caller.skipped
            or unrated
            or self._ledger.with_status(Status.NEW)
            or self.result.units_unreviewed
        ):
            self.result.triage_complete = False
        if not self.result.triage_complete:
            return ExitCode.BUDGET
        return ExitCode.OK

    def _gate(self, initial: bool = False) -> list[CommandResult]:
        """Runs the gate commands. The first gate may not outlast the wall clock."""
        results: list[CommandResult] = []
        for command in self._config.gate:
            timeout = self._config.limits.gate_timeout_s
            if initial:
                timeout = min(timeout, max(1.0, self._budget.remaining()))
            self._log(f"gate: {command}")
            result = self._runner(shlex.split(command), self._config.repo, timeout, None)
            self._log(f"  {'passed' if result.ok else 'failed'} in {result.seconds:.0f}s")
            results.append(result)
            if not result.ok:
                break
        return results

    def _map(self, fn: Callable[[_T], _R], items: Sequence[_T]) -> list[_R]:
        if not items:
            return []
        with ThreadPoolExecutor(max_workers=self._config.limits.workers) as pool:
            return list(pool.map(fn, items))

    # ---- review --------------------------------------------------------------------------

    def _review(self, units: list[Unit], round_no: int) -> tuple[list[FindingRecord], list[Unit]]:
        """Reviews units until the round's review deadline.

        Returns the new findings and the units the deadline or a failed call kept review from
        finishing. A unit is reviewed only when every model it needs answered: the review model,
        and every deep review model for a high-risk unit. A unit that needs a disabled model can
        never finish, so it is counted unreviewed instead of waiting.
        """
        models = self._config.models
        review_until = (
            self._budget.elapsed() + self._budget.remaining() * self._config.limits.review_share
        )
        tasks: list[tuple[str, Unit]] = []
        for unit in units:
            tasks.append((models.review, unit))
            if unit.high_risk:
                # Disabled models stay in the list: the caller refuses them without a call, and
                # the unit is reported unreviewed rather than passed without its deep review.
                tasks.extend((model, unit) for model in models.deep_review)

        def review(task: tuple[str, Unit]) -> tuple[bool, ReviewResult | None]:
            if self._budget.elapsed() >= review_until:
                return True, None
            return False, self._review_unit(task[0], task[1])

        results = self._map(review, tasks)
        answered: set[tuple[str, str]] = set()
        new: list[FindingRecord] = []
        for (model, unit), (_, result) in zip(tasks, results, strict=True):
            # No result is a task the deadline deferred or a model call that failed (or was
            # refused): the unit is not reviewed until that model answers.
            if result is None:
                continue
            answered.add((model, unit.id))
            for finding in result.findings:
                record = self._add(self._normalize(finding, unit), round_no, model, unit)
                if record is not None:
                    new.append(record)
        out_of_time = any(late for late, _ in results)
        later: dict[str, Unit] = {}
        lost: set[str] = set()
        for model, unit in tasks:
            if (model, unit.id) in answered:
                continue
            if self._caller.is_disabled(model):
                lost.add(unit.id)
            else:
                later.setdefault(unit.id, unit)
        lost -= later.keys()
        unfinished = lost | later.keys()
        self.result.units_reviewed += len({unit.id for _, unit in tasks} - unfinished)
        self.result.units_unreviewed += len(lost)
        if lost:
            self._log(f"  {len(lost)} units need a disabled model and stay unreviewed")
        if later:
            reason = (
                "review time for this round is up" if out_of_time else "the review calls failed"
            )
            self._log(f"  {reason}; {len(later)} units wait for the next")
        unique = self._dedup(new)
        self._log(f"  {len(unique)} new findings")
        return unique, list(later.values())

    def _review_unit(self, model: str, unit: Unit) -> ReviewResult | None:
        if unit.diff:
            diff_section = f"Changed hunks:\n\n```diff\n{unit.diff.rstrip()}\n```"
        else:
            diff_section = (
                "The whole file is under review (it is new, or the scope is a directory)."
            )
        prompt = prompts.render(
            "review",
            rubric=self._rubric,
            path=unit.path,
            start=str(unit.start),
            end=str(unit.end),
            diff_section=diff_section,
            context=unit.context,
        )
        thinking_role = "review" if model == self._config.models.review else "deep_review"
        return self._caller.call(
            "review", model, prompt, ReviewResult, self._config.thinking_level(thinking_role)
        )

    @staticmethod
    def _normalize(finding: ReviewFinding, unit: Unit) -> ReviewFinding:
        line = (
            finding.line if unit.start <= finding.line <= max(unit.end, unit.start) else unit.start
        )
        return finding.model_copy(update={"file": unit.path, "line": line})

    def _add(
        self, finding: ReviewFinding, round_no: int, model: str, unit: Unit
    ) -> FindingRecord | None:
        record, is_new = self._ledger.add(finding, round_no, model)
        if not is_new:
            return None
        self._finding_units[record.fingerprint] = unit
        if not finding.trigger.strip():
            record.status = Status.SUSPECTED
            record.notes.append("reviewer named no concrete trigger")
            return None
        return record

    def _dedup(self, new: list[FindingRecord]) -> list[FindingRecord]:
        unique: list[FindingRecord] = []
        # A record is only compared with earlier records: later ones in this batch have not
        # been deduplicated yet, and comparing both ways could drop both copies.
        pending = {record.fingerprint for record in new}
        for record in new:
            pending.discard(record.fingerprint)
            candidates = [
                c for c in self._ledger.same_file_candidates(record) if c.fingerprint not in pending
            ][:MAX_DEDUP_CANDIDATES]
            if not candidates:
                unique.append(record)
                continue
            listing = "\n".join(
                f"- id {c.fingerprint} (line {c.finding.line}): "
                f"{c.finding.title}: {c.finding.problem}"
                for c in candidates
            )
            answer = self._caller.call(
                "dedup",
                self._config.models.dedup,
                prompts.render("dedup", finding=record.describe(), candidates=listing),
                DuplicateCheck,
                self._config.thinking_level("dedup"),
            )
            target = answer.duplicate_of.strip() if answer else ""
            if target and target in {c.fingerprint for c in candidates}:
                self._ledger.merge_duplicate(record, target)
            else:
                unique.append(record)
        return unique

    # ---- verify and rate -----------------------------------------------------------------

    def _verify_context(self, record: FindingRecord) -> str:
        text = self._scope.read(record.finding.file)
        if text is not None:
            lines = text.splitlines()
            if 0 < len(lines) <= MAX_VERIFY_FILE_LINES:
                return number_lines(lines, 0, len(lines) - 1)
        unit = self._finding_units.get(record.fingerprint)
        if unit is None:
            return ""
        return unit.context or unit.diff

    def _verify(self, records: list[FindingRecord]) -> list[FindingRecord]:
        def verify(record: FindingRecord) -> Verdict | None:
            prompt = prompts.render(
                "verify", finding=record.describe(), context=self._verify_context(record)
            )
            return self._caller.call(
                "verify",
                self._config.models.verify,
                prompt,
                Verdict,
                self._config.thinking_level("verify"),
            )

        verdicts = self._map(verify, records)
        confirmed: list[FindingRecord] = []
        for record, verdict in zip(records, verdicts, strict=True):
            if verdict is None:
                continue
            record.verdict = verdict
            match verdict.status:
                case VerifyStatus.CONFIRMED:
                    record.status = Status.CONFIRMED
                    confirmed.append(record)
                case VerifyStatus.REFUTED:
                    record.status = Status.REFUTED
                case VerifyStatus.SUSPECTED:
                    record.status = Status.SUSPECTED
        self._log(f"  {len(confirmed)} confirmed")
        return confirmed

    def _rate(self, records: list[FindingRecord]) -> None:
        models = self._config.models
        product = self._product.summary()
        thinking = self._config.thinking_level("rating")

        def ask(task: tuple[FindingRecord, str]) -> DegreeAnswer | RiskAnswer | ImpactAnswer | None:
            record, dimension = task
            finding = record.describe()
            match dimension:
                case "degree":
                    prompt = prompts.render(
                        "degree",
                        product=product,
                        finding=finding,
                        catastrophic_examples=self._config.catastrophic_examples,
                    )
                    return self._caller.call(
                        "rate-degree", models.rating, prompt, DegreeAnswer, thinking
                    )
                case "risk":
                    prompt = prompts.render("risk", product=product, finding=finding)
                    return self._caller.call(
                        "rate-risk", models.rating, prompt, RiskAnswer, thinking
                    )
                case _:
                    prompt = prompts.render(
                        "impact",
                        product=product,
                        profile=self._product.profile(),
                        breadth=self._product.breadth(record.finding.file).describe(),
                        finding=finding,
                    )
                    return self._caller.call(
                        "rate-impact", models.rating, prompt, ImpactAnswer, thinking
                    )

        tasks = [(record, dim) for record in records for dim in ("degree", "risk", "impact")]
        answers = self._map(ask, tasks)
        for index, record in enumerate(records):
            degree, risk, impact = answers[index * 3 : index * 3 + 3]
            if not (
                isinstance(degree, DegreeAnswer)
                and isinstance(risk, RiskAnswer)
                and isinstance(impact, ImpactAnswer)
            ):
                record.notes.append("not rated: a rating call got no answer")
                continue
            record.degree, record.risk, record.impact = degree, risk, impact
            rating = rate(degree, risk, impact)
            record.apply_rating(rating, classify(rating, self._config.impact_floor))

    # ---- fix -----------------------------------------------------------------------------

    def _fix(self) -> list[Unit]:
        implementer = self._implementer
        if implementer is None:  # pragma: no cover - guarded by the caller
            return []
        pending: list[Unit] = []
        for record in self._ledger.fix_queue(self._config.limits.attempts_per_phase):
            if not self._budget.can_afford(implementer.phase_seconds()):
                self._log("not enough wall clock left to start another fix")
                break
            self._log(f"fixing {record.fingerprint}: {record.finding.title}")
            changes = implementer.attempt(record)
            if record.status is Status.FIXED:
                self.result.fixes_kept += 1
                for change in changes:
                    pending.extend(self._slicer.file_units(change, self._read_current(change.path)))
        return pending
