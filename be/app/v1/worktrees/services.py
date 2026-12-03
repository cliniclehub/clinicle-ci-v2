from __future__ import annotations
from typing import List
from uuid import UUID
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from app.common.business_exceptions import ConflictError, NotFoundError
from app.v1.worktrees.model import Worktree
from app.v1.worktrees.schema import WorktreeCreate, WorktreeResponse, WorktreeUpdate

class WorktreeService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: WorktreeCreate) -> WorktreeResponse:
        row = Worktree(organization_id=organization_id, name=payload.name, branch_name=payload.branch_name, status=payload.status, notes=payload.notes, created_by=user_id)
        try:
            db.add(row); db.commit(); db.refresh(row)
        except IntegrityError as exc:
            db.rollback(); raise ConflictError(f"A worktree named '{payload.name}' already exists") from exc
        return WorktreeService._to(row)
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[WorktreeResponse]:
        rows = db.query(Worktree).filter(Worktree.organization_id == organization_id).order_by(Worktree.name.asc()).all()
        return [WorktreeService._to(r) for r in rows]
    @staticmethod
    def update(db: Session, organization_id: UUID, worktree_id: UUID, payload: WorktreeUpdate) -> WorktreeResponse:
        row = WorktreeService._get(db, organization_id, worktree_id)
        for f in ("name", "branch_name", "status", "notes"):
            v = getattr(payload, f)
            if v is not None: setattr(row, f, v)
        try:
            db.commit(); db.refresh(row)
        except IntegrityError as exc:
            db.rollback(); raise ConflictError("A worktree with that name already exists") from exc
        return WorktreeService._to(row)
    @staticmethod
    def delete(db: Session, organization_id: UUID, worktree_id: UUID) -> None:
        row = WorktreeService._get(db, organization_id, worktree_id)
        db.delete(row); db.commit()
    @staticmethod
    def _get(db, organization_id, worktree_id):
        row = db.query(Worktree).filter(Worktree.id == worktree_id, Worktree.organization_id == organization_id).first()
        if not row: raise NotFoundError("Worktree not found")
        return row
    @staticmethod
    def _to(row: Worktree) -> WorktreeResponse:
        return WorktreeResponse(id=row.id, organization_id=row.organization_id, name=row.name, branch_name=row.branch_name, status=row.status, notes=row.notes, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)
