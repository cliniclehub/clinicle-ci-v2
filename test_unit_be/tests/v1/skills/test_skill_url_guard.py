"""Skill URL import host guards (no network)."""

from unittest.mock import MagicMock

import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.skills.services import SkillService


def test_import_from_url_rejects_http():
    with pytest.raises(BadRequestError, match="https"):
        SkillService.import_from_url(MagicMock(), MagicMock(), None, "http://example.com/x.md")


def test_import_from_url_rejects_localhost():
    with pytest.raises(BadRequestError, match="not allowed"):
        SkillService.import_from_url(MagicMock(), MagicMock(), None, "https://localhost/skill.md")


def test_import_from_url_rejects_private_ip():
    with pytest.raises(BadRequestError, match="not allowed"):
        SkillService.import_from_url(MagicMock(), MagicMock(), None, "https://192.168.1.10/skill.md")
