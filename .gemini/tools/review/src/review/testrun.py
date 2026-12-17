"""Finds and runs the regression tests the test writer adds.

Supported test kinds:

- Go: new `func TestXxx(t *testing.T)` functions in `*_test.go` files, run by name in their package
  with the file's build tag. Tests tagged `large` are rejected: they need real infrastructure.
- Node: new `test('name', ...)` or `it('name', ...)` calls in `*.test.js` / `*.test.mjs` files, run
  by name with `node --test --test-name-pattern` and the TAP reporter.

In both, only tests that were not in the file before count. An edited or renamed existing test is
not a new regression test, and running only the new names keeps a broken existing test from
passing as the red phase.
"""

import re
import shlex
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from review.proc import CommandResult, Runner

_GO_TEST = re.compile(r"^func (Test\w+)\(\w+ \*testing\.T\)", re.MULTILINE)
_GO_TAG = re.compile(r"^//go:build\s+(\w+)", re.MULTILINE)
_GO_BUILD_FAILED = ("[build failed]", "[setup failed]", "build constraints exclude all Go files")
_NO_TESTS = "no tests to run"
_NODE_TEST = re.compile(
    r"""\b(?:test|it)(?:\.only|\.skip|\.todo)?\(\s*(['"`])((?:(?!\1)[^\\\n])+)\1"""
)
_JS_REGEX_SPECIAL = re.compile(r"[\\^$.*+?()[\]{}|/]")
FORBIDDEN_TAGS = frozenset({"large"})


class TestTargetError(Exception):
    """The changed test files hold no runnable regression test."""

    __test__ = False


@dataclass(frozen=True)
class TestTarget:
    """One test file and how to run its new tests."""

    __test__ = False

    file: str
    kind: str
    names: tuple[str, ...] = ()
    module_dir: str = "."
    package: str = "."
    tag: str = ""

    def describe(self) -> str:
        """A short label for prompts and reports."""
        return f"{self.file} ({', '.join(self.names)})" if self.names else self.file


@dataclass(frozen=True)
class TestRun:
    """The combined result of running test targets."""

    __test__ = False

    passed: bool
    runtime_failure: bool
    output: str
    commands: tuple[str, ...]


def _module_dir(repo: Path, rel: str) -> str:
    current = (repo / rel).parent
    while current not in (repo, current.parent):
        if (current / "go.mod").is_file():
            return current.relative_to(repo).as_posix()
        current = current.parent
    return "."


def _package(module: str, rel: str) -> str:
    """The Go package path of file `rel`, relative to its module directory."""
    parent = PurePosixPath(rel).parent
    if module != ".":
        parent = parent.relative_to(module)
    return "." if str(parent) == "." else f"./{parent.as_posix()}"


def find_targets(repo: Path, changed: Mapping[str, str | None]) -> list[TestTarget]:
    """Builds targets from changed test files.

    `changed` maps each changed test file to its text before the change (None if it is new).
    Raises TestTargetError when there is nothing runnable or a test uses a forbidden tier.
    """
    targets: list[TestTarget] = []
    for rel, before in sorted(changed.items()):
        path = repo / rel
        if not path.is_file():
            continue
        if rel.endswith("_test.go"):
            text = path.read_text(encoding="utf-8")
            names = sorted(set(_GO_TEST.findall(text)) - set(_GO_TEST.findall(before or "")))
            if not names:
                continue
            tag_match = _GO_TAG.search(text)
            tag = tag_match.group(1) if tag_match else ""
            if tag in FORBIDDEN_TAGS:
                raise TestTargetError(
                    f"{rel} is a {tag} test; regression tests must be small or medium"
                )
            module = _module_dir(repo, rel)
            targets.append(TestTarget(rel, "go", tuple(names), module, _package(module, rel), tag))
        elif rel.endswith((".test.js", ".test.mjs")):
            text = path.read_text(encoding="utf-8")
            names = sorted(_node_tests(text) - _node_tests(before or ""))
            if names:
                targets.append(TestTarget(rel, "node", tuple(names)))
    if not targets:
        raise TestTargetError("no new test functions or test files were added")
    return targets


def _node_tests(text: str) -> set[str]:
    """The literal names of the test() and it() calls in a Node test file."""
    return {m.group(2) for m in _NODE_TEST.finditer(text) if "${" not in m.group(2)}


