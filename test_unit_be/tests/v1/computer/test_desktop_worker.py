"""Hosted desktop computer-use worker (session control + evidence)."""

from __future__ import annotations

import os
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest

from app.common.business_exceptions import BadRequestError
from app.intelligence_runtime.desktop.worker import (
    DesktopEngineUnavailable,
    desktop_registry,
    placeholder_png,
)
from app.v1.computer.schema import SessionActionRequest, SessionStartRequest
from app.v1.computer.services import ComputerSessionService


@pytest.fixture(autouse=True)
def _desktop_env(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_DESKTOP_ENABLED", "true")
    desktop_registry.stop_all()
    yield
    desktop_registry.stop_all()


def test_placeholder_png_is_valid_signature():
    data = placeholder_png()
    assert data.startswith(b"\x89PNG\r\n\x1a\n")


def test_desktop_start_requires_flag(monkeypatch):
    monkeypatch.setenv("INTELLIGENCE_DESKTOP_ENABLED", "false")
    with pytest.raises(DesktopEngineUnavailable):
        desktop_registry.start(uuid4(), uuid4())


def test_desktop_hold_blocks_actions():
    session_id = uuid4()
    org = uuid4()
    desktop_registry.start(session_id, org, max_actions=10)
    desktop_registry.hold(session_id)
    with pytest.raises(BadRequestError, match="held"):
        desktop_registry.execute(session_id, "click", {"x": 10, "y": 20})
    desktop_registry.release(session_id)
    result = desktop_registry.execute(session_id, "get_screen_size", {})
    assert result["width"] == 1280


def test_computer_session_start_and_screenshot():
    org = uuid4()
    session_id = uuid4()
    row = SimpleNamespace(
        id=session_id,
        organization_id=org,
        session_type="computer",
        status="idle",
        profile_id=None,
        engine="none",
        step_count=0,
        started_at=None,
        stopped_at=None,
        last_error=None,
        last_action_at=None,
        current_url=None,
        current_title=None,
        session_metadata={},
        agent_id=None,
        label="Desk",
        created_by=None,
        created_at=None,
        updated_at=None,
    )
    db = MagicMock()
    with patch.object(ComputerSessionService, "_get", return_value=row), patch.object(
        ComputerSessionService, "_desktop_max_actions", return_value=20
    ), patch.object(ComputerSessionService, "_to", side_effect=lambda r: r):
        started = ComputerSessionService.start(db, org, session_id, SessionStartRequest())
        assert started.status == "running"
        assert started.engine == "hosted_desktop"

    with patch.object(ComputerSessionService, "_get", return_value=row), patch.object(
        ComputerSessionService, "_store_artifact", return_value=SimpleNamespace(id=uuid4(), size_bytes=10)
    ):
        row.status = "running"
        result = ComputerSessionService.execute_action(
            db, org, session_id, SessionActionRequest(action="screenshot", args={})
        )
        assert result["ok"] is True
        assert "artifactId" in result
