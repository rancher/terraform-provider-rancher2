"""Model backends.

- StructuredBackend: one prompt in, one schema-validated object out (Vertex AI). Used by every
  read-only role: reviewers, verifier, dedup, the rating agents and the red check.
- AgentBackend: an agent session that may edit the working tree (agy). Used by the test writer and
  the fixer, so they run under the repository's agent hooks.
"""

from review.backends.base import (
    AgentBackend,
    AgentResult,
    BackendError,
    StructuredBackend,
    Usage,
)

__all__ = ["AgentBackend", "AgentResult", "BackendError", "StructuredBackend", "Usage"]
