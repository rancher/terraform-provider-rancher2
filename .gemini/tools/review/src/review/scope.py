"""What to review: the staged change, the branch since its base, uncommitted work or a directory."""

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import StrEnum
from fnmatch import fnmatchcase
from pathlib import Path, PurePosixPath

from review.proc import GitError, Runner, git, run_command

MAX_WHOLE_FILE_BYTES = 200_000
"""Whole files larger than this (generated data, fixtures) are not reviewed."""

_DIFF_HEADER = re.compile(r"^diff --git ", re.MULTILINE)


class ScopeKind(StrEnum):
    """How the scope was chosen."""

    STAGED = "staged"
    BRANCH = "branch"
    UNCOMMITTED = "uncommitted"
    DIRECTORY = "directory"


@dataclass(frozen=True)
class FileChange:
    """One file to review: either a diff, or a whole file (untracked or directory scope)."""

    path: str
    diff: str = ""
    whole_file: bool = False
    deleted: bool = False
    old_path: str = ""
    """Where a renamed or copied file came from ("" when it did not move)."""


@dataclass
class Scope:
    """The review scope and how to read file contents in it."""

    kind: ScopeKind
    label: str
    changes: list[FileChange] = field(default_factory=list[FileChange])
    read: Callable[[str], str | None] = lambda _path: None
    skipped: list[str] = field(default_factory=list[str])


def matches(path: str, pattern: str) -> bool:
    """Glob match on the whole path; a pattern without "/" also matches the file name."""
    if PurePosixPath(path).full_match(pattern):
        return True
    return "/" not in pattern and fnmatchcase(PurePosixPath(path).name, pattern)


def is_reviewable(path: str, exclude: list[str], context: list[str], skip: list[str]) -> bool:
    """Whether a path is in scope for review.

    `exclude` and `context` are path prefixes from audit/review.json: excluded paths must not be
    read, and context paths are rules to follow rather than code to review. `skip` holds globs for
    generated and lock files.
    """
    if any(path.startswith(prefix) for prefix in (*exclude, *context)):
        return False
    return not any(matches(path, pattern) for pattern in skip)


def _header_path(header: str) -> str | None:
    """The decoded path in a `diff --git a/P b/P` header, when both sides name the same path.

    Without a rename the two sides are `a/P b/P` (2 * len(P) + 5 characters), or `"a/P" "b/P"`
    (2 * len(P) + 9 characters) when git quotes the path.
    """
    both = header.removeprefix("diff --git ")
    quote = '"' if both.startswith('"') else ""
    path = both[len(quote) + 2 : (len(both) - 1) // 2 - len(quote)]
    if path and both == f"{quote}a/{path}{quote} {quote}b/{path}{quote}":
        return unquote_path(f"{quote}{path}{quote}")
    return None


_ESCAPES = {"a": 7, "b": 8, "t": 9, "n": 10, "v": 11, "f": 12, "r": 13, '"': 34, "\\": 92}
"""The C-style escapes git uses in a quoted path, besides a backslash and 3 octal digits."""

_OCTAL = re.compile(r"[0-7]{3}")


def unquote_path(text: str) -> str:
    """Decodes a path git quoted for a non-ASCII byte, a control character, `"` or a backslash.

    `"plans/\\303\\251.txt"` is `plans/é.txt`. Any other text is returned unchanged. Matches
    `unquotePath` in tools/review/lib/git.js.
    """
    if len(text) < 2 or not (text.startswith('"') and text.endswith('"')):
        return text
    body = text[1:-1]
    out = bytearray()
    i = 0
    while i < len(body):
        char = body[i]
        if char != "\\":
            out += char.encode()
            i += 1
        elif _OCTAL.fullmatch(body, i + 1, i + 4):
            out.append(int(body[i + 1 : i + 4], 8))
            i += 4
        else:
            escaped = body[i + 1] if i + 1 < len(body) else "\\"
            out += bytes([_ESCAPES[escaped]]) if escaped in _ESCAPES else escaped.encode()
            i += 2
    return out.decode("utf-8", errors="replace")


def _side_path(text: str, prefix: str) -> str | None:
    """The decoded path on a `---` or `+++` line, or None for /dev/null.

    Git adds a tab after a path that contains a space, and quotes unusual paths.
    """
    path = unquote_path(text.removesuffix("\t"))
    return None if path == "/dev/null" else path.removeprefix(prefix)


def split_diff(diff: str) -> list[FileChange]:
    """Splits `git diff` output into one change per file. Binary files are dropped.

    Pure renames, mode-only changes and empty files have no `---`/`+++` lines, so their path comes
    from the `rename to` line or the `diff --git` header instead.
    """
    starts = [m.start() for m in _DIFF_HEADER.finditer(diff)]
    ends = [*starts[1:], len(diff)]
    # strict=False: with no chunks, `ends` still holds the end of the diff
    changes = (_chunk_change(diff[start:end]) for start, end in zip(starts, ends, strict=False))
    return [change for change in changes if change is not None]


def _chunk_change(chunk: str) -> FileChange | None:
    """The change one `diff --git` chunk describes, or None for binary and unparsable chunks."""
    lines = chunk.splitlines()
    new_path = old_path = renamed = source = None
    deleted = False
    for line in lines:
        if line.startswith("+++ "):
            new_path = _side_path(line[4:], "b/")
        elif line.startswith("--- "):
            old_path = _side_path(line[4:], "a/")
        elif line.startswith("rename to "):
            renamed = unquote_path(line.removeprefix("rename to "))
        elif line.startswith(("rename from ", "copy from ")):
            source = unquote_path(line.split(" from ", 1)[1])
        elif line.startswith("deleted file mode "):
            deleted = True
        elif line.startswith(("Binary files ", "GIT binary patch")):
            return None  # nothing readable to review
        elif line.startswith("@@"):
            break
    if new_path is None and old_path is None:
        path = renamed or _header_path(lines[0])
        if path is None:
            return None
        return FileChange(path=path, diff=chunk, deleted=deleted, old_path=_moved(source, path))
    if new_path is None:
        return FileChange(path=old_path or "", diff=chunk, deleted=True)
    return FileChange(path=new_path, diff=chunk, old_path=_moved(source or old_path, new_path))


def _moved(source: str | None, path: str) -> str:
    """The path a renamed or copied file came from, or "" when it did not move."""
    return source if source and source != path else ""


def worktree_reader(repo: Path) -> Callable[[str], str | None]:
    """Reads changed files from the working tree, only inside `repo`.

    A symlink is never followed, and neither is a path that resolves outside the repository, so a
    change that adds a link to a file such as a private key cannot put that file in a prompt.
    """
    root = repo.resolve()

    def read(path: str) -> str | None:
        target = repo / path
        try:
            if target.is_symlink() or not target.resolve().is_relative_to(root):
                return None
            if target.stat().st_size > MAX_WHOLE_FILE_BYTES:
                return None
            return target.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError, RuntimeError):
            return None

    return read


