"""Backends: the scripted fakes, Vertex AI and agy."""

import subprocess
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from review import backoff
from review.backends.agy import (
    AGENT_ENV_VAR,
    AgyBackend,
    envelope_usage,
    parse_envelope,
    session_env,
)
from review.backends.base import AgentResult, BackendError
from review.backends.fake import FAKE_USAGE, FakeAgent, FakeBackend
from review.backends.vertex import VertexBackend
from review.schemas import DuplicateCheck, RedCheck

# ---- fake ------------------------------------------------------------------------------------


def test_fake_backend_replies_in_order_then_default() -> None:
    backend = FakeBackend(
        replies={
            "DuplicateCheck": [
                DuplicateCheck(duplicate_of="a"),
                {"duplicate_of": "b"},
                lambda prompt: {"duplicate_of": prompt},
            ]
        },
        default={"DuplicateCheck": {"duplicate_of": ""}},
    )

    def ask(prompt: str = "p") -> str:
        result, usage = backend.generate(
            model="m", prompt=prompt, schema=DuplicateCheck, timeout_s=1
        )
        assert usage == FAKE_USAGE
        return result.duplicate_of

    assert [ask(), ask(), ask("echo"), ask()] == ["a", "b", "echo", ""]
    assert backend.calls[0] == ("DuplicateCheck", "m", "p")


def test_fake_backend_raises_scripted_errors_and_unscripted_schemas() -> None:
    backend = FakeBackend(replies={"RedCheck": [BackendError("boom")]})
    with pytest.raises(BackendError, match="boom"):
        backend.generate(model="m", prompt="p", schema=RedCheck, timeout_s=1)
    with pytest.raises(BackendError, match="no scripted reply for RedCheck"):
        backend.generate(model="m", prompt="p", schema=RedCheck, timeout_s=1)


def test_fake_agent(tmp_path: Path) -> None:
    def edit(prompt: str, cwd: Path) -> None:
        (cwd / "x").write_text(prompt)

    agent = FakeAgent([edit, lambda _p, _c: AgentResult(False, "t", FAKE_USAGE, "bad")])
    assert agent.run(model="m", prompt="hi", timeout_s=1, cwd=tmp_path).ok
    assert (tmp_path / "x").read_text() == "hi"
    assert agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path).error == "bad"
    empty = agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path)
    assert not empty.ok
    assert empty.error == "no scripted action"
    assert agent.prompts == ["hi", "p", "p"]


# ---- vertex ----------------------------------------------------------------------------------


class _ApiError(Exception):
    def __init__(self, code: int | None) -> None:
        super().__init__(f"code {code}")
        self.code = code


def _response(text: str | None) -> SimpleNamespace:
    meta = SimpleNamespace(
        prompt_token_count=10,
        candidates_token_count=5,
        thoughts_token_count=None,
        cached_content_token_count=2,
        total_token_count=15,
    )
    return SimpleNamespace(text=text, usage_metadata=meta)


class _Client:
    def __init__(self, *outcomes: Any) -> None:
        self.outcomes = list(outcomes)
        self.calls: list[dict[str, Any]] = []
        self.models = self

    def generate_content(self, *, model: str, contents: str, config: Any) -> Any:
        self.calls.append({"model": model, "contents": contents, "config": config})
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _vertex(client: _Client) -> tuple[VertexBackend, list[float]]:
    sleeps: list[float] = []
    backend = VertexBackend(
        client,
        config_factory=lambda schema, timeout, thinking: (schema, timeout, thinking),
        sleep=sleeps.append,
        rand=lambda: 0.0,
    )
    return backend, sleeps


def test_vertex_success_maps_usage_and_config() -> None:
    client = _Client(_response('{"duplicate_of": "x"}'))
    backend, sleeps = _vertex(client)
    result, usage = backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=9)
    assert result.duplicate_of == "x"
    assert (usage.input_tokens, usage.output_tokens, usage.thinking_tokens) == (10, 5, 0)
    assert (usage.cached_tokens, usage.total_tokens) == (2, 15)
    assert client.calls[0] == {"model": "m", "contents": "p", "config": (DuplicateCheck, 9, None)}
    assert sleeps == []


def test_vertex_missing_usage_metadata_counts_zero() -> None:
    client = _Client(SimpleNamespace(text='{"duplicate_of": ""}'))
    _, usage = _vertex(client)[0].generate(
        model="m", prompt="p", schema=DuplicateCheck, timeout_s=1
    )
    assert usage.total_tokens == 0


