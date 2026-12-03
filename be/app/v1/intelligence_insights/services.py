from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import ConflictError, NotFoundError
from app.v1.automation.model import AutomationRun
from app.v1.conversations.model import ConversationMessage
from app.v1.intelligence_insights.model import (
    IntelligenceAlertRule,
    IntelligenceTrace,
    IntelligenceUsageEvent,
)
from app.v1.intelligence_insights.schema import (
    AlertRuleCreate,
    AlertRuleResponse,
    AlertRuleUpdate,
    AnalyticsSummaryResponse,
    TraceResponse,
    UsageEventCreate,
    UsageEventResponse,
)

class_logger = get_logger(__name__)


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
        usage_count = (
            db.query(func.count(IntelligenceUsageEvent.id))
            .filter(IntelligenceUsageEvent.organization_id == organization_id)
            .scalar()
            or 0
        )
        ask_count = (
            db.query(func.count(IntelligenceUsageEvent.id))
            .filter(
                IntelligenceUsageEvent.organization_id == organization_id,
                IntelligenceUsageEvent.event_type == "knowledge_base.ask",
            )
            .scalar()
            or 0
        )
        conversation_message_count = (
            db.query(func.count(ConversationMessage.id))
            .filter(ConversationMessage.organization_id == organization_id)
            .scalar()
            or 0
        )
        automation_run_count = (
            db.query(func.count(AutomationRun.id))
            .filter(AutomationRun.organization_id == organization_id)
            .scalar()
            or 0
        )
        open_alert_rule_count = (
            db.query(func.count(IntelligenceAlertRule.id))
            .filter(
                IntelligenceAlertRule.organization_id == organization_id,
                IntelligenceAlertRule.is_enabled.is_(True),
            )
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
        )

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
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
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
