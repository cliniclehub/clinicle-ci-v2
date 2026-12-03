from __future__ import annotations

from typing import List
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.pending_edits.model import PendingEdit
from app.v1.pending_edits.schema import PendingEditCreate, PendingEditResponse, PendingEditUpdate


class PendingEditService:
    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: UUID, payload: PendingEditCreate
    ) -> PendingEditResponse:
        row = PendingEdit(
            organization_id=organization_id,
            title=payload.title,
            target_path=payload.target_path,
            target_type=payload.target_type,
            agent_id=payload.agent_id,
            proposed_change=payload.proposed_change,
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return PendingEditService._to(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[PendingEditResponse]:
        rows = (
            db.query(PendingEdit)
            .filter(PendingEdit.organization_id == organization_id)
            .order_by(PendingEdit.created_at.desc())
            .all()
        )
        return [PendingEditService._to(r) for r in rows]

    @staticmethod
    def update(
        db: Session, organization_id: UUID, edit_id: UUID, payload: PendingEditUpdate
    ) -> PendingEditResponse:
        row = PendingEditService._get(db, organization_id, edit_id)
        for field in ("title", "target_path", "target_type", "agent_id", "proposed_change", "status"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        # Status-only apply/dismiss from FE still goes through update; real apply uses apply().
        if payload.status == "applied" and row.status != "applied":
            return PendingEditService.apply(db, organization_id, edit_id)
        db.commit()
        db.refresh(row)
        return PendingEditService._to(row)

    @staticmethod
    def apply(db: Session, organization_id: UUID, edit_id: UUID) -> PendingEditResponse:
        row = PendingEditService._get(db, organization_id, edit_id)
        if row.status == "applied":
            return PendingEditService._to(row)
        if row.status == "dismissed":
            raise BadRequestError("Dismissed edits cannot be applied")

        target_type = (row.target_type or "note").strip()
        result: dict
        if target_type == "note":
            result = {"applied": True, "note": "Marked applied (no external target)"}
        elif target_type == "agent_instructions":
            result = PendingEditService._apply_agent_instructions(db, organization_id, row)
        elif target_type == "memory":
            result = PendingEditService._apply_memory(db, organization_id, row)
        elif target_type == "knowledge_document":
            result = PendingEditService._apply_knowledge_document(db, organization_id, row)
        else:
            raise BadRequestError(f"Unsupported target_type '{target_type}'")

        row.status = "applied"
        row.apply_result = result
        db.commit()
        db.refresh(row)
        return PendingEditService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, edit_id: UUID) -> None:
        row = PendingEditService._get(db, organization_id, edit_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def _apply_agent_instructions(db: Session, organization_id: UUID, row: PendingEdit) -> dict:
        from app.v1.agents.model import Agent

        if not row.agent_id:
            raise BadRequestError("agent_instructions apply requires agent_id")
        agent = (
            db.query(Agent)
            .filter(Agent.id == row.agent_id, Agent.organization_id == organization_id)
            .first()
        )
        if not agent:
            raise NotFoundError("Agent not found for pending edit")
        previous = agent.instructions or ""
        agent.instructions = row.proposed_change
        return {
            "applied": True,
            "target": "agent.instructions",
            "agentId": str(agent.id),
            "previousLength": len(previous),
            "newLength": len(row.proposed_change or ""),
        }

    @staticmethod
    def _apply_memory(db: Session, organization_id: UUID, row: PendingEdit) -> dict:
        from app.v1.memory.schema import MemoryCreate
        from app.v1.memory.services import MemoryService

        entry = MemoryService.create(
            db,
            organization_id,
            row.created_by,
            MemoryCreate(
                title=row.title[:255],
                content=row.proposed_change,
                agent_id=row.agent_id,
                kind="note",
                topic=(row.target_path or None),
            ),
        )
        return {"applied": True, "target": "memory", "memoryId": str(entry.id)}

    @staticmethod
    def _apply_knowledge_document(db: Session, organization_id: UUID, row: PendingEdit) -> dict:
        from app.v1.knowledge_base.schema import KnowledgeDocumentUpdate
        from app.v1.knowledge_base.services import KnowledgeBaseService

        # target_path format: knowledge_base_id/document_id
        path = (row.target_path or "").strip().strip("/")
        parts = path.split("/")
        if len(parts) != 2:
            raise BadRequestError(
                "knowledge_document target_path must be '{knowledgeBaseId}/{documentId}'"
            )
        try:
            kb_id = UUID(parts[0])
            doc_id = UUID(parts[1])
        except ValueError as exc:
            raise BadRequestError("target_path UUIDs are invalid") from exc
        updated = KnowledgeBaseService.update_document(
            db,
            organization_id,
            row.created_by or row.organization_id,
            kb_id,
            doc_id,
            KnowledgeDocumentUpdate(content_text=row.proposed_change),
        )
        return {
            "applied": True,
            "target": "knowledge_document",
            "documentId": str(updated.id),
            "knowledgeBaseId": str(kb_id),
        }

    @staticmethod
    def _get(db, organization_id, edit_id):
        row = (
            db.query(PendingEdit)
            .filter(PendingEdit.id == edit_id, PendingEdit.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Pending edit not found")
        return row

    @staticmethod
    def _to(row: PendingEdit) -> PendingEditResponse:
        return PendingEditResponse(
            id=row.id,
            organization_id=row.organization_id,
            title=row.title,
            target_path=row.target_path,
            target_type=getattr(row, "target_type", None) or "note",
            agent_id=getattr(row, "agent_id", None),
            proposed_change=row.proposed_change,
            status=row.status,
            apply_result=getattr(row, "apply_result", None) or {},
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
