"""agy backend: agent sessions that edit the working tree under the repository's agent hooks."""

import json
import os
import random
import re
import subprocess
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any

from review import backoff
from review.backends.base import AgentResult, Usage

GRACE_S = 60
"""Extra seconds before the process is killed, so agy can end its own time box cleanly."""

AGENT_ENV_VAR = "REVIEW_AGENT_ENV"
"""Names extra variables (comma or space separated) to pass to agy even when they look secret."""

CREDENTIAL_PREFIXES = ("AWS_", "ARM_", "AZURE_", "CLOUDSDK_", "TF_VAR_", "TF_TOKEN_", "VAULT_")
"""Name prefixes of cloud, Terraform and Vault settings, which hold or select credentials."""

CREDENTIAL_WORDS = ("SECRET", "TOKEN", "PASSWORD", "PASSWD", "CREDENTIAL", "PRIVATE_KEY", "API_KEY")
"""Words that mark a variable as a credential wherever they appear in its name."""

MODEL_NAMES = frozenset({"GEMINI_API_KEY", "GOOGLE_API_KEY"})
"""Credentials agy may use to reach its model, kept although they match a credential word.

`GOOGLE_APPLICATION_CREDENTIALS` is not one: it points at a cloud credential file, which may grant
far more than model access, and agy signs in on its own. List it in `REVIEW_AGENT_ENV` if needed.
"""

type ProcessRunner = Callable[..., subprocess.CompletedProcess[str]]


def session_env(environ: Mapping[str, str]) -> dict[str, str]:
    """The environment of an agy session: `environ` without the credentials it does not need.

    The sessions read a diff that anyone can write, so a prompt injection in it must not reach
    the caller's cloud, Terraform, GitHub or signing credentials. They also build and test the
    repository through make, Go and Nix, whose variables are open-ended, so this drops credential
    names instead of keeping a fixed list. Names are compared in upper case. The exact names in
    `REVIEW_AGENT_ENV` and agy's model credentials are kept.
    """
    extra = {name.upper() for name in re.split(r"[\s,]+", environ.get(AGENT_ENV_VAR, "")) if name}
    kept: dict[str, str] = {}
    for name, value in environ.items():
        upper = name.upper()
        secret = upper.startswith(CREDENTIAL_PREFIXES) or any(
            word in upper for word in CREDENTIAL_WORDS
        )
        if not secret or upper in MODEL_NAMES or upper in extra:
            kept[name] = value
    return kept


def parse_envelope(stdout: str) -> dict[str, Any] | None:
    """The JSON envelope agy prints with --output-format json (the last JSON object in stdout)."""
    for raw in reversed(stdout.strip().splitlines()):
        line = raw.strip()
        if line.startswith("{"):
            try:
                value = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(value, dict):
                return value  # pyright: ignore[reportUnknownVariableType]
    try:
        value = json.loads(stdout)
    except json.JSONDecodeError:
        return None
    return value if isinstance(value, dict) else None  # pyright: ignore[reportUnknownVariableType]


def _int(data: dict[str, Any], key: str) -> int:
    value = data.get(key)
    return value if isinstance(value, int) else 0


def envelope_usage(envelope: dict[str, Any], seconds: float) -> Usage:
    """Token usage from an agy envelope."""
    raw = envelope.get("usage")
    usage: dict[str, Any] = raw if isinstance(raw, dict) else {}  # pyright: ignore[reportUnknownVariableType]
    return Usage(
        input_tokens=_int(usage, "input_tokens"),
        output_tokens=_int(usage, "output_tokens"),
        thinking_tokens=_int(usage, "thinking_tokens"),
        cached_tokens=_int(usage, "cache_read_tokens"),
        total_tokens=_int(usage, "total_tokens"),
        seconds=seconds,
    )


class AgyBackend:
    """Runs `agy -p` sessions in print mode with a time box.

    A session that fails with a retryable API error (review.backoff: throttling such as 409 or
    429, server errors, transport failures) is run again with exponential backoff from 3 seconds
    up. A session that hit its own time box is not retried. Sessions get `session_env(environ)`,
    where `environ` defaults to this process's environment.
    """

    def __init__(
        self,
        binary: str = "agy",
        extra_args: Sequence[str] = (),
        run: ProcessRunner = subprocess.run,
        sleep: Callable[[float], None] = time.sleep,
        rand: Callable[[], float] = random.random,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self._binary = binary
        self._extra_args = list(extra_args)
        self._run = run
        self._sleep = sleep
        self._rand = rand
        self._environ = os.environ if environ is None else environ

    def command(self, model: str, prompt: str, timeout_s: float) -> list[str]:
        """The agy command line for one session."""
        return [
            self._binary,
            "-p",
            prompt,
            "--model",
            model,
            "--output-format",
            "json",
            "--print-timeout",
            f"{int(timeout_s)}s",
            *self._extra_args,
        ]

    def run(
        self,
        *,
        model: str,
        prompt: str,
        timeout_s: float,
        cwd: Path,
        should_stop: Callable[[], bool] | None = None,
    ) -> AgentResult:
        """Runs one session, backing off on retryable errors. Never raises (failures are not ok).

        The usage returned adds up every attempt, since a session that failed may have used tokens.
        """
        retry = 0
        spent = Usage()
        while True:
            result = self._run_once(model, prompt, timeout_s, cwd)
            spent += result.usage
            if (
                result.ok
                or not backoff.is_retryable_text(result.error)
                or not backoff.should_retry(retry, should_stop)
            ):
                return replace(result, usage=spent)
            self._sleep(backoff.delay_s(retry, self._rand))
            retry += 1

    def _run_once(self, model: str, prompt: str, timeout_s: float, cwd: Path) -> AgentResult:
        started = time.monotonic()
        try:
            proc = self._run(
                self.command(model, prompt, timeout_s),
                cwd=cwd,
                env=session_env(self._environ),
                capture_output=True,
                text=True,
                timeout=timeout_s + GRACE_S,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return AgentResult(False, "", Usage(seconds=time.monotonic() - started), "timed out")
        except OSError as err:
            return AgentResult(False, "", Usage(seconds=time.monotonic() - started), str(err))
        seconds = time.monotonic() - started
        envelope = parse_envelope(proc.stdout)
        if envelope is None:
            error = (proc.stderr or proc.stdout).strip()[-500:] or f"exit {proc.returncode}"
            return AgentResult(False, "", Usage(seconds=seconds), error)
        text = envelope.get("response")
        status = envelope.get("status")
        # agy reports "SUCCESS"; compare case-insensitively so older or newer spellings work.
        normalized = status.lower() if isinstance(status, str) else status
        ok = proc.returncode == 0 and normalized in (None, "success", "completed", "ok")
        detail = envelope.get("error")
        error = "" if ok else f"status {status}, exit {proc.returncode}"
        if not ok and isinstance(detail, str) and detail.strip():
            error = f"{error}: {detail.strip()[:500]}"
        return AgentResult(
            ok,
            text if isinstance(text, str) else "",
            envelope_usage(envelope, seconds),
            error,
        )
