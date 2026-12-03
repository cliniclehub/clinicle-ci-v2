from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.v1.automation.model import AutomationRun, AutomationSchedule
from app.v1.automation.schema import (
    AutomationRunResponse,
    AutomationScheduleCreate,
    AutomationScheduleResponse,
    AutomationScheduleUpdate,
)

class_logger = get_logger(__name__)

KNOWN_ACTION_TYPES = frozenset({"record_run", "agent_turn", "workflow_run", "webhook_ping"})


def _parse_simple_interval(cron_expression: str) -> timedelta:
    """Support simple forms: every-N-minutes, every-N-hours, or 5-field cron with */N in minute."""
    expr = cron_expression.strip().lower()
    if expr.startswith("every-") and expr.endswith("-minutes"):
        try:
            minutes = int(expr.removeprefix("every-").removesuffix("-minutes"))
            if minutes < 1:
                raise ValueError
            return timedelta(minutes=minutes)
        except ValueError as exc:
            raise BadRequestError("Invalid every-N-minutes expression") from exc
    if expr.startswith("every-") and expr.endswith("-hours"):
        try:
            hours = int(expr.removeprefix("every-").removesuffix("-hours"))
            if hours < 1:
                raise ValueError
            return timedelta(hours=hours)
        except ValueError as exc:
            raise BadRequestError("Invalid every-N-hours expression") from exc
    parts = expr.split()
    if len(parts) == 5 and parts[0].startswith("*/"):
        try:
            minutes = int(parts[0][2:])
            if minutes < 1:
                raise ValueError
            return timedelta(minutes=minutes)
        except ValueError as exc:
            raise BadRequestError("Unsupported cron expression") from exc
    # Default hourly for other 5-field expressions until a full cron parser is added.
    if len(parts) == 5:
        return timedelta(hours=1)
    raise BadRequestError(
        "cron_expression must be every-N-minutes, every-N-hours, or a 5-field cron"
    )


