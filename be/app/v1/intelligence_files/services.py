from __future__ import annotations

from typing import List, Optional
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.common.business_exceptions import BadRequestError, ConflictError, NotFoundError
from app.v1.intelligence_files.model import IntelligenceFile
from app.v1.intelligence_files.schema import (
    IntelligenceFileCreate,
    IntelligenceFileResponse,
    IntelligenceFilesBrowser,
)
from app.v1.media.media_asset_model import MediaAsset


class IntelligenceFilesService:
    @staticmethod
    def browse(db: Session, organization_id: UUID, path: str = "/") -> IntelligenceFilesBrowser:
        path = _normalize_path(path)
        rows = (
            db.query(IntelligenceFile)
            .filter(
                IntelligenceFile.organization_id == organization_id,
                IntelligenceFile.path == path,
            )
            .order_by(IntelligenceFile.folder.desc(), IntelligenceFile.name.asc())
            .all()
        )
        assets = (
            db.query(MediaAsset)
            .filter(MediaAsset.organization_id == organization_id)
            .order_by(MediaAsset.updated_at.desc())
            .limit(100)
            .all()
        )
        return IntelligenceFilesBrowser(
            path=path,
            entries=[IntelligenceFilesService._to(r) for r in rows],
            media_assets=[
                {
                    "id": str(a.id),
                    "displayName": a.display_name or a.source_object_key,
                    "mediaType": a.media_type,
                    "sizeBytes": a.source_size_bytes,
                    "status": a.status,
                    "objectKey": a.source_object_key,
                }
                for a in assets
            ],
        )

    @staticmethod
    def create(
        db: Session, organization_id: UUID, user_id: Optional[UUID], payload: IntelligenceFileCreate
    ) -> IntelligenceFileResponse:
        path = _normalize_path(payload.path)
        if payload.media_asset_id:
            asset = (
                db.query(MediaAsset)
                .filter(
                    MediaAsset.id == payload.media_asset_id,
                    MediaAsset.organization_id == organization_id,
                )
                .first()
            )
            if not asset:
                raise BadRequestError("Media asset not found")
        row = IntelligenceFile(
            organization_id=organization_id,
            name=payload.name,
            path=path,
            media_asset_id=payload.media_asset_id,
            content_type=payload.content_type,
            size_bytes=payload.size_bytes,
            folder=bool(payload.folder),
            file_metadata=payload.metadata or {},
            created_by=user_id,
        )
        try:
            db.add(row)
            db.commit()
            db.refresh(row)
        except IntegrityError as exc:
            db.rollback()
            raise ConflictError("A file with that name already exists in this folder") from exc
        return IntelligenceFilesService._to(row)

    @staticmethod
    def delete(db: Session, organization_id: UUID, file_id: UUID) -> None:
        row = (
            db.query(IntelligenceFile)
            .filter(IntelligenceFile.id == file_id, IntelligenceFile.organization_id == organization_id)
            .first()
        )
        if not row:
            raise NotFoundError("File not found")
        if row.folder:
            children = (
                db.query(IntelligenceFile)
                .filter(
                    IntelligenceFile.organization_id == organization_id,
                    IntelligenceFile.path == _child_path(row.path, row.name),
                )
                .count()
            )
            if children:
                raise BadRequestError("Folder is not empty")
        db.delete(row)
        db.commit()

    @staticmethod
    def _to(row: IntelligenceFile) -> IntelligenceFileResponse:
        return IntelligenceFileResponse(
            id=row.id,
            organization_id=row.organization_id,
            name=row.name,
            path=row.path,
            media_asset_id=row.media_asset_id,
            content_type=row.content_type,
            size_bytes=row.size_bytes,
            folder=bool(row.folder),
            metadata=row.file_metadata or {},
            created_by=row.created_by,
            created_at=row.created_at,
            updated_at=row.updated_at,
        )


def _normalize_path(value: str) -> str:
    cleaned = (value or "/").strip() or "/"
    if not cleaned.startswith("/"):
        cleaned = f"/{cleaned}"
    return cleaned.rstrip("/") or "/"


def _child_path(parent: str, name: str) -> str:
    base = _normalize_path(parent)
    return f"{base}/{name}" if base != "/" else f"/{name}"
