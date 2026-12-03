from __future__ import annotations
from typing import List
from uuid import UUID
from sqlalchemy.orm import Session
from app.common.business_exceptions import NotFoundError
from app.v1.pending_edits.model import PendingEdit
from app.v1.pending_edits.schema import PendingEditCreate, PendingEditResponse, PendingEditUpdate

class PendingEditService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: PendingEditCreate) -> PendingEditResponse:
        row = PendingEdit(organization_id=organization_id, title=payload.title, target_path=payload.target_path, proposed_change=payload.proposed_change, created_by=user_id)
        db.add(row); db.commit(); db.refresh(row)
        return PendingEditService._to(row)
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[PendingEditResponse]:
        rows = db.query(PendingEdit).filter(PendingEdit.organization_id == organization_id).order_by(PendingEdit.created_at.desc()).all()
        return [PendingEditService._to(r) for r in rows]
    @staticmethod
    def update(db: Session, organization_id: UUID, edit_id: UUID, payload: PendingEditUpdate) -> PendingEditResponse:
        row = PendingEditService._get(db, organization_id, edit_id)
        for f in ("title", "target_path", "proposed_change", "status"):
            v = getattr(payload, f)
            if v is not None: setattr(row, f, v)
        db.commit(); db.refresh(row)
        return PendingEditService._to(row)
    @staticmethod
    def delete(db: Session, organization_id: UUID, edit_id: UUID) -> None:
        row = PendingEditService._get(db, organization_id, edit_id)
        db.delete(row); db.commit()
    @staticmethod
    def _get(db, organization_id, edit_id):
        row = db.query(PendingEdit).filter(PendingEdit.id == edit_id, PendingEdit.organization_id == organization_id).first()
        if not row: raise NotFoundError("Pending edit not found")
        return row
    @staticmethod
    def _to(row: PendingEdit) -> PendingEditResponse:
        return PendingEditResponse(id=row.id, organization_id=row.organization_id, title=row.title, target_path=row.target_path, proposed_change=row.proposed_change, status=row.status, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)
