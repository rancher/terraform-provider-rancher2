"""Prompt templates, rendered with string.Template ($name placeholders; $$ for a literal $)."""

from importlib import resources
from string import Template


def names() -> list[str]:
    """Every template name."""
    files = resources.files(__package__).iterdir()
    return sorted(f.name.removesuffix(".md") for f in files if f.name.endswith(".md"))


def render(name: str, **values: str) -> str:
    """Renders prompts/<name>.md.

    The values must match the placeholders exactly: a missing value raises KeyError, and an unused
    one raises ValueError, so a template and its caller can never drift apart silently.
    """
    template = Template(
        resources.files(__package__).joinpath(f"{name}.md").read_text(encoding="utf-8")
    )
    unused = set(values) - set(template.get_identifiers())
    if unused:
        raise ValueError(f"prompt {name!r} has no placeholder for {sorted(unused)}")
    return template.substitute(values)