def _read_index(repo: Path, runner: Runner) -> Callable[[str], str | None]:
    def read(path: str) -> str | None:
        try:
            text = git(repo, "show", f":{path}", runner=runner)
        except GitError:
            return None
        return None if len(text) > MAX_WHOLE_FILE_BYTES else text

    return read


_DIFF_ARGS = ("diff", "--no-color", "--no-ext-diff", "--unified=3", "--find-renames")


def _untracked(repo: Path, runner: Runner) -> list[FileChange]:
    out = git(repo, "ls-files", "--others", "--exclude-standard", runner=runner)
    return [FileChange(path=unquote_path(p), whole_file=True) for p in out.splitlines() if p]


def _filter(scope: Scope, exclude: list[str], context: list[str], skip: list[str]) -> Scope:
    """Drops changes that are out of scope, and renames or copies out of an excluded path.

    A file moved from an excluded path (such as a secrets file) carries that content, so it is
    skipped too. Moves from context or generated paths are still reviewed: their content is not
    secret, and the new file is code.
    """
    kept: list[FileChange] = []
    for change in scope.changes:
        moved_from_excluded = bool(change.old_path) and any(
            change.old_path.startswith(prefix) for prefix in exclude
        )
        if is_reviewable(change.path, exclude, context, skip) and not moved_from_excluded:
            kept.append(change)
        else:
            scope.skipped.append(change.path)
    scope.changes = kept
    return scope


def collect_scope(
    repo: Path,
    kind: ScopeKind,
    *,
    base: str = "origin/main",
    directory: str = "",
    exclude: list[str] | None = None,
    context: list[str] | None = None,
    skip: list[str] | None = None,
    runner: Runner = run_command,
) -> Scope:
    """Collects the files to review."""
    exclude, context, skip = exclude or [], context or [], skip or []
    match kind:
        case ScopeKind.STAGED:
            diff = git(repo, *_DIFF_ARGS, "--cached", runner=runner)
            scope = Scope(kind, "staged changes", split_diff(diff), _read_index(repo, runner))
        case ScopeKind.BRANCH:
            merge_base = git(repo, "merge-base", base, "HEAD", runner=runner).strip()
            diff = git(repo, *_DIFF_ARGS, merge_base, runner=runner)
            changes = split_diff(diff) + _untracked(repo, runner)
            scope = Scope(kind, f"changes since {base}", changes, worktree_reader(repo))
        case ScopeKind.UNCOMMITTED:
            diff = git(repo, *_DIFF_ARGS, "HEAD", runner=runner)
            changes = split_diff(diff) + _untracked(repo, runner)
            scope = Scope(kind, "uncommitted changes", changes, worktree_reader(repo))
        case ScopeKind.DIRECTORY:
            listed = git(repo, "ls-files", "--", directory or ".", runner=runner)
            changes = [
                FileChange(path=unquote_path(p), whole_file=True) for p in listed.splitlines() if p
            ]
            scope = Scope(kind, f"directory {directory or '.'}", changes, worktree_reader(repo))
    return _filter(scope, exclude, context, skip)
