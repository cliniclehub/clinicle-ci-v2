from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.v1.workflows.model import Workflow, WorkflowRun
from app.v1.workflows.schema import (
    WorkflowCreate,
    WorkflowResponse,
    WorkflowRunResponse,
    WorkflowUpdate,
)

SUPPORTED_STEP_TYPES = frozenset(
    {
        "note",
        "record",
        "memory_recall",
        "knowledge_search",
        "agent_prompt",
    }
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
        steps = WorkflowService._normalize_steps((workflow.definition or {}).get("steps"))
        step_results: List[Dict[str, Any]] = []
        failed = False
        for index, step in enumerate(steps):
            outcome = WorkflowService._execute_step(
                db,
                organization_id=organization_id,
                step=step,
                step_index=index,
                prior=step_results,
                actor_user_id=workflow.created_by,
            )
            step_results.append(outcome)
            if outcome.get("status") == "failed":
                failed = True
                break

        run = WorkflowRun(
            workflow_id=workflow.id,
            organization_id=organization_id,
            status="failed" if failed else "completed",
            result={
                "engine": "python_step_runner",
                "steps": step_results,
                "step_count": len(step_results),
            },
            started_at=now,
            finished_at=datetime.now(timezone.utc),
        )
        db.add(run)
        if not failed:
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
    def _normalize_steps(raw: Any) -> List[Dict[str, Any]]:
        if raw is None:
            return []
        if not isinstance(raw, list):
            raise BadRequestError("workflow definition.steps must be a list")
        steps: List[Dict[str, Any]] = []
        for item in raw[:50]:
            if not isinstance(item, dict):
                raise BadRequestError("each workflow step must be an object")
            step_type = str(item.get("type") or item.get("kind") or "note").strip().lower()
            steps.append(
                {
                    "type": step_type,
                    "name": str(item.get("name") or step_type)[:128],
                    "config": item.get("config") if isinstance(item.get("config"), dict) else item,
                }
            )
        return steps

    @staticmethod
    def _execute_step(
        db: Session,
        *,
        organization_id: UUID,
        step: Dict[str, Any],
        step_index: int,
        prior: List[Dict[str, Any]],
        actor_user_id: Optional[UUID],
    ) -> Dict[str, Any]:
        step_type = step["type"]
        config = step.get("config") or {}
        base = {"index": step_index, "type": step_type, "name": step["name"]}

        if step_type not in SUPPORTED_STEP_TYPES:
            return {**base, "status": "skipped", "detail": {"reason": f"unsupported step type '{step_type}'"}}

        try:
            if step_type in {"note", "record"}:
                return {
                    **base,
                    "status": "completed",
                    "detail": {
                        "message": str(config.get("message") or config.get("text") or step["name"])[:2000],
                        "prior_count": len(prior),
                    },
                }

            if step_type == "memory_recall":
                from app.v1.memory.services import MemoryService

                query = str(config.get("query") or config.get("q") or "").strip()
                agent_raw = config.get("agent_id") or config.get("agentId")
                agent_id = UUID(str(agent_raw)) if agent_raw else None
                rows = MemoryService.search(
                    db, organization_id, query or step["name"], limit=5, agent_id=agent_id
                )
                return {
                    **base,
                    "status": "completed",
                    "detail": {
                        "hits": [
                            {"id": str(r.id), "title": r.title, "topic": r.topic}
                            for r in rows
                        ]
                    },
                }

            if step_type == "knowledge_search":
                from app.v1.knowledge_base.services import KnowledgeBaseService

                kb_raw = config.get("knowledge_base_id") or config.get("knowledgeBaseId")
                if not kb_raw:
                    raise BadRequestError("knowledge_search requires config.knowledge_base_id")
                kb_id = UUID(str(kb_raw))
                query = str(config.get("query") or config.get("q") or step["name"]).strip()
                search = KnowledgeBaseService.search(db, organization_id, kb_id, query, limit=5)
                return {
                    **base,
                    "status": "completed",
                    "detail": {
                        "query": search.query,
                        "hits": [
                            {
                                "documentId": str(h.document_id),
                                "title": h.document_title,
                                "score": h.score,
                            }
                            for h in search.hits
                        ],
                    },
                }

            if step_type == "agent_prompt":
                from app.intelligence_runtime.turn_engine import TurnEngine
                from app.v1.agents.model import Agent

                agent_raw = config.get("agent_id") or config.get("agentId")
                if not agent_raw:
                    raise BadRequestError("agent_prompt requires config.agent_id")
                agent_id = UUID(str(agent_raw))
                agent = (
                    db.query(Agent)
                    .filter(Agent.id == agent_id, Agent.organization_id == organization_id)
                    .first()
                )
                if not agent:
                    raise NotFoundError("Agent not found for workflow step")
                if not actor_user_id:
                    raise BadRequestError("Workflow has no created_by user to own agent_prompt")
                prompt = str(config.get("prompt") or config.get("message") or step["name"]).strip()
                turn = TurnEngine.run(
                    db,
                    organization_id=organization_id,
                    user_id=actor_user_id,
                    user_text=prompt,
                    agent_id=agent_id,
                    knowledge_base_id=agent.knowledge_base_id,
                    stream=False,
                )
                return {
                    **base,
                    "status": "completed",
                    "detail": {
                        "agentId": str(agent_id),
                        "assistantPreview": (turn.assistant_text or "")[:800],
                        "approvalRequired": turn.approval_required,
                        "steps": turn.steps,
                    },
                }
        except Exception as exc:  # noqa: BLE001 — capture step failure in run result
            return {**base, "status": "failed", "detail": {"error": str(exc)}}

        return {**base, "status": "skipped", "detail": {"reason": "unhandled"}}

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
