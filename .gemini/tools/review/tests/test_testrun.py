"""Regression test discovery and execution."""

from collections.abc import Mapping, Sequence
from pathlib import Path

import pytest

from review.proc import CommandResult
from review.testrun import (
    TestRunner,
    TestTarget,
    TestTargetError,
    classify,
    describe_command,
    find_targets,
    target_command,
)

OLD_TEST = 'package a\n\nimport "testing"\n\nfunc TestOld(t *testing.T) {}\n'
NEW_TEST = OLD_TEST + "\nfunc TestNew(t *testing.T) {}\nfunc TestOther(tt *testing.T) {}\n"


def _write(repo: Path, rel: str, text: str) -> None:
    path = repo / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def test_find_go_targets_only_new_functions(tmp_path: Path) -> None:
    _write(tmp_path, "internal/a/a_test.go", NEW_TEST)
    targets = find_targets(tmp_path, {"internal/a/a_test.go": OLD_TEST})
    assert targets == [
        TestTarget("internal/a/a_test.go", "go", ("TestNew", "TestOther"), ".", "./internal/a", "")
    ]
    assert targets[0].describe() == "internal/a/a_test.go (TestNew, TestOther)"


def test_find_go_targets_in_a_nested_module_with_a_tag(tmp_path: Path) -> None:
    _write(tmp_path, "test/go.mod", "module test\n")
    _write(tmp_path, "test/medium/x_test.go", "//go:build medium\n\n" + NEW_TEST)
    _write(tmp_path, "root_test.go", NEW_TEST)
    targets = find_targets(tmp_path, {"test/medium/x_test.go": None, "root_test.go": None})
    root, nested = targets
    assert (root.module_dir, root.package) == (".", ".")
    assert (nested.module_dir, nested.package, nested.tag) == ("test", "./medium", "medium")
    assert nested.names == ("TestNew", "TestOld", "TestOther")
    assert describe_command(nested) == (
        "cd test && go test -count=1 -v -tags=medium ./medium -run '^(TestNew|TestOld|TestOther)$'"
    )


def test_find_node_targets_and_skip_missing_or_unchanged(tmp_path: Path) -> None:
    _write(tmp_path, "lib/a.test.js", "test('adds (one)', () => {});\n")
    _write(tmp_path, "lib/b_test.go", OLD_TEST)
    targets = find_targets(
        tmp_path, {"lib/a.test.js": None, "lib/b_test.go": OLD_TEST, "gone_test.go": None}
    )
    assert targets == [TestTarget("lib/a.test.js", "node", ("adds (one)",))]
    assert target_command(targets[0]) == [
        "node",
        "--test",
        "--test-reporter=tap",
        r"--test-name-pattern=^(adds \(one\))$",
        "lib/a.test.js",
    ]
    assert describe_command(targets[0]) == (
        r"node --test --test-reporter=tap '--test-name-pattern=^(adds \(one\))$' lib/a.test.js"
    )
    assert targets[0].describe() == "lib/a.test.js (adds (one))"


OLD_JS = """describe('suite', () => {
  test('keeps working', () => { assert.equal(1, 1); });
  it("old it", () => {});
});
"""


def test_find_node_targets_only_new_tests(tmp_path: Path) -> None:
    # Weakening or breaking an existing test adds no target, so it can't pass as the red phase.
    _write(tmp_path, "a.test.js", OLD_JS.replace("equal(1, 1)", "equal(1, 2)"))
    _write(tmp_path, "fixtures.js", "export const x = 1;\n")
    with pytest.raises(TestTargetError, match="no new test"):
        find_targets(tmp_path, {"a.test.js": OLD_JS, "fixtures.js": None})
    added = OLD_JS + (
        "test.only(`a/b.c*`, () => {});\n"
        "it('new it', () => {});\n"
        "test(`dynamic ${x}`, () => {});\n"
        "test(name, () => {});\n"
        "contest('not a test', () => {});\n"
    )
    _write(tmp_path, "b.test.mjs", added)
    (target,) = find_targets(tmp_path, {"b.test.mjs": OLD_JS})
    assert target.names == ("a/b.c*", "new it")
    assert target_command(target)[3] == r"--test-name-pattern=^(a\/b\.c\*|new it)$"


def test_find_targets_rejects_large_tests_and_nothing_new(tmp_path: Path) -> None:
    _write(tmp_path, "t/x_test.go", "//go:build large\n\n" + NEW_TEST)
    with pytest.raises(TestTargetError, match="large test"):
        find_targets(tmp_path, {"t/x_test.go": None})
    _write(tmp_path, "t/y_test.go", OLD_TEST)
    with pytest.raises(TestTargetError, match="no new test"):
        find_targets(tmp_path, {"t/y_test.go": OLD_TEST, "t/notes.md": None})


