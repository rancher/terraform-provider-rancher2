"""Subprocess helpers. Commands always run without a shell, from argument lists."""

import os
import shlex
import subprocess
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

OUTPUT_TAIL = 6000
"""Characters of command output kept for prompts and reports (the end, where failures are)."""


@dataclass(frozen=True)
class CommandResult:
    """The outcome of one command."""

    command: str
    returncode: int
    output: str
    seconds: float
    timed_out: bool = False

    @property
    def ok(self) -> bool:
        """Whether the command exited 0 within its time limit."""
        return self.returncode == 0 and not self.timed_out

    def tail(self, limit: int = OUTPUT_TAIL) -> str:
        """The last `limit` characters of the output."""
        return self.output[-limit:]


type Runner = Callable[[Sequence[str], Path, float, Mapping[str, str] | None], CommandResult]


def run_command(
    args: Sequence[str], cwd: Path, timeout_s: float, env: Mapping[str, str] | None = None
) -> CommandResult:
    """Runs a command, merging stderr into stdout. Never raises for a failing command."""
    full_env = {**os.environ, **env} if env else None
    started = time.monotonic()
    label = shlex.join(args)
    try:
        proc = subprocess.run(
            list(args),
            cwd=cwd,
            env=full_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout_s,
            check=False,
        )
    except subprocess.TimeoutExpired as err:
        return CommandResult(
            label, -1, decode_output(err.output), time.monotonic() - started, timed_out=True
        )
    except OSError as err:
        return CommandResult(label, 127, str(err), time.monotonic() - started)
    return CommandResult(label, proc.returncode, proc.stdout, time.monotonic() - started)


def decode_output(output: str | bytes | None) -> str:
    """The partial output of a timed-out command as text.

    TimeoutExpired keeps it as bytes even with text=True, and None when there was none.
    """
    if output is None:
        return ""
    if isinstance(output, bytes):
        return output.decode(errors="replace")
    return output


class GitError(Exception):
    """A git command failed."""


def git(repo: Path, *args: str, runner: Runner = run_command, timeout_s: float = 60) -> str:
    """Runs git in `repo` and returns its output, raising GitError on failure."""
    result = runner(["git", *args], repo, timeout_s, None)
    if not result.ok:
        raise GitError(f"{result.command}: {result.tail(500).strip()}")
    return result.output
