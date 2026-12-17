"""Prompt templates and rendering."""

import pytest

from review import prompts

PLACEHOLDERS = {
    "dedup": {"candidates", "finding"},
    "degree": {"catastrophic_examples", "finding", "product"},
    "fixer": {"commands", "finding", "output", "previous", "test"},
    "impact": {"breadth", "finding", "product", "profile"},
    "red_check": {"finding", "output", "test"},
    "review": {"context", "diff_section", "end", "path", "rubric", "start"},
    "risk": {"finding", "product"},
    "test_writer": {"before_hint", "finding"},
    "verify": {"context", "finding"},
}


def test_every_template_is_known() -> None:
    assert prompts.names() == sorted(PLACEHOLDERS)


@pytest.mark.parametrize("name", sorted(PLACEHOLDERS))
def test_template_renders_with_exactly_its_placeholders(name: str) -> None:
    values = {key: f"<{key} value>" for key in PLACEHOLDERS[name]}
    text = prompts.render(name, **values)
    for value in values.values():
        assert value in text


@pytest.mark.parametrize("name", sorted(PLACEHOLDERS))
def test_missing_value_raises(name: str) -> None:
    values = {key: "x" for key in sorted(PLACEHOLDERS[name])[1:]}
    with pytest.raises(KeyError):
        prompts.render(name, **values)


def test_unused_value_raises() -> None:
    with pytest.raises(ValueError, match=r"prompt 'risk' has no placeholder for \['extra'\]"):
        prompts.render("risk", finding="f", product="p", extra="e")


def test_values_are_not_re_expanded() -> None:
    text = prompts.render("risk", finding="costs $5 and ${product}", product="P")
    assert "costs $5 and ${product}" in text


def test_unknown_template() -> None:
    with pytest.raises(FileNotFoundError):
        prompts.render("nope")