def _js_pattern(names: tuple[str, ...]) -> str:
    """A JavaScript regular expression that matches exactly these test names."""
    escaped = (_JS_REGEX_SPECIAL.sub(lambda m: "\\" + m.group(0), name) for name in names)
    return "^(" + "|".join(escaped) + ")$"


def target_command(target: TestTarget) -> list[str]:
    """The command that runs one target, relative to its module directory."""
    if target.kind == "go":
        args = ["go", "test", "-count=1", "-v"]
        if target.tag:
            args.append(f"-tags={target.tag}")
        args += [target.package, "-run", "^(" + "|".join(target.names) + ")$"]
        return args
    return [
        "node",
        "--test",
        "--test-reporter=tap",
        f"--test-name-pattern={_js_pattern(target.names)}",
        target.file,
    ]


def describe_command(target: TestTarget) -> str:
    """The command as a person would type it from the repository root."""
    command = shlex.join(target_command(target))
    return command if target.module_dir == "." else f"cd {target.module_dir} && {command}"


class TestRunner:
    """Runs targets with the repository's test environment."""

    __test__ = False

    def __init__(
        self,
        repo: Path,
        runner: Runner,
        timeout_s: float,
        env: Mapping[str, str],
        before: Mapping[str, list[str]],
    ) -> None:
        self._repo = repo
        self._runner = runner
        self._timeout_s = timeout_s
        self._env = {key: value.replace("{repo_root}", str(repo)) for key, value in env.items()}
        self._before = before

    def run(self, targets: list[TestTarget]) -> TestRun:
        """Runs every target. Passed only if all pass; runtime_failure if a test ran and failed."""
        outputs: list[str] = []
        commands: list[str] = []
        passed = True
        runtime_failure = False
        tags = {t.tag for t in targets if t.kind == "go" and t.tag}
        for tag in sorted(tags):
            for command in self._before.get(tag, []):
                result = self._runner(shlex.split(command), self._repo, self._timeout_s, self._env)
                commands.append(result.command)
                if not result.ok:
                    return TestRun(False, False, result.tail(), tuple(commands))
        for target in targets:
            result = self._runner(
                target_command(target), self._repo / target.module_dir, self._timeout_s, self._env
            )
            commands.append(describe_command(target))
            outputs.append(result.tail())
            ok, failed_at_runtime = classify(target, result)
            passed = passed and ok
            runtime_failure = runtime_failure or failed_at_runtime
        return TestRun(passed, runtime_failure, "\n".join(outputs), tuple(commands))

    def run_packages(self, files: list[str]) -> TestRun:
        """Runs the small (untagged) tests of the Go packages that hold `files`."""
        packages: dict[str, set[str]] = {}
        for rel in files:
            if not rel.endswith(".go"):
                continue
            module = _module_dir(self._repo, rel)
            packages.setdefault(module, set()).add(_package(module, rel))
        outputs: list[str] = []
        commands: list[str] = []
        for module, pkgs in sorted(packages.items()):
            args = ["go", "test", "-count=1", *sorted(pkgs)]
            result = self._runner(args, self._repo / module, self._timeout_s, self._env)
            commands.append(result.command)
            outputs.append(result.tail())
            if not result.ok:
                return TestRun(False, True, "\n".join(outputs), tuple(commands))
        return TestRun(True, False, "\n".join(outputs), tuple(commands))


def classify(target: TestTarget, result: CommandResult) -> tuple[bool, bool]:
    """(passed, failed at runtime) for one target's result.

    A Go run that did not build, or matched no tests, neither passes nor counts as a runtime
    failure: it proves nothing either way. The same holds for a Node run that ran no tests.
    """
    if result.timed_out:
        return False, False
    if target.kind == "go":
        if (
            any(marker in result.output for marker in _GO_BUILD_FAILED)
            or _NO_TESTS in result.output
        ):
            return False, False
        if result.ok:
            return True, False
        return False, "--- FAIL" in result.output
    if re.search(r"^# tests 0$", result.output, re.MULTILINE):
        return False, False
    if result.ok:
        return True, False
    return False, re.search(r"^# fail [1-9]", result.output, re.MULTILINE) is not None
