"""Review scope collection."""

from pathlib import Path

import pytest
from conftest import commit_all, run_git

from review.proc import CommandResult, GitError
from review.scope import (
    MAX_WHOLE_FILE_BYTES,
    FileChange,
    ScopeKind,
    collect_scope,
    is_reviewable,
    matches,
    split_diff,
    unquote_path,
    worktree_reader,
)

DIFF = """diff --git a/a.go b/a.go
index 1..2 100644
--- a/a.go
+++ b/a.go
@@ -1,2 +1,3 @@
 package a
+// new
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hi
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
"""


def test_split_diff() -> None:
    changes = split_diff(DIFF)
    assert [(c.path, c.deleted) for c in changes] == [
        ("a.go", False),
        ("gone.txt", True),
        ("new.txt", False),
    ]
    assert changes[0].diff.startswith("diff --git a/a.go")
    assert "+// new" in changes[0].diff
    assert "gone.txt" not in changes[0].diff
    assert split_diff("") == []


HEADER_ONLY_DIFF = """diff --git a/old name.sh b/new name.sh
similarity index 100%
rename from old name.sh
rename to new name.sh
diff --git a/run.sh b/run.sh
old mode 100644
new mode 100755
diff --git a/empty.txt b/empty.txt
new file mode 100644
index 0000000..e69de29
diff --git a/blank.txt b/blank.txt
deleted file mode 100644
index e69de29..0000000
diff --git a/logo.png b/logo.png
new file mode 100644
index 0000000..1234567
GIT binary patch
literal 1
Ic${NkU|-1q00

diff --git "a/caf\\303\\251" "b/caf\\303\\251"
old mode 100644
new mode 100755
"""


def test_split_diff_keeps_changes_without_content_lines() -> None:
    changes = split_diff(HEADER_ONLY_DIFF)
    assert [(c.path, c.deleted) for c in changes] == [
        ("new name.sh", False),
        ("run.sh", False),
        ("empty.txt", False),
        ("blank.txt", True),
        ("café", False),
    ]
    assert "new mode 100755" in changes[1].diff
    assert [c.old_path for c in changes] == ["old name.sh", "", "", "", ""]


QUOTED_DIFF = """diff --git "a/secrets/cl\\303\\251.env" "b/secrets/cl\\303\\251.env"
index 1..2 100644
--- "a/secrets/cl\\303\\251.env"
+++ "b/secrets/cl\\303\\251.env"
@@ -1 +1 @@
-TOKEN=a
+TOKEN=b
diff --git a/my notes.go b/my notes.go
index 1..2 100644
--- a/my notes.go\t
+++ b/my notes.go\t
@@ -1 +1 @@
-package a
+package b
diff --git "a/old\\tname.go" "b/new \\"name\\".go"
similarity index 100%
rename from "old\\tname.go"
rename to "new \\"name\\".go"
diff --git "a/x\\\\y" "b/x\\\\y"
deleted file mode 100644
--- "a/x\\\\y"
+++ /dev/null
@@ -1 +0,0 @@
-gone
"""


def test_split_diff_decodes_quoted_and_tab_terminated_paths() -> None:
    changes = split_diff(QUOTED_DIFF)
    assert [(c.path, c.old_path, c.deleted) for c in changes] == [
        ("secrets/clé.env", "", False),
        ("my notes.go", "", False),
        ('new "name".go', "old\tname.go", False),
        ("x\\y", "", True),
    ]


def test_split_diff_drops_a_header_it_cannot_parse() -> None:
    assert split_diff("diff --git a/x b/y\nold mode 100644\nnew mode 100755\n") == []


@pytest.mark.parametrize(
    ("quoted", "path"),
    [
        ("plain.txt", "plain.txt"),
        ('"', '"'),
        ('""', ""),
        ('"caf\\303\\251"', "café"),
        ('"a\\tb\\nc\\"d\\\\e"', 'a\tb\nc"d\\e'),
        ('"\\a\\b\\v\\f\\r"', "\a\b\v\f\r"),
        ('"\\q"', "q"),
        ('"\\12x"', "12x"),
        ('"end\\"', "end\\"),
    ],
)
def test_unquote_path(quoted: str, path: str) -> None:
    assert unquote_path(quoted) == path


