"""Working-tree checkpoints, so a failed implementation phase leaves the tree exactly as it was.

A checkpoint records:

- a commit object of the tracked files' working-tree state (`git stash create`, which touches
  neither the tree nor the stash list), or HEAD when the tree is clean;
- the index as a tree object (`git write-tree`);
- a permission and content hash of every tracked and untracked, non-ignored file;
- the bytes of untracked files, which git cannot restore.

Restoring rewrites only the files whose hash changed, puts their permissions and symlinks back
and deletes files created since. It never writes through a symlink, and refuses to write or
delete a file whose parent directory was replaced by one. A tracked file that was
already deleted when the checkpoint was taken has no hash, so it is absent from the checkpoint's
state: restore deletes it again if it reappears.
"""

import hashlib
import os
import stat
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

MAX_UNTRACKED_BYTES = 5_000_000
"""Untracked files larger than this are hashed but not copied (agents are told not to edit them)."""


class CheckpointError(Exception):
    """The tree cannot be checkpointed or restored safely."""


def _git_bytes(repo: Path, *args: str) -> bytes:
    proc = subprocess.run(["git", *args], cwd=repo, capture_output=True, check=False, timeout=120)
    if proc.returncode != 0:
        raise CheckpointError(f"git {' '.join(args)}: {proc.stderr.decode(errors='replace')}")
    return proc.stdout


def _git(repo: Path, *args: str) -> str:
    return _git_bytes(repo, *args).decode().strip()


def _refresh_index(repo: Path) -> None:
    """Refreshes cached stat data, as `git status` does.

    `git read-tree` drops it, and `git stash create` then fails on files whose content is
    unchanged. The exit code is ignored: it is non-zero whenever real changes exist.
    """
    subprocess.run(
        ["git", "update-index", "-q", "--refresh"],
        cwd=repo,
        capture_output=True,
        check=False,
        timeout=120,
    )


def _list(repo: Path, *args: str) -> list[str]:
    out = _git_bytes(repo, "ls-files", "-z", *args)
    return [p for p in out.decode().split("\0") if p]


def _hash(path: Path) -> str | None:
    """`link:<target>` for a symlink, `<octal mode>:<sha256>` for a regular file, else None.

    The mode is part of the hash so a permission-only change (chmod +x, read-only) is detected
    and restored like a content change.
    """
    try:
        if path.is_symlink():
            return "link:" + os.readlink(path)
        if not path.is_file():
            return None
        mode = stat.S_IMODE(path.stat().st_mode)
        return f"{mode:o}:{hashlib.sha256(path.read_bytes()).hexdigest()}"
    except OSError:
        return None


def _linked_ancestor(repo: Path, rel: str) -> Path | None:
    """The first directory between the repository root and `rel` that is a symlink, if any.

    Writing or deleting `rel` would then reach through the link, possibly outside the tree.
    """
    current = repo
    for part in Path(rel).parts[:-1]:
        current = current / part
        if current.is_symlink():
            return current
    return None


def _recorded_mode(digest: str) -> int:
    """The permission bits a regular file's `_hash` digest recorded."""
    return int(digest.split(":", 1)[0], 8)


def snapshot_hashes(repo: Path) -> dict[str, str]:
    """Permission and content hashes of all tracked and untracked, non-ignored files."""
    hashes: dict[str, str] = {}
    for rel in _list(repo, "--cached", "--others", "--exclude-standard"):
        digest = _hash(repo / rel)
        if digest is not None:
            hashes[rel] = digest
    return hashes


@dataclass
class Checkpoint:
    """A restorable state of the working tree and index."""

    repo: Path
    head: str
    tree_ref: str
    index_tree: str
    hashes: dict[str, str]
    tracked: set[str]
    untracked: dict[str, bytes] = field(default_factory=dict[str, bytes])

    @classmethod
    def take(cls, repo: Path) -> "Checkpoint":
        """Records the current state."""
        head = _git(repo, "rev-parse", "HEAD")
        _refresh_index(repo)
        tree_ref = _git(repo, "stash", "create") or head
        index_tree = _git(repo, "write-tree")
        tracked = set(_list(repo, "--cached"))
        hashes = snapshot_hashes(repo)
        untracked: dict[str, bytes] = {}
        for rel in hashes:
            path = repo / rel
            if rel in tracked or path.is_symlink():
                continue
            if path.stat().st_size <= MAX_UNTRACKED_BYTES:
                untracked[rel] = path.read_bytes()
        return cls(repo, head, tree_ref, index_tree, hashes, tracked, untracked)

    def changed(self) -> list[str]:
        """Files created, modified or deleted since the checkpoint, sorted."""
        now = snapshot_hashes(self.repo)
        paths = set(now) | set(self.hashes)
        return sorted(p for p in paths if now.get(p) != self.hashes.get(p))

    def file_text(self, rel: str) -> str | None:
        """A file's text as it was at the checkpoint (None if it did not exist)."""
        if rel not in self.hashes:
            return None
        if rel in self.untracked:
            return self.untracked[rel].decode(errors="replace")
        return _git_bytes(self.repo, "show", f"{self.tree_ref}:{rel}").decode(errors="replace")

    def restore(self) -> list[str]:
        """Puts every changed file back and resets the index. Returns the restored paths.

        Raises CheckpointError if HEAD moved (an agent committed): rewriting history is left to
        the user.
        """
        if _git(self.repo, "rev-parse", "HEAD") != self.head:
            raise CheckpointError("HEAD moved since the checkpoint; refusing to rewrite history")
        changed = self.changed()
        for rel in changed:
            self._restore_file(rel)
        _git(self.repo, "read-tree", self.index_tree)
        _refresh_index(self.repo)
        left = self.changed()
        if left:
            raise CheckpointError(f"restore left changes behind: {', '.join(left)}")
        return changed

    def _restore_file(self, rel: str) -> None:
        """Puts one changed file back: rewrites, relinks or deletes it."""
        path = self.repo / rel
        linked = _linked_ancestor(self.repo, rel)
        if linked is not None:
            raise CheckpointError(
                f"cannot restore {rel}: {linked.relative_to(self.repo)} is a symlink"
            )
        if rel not in self.hashes:
            if path.is_symlink() or path.is_file():
                path.unlink()
            return
        if path.exists() and not path.is_symlink() and not path.is_file():
            raise CheckpointError(f"cannot restore {rel}: it is no longer a regular file")
        recorded = self.hashes[rel]
        if path.is_symlink():
            path.unlink()  # never write through a link an agent made
        path.parent.mkdir(parents=True, exist_ok=True)
        if recorded.startswith("link:"):
            path.unlink(missing_ok=True)
            path.symlink_to(recorded.removeprefix("link:"))
            return
        if rel in self.tracked:
            content = _git_bytes(self.repo, "show", f"{self.tree_ref}:{rel}")
        elif rel in self.untracked:
            content = self.untracked[rel]
        else:
            raise CheckpointError(f"cannot restore large untracked file {rel}")
        if path.exists() and not os.access(path, os.W_OK):
            path.chmod(stat.S_IMODE(path.stat().st_mode) | stat.S_IWUSR)
        path.write_bytes(content)
        path.chmod(_recorded_mode(recorded))
