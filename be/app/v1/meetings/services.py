from __future__ import annotations
from typing import List
from uuid import UUID
from sqlalchemy.orm import Session
from app.common.business_exceptions import NotFoundError
from app.v1.meetings.model import Meeting
from app.v1.meetings.schema import MeetingCreate, MeetingResponse, MeetingUpdate

class MeetingService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: MeetingCreate) -> MeetingResponse:
        row = Meeting(organization_id=organization_id, title=payload.title, notes=payload.notes, scheduled_at=payload.scheduled_at, status=payload.status, created_by=user_id)
        db.add(row); db.commit(); db.refresh(row)
        return MeetingService._to(row)
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[MeetingResponse]:
        rows = db.query(Meeting).filter(Meeting.organization_id == organization_id).order_by(Meeting.scheduled_at.desc().nullslast(), Meeting.created_at.desc()).all()
        return [MeetingService._to(r) for r in rows]
    @staticmethod
    def update(db: Session, organization_id: UUID, meeting_id: UUID, payload: MeetingUpdate) -> MeetingResponse:
        row = MeetingService._get(db, organization_id, meeting_id)
        for f in ("title", "notes", "scheduled_at", "status"):
            v = getattr(payload, f)
            if v is not None: setattr(row, f, v)
        db.commit(); db.refresh(row)
        return MeetingService._to(row)
    @staticmethod
    def delete(db: Session, organization_id: UUID, meeting_id: UUID) -> None:
        row = MeetingService._get(db, organization_id, meeting_id)
        db.delete(row); db.commit()
    @staticmethod
    def _get(db, organization_id, meeting_id):
        row = db.query(Meeting).filter(Meeting.id == meeting_id, Meeting.organization_id == organization_id).first()
        if not row: raise NotFoundError("Meeting not found")
        return row
    @staticmethod
    def _to(row: Meeting) -> MeetingResponse:
        return MeetingResponse(id=row.id, organization_id=row.organization_id, title=row.title, notes=row.notes, scheduled_at=row.scheduled_at, status=row.status, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)