class AutomationService:
    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: UUID, payload: AutomationScheduleCreate
    ) -> AutomationScheduleResponse:
        interval = _parse_simple_interval(payload.cron_expression)
        AutomationService._validate_action(payload.action_type, payload.action_payload or {})
        now = datetime.now(timezone.utc)
        row = AutomationSchedule(
            organization_id=organization_id,
            name=payload.name,
            description=payload.description,
            cron_expression=payload.cron_expression,
            timezone=payload.timezone,
            action_type=payload.action_type,
            action_payload=payload.action_payload or {},
            is_enabled=payload.is_enabled,
            next_run_at=now + interval if payload.is_enabled else None,
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A schedule named '{payload.name}' already exists") from exc
        return AutomationService._to_schedule(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[AutomationScheduleResponse]:
        rows = (
            db.query(AutomationSchedule)
            .filter(AutomationSchedule.organization_id == organization_id)
            .order_by(AutomationSchedule.name.asc())
            .all()
        )
        return [AutomationService._to_schedule(row) for row in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, schedule_id: UUID) -> AutomationScheduleResponse:
        return AutomationService._to_schedule(
            AutomationService._get_or_404(db, organization_id, schedule_id)
        )

    @staticmethod
    def update(
        db: Session, organization_id: UUID, schedule_id: UUID, payload: AutomationScheduleUpdate
    ) -> AutomationScheduleResponse:
        row = AutomationService._get_or_404(db, organization_id, schedule_id)
        if payload.cron_expression is not None:
            _parse_simple_interval(payload.cron_expression)
            row.cron_expression = payload.cron_expression
        for field in ("name", "description", "timezone", "action_type", "action_payload", "is_enabled"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        AutomationService._validate_action(row.action_type, row.action_payload or {})
        if row.is_enabled and row.next_run_at is None:
            row.next_run_at = datetime.now(timezone.utc) + _parse_simple_interval(row.cron_expression)
        if not row.is_enabled:
            row.next_run_at = None
        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A schedule with that name already exists") from exc
        return AutomationService._to_schedule(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, schedule_id: UUID) -> None:
        row = AutomationService._get_or_404(db, organization_id, schedule_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def list_runs(
        db: Session, organization_id: UUID, schedule_id: UUID, *, limit: int = 50
    ) -> List[AutomationRunResponse]:
        AutomationService._get_or_404(db, organization_id, schedule_id)
        rows = (
            db.query(AutomationRun)
            .filter(
                AutomationRun.organization_id == organization_id,
                AutomationRun.schedule_id == schedule_id,
            )
            .order_by(AutomationRun.id.desc())
            .limit(max(1, min(limit, 200)))
            .all()
        )
        return [AutomationService._to_run(row) for row in rows]

    @staticmethod
    def run_now(
        db: Session, organization_id: UUID, schedule_id: UUID
    ) -> AutomationRunResponse:
        schedule = AutomationService._get_or_404(db, organization_id, schedule_id)
        return AutomationService._execute_schedule(
            db, schedule, datetime.now(timezone.utc), advance_next=False
        )

    @staticmethod
    def run_due_schedules(db: Session, *, now: Optional[datetime] = None) -> dict:
        method_logger = class_logger.get_method_logger("run_due_schedules")
        current = now or datetime.now(timezone.utc)
        due = (
            db.query(AutomationSchedule)
            .filter(
                AutomationSchedule.is_enabled.is_(True),
                AutomationSchedule.next_run_at.isnot(None),
                AutomationSchedule.next_run_at <= current,
            )
            .limit(100)
            .all()
        )
        processed = 0
        errors = 0
        for schedule in due:
            try:
                AutomationService._execute_schedule(db, schedule, current, advance_next=True)
                processed += 1
            except Exception as exc:  # noqa: BLE001 — cron must continue across orgs
                errors += 1
                db.rollback()
                method_logger.error(
                    "Automation schedule failed",
                    exc_info=True,
                    extra={"schedule_id": str(schedule.id), "error": str(exc)},
                )
        return {"processed": processed, "errors": errors, "checked": len(due)}

    @staticmethod
    def _execute_schedule(
        db: Session,
        schedule: AutomationSchedule,
        current: datetime,
        *,
        advance_next: bool,
    ) -> AutomationRunResponse:
        started = current
        status = "completed"
        error_message: Optional[str] = None
        summary: Dict[str, Any] = {
            "action_type": schedule.action_type,
            "action_payload": schedule.action_payload or {},
        }
        try:
            result = AutomationService._dispatch_action(db, schedule)
            summary["result"] = result
            if result.get("status") == "failed":
                status = "failed"
                error_message = str(result.get("error") or "action failed")
        except Exception as exc:  # noqa: BLE001 — record failure on the run row
            status = "failed"
            error_message = str(exc)
            summary["result"] = {"status": "failed", "error": error_message}

        finished = datetime.now(timezone.utc)
        run = AutomationRun(
            schedule_id=schedule.id,
            organization_id=schedule.organization_id,
            status=status,
            summary=summary,
            error_message=error_message,
            started_at=started,
            finished_at=finished,
        )
        db.add(run)
        schedule.last_run_at = finished
        if advance_next:
            schedule.next_run_at = finished + _parse_simple_interval(schedule.cron_expression)
        db.commit()
        db.refresh(run)
        return AutomationService._to_run(run)

    @staticmethod
    def _dispatch_action(db: Session, schedule: AutomationSchedule) -> Dict[str, Any]:
        action = (schedule.action_type or "record_run").strip()
        payload = schedule.action_payload or {}

        if action == "record_run":
            return {"status": "completed", "note": "recorded"}

        if action == "agent_turn":
            return AutomationService._run_agent_turn(db, schedule, payload)

        if action == "workflow_run":
            return AutomationService._run_workflow(db, schedule, payload)

        if action == "webhook_ping":
            url = str(payload.get("url") or "").strip()
            if not url:
                raise BadRequestError("webhook_ping requires action_payload.url")
            # Hosted: record intent only (no outbound HTTP from cron without SSRF policy).
            return {
                "status": "completed",
                "note": "webhook_ping recorded (outbound delivery deferred to channels/settings)",
                "url": url[:500],
            }

        return {
            "status": "completed",
            "note": f"unknown action_type '{action}' recorded without side effects",
        }

    @staticmethod
    def _run_agent_turn(
        db: Session, schedule: AutomationSchedule, payload: Dict[str, Any]
    ) -> Dict[str, Any]:
        from app.intelligence_runtime.turn_engine import TurnEngine
        from app.v1.agents.model import Agent

        agent_raw = payload.get("agent_id") or payload.get("agentId")
        if not agent_raw:
            raise BadRequestError("agent_turn requires action_payload.agent_id")
        try:
            agent_id = UUID(str(agent_raw))
        except (TypeError, ValueError) as exc:
            raise BadRequestError("action_payload.agent_id must be a UUID") from exc

        agent = (
            db.query(Agent)
            .filter(Agent.id == agent_id, Agent.organization_id == schedule.organization_id)
            .first()
        )
        if not agent:
            raise NotFoundError("Agent not found for schedule action")

        prompt = str(
            payload.get("prompt")
            or payload.get("message")
            or f"Scheduled automation run: {schedule.name}"
        ).strip()
        if not prompt:
            raise BadRequestError("agent_turn prompt cannot be empty")

        user_id = schedule.created_by
        if not user_id:
            raise BadRequestError("Schedule has no created_by user to own the agent turn")

        turn = TurnEngine.run(
            db,
            organization_id=schedule.organization_id,
            user_id=user_id,
            user_text=prompt,
            agent_id=agent_id,
            knowledge_base_id=agent.knowledge_base_id,
            stream=False,
        )
        assistant = getattr(turn, "assistant_text", None) or ""
        return {
            "status": "completed",
            "agent_id": str(agent_id),
            "assistant_preview": assistant[:800],
            "approval_required": bool(getattr(turn, "approval_required", False)),
            "steps": int(getattr(turn, "steps", 0) or 0),
            "provider": getattr(turn, "provider", None),
        }

    @staticmethod
    def _run_workflow(
        db: Session, schedule: AutomationSchedule, payload: Dict[str, Any]
    ) -> Dict[str, Any]:
        from app.v1.workflows.services import WorkflowService

        workflow_raw = payload.get("workflow_id") or payload.get("workflowId")
        if not workflow_raw:
            raise BadRequestError("workflow_run requires action_payload.workflow_id")
        try:
            workflow_id = UUID(str(workflow_raw))
        except (TypeError, ValueError) as exc:
            raise BadRequestError("action_payload.workflow_id must be a UUID") from exc

        run = WorkflowService.run(db, schedule.organization_id, workflow_id)
        return {
            "status": run.status,
            "workflow_id": str(workflow_id),
            "run_id": run.id,
            "result": run.result,
        }

    @staticmethod
    def _validate_action(action_type: str, payload: Dict[str, Any]) -> None:
        action = (action_type or "").strip()
        if not action:
            raise BadRequestError("action_type is required")
        if action == "agent_turn" and not (payload.get("agent_id") or payload.get("agentId")):
            raise BadRequestError("agent_turn requires action_payload.agent_id")
        if action == "workflow_run" and not (
            payload.get("workflow_id") or payload.get("workflowId")
        ):
            raise BadRequestError("workflow_run requires action_payload.workflow_id")
        if action == "webhook_ping" and not str(payload.get("url") or "").strip():
            raise BadRequestError("webhook_ping requires action_payload.url")

    @staticmethod
    def _get_or_404(db: Session, organization_id: UUID, schedule_id: UUID) -> AutomationSchedule:
        row = (
            db.query(AutomationSchedule)
            .filter(
                AutomationSchedule.id == schedule_id,
                AutomationSchedule.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Automation schedule not found")
        return row

    @staticmethod
    def _to_schedule(row: AutomationSchedule) -> AutomationScheduleResponse:
        return AutomationScheduleResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            description=row.description,
            cron_expression=row.cron_expression,
            timezone=row.timezone,
            action_type=row.action_type,
            action_payload=row.action_payload or {},
            is_enabled=row.is_enabled,
            last_run_at=row.last_run_at,
            next_run_at=row.next_run_at,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_run(row: AutomationRun) -> AutomationRunResponse:
        return AutomationRunResponse(
            id=row.id,
            schedule_id=row.schedule_id,
            organization_id=row.organization_id,
            status=row.status,
            summary=row.summary or {},
            error_message=row.error_message,
            started_at=row.started_at,
            finished_at=row.finished_at,
        )
