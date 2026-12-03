from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import NotFoundError
from app.v1.review_queue.model import ReviewQueueItem
from app.v1.review_queue.schema import (
    ReviewCreate,
    ReviewInboxItem,
    ReviewInboxResponse,
    ReviewResponse,
    ReviewUpdate,
)
from app.v1.tool_approvals.model import ToolApproval


class ReviewQueueService:
    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: UUID, payload: ReviewCreate
    ) -> ReviewResponse:
        row = ReviewQueueItem(
            organization_id=organization_id,
            title=payload.title,
            summary=payload.summary,
            agent_id=payload.agent_id,
            source_type=payload.source_type or "manual",
            source_id=payload.source_id,
            payload=payload.payload or {},
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return ReviewQueueService._to(row)

    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[ReviewResponse]:
        rows = (
            db.query(ReviewQueueItem)
            .filter(ReviewQueueItem.organization_id == organization_id)
            .order_by(ReviewQueueItem.created_at.desc())
            .all()
        )
        return [ReviewQueueService._to(r) for r in rows]

    @staticmethod
    def inbox(
        db: Session, organization_id: UUID, *, status: Optional[str] = "pending"
    ) -> ReviewInboxResponse:
        """Unified inbox: manual review-queue rows + pending tool approvals."""
        items: List[ReviewInboxItem] = []

        q = db.query(ReviewQueueItem).filter(ReviewQueueItem.organization_id == organization_id)
        if status:
            q = q.filter(ReviewQueueItem.status == status)
        for row in q.order_by(ReviewQueueItem.created_at.desc()).limit(100).all():
            items.append(
                ReviewInboxItem(
                    kind="review_queue",
                    id=row.id,
                    title=row.title,
                    summary=row.summary,
                    status=row.status,
                    agent_id=row.agent_id,
                    conversation_id=None,
                    created_at=row.created_at,
                    payload=getattr(row, "payload", None) or {},
                )
            )

        aq = db.query(ToolApproval).filter(ToolApproval.organization_id == organization_id)
        if status:
            aq = aq.filter(ToolApproval.status == status)
        for approval in aq.order_by(ToolApproval.created_at.desc()).limit(100).all():
            items.append(
                ReviewInboxItem(
                    kind="tool_approval",
                    id=approval.id,
                    title=f"Approve tool: {approval.tool_name}",
                    summary=f"risk={approval.risk}",
                    status=approval.status,
                    agent_id=approval.agent_id,
                    conversation_id=approval.conversation_id,
                    created_at=approval.created_at,
                    payload={
                        "toolName": approval.tool_name,
                        "toolArgs": approval.tool_args or {},
                        "risk": approval.risk,
                    },
                )
            )

        items.sort(key=lambda item: item.created_at, reverse=True)
        pending_count = sum(1 for item in items if item.status == "pending")
        return ReviewInboxResponse(pending_count=pending_count, items=items[:100])

    @staticmethod
    def sync_from_approvals(db: Session, organization_id: UUID) -> dict:
        """Ensure pending tool approvals have mirrored review-queue rows."""
        approvals = (
            db.query(ToolApproval)
            .filter(
                ToolApproval.organization_id == organization_id,
                ToolApproval.status == "pending",
            )
            .all()
        )
        created = 0
        for approval in approvals:
            exists = (
                db.query(ReviewQueueItem)
                .filter(
                    ReviewQueueItem.organization_id == organization_id,
                    ReviewQueueItem.source_type == "tool_approval",
                    ReviewQueueItem.source_id == approval.id,
                )
                .first()
            )
            if exists:
                continue
            db.add(
                ReviewQueueItem(
                    organization_id=organization_id,
                    title=f"Approve tool: {approval.tool_name}",
                    summary=f"risk={approval.risk}",
                    status="pending",
                    agent_id=approval.agent_id,
                    source_type="tool_approval",
                    source_id=approval.id,
                    payload={
                        "toolName": approval.tool_name,
                        "toolArgs": approval.tool_args or {},
                        "risk": approval.risk,
                        "conversationId": str(approval.conversation_id)
                        if approval.conversation_id
                        else None,
                    },
                    created_by=approval.requested_by,
                )
            )
            created += 1
        db.commit()
        return {"created": created, "scanned": len(approvals)}

    @staticmethod
    def update(
        db: Session, organization_id: UUID, item_id: UUID, payload: ReviewUpdate
    ) -> ReviewResponse:
        row = ReviewQueueService._get(db, organization_id, item_id)
        for field in ("title", "summary", "status", "agent_id", "payload"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        db.commit()
        db.refresh(row)
        return ReviewQueueService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, item_id: UUID) -> None:
        row = ReviewQueueService._get(db, organization_id, item_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def _get(db, organization_id, item_id):
        row = (
            db.query(ReviewQueueItem)
            .filter(
                ReviewQueueItem.id == item_id,
                ReviewQueueItem.organization_id == organization_id,
            )
            .first()
        )
        if not row:
            raise NotFoundError("Review item not found")
        return row

    @staticmethod
    def _to(row: ReviewQueueItem) -> ReviewResponse:
        return ReviewResponse(
            id=row.id,
            organization_id=row.organization_id,
            title=row.title,
            summary=row.summary,
            status=row.status,
            agent_id=row.agent_id,
            source_type=getattr(row, "source_type", None) or "manual",
            source_id=getattr(row, "source_id", None),
            payload=getattr(row, "payload", None) or {},
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )
