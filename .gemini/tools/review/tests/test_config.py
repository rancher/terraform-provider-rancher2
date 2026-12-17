"""Configuration loading."""

import json
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from review.config import DEFAULT_PROJECT, Config, load_config


def test_defaults(tmp_path: Path) -> None:
    config = load_config(tmp_path)
    assert config.repo == tmp_path
    assert config.project == DEFAULT_PROJECT
    assert config.limits.wall_minutes == 45
    assert config.limits.max_rounds == 15
    assert config.gate == ["make test"]
    assert config.rubric is None
    assert config.impact_floor == 10


def test_layers_merge_in_order(tmp_path: Path) -> None:
    (tmp_path / ".gemini").mkdir()
    (tmp_path / ".gemini" / "settings.json").write_text(
        json.dumps({"project": {"productPaths": ["src/"]}})
    )
    (tmp_path / "audit").mkdir()
    (tmp_path / "audit" / "review.json").write_text(
        json.dumps(
            {
                "rubric": "REVIEW_RUBRIC.md",
                "exclude": ["plans/"],
                "context": [".gemini/"],
                "base": "origin/dev",
                "unknown": 1,
            }
        )
    )
    (tmp_path / "audit" / "review.toml").write_text(
        'gate = ["make test", "make lint"]\nbase = "origin/release"\n'
        '[limits]\nworkers = 2\n[test_before]\nmedium = ["make build"]\n'
    )
    config = load_config(tmp_path, {"limits": {"wall_minutes": 5}, "models": {"review": "x"}})
    assert config.product_paths == ["src/"]
    assert config.rubric == Path("audit/REVIEW_RUBRIC.md")
    assert config.exclude == ["plans/"]
    assert config.context == [".gemini/"]
    assert config.base == "origin/release"
    assert config.gate == ["make test", "make lint"]
    assert config.limits.workers == 2
    assert config.limits.wall_minutes == 5
    assert config.limits.max_rounds == 15  # nested defaults survive a partial override
    assert config.models.review == "x"
    assert config.models.verify == "gemini-3.1-pro-preview"
    assert config.test_before == {"medium": ["make build"]}
    assert config.resolve(Path("audit/x")) == tmp_path / "audit" / "x"
    assert config.resolve(Path("/abs")) == Path("/abs")


@pytest.mark.parametrize(
    "settings",
    [
        {"project": {"productPaths": []}},
        {"project": {"productPaths": "src/"}},
        {"project": "x"},
        {},
        ["x"],
    ],
)
def test_settings_without_usable_product_paths_keep_the_default(
    tmp_path: Path, settings: object
) -> None:
    (tmp_path / ".gemini").mkdir()
    (tmp_path / ".gemini" / "settings.json").write_text(json.dumps(settings))
    assert load_config(tmp_path).product_paths == ["internal/", "main.go"]


def test_review_json_ignores_wrong_types(tmp_path: Path) -> None:
    (tmp_path / "audit").mkdir()
    (tmp_path / "audit" / "review.json").write_text(
        json.dumps({"rubric": 3, "exclude": "plans/", "base": None})
    )
    config = load_config(tmp_path)
    assert config.rubric is None
    assert config.exclude == []
    assert config.base == "origin/main"


def test_invalid_values_raise(tmp_path: Path) -> None:
    with pytest.raises(ValidationError):
        load_config(tmp_path, {"limits": {"workers": "many"}})


def test_config_requires_a_repo() -> None:
    with pytest.raises(ValidationError):
        Config.model_validate({})


@pytest.mark.parametrize("name", ["rubric", "risk_profile", "product_map"])
def test_context_files_must_stay_inside_the_repo(tmp_path: Path, name: str) -> None:
    repo = tmp_path / "repo"
    (repo / "audit").mkdir(parents=True)
    outside = tmp_path / "secret.md"
    outside.write_text("secret")
    (repo / "audit" / "link.md").symlink_to(outside)
    (repo / "audit" / "dangling.md").symlink_to(tmp_path / "missing.md")
    for value in (str(outside), "../secret.md", "audit/../../secret.md", "audit/link.md"):
        with pytest.raises(ValidationError, match=f"{name}: .* is outside the repository root"):
            load_config(repo, {name: value})
    with pytest.raises(ValidationError, match="is outside the repository root"):
        load_config(repo, {name: "audit/dangling.md"})
    (repo / "audit" / "inside.md").write_text("ok")
    (repo / "audit" / "inner-link.md").symlink_to(repo / "audit" / "inside.md")
    for value in ("audit/inside.md", "audit/inner-link.md", "audit/missing.md"):
        assert load_config(repo, {name: value}).resolve(Path(value)) == repo / value
    absolute = load_config(repo, {name: str(repo / "audit" / "inside.md")})
    assert getattr(absolute, name) == repo / "audit" / "inside.md"


def test_review_json_rubric_cannot_climb_out_of_audit_to_leave_the_repo(tmp_path: Path) -> None:
    (tmp_path / "audit").mkdir()
    (tmp_path / "audit" / "review.json").write_text(json.dumps({"rubric": "../../x.md"}))
    with pytest.raises(ValidationError, match=re.escape("rubric: audit/../../x.md is outside")):
        load_config(tmp_path)


def test_thinking_defaults_and_partial_overrides(tmp_path: Path) -> None:
    config = load_config(tmp_path)
    assert config.thinking_level("review") == "low"
    assert config.thinking_level("verify") == "medium"
    assert config.thinking_level("not-a-role") is None
    (tmp_path / "audit").mkdir()
    (tmp_path / "audit" / "review.toml").write_text(
        '[thinking]\nverify = " HIGH "\nreview = "default"\n'
    )
    config = load_config(tmp_path)
    assert config.thinking_level("verify") == "high"
    assert config.thinking_level("review") is None
    assert config.thinking_level("rating") == "low"  # not set: keeps its default


@pytest.mark.parametrize(
    ("thinking", "message"),
    [
        ({"fixer": "low"}, "unknown role 'fixer'"),
        ({"review": "huge"}, "'huge' is not one of"),
        ({"review": 3}, "3 is not one of"),
        ("low", "valid dictionary"),
    ],
)
def test_invalid_thinking_is_rejected(tmp_path: Path, thinking: object, message: str) -> None:
    with pytest.raises(ValidationError, match=message):
        load_config(tmp_path, {"thinking": thinking})


def test_review_share_must_be_a_fraction(tmp_path: Path) -> None:
    with pytest.raises(ValidationError):
        load_config(tmp_path, {"limits": {"review_share": 1.5}})
    with pytest.raises(ValidationError):
        load_config(tmp_path, {"limits": {"model_failure_limit": 0}})
