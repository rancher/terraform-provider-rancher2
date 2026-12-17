"""Review unit slicing."""

from review.scope import FileChange, Scope, ScopeKind
from review.slicer import (
    WINDOW,
    Slicer,
    Unit,
    is_test_path,
    number_lines,
    parse_hunks,
)

GO = """package a

import "os"

// Keep documents Keep.
func Keep() {
\tos.Exit(0)
}

// Change documents Change.
func Change() error {
\treturn nil
}

type T struct{}
"""


def _hunk(start: int, length: int, body: str = "+x\n") -> str:
    return f"@@ -{start},{length} +{start},{length} @@\n{body}"


def test_is_test_path() -> None:
    assert is_test_path("internal/a_test.go")
    assert is_test_path("lib/a.test.js")
    assert is_test_path("lib/a.test.mjs")
    assert is_test_path("pkg/test_a.py")
    assert is_test_path("pkg/a_test.py")
    assert is_test_path("tests/x.py")
    assert is_test_path("tool/tests/x.py")
    assert not is_test_path("internal/a.go")
    assert not is_test_path("test/data/x.go")


def test_parse_hunks() -> None:
    diff = "header\n@@ -1 +1 @@\n-a\n+b\n@@ -10,0 +11,3 @@ func X\n+c\n"
    hunks = parse_hunks(diff)
    assert [(h.start, h.end) for h in hunks] == [(1, 1), (11, 13)]
    assert hunks[0].text == "@@ -1 +1 @@\n-a\n+b\n"
    assert hunks[1].text.endswith("+c\n")
    assert parse_hunks("@@ -5,2 +5,0 @@\n-a\n-b\n")[0].end == 5  # pure deletion: one line


def test_number_lines() -> None:
    assert number_lines(["a", "b", "c"], 1, 2) == "    2| b\n    3| c"


def test_go_hunk_expands_to_the_enclosing_declaration_with_its_comment() -> None:
    slicer = Slicer(400, ["*.go"])
    units = slicer.file_units(FileChange("a.go", diff=_hunk(12, 1)), GO)
    assert len(units) == 1
    unit = units[0]
    assert (unit.start, unit.end) == (10, 13)
    assert "// Change documents Change." in unit.context
    assert "func Keep" not in unit.context
    assert unit.high_risk
    assert not unit.is_test
    assert unit.id == "a.go:10-13"
    assert unit.diff == _hunk(12, 1)


def test_go_region_falls_back_to_a_window_when_the_declaration_is_too_long() -> None:
    body = "\n".join(["func Big() {", *["\tx()"] * 200, "}"])
    slicer = Slicer(50, [])
    units = slicer.file_units(FileChange("big.go", diff=_hunk(100, 1)), body)
    assert [(u.start, u.end) for u in units] == [(100 - WINDOW, 119), (120, 100 + WINDOW)]
    assert units[0].diff
    assert units[1].diff == ""  # the hunk is in the first chunk
    assert not units[0].high_risk


def test_overlapping_regions_merge_and_unrelated_hunks_stay_apart() -> None:
    text = "\n".join(f"line {i}" for i in range(1, 201))
    diff = _hunk(10, 1) + _hunk(20, 1) + _hunk(150, 1)
    units = Slicer(400, []).file_units(FileChange("a.txt", diff=diff), text)
    assert [(u.start, u.end) for u in units] == [(1, 50), (120, 180)]
    assert units[0].diff == _hunk(10, 1) + _hunk(20, 1)
    assert units[1].diff == _hunk(150, 1)


def test_hunk_beyond_the_end_is_clamped() -> None:
    units = Slicer(400, []).file_units(FileChange("a.txt", diff=_hunk(99, 1)), "a\nb\n")
    assert [(u.start, u.end) for u in units] == [(1, 2)]


def test_whole_file_and_diff_without_hunks_cover_the_file_in_chunks() -> None:
    text = "\n".join(str(i) for i in range(1, 11))
    slicer = Slicer(4, ["*.txt"])
    whole = slicer.file_units(FileChange("t_test.go", whole_file=True), text)
    assert [(u.start, u.end) for u in whole] == [(1, 4), (5, 8), (9, 10)]
    assert all(u.is_test and not u.high_risk and u.diff == "" for u in whole)
    mode_only = slicer.file_units(FileChange("a.txt", diff="old mode\n"), text)
    assert len(mode_only) == 3


def test_unreadable_deleted_and_empty_files() -> None:
    slicer = Slicer(400, [])
    deleted = FileChange("gone.go", diff="-x\n", deleted=True)
    assert slicer.file_units(deleted, None) == [Unit("gone.go", 0, 0, "-x\n", "", False, False)]
    assert slicer.file_units(FileChange("x.go"), None) == []
    assert slicer.file_units(FileChange("x.go", whole_file=True), "") == []


def test_units_reads_every_file_in_the_scope() -> None:
    files = {"a.txt": "a\n", "b.txt": "b\n"}
    scope = Scope(
        ScopeKind.DIRECTORY,
        "d",
        [FileChange("a.txt", whole_file=True), FileChange("b.txt", whole_file=True)],
        files.get,
    )
    assert [u.path for u in Slicer(400, []).units(scope)] == ["a.txt", "b.txt"]
