from __future__ import annotations

from datetime import datetime, timezone
from typing import List
from uuid import UUID, uuid4

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.meetings.model import Meeting
from app.v1.meetings.schema import (
    MeetingCardCreate,
    MeetingCreate,
    MeetingJoinRequest,
    MeetingNotesPayload,
    MeetingResponse,
    MeetingTranscribeRequest,
    MeetingUpdate,
)


class MeetingService:
    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: UUID, payload: MeetingCreate
    ) -> MeetingResponse:
        row = Meeting(
            organization_id=organization_id,
            title=payload.title,
            notes=payload.notes,
            scheduled_at=payload.scheduled_at,
            status=payload.status,
            platform=payload.platform,
            meeting_url=payload.meeting_url,
            agent_id=payload.agent_id,
            structured_notes=payload.structured_notes or {},
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return MeetingService._to(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[MeetingResponse]:
        rows = (
            db.query(Meeting)
            .filter(Meeting.organization_id == organization_id)
            .order_by(Meeting.scheduled_at.desc().nullslast(), Meeting.created_at.desc())
            .all()
        )
        return [MeetingService._to(r) for r in rows]

    @staticmethod
    def update(
        db: Session, organization_id: UUID, meeting_id: UUID, payload: MeetingUpdate
    ) -> MeetingResponse:
        row = MeetingService._get(db, organization_id, meeting_id)
        for field in (
            "title",
            "notes",
            "scheduled_at",
            "status",
            "platform",
            "meeting_url",
            "agent_id",
            "structured_notes",
        ):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        db.commit()
        db.refresh(row)
        return MeetingService._to(row)

    @staticmethod
    def save_structured_notes(
        db: Session, organization_id: UUID, meeting_id: UUID, payload: MeetingNotesPayload
    ) -> MeetingResponse:
        row = MeetingService._get(db, organization_id, meeting_id)
        notes = {
            "summary": payload.summary,
            "decisions": payload.decisions or [],
            "actionItems": payload.action_items or [],
            "openQuestions": payload.open_questions or [],
            "attendees": payload.attendees or [],
        }
        row.structured_notes = notes
        if payload.summary and not row.notes:
            row.notes = payload.summary
        if row.status == "scheduled":
            row.status = "completed"
        db.commit()
        db.refresh(row)
        return MeetingService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, meeting_id: UUID) -> None:
        row = MeetingService._get(db, organization_id, meeting_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def join(
        db: Session, organization_id: UUID, meeting_id: UUID, payload: MeetingJoinRequest
    ) -> MeetingResponse:
        row = MeetingService._get(db, organization_id, meeting_id)
        if not row.meeting_url and payload.mode == "live":
            raise BadRequestError("meetingUrl is required for live join")
        row.join_mode = payload.mode
        if payload.mode == "live":
            # Hosted product cannot drive Electron meetbot; record intent and stay honest.
            row.join_error = "Live guest join requires the desktop meetbot; using hosted stub flow."
            row.join_mode = "stub"
        else:
            row.join_error = None
        row.status = "in_progress"
        cards = list(row.live_cards or []) if isinstance(row.live_cards, list) else []
        cards.append(
            {
                "id": str(uuid4()),
                "kind": "join",
                "title": "Meetbot joined (hosted stub)",
                "body": f"Joined {row.platform or 'meeting'} via hosted stub.",
                "createdAt": datetime.now(timezone.utc).isoformat(),
            }
        )
        row.live_cards = cards[-50:]
        db.commit()
        db.refresh(row)
        return MeetingService._to(row)

    @staticmethod
    def transcribe(
        db: Session,
        organization_id: UUID,
        meeting_id: UUID,
        payload: MeetingTranscribeRequest,
    ) -> MeetingResponse:
        row = MeetingService._get(db, organization_id, meeting_id)
        incoming = (payload.transcript_text or "").strip()
        if not incoming:
            # Stub a short transcript so the product flow is exercisable.
            incoming = (
                f"[stub transcript] Meeting '{row.title}' discussion notes captured "
                f"at {datetime.now(timezone.utc).isoformat()}."
            )
        if payload.append and row.transcript_text:
            row.transcript_text = f"{row.transcript_text.rstrip()}\n{incoming}"
        else:
            row.transcript_text = incoming
        cards = list(row.live_cards or []) if isinstance(row.live_cards, list) else []
        cards.append(
            {
                "id": str(uuid4()),
                "kind": "transcript",
                "title": "Transcript updated",
                "body": incoming[:280],
                "createdAt": datetime.now(timezone.utc).isoformat(),
            }
        )
        row.live_cards = cards[-50:]
        if row.status == "scheduled":
            row.status = "in_progress"
        db.commit()
        db.refresh(row)
        return MeetingService._to(row)

    @staticmethod
    def add_card(
        db: Session, organization_id: UUID, meeting_id: UUID, payload: MeetingCardCreate
    ) -> MeetingResponse:
        row = MeetingService._get(db, organization_id, meeting_id)
        cards = list(row.live_cards or []) if isinstance(row.live_cards, list) else []
        cards.append(
            {
                "id": str(uuid4()),
                "kind": payload.kind,
                "title": payload.title,
                "body": payload.body,
                "metadata": payload.metadata or {},
                "createdAt": datetime.now(timezone.utc).isoformat(),
            }
        )
        row.live_cards = cards[-50:]
        db.commit()
        db.refresh(row)
        return MeetingService._to(row)

    @staticmethod
    def _get(db, organization_id, meeting_id):
        row = (
            db.query(Meeting)
            .filter(Meeting.id == meeting_id, Meeting.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Meeting not found")
        return row

    @staticmethod
    def _to(row: Meeting) -> MeetingResponse:
        return MeetingResponse(
            id=row.id,
            organization_id=row.organization_id,
            title=row.title,
            notes=row.notes,
            scheduled_at=row.scheduled_at,
            status=row.status,
            platform=getattr(row, "platform", None),
            meeting_url=getattr(row, "meeting_url", None),
            agent_id=getattr(row, "agent_id", None),
            structured_notes=getattr(row, "structured_notes", None) or {},
            live_cards=list(getattr(row, "live_cards", None) or []),
            transcript_text=getattr(row, "transcript_text", None),
            join_mode=getattr(row, "join_mode", None) or "stub",
            join_error=getattr(row, "join_error", None),
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
