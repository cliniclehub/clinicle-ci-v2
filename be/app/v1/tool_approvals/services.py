from __future__ import annotations

from typing import Any, Dict, List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.app_logger import get_logger
from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.intelligence_runtime.turn_engine import TurnEngine, apply_approval_decision
from app.v1.conversations.model import Conversation, ConversationMessage
from app.v1.intelligence_insights.services import InsightsService
from app.v1.tool_approvals.model import ToolApproval
from app.v1.tool_approvals.schema import (
    APPROVAL_STATUSES,
    ToolApprovalDecisionResponse,
    ToolApprovalResponse,
)

class_logger = get_logger(__name__)

MAX_LIST_LIMIT = 200
DIGEST_SCAN_LIMIT = 50


class ToolApprovalService:
    #---------------------------------
    # Queries
    #---------------------------------
    @staticmethod
    def list(
        db: Session,
        organization_id: UUID,
        *,
        status: Optional[str] = None,
        conversation_id: Optional[UUID] = None,
        limit: int = 100,
    ) -> List[ToolApprovalResponse]:
        if status is not None and status not in APPROVAL_STATUSES:
            raise BadRequestError("status must be pending, approved, or denied")
        query = db.query(ToolApproval).filter(ToolApproval.organization_id == organization_id)
        if status:
            query = query.filter(ToolApproval.status == status)
        if conversation_id:
            query = query.filter(ToolApproval.conversation_id == conversation_id)
        rows = (
            query.order_by(ToolApproval.created_at.desc())
            .limit(max(1, min(limit, MAX_LIST_LIMIT)))
            .all()
        )
        return [ToolApprovalService._to_response(row) for row in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, approval_id: UUID) -> ToolApprovalResponse:
        return ToolApprovalService._to_response(
            ToolApprovalService._get_or_404(db, organization_id, approval_id)
        )

    #---------------------------------
    # Approve / deny
    #---------------------------------
    @staticmethod
    def decide(
        db: Session,
        organization_id: UUID,
        approval_id: UUID,
        user_id: UUID,
        *,
        approved: bool,
        note: Optional[str] = None,
    ) -> ToolApprovalDecisionResponse:
        row = ToolApprovalService._get_or_404(db, organization_id, approval_id, lock=True)
        if row.status != "pending":
            raise ConflictError("This approval has already been decided")

        apply_approval_decision(row, approved=approved, user_id=user_id, note=note)
        turn = TurnEngine.resume(db, approval=row, approved=approved, acting_user_id=user_id)

        message_id: Optional[int] = None
        if row.conversation_id:
            ToolApprovalService._sync_digest(db, organization_id, row, approved)
            assistant = ConversationMessage(
                conversation_id=row.conversation_id,
                organization_id=organization_id,
                role="assistant",
                content=turn.assistant_text,
                citations=turn.citations,
                tool_calls=turn.tool_calls,
                created_by=None,
            )
            db.add(assistant)
            conversation = (
                db.query(Conversation)
                .filter(
                    Conversation.id == row.conversation_id,
                    Conversation.organization_id == organization_id,
                )
                .first()
            )
            if conversation is not None:
                conversation.status = conversation.status or "active"
            db.flush()
            message_id = assistant.id
        db.commit()
        db.refresh(row)

        InsightsService.record_trace(
            db,
            organization_id,
            trace_type="tool.approval",
            resource_type="conversation" if row.conversation_id else None,
            resource_id=row.conversation_id,
            detail={
                "approvalId": str(row.id),
                "tool": row.tool_name,
                "approved": approved,
                "stubbed": turn.stubbed,
            },
        )
        class_logger.get_method_logger("decide").info(
            "Tool approval decided",
            extra={"approval_id": str(row.id), "approved": approved, "tool": row.tool_name},
        )
        return ToolApprovalDecisionResponse(
            approval=ToolApprovalService._to_response(row),
            assistant_text=turn.assistant_text,
            approval_required=turn.approval_required,
            pending_approval_ids=turn.approval_ids,
            tool_calls=turn.tool_calls,
            message_id=message_id,
        )

    #---------------------------------
    # Helpers
    #---------------------------------
    @staticmethod
    def _sync_digest(
        db: Session, organization_id: UUID, row: ToolApproval, approved: bool
    ) -> None:
        """Flip the pending digest entry on the earlier assistant message."""
        messages = (
            db.query(ConversationMessage)
            .filter(
                ConversationMessage.organization_id == organization_id,
                ConversationMessage.conversation_id == row.conversation_id,
                ConversationMessage.role == "assistant",
            )
            .order_by(ConversationMessage.id.desc())
            .limit(DIGEST_SCAN_LIMIT)
            .all()
        )
        new_status = "ok" if approved else "denied"
        for message in messages:
            digest = message.tool_calls if isinstance(message.tool_calls, list) else []
            if not any(
                isinstance(item, dict) and item.get("approvalId") == str(row.id) for item in digest
            ):
                continue
            message.tool_calls = [
                {**item, "status": new_status}
                if isinstance(item, dict) and item.get("approvalId") == str(row.id)
                else item
                for item in digest
            ]
            return

    @staticmethod
    def _get_or_404(
        db: Session, organization_id: UUID, approval_id: UUID, *, lock: bool = False
    ) -> ToolApproval:
        query = db.query(ToolApproval).filter(
            ToolApproval.id == approval_id,
            ToolApproval.organization_id == organization_id,
        )
        if lock:
            query = query.with_for_update()
        row = query.first()
        if not row:
            raise NotFoundError("Tool approval not found")
        return row

    @staticmethod
    def _to_response(row: ToolApproval) -> ToolApprovalResponse:
        args: Dict[str, Any] = row.tool_args if isinstance(row.tool_args, dict) else {}
        result = row.result if isinstance(row.result, dict) else None
        return ToolApprovalResponse(
            id=row.id,
            organization_id=row.organization_id,
            agent_id=row.agent_id,
            conversation_id=row.conversation_id,
            requested_by=row.requested_by,
            tool_name=row.tool_name,
            tool_args=args,
            risk=row.risk,
            status=row.status,
            result=result,
            decision_note=row.decision_note,
            decided_by=row.decided_by,
            decided_at=row.decided_at,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
