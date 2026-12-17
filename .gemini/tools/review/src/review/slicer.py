"""Slices a scope into review units: small, self-contained pieces of code, one prompt each.

A unit holds the changed hunks plus enough surrounding code to judge them. For Go, that is the
whole enclosing top-level declaration (function, type, var or const block); for other files, a
window around the hunk. Overlapping regions in a file merge, and no unit exceeds the line cap, so
every prompt stays small and the same code is never sent twice in one round.
"""

import re
from dataclasses import dataclass

from review.scope import FileChange, Scope, matches

_HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", re.MULTILINE)
_GO_DECL = re.compile(r"^(func|type|var|const|import)\b")
WINDOW = 30
"""Lines of context around a hunk in files without a declaration-aware slicer."""


@dataclass(frozen=True)
class Hunk:
    """One diff hunk, located in the new version of the file (1-based, inclusive)."""

    start: int
    end: int
    text: str


@dataclass(frozen=True)
class Unit:
    """One review prompt's worth of code."""

    path: str
    start: int
    end: int
    diff: str
    context: str
    high_risk: bool
    is_test: bool

    @property
    def id(self) -> str:
        """A readable identifier, path:start-end."""
        return f"{self.path}:{self.start}-{self.end}"


def is_test_path(path: str) -> bool:
    """Whether a path is test code."""
    name = path.rsplit("/", 1)[-1]
    return (
        name.endswith(("_test.go", ".test.js", ".test.mjs", "_test.py"))
        or name.startswith("test_")
        or "/tests/" in f"/{path}"
    )


def parse_hunks(diff: str) -> list[Hunk]:
    """Hunks of one file's diff."""
    found = list(_HUNK.finditer(diff))
    hunks: list[Hunk] = []
    for index, match in enumerate(found):
        start = int(match.group(1))
        length = int(match.group(2)) if match.group(2) is not None else 1
        text_end = found[index + 1].start() if index + 1 < len(found) else len(diff)
        hunks.append(Hunk(start, start + max(length, 1) - 1, diff[match.start() : text_end]))
    return hunks


def _go_region(lines: list[str], start: int, end: int, max_lines: int) -> tuple[int, int]:
    """Expands 0-based [start, end] to the enclosing Go declarations."""
    decls = [i for i, line in enumerate(lines) if _GO_DECL.match(line)]
    first = max((d for d in decls if d <= start), default=0)
    while first > 0 and lines[first - 1].startswith("//"):
        first -= 1
    last = min((d for d in decls if d > end), default=len(lines)) - 1
    while last > end and (not lines[last].strip() or lines[last].startswith("//")):
        last -= 1
    if last - first + 1 > max_lines:
        return _window(lines, start, end)
    return first, last


def _window(lines: list[str], start: int, end: int) -> tuple[int, int]:
    return max(0, start - WINDOW), min(len(lines) - 1, end + WINDOW)


def _merge(regions: list[tuple[int, int]]) -> list[tuple[int, int]]:
    merged: list[tuple[int, int]] = []
    for first, last in sorted(regions):
        if merged and first <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(merged[-1][1], last))
        else:
            merged.append((first, last))
    return merged


def _split(region: tuple[int, int], max_lines: int) -> list[tuple[int, int]]:
    first, last = region
    return [(s, min(last, s + max_lines - 1)) for s in range(first, last + 1, max_lines)]


def number_lines(lines: list[str], first: int, last: int) -> str:
    """Lines first..last (0-based) prefixed with their 1-based line numbers."""
    return "\n".join(f"{i + 1:>5}| {lines[i]}" for i in range(first, last + 1))


class Slicer:
    """Builds review units for a scope."""

    def __init__(self, max_lines: int, high_risk: list[str]) -> None:
        self._max_lines = max_lines
        self._high_risk = high_risk

    def units(self, scope: Scope) -> list[Unit]:
        """All units of a scope, in file order."""
        units: list[Unit] = []
        for change in scope.changes:
            units.extend(self.file_units(change, scope.read(change.path)))
        return units

    def file_units(self, change: FileChange, text: str | None) -> list[Unit]:
        """Units of one file. A file that cannot be read yields only its diff (if any)."""
        risky = self._is_high_risk(change.path)
        is_test = is_test_path(change.path)
        if change.deleted or text is None:
            if not change.diff:
                return []
            return [Unit(change.path, 0, 0, change.diff, "", risky, is_test)]
        lines = text.splitlines()
        if not lines:
            return []
        hunks = [] if change.whole_file else parse_hunks(change.diff)
        if change.whole_file or not hunks:
            regions = [(0, len(lines) - 1)]
        else:
            regions = [self._region(change.path, lines, h.start - 1, h.end - 1) for h in hunks]
        units: list[Unit] = []
        for region in _merge(regions):
            for first, last in _split(region, self._max_lines):
                diff = "".join(h.text for h in hunks if h.start - 1 <= last and h.end - 1 >= first)
                context = number_lines(lines, first, last)
                units.append(Unit(change.path, first + 1, last + 1, diff, context, risky, is_test))
        return units

    def _region(self, path: str, lines: list[str], start: int, end: int) -> tuple[int, int]:
        start = min(max(0, start), len(lines) - 1)
        end = min(max(start, end), len(lines) - 1)
        if path.endswith(".go"):
            return _go_region(lines, start, end, self._max_lines)
        return _window(lines, start, end)

    def _is_high_risk(self, path: str) -> bool:
        if is_test_path(path):
            return False
        return any(matches(path, pattern) for pattern in self._high_risk)
