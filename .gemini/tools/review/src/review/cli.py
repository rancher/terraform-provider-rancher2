"""Command line: `review [scope] [--fix] [limits]`.

Exit codes: 0 nothing blocks, 1 an unresolved blocker, 2 a gate failed, 3 triage did not finish (a
budget ran out or model calls failed), 4 the run could not work (bad arguments, git or model
infrastructure).
"""

import argparse
import sys
import time
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, TextIO

from review.backends.agy import AgyBackend
from review.backends.base import AgentBackend, StructuredBackend
from review.backends.fake import FakeAgent, FakeBackend
from review.budget import Budget
from review.calls import ModelCaller
from review.config import Config, Models, load_config
from review.implement import Implementer
from review.ledger import Ledger
from review.pipeline import ExitCode, Pipeline
from review.proc import GitError, Runner, git, run_command
from review.profile import ProductContext
from review.report import EXIT_MEANING, write_reports
from review.scope import ScopeKind, collect_scope
from review.testrun import TestRunner

type BackendFactory = Callable[[Config], StructuredBackend]
type AgentFactory = Callable[[Config], AgentBackend]


class UsageError(Exception):
    """The command line asks for something impossible."""


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="review",
        description="Bounded local review: find, verify and rate defects; optionally fix them.",
    )
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument("--staged", action="store_true", help="review the staged change")
    scope.add_argument(
        "--branch",
        nargs="?",
        const="",
        metavar="BASE",
        help="review the branch since BASE (default: the configured base); the default scope",
    )
    scope.add_argument("--uncommitted", action="store_true", help="review uncommitted work")
    scope.add_argument("--dir", metavar="PATH", help="review every tracked file under PATH")
    parser.add_argument(
        "--fix", action="store_true", help="write a failing test, then fix, for worked findings"
    )
    parser.add_argument("--minutes", type=float, help="wall clock limit (default 45)")
    parser.add_argument("--rounds", type=int, help="round limit (default 15)")
    parser.add_argument("--max-tokens", type=int, help="token safety cap (default 10M)")
    parser.add_argument("--workers", type=int, help="parallel model calls (default 8)")
    parser.add_argument("--no-gate", action="store_true", help="skip the gate commands")
    parser.add_argument(
        "--gate", action="append", metavar="CMD", help="gate command (repeatable; replaces config)"
    )
    parser.add_argument("--project", help="Vertex AI project")
    parser.add_argument("--location", help="Vertex AI location")
    parser.add_argument(
        "--model",
        action="append",
        default=[],
        metavar="ROLE=MODEL",
        help="model for a role (repeatable); deep_review takes a comma-separated list",
    )
    parser.add_argument("--repo", type=Path, help="repository root (default: git toplevel)")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="no model or agent calls: every review finds nothing (checks scope, gate, report)",
    )
    return parser


def _model_overrides(pairs: Sequence[str]) -> dict[str, Any]:
    roles = set(Models.model_fields)
    values: dict[str, Any] = {}
    for pair in pairs:
        role, sep, model = pair.partition("=")
        role, model = role.strip().replace("-", "_"), model.strip()
        if not sep or not model or role not in roles:
            raise UsageError(f"--model {pair!r}: expected ROLE=MODEL with ROLE in {sorted(roles)}")
        if role == "deep_review":
            values[role] = [name.strip() for name in model.split(",") if name.strip()]
        else:
            values[role] = model
    return values


def _overrides(args: argparse.Namespace) -> dict[str, Any]:
    overrides: dict[str, Any] = {}
    limits: dict[str, Any] = {}
    for name, key in (
        ("minutes", "wall_minutes"),
        ("rounds", "max_rounds"),
        ("max_tokens", "max_tokens"),
        ("workers", "workers"),
    ):
        value = getattr(args, name)
        if value is not None:
            if value <= 0:
                raise UsageError(f"--{name.replace('_', '-')} must be positive")
            limits[key] = value
    if limits:
        overrides["limits"] = limits
    if args.no_gate:
        overrides["gate"] = []
    elif args.gate:
        overrides["gate"] = args.gate
    for name in ("project", "location"):
        if getattr(args, name):
            overrides[name] = getattr(args, name)
    models = _model_overrides(args.model)
    if models:
        overrides["models"] = models
    return overrides


