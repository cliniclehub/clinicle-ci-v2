from __future__ import annotations

from datetime import datetime, timezone
from typing import List, Optional
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.v1.automation.model import AutomationRun
from app.v1.conversations.model import ConversationMessage
from app.v1.intelligence_insights.model import (
    IntelligenceAlertFiring,
    IntelligenceAlertRule,
    IntelligenceTrace,
    IntelligenceUsageEvent,
)
from app.v1.intelligence_insights.schema import (
    AlertFiringResponse,
    AlertRuleCreate,
    AlertRuleResponse,
    AlertRuleUpdate,
    AnalyticsSummaryResponse,
    TraceResponse,
    UsageEventCreate,
    UsageEventResponse,
    UsageGroupBucket,
    UsageGroupedResponse,
)

class_logger = get_logger(__name__)

METRIC_KEYS = frozenset(
    {
        "usage_count",
        "ask_count",
        "conversation_message_count",
        "automation_run_count",
        "open_alert_rule_count",
    }
)


class InsightsService:
    @staticmethod
    def record_usage(
        db: Session,
        organization_id: UUID,
        payload: UsageEventCreate,
        *,
        actor_user_id: Optional[UUID] = None,
        commit: bool = True,
    ) -> UsageEventResponse:
        row = IntelligenceUsageEvent(
            organization_id=organization_id,
            event_type=payload.event_type,
            resource_type=payload.resource_type,
            resource_id=payload.resource_id,
            actor_user_id=actor_user_id,
            event_metadata=payload.metadata or {},
        )
        db.add(row)
        if commit:
            db.commit()
            db.refresh(row)
        else:
            db.flush()
        return InsightsService._to_usage(row)

    @staticmethod
    def list_usage(db: Session, organization_id: UUID, *, limit: int = 50) -> List[UsageEventResponse]:
        rows = (
            db.query(IntelligenceUsageEvent)
            .filter(IntelligenceUsageEvent.organization_id == organization_id)
            .order_by(IntelligenceUsageEvent.id.desc())
            .limit(max(1, min(limit, 200)))
            .all()
        )
        return [InsightsService._to_usage(row) for row in rows]

    @staticmethod
    def usage_grouped(
        db: Session, organization_id: UUID, *, group_by: str = "event_type", limit: int = 50
    ) -> UsageGroupedResponse:
        key = (group_by or "event_type").strip()
        column_map = {
            "event_type": IntelligenceUsageEvent.event_type,
            "eventType": IntelligenceUsageEvent.event_type,
            "resource_type": IntelligenceUsageEvent.resource_type,
            "resourceType": IntelligenceUsageEvent.resource_type,
        }
        column = column_map.get(key)
        if column is None:
            raise BadRequestError("group_by must be event_type or resource_type")
        rows = (
            db.query(column, func.count(IntelligenceUsageEvent.id))
            .filter(IntelligenceUsageEvent.organization_id == organization_id)
            .group_by(column)
            .order_by(func.count(IntelligenceUsageEvent.id).desc())
            .limit(max(1, min(limit, 100)))
            .all()
        )
        return UsageGroupedResponse(
            group_by="event_type" if "event" in key.lower() else "resource_type",
            buckets=[
                UsageGroupBucket(key=str(name or "unknown"), count=int(count or 0))
                for name, count in rows
            ],
        )

    @staticmethod
    def create_alert(
        db: Session, organization_id: UUID, user_id: UUID, payload: AlertRuleCreate
    ) -> AlertRuleResponse:
        row = IntelligenceAlertRule(
            organization_id=organization_id,
            name=payload.name,
            description=payload.description,
            metric_key=payload.metric_key,
            threshold_value=payload.threshold_value,
            comparison=payload.comparison,
            is_enabled=payload.is_enabled,
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"An alert named '{payload.name}' already exists") from exc
        return InsightsService._to_alert(row)

    @staticmethod
    def list_alerts(db: Session, organization_id: UUID) -> List[AlertRuleResponse]:
        rows = (
            db.query(IntelligenceAlertRule)
            .filter(IntelligenceAlertRule.organization_id == organization_id)
            .order_by(IntelligenceAlertRule.name.asc())
            .all()
        )
        return [InsightsService._to_alert(row) for row in rows]

    @staticmethod
    def update_alert(
        db: Session, organization_id: UUID, alert_id: UUID, payload: AlertRuleUpdate
    ) -> AlertRuleResponse:
        row = InsightsService._get_alert_or_404(db, organization_id, alert_id)
        for field in ("name", "description", "metric_key", "threshold_value", "comparison", "is_enabled"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("An alert with that name already exists") from exc
        return InsightsService._to_alert(row)

    @staticmethod
    def delete_alert(db: Session, organization_id: UUID, alert_id: UUID) -> None:
        row = InsightsService._get_alert_or_404(db, organization_id, alert_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def list_firings(
        db: Session, organization_id: UUID, *, limit: int = 50
    ) -> List[AlertFiringResponse]:
        rows = (
            db.query(IntelligenceAlertFiring)
            .filter(IntelligenceAlertFiring.organization_id == organization_id)
            .order_by(IntelligenceAlertFiring.id.desc())
            .limit(max(1, min(limit, 200)))
            .all()
        )
        return [InsightsService._to_firing(row) for row in rows]

    @staticmethod
    def evaluate_alerts(db: Session, *, organization_id: Optional[UUID] = None) -> dict:
        """Compare enabled rules against live metric values and record firings."""
        method_logger = class_logger.get_method_logger("evaluate_alerts")
        q = db.query(IntelligenceAlertRule).filter(IntelligenceAlertRule.is_enabled.is_(True))
        if organization_id is not None:
            q = q.filter(IntelligenceAlertRule.organization_id == organization_id)
        rules = q.limit(500).all()
        fired = 0
        checked = 0
        now = datetime.now(timezone.utc)
        for rule in rules:
            checked += 1
            try:
                value = InsightsService._metric_value(db, rule.organization_id, rule.metric_key)
                rule.last_metric_value = value
                if InsightsService._threshold_met(value, rule.comparison, rule.threshold_value):
                    # Cooldown: skip re-fire within 15 minutes for the same rule.
                    if rule.last_fired_at and (now - rule.last_fired_at).total_seconds() < 900:
                        continue
                    firing = IntelligenceAlertFiring(
                        organization_id=rule.organization_id,
                        alert_rule_id=rule.id,
                        metric_key=rule.metric_key,
                        metric_value=value,
                        threshold_value=rule.threshold_value,
                        comparison=rule.comparison,
                        detail={"ruleName": rule.name},
                    )
                    db.add(firing)
                    rule.last_fired_at = now
                    rule.fire_count = int(rule.fire_count or 0) + 1
                    InsightsService.record_usage(
                        db,
                        rule.organization_id,
                        UsageEventCreate(
                            event_type="alert.fired",
                            resource_type="alert_rule",
                            resource_id=rule.id,
                            metadata={
                                "metricKey": rule.metric_key,
                                "metricValue": value,
                                "threshold": rule.threshold_value,
                            },
                        ),
                        commit=False,
                    )
                    InsightsService.record_trace(
                        db,
                        rule.organization_id,
                        trace_type="alert.fired",
                        status="fired",
                        resource_type="alert_rule",
                        resource_id=rule.id,
                        detail={"metricValue": value, "threshold": rule.threshold_value},
                        commit=False,
                    )
                    fired += 1
            except Exception as exc:  # noqa: BLE001 — continue across rules
                method_logger.error(
                    "Alert evaluation failed",
                    exc_info=True,
                    extra={"alert_id": str(rule.id), "error": str(exc)},
                )
                db.rollback()
                continue
        db.commit()
        return {"checked": checked, "fired": fired}

    @staticmethod
    def list_traces(db: Session, organization_id: UUID, *, limit: int = 50) -> List[TraceResponse]:
        rows = (
            db.query(IntelligenceTrace)
            .filter(IntelligenceTrace.organization_id == organization_id)
            .order_by(IntelligenceTrace.id.desc())
            .limit(max(1, min(limit, 200)))
            .all()
        )
        return [InsightsService._to_trace(row) for row in rows]

    @staticmethod
    def record_trace(
        db: Session,
        organization_id: UUID,
        *,
        trace_type: str,
        status: str = "ok",
        resource_type: Optional[str] = None,
        resource_id: Optional[UUID] = None,
        detail: Optional[dict] = None,
        commit: bool = True,
    ) -> TraceResponse:
        row = IntelligenceTrace(
            organization_id=organization_id,
            trace_type=trace_type,
            resource_type=resource_type,
            resource_id=resource_id,
            status=status,
            detail=detail or {},
        )
        db.add(row)
        if commit:
            db.commit()
            db.refresh(row)
        else:
            db.flush()
        return InsightsService._to_trace(row)

    @staticmethod
    def analytics_summary(db: Session, organization_id: UUID) -> AnalyticsSummaryResponse:
        usage_count = InsightsService._metric_value(db, organization_id, "usage_count")
        ask_count = InsightsService._metric_value(db, organization_id, "ask_count")
        conversation_message_count = InsightsService._metric_value(
            db, organization_id, "conversation_message_count"
        )
        automation_run_count = InsightsService._metric_value(
            db, organization_id, "automation_run_count"
        )
        open_alert_rule_count = InsightsService._metric_value(
            db, organization_id, "open_alert_rule_count"
        )
        fired_alert_count = (
            db.query(func.count(IntelligenceAlertFiring.id))
            .filter(IntelligenceAlertFiring.organization_id == organization_id)
            .scalar()
            or 0
        )
        recent = (
            db.query(IntelligenceUsageEvent.event_type)
            .filter(IntelligenceUsageEvent.organization_id == organization_id)
            .order_by(IntelligenceUsageEvent.id.desc())
            .limit(10)
            .all()
        )
        return AnalyticsSummaryResponse(
            usage_count=usage_count,
            ask_count=ask_count,
            conversation_message_count=conversation_message_count,
            automation_run_count=automation_run_count,
            open_alert_rule_count=open_alert_rule_count,
            recent_event_types=[row[0] for row in recent],
            fired_alert_count=int(fired_alert_count),
        )

    @staticmethod
    def _metric_value(db: Session, organization_id: UUID, metric_key: str) -> int:
        key = (metric_key or "").strip()
        if key == "usage_count":
            return int(
                db.query(func.count(IntelligenceUsageEvent.id))
                .filter(IntelligenceUsageEvent.organization_id == organization_id)
                .scalar()
                or 0
            )
        if key == "ask_count":
            return int(
                db.query(func.count(IntelligenceUsageEvent.id))
                .filter(
                    IntelligenceUsageEvent.organization_id == organization_id,
                    IntelligenceUsageEvent.event_type == "knowledge_base.ask",
                )
                .scalar()
                or 0
            )
        if key == "conversation_message_count":
            return int(
                db.query(func.count(ConversationMessage.id))
                .filter(ConversationMessage.organization_id == organization_id)
                .scalar()
                or 0
            )
        if key == "automation_run_count":
            return int(
                db.query(func.count(AutomationRun.id))
                .filter(AutomationRun.organization_id == organization_id)
                .scalar()
                or 0
            )
        if key == "open_alert_rule_count":
            return int(
                db.query(func.count(IntelligenceAlertRule.id))
                .filter(
                    IntelligenceAlertRule.organization_id == organization_id,
                    IntelligenceAlertRule.is_enabled.is_(True),
                )
                .scalar()
                or 0
            )
        # Unknown keys: count usage events matching the metric_key as event_type.
        return int(
            db.query(func.count(IntelligenceUsageEvent.id))
            .filter(
                IntelligenceUsageEvent.organization_id == organization_id,
                IntelligenceUsageEvent.event_type == key,
            )
            .scalar()
            or 0
        )

    @staticmethod
    def _threshold_met(value: int, comparison: str, threshold: int) -> bool:
        if comparison == "gte":
            return value >= threshold
        if comparison == "lte":
            return value <= threshold
        if comparison == "eq":
            return value == threshold
        return False

    @staticmethod
    def _get_alert_or_404(db: Session, organization_id: UUID, alert_id: UUID) -> IntelligenceAlertRule:
        row = (
            db.query(IntelligenceAlertRule)
            .filter(
                IntelligenceAlertRule.id == alert_id,
                IntelligenceAlertRule.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Alert rule not found")
        return row

    @staticmethod
    def _to_usage(row: IntelligenceUsageEvent) -> UsageEventResponse:
        return UsageEventResponse(
            id=row.id,
            organization_id=row.organization_id,
            event_type=row.event_type,
            resource_type=row.resource_type,
            resource_id=row.resource_id,
            actor_user_id=row.actor_user_id,
            metadata=row.event_metadata or {},
            created_at=row.created_at,
        )

    @staticmethod
    def _to_alert(row: IntelligenceAlertRule) -> AlertRuleResponse:
        return AlertRuleResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            description=row.description,
            metric_key=row.metric_key,
            threshold_value=row.threshold_value,
            comparison=row.comparison,
            is_enabled=row.is_enabled,
            last_fired_at=getattr(row, "last_fired_at", None),
            last_metric_value=getattr(row, "last_metric_value", None),
            fire_count=int(getattr(row, "fire_count", 0) or 0),
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_firing(row: IntelligenceAlertFiring) -> AlertFiringResponse:
        return AlertFiringResponse(
            id=row.id,
            organization_id=row.organization_id,
            alert_rule_id=row.alert_rule_id,
            metric_key=row.metric_key,
            metric_value=row.metric_value,
            threshold_value=row.threshold_value,
            comparison=row.comparison,
            detail=row.detail or {},
            created_at=row.created_at,
        )

    @staticmethod
    def _to_trace(row: IntelligenceTrace) -> TraceResponse:
        return TraceResponse(
            id=row.id,
            organization_id=row.organization_id,
            trace_type=row.trace_type,
            resource_type=row.resource_type,
            resource_id=row.resource_id,
            status=row.status,
            detail=row.detail or {},
            created_at=row.created_at,
        )
