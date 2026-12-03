"""Builtin skills catalog (no DB)."""

from app.v1.skills.builtins import get_builtin, list_builtins
from app.v1.skills.services import SkillService


def test_list_builtins_has_expected_slugs():
    rows = list_builtins()
    slugs = {row["slug"] for row in rows}
    assert "clinic-handoff" in slugs
    assert "task-board" in slugs
    assert all(row["origin"] == "builtin" for row in rows)


def test_get_builtin_and_service_wrapper():
    item = get_builtin("meeting-notes")
    assert item is not None
    assert "Meeting notes" in item["name"]
    assert SkillService.list_builtins()[0]["slug"]


def test_unknown_builtin_is_none():
    assert get_builtin("does-not-exist") is None