def _scope_kind(args: argparse.Namespace) -> ScopeKind:
    if args.staged:
        return ScopeKind.STAGED
    if args.uncommitted:
        return ScopeKind.UNCOMMITTED
    if args.dir is not None:
        return ScopeKind.DIRECTORY
    return ScopeKind.BRANCH


def _repo_root(args: argparse.Namespace, runner: Runner) -> Path:
    if args.repo is not None:
        return args.repo.resolve()
    return Path(git(Path.cwd(), "rev-parse", "--show-toplevel", runner=runner).strip())


def _vertex_backend(config: Config) -> StructuredBackend:  # pragma: no cover - needs credentials
    from review.backends.vertex import VertexBackend, make_client  # noqa: PLC0415

    return VertexBackend(make_client(config.project, config.location))


def _agy_agent(config: Config) -> AgentBackend:
    return AgyBackend(config.agent_binary, config.agent_args)


def _dry_backend(_config: Config) -> StructuredBackend:
    return FakeBackend(default={"ReviewResult": {"findings": []}})


def _dry_agent(_config: Config) -> AgentBackend:
    return FakeAgent()


def _rubric(config: Config) -> str:
    if config.rubric is None:
        return ""
    path = config.resolve(config.rubric)
    return path.read_text(encoding="utf-8") if path.is_file() else ""


def _logger(stream: TextIO, clock: Callable[[], float]) -> Callable[[str], None]:
    started = clock()

    def log(message: str) -> None:
        elapsed = int(clock() - started)
        stream.write(f"[{elapsed // 60:02d}:{elapsed % 60:02d}] {message}\n")
        stream.flush()

    return log


def main(
    argv: Sequence[str] | None = None,
    *,
    runner: Runner = run_command,
    backend_factory: BackendFactory | None = None,
    agent_factory: AgentFactory | None = None,
    stderr: TextIO = sys.stderr,
    clock: Callable[[], float] = time.monotonic,
    now: Callable[[], datetime] = lambda: datetime.now(UTC),
) -> int:
    """Runs the orchestrator and returns the process exit code."""
    args = _parser().parse_args(argv)
    log = _logger(stderr, clock)
    try:
        repo = _repo_root(args, runner)
        config = load_config(repo, _overrides(args))
        kind = _scope_kind(args)
        scope = collect_scope(
            repo,
            kind,
            base=args.branch or config.base,
            directory=args.dir or "",
            exclude=config.exclude,
            context=config.context,
            skip=config.skip_review,
            runner=runner,
        )
    except (UsageError, GitError, OSError, ValueError) as err:
        stderr.write(f"review: {err}\n")
        return int(ExitCode.INFRA)

    if args.dry_run:
        backend_factory, agent_factory = _dry_backend, _dry_agent
    limits = config.limits
    budget = Budget(limits.wall_minutes * 60, limits.max_rounds, limits.max_tokens, clock=clock)
    ledger = Ledger()
    caller = ModelCaller(
        (backend_factory or _vertex_backend)(config),
        budget,
        ledger,
        limits.call_timeout_s,
        limits.max_consecutive_errors,
        limits.model_failure_limit,
    )
    implementer = None
    if args.fix:
        tests = TestRunner(repo, runner, limits.test_timeout_s, config.test_env, config.test_before)
        implementer = Implementer(
            config, (agent_factory or _agy_agent)(config), caller, budget, tests, runner, log
        )
    product = ProductContext(
        config.resolve(config.product_map),
        config.resolve(config.risk_profile),
        config.product_paths,
    )
    log(f"scope: {scope.label} ({len(scope.changes)} files, {len(scope.skipped)} skipped)")
    pipeline = Pipeline(
        config,
        scope,
        caller,
        budget,
        ledger,
        product,
        runner,
        implementer=implementer,
        log=log,
        rubric=_rubric(config),
    )
    result = pipeline.run()
    run_dir = config.resolve(config.run_root) / now().strftime("%Y%m%dT%H%M%SZ")
    report = write_reports(run_dir, scope, result, ledger, budget, fix_mode=args.fix)
    if result.error:
        log(f"error: {result.error}")
    log(
        f"exit {int(result.exit_code)} ({EXIT_MEANING[result.exit_code]}); "
        f"{len(ledger.records)} findings, {ledger.total_tokens():,} tokens; report: {report}"
    )
    return int(result.exit_code)


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
