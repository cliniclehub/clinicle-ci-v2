"""Usage webhook outbound delivery from Intelligence Settings."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

import pytest

from app.common.business_exceptions import BadRequestError
from app.v1.intelligence_settings.schema import UsageHooks, UsageSummaryResponse
from app.v1.intelligence_settings.services import IntelligenceSettingsService


def test_deliver_requires_url():
    db = MagicMock()
    org = uuid4()
    with patch.object(IntelligenceSettingsService, "_get_row", return_value=None):
        with pytest.raises(BadRequestError, match="webhook URL"):
            IntelligenceSettingsService.deliver_usage_webhook(db, org)


def test_deliver_dry_run(monkeypatch):
    org = uuid4()
    row = SimpleNamespace(
        usage_hooks={
            "trackUsage": True,
            "webhookUrl": "https://hooks.example.com/usage",
            "webhookSecretRef": None,
        },
        vault={"secrets": []},
    )
    db = MagicMock()
    summary = UsageSummaryResponse(
        window_days=30,
        total_events=3,
        by_event_type={"turn": 3},
        monthly_budget_usd=None,
        alert_threshold_pct=80,
        track_usage=True,
    )
    with patch.object(IntelligenceSettingsService, "_get_row", return_value=row), patch.object(
        IntelligenceSettingsService, "usage_summary", return_value=summary
    ):
        result = IntelligenceSettingsService.deliver_usage_webhook(db, org, dry_run=True)
    assert result["status"] == "dry_run"
    assert result["body"]["usage"]["totalEvents"] == 3


def test_deliver_posts_with_secret(monkeypatch):
    org = uuid4()
    row = SimpleNamespace(
        usage_hooks={
            "trackUsage": True,
            "webhookUrl": "https://hooks.example.com/usage",
            "webhookSecretRef": "usage-secret",
        },
        vault={
            "secrets": [
                {"ref": "usage-secret", "source": "env", "locator": "USAGE_HOOK_SECRET", "kind": "webhook", "label": "Usage"}
            ]
        },
    )
    monkeypatch.setenv("USAGE_HOOK_SECRET", "super-secret")
    db = MagicMock()
    summary = UsageSummaryResponse(
        window_days=30,
        total_events=1,
        by_event_type={"turn": 1},
        monthly_budget_usd=100.0,
        alert_threshold_pct=80,
        track_usage=True,
    )

    class FakeResponse:
        status_code = 204

    class FakeClient:
        def __init__(self, *a, **k):
            self.posts = []

        def post(self, url, headers=None, json=None):
            self.posts.append({"url": url, "headers": headers, "json": json})
            return FakeResponse()

        def close(self):
            pass

    client = FakeClient()
    with patch.object(IntelligenceSettingsService, "_get_row", return_value=row), patch.object(
        IntelligenceSettingsService, "usage_summary", return_value=summary
    ):
        result = IntelligenceSettingsService.deliver_usage_webhook(db, org, client=client)

    assert result["status"] == "sent"
    assert client.posts[0]["headers"]["X-Webhook-Secret"] == "super-secret"
    assert client.posts[0]["json"]["organizationId"] == str(org)
