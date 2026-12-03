from datetime import datetime
from typing import Optional
from uuid import UUID
from pydantic import Field, field_validator
from app.common.base_schema import CamelModel
STATUSES = frozenset({"pending", "approved", "rejected"})

class ReviewCreate(CamelModel):
    title: str = Field(..., min_length=1, max_length=255)
    summary: Optional[str] = None
    agent_id: Optional[UUID] = None
    @field_validator("title")
    @classmethod
    def strip_title(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned: raise ValueError("title cannot be empty")
        return cleaned

class ReviewUpdate(CamelModel):
    title: Optional[str] = Field(None, min_length=1, max_length=255)
    summary: Optional[str] = None
    status: Optional[str] = None
    agent_id: Optional[UUID] = None
    @field_validator("status")
    @classmethod
    def validate_status(cls, value: Optional[str]) -> Optional[str]:
        if value is None: return value
        if value not in STATUSES: raise ValueError("invalid status")
        return value

class ReviewResponse(CamelModel):
    id: UUID
    organization_id: UUID
    title: str
    summary: Optional[str] = None
    status: str
    agent_id: Optional[UUID] = None
    created_by: Optional[UUID] = None
    created_at: datetime
    updated_at: datetime