def _result(code: int, output: str, timed_out: bool = False) -> CommandResult:
    return CommandResult("cmd", code, output, 0.1, timed_out)


GO = TestTarget("a_test.go", "go", ("TestNew",))
NODE = TestTarget("a.test.js", "node")


@pytest.mark.parametrize(
    ("target", "result", "expected"),
    [
        (GO, _result(0, "ok"), (True, False)),
        (GO, _result(1, "--- FAIL: TestNew"), (False, True)),
        (GO, _result(1, "panic"), (False, False)),
        (GO, _result(2, "FAIL a [build failed]"), (False, False)),
        (GO, _result(0, "testing: warning: no tests to run"), (False, False)),
        (GO, _result(-1, "--- FAIL", timed_out=True), (False, False)),
        (NODE, _result(0, "# pass 1"), (True, False)),
        (NODE, _result(1, "# pass 0\n# fail 2\n"), (False, True)),
        (NODE, _result(1, "# fail 0\nSyntaxError"), (False, False)),
        (NODE, _result(0, "1..0\n# tests 0\n# pass 0\n# fail 0\n"), (False, False)),
    ],
)
def test_classify(target: TestTarget, result: CommandResult, expected: tuple[bool, bool]) -> None:
    assert classify(target, result) == expected


class FakeRunner:
    """Records commands and answers from a script keyed by the first matching word."""

    def __init__(self, answers: Mapping[str, CommandResult]) -> None:
        self.answers = answers
        self.calls: list[tuple[list[str], Path, Mapping[str, str] | None]] = []

    def __call__(
        self, args: Sequence[str], cwd: Path, timeout: float, env: Mapping[str, str] | None
    ) -> CommandResult:
        del timeout
        self.calls.append((list(args), cwd, env))
        joined = " ".join(args)
        for key, result in self.answers.items():
            if key in joined:
                return CommandResult(joined, result.returncode, result.output, 0.1)
        return CommandResult(joined, 0, "ok", 0.1)


def test_runner_runs_setup_per_tag_with_env(tmp_path: Path) -> None:
    runner = FakeRunner({"TestNew": _result(1, "--- FAIL: TestNew")})
    tests = TestRunner(
        tmp_path,
        runner,
        60,
        {"REPO_ROOT": "{repo_root}"},
        {"medium": ["make build"], "unused": ["make other"]},
    )
    medium = TestTarget("test/x_test.go", "go", ("TestNew",), "test", "./", "medium")
    run = tests.run([medium, NODE])
    assert not run.passed
    assert run.runtime_failure
    assert run.commands[0] == "make build"
    assert len(run.commands) == 3
    assert runner.calls[0][2] == {"REPO_ROOT": str(tmp_path)}
    assert runner.calls[1][1] == tmp_path / "test"
    assert "--- FAIL" in run.output


def test_runner_stops_when_setup_fails(tmp_path: Path) -> None:
    runner = FakeRunner({"make build": _result(2, "build broke")})
    tests = TestRunner(tmp_path, runner, 60, {}, {"medium": ["make build"]})
    run = tests.run([TestTarget("x_test.go", "go", ("TestNew",), tag="medium")])
    assert not run.passed
    assert not run.runtime_failure
    assert run.output == "build broke"


def test_runner_passes(tmp_path: Path) -> None:
    run = TestRunner(tmp_path, FakeRunner({}), 60, {}, {}).run([GO, NODE])
    assert run.passed
    assert not run.runtime_failure


def test_run_packages(tmp_path: Path) -> None:
    _write(tmp_path, "test/go.mod", "module test\n")
    runner = FakeRunner({})
    tests = TestRunner(tmp_path, runner, 60, {}, {})
    run = tests.run_packages(["internal/a/a.go", "internal/a/b.go", "test/c/c.go", "README.md"])
    assert run.passed
    assert [(c[0], c[1]) for c in runner.calls] == [
        (["go", "test", "-count=1", "./internal/a"], tmp_path),
        (["go", "test", "-count=1", "./c"], tmp_path / "test"),
    ]
    failing = TestRunner(tmp_path, FakeRunner({"./internal/a": _result(1, "FAIL")}), 60, {}, {})
    run = failing.run_packages(["internal/a/a.go", "test/c/c.go"])
    assert not run.passed
    assert run.runtime_failure
    assert len(run.commands) == 1
    assert TestRunner(tmp_path, runner, 60, {}, {}).run_packages(["x.md"]).passed