class ConnectError(Exception):
    """Named like httpx.ConnectError."""


class TimeoutException(Exception):
    """Named like httpx.TimeoutException."""


class ReadTimeout(TimeoutException):
    """Named like httpx.ReadTimeout."""


@pytest.mark.parametrize(
    "retryable",
    [
        _ApiError(429),
        _ApiError(409),
        _ApiError(408),
        _ApiError(500),
        _ApiError(503),
        ConnectionResetError("reset by peer"),
        ConnectError("[Errno 61] refused"),
        RuntimeError("socket hang up"),
        RuntimeError("429 RESOURCE_EXHAUSTED. Try again later."),
    ],
)
def test_vertex_backs_off_exponentially_on_retryable_errors(retryable: Exception) -> None:
    client = _Client(*[retryable] * 5, _response('{"duplicate_of": "ok"}'))
    backend, sleeps = _vertex(client)
    result, _ = backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert result.duplicate_of == "ok"
    assert sleeps == [3.0, 6.0, 12.0, 24.0, 48.0]


@pytest.mark.parametrize(
    "permanent",
    [
        TimeoutError("The read operation timed out"),
        ReadTimeout("timed out"),
        ReadTimeout("connection reset while waiting"),
        RuntimeError("network"),
        ValueError("bad config"),
        TypeError("unexpected keyword"),
    ],
)
def test_vertex_does_not_retry_timeouts_or_unlisted_errors(permanent: Exception) -> None:
    client = _Client(permanent)
    backend, sleeps = _vertex(client)
    with pytest.raises(BackendError, match=f"m: {permanent}"):
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert (len(client.calls), sleeps) == (1, [])


def test_vertex_gives_up_after_the_retries() -> None:
    backend, sleeps = _vertex(_Client(*[_ApiError(429)] * 6))
    with pytest.raises(BackendError, match="code 429"):
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert len(sleeps) == 5


def test_vertex_mixed_retryable_errors_share_one_backoff() -> None:
    client = _Client(_ApiError(429), _ApiError(503), _response('{"duplicate_of": "ok"}'))
    backend, sleeps = _vertex(client)
    backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert sleeps == [3.0, 6.0]


def test_vertex_stops_backing_off_when_the_run_stops() -> None:
    backend, sleeps = _vertex(_Client(_ApiError(409)))
    with pytest.raises(BackendError, match="code 409"):
        backend.generate(
            model="m", prompt="p", schema=DuplicateCheck, timeout_s=1, should_stop=lambda: True
        )
    assert sleeps == []


def test_vertex_passes_the_thinking_level() -> None:
    client = _Client(_response('{"duplicate_of": ""}'))
    backend, _ = _vertex(client)
    backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1, thinking="low")
    assert client.calls[0]["config"] == (DuplicateCheck, 1, "low")


class _BadRequest(Exception):
    code = 400


def test_vertex_retries_without_an_unsupported_thinking_level() -> None:
    unsupported = _BadRequest("400 INVALID_ARGUMENT. Thinking level is unsupported: MINIMAL")
    client = _Client(unsupported, _response('{"duplicate_of": "ok"}'))
    backend, sleeps = _vertex(client)
    result, _ = backend.generate(
        model="m", prompt="p", schema=DuplicateCheck, timeout_s=1, thinking="minimal"
    )
    assert result.duplicate_of == "ok"
    assert [call["config"][2] for call in client.calls] == ["minimal", None]
    assert sleeps == []


def test_vertex_other_bad_requests_are_not_retried() -> None:
    client = _Client(_BadRequest("400 INVALID_ARGUMENT. schema"))
    backend, _ = _vertex(client)
    with pytest.raises(BackendError, match="schema"):
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1, thinking="low")
    assert len(client.calls) == 1


def test_vertex_does_not_retry_permanent_errors() -> None:
    backend, sleeps = _vertex(_Client(_ApiError(403)))
    with pytest.raises(BackendError, match="m: code 403"):
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert sleeps == []


@pytest.mark.parametrize("bad", [None, "  ", "not json", '{"other": 1}'])
def test_vertex_retries_empty_or_invalid_output_once(bad: str | None) -> None:
    backend, sleeps = _vertex(_Client(_response(bad), _response('{"duplicate_of": "ok"}')))
    result, usage = backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert result.duplicate_of == "ok"
    assert sleeps == [3.0]
    # The bad answer's tokens count too.
    assert (usage.input_tokens, usage.output_tokens, usage.total_tokens) == (20, 10, 30)


