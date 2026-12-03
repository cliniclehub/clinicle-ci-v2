from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, NotFoundError
from app.v1.bot_builder.model import BotBuilderArtifact
from app.v1.bot_builder.schema import KINDS, ArtifactCreate, ArtifactResponse, ArtifactUpdate


class BotBuilderService:
    @staticmethod
    def create(db: Session, organization_id: UUID, user_id: UUID, payload: ArtifactCreate) -> ArtifactResponse:
        row = BotBuilderArtifact(
            organization_id=organization_id,
            kind=payload.kind,
            name=payload.name,
            description=payload.description,
            payload=payload.payload,
            status=payload.status,
            created_by=user_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return ArtifactResponse.model_validate(row)

    @staticmethod
    def list(db: Session, organization_id: UUID, kind: Optional[str] = None) -> List[ArtifactResponse]:
        if kind is not None and kind not in KINDS:
            raise BadRequestError("Invalid kind")
        query = db.query(BotBuilderArtifact).filter(BotBuilderArtifact.organization_id == organization_id)
        if kind:
            query = query.filter(BotBuilderArtifact.kind == kind)
        rows = query.order_by(BotBuilderArtifact.created_at.desc()).limit(500).all()
        return [ArtifactResponse.model_validate(r) for r in rows]

    @staticmethod
    def get(db: Session, organization_id: UUID, artifact_id: UUID) -> ArtifactResponse:
        return ArtifactResponse.model_validate(BotBuilderService._get(db, organization_id, artifact_id))

    @staticmethod
    def update(db: Session, organization_id: UUID, artifact_id: UUID, payload: ArtifactUpdate) -> ArtifactResponse:
        row = BotBuilderService._get(db, organization_id, artifact_id)
        # description may be cleared with "", payload with {}; None means "unchanged".
        for field in ("name", "description", "payload", "status"):
            value = getattr(payload, field)
            if value is not None:
                setattr(row, field, value)
        db.commit()
        db.refresh(row)
        return ArtifactResponse.model_validate(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, artifact_id: UUID) -> None:
        row = BotBuilderService._get(db, organization_id, artifact_id)
        db.delete(row)
        db.commit()

    @staticmethod
    def _get(db: Session, organization_id: UUID, artifact_id: UUID) -> BotBuilderArtifact:
        row = (
            db.query(BotBuilderArtifact)
            .filter(BotBuilderArtifact.id == artifact_id, BotBuilderArtifact.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("Artifact not found")
        return row
