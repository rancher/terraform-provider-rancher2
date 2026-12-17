"""Product context for the rating agents: the product map (breadth) and risk profile (importance).

Breadth is computed here, deterministically: which resources a file belongs to and which user
stories (product map workflows) use them. Importance and usage share are product decisions, so they
come from the repository's risk profile rather than from a model's guess.
"""

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from review.slicer import is_test_path

MAX_PROFILE_CHARS = 8000
"""The profile goes into every impact prompt; longer profiles are cut to keep calls small."""

NO_PROFILE = (
    "No risk profile exists for this repository. Estimate from the product description and the "
    "user stories only, and say so in the rationale."
)


@dataclass(frozen=True)
class Breadth:
    """The resources and user stories a file belongs to."""

    resources: list[str] = field(default_factory=list[str])
    stories: list[str] = field(default_factory=list[str])
    total_stories: int = 0
    shared: bool = False

    def describe(self) -> str:
        """Breadth as prompt text."""
        if not self.resources:
            return (
                "The defect is not in product code (it is in tooling, CI, tests or docs), so "
                "provider users are affected only indirectly, if at all."
            )
        lines = [
            ("Shared code used by every resource: " if self.shared else "Resources: ")
            + ", ".join(self.resources),
            f"User stories that use these resources ({len(self.stories)} of {self.total_stories}):",
        ]
        lines.extend(f"- {story}" for story in self.stories)
        return "\n".join(lines)


class ProductContext:
    """Reads the product map and the risk profile once per run."""

    def __init__(self, map_path: Path, profile_path: Path, product_paths: list[str]) -> None:
        self._product_paths = product_paths
        self._map: dict[str, Any] = {}
        if map_path.is_file():
            loaded = json.loads(map_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                self._map = loaded  # pyright: ignore[reportUnknownVariableType]
        self._profile = ""
        if profile_path.is_file():
            self._profile = profile_path.read_text(encoding="utf-8")[:MAX_PROFILE_CHARS]

    def _section(self, key: str) -> dict[str, dict[str, Any]]:
        value = self._map.get(key)
        return value if isinstance(value, dict) else {}  # pyright: ignore[reportUnknownVariableType]

    def entry_points(self) -> dict[str, str]:
        """Resource and data source names (data sources prefixed "data.") with descriptions."""
        points = {
            name: str(spec.get("description", ""))
            for name, spec in self._section("resources").items()
        }
        for name, spec in self._section("dataSources").items():
            points[f"data.{name}"] = str(spec.get("description", ""))
        return points

    def summary(self) -> str:
        """The product described by its entry points, for every rating prompt."""
        provider = self._map.get("provider")
        source = provider.get("source", "") if isinstance(provider, dict) else ""  # pyright: ignore[reportUnknownMemberType, reportUnknownVariableType]
        points = self.entry_points()
        if not points:
            return "No product map is available."
        header = f"Terraform provider {source}." if source else "Terraform provider."
        return "\n".join([header, *(f"- {name}: {desc}" for name, desc in points.items())])

    def profile(self) -> str:
        """The risk profile text, or a note that there is none."""
        return self._profile or NO_PROFILE

    def breadth(self, path: str) -> Breadth:
        """Which resources and user stories the file at `path` belongs to.

        A path segment named after a resource (for example internal/provider/file_local/...) ties
        the file to that resource and its data source. Other non-test code under the product paths
        is shared by every resource; anything else is not product code.
        """
        resources = set(self._section("resources")) | set(self._section("dataSources"))
        if not resources or is_test_path(path):
            return Breadth()
        if not any(path == root or path.startswith(root) for root in self._product_paths):
            return Breadth()
        matched = sorted(set(path.split("/")) & resources)
        shared = not matched
        names = sorted(resources) if shared else matched
        uses = {*names, *(f"data.{name}" for name in names)}
        workflows = self._section("workflows")
        stories = [
            f"{wid}: {spec.get('description', '')}"
            for wid, spec in workflows.items()
            if uses & set(spec.get("uses", []))
        ]
        return Breadth(
            resources=names, stories=stories, total_stories=len(workflows), shared=shared
        )