def test_vertex_bad_answer_retry_continues_the_backoff() -> None:
    client = _Client(_ApiError(503), _response(""), _response('{"duplicate_of": "ok"}'))
    backend, sleeps = _vertex(client)
    backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert sleeps == [3.0, 6.0]


def test_vertex_does_not_retry_a_bad_answer_when_the_run_stops() -> None:
    backend, sleeps = _vertex(_Client(_response("")))
    with pytest.raises(BackendError, match="empty response"):
        backend.generate(
            model="m", prompt="p", schema=DuplicateCheck, timeout_s=1, should_stop=lambda: True
        )
    assert sleeps == []


def test_vertex_fails_on_repeated_empty_output() -> None:
    backend, _ = _vertex(_Client(_response(""), _response(None)))
    with pytest.raises(BackendError, match="empty response") as raised:
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert raised.value.usage.total_tokens == 30


def test_vertex_fails_on_repeated_invalid_output() -> None:
    backend, _ = _vertex(_Client(_response("{}"), _response("{}")))
    with pytest.raises(BackendError, match="invalid structured output") as raised:
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert raised.value.usage.total_tokens == 30


def test_vertex_errors_carry_the_usage_of_earlier_answers() -> None:
    backend, _ = _vertex(_Client(_response(""), _ApiError(403)))
    with pytest.raises(BackendError, match="code 403") as raised:
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert raised.value.usage.total_tokens == 15
    backend, _ = _vertex(_Client(_ApiError(403)))
    with pytest.raises(BackendError) as raised:
        backend.generate(model="m", prompt="p", schema=DuplicateCheck, timeout_s=1)
    assert raised.value.usage.total_tokens == 0


def test_vertex_keeps_the_usage_from_before_a_thinking_level_retry() -> None:
    unsupported = _BadRequest("400 INVALID_ARGUMENT. Thinking level is unsupported: MINIMAL")
    client = _Client(_response(""), unsupported, _response('{"duplicate_of": "ok"}'))
    backend, _ = _vertex(client)
    result, usage = backend.generate(
        model="m", prompt="p", schema=DuplicateCheck, timeout_s=1, thinking="minimal"
    )
    assert result.duplicate_of == "ok"
    assert [call["config"][2] for call in client.calls] == ["minimal", "minimal", None]
    assert usage.total_tokens == 30


# ---- agy -------------------------------------------------------------------------------------

ENVELOPE = (
    '{"status": "SUCCESS", "response": "done", "usage": {"input_tokens": 7, '
    '"output_tokens": 3, "thinking_tokens": 1, "cache_read_tokens": 4, "total_tokens": 11}}'
)


def test_parse_envelope() -> None:
    assert parse_envelope(f"log line\n{ENVELOPE}\n") is not None
    assert parse_envelope('{"a": 1}\n{broken\n') == {"a": 1}
    assert parse_envelope('{\n  "a": 2\n}') == {"a": 2}
    assert parse_envelope("[1]") is None
    assert parse_envelope("nothing") is None
    assert parse_envelope('{"a": 1} trailing\n') is None


def test_envelope_usage() -> None:
    usage = envelope_usage(parse_envelope(ENVELOPE) or {}, 2.0)
    assert (usage.input_tokens, usage.output_tokens, usage.thinking_tokens) == (7, 3, 1)
    assert (usage.cached_tokens, usage.total_tokens, usage.seconds) == (4, 11, 2.0)
    assert envelope_usage({"usage": "x"}, 1).total_tokens == 0
    assert envelope_usage({"usage": {"total_tokens": "9"}}, 1).total_tokens == 0


