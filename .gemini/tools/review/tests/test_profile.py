"""Product context for the rating agents."""

import json
from pathlib import Path

from review.profile import MAX_PROFILE_CHARS, NO_PROFILE, ProductContext

MAP = {
    "provider": {"source": "rancher/file"},
    "resources": {
        "file_local": {"description": "A local file."},
        "file_local_directory": {"description": "A directory."},
    },
    "dataSources": {"file_local": {"description": "Reads a file."}},
    "workflows": {
        "basic": {"description": "Manage a file.", "uses": ["file_local", "data.file_local"]},
        "dir": {"description": "Manage a directory.", "uses": ["file_local_directory"]},
        "release": {"description": "Release.", "uses": []},
    },
}


def _context(tmp_path: Path, profile: str | None = None, data: object = MAP) -> ProductContext:
    map_path = tmp_path / "map.json"
    map_path.write_text(json.dumps(data))
    profile_path = tmp_path / "RISK_PROFILE.md"
    if profile is not None:
        profile_path.write_text(profile)
    return ProductContext(map_path, profile_path, ["internal/", "main.go"])


def test_summary_and_entry_points(tmp_path: Path) -> None:
    context = _context(tmp_path)
    assert context.entry_points() == {
        "file_local": "A local file.",
        "file_local_directory": "A directory.",
        "data.file_local": "Reads a file.",
    }
    assert context.summary().splitlines()[0] == "Terraform provider rancher/file."
    assert "- data.file_local: Reads a file." in context.summary()


def test_summary_without_source_or_map(tmp_path: Path) -> None:
    no_source = _context(tmp_path, data={"resources": {"x": {}}})
    assert no_source.summary() == "Terraform provider.\n- x: "
    missing = ProductContext(tmp_path / "none.json", tmp_path / "none.md", [])
    assert missing.summary() == "No product map is available."
    assert missing.entry_points() == {}
    not_a_dict = _context(tmp_path, data=["x"])
    assert not_a_dict.summary() == "No product map is available."
    odd_sections = _context(tmp_path, data={"resources": [], "provider": "x"})
    assert odd_sections.entry_points() == {}


def test_profile_text_cap_and_fallback(tmp_path: Path) -> None:
    assert _context(tmp_path).profile() == NO_PROFILE
    assert _context(tmp_path, "importance").profile() == "importance"
    long = _context(tmp_path, "x" * (MAX_PROFILE_CHARS + 50)).profile()
    assert len(long) == MAX_PROFILE_CHARS


def test_breadth_of_a_resource_file(tmp_path: Path) -> None:
    breadth = _context(tmp_path).breadth("internal/provider/file_local/resource.go")
    assert breadth.resources == ["file_local"]
    assert not breadth.shared
    assert breadth.stories == ["basic: Manage a file."]
    assert breadth.total_stories == 3
    text = breadth.describe()
    assert text.startswith("Resources: file_local")
    assert "(1 of 3)" in text
    assert "- basic: Manage a file." in text


def test_breadth_of_shared_product_code(tmp_path: Path) -> None:
    breadth = _context(tmp_path).breadth("main.go")
    assert breadth.shared
    assert breadth.resources == ["file_local", "file_local_directory"]
    assert len(breadth.stories) == 2
    assert breadth.describe().startswith("Shared code used by every resource: ")


def test_breadth_of_non_product_code(tmp_path: Path) -> None:
    context = _context(tmp_path)
    for path in ("internal/provider/file_local/resource_test.go", ".github/workflows/x.yml"):
        breadth = context.breadth(path)
        assert breadth.resources == []
        assert "not in product code" in breadth.describe()
    empty = ProductContext(tmp_path / "none.json", tmp_path / "none.md", ["internal/"])
    assert empty.breadth("internal/x.go").resources == []
