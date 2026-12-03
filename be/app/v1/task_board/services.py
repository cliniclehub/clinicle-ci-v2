from __future__ import annotations
from typing import List
from uuid import UUID
from sqlalchemy.orm import Session
from app.common.business_exceptions import NotFoundError
from app.v1.task_board.model import TaskBoardItem
from app.v1.task_board.schema import TaskCreate, TaskResponse, TaskUpdate

class TaskBoardService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: TaskCreate) -> TaskResponse:
        row = TaskBoardItem(organization_id=organization_id, title=payload.title, description=payload.description, status=payload.status, assignee_user_id=payload.assignee_user_id, sort_order=payload.sort_order, created_by=user_id)
        db.add(row); db.commit(); db.refresh(row)
        return TaskBoardService._to(row)
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[TaskResponse]:
        rows = db.query(TaskBoardItem).filter(TaskBoardItem.organization_id == organization_id).order_by(TaskBoardItem.sort_order.asc(), TaskBoardItem.created_at.desc()).all()
        return [TaskBoardService._to(r) for r in rows]
    @staticmethod
    def update(db: Session, organization_id: UUID, task_id: UUID, payload: TaskUpdate) -> TaskResponse:
        row = TaskBoardService._get(db, organization_id, task_id)
        for f in ("title", "description", "status", "assignee_user_id", "sort_order"):
            v = getattr(payload, f)
            if v is not None: setattr(row, f, v)
        db.commit(); db.refresh(row)
        return TaskBoardService._to(row)
    @staticmethod
    def delete(db: Session, organization_id: UUID, task_id: UUID) -> None:
        row = TaskBoardService._get(db, organization_id, task_id)
        db.delete(row); db.commit()
    @staticmethod
    def _get(db, organization_id, task_id):
        row = db.query(TaskBoardItem).filter(TaskBoardItem.id == task_id, TaskBoardItem.organization_id == organization_id).first()
        if not row: raise NotFoundError("Task not found")
        return row
    @staticmethod
    def _to(row: TaskBoardItem) -> TaskResponse:
        return TaskResponse(id=row.id, organization_id=row.organization_id, title=row.title, description=row.description, status=row.status, assignee_user_id=row.assignee_user_id, sort_order=row.sort_order, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)
