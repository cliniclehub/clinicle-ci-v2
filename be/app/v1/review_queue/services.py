from __future__ import annotations
from typing import List
from uuid import UUID
from sqlalchemy.orm import Session
from app.common.business_exceptions import NotFoundError
from app.v1.review_queue.model import ReviewQueueItem
from app.v1.review_queue.schema import ReviewCreate, ReviewResponse, ReviewUpdate

class ReviewQueueService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: ReviewCreate) -> ReviewResponse:
        row = ReviewQueueItem(organization_id=organization_id, title=payload.title, summary=payload.summary, agent_id=payload.agent_id, created_by=user_id)
        db.add(row); db.commit(); db.refresh(row)
        return ReviewQueueService._to(row)
    @staticmethod
    def list(db: Session, organization_id: UUID) -> List[ReviewResponse]:
        rows = db.query(ReviewQueueItem).filter(ReviewQueueItem.organization_id == organization_id).order_by(ReviewQueueItem.created_at.desc()).all()
        return [ReviewQueueService._to(r) for r in rows]
    @staticmethod
    def update(db: Session, organization_id: UUID, item_id: UUID, payload: ReviewUpdate) -> ReviewResponse:
        row = ReviewQueueService._get(db, organization_id, item_id)
        for f in ("title", "summary", "status", "agent_id"):
            v = getattr(payload, f)
            if v is not None: setattr(row, f, v)
        db.commit(); db.refresh(row)
        return ReviewQueueService._to(row)
    @staticmethod
    def delete(db: Session, organization_id: UUID, item_id: UUID) -> None:
        row = ReviewQueueService._get(db, organization_id, item_id)
        db.delete(row); db.commit()
    @staticmethod
    def _get(db, organization_id, item_id):
        row = db.query(ReviewQueueItem).filter(ReviewQueueItem.id == item_id, ReviewQueueItem.organization_id == organization_id).first()
        if not row: raise NotFoundError("Review item not found")
        return row
    @staticmethod
    def _to(row: ReviewQueueItem) -> ReviewResponse:
        return ReviewResponse(id=row.id, organization_id=row.organization_id, title=row.title, summary=row.summary, status=row.status, agent_id=row.agent_id, created_by=row.created_by, created_at=row.created_at, updated_at=row.updated_at)
