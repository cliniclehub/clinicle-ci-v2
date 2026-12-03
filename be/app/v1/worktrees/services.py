from __future__ import annotations

from datetime import datetime, timezone
from typing import List, Optional
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.business_exceptions import ConflictError, NotFoundError
from app.v1.worktrees.model import Worktree
from app.v1.worktrees.schema import (
    WorktreeActionRequest,
    WorktreeCreate,
    WorktreeResponse,
    WorktreeUpdate,
)


class WorktreeService:
    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: UUID, payload: WorktreeCreate
    ) -> WorktreeResponse:
        row = Worktree(
            organization_id=organization_id,
            name=payload.name,
            branch_name=payload.branch_name,
            status=payload.status,
            notes=payload.notes,
            agent_id=payload.agent_id,
            path=payload.path,
            remote_url=payload.remote_url,
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A worktree named '{payload.name}' already exists") from exc
        return WorktreeService._to(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[WorktreeResponse]:
        rows = (
            db.query(Worktree)
            .filter(Worktree.organization_id == organization_id)
            .order_by(Worktree.name.asc())
            .all()
        )
        return [WorktreeService._to(r) for r in rows]

    @staticmethod
    def update(
        db: Session, organization_id: UUID, worktree_id: UUID, payload: WorktreeUpdate
    ) -> WorktreeResponse:
        row = WorktreeService._get(db, organization_id, worktree_id)
        for field in ("name", "branch_name", "status", "notes", "agent_id", "path", "remote_url"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A worktree with that name already exists") from exc
        return WorktreeService._to(row)

    @staticmethod
    def run_action(
        db: Session,
        organization_id: UUID,
        worktree_id: UUID,
        payload: WorktreeActionRequest,
    ) -> WorktreeResponse:
        row = WorktreeService._get(db, organization_id, worktree_id)
        now = datetime.now(timezone.utc)
        result = {
            "ok": True,
            "hosted": True,
            "action": payload.action,
            "note": payload.note,
            "message": "Recorded hosted worktree action (no local git harness).",
        }
        if payload.action == "archive":
            row.status = "archived"
        elif payload.action == "activate":
            row.status = "active"
        elif payload.action == "mark_dirty":
            row.status = "paused"
            result["dirty"] = True
        elif payload.action == "checkpoint":
            result["checkpoint"] = {
                "branch": row.branch_name,
                "path": row.path,
                "at": now.isoformat(),
            }
        row.last_action = payload.action
        row.last_action_at = now
        row.last_action_result = result
        if payload.note:
            row.notes = ((row.notes or "") + f"\n[{payload.action}] {payload.note}").strip()
        db.commit()
        db.refresh(row)
        return WorktreeService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, worktree_id: UUID) -> None:
        row = WorktreeService._get(db, organization_id, worktree_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def _get(db, organization_id, worktree_id):
        row = (
            db.query(Worktree)
            .filter(Worktree.id == worktree_id, Worktree.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Worktree not found")
        return row

    @staticmethod
    def _to(row: Worktree) -> WorktreeResponse:
        return WorktreeResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            branch_name=row.branch_name,
            status=row.status,
            notes=row.notes,
            agent_id=getattr(row, "agent_id", None),
            path=getattr(row, "path", None),
            remote_url=getattr(row, "remote_url", None),
            last_action=getattr(row, "last_action", None),
            last_action_at=getattr(row, "last_action_at", None),
            last_action_result=getattr(row, "last_action_result", None) or {},
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
