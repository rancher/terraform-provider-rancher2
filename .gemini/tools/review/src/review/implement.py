"""The two implementation phases: a test writer proves the defect (red), a fixer fixes it (green).

Every phase runs on a checkpoint, and the orchestrator, not the agent, decides whether it worked:

- red: the test writer changed only test files, added a runnable test, the test fails at runtime
  (not at compile time), and a cheap model agrees the failure demonstrates the finding;
- green: the fixer changed no test file, the locked test passes, and the small tests of every
  touched Go package pass.

Anything else restores the checkpoint.
"""

from collections.abc import Callable
from dataclasses import dataclass

from review import prompts
from review.backends.base import AgentBackend
from review.budget import Budget
from review.calls import ModelCaller
from review.checkpoint import Checkpoint
from review.config import Config
from review.ledger import FindingRecord, Phase, Status
from review.proc import GitError, Runner, git
from review.schemas import RedCheck
from review.scope import FileChange
from review.slicer import is_test_path
from review.testrun import (
    TestRun,
    TestRunner,
    TestTarget,
    TestTargetError,
    describe_command,
    find_targets,
)


@dataclass(frozen=True)
class Accepted:
    """A red test that the fixer must make pass."""

    targets: list[TestTarget]
    run: TestRun


class Implementer:
    """Runs both phases for one finding at a time."""

    def __init__(
        self,
        config: Config,
        agent: AgentBackend,
        caller: ModelCaller,
        budget: Budget,
        tests: TestRunner,
        runner: Runner,
        log: Callable[[str], None],
        take_checkpoint: Callable[[], Checkpoint] | None = None,
    ) -> None:
        self._config = config
        self._agent = agent
        self._caller = caller
        self._budget = budget
        self._tests = tests
        self._runner = runner
        self._log = log
        self._take = take_checkpoint or (lambda: Checkpoint.take(config.repo))

    def phase_seconds(self) -> float:
        """Wall clock one finding may need: both agent sessions plus the final gate reserve."""
        limits = self._config.limits
        return limits.test_writer_timeout_s + limits.fixer_timeout_s + limits.final_gate_reserve_s

    def attempt(self, record: FindingRecord) -> list[FileChange]:
        """Tries to fix one finding. Returns the kept changes (empty when nothing was kept)."""
        start = self._take()
        accepted = self._red(record, start)
        if accepted is None:
            record.status = Status.TEST_FAILED
            return []
        after_test = self._take()
        if self._green(record, accepted, after_test):
            record.status = Status.FIXED
            return self._changes(start)
        start.restore()
        record.status = Status.FIX_FAILED
        return []

    def _red(self, record: FindingRecord, start: Checkpoint) -> Accepted | None:
        limits = self._config.limits
        while record.attempts[Phase.TEST] < limits.attempts_per_phase:
            if not self._budget.can_afford(self.phase_seconds()):
                record.notes.append("test: not enough wall clock left for another attempt")
                return None
            record.attempts[Phase.TEST] += 1
            model = self._config.models.for_attempt("test_writer", record.attempts[Phase.TEST])
            result = self._agent.run(
                model=model,
                prompt=self._test_writer_prompt(record),
                timeout_s=limits.test_writer_timeout_s,
                cwd=self._config.repo,
                should_stop=lambda: not self._budget.can_afford(self.phase_seconds()),
            )
            self._caller.charge_agent("test-writer", model, result.usage, result.ok)
            reason, accepted = self._check_red(record, start)
            if accepted is not None:
                record.test_files = [t.file for t in accepted.targets]
                record.notes.append(
                    f"test: accepted {', '.join(t.describe() for t in accepted.targets)}"
                )
                return accepted
            record.notes.append(f"test attempt {record.attempts[Phase.TEST]}: {reason}")
            self._log(f"  test rejected: {reason}")
            start.restore()
        return None

    def _check_red(self, record: FindingRecord, start: Checkpoint) -> tuple[str, Accepted | None]:
        changed = start.changed()
        if not changed:
            return "no files changed", None
        others = [path for path in changed if not is_test_path(path)]
        if others:
            return f"edited non-test files: {', '.join(others)}", None
        try:
            targets = find_targets(self._config.repo, {p: start.file_text(p) for p in changed})
        except TestTargetError as err:
            return str(err), None
        run = self._tests.run(targets)
        if run.passed:
            return "the new test passes before any fix, so it does not reproduce the defect", None
        if not run.runtime_failure:
            return "the new test did not build or did not run", None
        check = self._caller.call(
            "red-check",
            self._config.models.red_check,
            prompts.render(
                "red_check",
                finding=record.describe(),
                test=", ".join(t.describe() for t in targets),
                output=run.output[-4000:],
            ),
            RedCheck,
            thinking=self._config.thinking_level("red_check"),
        )
        if check is None:
            return "the red check got no answer", None
        if not check.demonstrates:
            return f"the failure does not demonstrate the defect: {check.reason}", None
        return "", Accepted(targets, run)

    def _green(self, record: FindingRecord, accepted: Accepted, after_test: Checkpoint) -> bool:
        limits = self._config.limits
        previous = ""
        output = accepted.run.output
        while record.attempts[Phase.FIX] < limits.attempts_per_phase:
            if not self._budget.can_afford(limits.fixer_timeout_s + limits.final_gate_reserve_s):
                record.notes.append("fix: not enough wall clock left for another attempt")
                return False
            record.attempts[Phase.FIX] += 1
            model = self._config.models.for_attempt("fixer", record.attempts[Phase.FIX])
            result = self._agent.run(
                model=model,
                prompt=prompts.render(
                    "fixer",
                    finding=record.describe(),
                    test=", ".join(t.describe() for t in accepted.targets),
                    commands="\n".join(describe_command(t) for t in accepted.targets),
                    output=output[-4000:],
                    previous=previous,
                ),
                timeout_s=limits.fixer_timeout_s,
                cwd=self._config.repo,
                should_stop=lambda: (
                    not self._budget.can_afford(
                        limits.fixer_timeout_s + limits.final_gate_reserve_s
                    )
                ),
            )
            self._caller.charge_agent("fixer", model, result.usage, result.ok)
            reason, output = self._check_green(accepted, after_test, output)
            if not reason:
                record.notes.append(f"fix: kept after attempt {record.attempts[Phase.FIX]}")
                return True
            record.notes.append(f"fix attempt {record.attempts[Phase.FIX]}: {reason}")
            self._log(f"  fix rejected: {reason}")
            previous = f"\n## Your previous attempt was discarded\n\n{reason}\n"
            after_test.restore()
        return False

    def _check_green(
        self, accepted: Accepted, after_test: Checkpoint, last_output: str
    ) -> tuple[str, str]:
        changed = after_test.changed()
        if not changed:
            return "no files changed", last_output
        tests_touched = [path for path in changed if is_test_path(path)]
        if tests_touched:
            return f"edited test files: {', '.join(tests_touched)}", last_output
        run = self._tests.run(accepted.targets)
        if not run.passed:
            return "the regression test still fails", run.output
        packages = self._tests.run_packages(changed)
        if not packages.passed:
            return "the touched packages' tests fail", packages.output
        return "", run.output

    def _changes(self, start: Checkpoint) -> list[FileChange]:
        """What the kept fix changed, as review input for the next round (tests excluded)."""
        changes: list[FileChange] = []
        for rel in start.changed():
            if is_test_path(rel):
                continue
            if rel not in start.tracked:
                changes.append(FileChange(path=rel, whole_file=True))
                continue
            try:
                diff = git(
                    self._config.repo,
                    "diff",
                    "--no-color",
                    start.tree_ref,
                    "--",
                    rel,
                    runner=self._runner,
                )
            except GitError:
                diff = ""
            changes.append(FileChange(path=rel, diff=diff, whole_file=not diff))
        return changes

    def _test_writer_prompt(self, record: FindingRecord) -> str:
        before = self._config.test_before
        hint = ""
        if before:
            steps = "; ".join(f"`{tag}`: {', '.join(cmds)}" for tag, cmds in sorted(before.items()))
            hint = f" Before running tagged tests, run the setup for their tag ({steps})."
        return prompts.render("test_writer", finding=record.describe(), before_hint=hint)
