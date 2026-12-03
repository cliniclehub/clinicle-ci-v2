"""Audit trail and runs ledger for the Bot Builder engines."""

from __future__ import annotations

from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.v1.bot_builder.engine_schema import AuditResponse, RunResponse
from app.v1.bot_builder.model import BotBuilderAuditEvent, BotBuilderRun

_SENSITIVE_KEYS = ("password", "secret", "token", "credential", "authorization", "apikey", "api_key")
_MAX_LIMIT = 500


def scrub(detail: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Audit detail holds ids, counts, hashes and reasons only; sensitive keys are masked."""
    out: Dict[str, Any] = {}
    for key, value in (detail or {}).items():
        if any(hint in key.lower() for hint in _SENSITIVE_KEYS):
            out[key] = "[redacted]"
        elif isinstance(value, dict):
            out[key] = scrub(value)
        else:
            out[key] = value
    return out


def _clamp(limit: int) -> int:
    return min(max(limit, 1), _MAX_LIMIT)


class BuilderAuditService:
    @staticmethod
    def record(
        db: Session,
        organization_id: UUID,
        actor_id: Optional[UUID],
        action: str,
        target_kind: str,
        target_id: Any,
        *,
        outcome: str = "allowed",
        detail: Optional[Dict[str, Any]] = None,
        commit: bool = False,
    ) -> None:
        """Adds an audit row to the caller's transaction (``commit=True`` for denied/standalone rows)."""
        db.add(
            BotBuilderAuditEvent(
                organization_id=organization_id,
                actor_id=actor_id,
                action=action,
                target_kind=target_kind,
                target_id=str(target_id)[:64],
                outcome=outcome,
                detail=scrub(detail),
            )
        )
        if commit:
            db.commit()

    @staticmethod
    def list(
        db: Session,
        organization_id: UUID,
        *,
        target_kind: Optional[str] = None,
        target_id: Optional[str] = None,
        action: Optional[str] = None,
        limit: int = 100,
        before: Optional[int] = None,
    ) -> List[AuditResponse]:
        query = db.query(BotBuilderAuditEvent).filter(BotBuilderAuditEvent.organization_id == organization_id)
        if target_kind:
            query = query.filter(BotBuilderAuditEvent.target_kind == target_kind)
        if target_id:
            query = query.filter(BotBuilderAuditEvent.target_id == target_id)
        if action:
            query = query.filter(BotBuilderAuditEvent.action == action)
        if before:
            query = query.filter(BotBuilderAuditEvent.id < before)
        rows = query.order_by(BotBuilderAuditEvent.id.desc()).limit(_clamp(limit)).all()
        return [AuditResponse.model_validate(r) for r in rows]


class BuilderRunService:
    @staticmethod
    def record(
        db: Session,
        organization_id: UUID,
        actor_id: Optional[UUID],
        run_kind: str,
        target_kind: str,
        target_id: Any,
        *,
        status: str = "succeeded",
        summary: Optional[Dict[str, Any]] = None,
        duration_ms: Optional[int] = None,
    ) -> None:
        db.add(
            BotBuilderRun(
                organization_id=organization_id,
                run_kind=run_kind,
                status=status,
                target_kind=target_kind,
                target_id=str(target_id)[:64],
                summary=scrub(summary),
                duration_ms=duration_ms,
                created_by=actor_id,
            )
        )

    @staticmethod
    def list(
        db: Session,
        organization_id: UUID,
        *,
        run_kind: Optional[str] = None,
        status: Optional[str] = None,
        limit: int = 100,
        before: Optional[int] = None,
    ) -> List[RunResponse]:
        query = db.query(BotBuilderRun).filter(BotBuilderRun.organization_id == organization_id)
        if run_kind:
            query = query.filter(BotBuilderRun.run_kind == run_kind)
        if status:
            query = query.filter(BotBuilderRun.status == status)
        if before:
            query = query.filter(BotBuilderRun.id < before)
        rows = query.order_by(BotBuilderRun.id.desc()).limit(_clamp(limit)).all()
        return [RunResponse.model_validate(r) for r in rows]
