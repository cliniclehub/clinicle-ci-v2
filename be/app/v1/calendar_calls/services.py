from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.agents.model import Agent
from app.v1.calendar_calls.model import CalendarCall
from app.v1.calendar_calls.schema import CalendarCallCreate, CalendarCallResponse, CalendarCallUpdate
from app.v1.conversations.model import Conversation

_TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


class CalendarCallService:
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[CalendarCallResponse]:
        rows = (
            db.query(CalendarCall)
            .filter(CalendarCall.organization_id == organization_id)
            .order_by(CalendarCall.created_at.desc())
            .all()
        )
        return [CalendarCallService._to(r) for r in rows]

    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: Optional[UUID], payload: CalendarCallCreate
    ) -> CalendarCallResponse:
        bot_ids = CalendarCallService._validate_bots(db, organization_id, payload.bot_ids)
        schedule = CalendarCallService._clean_schedule(payload.schedule)
        row = CalendarCall(
            organization_id=organization_id,
            name=payload.name,
            description=(payload.description or "")[:20000],
            bot_ids=[str(b) for b in bot_ids],
            schedule=schedule,
            duration_minutes=payload.duration_minutes,
            attachments=payload.attachments or [],
            next_run_at=CalendarCallService._next_run(schedule),
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return CalendarCallService._to(row)

    @staticmethod
    def update(
        db: Session, organization_id: UUID, call_id: UUID, payload: CalendarCallUpdate
    ) -> CalendarCallResponse:
        row = CalendarCallService._get(db, organization_id, call_id)
        if payload.name is not None:
            row.name = payload.name.strip()[:120]
        if payload.description is not None:
            row.description = payload.description[:20000]
        if payload.bot_ids is not None:
            bots = CalendarCallService._validate_bots(db, organization_id, payload.bot_ids)
            row.bot_ids = [str(b) for b in bots]
            # Changing roster clears room so join recreates with new participants
            row.room_id = None
        if payload.schedule is not None:
            row.schedule = CalendarCallService._clean_schedule(payload.schedule)
            row.next_run_at = CalendarCallService._next_run(row.schedule)
        if payload.duration_minutes is not None:
            row.duration_minutes = payload.duration_minutes
        if payload.attachments is not None:
            row.attachments = payload.attachments
        db.commit()
        db.refresh(row)
        return CalendarCallService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, call_id: UUID) -> None:
        row = CalendarCallService._get(db, organization_id, call_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def join_room(
        db: Session, organization_id: UUID, user_id: Optional[UUID], call_id: UUID
    ) -> CalendarCallResponse:
        row = CalendarCallService._get(db, organization_id, call_id)
        bot_ids = [UUID(str(b)) for b in (row.bot_ids or [])]
        if row.room_id:
            room = (
                db.query(Conversation)
                .filter(
                    Conversation.id == row.room_id,
                    Conversation.organization_id == organization_id,
                )
                .first()
            )
            if room:
                return CalendarCallService._to(row)
        primary = bot_ids[0] if bot_ids else None
        room = Conversation(
            organization_id=organization_id,
            title=row.name[:255],
            agent_id=primary,
            mode="room",
            participant_agent_ids=[str(b) for b in bot_ids],
            routing_mode="round_robin",
            room_settings={"calendarCallId": str(row.id), "durationMinutes": row.duration_minutes},
            created_by=user_id,
        )
        db.add(room)
        db.flush()
        row.room_id = room.id
        db.commit()
        db.refresh(row)
        return CalendarCallService._to(row)

    @staticmethod
    def _get(db: Session, organization_id: UUID, call_id: UUID) -> CalendarCall:
        row = (
            db.query(CalendarCall)
            .filter(CalendarCall.id == call_id, CalendarCall.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Calendar call not found")
        return row

    @staticmethod
    def _validate_bots(db: Session, organization_id: UUID, bot_ids: List[UUID]) -> List[UUID]:
        unique = list(dict.fromkeys(bot_ids))
        if not unique:
            raise BadRequestError("Add at least one bot")
        found = (
            db.query(Agent.id)
            .filter(Agent.organization_id == organization_id, Agent.id.in_(unique))
            .all()
        )
        if len(found) != len(unique):
            raise BadRequestError("One or more bots no longer exist")
        return unique

    @staticmethod
    def _clean_schedule(value: Dict[str, Any]) -> Dict[str, Any]:
        if not isinstance(value, dict):
            raise BadRequestError("Choose a valid call schedule")
        kind = value.get("type")
        if kind == "once":
            at = value.get("at")
            if not isinstance(at, (int, float)):
                raise BadRequestError("Choose a valid call schedule")
            return {"type": "once", "at": int(at)}
        if kind == "daily":
            time_s = str(value.get("time") or "")
            if not _TIME_RE.match(time_s):
                raise BadRequestError("Choose a valid call schedule")
            weekdays = value.get("weekdays") or []
            if not isinstance(weekdays, list) or not weekdays:
                raise BadRequestError("Choose at least one day")
            cleaned = sorted({int(d) for d in weekdays if isinstance(d, (int, float)) and 0 <= int(d) <= 6})
            if not cleaned:
                raise BadRequestError("Choose at least one day")
            return {"type": "daily", "time": time_s, "weekdays": cleaned}
        raise BadRequestError("Choose a valid call schedule")

    @staticmethod
    def _next_run(schedule: Dict[str, Any]) -> Optional[datetime]:
        if schedule.get("type") == "once":
            at = schedule.get("at")
            if isinstance(at, (int, float)):
                return datetime.fromtimestamp(at / 1000 if at > 10_000_000_000 else at, tz=timezone.utc)
        return None

    @staticmethod
    def _to(row: CalendarCall) -> CalendarCallResponse:
        return CalendarCallResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            description=row.description or "",
            bot_ids=[UUID(str(b)) for b in (row.bot_ids or [])],
            schedule=row.schedule or {},
            duration_minutes=row.duration_minutes,
            attachments=row.attachments or [],
            room_id=row.room_id,
            next_run_at=row.next_run_at,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
