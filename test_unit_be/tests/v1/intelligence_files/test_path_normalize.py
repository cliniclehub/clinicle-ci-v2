"""Intelligence files path helpers."""

from app.v1.intelligence_files.services import _child_path, _normalize_path


def test_normalize_and_child_path():
    assert _normalize_path("") == "/"
    assert _normalize_path("docs") == "/docs"
    assert _normalize_path("/docs/") == "/docs"
    assert _child_path("/", "inbox") == "/inbox"
    assert _child_path("/docs", "a") == "/docs/a"
