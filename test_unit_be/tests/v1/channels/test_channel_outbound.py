"""Channel hook outbound: vault refs, Slack/webhook dispatch, tenant checks."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import httpx
import pytest

from pydantic import ValidationError as PydanticValidationError

from app.common.business_exceptions import NotFoundError
from app.v1.channels.outbound import OutboundResult, post_slack_message, post_webhook
from app.v1.channels.schema import ChannelDeliverRequest, ChannelHookCreate, ChannelHookConfig
from app.v1.channels.services import ChannelService


def _q(row=None, *, count=0, rows=None):
    q = MagicMock()
    q.filter.return_value = q
    q.order_by.return_value = q
    q.limit.return_value = q
    q.first.return_value = row
    q.count.return_value = count
    q.all.return_value = rows if rows is not None else ([row] if row else [])
    q.scalar.return_value = count
    return q


def test_post_slack_message_success():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer xoxb-live"
        return httpx.Response(200, json={"ok": True, "ts": "1.2", "channel": "C1"})

    transport = httpx.MockTransport(handler)
    with httpx.Client(transport=transport) as client:
        result = post_slack_message(
            bot_token="xoxb-live", channel_id="C1", text="hello", client=client
        )
    assert result.status == "sent"
    assert result.target_ref == "C1"


def test_post_slack_message_mock_token_short_circuits():
    result = post_slack_message(bot_token="xoxb-mock-local", channel_id="C1", text="hello")
    assert result.status == "sent"
    assert result.detail["mock"] is True


def test_post_slack_message_api_error():
    transport = httpx.MockTransport(lambda r: httpx.Response(200, json={"ok": False, "error": "channel_not_found"}))
    with httpx.Client(transport=transport) as client:
        result = post_slack_message(bot_token="t", channel_id="C9", text="x", client=client)
    assert result.status == "failed"
    assert result.detail["error"] == "channel_not_found"


def test_post_webhook_success():
    transport = httpx.MockTransport(lambda r: httpx.Response(204))
    with httpx.Client(transport=transport) as client:
        result = post_webhook(url="https://example.com/hook", text="hi", client=client)
    assert result.status == "sent"


def test_channel_hook_config_rejects_raw_token():
    with pytest.raises(PydanticValidationError):
        ChannelHookConfig(bot_token_ref="xoxb-real-token-value")


def test_create_hook_asserts_agent_tenant():
    db = MagicMock()
    db.query.return_value = _q(None)
    with pytest.raises(NotFoundError):
        ChannelService.create(
            db,
            uuid4(),
            uuid4(),
            ChannelHookCreate(name="Desk", agent_id=uuid4(), config=ChannelHookConfig()),
        )


def test_deliver_skips_disabled_hook():
    org, user, hook_id = uuid4(), uuid4(), uuid4()
    hook = SimpleNamespace(
        id=hook_id,
        organization_id=org,
        name="Desk",
        kind="slack",
        enabled=False,
        agent_id=None,
        conversation_id=None,
        config={"bot_token_ref": "slack-bot", "channel_id": "C1"},
        last_delivery_at=None,
        last_delivery_status=None,
        created_by=user,
        created_at=datetime.now(timezone.utc),
        updated_at=datetime.now(timezone.utc),
    )
    db = MagicMock()
    db.query.return_value = _q(hook)
    captured = {}

    def add(row):
        captured["row"] = row
        row.id = 7
        row.created_at = datetime.now(timezone.utc)

    db.add.side_effect = add
    db.refresh.side_effect = lambda row: None

    result = ChannelService.deliver(
        db, org, user, hook_id, ChannelDeliverRequest(text="ping")
    )
    assert result.status == "skipped"
    assert captured["row"].status == "skipped"


def test_deliver_resolves_vault_and_posts():
    org, user, hook_id = uuid4(), uuid4(), uuid4()
    hook = SimpleNamespace(
        id=hook_id,
        organization_id=org,
        name="Desk",
        kind="slack",
        enabled=True,
        agent_id=None,
        conversation_id=None,
        config={"bot_token_ref": "slack-bot", "channel_id": "C1"},
        last_delivery_at=None,
        last_delivery_status=None,
        created_by=user,
        created_at=datetime.now(timezone.utc),
        updated_at=datetime.now(timezone.utc),
    )
    db = MagicMock()
    db.query.return_value = _q(hook)
    db.add.side_effect = lambda row: setattr(row, "id", getattr(row, "id", None) or 11)
    db.refresh.side_effect = lambda row: setattr(
        row, "created_at", getattr(row, "created_at", None) or datetime.now(timezone.utc)
    )

    with patch(
        "app.v1.channels.services.resolve_vault_ref", return_value="xoxb-resolved"
    ), patch(
        "app.v1.channels.services.post_slack_message",
        return_value=OutboundResult(status="sent", target_ref="C1", detail={"ts": "1"}),
    ) as post:
        result = ChannelService.deliver(
            db, org, user, hook_id, ChannelDeliverRequest(text="shipped")
        )
    assert result.status == "sent"
    post.assert_called_once()
    assert post.call_args.kwargs["bot_token"] == "xoxb-resolved"
    assert hook.last_delivery_status == "sent"
