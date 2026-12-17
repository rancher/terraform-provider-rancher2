"""Configuration: built-in defaults, then the repository's audit files, then command-line overrides.

Repository-local files (outside .gemini, so a sync never overwrites them):

- audit/review.json: the rubric, the paths reviewers must not read (`exclude`) or must not review
  (`context`), and the default base ref. Shared with tools/review.
- audit/review.toml (optional): overrides for any field below, for example the gate commands.
- audit/RISK_PROFILE.md (optional): resource importance and usage estimates for the impact agent.
"""

import json
import tomllib
from pathlib import Path
from typing import Any, Literal, Self, cast

from pydantic import BaseModel, Field, field_validator, model_validator

DEFAULT_PROJECT = "vertex-ai-206179"
CONTEXT_FILES = ("rubric", "risk_profile", "product_map")
"""Config paths whose contents are sent to the models; they must stay inside the repository."""


class Models(BaseModel):
    """Model per role. Vertex roles take Vertex model IDs; agent roles take agy model names.

    Gemini costs less per token here, so the Vertex roles run on Gemini. They are many small
    parallel calls, so they stay on models this project has quota for (Gemini 4 on Vertex returned
    429 or 403 for most of 8 parallel calls). The agent roles run on Claude through agy until
    Gemini 4 Neon answers reliably: on 2026-12-14 it returned 403 for 11 of 12 agy calls. Track it
    with `uv run model-reliability`, which says when Neon has become reliable enough to switch to.
    """

    review: str = "gemini-3.8-flash"
    deep_review: list[str] = Field(default_factory=lambda: ["gemini-3.1-pro-preview"])
    dedup: str = "gemini-3.1-flash-lite"
    verify: str = "gemini-3.1-pro-preview"
    rating: str = "gemini-3.8-flash"
    red_check: str = "gemini-3.8-flash"
    test_writer: str = "claude-sonnet-5-5-high"
    test_writer_retry: str = "claude-opus-5-5-high"
    """Model for the test writer's attempts after the first; empty reuses test_writer."""
    fixer: str = "claude-opus-5-5-high"
    fixer_retry: str = ""
    """Model for the fixer's attempts after the first; empty reuses fixer."""

    def for_attempt(self, role: Literal["test_writer", "fixer"], attempt: int) -> str:
        """The agent model for a role's attempt (counted from 1)."""
        first = self.test_writer if role == "test_writer" else self.fixer
        retry = self.test_writer_retry if role == "test_writer" else self.fixer_retry
        return retry if attempt > 1 and retry else first


class Limits(BaseModel):
    """Budgets and time boxes. Wall clock is the primary limit; rounds are a backstop."""

    wall_minutes: float = 45
    max_rounds: int = 15
    max_tokens: int = 10_000_000
    attempts_per_phase: int = 2
    call_timeout_s: float = 120
    test_writer_timeout_s: float = 300
    fixer_timeout_s: float = 480
    test_timeout_s: float = 900
    gate_timeout_s: float = 1200
    final_gate_reserve_s: float = 300
    workers: int = 8
    max_unit_lines: int = 400
    max_consecutive_errors: int = 8
    model_failure_limit: int = Field(default=3, ge=1)
    """Failures in a row after which a model is not called again in this run."""
    review_share: float = Field(default=0.5, gt=0, le=1)
    """Share of the remaining wall clock a round may spend on review; the rest is kept for
    verifying and rating what was found. Units not reached go to the next round."""


THINKING_LEVELS = frozenset({"default", "minimal", "low", "medium", "high", "xhigh"})
THINKING_ROLES = frozenset({"review", "deep_review", "dedup", "verify", "rating", "red_check"})


def _default_thinking() -> dict[str, str]:
    return {
        "review": "low",
        "deep_review": "low",
        "dedup": "low",
        "verify": "medium",
        "rating": "low",
        "red_check": "low",
    }


