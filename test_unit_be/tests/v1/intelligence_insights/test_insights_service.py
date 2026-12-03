"""InsightsService usage recording and analytics summary (mocked DB)."""

from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import MagicMock
from uuid import uuid4

from app.v1.intelligence_insights.model import IntelligenceUsageEvent
from app.v1.intelligence_insights.schema import UsageEventCreate
from app.v1.intelligence_insights.services import InsightsService


def _count_query(*, scalar=0, rows=None):
    query = MagicMock()
    query.filter.return_value = query
    query.order_by.return_value = query
    query.limit.return_value = query
    query.scalar.return_value = scalar
    query.all.return_value = rows if rows is not None else []
    return query


def test_record_usage_scopes_to_organization():
    db = MagicMock()
    org_id = uuid4()
    actor_id = uuid4()
    resource_id = uuid4()

    def refresh(row):
        row.id = 7
        row.created_at = datetime.now(timezone.utc)

    db.refresh.side_effect = refresh
    payload = UsageEventCreate(
        event_type="knowledge_base.ask",
        resource_type="knowledge_base",
        resource_id=resource_id,
        metadata={"citation_count": 2},
    )

    result = InsightsService.record_usage(
        db, org_id, payload, actor_user_id=actor_id
    )

    row = db.add.call_args.args[0]
    assert isinstance(row, IntelligenceUsageEvent)
    assert row.organization_id == org_id
    assert row.event_type == "knowledge_base.ask"
    assert row.event_metadata == {"citation_count": 2}
    assert result.organization_id == org_id
    assert result.metadata == {"citation_count": 2}
    db.commit.assert_called_once()


def test_analytics_summary_counts_org_activity():
    db = MagicMock()
    org_id = uuid4()
    db.query.side_effect = [
        _count_query(scalar=4),
        _count_query(scalar=2),
        _count_query(scalar=6),
        _count_query(scalar=1),
        _count_query(scalar=3),
        _count_query(rows=[("knowledge_base.ask",), ("conversation.message",)]),
    ]

    summary = InsightsService.analytics_summary(db, org_id)

    assert summary.usage_count == 4
    assert summary.ask_count == 2
    assert summary.conversation_message_count == 6
    assert summary.automation_run_count == 1
    assert summary.open_alert_rule_count == 3
    assert summary.recent_event_types == [
        "knowledge_base.ask",
        "conversation.message",
    ]