def test_quoted_paths_in_an_excluded_directory_stay_excluded(git_repo: Path) -> None:
    (git_repo / "secrets").mkdir()
    (git_repo / "secrets" / "clé.env").write_text("TOKEN=abc\n")
    (git_repo / "café.go").write_text("package a\n")
    commit_all(git_repo)
    (git_repo / "secrets" / "clé.env").write_text("TOKEN=def\n")
    (git_repo / "secrets" / "nouvé.env").write_text("TOKEN=ghi\n")
    (git_repo / "café.go").write_text("package b\n")
    (git_repo / "thé.go").write_text("package c\n")
    scope = collect_scope(git_repo, ScopeKind.UNCOMMITTED, exclude=["secrets/"])
    assert [c.path for c in scope.changes] == ["café.go", "thé.go"]
    assert sorted(scope.skipped) == ["secrets/clé.env", "secrets/nouvé.env"]
    assert scope.read("café.go") == "package b\n"
    listed = collect_scope(git_repo, ScopeKind.DIRECTORY, exclude=["secrets/"])
    assert "café.go" in [c.path for c in listed.changes]
    assert listed.skipped == ["secrets/clé.env"]


MOVED_DIFF = """diff --git a/secrets/key.env b/config.txt
similarity index 90%
rename from secrets/key.env
rename to config.txt
index 1..2 100644
--- a/secrets/key.env
+++ b/config.txt
@@ -1 +1,2 @@
 TOKEN=x
+more
diff --git a/a.go b/b.go
similarity index 80%
copy from a.go
copy to b.go
--- a/a.go
+++ b/b.go
@@ -1 +1 @@
-package a
+package b
diff --git a/c.go b/d.go
--- a/c.go
+++ b/d.go
@@ -1 +1 @@
-package c
+package d
"""


def test_split_diff_records_where_a_moved_file_came_from() -> None:
    changes = split_diff(MOVED_DIFF)
    assert [(c.path, c.old_path) for c in changes] == [
        ("config.txt", "secrets/key.env"),
        ("b.go", "a.go"),
        ("d.go", "c.go"),
    ]
    assert split_diff(DIFF)[0].old_path == ""


def test_renames_out_of_an_excluded_path_are_skipped(git_repo: Path) -> None:
    (git_repo / "secrets").mkdir()
    (git_repo / "secrets" / "key.env").write_text("TOKEN=abc\nOTHER=def\nMORE=ghi\n")
    (git_repo / "rules").mkdir()
    (git_repo / "rules" / "style.md").write_text("one\ntwo\nthree\n")
    (git_repo / "old.go").write_text("package a\n\nfunc A() {}\n")
    commit_all(git_repo)
    run_git(git_repo, "branch", "base")
    run_git(git_repo, "mv", "secrets/key.env", "config.txt")
    run_git(git_repo, "mv", "rules/style.md", "style.md")
    run_git(git_repo, "mv", "old.go", "new.go")
    commit_all(git_repo, "move")
    scope = collect_scope(
        git_repo, ScopeKind.BRANCH, base="base", exclude=["secrets/"], context=["rules/"]
    )
    assert [(c.path, c.old_path) for c in scope.changes] == [
        ("new.go", "old.go"),
        ("style.md", "rules/style.md"),
    ]
    assert scope.skipped == ["config.txt"]


@pytest.mark.parametrize(
    ("path", "pattern", "expected"),
    [
        ("go.sum", "*.sum", True),
        ("test/go.sum", "*.sum", True),
        ("docs/a/b.md", "docs/**", True),
        ("internal/x/y.go", "internal/**/*.go", True),
        ("internal/y.go", "internal/**/*.go", True),
        ("main.go", "internal/**/*.go", False),
        ("a/b.sh", "*.sh", True),
        ("a/b.txt", "a/*.sh", False),
    ],
)
def test_matches(path: str, pattern: str, expected: bool) -> None:
    assert matches(path, pattern) is expected


def test_is_reviewable() -> None:
    exclude, context, skip = [".gemini/.env"], [".gemini/"], ["*.lock"]
    assert is_reviewable("main.go", exclude, context, skip)
    assert not is_reviewable(".gemini/.env", exclude, context, skip)
    assert not is_reviewable(".gemini/tools/x.py", exclude, context, skip)
    assert not is_reviewable("uv.lock", exclude, context, skip)


