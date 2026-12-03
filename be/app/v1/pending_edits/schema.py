from datetime import datetime
from typing import Any, Dict, Optional
from uuid import UUID

from pydantic import Field, field_validator

from app.common.base_schema import CamelModel

STATUSES = frozenset({"pending", "applied", "dismissed"})
TARGET_TYPES = frozenset({"note", "agent_instructions", "memory", "knowledge_document"})


class PendingEditCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    target_path: Optional[str] = Field(None, max_length=512)
    target_type: str = "note"
    agent_id: Optional[UUID] = None
    proposed_change: str = Field(..., min_length=1)

    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("title cannot be empty")
        return cleaned

    @field_validator("target_type")
    @classmethod
    def validate_target_type(cls, value: str) -> str:
        cleaned = (value or "note").strip()
        if cleaned not in TARGET_TYPES:
            raise ValueError("invalid target_type")
        return cleaned


class PendingEditUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    target_path: Optional[str] = Field(None, max_length=512)
    target_type: Optional[str] = None
    agent_id: Optional[UUID] = None
    proposed_change: Optional[str] = None
    status: Optional[str] = None

    @field_validator("status")
    @classmethod
    def validate_status(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        if value not in STATUSES:
            raise ValueError("invalid status")
        return value

    @field_validator("target_type")
    @classmethod
    def validate_target_type(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        if value not in TARGET_TYPES:
            raise ValueError("invalid target_type")
        return value


class PendingEditResponse(CamelModel):
    id: UUID
    organization_id: UUID
    title: str
    target_path: Optional[str] = None
    target_type: str = "note"
    agent_id: Optional[UUID] = None
    proposed_change: str
    status: str
    apply_result: Dict[str, Any] = Field(default_factory=dict)
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
