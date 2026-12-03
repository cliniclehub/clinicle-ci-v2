from __future__ import annotations

from typing import List
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.task_board.model import TaskBoardItem
from app.v1.task_board.schema import TaskCreate, TaskReorderRequest, TaskResponse, TaskUpdate


class TaskBoardService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: TaskCreate) -> TaskResponse:
        row = TaskBoardItem(
            organization_id=organization_id,
            title=payload.title,
            description=payload.description,
            status=payload.status,
            assignee_user_id=payload.assignee_user_id,
            sort_order=payload.sort_order,
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return TaskBoardService._to(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[TaskResponse]:
        rows = (
            db.query(TaskBoardItem)
            .filter(TaskBoardItem.organization_id == organization_id)
            .order_by(TaskBoardItem.sort_order.asc(), TaskBoardItem.created_at.desc())
            .all()
        )
        return [TaskBoardService._to(r) for r in rows]

    @staticmethod
    def update(db: Session, organization_id: UUID, task_id: UUID, payload: TaskUpdate) -> TaskResponse:
        row = TaskBoardService._get(db, organization_id, task_id)
        for field in ("title", "description", "status", "assignee_user_id", "sort_order"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        db.commit()
        db.refresh(row)
        return TaskBoardService._to(row)

    @staticmethod
    def reorder(
        db: Session, organization_id: UUID, payload: TaskReorderRequest
    ) -> List[TaskResponse]:
        ids = [item.id for item in payload.items]
        rows = (
            db.query(TaskBoardItem)
            .filter(
                TaskBoardItem.organization_id == organization_id,
                TaskBoardItem.id.in_(ids),
            )
            .all()
        )
        by_id = {row.id: row for row in rows}
        if len(by_id) != len(set(ids)):
            raise BadRequestError("One or more tasks were not found in this organization")
        for item in payload.items:
            row = by_id[item.id]
            row.status = item.status
            row.sort_order = item.sort_order
        db.commit()
        return TaskBoardService.list(db, organization_id)

    @staticmethod
    def delete(db: Session, organization_id: UUID, task_id: UUID) -> None:
        row = TaskBoardService._get(db, organization_id, task_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def _get(db, organization_id, task_id):
        row = (
            db.query(TaskBoardItem)
            .filter(TaskBoardItem.id == task_id, TaskBoardItem.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Task not found")
        return row

    @staticmethod
    def _to(row: TaskBoardItem) -> TaskResponse:
        return TaskResponse(
            id=row.id,
            organization_id=row.organization_id,
            title=row.title,
            description=row.description,
            status=row.status,
            assignee_user_id=row.assignee_user_id,
            sort_order=row.sort_order,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
