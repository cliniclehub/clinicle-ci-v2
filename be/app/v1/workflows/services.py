from __future__ import annotations

from datetime import datetime, timezone
from typing import List
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.business_exceptions import ConflictError, NotFoundError
from app.v1.workflows.model import Workflow, WorkflowRun
from app.v1.workflows.schema import (
    WorkflowCreate,
    WorkflowResponse,
    WorkflowRunResponse,
    WorkflowUpdate,
)


class WorkflowService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: WorkflowCreate) -> WorkflowResponse:
        row = Workflow(
            organization_id=organization_id,
            name=payload.name,
            description=payload.description,
            definition=payload.definition or {},
            status=payload.status,
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError(f"A workflow named '{payload.name}' already exists") from exc
        return WorkflowService._to_workflow(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[WorkflowResponse]:
        rows = (
            db.query(Workflow)
            .filter(Workflow.organization_id == organization_id)
            .order_by(Workflow.name.asc())
            .all()
        )
        return [WorkflowService._to_workflow(row) for row in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, workflow_id: UUID) -> WorkflowResponse:
        return WorkflowService._to_workflow(WorkflowService._get_or_404(db, organization_id, workflow_id))

    @staticmethod
    def update(db: Session, organization_id: UUID, workflow_id: UUID, payload: WorkflowUpdate) -> WorkflowResponse:
        row = WorkflowService._get_or_404(db, organization_id, workflow_id)
        for field in ("name", "description", "definition", "status"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        try:
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A workflow with that name already exists") from exc
        return WorkflowService._to_workflow(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, workflow_id: UUID) -> None:
        row = WorkflowService._get_or_404(db, organization_id, workflow_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def run(db: Session, organization_id: UUID, workflow_id: UUID) -> WorkflowRunResponse:
        workflow = WorkflowService._get_or_404(db, organization_id, workflow_id)
        now = datetime.now(timezone.utc)
        run = WorkflowRun(
            workflow_id=workflow.id,
            organization_id=organization_id,
            status="completed",
            result={"steps": (workflow.definition or {}).get("steps", []), "note": "Recorded run without LangGraph engine"},
            started_at=now,
            finished_at=now,
        )
        db.add(run)
        workflow.status = "active"
        db.commit()
        db.refresh(run)
        return WorkflowService._to_run(run)

    @staticmethod
    def list_runs(db: Session, organization_id: UUID, workflow_id: UUID) -> List[WorkflowRunResponse]:
        WorkflowService._get_or_404(db, organization_id, workflow_id)
        rows = (
            db.query(WorkflowRun)
            .filter(
                WorkflowRun.organization_id == organization_id,
                WorkflowRun.workflow_id == workflow_id,
            )
            .order_by(WorkflowRun.id.desc())
            .limit(100)
            .all()
        )
        return [WorkflowService._to_run(row) for row in rows]

    @staticmethod
    def _get_or_404(db: Session, organization_id: UUID, workflow_id: UUID) -> Workflow:
        row = (
            db.query(Workflow)
            .filter(Workflow.id == workflow_id, Workflow.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Workflow not found")
        return row

    @staticmethod
    def _to_workflow(row: Workflow) -> WorkflowResponse:
        return WorkflowResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            description=row.description,
            definition=row.definition or {},
            status=row.status,
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    @staticmethod
    def _to_run(row: WorkflowRun) -> WorkflowRunResponse:
        return WorkflowRunResponse(
            id=row.id,
            workflow_id=row.workflow_id,
            organization_id=row.organization_id,
            status=row.status,
            result=row.result or {},
            started_at=row.started_at,
            finished_at=row.finished_at,
        )