class Config(BaseModel):
    """Everything a run needs to know."""

    repo: Path
    project: str = DEFAULT_PROJECT
    location: str = "global"
    base: str = "origin/main"
    models: Models = Field(default_factory=Models)
    limits: Limits = Field(default_factory=Limits)
    thinking: dict[str, str] = Field(default_factory=_default_thinking)
    """Thinking level per Vertex role ("default" leaves the model's own default). Roles not set
    keep their built-in level."""
    gate: list[str] = Field(default_factory=lambda: ["make test"])
    rubric: Path | None = None
    exclude: list[str] = Field(default_factory=list[str])
    context: list[str] = Field(default_factory=list[str])
    skip_review: list[str] = Field(
        default_factory=lambda: [
            "*.lock",
            "*.sum",
            "package-lock.json",
            "rulecheck.baseline.json",
            "product-map/surface.json",
            "product-map/MATRIX.md",
            "docs/**",
        ]
    )
    high_risk: list[str] = Field(
        default_factory=lambda: ["internal/**/*.go", "*.sh", "**/*.sh", ".github/workflows/**"]
    )
    risk_profile: Path = Path("audit/RISK_PROFILE.md")
    product_map: Path = Path("product-map/map.json")
    product_paths: list[str] = Field(default_factory=lambda: ["internal/", "main.go"])
    impact_floor: int = 10
    catastrophic_examples: str = (
        "For a Terraform provider or module that includes destroying, overwriting or corrupting "
        "something the user did not ask to change, corrupting Terraform state, and exposing a "
        "secret."
    )
    test_env: dict[str, str] = Field(default_factory=dict[str, str])
    test_before: dict[str, list[str]] = Field(default_factory=dict[str, list[str]])
    agent_binary: str = "agy"
    agent_args: list[str] = Field(default_factory=lambda: ["--mode", "accept-edits"])
    run_root: Path = Path(".gemini/tmp/review")

    @field_validator("thinking", mode="before")
    @classmethod
    def _merge_thinking(cls, value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        merged = _default_thinking()
        for role, level in cast(dict[Any, Any], value).items():
            if role not in THINKING_ROLES:
                raise ValueError(
                    f"thinking: unknown role {role!r}; use one of {sorted(THINKING_ROLES)}"
                )
            if not isinstance(level, str) or level.strip().lower() not in THINKING_LEVELS:
                raise ValueError(
                    f"thinking.{role}: {level!r} is not one of {sorted(THINKING_LEVELS)}"
                )
            merged[role] = level.strip().lower()
        return merged

    def thinking_level(self, role: str) -> str | None:
        """The thinking level to request for a role, or None to use the model's default."""
        level = self.thinking.get(role, "default")
        return None if level == "default" else level

    def resolve(self, path: Path) -> Path:
        """A config path made absolute against the repository root."""
        return path if path.is_absolute() else self.repo / path

    @model_validator(mode="after")
    def _confine_context_files(self) -> Self:
        """Rejects a rubric, risk profile or product map outside the repository root.

        Their contents go to the review models, so a path must not reach a file elsewhere on the
        machine (by an absolute path, `..`, or a symbolic link, dangling or not). This catches a
        mistaken or copied path. It is not a boundary against a hostile branch: a path inside the
        checkout can still name an untracked secret such as `.env`, and the run executes the
        branch's own gate and tests anyway (see the README's trust model).
        """
        root = self.repo.resolve()
        for name in CONTEXT_FILES:
            value: Path | None = getattr(self, name)
            if value is not None and not self.resolve(value).resolve().is_relative_to(root):
                raise ValueError(f"{name}: {value} is outside the repository root {root}")
        return self


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    merged = dict(base)
    for key, value in override.items():
        current = merged.get(key)
        if isinstance(current, dict) and isinstance(value, dict):
            merged[key] = _deep_merge(current, value)  # pyright: ignore[reportUnknownArgumentType]
        else:
            merged[key] = value
    return merged


def _review_json(repo: Path) -> dict[str, Any]:
    path = repo / "audit" / "review.json"
    if not path.is_file():
        return {}
    data: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    values: dict[str, Any] = {}
    if isinstance(data.get("rubric"), str):
        values["rubric"] = str(Path("audit") / data["rubric"])
    for key in ("exclude", "context"):
        if isinstance(data.get(key), list):
            values[key] = data[key]
    if isinstance(data.get("base"), str):
        values["base"] = data["base"]
    return values


def _settings_json(repo: Path) -> dict[str, Any]:
    """Product paths from .gemini/settings.json (project.productPaths), as the git skill uses."""
    path = repo / ".gemini" / "settings.json"
    if not path.is_file():
        return {}
    data: Any = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        return {}
    project: Any = cast(dict[str, Any], data).get("project")
    if not isinstance(project, dict):
        return {}
    paths: Any = cast(dict[str, Any], project).get("productPaths")
    return {"product_paths": paths} if isinstance(paths, list) and paths else {}


def load_config(repo: Path, overrides: dict[str, Any] | None = None) -> Config:
    """Builds the configuration for a run in `repo`."""
    values: dict[str, Any] = {"repo": repo}
    values = _deep_merge(values, _settings_json(repo))
    values = _deep_merge(values, _review_json(repo))
    toml_path = repo / "audit" / "review.toml"
    if toml_path.is_file():
        values = _deep_merge(values, tomllib.loads(toml_path.read_text(encoding="utf-8")))
    if overrides:
        values = _deep_merge(values, overrides)
    return Config.model_validate(values)
