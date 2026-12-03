from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel


class IntelligenceFileCreate(CamelModel):
    name: str = Field(..., min_length=1, max_length=255)
    path: str = Field("/", max_length=2000)
    media_asset_id: Optional[UUID] = None
    content_type: Optional[str] = Field(None, max_length=128)
    size_bytes: Optional[int] = None
    folder: bool = False
    metadata: Dict[str, Any] = Field(default_factory=dict)

    @field_validator("name")
    @classmethod
    def strip_name(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned or "/" in cleaned or "\\" in cleaned:
            raise ValueError("name must be a single path segment")
        return cleaned

    @field_validator("path")
    @classmethod
    def normalize_path(cls, value: str) -> str:
        cleaned = (value or "/").strip() or "/"
        if not cleaned.startswith("/"):
            cleaned = f"/{cleaned}"
        return cleaned.rstrip("/") or "/"


class IntelligenceFileResponse(CamelModel):
    id: UUID
    organization_id: UUID
    name: str
    path: str
    media_asset_id: Optional[UUID] = None
    content_type: Optional[str] = None
    size_bytes: Optional[int] = None
    folder: bool = False
    metadata: Dict[str, Any] = Field(default_factory=dict)
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime


class IntelligenceFilesBrowser(CamelModel):
    path: str
    entries: List[IntelligenceFileResponse] = Field(default_factory=list)
    media_assets: List[Dict[str, Any]] = Field(default_factory=list)
