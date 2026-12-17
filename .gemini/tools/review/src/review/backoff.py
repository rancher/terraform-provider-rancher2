"""Exponential backoff for retryable errors from remote model APIs (Vertex AI and agy sessions).

Every retryable error is retried after 3, 6, 12, 24 and 48 seconds, each with up to 25% jitter
added (never below the 3-second minimum) and capped at 60 seconds. A run whose budget or wall
clock is spent stops retrying at once. Anything not listed here fails fast.

Google can place the account on a degraded service with model restrictions, which answers with
429 (RESOURCE_EXHAUSTED) or 409 (ABORTED); those are retryable like any transient failure.
"""

import random
import re
from collections.abc import Callable

RETRYABLE_STATUS_CODES = frozenset({408, 409, 429, 500, 502, 503, 504})
"""HTTP statuses that are retried: timeouts, conflicts and throttling, and server errors."""

RETRYABLE_STATUS_NAMES = ("RESOURCE_EXHAUSTED", "ABORTED", "UNAVAILABLE", "DEADLINE_EXCEEDED")
"""Google API status names that are retried. They match only in capitals."""

RETRYABLE_NETWORK_ERRORS = (
    "ECONNRESET",
    "ECONNREFUSED",
    "ECONNABORTED",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "connection reset",
    "connection refused",
    "connection aborted",
    "socket hang up",
    "temporary failure in name resolution",
)
"""Transport failures that are retried (matched case-insensitively)."""

RETRYABLE_PHRASES = ("rate limit", "rate-limit", "ratelimit", "overloaded", "try again later")
"""Phrases that mark a message as retryable (matched case-insensitively)."""

RETRYABLE_EXCEPTIONS = (
    "ConnectionError",
    "ConnectError",
    "ReadError",
    "WriteError",
    "RemoteProtocolError",
)
"""Transport exception classes that are retried, matched by name anywhere in the class hierarchy:
the builtin ConnectionError family (and requests' ConnectionError), and the httpx connection, read,
write and protocol errors. Names are used so no HTTP client has to be imported here."""

NEVER_RETRIED_EXCEPTIONS = ("TimeoutError", "TimeoutException", "Timeout")
"""Timeouts (builtin, httpx and requests), matched the same way. A call that ran out its time box
fails at once, whatever its message says, so one slow call cannot use up the run's budget."""

MIN_DELAY_S = 3.0
MAX_DELAY_S = 60.0
MAX_RETRIES = 5
JITTER = 0.25

_RETRYABLE_TEXT = re.compile(
    "|".join(
        [
            r"\b(?:" + "|".join(str(code) for code in sorted(RETRYABLE_STATUS_CODES)) + r")\b",
            r"(?-i:\b(?:" + "|".join(RETRYABLE_STATUS_NAMES) + r")\b)",
            *(re.escape(text) for text in (*RETRYABLE_NETWORK_ERRORS, *RETRYABLE_PHRASES)),
        ]
    ),
    re.IGNORECASE,
)
"""Status names match only in capitals, so a message such as "session aborted" is not retried."""


def delay_s(retry: int, rand: Callable[[], float] = random.random) -> float:
    """The wait before retry `retry` (0 for the first retry)."""
    base = MIN_DELAY_S * 2**retry
    return min(MAX_DELAY_S, base * (1 + JITTER * rand()))


def is_retryable_code(code: int | None) -> bool:
    """Whether an HTTP status is retryable."""
    return code in RETRYABLE_STATUS_CODES


def is_retryable_text(text: str) -> bool:
    """Whether an error message reports a retryable failure (for errors without a status code)."""
    return _RETRYABLE_TEXT.search(text) is not None


def is_retryable_exception(err: BaseException) -> bool:
    """Whether an error without a status code is retryable.

    A timeout never is. Otherwise the error must be one of RETRYABLE_EXCEPTIONS, or its message
    must report a retryable failure. Anything else, such as a programming error, fails fast.
    """
    names = {cls.__name__ for cls in type(err).__mro__}
    if not names.isdisjoint(NEVER_RETRIED_EXCEPTIONS):
        return False
    return not names.isdisjoint(RETRYABLE_EXCEPTIONS) or is_retryable_text(str(err))


def should_retry(retry: int, should_stop: Callable[[], bool] | None) -> bool:
    """Whether retry `retry` may run: retries are left and the run is not stopping."""
    return retry < MAX_RETRIES and not (should_stop is not None and should_stop())