class _Run:
    def __init__(self, outcome: Any) -> None:
        self.outcome = outcome
        self.args: list[Any] = []
        self.kwargs: dict[str, Any] = {}

    def __call__(self, args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        self.args, self.kwargs = args, kwargs
        if isinstance(self.outcome, BaseException):
            raise self.outcome
        return self.outcome


def _done(stdout: str, code: int = 0, stderr: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess([], code, stdout, stderr)


def test_agy_command_and_success(tmp_path: Path) -> None:
    run = _Run(_done(ENVELOPE))
    environ = {"PATH": "/bin", "AWS_SECRET_ACCESS_KEY": "aws"}
    agent = AgyBackend("agy", ["--mode", "accept-edits"], run=run, environ=environ)
    result = agent.run(model="claude", prompt="fix it", timeout_s=300, cwd=tmp_path)
    assert result.ok
    assert result.text == "done"
    assert result.usage.total_tokens == 11
    assert run.args == [
        "agy",
        "-p",
        "fix it",
        "--model",
        "claude",
        "--output-format",
        "json",
        "--print-timeout",
        "300s",
        "--mode",
        "accept-edits",
    ]
    assert run.kwargs["cwd"] == tmp_path
    assert run.kwargs["timeout"] == 360
    assert run.kwargs["env"] == {"PATH": "/bin"}


def test_agy_session_env_drops_credentials() -> None:
    environ = {
        "PATH": "/bin",
        "HOME": "/home/u",
        "GOPATH": "/home/u/go",
        "IN_NIX_SHELL": "impure",
        "TF_ACC": "1",
        "GEMINI_API_KEY": "g",
        "google_api_key": "k",
        "GOOGLE_APPLICATION_CREDENTIALS": "/adc.json",
        "CLOUDSDK_CONFIG": "/home/u/.config/gcloud",
        "AWS_PROFILE": "p",
        "aws_secret_access_key": "aws",
        "ARM_CLIENT_SECRET": "arm",
        "AZURE_CLIENT_ID": "az",
        "TF_VAR_password": "tf",
        "TF_TOKEN_app_terraform_io": "tfc",
        "TF_FILE_HMAC_SECRET_KEY": "hmac",
        "VAULT_ADDR": "v",
        "GITHUB_TOKEN": "gh",
        "GH_TOKEN": "gh",
        "DB_PASSWORD": "pw",
        "OPENAI_API_KEY": "o",
        "SIGNING_PRIVATE_KEY": "sk",
        "SOME_CREDENTIALS_FILE": "/c",
    }
    assert session_env(environ) == {
        "PATH": "/bin",
        "HOME": "/home/u",
        "GOPATH": "/home/u/go",
        "IN_NIX_SHELL": "impure",
        "TF_ACC": "1",
        "GEMINI_API_KEY": "g",
        "google_api_key": "k",
    }


def test_agy_session_env_keeps_the_listed_names() -> None:
    environ = {
        AGENT_ENV_VAR: " aws_profile, GH_TOKEN  ,,",
        "AWS_PROFILE": "p",
        "AWS_SECRET_ACCESS_KEY": "aws",
        "GH_TOKEN": "gh",
        "GITHUB_TOKEN": "gh",
    }
    assert session_env(environ) == {
        AGENT_ENV_VAR: " aws_profile, GH_TOKEN  ,,",
        "AWS_PROFILE": "p",
        "GH_TOKEN": "gh",
    }
    assert session_env({}) == {}


def test_agy_defaults_to_the_process_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "review.backends.agy.os", SimpleNamespace(environ={"HOME": "/h", "GH_TOKEN": "gh"})
    )
    run = _Run(_done(ENVELOPE))
    AgyBackend(run=run).run(model="m", prompt="p", timeout_s=1, cwd=Path())
    assert run.kwargs["env"] == {"HOME": "/h"}


@pytest.mark.parametrize(
    ("outcome", "error"),
    [
        (subprocess.TimeoutExpired("agy", 1), "timed out"),
        (FileNotFoundError("agy not found"), "agy not found"),
        (_done("", 2, "auth failed\n"), "auth failed"),
        (_done("", 3), "exit 3"),
        (_done('{"status": "error", "response": 5}', 1), "status error, exit 1"),
        (_done('{"status": "ERROR", "response": 5}'), "status ERROR, exit 0"),
        (_done('{"status": 1}'), "status 1, exit 0"),
        (
            _done('{"status": "ERROR", "error": " Access requires billing. "}', 3),
            "status ERROR, exit 3: Access requires billing.",
        ),
        (_done('{"status": "ERROR", "error": "  "}', 3), "status ERROR, exit 3"),
    ],
)
def test_agy_failures_never_raise(tmp_path: Path, outcome: Any, error: str) -> None:
    result = AgyBackend(run=_Run(outcome)).run(model="m", prompt="p", timeout_s=1, cwd=tmp_path)
    assert not result.ok
    assert result.error == error
    assert result.text == ""


class _Runs:
    def __init__(self, *outcomes: subprocess.CompletedProcess[str]) -> None:
        self.outcomes = list(outcomes)
        self.count = 0

    def __call__(self, args: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        del args, kwargs
        self.count += 1
        return self.outcomes.pop(0)


THROTTLED = _done('{"status": "ERROR", "error": "429 RESOURCE_EXHAUSTED: quota"}', 1)


def _agy(runs: _Runs) -> tuple[AgyBackend, list[float]]:
    sleeps: list[float] = []
    return AgyBackend(run=runs, sleep=sleeps.append, rand=lambda: 0.0), sleeps


@pytest.mark.parametrize(
    "failed",
    [
        THROTTLED,
        _done("", 1, "HTTP 409 ABORTED\n"),
        _done("", 1, "rate limit reached\n"),
        _done('{"status": "ERROR", "error": "503 UNAVAILABLE: model overloaded"}', 1),
        _done("", 1, "read ECONNRESET\n"),
    ],
)
def test_agy_backs_off_on_retryable_errors(tmp_path: Path, failed: Any) -> None:
    runs = _Runs(failed, failed, _done(ENVELOPE))
    agent, sleeps = _agy(runs)
    result = agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path)
    assert result.ok
    assert sleeps == [3.0, 6.0]


def test_agy_gives_up_after_the_retries(tmp_path: Path) -> None:
    runs = _Runs(*[THROTTLED] * 6)
    agent, sleeps = _agy(runs)
    result = agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path)
    assert not result.ok
    assert "429" in result.error
    assert (runs.count, len(sleeps)) == (6, 5)