def test_worktree_reader(git_repo: Path) -> None:
    read = worktree_reader(git_repo)
    assert read("README.md") == "readme\n"
    assert read("missing") is None
    (git_repo / "big.txt").write_text("x" * (MAX_WHOLE_FILE_BYTES + 1))
    assert read("big.txt") is None
    (git_repo / "bin").write_bytes(b"\xff\xfe\x00")
    assert read("bin") is None


def test_worktree_reader_never_leaves_the_repository(git_repo: Path, tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "id_ed25519").write_text("private key\n")
    (git_repo / "secret-link").symlink_to(outside / "id_ed25519")
    (git_repo / "dir-link").symlink_to(outside, target_is_directory=True)
    (git_repo / "readme-link").symlink_to(git_repo / "README.md")
    read = worktree_reader(git_repo)
    assert read("secret-link") is None
    assert read("dir-link/id_ed25519") is None
    assert read("readme-link") is None
    assert read(f"../{git_repo.name}/README.md") == "readme\n"
    assert read("../outside/id_ed25519") is None


def _branch_repo(git_repo: Path) -> Path:
    run_git(git_repo, "branch", "base")
    (git_repo / "README.md").write_text("readme\nmore\n")
    (git_repo / "uv.lock").write_text("lock\n")
    commit_all(git_repo, "change")
    (git_repo / "untracked.go").write_text("package x\n")
    return git_repo


def test_collect_branch_scope(git_repo: Path) -> None:
    repo = _branch_repo(git_repo)
    scope = collect_scope(repo, ScopeKind.BRANCH, base="base", skip=["*.lock"])
    assert scope.label == "changes since base"
    assert [c.path for c in scope.changes] == ["README.md", "untracked.go"]
    assert scope.changes[1].whole_file
    assert scope.skipped == ["uv.lock"]
    assert scope.read("README.md") == "readme\nmore\n"


def test_collect_staged_scope_reads_the_index(git_repo: Path) -> None:
    (git_repo / "README.md").write_text("staged\n")
    run_git(git_repo, "add", "README.md")
    (git_repo / "README.md").write_text("unstaged\n")
    scope = collect_scope(git_repo, ScopeKind.STAGED)
    assert [c.path for c in scope.changes] == ["README.md"]
    assert scope.read("README.md") == "staged\n"
    assert scope.read("missing.txt") is None


def test_index_reader_skips_large_files(git_repo: Path) -> None:
    (git_repo / "big.txt").write_text("x" * (MAX_WHOLE_FILE_BYTES + 1))
    run_git(git_repo, "add", "big.txt")
    scope = collect_scope(git_repo, ScopeKind.STAGED)
    assert scope.read("big.txt") is None


def test_collect_uncommitted_scope(git_repo: Path) -> None:
    (git_repo / "README.md").write_text("changed\n")
    (git_repo / "new.txt").write_text("new\n")
    scope = collect_scope(git_repo, ScopeKind.UNCOMMITTED)
    assert scope.label == "uncommitted changes"
    assert [(c.path, c.whole_file) for c in scope.changes] == [
        ("README.md", False),
        ("new.txt", True),
    ]


def test_collect_directory_scope(git_repo: Path) -> None:
    (git_repo / "pkg").mkdir()
    (git_repo / "pkg" / "a.go").write_text("package pkg\n")
    commit_all(git_repo)
    scope = collect_scope(git_repo, ScopeKind.DIRECTORY, directory="pkg")
    assert scope.label == "directory pkg"
    assert scope.changes == [FileChange(path="pkg/a.go", whole_file=True)]
    everything = collect_scope(git_repo, ScopeKind.DIRECTORY, context=["pkg/"])
    assert everything.label == "directory ."
    assert [c.path for c in everything.changes] == ["README.md"]
    assert everything.skipped == ["pkg/a.go"]


def test_collect_scope_raises_git_errors(git_repo: Path) -> None:
    with pytest.raises(GitError, match="merge-base"):
        collect_scope(git_repo, ScopeKind.BRANCH, base="no-such-ref")


def test_collect_scope_uses_the_runner(tmp_path: Path) -> None:
    calls: list[list[str]] = []

    def runner(args: object, cwd: Path, timeout: float, env: object) -> CommandResult:
        del cwd, timeout, env
        calls.append(list(args))  # type: ignore[arg-type]
        return CommandResult("git", 0, "", 0)

    scope = collect_scope(tmp_path, ScopeKind.UNCOMMITTED, runner=runner)
    assert scope.changes == []
    assert calls[0][:2] == ["git", "diff"]
