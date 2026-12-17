"""Scripted backends for tests and dry runs. They never touch the network."""

import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from review.backends.base import AgentResult, BackendError, Usage

type Reply = BaseModel | dict[str, Any] | Exception | Callable[[str], BaseModel | dict[str, Any]]

FAKE_USAGE = Usage(input_tokens=100, output_tokens=20, total_tokens=120, seconds=0.01)


@dataclass
class FakeBackend:
    """Answers structured calls from per-schema queues.

    `replies` maps a schema class name (for example "ReviewResult") to the replies for that schema,
    in call order. A reply is an instance, a dict to validate, an exception to raise, or a callable
    that receives the prompt. When a queue runs dry, `default` (per schema name) answers instead,
    so tests only script what they assert on.
    """

    replies: dict[str, list[Reply]] = field(default_factory=dict[str, list[Reply]])
    default: dict[str, Reply] = field(default_factory=dict[str, Reply])
    usage: Usage = FAKE_USAGE
    calls: list[tuple[str, str, str]] = field(default_factory=list[tuple[str, str, str]])
    thinking: list[str | None] = field(default_factory=list[str | None])
    """The thinking level of each call, in call order."""
    stopping: list[bool | None] = field(default_factory=list[bool | None])
    """What `should_stop` answered at each call (None when the caller passed none)."""
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def generate[T: BaseModel](
        self,
        *,
        model: str,
        prompt: str,
        schema: type[T],
        timeout_s: float,
        thinking: str | None = None,
        should_stop: Callable[[], bool] | None = None,
    ) -> tuple[T, Usage]:
        """Pops the next reply for `schema`."""
        del timeout_s
        name = schema.__name__
        stopping = None if should_stop is None else should_stop()
        with self._lock:
            self.calls.append((name, model, prompt))
            self.thinking.append(thinking)
            self.stopping.append(stopping)
            queue = self.replies.get(name)
            if queue:
                reply = queue.pop(0)
            elif name in self.default:
                reply = self.default[name]
            else:
                raise BackendError(f"no scripted reply for {name}")
        if isinstance(reply, Exception):
            raise reply
        if callable(reply):
            reply = reply(prompt)
        if isinstance(reply, dict):
            return schema.model_validate(reply), self.usage
        return schema.model_validate(reply.model_dump()), self.usage


type AgentAction = Callable[[str, Path], AgentResult | None]


@dataclass
class FakeAgent:
    """Runs scripted actions in place of agent sessions.

    Each action receives the prompt and the working directory, may edit files, and returns a result
    (None means success with no text).
    """

    actions: list[AgentAction] = field(default_factory=list[AgentAction])
    usage: Usage = FAKE_USAGE
    prompts: list[str] = field(default_factory=list[str])
    stopping: list[bool | None] = field(default_factory=list[bool | None])
    """What `should_stop` answered at each run (None when the caller passed none)."""

    def run(
        self,
        *,
        model: str,
        prompt: str,
        timeout_s: float,
        cwd: Path,
        should_stop: Callable[[], bool] | None = None,
    ) -> AgentResult:
        """Runs the next action."""
        del model, timeout_s
        self.prompts.append(prompt)
        self.stopping.append(None if should_stop is None else should_stop())
        if not self.actions:
            return AgentResult(ok=False, text="", usage=self.usage, error="no scripted action")
        result = self.actions.pop(0)(prompt, cwd)
        if result is None:
            return AgentResult(ok=True, text="", usage=self.usage)
        return result