def test_agy_adds_up_the_usage_of_every_attempt(tmp_path: Path) -> None:
    spent = _done(
        '{"status": "ERROR", "error": "429 RESOURCE_EXHAUSTED", "usage": {"total_tokens": 4}}', 1
    )
    agent, _ = _agy(_Runs(spent, spent, _done(ENVELOPE)))
    result = agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path)
    assert result.ok
    assert result.text == "done"
    assert result.usage.total_tokens == 19
    aborted = _done('{"status": "ERROR", "error": "session aborted by user"}', 1)
    agent, _ = _agy(_Runs(spent, spent, aborted))
    result = agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path)
    assert not result.ok
    assert result.error == "status ERROR, exit 1: session aborted by user"
    assert result.usage.total_tokens == 8


def test_agy_does_not_retry_other_failures_or_a_stopped_run(tmp_path: Path) -> None:
    aborted = _done('{"status": "ERROR", "error": "session aborted by user"}', 1)
    agent, sleeps = _agy(_Runs(aborted))
    assert not agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path).ok
    agent, stopped_sleeps = _agy(_Runs(THROTTLED))
    result = agent.run(model="m", prompt="p", timeout_s=1, cwd=tmp_path, should_stop=lambda: True)
    assert not result.ok
    assert (sleeps, stopped_sleeps) == ([], [])


# ---- backoff ---------------------------------------------------------------------------------


def test_backoff_delay_doubles_from_three_seconds_with_capped_jitter() -> None:
    assert [backoff.delay_s(n, rand=lambda: 0.0) for n in range(6)] == [3, 6, 12, 24, 48, 60]
    assert backoff.delay_s(0, rand=lambda: 1.0) == 3.75
    assert backoff.delay_s(4, rand=lambda: 1.0) == 60
    assert all(backoff.delay_s(0) >= backoff.MIN_DELAY_S for _ in range(20))


def test_backoff_should_retry() -> None:
    assert backoff.should_retry(0, None)
    assert backoff.should_retry(4, lambda: False)
    assert not backoff.should_retry(5, None)
    assert not backoff.should_retry(0, lambda: True)


@pytest.mark.parametrize(
    ("text", "retryable"),
    [
        ("429 RESOURCE_EXHAUSTED", True),
        ("error 409", True),
        ("status: ABORTED", True),
        ("503 Service Unavailable", True),
        ("UNAVAILABLE", True),
        ("DEADLINE_EXCEEDED", True),
        ("read ECONNRESET", True),
        ("Connection reset by peer", True),
        ("the model is overloaded", True),
        ("Rate limit exceeded", True),
        ("rate-limited", True),
        ("session aborted", False),
        ("resource_exhausted", False),
        ("exit 4290", False),
        ("timed out", False),
        ("403 PERMISSION_DENIED", False),
        ("400 INVALID_ARGUMENT", False),
    ],
)
def test_backoff_detects_retryable_text(text: str, retryable: bool) -> None:
    assert backoff.is_retryable_text(text) is retryable


def test_backoff_retryable_codes() -> None:
    assert all(backoff.is_retryable_code(code) for code in (408, 409, 429, 500, 502, 503, 504))
    assert not any(backoff.is_retryable_code(code) for code in (None, 400, 401, 403, 404, 501))
