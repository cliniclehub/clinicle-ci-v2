"""Bot Builder webhook tool execution."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import httpx
import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.bot_builder.bot_services import ToolService
from app.v1.bot_builder.engine_schema import ToolExecuteRequest


def _tool(**overrides):
    base = dict(
        id=uuid4(),
        organization_id=uuid4(),
        name="Pager",
        description="",
        kind="webhook",
        url="https://hooks.example.com/pager",
        signing_secret_ref=None,
        status="active",
        created_at=None,
        updated_at=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


def test_execute_rejects_follow_up():
    db = MagicMock()
    tool = _tool(kind="follow_up", url=None)
    with patch.object(ToolService, "_get", return_value=tool):
        with pytest.raises(BadRequestError, match="webhook"):
            ToolService.execute(db, uuid4(), uuid4(), tool.id, ToolExecuteRequest(title="x"))


def test_execute_dry_run():
    db = MagicMock()
    tool = _tool()
    with patch.object(ToolService, "_get", return_value=tool), patch(
        "app.v1.bot_builder.bot_services.BuilderAuditService.record", staticmethod(lambda *a, **k: None)
    ), patch(
        "app.v1.bot_builder.bot_services.BuilderRunService.record", staticmethod(lambda *a, **k: None)
    ):
        result = ToolService.execute(
            db, uuid4(), uuid4(), tool.id, ToolExecuteRequest(title="Dry", dry_run=True)
        )
    assert result.status == "dry_run"


def test_execute_posts_webhook():
    db = MagicMock()
    tool = _tool()

    def handler(request: httpx.Request) -> httpx.Response:
        assert b"Manual" in request.content or b"title" in request.content
        return httpx.Response(200, json={"ok": True})

    transport = httpx.MockTransport(handler)
    with httpx.Client(transport=transport) as client, patch.object(
        ToolService, "_get", return_value=tool
    ), patch(
        "app.v1.bot_builder.bot_services.BuilderAuditService.record", staticmethod(lambda *a, **k: None)
    ), patch(
        "app.v1.bot_builder.bot_services.BuilderRunService.record", staticmethod(lambda *a, **k: None)
    ):
        result = ToolService.execute(
            db,
            uuid4(),
            uuid4(),
            tool.id,
            ToolExecuteRequest(title="Manual", detail="from test"),
            client=client,
        )
    assert result.status == "sent"
    assert result.http_status == 200
